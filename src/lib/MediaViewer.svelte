<script module lang="ts">
  import type { Message } from "./ipc";

  export type ViewerState = {
    video: boolean;
    src: string;
    loading: boolean;
    error: string;
    size: number;
    message: Message;
  };
</script>

<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import Progress from "./Progress.svelte";
  import { formatFileSize } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";

  let {
    viewer,
    bytes = 0,
    saveState,
    canSave = false,
    hasPrev = false,
    hasNext = false,
    onclose,
    onsave,
    onprev,
    onnext,
    oncontextmenu,
  }: {
    viewer: ViewerState;
    bytes?: number;
    saveState?: { busy: boolean; path: string | null; error: string };
    canSave?: boolean;
    hasPrev?: boolean;
    hasNext?: boolean;
    onclose: () => void;
    onsave?: () => void;
    onprev?: () => void;
    onnext?: () => void;
    oncontextmenu?: (event: MouseEvent) => void;
  } = $props();

  const MIN_SCALE = 1;
  const MAX_SCALE = 8;
  const ZOOM_STEP = 1.25;
  const DBLCLICK_SCALE = 2.5;

  let scale = $state(1);
  let tx = $state(0);
  let ty = $state(0);
  let rotate = $state(0);
  let dragging = $state(false);

  let viewportEl = $state<HTMLDivElement>();
  let stageEl = $state<HTMLDivElement>();
  let videoEl = $state<HTMLVideoElement>();

  let openedAt = 0;
  let lastMessageId = $state<number | null>(null);
  let playbackError = $state("");
  let invoker: HTMLElement | null = null;
  let viewerEl = $state<HTMLDivElement>();

  onMount(() => {
    openedAt = performance.now();
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    viewerEl?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });
  let justDragged = false;
  let justDraggedTimer: ReturnType<typeof setTimeout> | null = null;

  let wheelRaf = 0;
  let pendingWheelDelta = 0;
  let pendingWheelX = 0;
  let pendingWheelY = 0;

  let dragRaf = 0;
  let dragPointerId: number | null = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginTx = 0;
  let dragOriginTy = 0;
  let pendingDragX = 0;
  let pendingDragY = 0;
  let dragMoved = false;

  onMount(() => {
    openedAt = performance.now();
    lastMessageId = viewer.message.id;
  });

  function clampScale(next: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
  }

  function cancelPendingFrames() {
    if (wheelRaf) {
      cancelAnimationFrame(wheelRaf);
      wheelRaf = 0;
    }
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    pendingWheelDelta = 0;
    dragging = false;
    dragPointerId = null;
  }

  function resetZoom() {
    scale = 1;
    tx = 0;
    ty = 0;
  }

  function resetTransform() {
    cancelPendingFrames();
    scale = 1;
    tx = 0;
    ty = 0;
    rotate = 0;
  }

  // Reset transform and any previous decoder error when switching messages.
  $effect(() => {
    const id = viewer.message.id;
    void viewer.src;
    playbackError = "";
    if (lastMessageId !== null && id !== lastMessageId) {
      resetTransform();
    }
    lastMessageId = id;
  });

  const displayError = $derived(viewer.error || playbackError);

  function handleVideoError() {
    playbackError = "Этот формат видео пока не воспроизводится.";
  }

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el) return;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }

  // Explicitly release the WebView2 video decoder only when this <video> unmounts.
  function videoLifecycle(node: HTMLVideoElement) {
    return {
      destroy() {
        releaseVideo(node);
      },
    };
  }

  onDestroy(() => {
    cancelPendingFrames();
    if (justDraggedTimer !== null) {
      clearTimeout(justDraggedTimer);
      justDraggedTimer = null;
    }
  });

  function zoomAt(targetScale: number, clientX?: number, clientY?: number) {
    const nextScale = clampScale(targetScale);
    if (nextScale <= MIN_SCALE) {
      resetZoom();
      return;
    }
    if (clientX !== undefined && clientY !== undefined && viewportEl) {
      const rect = viewportEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = clientX - cx;
      const dy = clientY - cy;
      const ratio = nextScale / scale;
      tx = dx - (dx - tx) * ratio;
      ty = dy - (dy - ty) * ratio;
    }
    scale = nextScale;
  }

  function zoomIn() {
    zoomAt(scale * ZOOM_STEP);
  }

  function zoomOut() {
    zoomAt(scale / ZOOM_STEP);
  }

  function rotateRight() {
    rotate = (rotate + 90) % 360;
  }

  function handleWheel(event: WheelEvent) {
    if (viewer.loading || viewer.error || !viewer.src) return;
    event.preventDefault();
    pendingWheelDelta += event.deltaY;
    pendingWheelX = event.clientX;
    pendingWheelY = event.clientY;
    if (!wheelRaf) {
      wheelRaf = requestAnimationFrame(() => {
        wheelRaf = 0;
        const delta = pendingWheelDelta;
        pendingWheelDelta = 0;
        if (delta === 0) return;
        const factor = Math.exp(-delta * 0.002);
        zoomAt(scale * factor, pendingWheelX, pendingWheelY);
      });
    }
  }

  function isVideoControlsHit(target: EventTarget | null, clientY: number): boolean {
    if (!(target instanceof HTMLVideoElement)) return false;
    const r = target.getBoundingClientRect();
    return r.height > 0 && clientY >= r.bottom - 52;
  }

  function handleDoubleClick(event: MouseEvent) {
    if (viewer.loading || viewer.error || !viewer.src) return;
    if (isVideoControlsHit(event.target, event.clientY)) return;
    if (scale > MIN_SCALE) {
      resetZoom();
    } else {
      zoomAt(DBLCLICK_SCALE, event.clientX, event.clientY);
    }
  }

  function handlePointerDown(event: PointerEvent) {
    if (scale <= MIN_SCALE || event.button !== 0) return;
    if (isVideoControlsHit(event.target, event.clientY)) return;
    dragging = true;
    dragPointerId = event.pointerId;
    dragStartX = event.clientX;
    dragStartY = event.clientY;
    dragOriginTx = tx;
    dragOriginTy = ty;
    pendingDragX = event.clientX;
    pendingDragY = event.clientY;
    dragMoved = false;
    try {
      stageEl?.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic PointerEvents in tests may not have an active pointerId.
    }
  }

  function handlePointerMove(event: PointerEvent) {
    if (!dragging || event.pointerId !== dragPointerId) return;
    pendingDragX = event.clientX;
    pendingDragY = event.clientY;
    if (Math.hypot(pendingDragX - dragStartX, pendingDragY - dragStartY) > 3) {
      dragMoved = true;
    }
    if (!dragRaf) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        if (!dragging) return;
        tx = dragOriginTx + (pendingDragX - dragStartX);
        ty = dragOriginTy + (pendingDragY - dragStartY);
      });
    }
  }

  function finishDrag(event: PointerEvent) {
    if (!dragging || event.pointerId !== dragPointerId) return;
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    if (dragMoved) {
      tx = dragOriginTx + (pendingDragX - dragStartX);
      ty = dragOriginTy + (pendingDragY - dragStartY);
      justDragged = true;
      if (justDraggedTimer !== null) clearTimeout(justDraggedTimer);
      justDraggedTimer = setTimeout(() => {
        justDragged = false;
        justDraggedTimer = null;
      }, 0);
    }
    dragging = false;
    dragPointerId = null;
    try {
      stageEl?.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore when pointer capture was not active.
    }
  }

  function handleBackdropClick(event: MouseEvent) {
    if (viewer.loading || event.detail > 1 || justDragged) return;
    if (performance.now() - openedAt < 300) return;
    onclose();
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
  }

  function trapTab(event: KeyboardEvent) {
    if (!viewerEl) return;
    const items = [
      ...viewerEl.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      viewerEl.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === viewerEl || !viewerEl.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (document.querySelector(".menu[role=menu]") !== null) return;
    if (event.key === "Tab") {
      trapTab(event);
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || isEditableTarget(event.target)) return;
    if (event.key === "ArrowLeft") {
      if (hasPrev) {
        event.preventDefault();
        onprev?.();
      }
      return;
    }
    if (event.key === "ArrowRight") {
      if (hasNext) {
        event.preventDefault();
        onnext?.();
      }
      return;
    }
    if (event.code === "KeyR" || event.key === "r" || event.key === "R") {
      event.preventDefault();
      rotateRight();
      return;
    }
    if (event.code === "Digit0" || event.code === "Numpad0" || event.key === "0") {
      event.preventDefault();
      resetTransform();
      return;
    }
    if (
      event.code === "Equal" ||
      event.code === "NumpadAdd" ||
      event.key === "+" ||
      event.key === "="
    ) {
      event.preventDefault();
      zoomIn();
      return;
    }
    if (
      event.code === "Minus" ||
      event.code === "NumpadSubtract" ||
      event.key === "-" ||
      event.key === "_"
    ) {
      event.preventDefault();
      zoomOut();
    }
  }

  const stageTransform = $derived(
    `translate3d(${tx}px, ${ty}px, 0) scale(${scale}) rotate(${rotate}deg)`,
  );
  const isRound = $derived(viewer.message.kind === "round");
</script>

<svelte:window onkeydown={handleKeydown} onpointermove={handlePointerMove} onpointerup={finishDrag} onpointercancel={finishDrag} />

<div
  class="viewer"
  role="dialog"
  aria-modal="true"
  aria-label="Просмотр"
  tabindex="-1"
  bind:this={viewerEl}
  {oncontextmenu}
>
  <div class="viewer-toolbar glass-surface" use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}>
    <button type="button" class="viewer-tool" onclick={zoomOut} disabled={scale <= MIN_SCALE} aria-label="Уменьшить" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="minus" size={16} tone="solid" />
    </button>
    <button type="button" class="viewer-tool viewer-zoom-label" onclick={resetZoom} aria-label="Сбросить масштаб" use:squish={{ dragPull: true, scale: 0.92 }}>{Math.round(scale * 100)}%</button>
    <button type="button" class="viewer-tool" onclick={zoomIn} disabled={scale >= MAX_SCALE} aria-label="Увеличить" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="plus" size={16} tone="solid" />
    </button>
    <button type="button" class="viewer-tool" onclick={rotateRight} aria-label="Повернуть" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="rotate" size={16} tone="solid" />
    </button>
    {#if canSave}
      <button
        type="button"
        class="viewer-save"
        disabled={saveState?.busy}
        onclick={() => onsave?.()}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        {saveState?.busy
          ? "Сохранение…"
          : saveState?.path
            ? "Показать в папке"
            : saveState?.error
              ? saveState.error
              : "Сохранить"}
      </button>
    {/if}
    <button type="button" class="viewer-close" onclick={onclose} aria-label="Закрыть" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="close" size={18} tone="solid" />
    </button>
  </div>

  {#if hasPrev}
    <button type="button" class="viewer-nav viewer-prev glass-surface" use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }} use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => onprev?.()} aria-label="Предыдущее">
      <Icon name="chevron-left" size={20} tone="solid" />
    </button>
  {/if}
  {#if hasNext}
    <button type="button" class="viewer-nav viewer-next glass-surface" use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }} use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => onnext?.()} aria-label="Следующее">
      <Icon name="chevron-right" size={20} tone="solid" />
    </button>
  {/if}

  <div class="viewer-viewport" bind:this={viewportEl} onwheel={handleWheel}>
    {#if viewer.loading && !displayError}
      <div class="viewer-loading">
        <Progress done={bytes} total={viewer.size} size={84} />
        {#if viewer.size > 0}
          <span>{formatFileSize(bytes)} из {formatFileSize(viewer.size)}</span>
        {/if}
      </div>
    {:else if viewer.video && !displayError}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="viewer-stage"
        class:pannable={scale > 1}
        class:dragging
        bind:this={stageEl}
        style:transform={stageTransform}
        ondblclick={handleDoubleClick}
        onpointerdown={handlePointerDown}
      >
        {#key viewer.message.id}
          {#if isRound}
            <div class="round-frame">
              <!-- svelte-ignore a11y_media_has_caption -->
              <video use:videoLifecycle bind:this={videoEl} src={viewer.src} controls autoplay onerror={handleVideoError}></video>
            </div>
          {:else}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video use:videoLifecycle bind:this={videoEl} src={viewer.src} controls autoplay onerror={handleVideoError}></video>
          {/if}
        {/key}
      </div>
    {:else if viewer.src && !displayError}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="viewer-stage"
        class:pannable={scale > 1}
        class:dragging
        bind:this={stageEl}
        style:transform={stageTransform}
        ondblclick={handleDoubleClick}
        onpointerdown={handlePointerDown}
      >
        <img src={viewer.src} alt="" draggable="false" decoding="async" />
      </div>
    {/if}

    {#if displayError}
      <p class="viewer-state error">{displayError}</p>
    {/if}
  </div>

  <button type="button" class="viewer-backdrop" onclick={handleBackdropClick} tabindex="-1" aria-hidden="true"></button>
</div>

<style>
  .viewer {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer, 60);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 28px;
  }

  .viewer-backdrop {
    position: absolute;
    inset: 0;
    z-index: -1;
    border: none;
    border-radius: 0;
    background: rgb(0 0 0 / 88%);
    cursor: zoom-out;
  }

  .viewer-toolbar.glass-surface,
  .viewer-nav.glass-surface {
    --glass-rgb: 18 24 36;
    --glass-surface-alpha: 0.36;
    --glass-panel-solid: #151c26;
    --contour-top: rgb(255 255 255 / 72%);
    --contour-edge: rgb(255 255 255 / 22%);
    --contour-bottom: rgb(0 0 0 / 48%);
    --irid-cyan: rgb(110 225 255 / 38%);
    --irid-violet: rgb(192 146 255 / 32%);
  }

  :global(:root[data-theme="light"]) .viewer-toolbar.glass-surface,
  :global(:root[data-theme="light"]) .viewer-nav.glass-surface {
    --glass-rgb: 18 24 36;
    --glass-surface-alpha: 0.36;
    --glass-panel-solid: #151c26;
    --contour-top: rgb(255 255 255 / 72%);
    --contour-edge: rgb(255 255 255 / 22%);
    --contour-bottom: rgb(0 0 0 / 48%);
    --irid-cyan: rgb(110 225 255 / 38%);
    --irid-violet: rgb(192 146 255 / 32%);
    --glass-outer-stroke: rgb(0 0 0 / 48%);
  }

  .viewer-toolbar {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 3;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 22px;
  }

  .viewer-tool,
  .viewer-save,
  .viewer-close {
    border: none;
    background: rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 16%);
    color: #fff;
    cursor: pointer;
    transition: background-color 140ms ease, opacity 140ms ease;
  }

  .viewer-tool {
    min-width: 34px;
    height: 34px;
    padding: 0 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill, 9999px);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .viewer-zoom-label {
    min-width: 58px;
    font-variant-numeric: tabular-nums;
  }

  .viewer-save {
    height: 34px;
    padding: 0 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill, 9999px);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .viewer-close {
    width: 34px;
    height: 34px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    font-weight: 400;
  }

  .viewer-tool:hover:not(:disabled),
  .viewer-save:hover:not(:disabled),
  .viewer-close:hover {
    background: rgb(255 255 255 / 20%);
  }

  .viewer-tool:disabled,
  .viewer-save:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .viewer-nav {
    position: absolute;
    top: calc(50% - 22px);
    z-index: 3;
    width: 44px;
    height: 44px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    color: #fff;
    font-size: calc(26px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    cursor: pointer;
    transition: background-color 140ms ease;
  }

  .viewer-nav.glass-surface:hover {
    --glass-surface-alpha: 0.52;
  }

  .viewer-prev {
    left: 16px;
  }

  .viewer-next {
    right: 16px;
  }

  .viewer-viewport {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    height: 100%;
    min-height: 0;
    pointer-events: none;
  }

  .viewer-stage {
    display: flex;
    align-items: center;
    justify-content: center;
    max-width: 100%;
    max-height: 100%;
    min-height: 0;
    transform-origin: center center;
    pointer-events: auto;
    user-select: none;
  }

  .viewer-stage.pannable,
  .viewer-stage.dragging {
    will-change: transform;
  }

  .viewer-stage.pannable {
    cursor: grab;
    touch-action: none;
  }

  .viewer-stage.dragging {
    cursor: grabbing;
  }

  .viewer-stage img,
  .viewer-stage video {
    max-width: 100%;
    max-height: calc(100vh - 56px);
    min-height: 0;
    border-radius: 6px;
    display: block;
  }

  .round-frame {
    border-radius: 50%;
    aspect-ratio: 1;
    width: min(72vmin, 420px);
    height: min(72vmin, 420px);
    overflow: hidden;
    background: rgb(0 0 0 / 40%);
  }

  .round-frame video {
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    object-fit: cover;
    border-radius: 0;
  }

  .viewer-state {
    flex: none;
    margin: 0;
    padding: 4px 12px;
    border-radius: 12px;
    background: rgb(0 0 0 / 60%);
    color: #fff;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    pointer-events: auto;
  }

  .viewer-state.error {
    color: var(--danger);
  }

  .viewer-loading {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    color: rgb(255 255 255 / 75%);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    pointer-events: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .viewer-tool,
    .viewer-save,
    .viewer-close,
    .viewer-nav {
      transition: none;
    }
  }
</style>
