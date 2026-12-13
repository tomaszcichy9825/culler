// The things the keyboard layer and the buttons both call. Everything that
// talks to the backend goes through here so the busy flag, the error banner
// and the toast are handled in one place.
//
// The bottom of this file is the action registry: every action the user can
// take, declared once, with the code that runs it. The keymap dispatch and the
// command palette both read that one list, so an action cannot exist on a key
// without also being reachable from the palette.

import { tick } from "svelte";

import { Clipboard, Events } from "@wailsio/runtime";

import { sortRows, table } from "../components/TableView.svelte";

import { ApplyService, ConfigService, LibraryService, XMPExportService } from "./bindings";
import {
  clearVerdict,
  flush,
  forgetHistory,
  message,
  redoDecision,
  setRating,
  setVerdict,
  toggleMask,
  undoDecision,
} from "./decisions";
import { exifState } from "./exif.svelte";
import { geotag } from "./geotag.svelte";
import { importState } from "./import.svelte";
import { formatChord } from "./keymap";
import { frameToGroup, library } from "./library.svelte";
import type { BatchDTO, GroupDTO, RouteRef } from "./bindings";
import type { CatalogFrame } from "./library.svelte";
import { mapState } from "./map.svelte";
import { palette, routePort } from "./palette.svelte";
import { forget, remember, stored } from "./persist";
import { rejects } from "./rejects.svelte";
import { settings } from "./settings.svelte";
import { CONTACT_SHEET, LOUPE_FIRST, MODES, shell } from "./shell.svelte";
import type { Pane } from "./shell.svelte";
import { gridSort } from "./sort.svelte";
import {
  app,
  applyHashPatches,
  clearRouting,
  DEFAULT_SLOW_SCAN_SECONDS,
  groupKey,
  loupe,
  picker,
  tree,
  withoutFrames,
} from "./state.svelte";
import type { FrameMods, HashPatch } from "./state.svelte";
import { MAX_RATING } from "./verdict";
import type { Half } from "./verdict";

/** Where the last opened folder is remembered, so a relaunch lands back in it. */
const LAST_FOLDER = "culler.lastFolder";
/**
 * Where the tree's folders used to live. The catalogue holds them now; this is
 * read once, handed over, and cleared — see migrateRoots.
 */
const ROOTS = "culler.roots";

export function lastFolder(): string {
  return stored(LAST_FOLDER, (raw) => raw, "");
}

/**
 * migrateRoots hands the folders a previous version kept in local storage to
 * the catalogue, once, and forgets them. From then on the catalogue is the
 * only place the sidebar's folders live: a root registered on one launch is
 * still there on the next without the frontend remembering anything.
 *
 * A migration that cannot write to storage still registers the roots. The
 * worst case is doing it again next launch, and registering a root the
 * catalogue already covers is a no-op.
 */
export async function migrateRoots() {
  // A malformed value throws inside the parser, which stored() answers with
  // the fallback: nothing to migrate.
  const saved = stored<string[]>(
    ROOTS,
    (raw) => {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
    },
    [],
  );

  await library.loadRoots();
  if (saved.length > 0) await library.adopt(saved);
  forget(ROOTS);
}

function rememberFolder(dir: string) {
  remember(LAST_FOLDER, dir);
}

/**
 * addRoot brings a folder into the catalogue so the sidebar can get back to
 * it. Opening a folder does this on its own, so this is the announcement of an
 * intent rather than the only route in: a folder already covered by a root is
 * a no-op, and nothing is indexed until a pass is asked for.
 */
export function addRoot(dir: string) {
  void library.registerIfNew(dir);
}

/** pickRoot opens the native chooser and adds what comes back. */
export async function pickRoot() {
  try {
    const chosen = await LibraryService.PickFolder();
    if (chosen === "") return;
    // Opening the chosen folder is leaving the search, exactly as opening one
    // from the tree or a session is: the grid has to be the folder's again
    // before the stream starts filling it.
    library.closeSearch();
    // addRoot registers and indexes: a folder the user deliberately added is
    // one they want counted, which is not true of one they merely opened.
    await library.addRoot(chosen);
    await openFolder(chosen);
  } catch (err) {
    app.notify(`could not open the folder chooser: ${message(err)}`, "error");
  }
}

/**
 * Bindings for actions the configuration does not know about yet. The Go
 * config owns the keymap, so anything added here is a fallback only: a chord
 * the user has already bound to something else keeps its configured meaning.
 */
const FRONTEND_BINDINGS: Record<string, string[]> = {
  // Modes come first deliberately. Off macOS "ctrl+n" and "mod+n" are the same
  // chord, and where the two collide the mode is the one that should answer —
  // panes keep their shift+mod alternative for exactly that case.
  "mode-cull": ["ctrl+1"],
  "mode-map": ["ctrl+2"],
  "mode-import": ["ctrl+3"],
  "pane-left": ["mod+1", "shift+mod+1"],
  "pane-centre": ["mod+2", "shift+mod+2"],
  "pane-right": ["mod+3", "shift+mod+3"],
  "layout-1": ["alt+1"],
  "layout-2": ["alt+2"],
  "layout-3": ["alt+3"],
  // Not s: that is toggle-select's, and a fallback whose chord is taken is
  // dropped — which left the sidebar with no key at all.
  "toggle-sidebar": ["mod+b"],
  "focus-path": ["o"],
  "focus-tree": ["t"],
  "add-root": ["shift+o"],
  "copy-path": ["y"],
};

/**
 * loadSettings reads the configuration the UI depends on — the key bindings,
 * the slow-scan threshold and the culling semantics — in a single call.
 * Failure is survivable: the stock bindings and defaults apply and the user is
 * told.
 */
/**
 * The stock bindings, mirroring the backend's DefaultKeymap. They are the
 * floor: when the config cannot be read the app is still fully usable rather
 * than left with keys that only change modes.
 */
const DEFAULT_KEYMAP: Record<string, string[]> = {
  "focus-left": ["ArrowLeft"],
  "focus-right": ["ArrowRight"],
  "focus-up": ["ArrowUp"],
  "focus-down": ["ArrowDown"],
  "cycle-layout": ["Tab"],
  "toggle-loupe": ["space"],
  "toggle-select": ["s"],
  "select-all": ["mod+a"],
  escape: ["Escape"],
  "verdict-keep": ["k"],
  "verdict-cut": ["x"],
  "verdict-clear": ["u"],
  "mask-toggle-raw": ["r"],
  "mask-toggle-jpeg": ["j"],
  "rate-1": ["1"],
  "rate-2": ["2"],
  "rate-3": ["3"],
  "rate-4": ["4"],
  "rate-5": ["5"],
  "rate-clear": ["0"],
  "copy-palette": ["c"],
  "move-palette": ["m"],
  "filter-palette": ["f"],
  zoom: ["z"],
  apply: ["Enter"],
  undo: ["mod+z"],
  redo: ["shift+mod+z"],
  "command-palette": ["mod+k"],
  search: ["/"],
  "keymap-overlay": ["?"],
  "open-settings": ["mod+,"],
  "enter-compare": ["shift+c"],
  "write-metadata": ["mod+s"],
};

