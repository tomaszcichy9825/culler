<script lang="ts">
  // m and c. Where the frames go.
  //
  // ⏎ moves or copies the target frames now. That is the file operation and
  // nothing else: it is journalled and ⌘Z reverses it, the frames travel whole,
  // and no verdict in the folder is applied or recorded by it. Moving five
  // frames used to mean routing them, pressing ⏎ in the grid and confirming a
  // plan that also carried out every cut on screen; that route is still here
  // on ⇧⏎, for a card being sorted in one pass, but it is no longer the only
  // door. The key chooses the verb — m takes the frames out of the folder, c
  // leaves them.
  //
  // Four things a destination can be, and the palette has to make which one is
  // which obvious before ⏎:
  //
  //   a place already in the list  — recent, pinned, on a digit
  //   a folder the library has     — fuzzy-matched against the catalogue
  //   a folder on the disk         — listed as a path is typed, ⇥ completes
  //   somewhere new                — typed, and offered as an explicit create
  //
  // A path starting ./ is a subfolder of wherever each frame already is.
  //
  // Digits are slots. With the palette open, 1-9 send the frames straight to
  // the destination on that digit and 0 clears a queued routing. A digit is
  // only a slot while nothing has been typed: every real destination starts
  // with /, ~, . or a letter, so a typed path is never ambiguous with a slot.
  // ⌥1-9 nails the row under the cursor to a digit, so it stops moving as
  // other folders are used.
  //
  // The field is a real <input>. It holds the text, the caret and the
  // selection, and the frame's keyboard hands it ← → ⌥← ⌘← Home End and
  // Backspace; ↑↓ walk the rows and ⏎ takes the one under the cursor.

  import { untrack } from "svelte";

  import { keyFor, routeNow } from "../lib/actions";
  import { clearDestination, message, setDestination } from "../lib/decisions";
  import { basename, expandTemplate, isTemplate, NO_TOKENS, resolve, standalone } from "../lib/destination";
  import type { Tokens } from "../lib/destination";
  import { exifCache, valueOf } from "../lib/exifcache.svelte";
  import { destinations, libraryFolders, palette, rank, routePort } from "../lib/palette.svelte";
  import type { DestinationDTO, DirEntryDTO, GroupDTO, LibraryFolderDTO } from "../lib/bindings";
  import { app } from "../lib/state.svelte";
  import PaletteFrame from "./PaletteFrame.svelte";

  /** What a row is: where it came from, and what picking it would mean. */
  type RowKind = "remembered" | "folder" | "disk" | "create";

  interface Row {
    /** The destination as it would be recorded — relative or absolute. */
    path: string;
    /** Why the row is here, or what it is. */
    meta: string;
    /** The digit that reaches it, 0 for none. */
    digit: number;
    pinned: boolean;
    kind: RowKind;
  }

  interface Group {
    title: string;
    hint: string;
    rows: Row[];
  }

  /** How many per-file lines the result block shows before it summarises. */
  const RESULT_LINES = 3;
  /** How many catalogued folders are offered at once. */
  const FOLDER_ROWS = 8;
  /** How many folders read off the disk are offered at once. */
  const DISK_ROWS = 12;

  let copying = $derived(palette.kind === "copy");
  let verb = $derived<"move" | "copy">(copying ? "copy" : "move");
  let typed = $derived(palette.query.trim());

  // Both lists are the backend's, so they are fetched when the palette opens
  // rather than held across the session: another window, an index pass or an
  // apply can change either.
  $effect(() => {
    void destinations.load();
    void libraryFolders.load();
  });

  let targets = $derived(app.targets);
  /** The frame a template is expanded against, to show one worked example. */
  let example = $derived(app.focused ?? targets[0] ?? null);

  /** A destination with the slash a completion leaves on it taken back off. */
  function tidy(path: string): string {
    const out = path.trim().replace(/\/+$/, "");
    return out === "" ? path.trim() : out;
  }

  /**
   * landingOf is where a destination puts the example frame: ./name beside
   * the frame itself, anything else as resolve has it. Deduplication runs on
   * this rather than on the spelling, since "2026/portraits" and the absolute
   * path to the same folder are one place.
   */
  function landingOf(path: string): string {
    const dest = tidy(path);
    if (dest === "." || dest.startsWith("./")) return `${example?.dir ?? ""}${dest.slice(1)}`;
    return resolve(dest, libraryFolders.root);
  }

  /* ---- the rows ---- */

  let remembered = $derived.by(() =>
    rank(palette.query, destinations.rows, (d: DestinationDTO) => [d.path, d.label]).map(
      (d): Row => ({
        path: d.path,
        meta: d.pinned ? "pinned" : d.useCount > 0 ? `used ${d.useCount}×` : "remembered",
        digit: d.digit,
        pinned: d.pinned,
        kind: "remembered",
      }),
    ),
  );

  /**
   * Whether what has been typed is a search or a path. A bare word is a search,
   * so the folder it names leads and ⏎ files into the library the user already
   * has; anything with a separator, a ~ or a token in it is a path being
   * written out, so what was typed leads and ⏎ means exactly that.
   */
  let searching = $derived(typed !== "" && !typed.includes("/") && !standalone(typed) && !isTemplate(typed));

  /**
   * The folder a path is being typed into, and the start of the name being
   * typed there. Null while the field is a search, a template or empty: only a
   * path being written out is read off the disk.
   */
  let typing = $derived.by(() => {
    if (typed === "" || searching || isTemplate(typed)) return null;
    const at = typed.lastIndexOf("/");
    if (at === -1) return null;
    return { parent: typed.slice(0, at + 1), prefix: typed.slice(at + 1).toLowerCase() };
  });

  /**
   * The subfolders of the folder being typed into. One listing per folder, not
   * per keystroke; a folder that cannot be listed — it does not exist yet — is
   * an empty list, which is what makes its row a create.
   */
  let disk = $state<{ parent: string; found: boolean; entries: DirEntryDTO[] }>({
    parent: "",
    found: false,
    entries: [],
  });
  let listing = 0;

  $effect(() => {
    const parent = typing?.parent ?? "";
    if (parent === "" || parent === untrack(() => disk.parent)) return;
    const seq = ++listing;
    const settle = (found: boolean, entries: DirEntryDTO[]) => {
      // A slower answer for a folder the user has typed past is dropped.
      if (seq === listing) disk = { parent, found, entries };
    };
    routePort.dirs(untrack(() => landingOf(parent))).then(
      (entries) => settle(true, entries ?? []),
      () => settle(false, []),
    );
  });

  let onDisk = $derived.by((): Row[] => {
    const at = typing;
    if (at === null || at.parent !== disk.parent) return [];
    const taken = new Set(remembered.map((r) => landingOf(r.path)));
    const out: Row[] = [];
    for (const entry of disk.entries) {
      if (!entry.name.toLowerCase().startsWith(at.prefix)) continue;
      const path = at.parent + entry.name;
      if (taken.has(landingOf(path))) continue;
      out.push({ path, meta: "on disk", digit: 0, pinned: false, kind: "disk" });
      if (out.length === DISK_ROWS) break;
    }
    return out;
  });

  /**
   * The catalogued folders that answer what has been typed, minus the ones
   * already offered above them.
   */
  let suggested = $derived.by(() => {
    const taken = new Set([...remembered, ...onDisk].map((r) => landingOf(r.path)));
    const out: Row[] = [];
    const matches = rank(palette.query, libraryFolders.rows, (f: LibraryFolderDTO) => [
      libraryFolders.destinationFor(f),
      f.name,
    ]);
    for (const f of matches) {
      const path = libraryFolders.destinationFor(f);
      if (path === "" || taken.has(landingOf(path))) continue;
      taken.add(landingOf(path));
      out.push({
        path,
        meta: `${f.frames} frame${f.frames === 1 ? "" : "s"} filed here`,
        digit: 0,
        pinned: false,
        kind: "folder",
      });
      if (out.length === FOLDER_ROWS) break;
    }
    return out;
  });

  /**
   * What was typed, as a row of its own. A path nobody has used before is
   * still a destination — typing one is the whole point of the field — but it
   * is offered as a create rather than quietly treated as a match, so filing
   * into a new folder is something the user chose rather than something a typo
   * did. A path that ends in a folder the disk already has is not a create,
   * and says so.
   */
  let asTyped = $derived.by((): Row | null => {
    if (typed === "") return null;
    const path = tidy(typed);
    const landing = landingOf(path);
    if ([...remembered, ...onDisk, ...suggested].some((r) => landingOf(r.path) === landing)) return null;
    const exists = typed.endsWith("/") && typing !== null && typing.parent === disk.parent && disk.found;
    if (exists) return { path, meta: "on disk", digit: 0, pinned: false, kind: "disk" };
    return {
      path,
      meta: isTemplate(typed) ? "create per frame" : "create and use",
      digit: 0,
      pinned: false,
      kind: "create",
    };
  });

  let groups = $derived.by(() => {
    const own: Group =
      asTyped?.kind === "disk"
        ? { title: "This folder", hint: "already on the disk", rows: [asTyped] }
        : { title: "New folder", hint: "created when the frames arrive", rows: asTyped === null ? [] : [asTyped] };
    const inside: Group = { title: "On disk", hint: "⇥ completes", rows: onDisk };
    const mru: Group = { title: "Destinations", hint: "recent and pinned · 1–9", rows: remembered };
    const folders: Group = { title: "Library folders", hint: "already in the catalogue", rows: suggested };
    const order = searching ? [mru, folders, own] : [own, inside, mru, folders];
    return order.filter((g) => g.rows.length > 0);
  });

  let rows = $derived(groups.flatMap((g) => g.rows));
  let cursor = $derived(Math.min(palette.index, Math.max(0, rows.length - 1)));
  let chosen = $derived(rows[cursor] ?? null);

  /* ---- what would happen ---- */

  /** Every file the destination would take, RAW and JPEG halves alike. */
  let files = $derived.by(() => {
    const out: string[] = [];
    for (const g of targets) {
      if (g.rawPath !== "") out.push(g.rawPath);
      if (g.jpegPath !== "") out.push(g.jpegPath);
    }
    return out;
  });

  let sidecars = $derived(targets.reduce((n, g) => n + g.sidecars, 0));

  /** A template naming the camera needs the metadata to show a real example. */
  $effect(() => {
    if (chosen === null || example === null) return;
    if (!chosen.path.includes("{camera}") && !chosen.path.includes("{lens}")) return;
    exifCache.request([example]);
  });

  function tokensFor(g: GroupDTO | null): Tokens {
    if (g === null) return NO_TOKENS;
    const primary = g.rawPath !== "" ? g.rawPath : g.jpegPath;
    const dot = primary.lastIndexOf(".");
    const shot = new Date(g.shot);
    const metadata = exifCache.of(g);
    return {
      shot: g.shot !== "" && !Number.isNaN(shot.getTime()) ? shot : null,
      stem: g.stem,
      ext: dot === -1 ? "" : primary.slice(dot + 1).toLowerCase(),
      camera: valueOf(metadata, "Model") || valueOf(metadata, "Make"),
      lens: valueOf(metadata, "LensModel"),
    };
  }

  /**
   * Where the frames under the cursor would actually land: the destination
   * expanded against the example frame if it is a template, then resolved.
   */
  let landing = $derived.by(() => {
    if (chosen === null) return { folder: "", expanded: "", unanswered: [] as string[], error: "" };
    if (!isTemplate(chosen.path)) {
      return { folder: landingOf(chosen.path), expanded: "", unanswered: [], error: "" };
    }
    const out = expandTemplate(chosen.path, tokensFor(example));
    if (out.error !== "") return { folder: "", expanded: "", unanswered: out.unanswered, error: out.error };
    if (out.path === "") {
      return {
        folder: "",
        expanded: "",
        unanswered: out.unanswered,
        error: "this frame answers none of the template's tokens",
      };
    }
    return {
      folder: landingOf(out.path),
      expanded: out.path,
      unanswered: out.unanswered,
      error: "",
    };
  });

  /** How the destination is written, which is what decides where it lands. */
  let shape = $derived.by(() => {
    if (chosen === null) return "";
    if (chosen.path.startsWith("./")) return "beside each frame";
    if (standalone(chosen.path)) return "absolute path";
    if (libraryFolders.root === "") return "library-relative";
    return `library-relative · under ${libraryFolders.root}`;
  });

  /* ---- doing it ---- */

  /** recall files the destination in the palette's memory, and pins it if asked. */
  async function recall(path: string, pin: boolean) {
    try {
      await destinations.use(path);
      if (pin) await destinations.pin(path, true);
    } catch (err) {
      // The frames went either way; only the palette's memory of the place
      // failed, and saying so beats a list that silently never grows.
      app.notify(`could not remember ${path}: ${message(err)}`, "error");
    }
  }

  /**
   * assign sends the target frames to path — now, unless queue is set, in
   * which case it records the route and leaves the files for the apply. The
   * verb is the one the palette was opened with, so pressing m and pressing c
   * are two different decisions rather than two names for the same one.
   */
  async function assign(path: string, how: { pin?: boolean; queue?: boolean } = {}) {
    if (targets.length === 0) {
      app.notify("no frames to route");
      return;
    }
    const dest = tidy(path);
    if (dest === ".") {
      app.notify("the frames are already there");
      return;
    }
    // Read before the palette closes: the verb is derived from which palette
    // is up, and with none up it would read as a move — a copy that deleted
    // the originals.
    const by = verb;
    if (how.queue === true) {
      const routed = setDestination(dest, by);
      if (routed === 0) return;
      palette.close();
      await recall(dest, how.pin === true);
      app.notify(`${routed} frame(s) queued to ${by} → ${dest} · ${keyFor("apply")} applies`);
      return;
    }
    palette.close();
    if (await routeNow(dest, by)) await recall(dest, how.pin === true);
  }

  function run(alt: boolean) {
    if (chosen === null) {
      app.notify("type a destination first");
      return;
    }
    // ⌥⏎ is the same journey with the destination pinned, which is the
    // keyboard-only way to promote one above the recent list.
    void assign(chosen.path, { pin: alt });
  }

  /**
   * slot sends the frames straight to the destination on a digit, or clears a
   * queued routing on 0. The list is fetched as the palette opens, and a digit
   * can beat it: the press waits for the list rather than reporting an empty
   * slot that is about to be full.
   */
  async function slot(digit: number) {
    if (digit === 0) {
      const cleared = clearDestination();
      if (cleared > 0) {
        palette.close();
        app.notify(`${cleared} frame(s) staying put`);
      }
      return;
    }
    if (!destinations.loaded) await destinations.load();
    const found = destinations.forDigit(digit);
    if (found === null) {
      app.notify(`nothing on ${digit} yet`);
      return;
    }
    await assign(found.path);
  }

  /**
   * bind nails the row under the cursor to a digit, or releases it with 0. A
   * bound destination keeps its digit however many others are used after it.
   */
  async function bind(digit: number) {
    if (chosen === null) return;
    const path = tidy(chosen.path);
    try {
      if (!destinations.has(path)) await destinations.use(path);
      await destinations.bind(path, digit);
      app.notify(digit === 0 ? `${path} released from its digit` : `${path} is on ${digit} now`);
    } catch (err) {
      app.notify(`could not bind ${path}: ${message(err)}`, "error");
    }
  }

  /** forget drops the remembered row under the cursor from the list. */
  async function forget() {
    if (chosen === null || chosen.kind !== "remembered") {
      app.notify("only a remembered destination can be forgotten");
      return;
    }
    try {
      await destinations.forget(chosen.path);
      app.notify(`forgot ${chosen.path}`);
    } catch (err) {
      app.notify(`could not forget ${chosen.path}: ${message(err)}`, "error");
    }
  }

  /**
   * complete is ⇥: the field becomes the folder under the cursor with a slash
   * after it, ready for the next level. On the row for what was typed it takes
   * the first folder the disk offers instead, which is what completing means.
   */
  function complete() {
    const target = chosen !== null && chosen === asTyped ? (onDisk[0] ?? chosen) : chosen;
    if (target === null) return;
    palette.query = `${tidy(target.path)}/`;
    palette.index = 0;
  }

  /** browse hands the choice to the native folder chooser. */
  async function browse() {
    try {
      const picked = await routePort.pick();
      if (picked !== "") await assign(picked);
    } catch (err) {
      app.notify(`could not open the folder chooser: ${message(err)}`, "error");
    }
  }

  /**
   * The keys that are this palette's alone, taken before the frame's shared
   * keyboard sees them. Digits are only slots while the field is empty: once a
   * path is being typed they are part of it — 2026 is a folder name.
   */
  function onKeydown(e: KeyboardEvent) {
    const claim = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    const primary = e.metaKey || e.ctrlKey;
    if (e.key === "Tab") {
      claim();
      complete();
      return;
    }
    if (e.key === "Enter" && e.shiftKey && !primary) {
      claim();
      if (chosen === null) app.notify("type a destination first");
      else void assign(chosen.path, { queue: true, pin: e.altKey });
      return;
    }
    if (e.key === "Backspace" && e.shiftKey && !primary) {
      claim();
      void forget();
      return;
    }
    if (primary && e.key.toLowerCase() === "o") {
      claim();
      void browse();
      return;
    }
    // Option rewrites the digit row on macOS — ⌥1 arrives as "¡" — so the
    // digit is read off the physical key.
    const held = /^Digit([0-9])$/.exec(e.code);
    if (e.altKey && !primary && held !== null) {
      claim();
      void bind(Number(held[1]));
      return;
    }
    if (palette.query !== "" || primary || e.altKey) return;
    if (!/^[0-9]$/.test(e.key)) return;
    claim();
    void slot(Number(e.key));
  }
