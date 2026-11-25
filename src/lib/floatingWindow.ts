export type FloatingWindowOptions = {
  key: string;
  minWidth?: number;
  minHeight?: number;
  defaultScale?: number;
  allowScale?: boolean;
};

type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

type Rect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

type StoredWindowState = Partial<Rect> & {
  scale?: number;
};

const STORAGE_PREFIX = "oxigram.win.";
const RESIZE_DIRS: readonly ResizeDir[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const DEFAULT_MIN_WIDTH = 280;
const DEFAULT_MIN_HEIGHT = 180;
const MIN_SCALE = 0.7;
const MAX_SCALE = 1.5;
const SCALE_STEP = 0.1;
const MIN_HEADER_VISIBLE_X = 8;
const MIN_HEADER_VISIBLE_Y = 8;
const INTERACTIVE_SELECTOR =
  "button, input, textarea, select, a, label, [role='button'], .ox-fw-zoom, .ox-fw-handle";

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function normalizeScale(raw: unknown, fallback = 1): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return clamp(Math.round(fallback * 10) / 10, MIN_SCALE, MAX_SCALE);
  }
  return clamp(Math.round(raw * 10) / 10, MIN_SCALE, MAX_SCALE);
}

function viewportSize(): { vw: number; vh: number } {
  const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  return { vw, vh };
}

function readStoredState(key: string): StoredWindowState | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as StoredWindowState;
  } catch {
    return null;
  }
}

function writeStoredState(key: string, rect: Rect | null, scale: number): void {
  try {
    const payload: StoredWindowState = rect
      ? {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.w),
          h: Math.round(rect.h),
          scale,
        }
      : { scale };
    localStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(payload));
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
}

