// Recording a verdict and getting it to disk are deliberately separate.
//
// A keystroke updates the group in memory and returns; the badge renders on
// the next frame with nothing waiting on the database. The changed frames
// collect in a buffer that flushes on a ticker, and again before anything that
// depends on the database being current (an apply, leaving the folder).
//
// Verdicts and ratings are stored independently by the backend and buffered
// independently here, because rating a frame nobody has judged yet is normal.

import { advanceFocus } from "./actions";
import { DecisionService } from "./bindings";
import type { DestinationItem, GroupDTO, RatingItem, VerdictItem } from "./bindings";
import type { RouteVerb } from "./destination";
import { app, groupKey } from "./state.svelte";
import { clampMask, hasHalf, MAX_RATING, maskOf, toggled, verdictOf } from "./verdict";
import type { Half, Mask, Verdict } from "./verdict";

/** How often buffered changes are written out. */
const FLUSH_MS = 500;

const verdictBuffer = new Map<string, VerdictItem>();
const ratingBuffer = new Map<string, RatingItem>();
const destinationBuffer = new Map<string, DestinationItem>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> = Promise.resolve();

function schedule() {
  if (timer !== null) return;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, FLUSH_MS);
}

function queueVerdict(g: GroupDTO) {
  verdictBuffer.set(g.hash, { hash: g.hash, dir: g.dir, stem: g.stem, verdict: g.verdict, mask: g.mask });
  schedule();
}

function queueRating(g: GroupDTO) {
  ratingBuffer.set(g.hash, { hash: g.hash, dir: g.dir, stem: g.stem, rating: g.rating });
  schedule();
}

function queueDestination(g: GroupDTO) {
  destinationBuffer.set(g.hash, {
    hash: g.hash,
    dir: g.dir,
    stem: g.stem,
    destination: g.destination,
    verb: g.verb,
  });
  schedule();
}

/**
 * flush writes every buffered change, each kind in its own transaction.
 * Flushes are chained rather than overlapped so two batches can never land out
 * of order and leave the database holding the older of two verdicts on a
 * frame.
 *
 * Destinations go last. A destination implies a keep, so writing it after the
 * verdicts means the implication lands on top of whatever the verdict batch
 * said rather than being overwritten by it.
 */
export function flush(): Promise<void> {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  if (verdictBuffer.size === 0 && ratingBuffer.size === 0 && destinationBuffer.size === 0) return inFlight;

  const verdicts = [...verdictBuffer.values()];
  const ratings = [...ratingBuffer.values()];
  const routes = [...destinationBuffer.values()];
  verdictBuffer.clear();
  ratingBuffer.clear();
  destinationBuffer.clear();

  inFlight = inFlight
    .catch(() => {})
    .then(() => (verdicts.length > 0 ? DecisionService.SetVerdictBatch(verdicts) : undefined))
    .then(() => (ratings.length > 0 ? DecisionService.SetRatingBatch(ratings) : undefined))
    .then(() => (routes.length > 0 ? DecisionService.SetDestinationBatch(routes) : undefined))
    .then(
      () => {},
      (err: unknown) => {
        // The verdict is still on screen but not on disk, and a reopen would
        // silently lose it, so say so rather than failing quietly.
        app.notify(`could not save verdicts: ${message(err)}`, "error");
      },
    );
  return inFlight;
}

/**
 * targets resolves what a key applies to, or null when it applies to nothing:
 * a selection wins, otherwise the focused frame alone. Judging during a scan
 * is the point of streaming, so it is allowed — a frame the walk has not
 * identified yet simply has no hash, and record() skips it and says so rather
 * than the whole keystroke being refused.
 */
function targets(): GroupDTO[] | null {
  const chosen = app.targets;
  return chosen.length === 0 ? null : chosen;
}

/**
 * legacyDecision names a verdict in the pre-verdict vocabulary the DTO still
 * carries. The backend recomputes the field on the next open; keeping it in
 * step here stops anything still reading it from showing a stale answer
 * between the keystroke and that reload.
 */
