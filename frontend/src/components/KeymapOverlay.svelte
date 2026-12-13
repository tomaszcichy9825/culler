<script lang="ts">
  // Every binding the app is running with, read from the config rather than
  // hardcoded, so a remapped keymap documents itself.

  import { actionOf } from "../lib/actions";
  import { formatChord } from "../lib/keymap";
  import { app } from "../lib/state.svelte";

  /** Actions by what they are for, each group in the order it is learned. */
  const groups: [string, string[]][] = [
    [
      "Move around",
      [
        "focus-left",
        "focus-right",
        "focus-up",
        "focus-down",
        "cycle-layout",
        "toggle-loupe",
        "zoom",
        "enter-compare",
        "escape",
      ],
    ],
    ["Judge", ["verdict-keep", "verdict-cut", "verdict-clear", "mask-toggle-raw", "mask-toggle-jpeg"]],
    ["Rate", ["rate-1", "rate-2", "rate-3", "rate-4", "rate-5", "rate-clear"]],
    ["Select", ["toggle-select", "select-all"]],
    ["Files", ["move-palette", "copy-palette", "apply", "undo", "redo", "write-metadata"]],
    ["Find", ["search", "filter-palette", "command-palette", "copy-path"]],
    ["Folders", ["focus-path", "focus-tree", "add-root"]],
    [
      "Window",
      [
        "mode-cull",
        "mode-map",
        "mode-import",
        "layout-1",
        "layout-2",
        "layout-3",
        "pane-left",
        "pane-centre",
        "pane-right",
        "toggle-sidebar",
        "open-settings",
        "keymap-overlay",
      ],
    ],
  ];

  const labels: Record<string, string> = {
    // Shift is not a binding of its own — it modifies whatever the focus keys
    // are bound to — so the overlay names it on the action it modifies.
    "focus-left": "focus left (⇧ extends)",
    "focus-right": "focus right (⇧ extends)",
    "focus-up": "focus up (⇧ extends)",
    "focus-down": "focus down (⇧ extends)",
    "cycle-layout": "cycle layout",
    zoom: "1:1 zoom (wheel or pinch zooms too)",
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

  // A binding the list above has not heard of still shows, under its own
  // heading, so a new action is never missing from its own documentation.
  let sections = $derived.by(() => {
    const known = Object.keys(app.keymap);
    const out = groups
      .map(([title, actions]) => ({ title, actions: actions.filter((a) => known.includes(a)) }))
      .filter((g) => g.actions.length > 0);
    const listed = new Set(groups.flatMap(([, actions]) => actions));
    const rest = known.filter((a) => !listed.has(a)).sort();
    if (rest.length > 0) out.push({ title: "Other", actions: rest });
    return out;
  });
</script>

<div class="scrim">
  <div class="panel" role="dialog" aria-label="Keyboard shortcuts">
    <h2>Keys</h2>
    <div class="groups">
      {#each sections as section (section.title)}
        <section>
          <h3>{section.title}</h3>
          <table>
            <tbody>
              {#each section.actions as action (action)}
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
        </section>
      {/each}
    </div>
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
    width: min(1080px, 94vw);
    max-height: 90vh;
    overflow-y: auto;
    padding: 18px 20px;
    border-radius: 10px;
    background: var(--bg-chrome);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-dialog);
  }

  h2 {
    margin: 0 0 12px;
    font-size: 16px;
    color: var(--text);
  }

  /* As many columns as the window has room for; a group never splits. */
  .groups {
    columns: 300px;
    column-gap: 28px;
  }

  section {
    break-inside: avoid;
    margin-bottom: 14px;
  }

  h3 {
    margin: 0 0 4px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--border-faint);
    font-size: 11.5px;
    font-weight: 400;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-faint);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }

  td {
    padding: 3px 0;
    vertical-align: top;
  }

  .keys {
    width: 96px;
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
    font-size: 12.5px;
  }

  .foot {
    margin: 0;
    font-size: 12.5px;
    color: var(--text-dim);
  }
</style>
