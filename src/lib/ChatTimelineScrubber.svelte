<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import {
    formatScrubberDate,
    projectTimelineMarkerGroups,
    TIMELINE_RAIL_INSET_PX,
    timelineRailGeometry,
    timelinePointerRatio,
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
    viewportRatio = 0.2,
    scrollable = true,
    visible = false,
    pinnedId = null,
    localPinIds = new Set<number>(),
    cumHeights = undefined,
    totalHeight = undefined,
    onscrub,
    onscrubratio,
    onjump,
  }: {
    items: readonly TimelineItemLike[];
    scrollRatio?: number;
    viewportRatio?: number;
    scrollable?: boolean;
    visible?: boolean;
    pinnedId?: number | null;
    localPinIds?: ReadonlySet<number>;
    cumHeights?: ArrayLike<number>;
    totalHeight?: number;
    onscrub: (index: number) => void;
    onscrubratio?: (ratio: number) => void;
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
  let hoverRatio = $state<number | null>(null);
  let menuGroupId = $state<number | null>(null);
  let menuFirstAction = $state.raw<(() => void) | null>(null);
  let destroyed = false;
  let hovering = $state(false);
  let focused = $state(false);
  let dragging = $state(false);
  let dragRatio = $state(1);
  let hoverFrame: number | undefined;
  let pendingHoverY: number | null = null;
  let gesture: {
    id: number; target: HTMLElement; startY: number; thumbOffset: number | null;
    pendingClientY: number | null;
    lastValue?: number; frame?: number;
  } | null = null;
  let suppressedMarker: HTMLElement | null = null;
  let suppressedMarkerTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSuppressedMarker() {
    if (suppressedMarkerTimer !== null) {
      clearTimeout(suppressedMarkerTimer);
      suppressedMarkerTimer = null;
    }
    suppressedMarker = null;
  }

  const clampedRatio = $derived(
    dragging ? dragRatio : Math.min(1, Math.max(0, Number.isFinite(scrollRatio) ? scrollRatio : 1)),
  );
  const previewRatio = $derived(
    dragging || railFocused || hoverRatio === null ? clampedRatio : hoverRatio,
  );
  const menuOpen = $derived(menuFirstAction !== null && contextMenu.items[0]?.action === menuFirstAction);
  const shown = $derived(items.length > 0 && (visible || hovering || focused || dragging || menuOpen));
  const markerRows = $derived(timelineMarkerRows(items, pinnedId, localPinIds));
  const markerSignature = $derived(
    markerRows.map(row => `${row.messageId}:${row.kind}:${row.kinds.length}`).join(","),
  );
  const markers = $derived(
    projectTimelineMarkerGroups(items, markerRows, railHeight, cumHeights, totalHeight),
  );
  const activeIdx = $derived(ratioToItemIndex(clampedRatio, items.length, cumHeights, totalHeight));
  const previewIdx = $derived(ratioToItemIndex(previewRatio, items.length, cumHeights, totalHeight));
  const activeDate = $derived(items[activeIdx]?.first.date);
  const previewDate = $derived(items[previewIdx]?.first.date);
  const dateLabel = $derived(activeDate === undefined ? "" : formatScrubberDate(activeDate));
  const previewDateLabel = $derived(previewDate === undefined ? "" : formatScrubberDate(previewDate));
  const pillVisible = $derived((dragging || hovering || railFocused) && Boolean(previewDateLabel) && !menuOpen);

  // Dynamic thumb length proportional to viewport/document ratio when rail height is known.
  const railInsetPx = $derived(
    railHeight > 0 ? Math.min(TIMELINE_RAIL_INSET_PX, railHeight / 4) : TIMELINE_RAIL_INSET_PX,
  );
  const railTravelPx = $derived(
    railHeight > 0 ? Math.max(0, railHeight - railInsetPx * 2) : 0,
  );
  const thumbHeightPx = $derived.by(() => {
    const safeVp = Number.isFinite(viewportRatio) ? Math.min(1, Math.max(0.05, viewportRatio)) : 0.2;
    if (railHeight <= 0) return 28;
    const maxThumb = Math.max(18, Math.min(54, Math.floor(railHeight * 0.42)));
    const usable = Math.max(24, railTravelPx);
    return Math.round(Math.min(maxThumb, Math.max(22, usable * safeVp * 0.42)));
  });

  function thumbRailGeometry(top: number, height: number) {
    const size = Number.isFinite(height) ? Math.max(0, height) : 0;
    const inset = Math.min(size / 2, Math.max(Math.min(TIMELINE_RAIL_INSET_PX, size / 4), thumbHeightPx / 2 + 4));
    return { start: top + inset, travel: Math.max(0, size - inset * 2) };
  }

  // Compositor-only pixel offset when railHeight is measured; clamp thumb ends inside rail bounds.
  const thumbTransform = $derived.by(() => {
    if (railHeight <= 0) return undefined;
    const { start, travel } = thumbRailGeometry(0, railHeight);
    const y = start + travel * clampedRatio;
    return `translate3d(-50%, calc(-50% + ${y.toFixed(2)}px), 0)`;
  });
  const hoverDotTransform = $derived(
    railHeight > 0 && hoverRatio !== null
      ? `translate3d(-50%, calc(-50% + ${(railInsetPx + railTravelPx * hoverRatio).toFixed(2)}px), 0)`
      : undefined,
  );
  const pillTransform = $derived.by(() => {
    if (railHeight <= 0) return undefined;
    const rawY = railInsetPx + railTravelPx * previewRatio;
    const edge = Math.min(16, railHeight / 2);
    const clampedY = Math.min(Math.max(edge, rawY), Math.max(edge, railHeight - edge));
    return `translate3d(0, calc(-50% + ${clampedY.toFixed(2)}px), 0)`;
  });

  function dispatchScrub() {
    if (!gesture || !items.length) return;
    const value = onscrubratio
      ? dragRatio
      : ratioToItemIndex(dragRatio, items.length, cumHeights, totalHeight);
    if (value === gesture.lastValue) return;
    gesture.lastValue = value;
    (onscrubratio ?? onscrub)(value);
  }

  function flushPendingDrag(current: NonNullable<typeof gesture>, clientY: number) {
    if (!railEl) return;
    const rect = railEl.getBoundingClientRect();
    // A track press follows the date preview. Only a thumb grab uses the shorter travel.
    const geometry = current.thumbOffset === null
      ? timelineRailGeometry(rect.top, rect.height)
      : thumbRailGeometry(rect.top, rect.height);
    dragRatio = timelinePointerRatio(clientY, geometry, current.thumbOffset ?? 0);
    hoverRatio = dragRatio;
    dispatchScrub();
  }

  function clearHoverTracking() {
    if (hoverFrame !== undefined) {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = undefined;
    }
    pendingHoverY = null;
    hoverRatio = null;
  }

  function handleRailHoverMove(event: PointerEvent) {
    if (gesture || !railEl || !items.length) return;
    pendingHoverY = event.clientY;
    if (hoverFrame !== undefined) return;
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = undefined;
      if (destroyed || gesture || !railEl || pendingHoverY === null) return;
      const rect = railEl.getBoundingClientRect();
      const geom = timelineRailGeometry(rect.top, rect.height);
      hoverRatio = timelinePointerRatio(pendingHoverY, geom);
      pendingHoverY = null;
    });
  }

  function handlePointerDown(event: PointerEvent) {
    if (gesture || !event.isPrimary || event.button !== 0 || !items.length || !railEl) return;
    event.stopPropagation();
    clearSuppressedMarker();
    const target = event.currentTarget as HTMLElement;
    const rect = railEl.getBoundingClientRect();
    const geometry = thumbRailGeometry(rect.top, rect.height);
    const thumbCenterY = geometry.start + geometry.travel * clampedRatio;
    const delta = event.clientY - thumbCenterY;
    const grabRadius = Math.max(event.pointerType === "touch" ? 18 : 12, thumbHeightPx / 2 + 2);
    const grab = geometry.travel > 0 && Math.abs(delta) <= grabRadius;
    gesture = {
      id: event.pointerId,
      target,
      startY: event.clientY,
      thumbOffset: grab ? delta : null,
      pendingClientY: null,
    };
    // Window capture also covers WebViews that refuse native pointer capture.
    window.addEventListener("pointermove", movePointer, true);
    window.addEventListener("pointerup", endPointer, true);
    window.addEventListener("pointercancel", endPointer, true);
    target.addEventListener("lostpointercapture", endPointer);
    window.addEventListener("blur", cancelDrag);
    document.addEventListener("visibilitychange", checkVisibility);
    try { target.setPointerCapture?.(event.pointerId); } catch { /* window fallback */ }
    if (target !== railEl) return; // Keep a tap as a native marker click.
    event.preventDefault();
    railEl.focus({ preventScroll: true });
    dragRatio = grab ? clampedRatio : timelinePointerRatio(event.clientY, timelineRailGeometry(rect.top, rect.height));
    hoverRatio = dragRatio;
    dragging = true;
    if (grab) {
      gesture.lastValue = onscrubratio
        ? dragRatio
        : ratioToItemIndex(dragRatio, items.length, cumHeights, totalHeight);
    } else {
      dispatchScrub();
    }
  }

  function movePointer(event: PointerEvent) {
    const current = gesture;
    if (!current || event.pointerId !== current.id || !railEl) return;
    if (!dragging) {
      if (Math.abs(event.clientY - current.startY) < 5) return;
      suppressedMarker = current.target;
      dragRatio = clampedRatio;
      railEl.focus({ preventScroll: true });
      dragging = true;
    }
    if (event.cancelable) event.preventDefault();
    current.pendingClientY = event.clientY;
    if (current.frame === undefined) {
      current.frame = requestAnimationFrame(() => {
        if (gesture !== current) return;
        current.frame = undefined;
        const y = current.pendingClientY;
        current.pendingClientY = null;
        if (y !== null) flushPendingDrag(current, y);
      });
    }
  }

  function endPointer(event: PointerEvent) {
    const current = gesture;
    if (!current || current.id !== event.pointerId) return;
    if (event.type === "pointerup" && dragging) {
      const y = Number.isFinite(event.clientY) ? event.clientY : current.pendingClientY;
      // The release can be newer than the queued move. cancelDrag discards that frame.
      if (y !== null) flushPendingDrag(current, y);
    }
    const clearNow = event.type !== "pointerup";
    cancelDrag();
    if (clearNow) {
      clearSuppressedMarker();
    } else if (suppressedMarker) {
      if (suppressedMarkerTimer !== null) clearTimeout(suppressedMarkerTimer);
      suppressedMarkerTimer = setTimeout(() => {
        suppressedMarkerTimer = null;
        suppressedMarker = null;
      }, 0);
    }
  }

  function checkVisibility() {
    if (document.visibilityState === "hidden") cancelDrag();
  }

  function cancelDrag() {
    if (!gesture) return;
    const { target, id, frame } = gesture;
    gesture = null;
    dragging = false;
    if (frame !== undefined) cancelAnimationFrame(frame);
    window.removeEventListener("pointermove", movePointer, true);
    window.removeEventListener("pointerup", endPointer, true);
    window.removeEventListener("pointercancel", endPointer, true);
    target.removeEventListener("lostpointercapture", endPointer);
    window.removeEventListener("blur", cancelDrag);
    document.removeEventListener("visibilitychange", checkVisibility);
    try {
      if (target.hasPointerCapture?.(id)) target.releasePointerCapture(id);
    } catch { /* detached or implicitly released */ }
  }

  onDestroy(() => {
    destroyed = true;
    clearHoverTracking();
    clearSuppressedMarker();
    closeMenuForOwner(MENU_OWNER);
    cancelDrag();
  });

  // A loaded row can vanish or change account/topic while the group is open.
  // Invalidate that menu's frozen targets only when marker membership actually changes.
  $effect(() => {
    void markerSignature;
    untrack(() => closeMenuForOwner(MENU_OWNER));
  });

  $effect(() => {
    if (items.length === 0) {
      focused = false;
      hovering = false;
      railHover = false;
      railFocused = false;
      clearHoverTracking();
      return cancelDrag();
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (!items.length || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (gesture && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelDrag();
      return;
    }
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
    if (!gesture) onscrub(idx);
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
    if (event.currentTarget === suppressedMarker) {
      clearSuppressedMarker();
      return;
    }
    clearSuppressedMarker();
    if (group.markers.length === 1) jumpToMarker(group.markers[0]);
    else openMarkerGroup(group, event.currentTarget as HTMLButtonElement, 0, event.detail ? event : undefined);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
{#if items.length > 0 && (scrollable || markers.length > 0)}
<div
  class="timeline-scrubber"
  class:shown
  class:scrollable
  class:hovering={hovering || railHover}
  class:dragging
  onpointerenter={() => (hovering = true)}
  onpointerleave={() => {
    hovering = false;
    railHover = false;
    clearHoverTracking();
  }}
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
    onpointerleave={() => {
      railHover = false;
      if (!dragging) clearHoverTracking();
    }}
    onpointermove={handleRailHoverMove}
    onfocus={() => (railFocused = true)}
    onblur={() => (railFocused = false)}
    onpointerdown={handlePointerDown}
  ></div>
  {#if railHover && !dragging && !railFocused && hoverRatio !== null}
    <span
      class="timeline-hover-indicator"
      aria-hidden="true"
      style:top={railHeight > 0 ? "0px" : `calc(14px + (100% - 28px) * ${hoverRatio.toFixed(4)})`}
      style:transform={hoverDotTransform}
    ></span>
  {/if}
  <span
    class="timeline-thumb"
    style:--thumb-h="{thumbHeightPx}px"
    style:top={railHeight > 0 ? "0px" : `calc(14px + (100% - 28px) * ${clampedRatio.toFixed(4)})`}
    style:transform={thumbTransform}
  >
    <span class="timeline-thumb-core" aria-hidden="true"></span>
  </span>
  {#if pillVisible}
    <div
      class="timeline-date-pill glass-surface"
      class:preview={!dragging && railHover && hoverRatio !== null}
      style:top={railHeight > 0 ? "0px" : `clamp(16px, calc(14px + (100% - 28px) * ${previewRatio.toFixed(4)}), calc(100% - 16px))`}
      style:transform={pillTransform}
      use:liquidGlass={{ radius: 14, tier: "capsule" }}
    >
      <span class="timeline-date-text">{previewDateLabel}</span>
      {#if items.length > 1}
        <span class="timeline-date-pos">{previewIdx + 1}/{items.length}</span>
      {/if}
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
      onpointerdown={handlePointerDown}
      onclick={(event) => activateMarker(group, event)}
    >
      {#if !single}
        <span class="marker-count" class:mixed={group.kinds.length > 1} aria-hidden="true">
          <span class="marker-count-num">{group.markers.length > 99 ? "99+" : group.markers.length}</span>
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
    width: 30px;
    --timeline-reaction: #75b8ff;
    --timeline-edited: #f9cd54;
    --timeline-deleted: #ff7878;
    --timeline-pin: #b7adfb;
    --timeline-marker-outline: #131a24;
    --timeline-count-text: #111820;
    --timeline-track-idle: color-mix(in srgb, var(--text) 14%, transparent);
    --timeline-track-active: color-mix(in srgb, var(--text) 24%, transparent);
    min-height: 0;
    z-index: 6;
    display: flex;
    flex-direction: column;
    align-items: center;
    pointer-events: none;
  }

  .timeline-rail {
    position: relative;
    flex: 1;
    width: 100%;
    flex-shrink: 0;
    align-self: center;
    opacity: 0.48;
    pointer-events: auto;
    min-height: 0;
    border-radius: 999px;
    cursor: pointer;
    touch-action: none;
  }

  .timeline-scrubber.shown .timeline-rail { opacity: 0.86; }
  .timeline-scrubber:is(.hovering, :focus-within, .dragging) .timeline-rail { opacity: 1; }
  .timeline-scrubber.dragging .timeline-rail { cursor: grabbing; }

  /* Full 30px hit lane stays effortless to grab; only the painted optical track expands. */
  .timeline-rail::before {
    content: "";
    position: absolute;
    inset: 4px 13.5px;
    border-radius: 999px;
    background: var(--timeline-track-idle);
    box-shadow: inset 0 0 0 0.5px rgb(255 255 255 / 10%);
    pointer-events: none;
  }

  .timeline-scrubber:is(.hovering, :focus-within, .dragging) .timeline-rail::before {
    background: var(--timeline-track-active);
    box-shadow:
      inset 0 0 0 0.5px color-mix(in srgb, var(--accent) 34%, rgb(255 255 255 / 18%)),
      0 0 12px color-mix(in srgb, var(--accent) 14%, transparent);
  }

  .timeline-rail:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .timeline-scrubber.dragging .timeline-rail:focus-visible {
    outline: none;
  }

  .timeline-hover-indicator {
    position: absolute;
    left: 50%;
    width: 10px;
    height: 2px;
    border-radius: 999px;
    transform: translate(-50%, -50%);
    background: color-mix(in srgb, var(--accent) 72%, var(--text));
    opacity: 0.72;
    pointer-events: none;
    z-index: 1;
  }

  .timeline-marker {
    --marker-color: var(--timeline-reaction);
    position: absolute;
    left: 50%;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 10px;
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
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 1.5px solid var(--timeline-marker-outline);
    background: var(--marker-color);
    box-shadow: 0 1px 4px rgb(0 0 0 / 32%);
  }

  .timeline-marker.edited { --marker-color: var(--timeline-edited); }
  .timeline-marker.deleted { --marker-color: var(--timeline-deleted); }
  .timeline-marker.pin { --marker-color: var(--timeline-pin); }
  .timeline-marker.edited:not(.cluster)::after { border-radius: 2.5px; rotate: 45deg; }
  .timeline-marker.deleted:not(.cluster)::after { border-radius: 2.5px; }
  .timeline-marker.pin:not(.cluster)::after {
    background: var(--timeline-marker-outline);
    border: 2px solid var(--marker-color);
    width: 10px;
    height: 10px;
  }

  .marker-count {
    box-sizing: border-box;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.5px;
    min-width: 20px;
    max-width: 28px;
    min-height: 20px;
    padding: 2px 4px;
    text-align: center;
    white-space: nowrap;
    letter-spacing: -0.02em;
    border: 1px solid color-mix(in srgb, var(--marker-color) 55%, var(--timeline-marker-outline));
    border-radius: 999px;
    background: var(--marker-color);
    color: var(--timeline-count-text);
    font-weight: 750;
    font-size: 10px;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 2px 6px rgb(0 0 0 / 30%);
  }

  .marker-count-num { line-height: 1; }

  .marker-count.mixed {
    border-radius: 8px;
    padding: 2px 4px 3px;
    border-color: color-mix(in srgb, var(--marker-color) 62%, var(--contour-edge, rgb(255 255 255 / 16%)));
    color: var(--text);
    background: color-mix(in srgb, var(--bg-raised) 92%, var(--marker-color) 8%);
    box-shadow:
      0 2px 8px rgb(0 0 0 / 34%),
      inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  .marker-kinds {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-width: 12px;
  }

  .marker-kinds i {
    width: 4px;
    height: 3px;
    border-radius: 999px;
    background: var(--timeline-reaction);
  }
  .marker-kinds i.deleted { background: var(--timeline-deleted); }
  .marker-kinds i.edited { background: var(--timeline-edited); }
  .marker-kinds i.pin { background: var(--timeline-pin); }

  @media (hover: hover) and (pointer: fine) {
    .timeline-marker:hover { background: color-mix(in srgb, var(--marker-color) 15%, transparent); }
    .timeline-marker:hover::after { scale: 1.3; }
    .timeline-marker:hover .marker-count { scale: 1.1; }
  }
  .timeline-marker:active { background: color-mix(in srgb, var(--marker-color) 24%, transparent); }
  .timeline-marker:active::after { scale: 0.92; }
  .timeline-marker:active .marker-count { scale: 0.95; }
  .timeline-marker:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 1px;
  }

  /* Outer shell translates at 60fps on the GPU compositor; inner core animates scale/glow cleanly. */
  .timeline-thumb {
    position: absolute;
    left: 50%;
    width: 14px;
    height: var(--thumb-h, 28px);
    display: grid;
    place-items: center;
    transform: translate(-50%, -50%);
    pointer-events: none;
    z-index: 1;
  }

  .timeline-scrubber:is(.hovering, .dragging) .timeline-thumb {
    will-change: transform;
  }

  .timeline-thumb-core {
    display: block;
    width: 5px;
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(
      180deg,
      color-mix(in srgb, var(--accent, #5ea5e8) 85%, #ffffff) 0%,
      var(--accent, #5ea5e8) 100%
    );
    box-shadow:
      0 2px 8px rgb(0 0 0 / 34%),
      inset 0 1px 0 rgb(255 255 255 / 42%);
    opacity: 0.72;
  }

  .timeline-scrubber.shown .timeline-thumb-core { opacity: 0.94; }

  .timeline-scrubber.hovering .timeline-thumb-core {
    opacity: 1;
    transform: scaleX(1.32);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--accent) 16%, transparent),
      0 3px 10px rgb(0 0 0 / 36%),
      inset 0 1px 0 rgb(255 255 255 / 50%);
  }

  .timeline-scrubber.dragging .timeline-thumb { z-index: 3; }

  .timeline-scrubber.dragging .timeline-thumb-core {
    opacity: 1;
    transform: scaleX(1.55) scaleY(1.06);
    box-shadow:
      0 0 0 5px color-mix(in srgb, var(--accent) 26%, transparent),
      0 4px 14px color-mix(in srgb, var(--accent) 32%, rgb(0 0 0 / 38%)),
      inset 0 1px 0 rgb(255 255 255 / 60%);
  }

  .timeline-scrubber:not(.scrollable) .timeline-rail,
  .timeline-scrubber:not(.scrollable) .timeline-thumb {
    opacity: 0;
    pointer-events: none;
  }

  .timeline-date-pill {
    position: absolute;
    right: 36px;
    z-index: 4;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: min(220px, calc(100vw - 88px));
    overflow: hidden;
    transform: translateY(-50%);
    padding: 5px 11px;
    border-radius: 14px;
    white-space: nowrap;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    pointer-events: none;
    animation: timeline-pill-in calc(150ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .timeline-date-pill.preview {
    opacity: 0.92;
  }

  .timeline-date-text { letter-spacing: -0.01em; }

  .timeline-date-pos {
    font-size: 0.86em;
    font-weight: 550;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    padding-left: 6px;
    border-left: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
  }

  @keyframes timeline-pill-in {
    from { opacity: 0; translate: 6px 0; scale: 0.94; }
    to { opacity: 1; translate: 0 0; scale: 1; }
  }

  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-rail {
      transition: opacity calc(200ms * var(--anim-speed-scale, 1)) ease;
    }
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-rail::before {
      transition:
        transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
        background-color calc(160ms * var(--anim-speed-scale, 1)) ease;
    }
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-scrubber:is(.hovering, :focus-within, .dragging) .timeline-rail::before {
      transform: scaleX(2.15);
    }
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-thumb-core {
      transition:
        transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
        opacity calc(180ms * var(--anim-speed-scale, 1)) ease,
        box-shadow calc(180ms * var(--anim-speed-scale, 1)) ease;
    }
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker::after,
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .marker-count {
      transition: scale calc(140ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
    }
    :global(:root:not([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker {
      transition: background-color calc(140ms * var(--anim-speed-scale, 1)) ease;
    }
  }

  :global(:root[data-theme="light"]) .timeline-scrubber {
    --timeline-reaction: #2768ac;
    --timeline-edited: #eab832;
    --timeline-deleted: #b52534;
    --timeline-pin: #6652ae;
    --timeline-marker-outline: #634900;
    --timeline-count-text: #ffffff;
    --timeline-track-idle: color-mix(in srgb, var(--text) 12%, transparent);
    --timeline-track-active: color-mix(in srgb, var(--text) 20%, transparent);
  }
  :global(:root[data-theme="light"]) .timeline-marker.edited { --timeline-count-text: #241a00; }
  :global(:root[data-theme="light"]) .marker-kinds i.edited { box-shadow: inset 0 0 0 1px #634900; }
  :global(:root[data-theme="light"]) .timeline-marker:not(.edited) { --timeline-marker-outline: #f7f9fc; }
  :global(:root[data-theme="light"]) .timeline-rail::before {
    box-shadow: inset 0 0 0 0.5px rgb(15 23 42 / 10%);
  }
  :global(:root[data-theme="light"]) .marker-count:not(.mixed) {
    border-color: color-mix(in srgb, var(--marker-color) 65%, rgb(15 23 42 / 22%));
    box-shadow: 0 2px 6px rgb(15 23 42 / 14%);
  }
  :global(:root[data-theme="light"]) .marker-count.mixed {
    background: color-mix(in srgb, var(--bg-raised) 96%, var(--marker-color) 4%);
    box-shadow: 0 2px 8px rgb(15 23 42 / 14%), inset 0 1px 0 rgb(255 255 255 / 80%);
  }
  :global(:root[data-theme="light"]) .timeline-thumb-core {
    box-shadow:
      0 2px 7px rgb(15 28 46 / 20%),
      inset 0 1px 0 rgb(255 255 255 / 55%);
  }
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-scrubber:is(.hovering, .dragging) .timeline-thumb {
    will-change: auto;
  }

  @media (forced-colors: active) {
    .timeline-marker:not(.cluster)::after, .marker-count {
      forced-color-adjust: none;
      color: ButtonText;
      background: ButtonFace;
      border: 2px solid ButtonText;
      box-shadow: none;
    }
    .timeline-marker.reaction:not(.cluster)::after { background: ButtonText; }
    .timeline-rail::before { border: 1px solid ButtonText; }
    .timeline-thumb-core { background: Highlight; opacity: 1; }
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-rail,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-thumb-core {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker::after,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .marker-count {
    transition: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker:is(:hover, :active)::after,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-marker:is(:hover, :active) .marker-count {
    scale: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-date-pill {
    animation: none;
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-scrubber:is(.hovering, .dragging) .timeline-thumb-core {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .timeline-rail,
    .timeline-thumb-core,
    .timeline-marker::after,
    .marker-count {
      transition: none;
    }

    .timeline-marker:is(:hover, :active)::after,
    .timeline-marker:is(:hover, :active) .marker-count {
      scale: none;
    }

    .timeline-date-pill {
      animation: none;
    }

    .timeline-scrubber:is(.hovering, .dragging) .timeline-thumb-core {
      transform: none;
    }
  }
</style>