function legacyDecision(v: Verdict, m: Mask): string {
  if (v === "cut") return "drop_all";
  if (v !== "keep") return "none";
  if (m === "j") return "drop_raw";
  if (m === "r") return "drop_jpeg";
  return "keep_all";
}

function record(g: GroupDTO, v: Verdict, m: Mask) {
  g.verdict = v;
  g.mask = m;
  g.decision = legacyDecision(v, m);
  // The store drops a frame's routing with its verdict — a frame nobody is
  // keeping is not going anywhere — so the tile has to drop its chip too,
  // rather than showing a destination the backend has already forgotten.
  if (v === "") {
    g.destination = "";
    g.verb = "";
  }
  queueVerdict(g);
}

/* ---- undo ----
   A key pressed on the wrong frame is the commonest mistake in a cull, and it
   is a decision, not a file operation: nothing has left the disk. So ⌘Z takes
   back decisions first, one keystroke at a time, and only reaches for the
   journal — the batches that did move files — once there are none left. */

/** One frame's decision as it stood before a key changed it. */
interface Before {
  key: string;
  verdict: string;
  mask: string;
  rating: number;
  destination: string;
  verb: string;
}

/** How many keystrokes can be taken back. */
const HISTORY = 200;

const past: Before[][] = [];
const future: Before[][] = [];

function snapshot(frames: GroupDTO[]): Before[] {
  return frames
    .filter((g) => g.hash !== "")
    .map((g) => ({
      key: groupKey(g),
      verdict: g.verdict,
      mask: g.mask,
      rating: g.rating,
      destination: g.destination ?? "",
      verb: g.verb ?? "",
    }));
}

/** commit files a keystroke's before-image once the keystroke changed something. */
function commit(before: Before[]) {
  if (before.length === 0) return;
  past.push(before);
  if (past.length > HISTORY) past.shift();
  future.length = 0;
}

/**
 * swap puts an entry's frames back the way it recorded them and returns the
 * state they were in, which is the entry that undoes the swap. Frames are
 * found by key in whatever the grid holds now, so an entry outlives the list
 * being replaced under it; a frame that has since left — applied, moved, or in
 * a folder no longer open — is skipped, and an entry with none left is null.
 */
function swap(entry: Before[]): Before[] | null {
  const live = new Map(app.allGroups.map((g) => [groupKey(g), g]));
  const now: Before[] = [];
  let first = "";
  for (const b of entry) {
    const g = live.get(b.key);
    if (g === undefined || g.hash === "") continue;
    now.push(...snapshot([g]));
    if (g.verdict !== b.verdict || g.mask !== b.mask) {
      g.verdict = b.verdict;
      g.mask = b.mask;
      g.decision = legacyDecision(verdictOf(g), maskOf(g));
      queueVerdict(g);
    }
    if (g.rating !== b.rating) {
      g.rating = b.rating;
      queueRating(g);
    }
    if ((g.destination ?? "") !== b.destination || (g.verb ?? "") !== b.verb) {
      g.destination = b.destination;
      g.verb = b.verb;
      queueDestination(g);
    }
    if (first === "") first = b.key;
  }
  if (now.length === 0) return null;
  // Focus goes to what changed, so the correction is seen rather than assumed.
  const at = app.groups.findIndex((g) => groupKey(g) === first);
  if (at >= 0) app.setFocus(at);
  return now;
}

function step(from: Before[][], to: Before[][], word: string): boolean {
  while (from.length > 0) {
    const now = swap(from.pop() as Before[]);
    if (now === null) continue;
    to.push(now);
    app.notify(`${word} · ${now.length} frame${now.length === 1 ? "" : "s"}`);
    return true;
  }
  return false;
}

/**
 * forgetHistory drops every keystroke that can be taken back. A batch that
 * moves files is a barrier: undo straight after it has to reverse the batch,
 * not a key pressed before it, and the frames those keys judged may have left.
 */
export function forgetHistory() {
  past.length = 0;
  future.length = 0;
}

/** undoDecision takes back the last decision key. False when there is none left. */
export function undoDecision(): boolean {
  return step(past, future, "undone");
}

