<script lang="ts">
  // Space: the photograph, and nothing else, over the whole window.
  //
  // No bars, no card, no filmstrip, no hints: this is the view for judging a
  // frame, and everything that names a key is one Space or Esc away. The
  // verdict keys and the arrows keep working, so the one thing drawn over the
  // photograph is the stripe that says a key landed.

  import type { GroupDTO } from "../lib/bindings";
  import { app } from "../lib/state.svelte";
  import { verdictOf } from "../lib/verdict";
  import LoupeStage from "./LoupeStage.svelte";

  interface Props {
    /** Defaults to the opened folder's frames. */
    groups?: GroupDTO[];
    /** Defaults to the app's focused frame. */
    index?: number;
  }

  let { groups, index }: Props = $props();

  let group = $derived<GroupDTO | null>((groups ?? app.groups)[index ?? app.focusIndex] ?? null);
  let verdict = $derived(group ? verdictOf(group) : "");
</script>

<section class="photo" aria-label="Photograph" data-verdict={verdict}>
  <LoupeStage {group} padding={0}>
    {#if verdict !== ""}
      <span class="stripe {verdict}"></span>
    {/if}
  </LoupeStage>
</section>

<style>
  /* Fixed, so it covers the title bar and the status bar as well as the
     panes; below the dialogs and palettes, which still open over it. */
  .photo {
    position: fixed;
    inset: 0;
    z-index: 25;
    display: flex;
    background: var(--bg-app);
  }

  .stripe {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
  }

  .stripe.keep {
    background: var(--keep);
  }

  .stripe.cut {
    background: var(--cut);
  }
</style>