export async function loadSettings() {
  const keymap: Record<string, string[]> = { ...DEFAULT_KEYMAP };
  let slowScanSeconds = DEFAULT_SLOW_SCAN_SECONDS;
  try {
    const cfg = await ConfigService.Get();
    for (const [action, chords] of Object.entries(cfg.keymap ?? {})) {
      keymap[action] = chords ?? [];
    }
    // The backend rejects anything below 1, so a smaller value here means a
    // payload that never came from a valid config.
    const configured = cfg.behaviour?.slowScanHintSeconds;
    if (typeof configured === "number" && configured >= 1) slowScanSeconds = configured;

    // These two decide what a verdict means, so the badges are wrong without
    // them. An unrecognised value keeps the default rather than being trusted.
    const mask = cfg.behaviour?.defaultKeepMask;
    if (mask === "rj" || mask === "r" || mask === "j") app.defaultKeepMask = mask;
    const cut = cfg.behaviour?.cutRemoves;
    if (cut === "both" || cut === "masked") app.cutRemoves = cut;
    const bulk = cfg.behaviour?.bulkConfirmThreshold;
    if (typeof bulk === "number" && bulk >= 0) app.bulkConfirmThreshold = bulk;
  } catch (err) {
    app.notify(`could not read settings: ${message(err)}`, "error");
  }
  app.slowScanSeconds = slowScanSeconds;

  // EXIF stopped being a mode when its editing moved into the inspector. A
  // config saved before that may still bind the retired action; the entry is
  // dropped so its chord — stock ⌃2 — frees up for the mode that owns it now
  // rather than shadowing it as a binding nothing answers to.
  delete keymap["mode-exif"];

  const taken = new Set(Object.values(keymap).flat());
  for (const [action, chords] of Object.entries(FRONTEND_BINDINGS)) {
    if (action in keymap) continue;
    const free = chords.filter((c) => !taken.has(c));
    if (free.length > 0) keymap[action] = free;
  }
  app.keymap = keymap;
}

/**
 * Scans are serialised by this counter rather than by cancelling: a folder
 * switch while a slow one is still running must not have the older scan's
 * result land on top of the newer one's. The last request issued is the only
 * one allowed to touch the state, whichever order they come back in.
 */
let scanSeq = 0;

interface ScanOptions {
  /** Whether to record the folder as the one to reopen next launch. */
  remember: boolean;
  /** Whether to reset the view and say something about an empty folder. */
  announce: boolean;
}

async function scan(dir: string, { remember, announce }: ScanOptions) {
  // Validate before burning a sequence number: bumping scanSeq for a request
  // that goes nowhere would orphan the live stream — finishScan and the
  // watchdog both compare against scanSeq and would skip, leaving the app
  // busy forever.
  const target = dir.trim();
  if (target === "") return;
  const seq = ++scanSeq;

  app.busy = true;
  app.scanning = target;
  app.scanSlow = false;
  app.scanProgress = null;
  app.scanProgressDir = null;
  const slow = setTimeout(() => {
    if (seq === scanSeq) app.scanSlow = true;
  }, app.slowScanSeconds * 1000);

  try {
    // Decisions from the folder being left have to land before it is replaced.
    await flush();
    // The walk hands frames over in name order and cannot know when a
    // photograph was taken, so a newest-first sheet asks for them backwards:
    // otherwise every batch lands above what is already painted and shoves
    // the page down while the folder loads.
    const ticket = await LibraryService.OpenFolderStream(target, gridSort.descending);
    // Two guards, because two clocks disagree. scanSeq is this side's order of
    // intent; ticket.seq is the backend's order of begin(), which is what
    // actually decides whose stream it cancelled. A ticket the backend has
    // already superseded would install a token it will never emit against, so
    // it is dropped even if it is still the newest this side asked for.
    if (seq !== scanSeq || ticket.seq < installedSeq) {
      clearTimeout(slow);
      // This ticket will never own the state, so anything already buffered
      // against its token is dead and must not leak or drain into a later scan.
      bufferedScans.delete(ticket.token);
      return;
    }
    installedSeq = ticket.seq;
    clearTimeout(watchdog);
    // A stream that goes silent — a scan the backend cancelled without a done,
    // or one that stalled — must not leave the UI busy forever. The timer is
    // re-armed by every frame that arrives (bumpWatchdog), so it only fires on
    // real silence, not on a scan that is simply long.
    watchdog = armWatchdog(ticket.token, seq);
    // The stream owns the state from here: frames and identities arrive as
    // events carrying this token, and the done event ends the scan. The slow
    // timer is handed over with the rest.
    stream = { token: ticket.token, seq, dir: ticket.dir, announce, slow, watchdog };
    app.beginStreamedFolder(ticket.dir, ticket.network);
    // With a search holding the grid the stream fills the set-aside list, so
    // a new folder's frames must start it afresh rather than append to the
    // folder that was left.
    if (library.searchOpen) preSearchGroups = [];
    app.network[ticket.dir] = ticket.network;
    if (announce) {
      // Loupe-first is a loupe: the arrows step one frame and z zooms, which
      // both read the view. A relaunch into that layout must say so too.
      app.view = shell.layouts.cull === LOUPE_FIRST ? "loupe" : "grid";
      app.resetZoom();
    }
    if (remember) rememberFolder(ticket.dir);
    // Anything the backend already emitted for this token — a folder small
    // enough to finish before the ticket came back — is waiting; replay it now,
    // after the folder state is set up, so drained frames are not cleared under
    // them and a buffered done can end the open cleanly.
    drainBuffered(ticket.token);
  } catch (err) {
    clearTimeout(slow);
    if (seq !== scanSeq) return;
    app.error = message(err);
    app.busy = false;
    app.scanning = null;
    app.scanSlow = false;
    app.scanProgress = null;
    app.scanProgressDir = null;
  }
}

/** The highest backend begin-sequence installed, so a superseded one is dropped. */
let installedSeq = 0;
/** Cleared and re-armed on every open; fires if a stream goes silent. */
let watchdog: ReturnType<typeof setTimeout> | undefined;
const SCAN_WATCHDOG_MS = 60_000;

/** armWatchdog builds the silence timer that ends a stream that stops speaking. */
function armWatchdog(token: string, seq: number): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    if (stream?.token === token && seq === scanSeq) {
      stream = null;
      app.busy = false;
      app.scanning = null;
      app.scanSlow = false;
      app.notify("the scan stopped responding — try opening the folder again", "error");
    }
  }, SCAN_WATCHDOG_MS);
}

/**
 * bumpWatchdog restarts the silence timer whenever the stream shows a sign of
 * life. Without it the watchdog was a hard deadline: a large card over a slow
 * share that took longer than the timeout to walk was declared dead mid-stream,
 * and every frame after it was buffered and lost.
 */
function bumpWatchdog() {
  if (stream === null) return;
  clearTimeout(stream.watchdog);
  stream.watchdog = armWatchdog(stream.token, stream.seq);
}

/**
 * The stream the state currently belongs to. Events carrying any other token
 * are a scan the user has already left and change nothing.
 */
let stream: {
  token: string;
  seq: number;
  dir: string;
  announce: boolean;
  slow: ReturnType<typeof setTimeout>;
  watchdog: ReturnType<typeof setTimeout>;
} | null = null;

/** A frame a caller wants focused once the stream that owns it identifies it. */
let pendingFocus: { token: string; hash: string } | null = null;

/** focusWhenHashed asks for hash to be focused, bound to the current stream. */
function focusWhenHashed(hash: string) {
  // A fast folder can finish before this is called: its frames are already
  // loaded and identified, and its stream has ended, so focus the target now
  // rather than binding to a stream that will never emit again.
  const i = app.allGroups.findIndex((g) => g.hash !== "" && g.hash === hash);
  if (i >= 0) {
    app.setFocus(i);
    return;
  }
  if (stream === null) return;
  pendingFocus = { token: stream.token, hash };
  tryPendingFocus();
}