/** redoDecision puts back what undoDecision took off. */
export function redoDecision(): boolean {
  return step(future, past, "redone");
}

/** The mask a keep on this frame starts from, narrowed to the halves it has. */
function startingMask(g: GroupDTO): Mask {
  return clampMask(verdictOf(g) === "" ? app.defaultKeepMask : maskOf(g), g);
}

/**
 * report says what a run of frames did, and returns whether anything landed.
 * A frame with no identity hash cannot be recorded at all, and a refusal is a
 * mis-press worth feedback rather than a no-op to be swallowed.
 */
function report(changed: number, unrecorded: number, refused: string): boolean {
  if (changed === 0) {
    if (unrecorded > 0) app.notify("this frame has no identity; its verdict cannot be recorded", "error");
    else if (refused !== "") app.notify(refused);
    return false;
  }
  if (refused !== "") app.notify(`${refused} — skipped`);
  else if (unrecorded > 0) app.notify(`${unrecorded} frame(s) have no identity and were skipped`, "error");
  return true;
}

/**
 * setVerdict keeps or cuts whatever the current target is, and then moves on,
 * so a run of verdicts needs no navigation between them.
 *
 * Pressing the same verdict again on a single frame takes it back off, and
 * moves on like any other verdict key: every key that judges the frame in
 * front of you advances, so the hand never has to learn which ones do. A
 * selection sets rather than toggles, so a mixed selection lands on one
 * verdict instead of splitting further; clearVerdict is what takes a verdict
 * off a selection.
 */
export function setVerdict(v: "keep" | "cut") {
  const frames = targets();
  if (frames === null) return;

  const solo = app.selection.size === 0;
  const clearing = solo && frames.length === 1 && verdictOf(frames[0]) === v;
  const before = snapshot(frames);

  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    if (clearing) record(g, "", maskOf(g));
    else record(g, v, v === "keep" ? startingMask(g) : maskOf(g));
    changed++;
  }

  if (!report(changed, unrecorded, "")) return;
  commit(before);
  // Through the shared stepper, so the advance follows the order on screen —
  // the table's sort included — exactly as the arrow keys do.
  if (solo) advanceFocus(1);
}

/**
 * clearVerdict takes the verdict off the current target — the one key that
 * does so for a whole selection, where keep and cut set rather than toggle.
 * Ratings stay: they judge the photograph, not the cull.
 */
export function clearVerdict() {
  const frames = targets();
  if (frames === null) return;

  const solo = app.selection.size === 0;
  const before = snapshot(frames);
  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    if (verdictOf(g) === "") continue;
    record(g, "", maskOf(g));
    changed++;
  }

  if (!report(changed, unrecorded, changed === 0 ? "no verdict to clear" : "")) return;
  commit(before);
  if (solo) advanceFocus(1);
}

/**
 * setVerdictFor records a verdict on explicit frames, for screens like
 * compare that judge frames other than the grid's current target. No focus
 * movement, no toggling: the caller said exactly what it means.
 */
export function setVerdictFor(frames: GroupDTO[], v: "keep" | "cut") {
  const before = snapshot(frames);
  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    record(g, v, v === "keep" ? startingMask(g) : maskOf(g));
    changed++;
  }
  if (report(changed, unrecorded, "")) commit(before);
}

/**
 * toggleMask flips whether one half of a pair survives. On a frame nobody has
 * judged yet this implies a keep: a mask says which halves a verdict holds on
 * to, so setting one without a verdict would mean nothing.
 *
 * On a single frame it moves on, exactly as keep and cut do: r on a fresh
 * pair is the verdict "keep the JPEG", and a verdict key that stayed put while
 * its neighbours advanced was the one the hand kept getting wrong. A frame it
 * refuses — no such half — keeps the focus, since nothing was judged.
 */