</script>

<svelte:document onkeydowncapture={onKeydown} />

<PaletteFrame width={760} label="{verb} frames to a destination" count={rows.length} onrun={run}>
  {#snippet header()}
    <div class="stack">
      <div class="line">
        <span class="badge">{copying ? "COPY" : "MOVE"}</span>
        <span class="title">
          {verb}
          {targets.length}
          frame{targets.length === 1 ? "" : "s"} to…
        </span>
        <span class="spacer"></span>
        <span class="count">
          {files.length} file{files.length === 1 ? "" : "s"}
          {#if sidecars > 0}· {sidecars} sidecar{sidecars === 1 ? "" : "s"}{/if}
        </span>
      </div>
      <div class="line">
        <span class="prompt">›</span>
        <input
          class="field"
          data-palette-field
          type="text"
          autocomplete="off"
          autocorrect="off"
          spellcheck="false"
          aria-label="destination"
          placeholder="type a path (⇥ completes), search the library, or press a digit"
          bind:value={palette.query}
          oninput={() => (palette.index = 0)}
        />
      </div>
    </div>
  {/snippet}

  {#snippet chips()}
    <span class="chip on">the whole frame travels · sidecars too</span>
    {#if copying}
      <span class="chip on">the original stays where it is</span>
    {:else}
      <!-- The one chip that is a warning: a move is the only journey that
           takes the photograph away from where it is now. -->
      <span class="chip warn">the original leaves this folder</span>
    {/if}
    <span class="chip">never overwrites</span>
    <span class="chip">{keyFor("undo")} takes it back</span>
  {/snippet}

  {#snippet body()}
    {#if isTemplate(palette.query)}
      <div class="tokens">
        <span class="tlabel">template</span>
        <span class="thint">
          {"{date:2006-01-02}"} · {"{camera}"} · {"{lens}"} · {"{stem}"} · {"{ext}"} — one folder per frame
        </span>
      </div>
    {/if}
    {#if !destinations.loaded}
      <p class="none">reading the destination list…</p>
    {:else if destinations.error !== ""}
      <p class="none">could not read the destinations: {destinations.error}</p>
    {:else if rows.length === 0}
      <p class="none">no destination yet — type one, or browse for a folder</p>
    {/if}
    {#each groups as group (group.title)}
      <div class="section">
        <span class="stitle">{group.title}</span>
        <span class="rule"></span>
        <span class="shint">{group.hint}</span>
      </div>
      {#each group.rows as row (row.kind + ":" + row.path)}
        {@const index = rows.indexOf(row)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="row"
          class:at={index === cursor}
          data-destination={row.path}
          data-kind={row.kind}
          onmouseenter={() => (palette.index = index)}
          onclick={(e) => void assign(row.path, { queue: e.shiftKey })}
        >
          <span class="icon">
            {row.kind === "create" ? "+" : row.pinned ? "★" : row.kind === "folder" ? "▪" : row.kind === "disk" ? "▫" : "▸"}
          </span>
          <span class="rpath">{row.path}</span>
          <span class="rmeta">{row.meta}</span>
          <span class="chords">
            {#if row.digit > 0}<span class="cap slot">{row.digit}</span>{/if}
            {#if index === cursor}<span class="cap">⏎</span>{/if}
          </span>
        </div>
      {/each}
    {/each}
    {#if libraryFolders.loaded && libraryFolders.error !== ""}
      <p class="none">no folders to suggest: {libraryFolders.error}</p>
    {/if}
  {/snippet}

  {#snippet footer()}
    <div class="section tight">
      <span class="stitle">Lands in</span>
      <span class="rule"></span>
      <span class="shint">⏎ does it now · ⇧⏎ waits for the apply</span>
    </div>
    {#if chosen === null}
      <p class="pending">pick a destination to see where the frames would land</p>
    {:else}
      <div class="dest">
        <span class="sign">→</span>
        {#if landing.error !== ""}
          <span class="warn">{landing.error}</span>
        {:else}
          <span class="folder">{landing.folder}</span>
          <span class="shape">{shape}</span>
        {/if}
      </div>
      {#if landing.expanded !== ""}
        <p class="more">
          {chosen.path} expands per frame · {example === null ? "no frame to show" : `e.g. ${example.stem} → ${landing.expanded}`}
          {#if landing.unanswered.length > 0}· this frame answers no {landing.unanswered.join(", ")}{/if}
        </p>
      {/if}
      {#if landing.folder !== ""}
        {#each files.slice(0, RESULT_LINES) as file (file)}
          <div class="line-file">
            <span class="from">{file}</span>
            <span class="arrow">→</span>
            <span class="to">{landing.folder}/{basename(file)}</span>
          </div>
        {/each}
        {#if files.length > RESULT_LINES}
          <p class="more">and {files.length - RESULT_LINES} more</p>
        {/if}
      {/if}
    {/if}
    <p class="keys">
      1–9 slot · ⌥1–9 binds the row to a digit · ⌥⏎ pins · ⇧⌫ forgets · 0 clears a queued route
    </p>
    <div class="buttons">
      <span class="cancel">esc cancel</span>
      <span class="spacer"></span>
      <button type="button" class="secondary" onclick={() => void browse()}>browse… ⌘O</button>
      <button
        type="button"
        class="secondary"
        disabled={chosen === null}
        onclick={() => chosen !== null && void assign(chosen.path, { queue: true })}
      >
        queue for apply ⇧⏎
      </button>
      <button type="button" class="primary" disabled={chosen === null} onclick={() => run(false)}>
        {verb} now ⏎
      </button>
    </div>
  {/snippet}
</PaletteFrame>

<style>
  .stack {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }

  .line {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .badge {
    flex: 0 0 auto;
    padding: 3px 8px;
    border-radius: 4px;
    background: var(--accent-wash-18);
    color: var(--accent);
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
  }

  .title {
    flex: 0 0 auto;
    font-size: 11.5px;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .prompt {
    flex: 0 0 auto;
    font-size: 14px;
    color: var(--accent);
  }

  .field {
    flex: 1;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    outline: none;
    font: inherit;
    font-size: 14px;
    color: var(--text-hi);
    caret-color: var(--accent);
  }

  .field::placeholder {
    color: var(--text-ghost);
  }

  .spacer {
    flex: 1;
  }

  .count {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--text-dim);
    white-space: nowrap;
  }

  .chip {
    padding: 4px 9px;
    border-radius: 4px;
    background: var(--bg-field);
    border: 1px solid var(--border-strong);
    font-size: 10.5px;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .chip.on {
    background: var(--accent-wash-16);
    border-color: var(--accent);
    color: var(--accent);
    font-weight: 700;
  }

  .chip.warn {
    background: var(--amber-wash-16);
    border-color: var(--amber);
    color: var(--amber);
    font-weight: 700;
  }

  .tokens {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 9px 16px 0;
  }

  .tlabel {
    flex: 0 0 auto;
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--accent-wash-16);
    color: var(--accent);
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .thint {
    min-width: 0;
    font-size: 10.5px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .section {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 9px 16px 5px;
  }

  .section.tight {
    padding: 0 0 6px;
  }

  .stitle {
    font-size: 9.5px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-faint);
    white-space: nowrap;
  }

  .rule {
    flex: 1;
    height: 1px;
    background: var(--border-faint);
  }

  .shint {
    font-size: 9.5px;
    color: var(--text-ghost);
    white-space: nowrap;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 36px;
    padding: 0 16px;
    cursor: pointer;
  }

  .row.at {
    background: var(--bg-row-active);
    box-shadow: var(--focus-edge);
  }

  .icon {
    flex: 0 0 14px;
    font-size: 11px;
    color: var(--text-dim);
  }

  .row.at .icon {
    color: var(--accent);
  }

  .rpath {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row.at .rpath {
    color: var(--text-hi);
  }

  .rmeta {
    flex: 0 0 auto;
    font-size: 10.5px;
    color: var(--text-ghost);
    white-space: nowrap;
  }

  .chords {
    flex: 0 0 auto;
    display: flex;
    gap: 3px;
    min-width: 22px;
    justify-content: flex-end;
  }

  .cap {
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--bg-field);
    border: 1px solid var(--border-strong);
    font-size: 10.5px;
    font-weight: 600;
    color: var(--text-2);
  }

  .cap.slot {
    background: var(--accent-wash-16);
    border-color: var(--accent);
    color: var(--accent);
  }

  .none {
    margin: 0;
    padding: 18px 16px;
    font-size: 11.5px;
    color: var(--text-ghost);
  }

  .dest {
    display: flex;
    align-items: baseline;
    gap: 9px;
    min-width: 0;
    padding-bottom: 3px;
  }

  .folder {
    min-width: 0;
    font-size: 12.5px;
    color: var(--keep-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .shape {
    flex: 0 0 auto;
    font-size: 10px;
    color: var(--text-ghost);
    white-space: nowrap;
  }

  .warn {
    font-size: 11.5px;
    color: var(--cut-text);
  }

  .line-file {
    display: flex;
    align-items: center;
    gap: 11px;
    font-size: 11px;
    line-height: 1.7;
  }

  .sign {
    flex: 0 0 12px;
    font-weight: 700;
    color: var(--accent);
  }

  .from {
    flex: 1;
    min-width: 0;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    text-align: left;
  }

  .arrow {
    flex: 0 0 auto;
    color: var(--text-ghost);
  }

  .to {
    flex: 1;
    min-width: 0;
    color: var(--keep-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    text-align: left;
  }

  .pending,
  .more,
  .keys {
    margin: 0;
    font-size: 10.5px;
    color: var(--text-ghost);
  }

  .keys {
    padding-top: 7px;
  }

  .buttons {
    display: flex;
    align-items: center;
    gap: 10px;
    padding-top: 9px;
  }

  .cancel {
    font-size: 10.5px;
    color: var(--text-dim);
    white-space: nowrap;
  }

  .secondary {
    padding: 6px 12px;
    border-radius: 5px;
    background: var(--bg-field);
    border: 1px solid var(--border-strong);
    font: inherit;
    font-size: 11px;
    color: var(--text-muted);
    white-space: nowrap;
    cursor: pointer;
  }

  .primary {
    padding: 6px 14px;
    border: 0;
    border-radius: 5px;
    background: var(--accent);
    color: var(--on-accent);
    font: inherit;
    font-size: 11px;
    font-weight: 700;
    white-space: nowrap;
    cursor: pointer;
  }

  .secondary:disabled,
  .primary:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