/**
 * tryPendingFocus focuses the awaited frame once it has arrived and been
 * identified — but only while the stream that requested it is still the one
 * on screen. The frame is looked for in the whole folder, so a live filter
 * cannot hide the target from the search; but setFocus indexes the filtered
 * view, so the find has to be resolved into app.groups before it is used —
 * an allGroups index handed to setFocus lands on whatever frame happens to
 * sit at that position of the filtered list.
 */
function tryPendingFocus() {
  if (pendingFocus === null || stream === null || pendingFocus.token !== stream.token) return;
  const found = app.allGroups.find((g) => g.hash !== "" && g.hash === pendingFocus?.hash);
  if (found === undefined) return;
  pendingFocus = null;
  const key = groupKey(found);
  // The filtered list is derived by an effect, which runs a tick after the
  // stream that just landed the frame — resolving now would miss a frame no
  // filter hides. After the tick, absence means the filter really hid it.
  void tick().then(() => {
    const i = app.groups.findIndex((g) => groupKey(g) === key);
    if (i >= 0) app.setFocus(i);
    else app.notify("that frame is hidden by the current filter");
  });
}

/**
 * streamFrames is the list the running scan fills. It is the grid's own list,
 * unless a search has taken the grid over — then the folder's frames are held
 * in the search buffer and the stream keeps filling that, so the frames it
 * finds are all there when the search closes.
 */
function streamFrames(frames: GroupDTO[]) {
  if (library.searchOpen) preSearchGroups = [...preSearchGroups, ...frames];
  else app.appendFrames(frames);
}

function streamHashes(patches: HashPatch[]) {
  if (library.searchOpen) applyHashPatches(preSearchGroups, patches);
  else app.patchHashes(patches);
}

/**
 * A scan's events, held until its stream is installed. A small folder can be
 * walked and finished on the backend before `await OpenFolderStream` has even
 * returned the ticket, so its frames and its done event arrive while `stream`
 * is still null. Dropping them left the open stuck on "scanning" forever;
 * instead they wait here by token and are drained the moment the stream that
 * owns them is installed.
 */
interface BufferedScan {
  frames: GroupDTO[];
  hashes: HashPatch[];
  done: ScanDoneEvent | null;
}

/** The shape of a scan:done event, as this module reads it. */
interface ScanDoneEvent {
  token: string;
  error: string;
}

const bufferedScans = new Map<string, BufferedScan>();

/** seqOfToken pulls the backend sequence out of a "scan-<n>" token. */
function seqOfToken(token: string): number {
  const m = /scan-(\d+)/.exec(token);
  return m === null ? -1 : Number(m[1]);
}

function bufferFor(token: string): BufferedScan {
  let b = bufferedScans.get(token);
  if (b === undefined) {
    b = { frames: [], hashes: [], done: null };
    bufferedScans.set(token, b);
  }
  return b;
}

/**
 * drainBuffered replays whatever arrived for token before its stream was
 * installed, in order, then forgets it and every superseded token — a buffer
 * for a scan an install has moved past can never be claimed.
 */
function drainBuffered(token: string) {
  const b = bufferedScans.get(token);
  if (b !== undefined) {
    if (b.frames.length > 0) streamFrames(b.frames);
    if (b.hashes.length > 0) {
      streamHashes(b.hashes);
      tryPendingFocus();
    }
    if (b.done !== null) finishScan(b.done);
  }
  const installed = seqOfToken(token);
  for (const key of bufferedScans.keys()) {
    if (seqOfToken(key) <= installed) bufferedScans.delete(key);
  }
}

/** finishScan ends the open the done event belongs to, if it is the live one. */
function finishScan(done: ScanDoneEvent) {
  if (stream === null || done.token !== stream.token) return;
  const s = stream;
  stream = null;
  clearTimeout(s.slow);
  clearTimeout(s.watchdog);
  if (pendingFocus?.token === s.token) pendingFocus = null;
  // Only the newest scan clears the indicator; a superseded one leaving would
  // blank the state the live scan is still using.
  if (s.seq === scanSeq) {
    app.busy = false;
    app.scanning = null;
    app.scanSlow = false;
    app.scanProgress = null;
    app.scanProgressDir = null;
    const count = library.searchOpen ? preSearchGroups.length : app.allGroups.length;
    if (done.error !== "") app.error = done.error;
    else if (s.announce && count === 0) app.notify("no photos in that folder");
  }
}

/**
 * watchScanStream subscribes to the streamed open for the life of the app:
 * frames paint the grid as the walk finds them, identities and decisions land
 * on top, and the done event ends the scan. Events for a stream not yet
 * installed are buffered by token rather than dropped. Call it once, at startup.
 */
export function watchScanStream() {
  Events.On("scan:frames", (event) => {
    const batch = event.data;
    if (!batch) return;
    if (stream !== null && batch.token === stream.token) {
      bumpWatchdog();
      streamFrames(batch.frames ?? []);
    } else {
      bufferFor(batch.token).frames.push(...(batch.frames ?? []));
    }
  });
  Events.On("scan:hashed", (event) => {
    const batch = event.data;
    if (!batch) return;
    if (stream !== null && batch.token === stream.token) {
      bumpWatchdog();
      streamHashes(batch.frames ?? []);
      tryPendingFocus();
    } else {
      bufferFor(batch.token).hashes.push(...(batch.frames ?? []));
    }
  });
  Events.On("scan:done", (event) => {
    const done = event.data;
    if (!done) return;
    if (stream !== null && done.token === stream.token) finishScan(done);
    else bufferFor(done.token).done = done;
  });
}

export async function openFolder(dir: string, focusHash?: string) {
  await scan(dir, { remember: true, announce: true });
  // A caller that names a frame — a search result jumping into the grid — gets
  // it focused as soon as the stream identifies it. A stale request (the user
  // switched folders mid-flight) is dropped with its stream.
  if (focusHash !== undefined) focusWhenHashed(focusHash);
  // A folder the user has opened is one the sidebar should be able to show
  // them again, so it joins the catalogue unless a root already covers it.
  // Quiet and cheap: it registers the root and redraws the top of the tree,
  // and leaves indexing to the pass the user asks for.
  const opened = app.folder?.dir;
  if (opened !== undefined && opened !== "") void library.registerIfNew(opened);
}

/**
 * reload rescans a folder, picking up whatever an apply changed. It defaults
 * to the open one, and does nothing if that folder has since been left.
 */
export async function reload(dir?: string) {
  const target = dir ?? app.folder?.dir;
  if (!target || app.folder?.dir !== target) return;
  await scan(target, { remember: false, announce: false });
}

/**
 * markNetwork looks up whether a path is on a network volume, once. The
 * answer is cached because it costs a statfs and a root does not move.
 */
export async function markNetwork(path: string) {
  if (path in app.network) return;
  try {
    app.network[path] = await LibraryService.IsNetwork(path);
  } catch {
    // Not knowing is the same as no badge; it is a hint, not a guarantee.
    app.network[path] = false;
  }
}

/**
 * requestApply plans the pending decisions and puts the summary up for
 * confirmation. Nothing has touched the disk when this resolves.
 */
/**
 * filterByVerdict narrows the grid to one verdict — the review list behind a
 * pending pill. Clicking the pill that is already the filter clears it. It
 * leaves any other mode for the grid, since the list is the grid.
 */
