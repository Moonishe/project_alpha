<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    formatScrubberDate,
    projectTimelineMarkerGroups,
    TIMELINE_RAIL_INSET_PX,
    type TimelineMarker,
    type TimelineMarkerGroup,
    type TimelineMarkerKind,
    ratioToItemIndex,
    timelineMarkerRows,
    type TimelineItemLike,
  } from "./timelineScrubber";
  import { contextMenu, closeMenuForOwner, openMenu, type MenuItem } from "./menu.svelte";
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

  const PAGE_SIZE = 24;
  const MENU_OWNER = Symbol("timeline-markers");
  const MARKER_NAMES: Record<TimelineMarkerKind, string> = {
    deleted: "Удалённое", edited: "Изменённое", pin: "Закреплённое", reaction: "С реакцией",
  };
  const MARKER_ICONS: Record<TimelineMarkerKind, string> = {
    deleted: "close", edited: "edit", pin: "pin", reaction: "heart",
  };

  let railEl = $state<HTMLDivElement>();
  let railHeight = $state(0);
  let railHover = $state(false);
  let railFocused = $state(false);
  let menuGroupId = $state<number | null>(null);
  let menuFirstAction = $state.raw<(() => void) | null>(null);
  let destroyed = false;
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
    projectTimelineMarkerGroups(items, markerRows, railHeight, cumHeights, totalHeight),
  );
  const menuOpen = $derived(menuFirstAction !== null && contextMenu.items[0]?.action === menuFirstAction);
  const activeIdx = $derived(ratioToItemIndex(clampedRatio, items.length, cumHeights, totalHeight));
  const activeDate = $derived(items[activeIdx]?.first.date);
  const dateLabel = $derived(activeDate === undefined ? "" : formatScrubberDate(activeDate));

  function ratioFromClientY(clientY: number): number {
    if (!railEl) return 1;
    const rect = railEl.getBoundingClientRect();
    const usable = rect.height - TIMELINE_RAIL_INSET_PX * 2;
    if (usable <= 0) {
      if (rect.height <= 0) return 1;
      return Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    }
    return Math.min(1, Math.max(0, (clientY - (rect.top + TIMELINE_RAIL_INSET_PX)) / usable));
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

  let markerDrag: { pointerId: number; startY: number; promoted: boolean } | null = null;
  let suppressMarkerClick = false;

  function startRailDrag(event: PointerEvent) {
    if (dragging || !event.isPrimary || event.button !== 0 || items.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    railEl?.focus({ preventScroll: true });
    cancelPendingScrub();
    dragging = true;
    dragPointerId = event.pointerId;
    try {
      railEl?.setPointerCapture?.(event.pointerId);
    } catch {
      // Ignore synthetic/non-capturable pointer events (e.g. jsdom or already released).
    }
    scrubAtClientY(event.clientY);
  }

  function handlePointerDown(event: PointerEvent) {
    startRailDrag(event);
  }

  function handleMarkerPointerDown(event: PointerEvent) {
    event.stopPropagation();
    suppressMarkerClick = false;
    if (dragging || !event.isPrimary || event.button !== 0 || items.length === 0) {
      markerDrag = null;
      return;
    }
    markerDrag = { pointerId: event.pointerId, startY: event.clientY, promoted: false };
  }

  function handleMarkerPointerMove(event: PointerEvent) {
    if (!markerDrag || markerDrag.pointerId !== event.pointerId) return;
    if (!markerDrag.promoted) {
      if (Math.abs(event.clientY - markerDrag.startY) < 5) return;
      markerDrag.promoted = true;
      suppressMarkerClick = true;
      startRailDrag(event);
      return;
    }
    handlePointerMove(event);
  }

  function handleMarkerPointerEnd(event: PointerEvent) {
    if (!markerDrag || markerDrag.pointerId !== event.pointerId) return;
    const promoted = markerDrag.promoted;
    markerDrag = null;
    if (promoted) finishDrag(event);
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
    markerDrag = null;
    const target = railEl;
    const pid = dragPointerId;
    dragging = false;
    dragPointerId = null;
    if (pid !== null && target?.hasPointerCapture?.(pid)) {
      target.releasePointerCapture(pid);
    }
  }

  onDestroy(() => {
    destroyed = true;
    closeMenuForOwner(MENU_OWNER);
    cancelPendingScrub();
  });

  // A loaded row can vanish or change account/topic while the group is open.
  // Invalidate that menu's frozen targets as soon as its membership changes.
  $effect(() => {
    void markerRows;
    untrack(() => closeMenuForOwner(MENU_OWNER));
  });

  $effect(() => {
    if (items.length === 0) {
      focused = false;
      hovering = false;
      railHover = false;
      railFocused = false;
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

  function markerTitle(marker: TimelineMarker) {
    const primary = marker.kind === "reaction" ? "Сообщение с реакцией" : `${MARKER_NAMES[marker.kind]} сообщение`;
    const extras = marker.kinds.slice(1).map(kind => MARKER_NAMES[kind].toLowerCase());
    const date = formatScrubberDate(marker.date);
    return `${primary} ${marker.messageId}${extras.length ? ` (${extras.join(", ")})` : ""}${date ? ` · ${date}` : ""}`;
  }

  function groupTitle(group: TimelineMarkerGroup) {
    return `Отметки рядом: ${group.markers.length} · ${group.kinds.map(kind => MARKER_NAMES[kind]).join(", ")}. Выбрать сообщение`;
  }

  function jumpToMarker(marker: TimelineMarker) {
    // Menu rows are snapshots; obtain the current index before dispatching.
    if (destroyed) return;
    const current = markerRows.find(row => row.messageId === marker.messageId);
    if (!current) return;
    if (onjump) onjump(current.messageId, true);
    else onscrub(current.index);
  }

  function openMarkerGroup(group: TimelineMarkerGroup, anchor: HTMLButtonElement, page = 0, event?: MouseEvent) {
    if (destroyed || !anchor.isConnected) return;
    const currentGroup = markers.find(candidate => candidate.markers[0].messageId === group.markers[0].messageId);
    if (!currentGroup || currentGroup.markers.length < 2) return;
    const membership = markerRows;
    const stillCurrent = () => !destroyed && markerRows === membership;
    const count = currentGroup.markers.length;
    const maxPage = Math.ceil(count / PAGE_SIZE) - 1;
    const currentPage = Math.max(0, Math.min(maxPage, page));
    const rows: MenuItem[] = currentGroup.markers.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
      .map(marker => ({ label: markerTitle(marker), icon: MARKER_ICONS[marker.kind],
        danger: marker.kind === "deleted", action: () => { if (stillCurrent()) jumpToMarker(marker); } }));
    if (currentPage > 0) rows.push({ label: `Назад · ${currentPage} из ${maxPage + 1}`, icon: "chevron-left", separator: true,
      action: () => { if (stillCurrent()) openMarkerGroup(currentGroup, anchor, currentPage - 1); } });
    if (currentPage < maxPage) rows.push({ label: `Далее · ${currentPage + 2} из ${maxPage + 1}`, icon: "chevron-right", separator: currentPage === 0,
      action: () => { if (stillCurrent()) openMarkerGroup(currentGroup, anchor, currentPage + 1); } });
    menuGroupId = currentGroup.markers[0].messageId;
    menuFirstAction = rows[0].action;
    const rect = anchor.getBoundingClientRect();
    openMenu(event ?? new MouseEvent("click", { clientX: rect.left, clientY: rect.bottom }), rows, null, MENU_OWNER);
  }

  function activateMarker(group: TimelineMarkerGroup, event: MouseEvent) {
    event.stopPropagation();
    if (suppressMarkerClick) {
      suppressMarkerClick = false;
      return;
    }
    if (group.markers.length === 1) jumpToMarker(group.markers[0]);
    else openMarkerGroup(group, event.currentTarget as HTMLButtonElement, 0, event);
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
    bind:clientHeight={railHeight}
    role="slider"
    tabindex="0"
    aria-orientation="vertical"
    aria-label="Шкала времени чата"
    aria-valuemin={0}
    aria-valuemax={Math.max(0, items.length - 1)}
    aria-valuenow={activeIdx}
    aria-valuetext={dateLabel ? `${dateLabel}, ${activeIdx + 1} из ${items.length}` : undefined}
    onkeydown={handleKeydown}
    onpointerenter={() => (railHover = true)}
    onpointerleave={() => (railHover = false)}
    onfocus={() => (railFocused = true)}
    onblur={() => (railFocused = false)}
    onpointerdown={handlePointerDown}
    onpointermove={handlePointerMove}
    onpointerup={finishDrag}
    onpointercancel={finishDrag}
    onlostpointercapture={finishDrag}
  ></div>
  <span class="timeline-thumb" style:top="calc(14px + (100% - 28px) * {clampedRatio.toFixed(4)})"></span>
  {#if (dragging || hovering || railFocused) && dateLabel && !menuOpen}
    <div
      class="timeline-date-pill glass-surface"
      style:top="clamp(14px, calc(14px + (100% - 28px) * {clampedRatio.toFixed(4)}), calc(100% - 14px))"
      use:liquidGlass={{ radius: 14, tier: "capsule" }}
    >
      {dateLabel}
    </div>
  {/if}
  {#each markers as group (group.markers[0].messageId)}
    {@const single = group.markers.length === 1}
    {@const label = single ? `${markerTitle(group.markers[0])}, перейти к сообщению` : groupTitle(group)}
    <button
      type="button"
      class="timeline-marker"
      class:pin={group.kind === "pin"}
      class:deleted={group.kind === "deleted"}
      class:edited={group.kind === "edited"}
      class:reaction={group.kind === "reaction"}
      class:cluster={!single}
      style:top="calc(14px + (100% - 28px) * {group.ratio.toFixed(5)})"
      aria-label={label}
      aria-haspopup={single ? undefined : "menu"}
      aria-expanded={single ? undefined : menuOpen && menuGroupId === group.markers[0].messageId}
      title={label}
      onpointerdown={handleMarkerPointerDown}
      onpointermove={handleMarkerPointerMove}
      onpointerup={handleMarkerPointerEnd}
      onpointercancel={handleMarkerPointerEnd}
      onclick={(event) => activateMarker(group, event)}
    >
      {#if !single}
        <span class="marker-count" class:mixed={group.kinds.length > 1} aria-hidden="true">
          {group.markers.length > 99 ? "99+" : group.markers.length}
          {#if group.kinds.length > 1}
            <span class="marker-kinds">
              {#each group.kinds as kind (kind)}<i class={kind}></i>{/each}
            </span>
          {/if}
        </span>
      {/if}
    </button>
  {/each}
</div>
{/if}

<style>
  .timeline-scrubber {
    position: absolute;
    right: 6px;
    top: calc(var(--chat-top-inset, 68px) + 12px);
    bottom: calc(var(--chat-bottom-inset, 72px) + 124px);
    width: 28px;
    --timeline-reaction: #75b8ff;
    --timeline-edited: #f9cd54;
    --timeline-deleted: #ff7878;
    --timeline-pin: #b7adfb;
    --timeline-marker-outline: #151c27;
    --timeline-count-text: #111820;
    min-height: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    pointer-events: none;
  }

  .timeline-rail {
    position: relative;
    flex: 1;
    width: 16px;
    flex-shrink: 0;
    align-self: center;
    opacity: 0.75;
    transition: opacity calc(180ms * var(--anim-speed-scale, 1)) ease;
    pointer-events: auto;
    min-height: 0;
    border-radius: 999px;
    background: rgb(255 255 255 / 7%);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
    cursor: ns-resize;
    touch-action: none;
  }

  .timeline-scrubber:is(.shown, :hover) .timeline-rail { opacity: 1; }

  /* Expand hit area slightly around the rail for easier dragging. */
  .timeline-rail::before {
    content: "";
    position: absolute;
    inset: 0 -6px;
    touch-action: none;
  }

  .timeline-rail:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .timeline-scrubber.dragging .timeline-rail:focus-visible {
    outline: none;
  }

  .timeline-marker {
    --marker-color: var(--timeline-reaction);
    position: absolute;
    left: 50%;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 9px;
    transform: translate(-50%, -50%);
    background: transparent;
    cursor: pointer;
    pointer-events: auto;
    z-index: 2;
  }

  .timeline-marker:not(.cluster)::after {
    content: "";
    display: block;
    box-sizing: border-box;
    width: 9px;
    height: 9px;
    border-radius: 50%;
    border: 1px solid var(--timeline-marker-outline);
    background: var(--marker-color);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--marker-color) 45%, transparent);
    transition: scale calc(120ms * var(--anim-speed-scale, 1)) ease;
  }

  .timeline-marker.edited { --marker-color: var(--timeline-edited); }
  .timeline-marker.deleted { --marker-color: var(--timeline-deleted); }
  .timeline-marker.pin { --marker-color: var(--timeline-pin); }
  .timeline-marker.edited:not(.cluster)::after { border-radius: 2px; rotate: 45deg; }
  .timeline-marker.deleted:not(.cluster)::after { border-radius: 2px; }
  .timeline-marker.pin:not(.cluster)::after {
    background: var(--timeline-marker-outline);
    border: 2px solid var(--marker-color);
    width: 10px;
    height: 10px;
  }

  .marker-count {
    box-sizing: border-box;
    min-width: 17px;
    max-width: 26px;
    min-height: 17px;
    padding: 1px 3px;
    border: 1px solid var(--timeline-marker-outline);
    border-radius: 7px;
    background: var(--marker-color);
    color: var(--timeline-count-text);
    font-weight: 750;
    font-size: 10px;
    line-height: 13px;
    font-variant-numeric: tabular-nums;
  }

  .marker-count.mixed {
    display: grid;
    grid-template-rows: auto 4px;
    gap: 1px;
    border-color: var(--marker-color);
    color: var(--text);
    background: var(--bg-raised);
  }
  .marker-kinds { display: flex; gap: 1px; min-width: 13px; }
  .marker-kinds i { flex: 1; background: var(--timeline-reaction); border-radius: 2px; }
  .marker-kinds i.deleted { background: var(--timeline-deleted); }
  .marker-kinds i.edited { background: var(--timeline-edited); }
  .marker-kinds i.pin { background: var(--timeline-pin); }

  @media (hover: hover) and (pointer: fine) {
    .timeline-marker:hover { background: color-mix(in srgb, var(--marker-color) 18%, transparent); }
    .timeline-marker:hover::after { scale: 1.24; }
  }
  .timeline-marker:active { background: color-mix(in srgb, var(--marker-color) 28%, transparent); }
  .timeline-marker:active::after { scale: 0.90; }
  .timeline-marker:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: -2px;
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
    z-index: 1;
    transition: transform calc(140ms * var(--anim-speed-scale, 1)) ease, box-shadow calc(140ms * var(--anim-speed-scale, 1)) ease;
  }

  .timeline-scrubber.dragging .timeline-thumb {
    z-index: 3;
    transform: translate(-50%, -50%) scale(1.22);
    box-shadow:
      0 0 0 4px color-mix(in srgb, var(--accent) 24%, transparent),
      0 2px 10px rgb(0 0 0 / 32%);
  }

  .timeline-date-pill {
    position: absolute;
    right: 34px;
    z-index: 4;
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

  :global(:root[data-theme="light"]) .timeline-scrubber {
    --timeline-reaction: #2768ac;
    --timeline-edited: #eab832;
    --timeline-deleted: #b52534;
    --timeline-pin: #6652ae;
    --timeline-marker-outline: #634900;
    --timeline-count-text: #ffffff;
  }
  :global(:root[data-theme="light"]) .timeline-rail {
    background: rgb(15 23 42 / 7%);
  }
  :global(:root[data-theme="light"]) .timeline-marker.edited { --timeline-count-text: #241a00; }
  :global(:root[data-theme="light"]) .marker-kinds i.edited { box-shadow: inset 0 0 0 1px #634900; }
  :global(:root[data-theme="light"]) .timeline-marker:not(.edited) { --timeline-marker-outline: #f7f9fc; }

  @media (forced-colors: active) {
    .timeline-marker:not(.cluster)::after, .marker-count {
      forced-color-adjust: none;
      color: ButtonText;
      background: ButtonFace;
      border: 2px solid ButtonText;
      box-shadow: none;
    }
    .timeline-marker.reaction:not(.cluster)::after { background: ButtonText; }
    .timeline-rail { border: 1px solid ButtonText; }
    .timeline-thumb { background: Highlight; }
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-rail,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-thumb {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker::after {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker:is(:hover, :active)::after {
    scale: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-date-pill {
    animation: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-scrubber.dragging .timeline-thumb {
    transform: translate(-50%, -50%);
  }

  @media (prefers-reduced-motion: reduce) {
    .timeline-rail,
    .timeline-thumb {
      transition: none;
    }

    .timeline-marker::after {
      transition: none;
    }

    .timeline-marker:is(:hover, :active)::after {
      scale: none;
    }

    .timeline-date-pill {
      animation: none;
    }

    .timeline-scrubber.dragging .timeline-thumb {
      transform: translate(-50%, -50%);
    }
  }
</style>
