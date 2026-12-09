<script lang="ts">
  import Icon from "./Icon.svelte";
  import {
    buildTimelineMarkers,
    formatScrubberDate,
    ratioToItemIndex,
  } from "./timelineScrubber";
  import { liquidGlass } from "./liquidGlass";

  type TimelineItemLike = {
    first: {
      id: number;
      date: number;
      reactions?: readonly unknown[];
    };
  };

  let {
    items,
    scrollRatio = 1,
    visible = false,
    pinnedId = null,
    localPinIds = new Set<number>(),
    cumHeights = undefined,
    totalHeight = undefined,
    onscrub,
    onbottom,
  }: {
    items: readonly TimelineItemLike[];
    scrollRatio?: number;
    visible?: boolean;
    pinnedId?: number | null;
    localPinIds?: ReadonlySet<number>;
    cumHeights?: ArrayLike<number>;
    totalHeight?: number;
    onscrub: (index: number) => void;
    onbottom: () => void;
  } = $props();

  let railEl = $state<HTMLDivElement>();
  let hovering = $state(false);
  let dragging = $state(false);
  let dragRatio = $state(1);

  const clampedRatio = $derived(
    dragging ? dragRatio : Math.min(1, Math.max(0, Number.isFinite(scrollRatio) ? scrollRatio : 1)),
  );
  const shown = $derived(items.length > 0 && (visible || hovering || dragging));
  const markers = $derived(
    shown ? buildTimelineMarkers(items, pinnedId, localPinIds, 32, cumHeights, totalHeight) : [],
  );
  const activeIdx = $derived(ratioToItemIndex(clampedRatio, items.length, cumHeights, totalHeight));
  const dateLabel = $derived(
    items[activeIdx] ? formatScrubberDate(items[activeIdx].first.date) : "",
  );

  function ratioFromClientY(clientY: number): number {
    if (!railEl) return 1;
    const rect = railEl.getBoundingClientRect();
    if (rect.height <= 0) return 1;
    return Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  }

  function scrubAtClientY(clientY: number) {
    const r = ratioFromClientY(clientY);
    dragRatio = r;
    onscrub(ratioToItemIndex(r, items.length, cumHeights, totalHeight));
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.button !== 0 || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    scrubAtClientY(event.clientY);
  }

  function handlePointerMove(event: PointerEvent) {
    if (!dragging) return;
    event.preventDefault();
    scrubAtClientY(event.clientY);
  }

  function finishDrag(event: PointerEvent) {
    if (!dragging) return;
    dragging = false;
    (event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (items.length === 0) return;
    let idx = activeIdx;
    if (event.key === "ArrowUp") idx = Math.max(0, idx - 1);
    else if (event.key === "ArrowDown") idx = Math.min(items.length - 1, idx + 1);
    else if (event.key === "Home") idx = 0;
    else if (event.key === "End") idx = items.length - 1;
    else return;
    event.preventDefault();
    onscrub(idx);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="timeline-scrubber"
  class:shown
  class:dragging
  onpointerenter={() => (hovering = true)}
  onpointerleave={() => (hovering = false)}
  onfocusin={() => (hovering = true)}
  onfocusout={() => (hovering = false)}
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
    onkeydown={handleKeydown}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={finishDrag}
    onpointercancel={finishDrag}
  >
    {#each markers as marker (`${marker.kind}:${marker.messageId}`)}
      <span
        class="timeline-marker"
        class:pin={marker.kind === "pin"}
        style:top="{(marker.ratio * 100).toFixed(2)}%"
        aria-hidden="true"
      ></span>
    {/each}
    <span class="timeline-thumb" style:top="{(clampedRatio * 100).toFixed(2)}%"></span>
    {#if (dragging || hovering) && dateLabel}
      <div
        class="timeline-date-pill glass-surface"
        style:top="clamp(14px, {(clampedRatio * 100).toFixed(2)}%, calc(100% - 14px))"
        use:liquidGlass={{ radius: 14, tier: "capsule" }}
      >
        {dateLabel}
      </div>
    {/if}
  </div>

  <button
    type="button"
    class="timeline-bottom-btn glass-surface"
    title="К последним сообщениям"
    aria-label="К последним сообщениям"
    onclick={onbottom}
  ><Icon name="arrow-down" size={15} tone="solid" /></button>
</div>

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

  .timeline-rail:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .timeline-marker {
    position: absolute;
    left: 50%;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    transform: translate(-50%, -50%);
    background: var(--accent, #5ea5e8);
    opacity: 0.72;
    pointer-events: none;
  }

  .timeline-marker.pin {
    width: 7px;
    height: 7px;
    background: var(--warning-fg, #fbbf24);
    opacity: 0.96;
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

  .timeline-bottom-btn {
    width: 30px;
    height: 30px;
    padding: 0;
    border-radius: 50%;
    background-color: var(--glass-bg-elevated, var(--bg-raised));
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) ease, transform calc(110ms * var(--anim-speed-scale, 1)) ease;
  }

  .timeline-bottom-btn:hover {
    background-color: color-mix(in srgb, var(--accent) 16%, var(--glass-bg-elevated, var(--bg-raised)));
  }

  .timeline-bottom-btn:active {
    transform: scale(0.93);
  }

  .timeline-bottom-btn:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  :global(:root[data-theme="light"]) .timeline-rail {
    background: rgb(15 23 42 / 7%);
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-scrubber,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-thumb,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-bottom-btn {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .timeline-date-pill {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .timeline-scrubber.dragging .timeline-thumb {
    transform: translate(-50%, -50%);
  }

  :global(:root[data-reduced-motion="true"]) .timeline-bottom-btn:active {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .timeline-scrubber,
    .timeline-thumb,
    .timeline-bottom-btn {
      transition: none;
    }

    .timeline-date-pill {
      animation: none;
    }

    .timeline-scrubber.dragging .timeline-thumb {
      transform: translate(-50%, -50%);
    }

    .timeline-bottom-btn:active {
      transform: none;
    }
  }
</style>