export function filterByVerdict(verdict: "keep" | "cut" | "undecided") {
  shell.setMode("cull");
  library.closeSearch();
  const f = palette.filter;
  if (f.verdict === verdict) {
    palette.setFilter({ ...f, verdict: "all" });
  } else {
    palette.setFilter({ ...f, verdict });
  }
}

/**
 * exportXMP writes a sidecar beside every decided or rated frame in the open
 * folder, for Lightroom and Bridge. It is the explicit, on-demand action the
 * button and the palette both run, and it reloads the folder afterwards so the
 * new sidecars are grouped onto their frames.
 */
export async function exportXMP() {
  const dir = app.folder?.dir;
  if (!dir) return;
  app.busy = true;
  try {
    const r = await XMPExportService.ExportFolder(dir);
    app.notify(r.description);
    await reload(dir);
  } catch (err) {
    app.notify(message(err), "error");
  } finally {
    app.busy = false;
  }
}

/**
 * scopeRefs is the pending frames as the apply engine names them: folder plus
 * content hash. A scope may span folders — a session or a search — so the refs
 * carry each frame's own folder rather than assuming one open directory.
 */
function scopeRefs(): { dir: string; hash: string }[] {
  return app.pending.filter((g) => g.hash !== "").map((g) => ({ dir: g.dir, hash: g.hash }));
}

/**
 * reloadScope refreshes whatever the scope was after an apply: a search or
 * session re-runs its query so the culled frames drop out of the results, and
 * a plain open folder rescans itself. The two are captured before the apply, so
 * a view change mid-apply cannot pull the user to a different scope than the one
 * that was acted on.
 */
async function reloadScope(searching: boolean, dir?: string) {
  if (searching) await library.search();
  else if (dir) await reload(dir);
}

export async function requestApply() {
  // A plan describes the disk as it is now; planning against a folder that is
  // mid-rescan would describe frames about to be replaced.
  if (app.scanning !== null) {
    app.notify("still scanning — hold on");
    return;
  }
  // The same guard the confirm has: pressing ↩ twice while the plan is still
  // being worked out must not start a second one.
  if (app.busy) return;
  const refs = scopeRefs();
  if (refs.length === 0) {
    app.notify("nothing to apply");
    return;
  }
  await flush();
  app.busy = true;
  app.applyProgress = { phase: "planning", done: 0, total: 1 };
  try {
    app.plan = await ApplyService.PlanScope(refs);
  } catch (err) {
    app.notify(`could not plan: ${message(err)}`, "error");
  } finally {
    app.busy = false;
    app.applyProgress = null;
  }
}

/**
 * consumeBatch drops the frames an apply took off disk and clears the routing
 * of the ones it delivered, without reopening anything. The batch says exactly
 * what it consumed and the backend has already pruned the catalogue, so a
 * rescan would walk and re-identify a whole card to learn about a handful of
 * frames. The search buffer is patched too: with a search on the grid, the
 * folder's own frames are set aside there and would otherwise come back stale.
 */
function consumeBatch(batch: BatchDTO) {
  const removed = batch.removed ?? [];
  const unrouted = batch.unrouted ?? [];
  if (removed.length === 0 && unrouted.length === 0) return;
  app.consumeApplied(removed, unrouted);
  if (preSearchGroups.length > 0) {
    clearRouting(preSearchGroups, unrouted);
    preSearchGroups = withoutFrames(preSearchGroups, removed);
  }
}

/**
 * settle brings the grid up to date with a batch that has just run, whichever
 * door it came through — an apply, or a move or copy that happened now.
 */
async function settle(batch: BatchDTO, searching: boolean, dir: string | undefined, done: string) {
  if (batch.id !== "") {
    app.lastBatchId = batch.id;
    // The batch is now the nearest thing to undo, ahead of any key before it.
    forgetHistory();
  }
  const failed = (batch.actions ?? []).filter((a) => a.outcome !== "ok").length;
  if (failed > 0) {
    // A partial failure leaves the folder in a state the batch does not
    // fully describe — some files moved, some did not, and a frame that
    // half-moved keeps its verdict. Reopening is the simple, always-correct
    // answer, and it is the rare path.
    await reloadScope(searching, dir);
    app.clearSelection();
    app.notify(`${failed} action(s) failed; their frames kept their decision`, "error");
    return;
  }
  consumeBatch(batch);
  // A frame that lost one half is still there, but it is not the frame the
  // grid is holding: its files and its identity changed. Reread it.
  if ((batch.reshaped ?? []).length > 0) await reloadScope(searching, dir);
  app.notify(done);
}

/** confirmApply executes the plan on screen and brings the grid up to date. */
export async function confirmApply() {
  // A second Enter before the first apply resolves would run a second batch
  // over the same refs; the plan is only nulled after the await.
  if (!app.plan || app.busy) return;
  // The plan on screen may be a move or copy waiting for its yes, not an
  // apply: confirming it must run that and nothing else.
  if (app.planRoute !== null) {
    const { refs, dest, verb } = app.planRoute;
    await runRoute(refs, dest, verb);
    return;
  }
  const refs = scopeRefs();
  const searching = library.searchOpen;
  const dir = app.folder?.dir;
  app.busy = true;
  app.applyProgress = { phase: "applying", done: 0, total: app.plan.actions?.length ?? 0 };
  try {
    const batch = await ApplyService.ApplyScope(refs);
    app.plan = null;
    await settle(batch, searching, dir, batch.description || "applied");
  } catch (err) {
    app.plan = null;
    await reloadScope(searching, dir);
    app.notify(`apply failed: ${message(err)}`, "error");
  } finally {
    app.busy = false;
    app.applyProgress = null;
  }
}

export function cancelApply() {
  // Once the batch is running there is nothing left to cancel — the files are
  // already moving — and taking the dialog away would only hide that.
  if (app.busy) return;
  app.plan = null;
  app.planRoute = null;
}

/**
 * routeNow moves or copies the current target to dest straight away. It is
 * the file operation and nothing else: no verdict is applied, none is
 * recorded, and the frames travel whole. More frames than the bulk threshold
 * put the plan up first; ⏎ confirms it like any other.
 *
 * It answers whether anything was started, so the palette knows to close.
 */
export async function routeNow(dest: string, verb: "move" | "copy"): Promise<boolean> {
  if (app.busy) return false;
  if (app.scanning !== null) {
    app.notify("still scanning — hold on");
    return false;
  }
  const frames = app.targets.filter((g) => g.hash !== "");
  if (frames.length === 0) {
    app.notify(`no frames to ${verb}`);
    return false;
  }
  const refs: RouteRef[] = frames.map((g) => ({ dir: g.dir, stem: g.stem, hash: g.hash }));
  // A moved frame takes its verdict and stars with it, read from the store.
  await flush();

  if (refs.length <= app.bulkConfirmThreshold) return runRoute(refs, dest, verb);

  app.busy = true;
  app.applyProgress = { phase: "planning", done: 0, total: 1 };
  try {
    app.plan = await routePort.plan(refs, dest, verb);
    app.planRoute = { refs, dest, verb };
    return true;
  } catch (err) {
    app.notify(`could not plan: ${message(err)}`, "error");
    return false;
  } finally {
    app.busy = false;
    app.applyProgress = null;
  }
}

