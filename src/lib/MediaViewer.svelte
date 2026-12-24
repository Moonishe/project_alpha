<script module lang="ts">
  import type { Message } from "./ipc";

  export type ViewerState = {
    video: boolean;
    src: string;
    loading: boolean;
    error: string;
    size: number;
    message: Message;
    /** A one-shot seek captured from a playing inline GIF or video message. */
    resumeAt?: number;
  };
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import Progress from "./Progress.svelte";
  import { maskMessageSpoilers } from "./spoilerPreview";
  import { formatFileSize } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import { stopChatPlayback } from "./chatPlayback";
  import { mediaKeyBlocked, stopVideo } from "./mediaOverlay";
  import { screenMask } from "./streamer";
  import { pageVisible } from "./viewport.svelte";

  const mask = screenMask();
  const masked = $derived(mask.enabled());
  import {
    portalToOverlays,
    viewerBackdropTransition,
    viewerChromeTransition,
    viewerMediaTransition,
  } from "./portal";

  let {
    viewer,
    bytes = 0,
    index = undefined,
    total = undefined,
    saveState,
    canSave = false,
    hasPrev = false,
    hasNext = false,
    onclose,
    onsave,
    onprev,
    onnext,
    oncontextmenu,
    onvideofallback,
    onroundplaying,
    onretry,
  }: {
    viewer: ViewerState;
    bytes?: number;
    index?: number;
    total?: number;
    saveState?: { busy: boolean; path: string | null; error: string };
    canSave?: boolean;
    hasPrev?: boolean;
    hasNext?: boolean;
    onclose: () => void;
    onsave?: () => void;
    onprev?: () => void;
    onnext?: () => void;
    oncontextmenu?: (event: MouseEvent) => void;
    onvideofallback?: () => void;
    onroundplaying?: (message: Message) => void;
    onretry?: () => void;
  } = $props();

  const MIN_SCALE = 1;
  const MAX_SCALE = 8;
  const ZOOM_STEP = 1.25;
  const DBLCLICK_SCALE = 2.5;
  const KEY_PAN_STEP = 64;
  const KEY_PAN_FAST_STEP = 160;

  let scale = $state(1);
  let tx = $state(0);
  let ty = $state(0);
  let rotate = $state(0);
  let dragging = $state(false);
  let naturalW = $state(0);
  let naturalH = $state(0);
  let oneToOneActive = $state(false);
  let imageRect = $state<DOMRectReadOnly>();

  let viewportEl = $state<HTMLDivElement>();
  let stageEl = $state<HTMLDivElement>();
  let videoEl = $state<HTMLVideoElement>();
  let imgEl = $state<HTMLImageElement>();

  let openedAt = 0;
  let lastItem: string | null = null;
  let lastSrc = "";
  let playbackError = $state("");
  let retryNonce = $state(0);
  let invoker: HTMLElement | null = null;
  let viewerEl = $state<HTMLDivElement>();
  let closing = $state(false);
  let outroing = $state(false);
  let mayAutoplay = $state(true);
  const autoplayItem = $derived(`${viewer.message.peerId}:${viewer.message.id}`);
  const captionMasked = $derived(maskMessageSpoilers(viewer.message));
  const hasCaptionSpoiler = $derived(captionMasked !== viewer.message.text);
  const captionIdentity = $derived(JSON.stringify([autoplayItem, viewer.message.text, captionMasked]));
  let revealedCaption = $state<string | null>(null);
  const captionRevealed = $derived(!masked && revealedCaption === captionIdentity);
  $effect(() => {
    void captionIdentity;
    if (masked || untrack(() => revealedCaption !== captionIdentity)) revealedCaption = null;
  });
  $effect(() => {
    // Once interrupted, only navigating to a different media item can restore
    // automatic playback. A late URL for the same item must stay paused.
    void autoplayItem;
    mayAutoplay = untrack(() => !masked && pageVisible());
  });
  $effect(() => {
    if (masked || !pageVisible()) {
      mayAutoplay = false;
      if (masked) stopVideo(videoEl);
      else if (videoEl && document.pictureInPictureElement !== videoEl) videoEl.pause();
    }
  });

  onMount(() => {
    openedAt = performance.now();
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    viewerEl?.focus();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") cancelPendingFrames();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      const active = document.activeElement;
      const shouldRestore =
        !active || active === document.body || (viewerEl ? viewerEl.contains(active) : false);
      if (shouldRestore && invoker?.isConnected) invoker.focus();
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

  function setClosingDom(active: boolean) {
    if (!viewerEl) return;
    viewerEl.classList.toggle("closing", active);
    if (active) {
      viewerEl.setAttribute("inert", "");
    } else {
      viewerEl.removeAttribute("inert");
    }
  }

  function requestClose() {
    if (closing) return;
    closing = true;
    setClosingDom(true);
    cancelPendingFrames();
    stopVideo(videoEl);
    onclose();
  }

  function clampScale(next: number): number {
    return Math.min(Math.max(scale, MAX_SCALE), Math.max(MIN_SCALE, next));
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
    const pointer = dragPointerId;
    dragging = false;
    dragPointerId = null;
    if (pointer !== null && stageEl?.hasPointerCapture?.(pointer)) {
      stageEl.releasePointerCapture(pointer);
    }
  }

  function resetZoom() {
    cancelPendingFrames();
    scale = 1;
    tx = 0;
    ty = 0;
    oneToOneActive = false;
  }

  function resetTransform() {
    cancelPendingFrames();
    scale = 1;
    tx = 0;
    ty = 0;
    rotate = 0;
    oneToOneActive = false;
  }

  // A new caption or progress update must not remount a failed decoder.
  const mediaSrc = $derived(viewer.src ?? "");
  const loading = $derived(viewer.loading);
  const videoMode = $derived(viewer.video);
  $effect(() => {
    const item = autoplayItem;
    const src = mediaSrc;
    void loading;
    void videoMode;
    closing = false;
    outroing = false;
    playbackError = "";
    const srcChanged = src !== lastSrc;
    if (srcChanged) {
      naturalW = 0;
      naturalH = 0;
      oneToOneActive = false;
      lastSrc = src;
    }
    if (lastItem !== null && (item !== lastItem || (srcChanged && src !== ""))) {
      untrack(resetTransform);
    }
    lastItem = item;
  });

  const displayError = $derived(viewer.error || playbackError);
  const canRetry = $derived(Boolean(displayError && (onretry || (playbackError && viewer.src))));
  const resumeAt = $derived(Number.isFinite(viewer.resumeAt) ? Math.max(0, viewer.resumeAt ?? 0) : 0);

  function handleRetry() {
    if (closing || outroing) return;
    playbackError = "";
    retryNonce += 1;
    onretry?.();
    if (document.activeElement === document.body) {
      viewerEl?.focus({ preventScroll: true });
    }
  }

  function handleRoundPlaying(event: Event) {
    if (masked || closing || outroing || !viewer || viewer.loading || event.currentTarget !== videoEl ||
        (!pageVisible() && document.pictureInPictureElement !== videoEl)) return;
    if (viewer.message.kind === "round" && videoEl && !videoEl.paused) onroundplaying?.(viewer.message);
  }

  function handleVideoError(event: Event) {
    if (closing || outroing || !viewer) return;
    if (event.currentTarget !== videoEl) return;
    if (viewer.loading) return;
    if (
      onvideofallback &&
      (viewer.src.startsWith("http://oximedia.localhost/") || viewer.src.startsWith("oximedia://"))
    ) {
      playbackError = "";
      onvideofallback();
      return;
    }
    playbackError = "Этот формат видео пока не воспроизводится.";
  }

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el) return;
    stopVideo(el);
    el.removeAttribute("src");
    el.load();
  }

  // Explicitly release the WebView2 video decoder only when this <video> unmounts.
  function videoLifecycle(node: HTMLVideoElement, startAt: number) {
    // With a hand-off, delay autoplay so WebView never flashes the first
    // frame. Some sources can be sought only once data becomes playable.
    let pending = startAt > 0;
    const seek = (event?: Event) => {
      if (!pending || closing || outroing || node.readyState < 1) return;
      const duration = node.duration;
      const time = Number.isFinite(duration) ? Math.min(startAt, Math.max(0, duration - 0.001)) : startAt;
      try {
        node.currentTime = time;
      } catch {
        if (event?.type !== "canplay") return;
      }
      pending = false;
      if (mayAutoplay && !masked && pageVisible()) void node.play().catch(() => {});
    };
    const guard = () => {
      if (masked || closing || outroing) stopVideo(node);
      else if (!pageVisible() && document.pictureInPictureElement !== node) node.pause();
      else if (!node.paused) stopChatPlayback();
    };
    node.addEventListener("play", guard);
    node.addEventListener("enterpictureinpicture", guard);
    if (pending) {
      node.addEventListener("loadedmetadata", seek);
      node.addEventListener("durationchange", seek);
      node.addEventListener("canplay", seek);
      seek();
    }
    return {
      destroy() {
        node.removeEventListener("play", guard);
        node.removeEventListener("enterpictureinpicture", guard);
        node.removeEventListener("loadedmetadata", seek);
        node.removeEventListener("durationchange", seek);
        node.removeEventListener("canplay", seek);
        releaseVideo(node);
      },
    };
  }

  function imageLifecycle(node: HTMLImageElement) {
    if (node.complete && node.naturalWidth > 0) {
      naturalW = node.naturalWidth;
      naturalH = node.naturalHeight;
    }
    return {
      destroy() {
        node.removeAttribute("src");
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
    const ratio = nextScale / scale;
    if (clientX !== undefined && clientY !== undefined && viewportEl) {
      const rect = viewportEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = clientX - cx;
      const dy = clientY - cy;
      tx = dx - (dx - tx) * ratio;
      ty = dy - (dy - ty) * ratio;
    } else {
      tx *= ratio;
      ty *= ratio;
    }
    scale = nextScale;
    oneToOneActive = false;
    if (dragging) {
      dragOriginTx = tx;
      dragOriginTy = ty;
      dragStartX = pendingDragX;
      dragStartY = pendingDragY;
    }
  }

  // A quarter-turn exchanges the available axes. Recalculate 1:1 using
  // the pre-transform width, also on resize or when the caption reflows.
  $effect(() => {
    if (!oneToOneActive || !imgEl || !naturalW) return;
    void rotate;
    const rendered = imageRect?.width || imgEl.clientWidth;
    if (rendered > 0) scale = Math.max(MIN_SCALE, naturalW / rendered);
  });

  function toggleOneToOne() {
    if (!imgEl || naturalW <= 0) return;
    if (oneToOneActive) {
      resetZoom();
      return;
    }
    resetZoom();
    oneToOneActive = true;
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

  function panBy(dx: number, dy: number) {
    if (scale <= MIN_SCALE) return;
    cancelPendingFrames();
    let nextTx = tx + dx;
    let nextTy = ty + dy;
    const rect = viewportEl?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      const limitX = (rect.width * scale) / 2;
      const limitY = (rect.height * scale) / 2;
      nextTx = Math.max(-limitX, Math.min(limitX, nextTx));
      nextTy = Math.max(-limitY, Math.min(limitY, nextTy));
    }
    tx = nextTx;
    ty = nextTy;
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

  function isVideoControlsHit({ target, clientX, clientY }: MouseEvent): boolean {
    if (!(target instanceof HTMLVideoElement)) return false;
    const r = target.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    // Native controls occupy the video's local bottom edge before the stage transform.
    const inset = 52 * scale;
    switch (rotate) {
      case 90: return clientX <= r.left + inset;
      case 180: return clientY <= r.top + inset;
      case 270: return clientX >= r.right - inset;
      default: return clientY >= r.bottom - inset;
    }
  }

  function handleDoubleClick(event: MouseEvent) {
    if (viewer.loading || viewer.error || !viewer.src) return;
    if (isVideoControlsHit(event)) return;
    if (scale > MIN_SCALE) {
      resetZoom();
    } else {
      zoomAt(DBLCLICK_SCALE, event.clientX, event.clientY);
    }
  }

  function handlePointerDown(event: PointerEvent) {
    if (dragging || scale <= MIN_SCALE || event.button !== 0) return;
    if (isVideoControlsHit(event)) return;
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
    if (closing || outroing || viewer.loading || event.detail > 1 || justDragged) return;
    if (performance.now() - openedAt < 300) return;
    requestClose();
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
        'button:not([disabled]):not([tabindex="-1"]), [href], video[controls]:not([tabindex="-1"]), audio[controls]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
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
    if (closing || outroing || mediaKeyBlocked(event, viewerEl)) return;
    if (event.key === "Tab") {
      trapTab(event);
      return;
    }
    if (isEditableTarget(event.target)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      requestClose();
      return;
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.altKey) {
      if (event.key === "ArrowLeft" && hasPrev) {
        event.preventDefault();
        onprev?.();
      } else if (event.key === "ArrowRight" && hasNext) {
        event.preventDefault();
        onnext?.();
      }
      return;
    }
    if (
      event.target instanceof HTMLVideoElement &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      return;
    }
    if (scale > MIN_SCALE && !viewer.loading && !displayError && viewer.src) {
      const step = event.shiftKey ? KEY_PAN_FAST_STEP : KEY_PAN_STEP;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        panBy(step, 0);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        panBy(-step, 0);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        panBy(0, step);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        panBy(0, -step);
        return;
      }
    }
    if (event.key === "PageUp") {
      if (hasPrev) {
        event.preventDefault();
        onprev?.();
      }
      return;
    }
    if (event.key === "PageDown") {
      if (hasNext) {
        event.preventDefault();
        onnext?.();
      }
      return;
    }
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
  let toolbarHeight = $state(48);
</script>

<svelte:window onkeydowncapture={handleKeydown} onpointermove={handlePointerMove} onpointerup={finishDrag} onpointercancel={finishDrag} />

<div class="viewer-portal-anchor">
<div
  class="viewer"
  class:closing={closing || outroing}
  class:masked
  inert={closing || outroing || masked || undefined}
  role="dialog"
  aria-modal="true"
  aria-label="Просмотр"
  tabindex="-1"
  bind:this={viewerEl}
  use:portalToOverlays
  style:--viewer-toolbar-h={`${toolbarHeight}px`}
  {oncontextmenu}
>
  <div
    class="viewer-toolbar glass-surface"
    bind:offsetHeight={toolbarHeight}
    use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
    in:viewerChromeTransition|global={{ y: -8 }}
    out:viewerChromeTransition|global={{ y: -6, exit: true }}
  >
    {#if index !== undefined && index >= 0 && total !== undefined && total > 0}
      <span class="viewer-counter">{index + 1} / {total}</span>
    {/if}
    <button type="button" class="viewer-tool" onclick={zoomOut} disabled={scale <= MIN_SCALE} aria-label="Уменьшить" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="minus" size={16} tone="solid" />
    </button>
    <button type="button" class="viewer-tool viewer-zoom-label" onclick={resetZoom} aria-label="Сбросить масштаб" title={scale > MIN_SCALE ? "Сбросить масштаб (0) · Стрелки — перемещение" : "Сбросить масштаб (0)"} use:squish={{ dragPull: true, scale: 0.92 }}>{Math.round(scale * 100)}%</button>
    <button type="button" class="viewer-tool" onclick={zoomIn} disabled={scale >= MAX_SCALE} aria-label="Увеличить" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="plus" size={16} tone="solid" />
    </button>
    {#if !viewer.video && naturalW > 0}
      <button
        type="button"
        class="viewer-tool"
        class:active={oneToOneActive}
        title={`1:1 (${naturalW}×${naturalH})`}
        aria-label="Исходный размер 1 к 1"
        use:squish={{ dragPull: true, scale: 0.92 }}
        onclick={toggleOneToOne}
      >1:1</button>
    {/if}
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
    <button type="button" class="viewer-close" onclick={requestClose} aria-label="Закрыть" use:squish={{ dragPull: true, scale: 0.92 }}>
      <Icon name="close" size={18} tone="solid" />
    </button>
  </div>

  {#if hasPrev}
    <button
      type="button"
      class="viewer-nav viewer-prev glass-surface"
      use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }}
      use:squish={{ dragPull: true, scale: 0.94 }}
      in:viewerChromeTransition|global={{ y: 0 }}
      out:viewerChromeTransition|global={{ y: 0, exit: true }}
      onclick={() => onprev?.()}
      aria-label="Предыдущее"
      title={scale > MIN_SCALE ? "Предыдущее (Alt+←)" : "Предыдущее (←)"}
    >
      <Icon name="chevron-left" size={20} tone="solid" />
    </button>
  {/if}
  {#if hasNext}
    <button
      type="button"
      class="viewer-nav viewer-next glass-surface"
      use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }}
      use:squish={{ dragPull: true, scale: 0.94 }}
      in:viewerChromeTransition|global={{ y: 0 }}
      out:viewerChromeTransition|global={{ y: 0, exit: true }}
      onclick={() => onnext?.()}
      aria-label="Следующее"
      title={scale > MIN_SCALE ? "Следующее (Alt+→)" : "Следующее (→)"}
    >
      <Icon name="chevron-right" size={20} tone="solid" />
    </button>
  {/if}

  <div
    class="viewer-viewport"
    class:sideways={rotate % 180 !== 0}
    bind:this={viewportEl}
    onwheel={handleWheel}
    in:viewerMediaTransition|global
    out:viewerMediaTransition|global={{ exit: true }}
  >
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
        onlostpointercapture={finishDrag}
      >
        {#key `${viewer.message.peerId}:${viewer.message.id}:${viewer.src}:${resumeAt}:${retryNonce}`}
          {#if isRound}
            <div class="round-frame">
              <!-- svelte-ignore a11y_media_has_caption -->
              <video use:videoLifecycle={resumeAt} bind:this={videoEl} src={viewer.src} controls controlsList={!canSave ? "nodownload" : undefined} autoplay={!resumeAt && mayAutoplay && !masked} onerror={handleVideoError} onplaying={handleRoundPlaying}></video>
            </div>
          {:else}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video use:videoLifecycle={resumeAt} bind:this={videoEl} src={viewer.src} controls controlsList={!canSave ? "nodownload" : undefined} autoplay={!resumeAt && mayAutoplay && !masked} onerror={handleVideoError}></video>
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
        onlostpointercapture={finishDrag}
      >
        {#key `${viewer.src}:${retryNonce}`}
          <img
            use:imageLifecycle
            bind:this={imgEl}
            bind:contentRect={imageRect}
            src={viewer.src}
            alt=""
            draggable="false"
            decoding="async"
            onload={() => {
              if (closing || outroing) return;
              naturalW = imgEl?.naturalWidth ?? 0;
              naturalH = imgEl?.naturalHeight ?? 0;
            }}
            onerror={(event) => {
              if (closing || outroing) return;
              if (event.currentTarget === imgEl) {
                playbackError = "Не удалось загрузить изображение";
              }
            }}
          />
        {/key}
      </div>
    {/if}

    {#if displayError}
      <div class="viewer-error-box" role="alert">
        <p class="viewer-state error">{displayError}</p>
        {#if canRetry}
          <button
            type="button"
            class="viewer-retry"
            onclick={handleRetry}
            use:squish={{ dragPull: true, scale: 0.94 }}
          >
            <Icon name="refresh" size={16} tone="solid" />
            Повторить
          </button>
        {/if}
      </div>
    {/if}
  </div>

  {#if viewer.message.text}
    <div
      class="viewer-caption glass-surface"
      in:viewerChromeTransition|global={{ y: 8 }}
      out:viewerChromeTransition|global={{ y: 6, exit: true }}
    >
      {masked || !captionRevealed ? captionMasked : viewer.message.text}{#if hasCaptionSpoiler}
        <button type="button" class="caption-reveal" disabled={masked} aria-pressed={captionRevealed}
          onclick={() => { if (!masked) revealedCaption = captionRevealed ? null : captionIdentity; }}>
          {captionRevealed ? "Скрыть спойлер" : "Показать спойлер"}
        </button>
      {/if}
    </div>
  {/if}

  <button
    type="button"
    class="viewer-backdrop"
    onclick={handleBackdropClick}
    tabindex="-1"
    aria-hidden="true"
    in:viewerBackdropTransition|global
    out:viewerBackdropTransition|global={{ exit: true }}
    onintrostart={() => {
      closing = false;
      outroing = false;
      setClosingDom(false);
    }}
    onoutrostart={() => {
      outroing = true;
      setClosingDom(true);
      cancelPendingFrames();
      stopVideo(videoEl);
    }}
  ></button>
</div>
</div>

<style>
  .viewer-portal-anchor {
    display: contents;
  }

  .viewer {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer, 60);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: calc(var(--viewer-toolbar-h, 48px) + 20px) 28px 28px;
    box-sizing: border-box;
  }

  .viewer.masked { visibility: hidden; }
  .viewer.closing {
    pointer-events: none;
  }

  @media (max-width: 520px) {
    .viewer {
      padding: calc(var(--viewer-toolbar-h, 48px) + 18px) 12px 16px;
    }
  }

  .viewer-backdrop {
    position: absolute;
    inset: 0;
    z-index: -1;
    border: none;
    border-radius: 0;
    background: rgb(6 10 18 / 68%);
    -webkit-backdrop-filter: blur(22px) saturate(1.26);
    backdrop-filter: blur(22px) saturate(1.26);
    cursor: zoom-out;
  }

  :global(:root[data-theme="light"]) .viewer-backdrop {
    background: rgb(10 14 24 / 56%);
  }

  :global(:root[data-hq="false"]) .viewer-backdrop,
  :global(:root[data-eco="true"]) .viewer-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    background: rgb(6 10 18 / 88%);
  }

  @media (prefers-reduced-transparency: reduce) {
    .viewer-backdrop {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
      background: rgb(6 10 18 / 88%);
    }
  }

  .viewer-toolbar.glass-surface,
  .viewer-nav.glass-surface,
  .viewer-caption.glass-surface {
    --glass-rgb: 14 19 29;
    --glass-surface-alpha: 0.72;
    --glass-panel-solid: #151c26;
    --contour-top: rgb(255 255 255 / 72%);
    --contour-edge: rgb(255 255 255 / 22%);
    --contour-bottom: rgb(0 0 0 / 48%);
    --irid-cyan: rgb(110 225 255 / 38%);
    --irid-violet: rgb(192 146 255 / 32%);
  }

  :global(:root[data-theme="light"]) .viewer-toolbar.glass-surface,
  :global(:root[data-theme="light"]) .viewer-nav.glass-surface,
  :global(:root[data-theme="light"]) .viewer-caption.glass-surface {
    --glass-rgb: 14 19 29;
    --glass-surface-alpha: 0.72;
    --glass-panel-solid: #151c26;
    --contour-top: rgb(255 255 255 / 72%);
    --contour-edge: rgb(255 255 255 / 22%);
    --contour-bottom: rgb(0 0 0 / 48%);
    --irid-cyan: rgb(110 225 255 / 38%);
    --irid-violet: rgb(192 146 255 / 32%);
    --glass-outer-stroke: rgb(0 0 0 / 56%);
  }

  .viewer-toolbar {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 3;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    row-gap: 4px;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 22px;
    max-width: calc(100vw - 24px);
  }

  .viewer-tool,
  .viewer-save,
  .viewer-close {
    border: none;
    background: rgb(0 0 0 / 32%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
    color: #fff;
    text-shadow: 0 1px 2px rgb(0 0 0 / 55%);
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
    max-width: 200px;
    padding: 0 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
    border-radius: var(--radius-pill, 9999px);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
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
  .viewer-close:hover,
  :global(:root[data-theme="light"]) .viewer-close:hover {
    background: rgb(255 255 255 / 20%);
  }

  .viewer-tool:focus-visible,
  .viewer-save:focus-visible,
  .viewer-close:focus-visible,
  .viewer-nav:focus-visible {
    outline: 2px solid var(--accent, #5ea5e8);
    outline-offset: 2px;
  }

  .viewer-tool.active {
    background: var(--accent, #5ea5e8);
    color: var(--accent-text, #fff);
    text-shadow: none;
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
    container-type: size;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    width: 100%;
    flex: 1;
    min-height: 0;
    pointer-events: none;
  }

  .viewer-stage {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 0 1 auto;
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
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: min(100%, calc(100vh - var(--viewer-toolbar-h, 48px) - 88px));
    min-height: 0;
    object-fit: contain;
    border-radius: 6px;
    display: block;
  }

  /* These bounds apply before rotation. Keep both edges clear of the
     toolbar and caption, including after a resize or text scaling. */
  .viewer-viewport.sideways .viewer-stage,
  .viewer-viewport.sideways .viewer-stage > img,
  .viewer-viewport.sideways .viewer-stage > video {
    flex: none;
    max-width: 100cqh;
    max-height: 100cqw;
  }

  .round-frame {
    border-radius: 18px;
    aspect-ratio: 1;
    width: min(72vmin, 420px, 100cqw, 100cqh);
    height: min(72vmin, 420px, 100cqw, 100cqh);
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

  .viewer-error-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    pointer-events: auto;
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

  .viewer-retry {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 34px;
    padding: 6px 14px;
    border: 1px solid rgb(255 255 255 / 22%);
    border-radius: var(--radius-pill, 9999px);
    background: rgb(16 22 32 / 78%);
    color: #fff;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease;
  }

  .viewer-retry:hover {
    background: rgb(255 255 255 / 20%);
  }

  .viewer-retry:focus-visible {
    outline: 2px solid var(--accent, #5ea5e8);
    outline-offset: 2px;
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

  .viewer-counter {
    padding: 0 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: rgb(255 255 255 / 78%);
    font-variant-numeric: tabular-nums;
  }

  .viewer-caption {
    position: relative;
    flex: none;
    margin-top: 10px;
    z-index: 3;
    max-width: min(640px, calc(100vw - 48px));
    max-height: 110px;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 8px 14px;
    border-radius: 14px;
    background: rgb(16 22 32 / 76%);
    color: #fff;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .caption-reveal {
    display: block;
    margin-top: 6px;
    min-height: 28px;
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  :global(:root[data-reduced-motion="true"]) .viewer-tool,
  :global(:root[data-reduced-motion="true"]) .viewer-save,
  :global(:root[data-reduced-motion="true"]) .viewer-close,
  :global(:root[data-reduced-motion="true"]) .viewer-nav,
  :global(:root[data-reduced-motion="true"]) .viewer-retry {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .viewer-tool,
    .viewer-save,
    .viewer-close,
    .viewer-nav,
    .viewer-retry {
      transition: none;
    }
  }
</style>
