<script lang="ts">
  // Every binding the app is running with, read from the config rather than
  // hardcoded, so a remapped keymap documents itself.

  import { actionOf } from "../lib/actions";
  import { formatChord } from "../lib/keymap";
  import { app } from "../lib/state.svelte";

  /** Actions in the order they are learned, rather than alphabetically. */
  const order = [
    "focus-left",
    "focus-right",
    "focus-up",
    "focus-down",
    "cycle-layout",
    "toggle-loupe",
    "zoom",
    "enter-compare",
    "toggle-select",
    "select-all",
    "escape",
    "verdict-keep",
    "verdict-cut",
    "verdict-clear",
    "mask-toggle-raw",
    "mask-toggle-jpeg",
    "rate-1",
    "rate-2",
    "rate-3",
    "rate-4",
    "rate-5",
    "rate-clear",
    "apply",
    "undo",
    "redo",
    "toggle-sidebar",
    "focus-path",
    "focus-tree",
    "add-root",
    "copy-path",
    "move-palette",
    "copy-palette",
    "filter-palette",
    "search",
    "command-palette",
    "open-settings",
    "keymap-overlay",
  ];

  const labels: Record<string, string> = {
    // Shift is not a binding of its own — it modifies whatever the focus keys
    // are bound to — so the overlay names it on the action it modifies.
    "focus-left": "move focus left (shift extends the selection)",
    "focus-right": "move focus right (shift extends the selection)",
    "focus-up": "move focus up (shift extends the selection)",
    "focus-down": "move focus down (shift extends the selection)",
    "cycle-layout": "cycle layout",
    zoom: "1:1 zoom (loupe)",
    "toggle-select": "toggle selection",
    "select-all": "select all",
    escape: "clear selection / leave loupe",
    "verdict-keep": "keep the frame, and move on (again clears it)",
    "verdict-cut": "cut the frame, and move on (again clears it)",
    "verdict-clear": "clear the verdict — the whole selection, if there is one",
    "mask-toggle-raw": "keep or drop the RAW half, and move on",
    "mask-toggle-jpeg": "keep or drop the JPEG half, and move on",
    "rate-1": "one star",
    "rate-2": "two stars",
    "rate-3": "three stars",
    "rate-4": "four stars",
    "rate-5": "five stars",
    "rate-clear": "clear the rating",
    apply: "apply pending verdicts",
    undo: "undo — the last decision key, then the last batch of files",
    redo: "redo a decision that undo took back",
    "toggle-sidebar": "show or hide the sidebar",
    "focus-path": "jump to the folder path box",
    "focus-tree": "jump to the folder tree (arrows move, ↩ opens)",
    "add-root": "add a folder to the sidebar",
    "copy-path": "copy the open folder's path",
    "keymap-overlay": "this overlay",
    "copy-palette": "copy frames to a folder, now",
    "move-palette": "move frames to a folder, now",
    "filter-palette": "filters",
    "command-palette": "command palette",
  };

  let actions = $derived.by(() => {
    const known = Object.keys(app.keymap);
    const sorted = order.filter((a) => known.includes(a));
    for (const a of known.sort()) if (!sorted.includes(a)) sorted.push(a);
    return sorted;
  });
</script>

<div class="scrim">
  <div class="panel" role="dialog" aria-label="Keyboard shortcuts">
    <h2>Keys</h2>
    <table>
      <tbody>
        {#each actions as action}
          <tr>
            <td class="keys">
              {#each app.keymap[action] ?? [] as chord}
                <kbd>{formatChord(chord)}</kbd>
              {/each}
            </td>
            <td class="label">
              <!-- An action added since this list was written is named by the
                   registry rather than by its id. -->
              {labels[action] ?? actionOf(action)?.label ?? action}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
    <p class="foot">Esc or ? to close</p>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 35;
    display: grid;
    place-items: center;
    background: var(--scrim-keymap);
  }

  .panel {
    width: min(520px, 88vw);
    max-height: 82vh;
    overflow-y: auto;
    padding: 18px 20px;
    border-radius: 10px;
    background: var(--bg-chrome);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-dialog);
  }

  h2 {
    margin: 0 0 12px;
    font-size: 15px;
    color: var(--text);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }

  td {
    padding: 4px 0;
    vertical-align: top;
  }

  .keys {
    width: 140px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .label {
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }

  kbd {
    display: inline-block;
    margin-right: 4px;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--bg-raised);
    border: 1px solid var(--border-strong);
    color: var(--text);
    font-family: inherit;
    font-size: 11px;
  }

  .foot {
    margin: 14px 0 0;
    font-size: 11px;
    color: var(--text-dim);
  }
</style>