async function runRoute(refs: RouteRef[], dest: string, verb: "move" | "copy"): Promise<boolean> {
  const searching = library.searchOpen;
  const dir = app.folder?.dir;
  app.busy = true;
  app.applyProgress = { phase: "applying", done: 0, total: refs.length };
  try {
    const batch = await routePort.run(refs, dest, verb);
    app.plan = null;
    app.planRoute = null;
    const done = batch.description || (verb === "move" ? "moved" : "copied");
    await settle(batch, searching, dir, `${done} · ${keyFor("undo")} undoes`);
    return true;
  } catch (err) {
    app.plan = null;
    app.planRoute = null;
    app.notify(`${verb} failed: ${message(err)}`, "error");
    return false;
  } finally {
    app.busy = false;
    app.applyProgress = null;
  }
}

/** keyFor is the first chord an action is bound to, as the overlay draws it. */
export function keyFor(action: string): string {
  const chord = app.keymap[action]?.[0];
  return chord === undefined ? "" : formatChord(chord);
}

/** The batch a first press of undo named, waiting for the second. */
let armedUndo = "";
/** How long a named batch waits for its second press. */
const UNDO_ARM_MS = 6000;

function shortDate(rfc3339: string): string {
  const at = new Date(rfc3339);
  if (rfc3339 === "" || Number.isNaN(at.getTime())) return "";
  return at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * undo takes back the last thing done, nearest first. A decision key is the
 * nearest: it is in memory and has moved nothing. With none left it reaches
 * the journal, where a batch did move files — and a batch this session did
 * not write is named first and reversed only on a second press, because the
 * journal outlives the launch and a stray ⌘Z must not quietly bring back a
 * cull from last month.
 */
export async function undo() {
  if (undoDecision()) return;
  if (app.busy) return;
  let preview;
  try {
    await flush();
    preview = await ApplyService.UndoPreview();
  } catch (err) {
    app.notify(message(err));
    return;
  }
  const own = preview.id !== "" && preview.id === app.lastBatchId;
  if (!own && armedUndo !== preview.id) {
    armedUndo = preview.id;
    const when = shortDate(preview.time);
    app.notify(
      `${keyFor("undo")} again to reverse “${preview.description}” — ${preview.files} file(s)${when === "" ? "" : `, ${when}`}`,
      "info",
      UNDO_ARM_MS,
    );
    setTimeout(() => {
      if (armedUndo === preview.id) armedUndo = "";
    }, UNDO_ARM_MS);
    return;
  }
  armedUndo = "";
  const searching = library.searchOpen;
  const dir = app.folder?.dir;
  app.busy = true;
  try {
    await ApplyService.UndoBatch(preview.id);
    app.lastBatchId = "";
    await reloadScope(searching, dir);
    app.notify(`undone: ${preview.description}`);
  } catch (err) {
    app.notify(message(err), "error");
  } finally {
    app.busy = false;
  }
}

/** redo puts back a decision undo took off. File batches have no redo. */
export function redo() {
  if (!redoDecision()) app.notify("nothing to redo");
}

/**
 * belongsToScan decides whether a progress event is from the open currently
 * being waited on. Events carry the backend's resolved path while the user may
 * have typed a relative one or a ~, so an absolute target is matched exactly
 * and anything else locks on to the first path it sees. Either way, events
 * from an abandoned open are ignored rather than driving the bar backwards.
 */
function belongsToScan(eventDir: string, target: string): boolean {
  if (app.scanProgressDir !== null) return eventDir === app.scanProgressDir;
  return target.startsWith("/") ? eventDir === target : true;
}

/**
 * watchScanProgress subscribes to the backend's scan progress for the life of
 * the app. Call it once, at startup.
 */
export function watchScanProgress() {
  Events.On("scan:progress", (event) => {
    const progress = event.data;
    const target = app.scanning;
    if (!progress || target === null) return;
    if (!belongsToScan(progress.dir, target)) return;
    app.scanProgressDir = progress.dir;
    app.scanProgress = { done: progress.done, total: progress.total };
  });
}

/**
 * watchApplyProgress subscribes to the backend's apply progress for the life
 * of the app. Call it once, at startup. Events that arrive when nothing is
 * applying are ignored: the state is cleared by whichever call started it, and
 * a late event must not put the chrome back into a working state.
 */
export function watchApplyProgress() {
  Events.On("apply:progress", (event) => {
    const progress = event.data;
    if (!progress || app.applyProgress === null) return;
    app.applyProgress = {
      phase: progress.phase,
      done: progress.done,
      total: progress.total,
    };
  });
}

/** copyPath puts the open folder's path on the clipboard. */
export async function copyPath() {
  const dir = app.folder?.dir;
  if (!dir) return;
  try {
    await navigator.clipboard.writeText(dir);
    app.notify("copied");
    return;
  } catch {
    // A webview that withholds the async clipboard still has the native one.
  }
  try {
    await Clipboard.SetText(dir);
    app.notify("copied");
  } catch (err) {
    app.notify(`could not copy: ${message(err)}`, "error");
  }
}

/**
 * Whether the previous call to showSearchResults had the search up, so that
 * closing it restores the folder exactly once rather than on every pass.
 */
let searchWasOpen = false;
/** The folder's frames set aside while search results occupy the grid. */
let preSearchGroups: GroupDTO[] = [];

/**
 * extendsShown reports whether results is the list already on the grid with
 * more pages appended, which is what loadMore produces. The boundary frames
 * are compared by identity rather than the whole list — a fresh query that
 * happened to share both would be indistinguishable, and harmless.
 */
function extendsShown(shown: GroupDTO[], results: CatalogFrame[]): boolean {
  if (shown.length === 0 || results.length <= shown.length) return false;
  const first = results[0];
  const last = results[shown.length - 1];
  const shownFirst = shown[0];
  const shownLast = shown[shown.length - 1];
  return (
    first.dir === shownFirst.dir &&
    first.stem === shownFirst.stem &&
    last.dir === shownLast.dir &&
    last.stem === shownLast.stem
  );
}

/**
 * showSearchResults puts what the index answered onto the grid, and takes it
 * off again when the search closes.
 *
 * Results arrive as app.allGroups, which is where a folder's frames arrive, so
 * the filter, focus movement, the loupe and the table work on them without
 * knowing they came from the catalogue rather than a directory. Closing the
 * search hands the open folder back untouched: searching never loaded, left or
 * changed a folder, so there is nothing to restore but the list.
 */
export function showSearchResults(open: boolean, results: CatalogFrame[]) {
  if (open) {
    // The folder's frames are set aside while the results take the grid.
    // A streamed folder never keeps a second copy in folder.groups, so the
    // list itself is what has to be restored — there is nowhere else to read
    // it back from.
    if (!searchWasOpen) preSearchGroups = app.allGroups;
    if (searchWasOpen && extendsShown(app.allGroups, results)) {
      // A further page of the same search: keep the groups already on screen
      // — verdicts recorded on them since the search began live on those
      // objects and would be wound back by remapping — and map the tail only.
      app.allGroups = [...app.allGroups, ...results.slice(app.allGroups.length).map(frameToGroup)];
    } else {
      app.allGroups = results.map(frameToGroup);
    }
    app.focusIndex = Math.max(0, Math.min(app.focusIndex, results.length - 1));
  } else if (searchWasOpen) {
    app.allGroups = preSearchGroups;
    preSearchGroups = [];
    app.focusIndex = 0;
  }
  searchWasOpen = open;
}

/* ---- the shell's own actions ---- */

/** How far one arrow press pans the zoomed loupe, in image pixels. */
const PAN_STEP = 120;

/**
 * tableOrders reports whether CULL's table is the thing on screen. The table
 * sorts its own view of the frames, so while it is up anything that walks
 * them — the arrows, a verdict's auto-advance — has to walk the order shown
 * through its registered API rather than the raw array.
 */
function tableOrders(): boolean {
  return shell.mode === "cull" && shell.layout === 2 && app.view === "grid";
}

/**
 * advanceFocus steps the focus by whole frames in the order the user can see:
 * the table's sort while the table is up, the array order everywhere else. It
 * is the one stepper shared by the arrow keys and by the auto-advance after a
 * verdict or a destination, so the two can never walk different orders.
 */
export function advanceFocus(delta: number) {
  if (tableOrders()) {
    table.move(delta);
    return;
  }
  app.moveFocus(delta);
}

export function moveFocus(dx: number, dy: number) {
  if (app.view === "loupe" && app.zoom) {
    loupe.pan(-dx * PAN_STEP, -dy * PAN_STEP);
    return;
  }
  // The table and the loupe both walk one frame per press whatever the axis;
  // on the contact sheet a vertical step is a whole row of tiles.
  const rowStep = tableOrders() || app.view === "loupe" ? 1 : app.cols;
  advanceFocus(dx + dy * rowStep);
}

/**
 * visibleOrder is the frames in the order the user can see them. The table
 * sorts its own view while it is up; every other screen walks app.groups,
 * which is already the order the sheet, the loupe and the filmstrip show. A
 * range is measured in this order and never in the raw array — "everything
 * between these two" has to mean everything between them on screen.
 */
function visibleOrder(): GroupDTO[] {
  if (!tableOrders()) return app.groups;
  return sortRows(app.groups, table.sort()).map((row) => row.group);
}

/**
 * selectFrame is what a click on a frame means, wherever it was drawn: plain
 * focuses it alone, shift sweeps the range from the anchor, and ⌘ (Ctrl off
 * macOS) toggles the one frame with the anchor left where it was. One door, so
 * the contact sheet, the table and the filmstrip cannot drift apart.
 */
export function selectFrame(index: number, e?: FrameMods) {
  app.pick(index, e, visibleOrder());
}

/**
 * extendFocus is Shift held with a focus key. Focus moves exactly as it would
 * without the modifier — a whole row on the contact sheet, one row of the
 * table's own sort, one frame in the loupe — and the selection follows it from
 * the anchor, so arrowing back towards the anchor shrinks the range and past
 * it grows one the other way.
 */
export function extendFocus(dx: number, dy: number) {
  // Selection belongs to the grid, and only CULL shows it. MAP and IMPORT
  // draw the same frames as pins and rows they do not mark as selected, and a
  // sweep there would arm "place N selected" over frames nobody chose.
  if (shell.mode !== "cull" || app.groups.length === 0) return;
  if (palette.open) return;
  // Zoomed, the arrows pan the photograph. There is no focus movement to
  // extend, and Shift must not quietly turn a pan into a selection.
  if (app.view === "loupe" && app.zoom) return;
  // The anchor is where focus was before the press, not after it: the first
  // Shift+↓ of a session has to select the frame it started on as well.
  if (app.anchor === null) app.dropAnchor(app.focusIndex);
  moveFocus(dx, dy);
  app.selectTo(app.focusIndex, visibleOrder());
}

/**
 * CULL's first two sub-layouts are the grid and one frame at a time, which the
 * app already has as its two views — so choosing a layout and the view have to
 * agree, or the segmented control starts lying.
 */
export function chooseLayout(index: number) {
  if (!shell.setLayout(index)) return;
  app.full = false;
  if (shell.mode !== "cull") return;
  if (index === LOUPE_FIRST && app.groups.length > 0) {
    app.view = "loupe";
    return;
  }
  app.view = "grid";
  app.resetZoom();
}

/**
 * Tab walks the current mode's sub-layouts in order, wrapping. The mode decides
 * how many there are, so nothing here knows that CULL has three.
 */
function cycleLayout() {
  const next = shell.nextLayout();
  if (next === null) return;
  chooseLayout(next);
}

/**
 * escape unwinds one level of whatever is up, innermost first. A palette is the
 * outermost thing on screen and handles its own Esc, so this only reaches it
 * when the keyboard has drifted off the dialog.
 */
function escape() {
  if (palette.open) {
    palette.close();
    return;
  }
  // Geotagging is the frontmost thing when it is up: back out of the confirm,
  // then out of armed placement, before anything else unwinds.
  if (geotag.plan !== null) {
    geotag.cancel();
    return;
  }
  if (geotag.armed) {
    geotag.disarm();
    return;
  }
  if (settings.open) {
    settings.open = false;
    return;
  }
  // The rejects dialog is the one permanent-deletion prompt, so Esc must
  // always close it even when the pointer has taken focus off its panel.
  if (rejects.open) {
    rejects.cancel();
    return;
  }
  if (exifState.plan !== null) {
    exifState.plan = null;
    return;
  }
  if (library.storageOpen) {
    library.storageOpen = false;
    return;
  }
  if (app.compare !== null) {
    app.compare = null;
    return;
  }
  if (app.plan) {
    cancelApply();
    return;
  }
  if (app.overlay) {
    app.overlay = false;
    return;
  }
  if (app.view === "loupe") {
    if (app.zoom) {
      app.resetZoom();
      return;
    }
    if (app.full) {
      app.full = false;
      return;
    }
    // Back to where the photograph was opened from: the table stays the
    // table, and only loupe-first, which has no grid of its own, hands over
    // to the contact sheet.
    app.view = "grid";
    if (shell.mode === "cull" && shell.layout === LOUPE_FIRST) shell.setLayout(CONTACT_SHEET);
    return;
  }
  // Search comes after the loupe: a result opened full-frame gives the loupe
  // back first, and the second Esc gives the folder back.
  if (library.searchOpen) {
    library.closeSearch();
    return;
  }
  if (shell.releasePane()) return;
  app.clearSelection();
}

/** The sidebar's controls only exist while it is open, so reveal it first. */
async function revealSidebar() {
  if (!app.sidebar) {
    app.sidebar = true;
    await tick();
  }
}

async function focusPath() {
  await revealSidebar();
  picker.focus();
}

async function focusTree() {
  await revealSidebar();
  if (library.treeRoots.length === 0) {
    app.notify("no folders yet — add one to start the tree");
    picker.focus();
    return;
  }
  tree.focus();
}

/**
 * photoOnly is whether the photograph has the whole window. On the contact
 * sheet and the table the loupe view is exactly that; loupe-first is always in
 * the loupe view, so there it takes the extra flag.
 */
export function photoOnly(): boolean {
  return shell.mode === "cull" && app.view === "loupe" && (shell.layout !== LOUPE_FIRST || app.full);
}

/** Space: the photograph alone over the whole window, and back again. */
function togglePhoto() {
  if (shell.layout === LOUPE_FIRST) app.full = !app.full;
  else app.view = app.view === "loupe" ? "grid" : "loupe";
  app.resetZoom();
}

function toggleZoom() {
  // The loupe is cull's; from MAP or IMPORT the key must not zoom a loupe the
  // user cannot see (app.view survives a mode switch), and the map zooms with
  // its own − and + keys.
  if (shell.mode !== "cull") return;
  if (app.view !== "loupe") {
    app.notify(`zoom needs the photograph up — ${keyFor("toggle-loupe")} shows it`);
    return;
  }
  if (app.zoom) app.resetZoom();
  else app.zoom = true;
}

/**
 * While the search is up the grid is holding index results, and ⏎ on one
 * means "take me to it" rather than "apply what I have decided" — there is
 * nothing to apply to a folder that is not open.
 */
function openFocusedResult() {
  const focused = app.groups[app.focusIndex];
  if (focused === undefined) {
    app.notify("nothing to open");
    return;
  }
  library.openAt(focused.dir, focused.hash);
}

/**
 * applyOrOpen is ⏎: whatever the screen in front of the user advertises for
 * it, which is why it is one function rather than a rule per mode scattered
 * between the key layer and the palette.
 */
function applyOrOpen() {
  // A geotag confirm is the frontmost plan when it is up.
  if (geotag.plan !== null) {
    void geotag.confirm();
    return;
  }
  // Outside cull, ⏎ never means the apply flow, which would put the trash
  // confirm over a grid the user cannot see. The map opens the focused frame;
  // IMPORT's screens each draw their own ⏎ button.
  if (shell.mode === "map") {
    mapState.open();
    return;
  }
  if (shell.mode === "import") {
    if (shell.layout === 2) {
      if (importState.ready) void importState.execute();
    } else if (shell.layout === 0 || importState.hasUnrouted) {
      importState.review();
    }
    return;
  }
  // ⏎ confirms a plan that is up, then applies whatever is pending — a
  // session or a search is a scope you cull like a folder. Only with nothing
  // pending does ⏎ fall back to opening the focused result.
  if (app.plan) void confirmApply();
  else if (app.pending.length > 0) void requestApply();
  else if (library.searchOpen) openFocusedResult();
  else void requestApply();
}

/* ---- the action registry ---- */

/**
 * Action is one thing the user can do, declared once. The keymap binds ids to
 * chords and this list says what an id means, which is what makes every
 * binding reachable from the command palette without a second list to keep in
 * step.
 */
export interface Action {
  /** The name the config keymap binds a chord to. */
  id: string;
  /** As the palette names it. */
  label: string;
  /** The palette's section title. Sections appear in first-declared order. */
  group: string;
  /**
   * The dimmed note beside the name. A function for anything that depends on
   * the current mode or the open folder, so the row is right when it is drawn
   * rather than when it was declared.
   */
  note?: string | (() => string);
  /** One glyph for the palette's icon column. */
  icon?: string;
  run: () => void;
  /**
   * Whether the action can run at all right now. An action whose when() is
   * false is hidden from the palette and does nothing on its key: it is for
   * things that do not exist in the current context, not for things that would
   * fail and want to say why.
   */
  when?: () => boolean;
}

const NAVIGATE = "navigate";
const VERDICT = "verdict";
const RATING = "rating";
const SELECT = "select";
const VIEW = "view";
const MODE = "mode";
const PANES = "panes";
const FILES = "files";
const FOLDERS = "folders";
const APP = "app";

/** Whether there is anything on screen for a frame action to act on. */
function hasFrames(): boolean {
  return app.groups.length > 0;
}

/**
 * culling is true only when the grid is on screen with frames in it. The
 * decision keys, the loupe and compare all act on that grid, so running them
 * from MAP or IMPORT — where the same frames are not shown — would change
 * state the user cannot see.
 */
function culling(): boolean {
  return shell.mode === "cull" && app.groups.length > 0;
}

function ratingActions(): Action[] {
  const rows: Action[] = [];
  for (let n = 1; n <= MAX_RATING; n++) {
    rows.push({
      id: `rate-${n}`,
      label: `${n} star${n === 1 ? "" : "s"}`,
      group: RATING,
      icon: "★",
      note: "again clears it",
      when: culling,
      run: () => setRating(n),
    });
  }
  return rows;
}

function maskAction(half: Half): Action {
  const name = half === "r" ? "RAW" : "JPEG";
  return {
    id: half === "r" ? "mask-toggle-raw" : "mask-toggle-jpeg",
    label: `keep or drop the ${name} half`,
    group: VERDICT,
    icon: half === "r" ? "R" : "J",
    note: "implies a keep",
    when: culling,
    run: () => toggleMask(half),
  };
}

function layoutAction(index: number): Action {
  return {
    id: `layout-${index + 1}`,
    label: `layout ${index + 1}`,
    group: VIEW,
    icon: "▤",
    note: () => shell.spec.layouts[index] ?? "",
    when: () => shell.spec.layouts.length > index,
    run: () => chooseLayout(index),
  };
}

function modeAction(index: number): Action {
  const spec = MODES[index];
  return {
    id: `mode-${spec.id}`,
    label: `${spec.label} mode`,
    group: MODE,
    icon: "◧",
    note: () => Object.values(spec.panes).join(" · "),
    run: () => shell.setModeByIndex(index),
  };
}

function paneAction(pane: Pane): Action {
  return {
    id: `pane-${pane}`,
    label: `focus the ${pane} pane`,
    group: PANES,
    icon: "▥",
    note: () => shell.spec.panes[pane],
    run: () => {
      shell.focusPane(pane);
      // The pane treatment alone changes nothing for the keyboard: focusing
      // the left pane hands the arrows to the folder tree.
      if (pane === "left" && shell.mode === "cull") void focusTree();
    },
  };
}

/**
 * ACTIONS is the whole vocabulary of the application, in the order the palette
 * shows it. Adding a user action means adding a row here; there is nowhere else
 * to add one.
 */
export const ACTIONS: Action[] = [
  { id: "focus-left", label: "move focus left", group: NAVIGATE, icon: "←", when: hasFrames, run: () => moveFocus(-1, 0) },
  { id: "focus-right", label: "move focus right", group: NAVIGATE, icon: "→", when: hasFrames, run: () => moveFocus(1, 0) },
  { id: "focus-up", label: "move focus up", group: NAVIGATE, icon: "↑", when: hasFrames, run: () => moveFocus(0, -1) },
  { id: "focus-down", label: "move focus down", group: NAVIGATE, icon: "↓", when: hasFrames, run: () => moveFocus(0, 1) },
  {
    id: "focus-path",
    label: "jump to the folder path box",
    group: NAVIGATE,
    icon: "›",
    note: "type a path, ↩ opens it",
    run: () => void focusPath(),
  },
  {
    id: "focus-tree",
    label: "jump to the folder tree",
    group: NAVIGATE,
    icon: "›",
    note: "arrows move, ↩ opens",
    run: () => void focusTree(),
  },

  {
    id: "verdict-keep",
    label: "keep the frame",
    group: VERDICT,
    icon: "✓",
    note: "again clears it — every verdict key moves on",
    when: culling,
    run: () => setVerdict("keep"),
  },
  {
    id: "verdict-cut",
    label: "cut the frame",
    group: VERDICT,
    icon: "✕",
    note: "again clears it",
    when: culling,
    run: () => setVerdict("cut"),
  },
  {
    id: "verdict-clear",
    label: "clear the verdict",
    group: VERDICT,
    icon: "○",
    note: "the whole selection, if there is one",
    when: culling,
    run: clearVerdict,
  },
  maskAction("r"),
  maskAction("j"),

  ...ratingActions(),
  { id: "rate-clear", label: "clear the rating", group: RATING, icon: "☆", when: culling, run: () => setRating(0) },

  { id: "toggle-select", label: "toggle selection", group: SELECT, icon: "▣", when: culling, run: () => app.toggleSelect() },
  {
    id: "toggle-loupe",
    label: "show only the photograph",
    group: VIEW,
    icon: "◎",
    note: "the same key brings everything back",
    when: culling,
    run: togglePhoto,
  },
  { id: "select-all", label: "select every frame", group: SELECT, icon: "▦", when: culling, run: () => app.selectAll() },
  {
    id: "escape",
    label: "back out",
    group: SELECT,
    icon: "⎋",
    note: "clears the selection, leaves the loupe",
    run: escape,
  },

  { id: "cycle-layout", label: "cycle layout", group: VIEW, icon: "▤", note: () => shell.layoutLabel, run: cycleLayout },
  { id: "zoom", label: "1:1 zoom", group: VIEW, icon: "⊕", note: "in the loupe", run: toggleZoom },
  layoutAction(0),
  layoutAction(1),
  layoutAction(2),
  { id: "toggle-sidebar", label: "show or hide the sidebar", group: VIEW, icon: "▯", run: () => (app.sidebar = !app.sidebar) },
  {
    id: "sort-by-shot",
    label: "sort by shot time",
    group: VIEW,
    icon: "⇅",
    note: "newest first — reverse flips it",
    when: culling,
    run: () => gridSort.setField("shot"),
  },
  {
    id: "sort-by-name",
    label: "sort by name",
    group: VIEW,
    icon: "⇅",
    note: "A to Z — reverse flips it",
    when: culling,
    run: () => gridSort.setField("name"),
  },
  {
    id: "reverse-sort",
    label: "reverse the sort",
    group: VIEW,
    icon: "⇵",
    note: () => `now ${gridSort.label}`,
    when: culling,
    run: () => gridSort.reverse(),
  },

  modeAction(0),
  modeAction(1),
  modeAction(2),

  paneAction("left"),
  paneAction("centre"),
  paneAction("right"),

  {
    id: "apply",
    label: "apply pending verdicts",
    group: FILES,
    icon: "▶",
    note: () => (app.plan ? "confirm the plan on screen" : `${app.pending.length} frame(s) pending`),
    run: applyOrOpen,
  },
  {
    id: "undo",
    label: "undo",
    group: FILES,
    icon: "↺",
    note: "the last decision key, then the last batch of files",
    run: () => void undo(),
  },
  {
    id: "redo",
    label: "redo",
    group: FILES,
    icon: "↻",
    note: "a decision that undo took back",
    run: redo,
  },
  {
    id: "move-palette",
    label: "move frames to a folder",
    group: FILES,
    icon: "⇢",
    note: "moves now — pick a destination",
    // Cull-only, like the verdict keys: the targets are the cull grid's
    // selection or focus, which MAP and IMPORT do not show as such — moving
    // files from there would act on frames the user cannot see.
    when: () => shell.mode === "cull" && app.targets.length > 0,
    run: () => palette.toggle("move"),
  },
  {
    id: "copy-palette",
    label: "copy frames to a folder",
    group: FILES,
    icon: "⇉",
    note: "copies now — pick a destination",
    when: () => shell.mode === "cull" && app.targets.length > 0,
    run: () => palette.toggle("copy"),
  },
  {
    id: "copy-path",
    label: "copy the open folder's path",
    group: FILES,
    icon: "⧉",
    when: () => app.folder !== null,
    run: () => void copyPath(),
  },

  { id: "add-root", label: "add a folder to the sidebar", group: FOLDERS, icon: "+", run: () => void pickRoot() },

  {
    id: "command-palette",
    label: "command palette",
    group: APP,
    icon: "›",
    note: "everything, searchable",
    run: () => palette.toggle("command"),
  },
  {
    id: "search",
    label: "search the catalogue",
    group: APP,
    icon: "⌕",
    note: "the index, on the grid — esc puts the folder back",
    run: () => library.toggleSearch(),
  },
  {
    id: "storage",
    label: "storage",
    group: APP,
    icon: "▦",
    note: "what every volume is holding",
    run: () => (library.storageOpen = true),
  },
  {
    id: "filter-palette",
    label: "filter the grid",
    group: APP,
    icon: "⛭",
    note: "by kind, verdict or rating",
    when: hasFrames,
    run: () => palette.toggle("filter"),
  },
  { id: "keymap-overlay", label: "keyboard shortcuts", group: APP, icon: "?", run: () => (app.overlay = !app.overlay) },
  {
    id: "export-xmp",
    label: "export XMP sidecars",
    group: FILES,
    icon: "✧",
    note: "verdicts and ratings, for Lightroom and Bridge",
    when: () => app.folder !== null,
    run: () => void exportXMP(),
  },
  {
    id: "empty-rejects",
    label: "empty rejects…",
    group: FILES,
    icon: "⌫",
    note: "the only permanent deletion in the app",
    run: () => void rejects.request(),
  },
  {
    id: "open-settings",
    label: "settings",
    group: APP,
    icon: "⚙",
    note: "behaviours and shortcuts",
    run: () => (settings.open = true),
  },
  {
    id: "write-metadata",
    label: "write metadata changes",
    group: FILES,
    icon: "✎",
    note: "shows the write plan first",
    // Drafts survive the targets moving on, so the gate is the unwritten
    // count, not the frames currently in view. Cull-only because that is
    // where the inspector that drafted them is.
    when: () => shell.mode === "cull" && exifState.unwritten > 0,
    run: () => void exifState.requestWrite(),
  },
  {
    id: "enter-compare",
    label: "compare frames",
    group: VIEW,
    icon: "⇄",
    note: "the selection, or this frame and the next",
    when: () => shell.mode === "cull" && app.groups.length >= 2,
    run: enterCompare,
  },
];

/**
 * enterCompare pits the selection against each other, or, with nothing
 * selected, the focused frame against its neighbour — the burst-culling case.
 */
function enterCompare() {
  const selected = app.selected;
  if (selected.length >= 2) {
    app.compare = selected;
    return;
  }
  // "Its neighbour" is the next frame the user can see. While the table is up
  // that is the next row of the current sort, not the next of the raw array,
  // which under a sort could be a frame from the other end of the shoot.
  let pair = app.groups.slice(app.focusIndex, app.focusIndex + 2);
  if (tableOrders()) {
    const rows = sortRows(app.groups, table.sort());
    const at = rows.findIndex((row) => row.index === app.focusIndex);
    if (at >= 0) pair = rows.slice(at, at + 2).map((row) => row.group);
  }
  if (pair.length < 2) {
    app.notify("nothing to compare this frame with");
    return;
  }
  app.compare = pair;
}

const BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));

export function actionOf(id: string): Action | undefined {
  return BY_ID.get(id);
}

/** noteOf resolves a note that may depend on the current state. */
export function noteOf(action: Action): string {
  return typeof action.note === "function" ? action.note() : (action.note ?? "");
}

/**
 * While a palette is up it is the only thing the keyboard drives. The palettes
 * mark themselves data-keys="local" so the global listener stays out of the
 * way, but a click that moves focus off the dialog would otherwise put the grid
 * back in charge behind a dialog the user can still see.
 */
const WHILE_PALETTE_OPEN = new Set(["escape", "command-palette", "copy-palette", "move-palette", "filter-palette"]);

/**
 * runAction is the single dispatch. It answers whether the action ran, so a
 * caller can tell an unknown id from one that declined.
 */
export function runAction(id: string): boolean {
  const action = BY_ID.get(id);
  if (action === undefined) return false;
  if (palette.open && !WHILE_PALETTE_OPEN.has(id)) return false;
  if (action.when !== undefined && !action.when()) return false;
  action.run();
  return true;
}

/** available lists the actions that could run right now, in declared order. */
export function available(): Action[] {
  return ACTIONS.filter((a) => a.when === undefined || a.when());
}
