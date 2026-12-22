<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    formatScrubberDate,
    projectTimelineMarkers,
    ratioToItemIndex,
    timelineMarkerRows,
    type TimelineItemLike,
  } from "./timelineScrubber";
  import { liquidGlass } from "./liquidGlass";

  let {
    items,
    scrollRatio = 1,
    visible = false,
    pinnedId = null,
    localPinIds = new Set<number>(),
    cumHeights = undefined,
    totalHeight = undefined,
    onscrub,
    onjump,
  }: {
    items: readonly TimelineItemLike[];
    scrollRatio?: number;
    visible?: boolean;
    pinnedId?: number | null;
    localPinIds?: ReadonlySet<number>;
    cumHeights?: ArrayLike<number>;
    totalHeight?: number;
    onscrub: (index: number) => void;
    onjump?: (messageId: number, animated: boolean) => void;
  } = $props();

  const THUMB_HALF_PX = 11;

  let railEl = $state<HTMLDivElement>();
  let hovering = $state(false);
  let focused = $state(false);
  let dragging = $state(false);
  let dragPointerId = $state<number | null>(null);
  let dragRatio = $state(1);
  let scrubRaf = 0;
  let pendingClientY: number | null = null;

  const clampedRatio = $derived(
    dragging ? dragRatio : Math.min(1, Math.max(0, Number.isFinite(scrollRatio) ? scrollRatio : 1)),
  );
  const shown = $derived(items.length > 0 && (visible || hovering || focused || dragging));
  const markerRows = $derived(timelineMarkerRows(items, pinnedId, localPinIds));
  const markers = $derived(
    projectTimelineMarkers(items, markerRows, 32, cumHeights, totalHeight),
  );
  const activeIdx = $derived(ratioToItemIndex(clampedRatio, items.length, cumHeights, totalHeight));
  const activeDate = $derived(items[activeIdx]?.first.date);
  const dateLabel = $derived(activeDate === undefined ? "" : formatScrubberDate(activeDate));

  function ratioFromClientY(clientY: number): number {
    if (!railEl) return 1;
    const rect = railEl.getBoundingClientRect();
    const usable = rect.height - THUMB_HALF_PX * 2;
    if (usable <= 0) {
      if (rect.height <= 0) return 1;
      return Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    }
    return Math.min(1, Math.max(0, (clientY - (rect.top + THUMB_HALF_PX)) / usable));
  }

  function cancelPendingScrub() {
    if (scrubRaf !== 0) {
      cancelAnimationFrame(scrubRaf);
      scrubRaf = 0;
    }
    pendingClientY = null;
  }

  function scrubAtClientY(clientY: number) {
    const r = ratioFromClientY(clientY);
    dragRatio = r;
    onscrub(ratioToItemIndex(r, items.length, cumHeights, totalHeight));
  }

  function handlePointerDown(event: PointerEvent) {
    if (dragging || !event.isPrimary || event.button !== 0 || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    railEl?.focus({ preventScroll: true });
    cancelPendingScrub();
    dragging = true;
    dragPointerId = event.pointerId;
    (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    scrubAtClientY(event.clientY);
  }

  function handlePointerMove(event: PointerEvent) {
    if (!dragging || (dragPointerId !== null && event.pointerId !== dragPointerId)) return;
    event.preventDefault();
    pendingClientY = event.clientY;
    if (scrubRaf === 0) {
      scrubRaf = requestAnimationFrame(() => {
        scrubRaf = 0;
        const y = pendingClientY;
        pendingClientY = null;
        if (dragging && y !== null) {
          scrubAtClientY(y);
        }
      });
    }
  }

  function finishDrag(event: PointerEvent) {
    if (!dragging || (dragPointerId !== null && event.pointerId !== dragPointerId)) return;
    const finalY = pendingClientY;
    cancelPendingScrub();
    if (finalY !== null && items.length > 0) {
      scrubAtClientY(finalY);
    }
    cancelDrag();
  }

  function cancelDrag() {
    cancelPendingScrub();
    const target = railEl;
    const pid = dragPointerId;
    dragging = false;
    dragPointerId = null;
    if (pid !== null && target?.hasPointerCapture?.(pid)) {
      target.releasePointerCapture(pid);
    }
  }

  onDestroy(cancelPendingScrub);

  $effect(() => {
    if (items.length === 0) {
      focused = false;
      hovering = false;
      return cancelDrag();
    }
    if (!dragging) return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") cancelDrag();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  });

  function handleKeydown(event: KeyboardEvent) {
    if (items.length === 0) return;
    let idx = activeIdx;
    const jump = Math.max(1, Math.round(items.length / 10));
    if (event.key === "ArrowUp" || event.key === "ArrowLeft") idx = Math.max(0, idx - 1);
    else if (event.key === "ArrowDown" || event.key === "ArrowRight") idx = Math.min(items.length - 1, idx + 1);
    else if (event.key === "PageUp") idx = Math.max(0, idx - jump);
    else if (event.key === "PageDown") idx = Math.min(items.length - 1, idx + jump);
    else if (event.key === "Home") idx = 0;
    else if (event.key === "End") idx = items.length - 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    onscrub(idx);
  }

  function jumpToMarker(marker: (typeof markers)[number], animated: boolean) {
    if (onjump) onjump(marker.messageId, animated);
    else onscrub(marker.index);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
{#if items.length > 0}
<div
  class="timeline-scrubber"
  class:shown
  class:dragging
  onpointerenter={() => (hovering = true)}
  onpointerleave={() => (hovering = false)}
  onfocusin={() => (focused = true)}
  onfocusout={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) focused = false;
  }}
>
  <div
    class="timeline-rail"
    bind:this={railEl}
    role="slider"
    tabindex="0"
    aria-orientation="vertical"
    aria-label="Шкала времени чата"
    aria-valuemin={0}
    aria-valuemax={Math.max(0, items.length - 1)}
    aria-valuenow={activeIdx}
    aria-valuetext={dateLabel ? `${dateLabel}, ${activeIdx + 1} из ${items.length}` : undefined}
    onkeydown={handleKeydown}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={finishDrag}
    onpointercancel={finishDrag}
    onlostpointercapture={finishDrag}
  >
    <span class="timeline-thumb" style:top="calc(11px + (100% - 22px) * {clampedRatio.toFixed(4)})"></span>
    {#if (dragging || hovering || focused) && dateLabel}
      <div
        class="timeline-date-pill glass-surface"
        style:top="clamp(14px, calc(11px + (100% - 22px) * {clampedRatio.toFixed(4)}), calc(100% - 14px))"
        use:liquidGlass={{ radius: 14, tier: "capsule" }}
      >
        {dateLabel}
      </div>
    {/if}
  </div>
  {#each markers as marker (`${marker.kind}:${marker.messageId}`)}
    <button
      type="button"
      class="timeline-marker"
      class:pin={marker.kind === "pin"}
      class:deleted={marker.kind === "deleted"}
      class:edited={marker.kind === "edited"}
      style:top="calc(11px + (100% - 22px) * {marker.ratio.toFixed(4)})"
      aria-label={`${marker.kind === "deleted" ? "Удалённое" : marker.kind === "edited" ? "Изменённое" : marker.kind === "pin" ? "Закреплённое" : "С реакцией"} сообщение ${marker.messageId}, перейти к сообщению`}
      title={`${marker.kind === "deleted" ? "Удалённое" : marker.kind === "edited" ? "Изменённое" : marker.kind === "pin" ? "Закреплённое" : "С реакцией"} сообщение`}
      onpointerdown={(event) => event.stopPropagation()}
      onclick={(event) => jumpToMarker(marker, event.detail > 0)}
    ></button>
  {/each}
</div>
{/if}

<style>
  .timeline-scrubber {
    position: absolute;
    right: 6px;
    top: calc(var(--chat-top-inset, 68px) + 12px);
    bottom: calc(var(--chat-bottom-inset, 72px) + 124px);
    width: 30px;
    min-height: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    opacity: 0.56;
    pointer-events: auto;
    transition: opacity calc(180ms * var(--anim-speed-scale, 1)) ease;
  }

  .timeline-scrubber:hover,
  .timeline-scrubber.shown {
    opacity: 1;
  }

  .timeline-rail {
    position: relative;
    flex: 1;
    width: 16px;
    min-height: 0;
    border-radius: 999px;
    background: rgb(255 255 255 / 7%);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
    cursor: ns-resize;
    touch-action: none;
  }

  /* Use the full wrapper width for touch and pen without expanding the track. */
  .timeline-rail::before {
    content: "";
    position: absolute;
    inset: 0 -8px;
    touch-action: none;
  }

  .timeline-rail:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .timeline-marker {
    position: absolute;
    left: 50%;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    transform: translate(-50%, -50%);
    background: transparent;
    cursor: pointer;
    z-index: 2;
  }

  .timeline-marker::after {
    content: "";
    position: absolute;
    inset: 5px;
    border-radius: 50%;
    background: var(--accent, #5ea5e8);
    opacity: 0.8;
    box-shadow: 0 0 7px color-mix(in srgb, var(--accent, #5ea5e8) 72%, transparent);
    transition: transform 130ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)), opacity 130ms ease;
  }

  .timeline-marker:focus-visible::after {
    opacity: 1;
  }

  @media (hover: hover) and (pointer: fine) {
    .timeline-marker:hover::after {
    transform: scale(1.25);
    opacity: 1;
    }
  }

  .timeline-marker:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 1px;
  }

  .timeline-marker.pin::after {
    inset: 4px;
    background: var(--warning-fg, #fbbf24);
    opacity: 0.96;
    box-shadow: 0 0 9px color-mix(in srgb, var(--warning-fg, #fbbf24) 82%, transparent);
  }

  .timeline-marker.deleted::after {
    background: var(--danger-fg, #ef5350);
    box-shadow: 0 0 8px color-mix(in srgb, var(--danger-fg, #ef5350) 72%, transparent);
  }

  .timeline-marker.edited::after {
    background: var(--info-fg, #38bdf8);
    box-shadow: 0 0 8px color-mix(in srgb, var(--info-fg, #38bdf8) 72%, transparent);
  }

  .timeline-thumb {
    position: absolute;
    left: 50%;
    width: 10px;
    height: 22px;
    border-radius: 999px;
    transform: translate(-50%, -50%);
    background: var(--accent, #5ea5e8);
    box-shadow: 0 2px 8px rgb(0 0 0 / 35%);
    pointer-events: none;
    transition: transform calc(140ms * var(--anim-speed-scale, 1)) ease, box-shadow calc(140ms * var(--anim-speed-scale, 1)) ease;
  }

  .timeline-scrubber.dragging {
    opacity: 1;
  }

  .timeline-scrubber.dragging .timeline-thumb {
    transform: translate(-50%, -50%) scale(1.22);
    box-shadow:
      0 0 0 4px color-mix(in srgb, var(--accent) 24%, transparent),
      0 2px 10px rgb(0 0 0 / 32%);
  }

  .timeline-date-pill {
    position: absolute;
    right: 22px;
    transform: translateY(-50%);
    padding: 4px 10px;
    border-radius: 14px;
    white-space: nowrap;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    pointer-events: none;
    animation: timeline-pill-in calc(140ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes timeline-pill-in {
    from { opacity: 0; translate: 4px 0; scale: 0.96; }
    to { opacity: 1; translate: 0 0; scale: 1; }
  }

  :global(:root[data-theme="light"]) .timeline-rail {
    background: rgb(15 23 42 / 7%);
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-scrubber,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-thumb {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-marker::after {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .timeline-marker:hover::after {
    transform: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-date-pill {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .timeline-scrubber.dragging .timeline-thumb {
    transform: translate(-50%, -50%);
  }

  @media (prefers-reduced-motion: reduce) {
    .timeline-scrubber,
    .timeline-thumb {
      transition: none;
    }

    .timeline-marker::after {
      transition: none;
    }

    .timeline-marker:hover::after {
      transform: none;
    }

    .timeline-date-pill {
      animation: none;
    }

    .timeline-scrubber.dragging .timeline-thumb {
      transform: translate(-50%, -50%);
    }
  }
</style>