export function toggleMask(half: Half) {
  const frames = targets();
  if (frames === null) return;

  const solo = app.selection.size === 0;
  const before = snapshot(frames);
  let changed = 0;
  let unrecorded = 0;
  let refused = "";
  for (const g of frames) {
    if (!hasHalf(g, half)) {
      refused = half === "r" ? "no RAW in this frame" : "no JPEG in this frame";
      continue;
    }
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    const other: Half = half === "r" ? "j" : "r";
    const next = hasHalf(g, other) ? toggled(startingMask(g), half) : null;
    if (next === null) {
      // Dropping the frame's only surviving half IS a cut — pressing j on a
      // JPEG-only frame means delete it, not a lecture about the x key. The
      // same press takes the cut back off.
      const v = verdictOf(g);
      record(g, v === "cut" ? "" : "cut", maskOf(g));
      changed++;
      continue;
    }
    const v = verdictOf(g);
    record(g, v === "" ? "keep" : v, next);
    changed++;
  }

  if (!report(changed, unrecorded, refused)) return;
  commit(before);
  if (solo) advanceFocus(1);
}

/**
 * setDestination routes the current target to a folder and then moves on, the
 * same way a verdict does: routing a run of frames to the same place needs no
 * navigation between them.
 *
 * The verb is part of the routing, not a setting read later: m records a move
 * and c records a copy, and the two can sit side by side in one folder. A
 * frame routed with neither follows the configured default, which is what
 * every route recorded before verbs existed means.
 *
 * Naming a destination implies a keep, exactly as toggling a mask does — the
 * backend records the same implication, and it is mirrored here so the tile
 * says so on the next frame rather than after the next reload. A cut keeps its
 * cut: the user typed that, and this did not.
 *
 * This is the queued route — it waits for the apply. A move or copy that
 * happens now is routeNow in actions.ts, and records nothing here.
 *
 * A destination written "./name" is a subfolder of wherever each frame already
 * is, so it is spelled out per frame before it is recorded: the store and the
 * apply only ever see the absolute folder.
 *
 * It answers how many frames were routed, so the palette can say so and close.
 */
export function setDestination(destination: string, verb: RouteVerb = ""): number {
  const frames = targets();
  if (frames === null) return 0;

  const solo = app.selection.size === 0;
  const before = snapshot(frames);
  const here = destination.startsWith("./");
  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    g.destination = here ? `${g.dir}${destination.slice(1)}` : destination;
    g.verb = destination === "" ? "" : verb;
    if (destination !== "" && verdictOf(g) === "") record(g, "keep", startingMask(g));
    queueDestination(g);
    changed++;
  }

  if (!report(changed, unrecorded, "")) return 0;
  commit(before);
  if (solo && destination !== "") advanceFocus(1);
  return changed;
}

/**
 * clearDestination takes the routing off the current target, leaving the
 * verdict and the rating where they are. The focus stays put: unlike routing a
 * run of frames, clearing one is a correction to the frame in front of you.
 */
export function clearDestination(): number {
  const frames = targets();
  if (frames === null) return 0;

  const before = snapshot(frames);
  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    if (g.destination === "") continue;
    g.destination = "";
    g.verb = "";
    queueDestination(g);
    changed++;
  }
  if (changed === 0 && unrecorded === 0) {
    app.notify("this frame is not going anywhere");
    return 0;
  }
  if (report(changed, unrecorded, "")) commit(before);
  return changed;
}

/**
 * setRating stars the current target, 0 clearing it. Pressing a frame's own
 * rating again clears it, which is how every other culling tool behaves.
 *
 * Ratings do not move the focus: a rating is usually the first of two presses
 * on the same frame, the second being the verdict.
 */
export function setRating(stars: number) {
  if (stars < 0 || stars > MAX_RATING) return;
  const frames = targets();
  if (frames === null) return;

  const solo = app.selection.size === 0;
  const clearing = stars !== 0 && solo && frames.length === 1 && frames[0].rating === stars;
  const value = clearing ? 0 : stars;
  const before = snapshot(frames);

  let changed = 0;
  let unrecorded = 0;
  for (const g of frames) {
    if (g.hash === "") {
      unrecorded++;
      continue;
    }
    g.rating = value;
    queueRating(g);
    changed++;
  }

  if (report(changed, unrecorded, "")) commit(before);
}

export function message(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