function removeStoredState(key: string): void {
  try {
    localStorage.removeItem(`${STORAGE_PREFIX}${key}`);
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Svelte action making modal/overlay windows draggable, 8-edge resizable,
 * per-window zoomable (70%–150%), and viewport-clamped with localStorage persistence.
 */
export function floatingWindow(
  node: HTMLElement,
  opts: FloatingWindowOptions,
): { update(next?: FloatingWindowOptions): void; destroy(): void } {
  let options: FloatingWindowOptions = { ...opts };

  const origStyle = {
    position: node.style.position,
    margin: node.style.margin,
    left: node.style.left,
    top: node.style.top,
    width: node.style.width,
    height: node.style.height,
    maxWidth: node.style.maxWidth,
    maxHeight: node.style.maxHeight,
  };

  let scale = normalizeScale(options.defaultScale ?? 1);
  let rect: Rect | null = null;

  let activeMode: "drag" | "resize" | null = null;
  let activeDir: ResizeDir | null = null;
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startRect: Rect = { x: 0, y: 0, w: 0, h: 0 };

  let dragHead: HTMLElement | null = null;
  const handles: HTMLDivElement[] = [];

  let zoomPill: HTMLDivElement | null = null;
  let zoomMinusBtn: HTMLButtonElement | null = null;
  let zoomValBtn: HTMLButtonElement | null = null;
  let zoomPlusBtn: HTMLButtonElement | null = null;

  function sizeBounds(): { minW: number; minH: number; maxW: number; maxH: number } {
    const { vw, vh } = viewportSize();
    const maxW = Math.max(200, Math.floor(vw * 0.96));
    const maxH = Math.max(160, Math.floor(vh * 0.94));
    const reqMinW = options.minWidth ?? DEFAULT_MIN_WIDTH;
    const reqMinH = options.minHeight ?? DEFAULT_MIN_HEIGHT;
    return {
      minW: Math.min(reqMinW, maxW),
      minH: Math.min(reqMinH, maxH),
      maxW,
      maxH,
    };
  }

  function clampRectToViewport(candidate: Rect): Rect {
    const { vw, vh } = viewportSize();
    const { minW, minH, maxW, maxH } = sizeBounds();
    const w = clamp(candidate.w, minW, maxW);
    const h = clamp(candidate.h, minH, maxH);
    const keepX = Math.min(48, Math.max(MIN_HEADER_VISIBLE_X, w));
    const minX = keepX - w;
    const maxX = Math.max(minX, vw - keepX);
    const headHeight = dragHead?.getBoundingClientRect().height ?? 0;
    const keepY = Math.max(MIN_HEADER_VISIBLE_Y, Math.min(36, headHeight || 36));
    const minY = 0;
    const maxY = Math.max(minY, vh - keepY);
    return {
      x: clamp(candidate.x, minX, maxX),
      y: clamp(candidate.y, minY, maxY),
      w,
      h,
    };
  }

  function applyScale(): void {
    node.style.setProperty("--win-scale", String(scale));
    (node.style as unknown as { zoom?: string }).zoom = scale === 1 ? "" : String(scale);
    node.dataset.winScale = String(scale);
    if (zoomValBtn) {
      zoomValBtn.textContent = `${Math.round(scale * 100)}%`;
    }
    if (zoomMinusBtn) {
      zoomMinusBtn.disabled = scale <= MIN_SCALE;
    }
    if (zoomPlusBtn) {
      zoomPlusBtn.disabled = scale >= MAX_SCALE;
    }
  }

  function applyRect(): void {
    if (!rect) return;
    node.style.position = "fixed";
    node.style.margin = "0";
    node.style.left = `${rect.x / scale}px`;
    node.style.top = `${rect.y / scale}px`;
    node.style.width = `${rect.w / scale}px`;
    node.style.height = `${rect.h / scale}px`;
    node.style.maxWidth = "none";
    node.style.maxHeight = "none";
  }

  function clearRectStyles(): void {
    node.style.position = origStyle.position;
    node.style.margin = origStyle.margin;
    node.style.left = origStyle.left;
    node.style.top = origStyle.top;
    node.style.width = origStyle.width;
    node.style.height = origStyle.height;
    node.style.maxWidth = origStyle.maxWidth;
    node.style.maxHeight = origStyle.maxHeight;
    ensurePositionedForHandles();
  }

  function ensurePositionedForHandles(): void {
    if (rect) return;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const pos = window.getComputedStyle(node).position;
      if (!pos || pos === "static") {
        node.style.position = "relative";
      }
    }
  }

  function captureCurrentRect(): Rect {
    if (rect) return { ...rect };
    const { vw, vh } = viewportSize();
    const { minW, minH, maxW, maxH } = sizeBounds();
    const r = node.getBoundingClientRect();
    const w = clamp(r.width > 0 ? r.width : node.offsetWidth || minW, minW, maxW);
    const h = clamp(r.height > 0 ? r.height : node.offsetHeight || minH, minH, maxH);
    const x = r.width > 0 ? r.left : Math.max(0, (vw - w) / 2);
    const y = r.height > 0 ? r.top : Math.max(0, (vh - h) / 2);
    return clampRectToViewport({ x, y, w, h });
  }

  function persist(): void {
    writeStoredState(options.key, rect, scale);
  }

  function setScale(next: number): void {
    const normalized = normalizeScale(next);
    if (normalized === scale) return;
    scale = normalized;
    applyScale();
    if (rect) applyRect();
    persist();
  }

  function stepScale(deltaSteps: number): void {
    setScale(scale + deltaSteps * SCALE_STEP);
  }

  function resetAll(): void {
    rect = null;
    scale = normalizeScale(options.defaultScale ?? 1);
    clearRectStyles();
    applyScale();
    if (scale === 1) {
      removeStoredState(options.key);
    } else {
      persist();
    }
  }

  function loadFromStorage(key: string): void {
    const stored = readStoredState(key);
    const defaultScale = normalizeScale(options.defaultScale ?? 1);
    if (!stored) {
      rect = null;
      scale = defaultScale;
      clearRectStyles();
      applyScale();
      return;
    }
    scale = normalizeScale(stored.scale, defaultScale);
    applyScale();
    if (
      typeof stored.x === "number" &&
      Number.isFinite(stored.x) &&
      typeof stored.y === "number" &&
      Number.isFinite(stored.y) &&
      typeof stored.w === "number" &&
      Number.isFinite(stored.w) &&
      typeof stored.h === "number" &&
      Number.isFinite(stored.h)
    ) {
      rect = clampRectToViewport({ x: stored.x, y: stored.y, w: stored.w, h: stored.h });
      applyRect();
    } else {
      rect = null;
      clearRectStyles();
    }
  }

  function findDragHead(): HTMLElement | null {
    return node.querySelector<HTMLElement>("[data-window-drag], header");
  }

  function mountZoomPill(): void {
    if (options.allowScale === false || zoomPill) return;
    const pill = document.createElement("div");
    pill.className = "ox-fw-zoom glass-surface";

    const minus = document.createElement("button");
    minus.type = "button";
    minus.className = "ox-fw-zoom-btn";
    minus.dataset.zoomDir = "-1";
    minus.setAttribute("aria-label", "Уменьшить масштаб окна");
    minus.title = "Уменьшить масштаб";
    minus.textContent = "−";

    const val = document.createElement("button");
    val.type = "button";
    val.className = "ox-fw-zoom-val";
    val.setAttribute("aria-label", "Сбросить масштаб окна");
    val.title = "Сбросить масштаб (100%)";
    val.textContent = `${Math.round(scale * 100)}%`;

    const plus = document.createElement("button");
    plus.type = "button";
    plus.className = "ox-fw-zoom-btn";
    plus.dataset.zoomDir = "1";
    plus.setAttribute("aria-label", "Увеличить масштаб окна");
    plus.title = "Увеличить масштаб";
    plus.textContent = "+";

    minus.addEventListener("click", (e) => {
      e.stopPropagation();
      stepScale(-1);
    });
    val.addEventListener("click", (e) => {
      e.stopPropagation();
      setScale(1);
    });
    val.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      setScale(1);
    });
    plus.addEventListener("click", (e) => {
      e.stopPropagation();
      stepScale(1);
    });

    pill.append(minus, val, plus);

    const head = dragHead;
    if (head) {
      const closeBtn = head.querySelector<HTMLElement>(
        ".close-btn, .close, .btn-close, [aria-label='Закрыть']",
      );
      if (closeBtn && closeBtn.parentElement) {
        closeBtn.parentElement.insertBefore(pill, closeBtn);
      } else {
        head.appendChild(pill);
      }
    } else {
      pill.classList.add("ox-fw-zoom-floating");
      node.appendChild(pill);
    }

    zoomPill = pill;
    zoomMinusBtn = minus;
    zoomValBtn = val;
    zoomPlusBtn = plus;
    applyScale();
  }

  function unmountZoomPill(): void {
    if (!zoomPill) return;
    zoomPill.remove();
    zoomPill = null;
    zoomMinusBtn = null;
    zoomValBtn = null;
    zoomPlusBtn = null;
  }

  function beginDrag(e: PointerEvent): void {
    rect = captureCurrentRect();
    startRect = { ...rect };
    startX = e.clientX;
    startY = e.clientY;
    activeMode = "drag";
    activeDir = null;
    activePointerId = e.pointerId;
    node.classList.add("ox-fw-dragging");
    applyRect();
    try {
      node.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic test environments may not bind pointer capture.
    }
  }

  function beginResize(dir: ResizeDir, e: PointerEvent): void {
    rect = captureCurrentRect();
    startRect = { ...rect };
    startX = e.clientX;
    startY = e.clientY;
    activeMode = "resize";
    activeDir = dir;
    activePointerId = e.pointerId;
    node.classList.add("ox-fw-dragging");
    applyRect();
    try {
      node.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic test environments may not bind pointer capture.
    }
  }

  function onNodePointerDown(e: PointerEvent): void {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const handleEl = target.closest<HTMLElement>(".ox-fw-handle");
    if (handleEl && node.contains(handleEl)) {
      const dir = handleEl.dataset.dir as ResizeDir | undefined;
      if (dir && RESIZE_DIRS.includes(dir)) {
        e.preventDefault();
        beginResize(dir, e);
        return;
      }
    }

    if (target.closest(INTERACTIVE_SELECTOR)) return;

    if (dragHead) {
      if (!dragHead.contains(target)) return;
      e.preventDefault();
      beginDrag(e);
      return;
    }

    // Fallback when a window has no <header> or [data-window-drag]: top 38px strip.
    const r = node.getBoundingClientRect();
    if (e.clientY - r.top <= 38) {
      e.preventDefault();
      beginDrag(e);
    }
  }

  function onNodeDblClick(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    if (!target || target.closest(INTERACTIVE_SELECTOR)) return;
    if (dragHead && dragHead.contains(target)) {
      resetAll();
    }
  }

  function onNodeWheel(e: WheelEvent): void {
    if (options.allowScale === false || !e.ctrlKey) return;
    e.preventDefault();
    stepScale(e.deltaY < 0 ? 1 : -1);
  }

  function onWindowPointerMove(e: PointerEvent): void {
    if (!activeMode) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (activeMode === "drag") {
      rect = clampRectToViewport({
        x: startRect.x + dx,
        y: startRect.y + dy,
        w: startRect.w,
        h: startRect.h,
      });
      applyRect();
      return;
    }

    if (activeMode === "resize" && activeDir) {
      const { minW, minH, maxW, maxH } = sizeBounds();
      let nextX = startRect.x;
      let nextY = startRect.y;
      let nextW = startRect.w;
      let nextH = startRect.h;

      if (activeDir.includes("e")) {
        nextW = clamp(startRect.w + dx, minW, maxW);
      }
      if (activeDir.includes("s")) {
        nextH = clamp(startRect.h + dy, minH, maxH);
      }
      if (activeDir.includes("w")) {
        nextW = clamp(startRect.w - dx, minW, maxW);
        nextX = startRect.x + (startRect.w - nextW);
      }
      if (activeDir.includes("n")) {
        const rightBottomY = startRect.y + startRect.h;
        nextH = clamp(startRect.h - dy, minH, maxH);
        nextY = rightBottomY - nextH;
        if (nextY < 0) {
          nextY = 0;
          nextH = clamp(rightBottomY, minH, maxH);
        }
      }

      rect = clampRectToViewport({ x: nextX, y: nextY, w: nextW, h: nextH });
      applyRect();
    }
  }

  function finishPointerInteraction(e?: PointerEvent): void {
    if (!activeMode) return;
    if (e && activePointerId !== null && e.pointerId !== activePointerId) return;
    if (activePointerId !== null) {
      try {
        if (node.hasPointerCapture?.(activePointerId)) {
          node.releasePointerCapture?.(activePointerId);
        }
      } catch {
        // Ignore in synthetic environments.
      }
    }
    activeMode = null;
    activeDir = null;
    activePointerId = null;
    node.classList.remove("ox-fw-dragging");
    persist();
  }

  function onWindowResize(): void {
    if (!rect) return;
    rect = clampRectToViewport(rect);
    applyRect();
    persist();
  }

  // Mount handles
  for (const dir of RESIZE_DIRS) {
    const handle = document.createElement("div");
    handle.className = `ox-fw-handle ox-fw-handle-${dir}`;
    handle.dataset.dir = dir;
    handle.setAttribute("aria-hidden", "true");
    node.appendChild(handle);
    handles.push(handle);
  }

  dragHead = findDragHead();
  dragHead?.classList.add("ox-fw-drag-head");

  mountZoomPill();
  loadFromStorage(options.key);
  ensurePositionedForHandles();

  node.addEventListener("pointerdown", onNodePointerDown);
  node.addEventListener("dblclick", onNodeDblClick);
  node.addEventListener("wheel", onNodeWheel, { passive: false });
  window.addEventListener("pointermove", onWindowPointerMove);
  window.addEventListener("pointerup", finishPointerInteraction);
  window.addEventListener("pointercancel", finishPointerInteraction);
  node.addEventListener("lostpointercapture", () => finishPointerInteraction());
  window.addEventListener("resize", onWindowResize);

  return {
    update(next?: FloatingWindowOptions) {
      if (!next) return;
      const prevKey = options.key;
      options = { ...next };

      const nextHead = findDragHead();
      if (nextHead !== dragHead) {
        dragHead?.classList.remove("ox-fw-drag-head");
        dragHead = nextHead;
        dragHead?.classList.add("ox-fw-drag-head");
      }

      if (options.allowScale === false) {
        unmountZoomPill();
      } else {
        mountZoomPill();
      }

      if (options.key !== prevKey) {
        loadFromStorage(options.key);
      } else if (rect) {
        rect = clampRectToViewport(rect);
        applyRect();
      }
    },
    destroy() {
      finishPointerInteraction();
      node.removeEventListener("pointerdown", onNodePointerDown);
      node.removeEventListener("dblclick", onNodeDblClick);
      node.removeEventListener("wheel", onNodeWheel);
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", finishPointerInteraction);
      window.removeEventListener("pointercancel", finishPointerInteraction);
      window.removeEventListener("resize", onWindowResize);

      dragHead?.classList.remove("ox-fw-drag-head");
      node.classList.remove("ox-fw-dragging");
      unmountZoomPill();
      for (const h of handles) h.remove();
      handles.length = 0;

      node.style.removeProperty("--win-scale");
      (node.style as unknown as { zoom?: string }).zoom = "";
      delete node.dataset.winScale;

      node.style.position = origStyle.position;
      node.style.margin = origStyle.margin;
      node.style.left = origStyle.left;
      node.style.top = origStyle.top;
      node.style.width = origStyle.width;
      node.style.height = origStyle.height;
      node.style.maxWidth = origStyle.maxWidth;
      node.style.maxHeight = origStyle.maxHeight;
    },
  };
}
