<script lang="ts">
  // The image, large, with zoom and panning.
  //
  // The wheel and a trackpad pinch zoom towards the pointer, from the fitted
  // size to twice 1:1; a double-click and the zoom key jump between fitted and
  // 1:1; a drag or the arrows pan.
  //
  // Internal to the two loupe screens rather than part of their contract: both
  // draw the same stage and differ only in what floats on top of it, so the
  // zoom maths lives here once. Whatever the parent puts in its children is
  // rendered over the image — the verdict badge, the hint chips — inside a
  // layer that takes no pointer events, so a drag that starts on a chip still
  // pans the photograph underneath it.

  import type { Snippet } from "svelte";
  import type { GroupDTO } from "../lib/bindings";
  import { app, loupe } from "../lib/state.svelte";
  import { developURL, previewURL } from "../lib/preview";

  interface Props {
    group: GroupDTO | null;
    /** Breathing room between the image and the edge of the stage. */
    padding?: number;
    children?: Snippet;
  }

  let { group, padding = 22, children }: Props = $props();

  let imgEl = $state<HTMLImageElement | null>(null);
  let stage = $state<HTMLDivElement | null>(null);
  /** How much larger than fitted the image is at one image pixel per screen pixel. */
  let oneToOne = $state(1);
  let scale = $derived(!app.zoom ? 1 : app.magnify > 0 ? app.magnify : oneToOne);
  let dragging = $state(false);
  let dragX = 0;
  let dragY = 0;

  let url = $derived(group ? previewURL(group) : "");

  // Tier 3 is an upgrade, never a dependency. On a frame with no JPEG the
  // embedded preview runs out of pixels well before 1:1, so zooming asks for
  // the demosaiced RAW instead — and quietly settles for the embedded preview
  // again if this build has no demosaicer, or the frame defeats it, or the one
  // retry fails too. Nothing is reported: it is the same photograph either
  // way, and a toast in the middle of a cull is worse than a softer zoom.
  let develop = $derived(group ? developURL(group) : "");
  let retries = $state(0);
  let exhausted = $state(false);

  let src = $derived(
    app.zoom && develop !== "" && !exhausted ? develop + (retries > 0 ? `&retry=${retries}` : "") : url,
  );

  // Every frame is worth one fresh attempt, whatever the last one did.
  $effect(() => {
    develop;
    retries = 0;
    exhausted = false;
  });

  // A single retry covers the read that lost a race with a sleeping drive; a
  // second failure means the tier is not going to work for this frame.
  function onError() {
    if (src === url) return; // the embedded preview itself failed — nothing left
    if (retries === 0) {
      retries = 1;
      return;
    }
    exhausted = true;
  }

  // 1:1 means one image pixel per screen pixel, so the factor is however much
  // the preview was shrunk to fit the stage.
  function measure() {
    oneToOne = imgEl && imgEl.clientWidth > 0 ? Math.max(1, imgEl.naturalWidth / imgEl.clientWidth) : 1;
  }

  $effect(() => {
    // Re-measure whenever the zoom is toggled or the bytes on screen change.
    app.zoom;
    src;
    measure();
  });

  /** Where a pointer is, measured from the centre of the stage. */
  function fromCentre(e: { clientX: number; clientY: number }): [number, number] {
    const r = stage!.getBoundingClientRect();
    return [e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)];
  }

  /**
   * zoomTo sets the magnification and keeps the point of the photograph under
   * (x, y) where it is, so zooming goes towards what the pointer is on rather
   * than towards the middle. Zooming back out to the fitted size is the same as
   * leaving the zoom.
   */
  function zoomTo(to: number, x: number, y: number) {
    const from = scale;
    to = Math.min(to, Math.max(2, oneToOne * 2));
    if (to <= 1.01) {
      app.resetZoom();
      return;
    }
    // On screen a point u of the image sits at scale × (u + pan) from the
    // centre, so holding it still across a change of scale moves the pan by
    // the difference of the two reciprocals.
    app.panX += x * (1 / to - 1 / from);
    app.panY += y * (1 / to - 1 / from);
    app.zoom = true;
    app.magnify = to;
    clamp();
  }

  // A mouse wheel arrives in large steps and a trackpad in many small ones;
  // a pinch is a wheel with ctrl held everywhere but WebKit, which sends its
  // own gesture events carrying the scale since the fingers went down.
  function onWheel(e: WheelEvent) {
    if (!imgEl) return;
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const [x, y] = fromCentre(e);
    zoomTo(scale * Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)), x, y);
  }

  let pinchFrom = 1;

  function onGestureStart(e: Event) {
    e.preventDefault();
    pinchFrom = scale;
  }

  function onGestureChange(e: Event) {
    e.preventDefault();
    const g = e as Event & { scale: number; clientX: number; clientY: number };
    const [x, y] = fromCentre(g);
    zoomTo(pinchFrom * g.scale, x, y);
  }

  // Bound by hand: the wheel has to be cancellable or the page scrolls, and
  // the gesture events are not ones Svelte knows the names of.
  $effect(() => {
    const el = stage;
    if (!el) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  });

  function onDblClick(e: MouseEvent) {
    if (app.zoom) {
      app.resetZoom();
      return;
    }
    const [x, y] = fromCentre(e);
    zoomTo(oneToOne, x, y);
    // 1:1 by name rather than by number, so it stays 1:1 if a sharper image
    // arrives for the same frame.
    if (app.zoom) app.magnify = 0;
  }

  /** clamp keeps the pan within the part of the image that is off stage. */
  function clamp() {
    if (!imgEl || !stage || scale <= 1) {
      app.panX = 0;
      app.panY = 0;
      return;
    }
    const limitX = Math.max(0, (imgEl.clientWidth * scale - stage.clientWidth) / 2 / scale);
    const limitY = Math.max(0, (imgEl.clientHeight * scale - stage.clientHeight) / 2 / scale);
    app.panX = Math.max(-limitX, Math.min(limitX, app.panX));
    app.panY = Math.max(-limitY, Math.min(limitY, app.panY));
  }

  // Arrow keys pan while zoomed, and the key layer has no way to clamp on its
  // own. Handing the handler back on teardown matters: a stage that has left
  // the document must not go on receiving pans through a stale closure.
  $effect(() => {
    loupe.pan = (dx: number, dy: number) => {
      if (!app.zoom) return;
      app.panX += dx / scale;
      app.panY += dy / scale;
      clamp();
    };
    return () => {
      loupe.pan = () => {};
    };
  });

  function onPointerDown(e: PointerEvent) {
    if (!app.zoom) return;
    dragging = true;
    dragX = e.clientX;
    dragY = e.clientY;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onPointerMove(e: PointerEvent) {
    if (!dragging) return;
    app.panX += (e.clientX - dragX) / scale;
    app.panY += (e.clientY - dragY) / scale;
    dragX = e.clientX;
    dragY = e.clientY;
    clamp();
  }

  function onPointerUp(e: PointerEvent) {
    if (!dragging) return;
    dragging = false;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  }
</script>

<div
  class="stage"
  bind:this={stage}
  class:zoomed={app.zoom}
  class:dragging
  style:padding="{padding}px"
  role="img"
  aria-label={group ? group.stem : "no frame"}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={onPointerUp}
  onpointercancel={onPointerUp}
  ondblclick={onDblClick}
>
  {#if group && url !== ""}
    <img
      bind:this={imgEl}
      {src}
      alt={group.stem}
      onload={measure}
      onerror={onError}
      style:transform="scale({scale}) translate({app.panX}px, {app.panY}px)"
    />
  {:else if group}
    <span class="missing">no preview for {group.stem}</span>
  {:else}
    <span class="missing">nothing to show</span>
  {/if}

  {#if children}
    <div class="float">{@render children()}</div>
  {/if}
</div>

<style>
  /* Flex, not grid, and the distinction is the whole reason the image used to
     hang off the bottom of the stage. A grid item's `max-height: 100%`
     resolves against its track, and the single implicit row was auto-sized to
     the photograph's own height — so the track grew past the stage, the
     percentage ceiling never bit, and the image was laid out from the top-left
     of a box taller than the one clipping it. A flex item's percentage
     resolves against the flex container, which is the box that does the
     clipping, so the image can never be larger than what is on screen. */
  .stage {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    background: var(--bg-app);
  }

  .stage.zoomed {
    cursor: grab;
  }

  .stage.dragging {
    cursor: grabbing;
  }

  .stage img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
    transform-origin: center center;
  }

  .missing {
    color: var(--text-dim);
    font-size: 14px;
    max-width: 90%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Informational only: everything the parent floats here is readable, and
     none of it is in the way of a drag. */
  .float {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
</style>
