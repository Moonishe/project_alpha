export type FloatingWindowOptions = {
  key: string;
  minWidth?: number;
  minHeight?: number;
};

type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

type Rect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

type StoredWindowState = Partial<Rect>;

const STORAGE_PREFIX = "project_alpha.win.";
const RESIZE_DIRS: readonly ResizeDir[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
const DEFAULT_MIN_WIDTH = 280;
const DEFAULT_MIN_HEIGHT = 180;
const INTERACTIVE_SELECTOR =
  "button, input, textarea, select, a, label, [role='button'], .ox-fw-handle";

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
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

function writeStoredState(key: string, rect: Rect | null): void {
  try {
    if (!rect) {
      localStorage.removeItem(`${STORAGE_PREFIX}${key}`);
      return;
    }
    const payload: StoredWindowState = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.w),
      h: Math.round(rect.h),
    };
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
 * and viewport-clamped with localStorage persistence.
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
    transform: node.style.transform,
  };

  let rect: Rect | null = null;
  let preferredRect: Rect | null = null;

  let activeMode: "drag" | "resize" | null = null;
  let activeDir: ResizeDir | null = null;
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startRect: Rect = { x: 0, y: 0, w: 0, h: 0 };

  let dragHead: HTMLElement | null = null;
  const handles: HTMLDivElement[] = [];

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
    const minX = 0;
    const maxX = Math.max(minX, vw - w);
    const minY = 0;
    const maxY = Math.max(minY, vh - h);
    return {
      x: clamp(candidate.x, minX, maxX),
      y: clamp(candidate.y, minY, maxY),
      w,
      h,
    };
  }

  function applyRect(): void {
    if (!rect) return;
    node.style.position = "fixed";
    node.style.margin = "0";
    node.style.left = `${rect.x}px`;
    node.style.top = `${rect.y}px`;
    node.style.width = `${rect.w}px`;
    node.style.height = `${rect.h}px`;
    node.style.maxWidth = "none";
    node.style.maxHeight = "none";
    node.style.transform = "none";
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
    node.style.transform = origStyle.transform;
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
    writeStoredState(options.key, preferredRect ?? rect);
  }

  function resetAll(): void {
    rect = null;
    preferredRect = null;
    clearRectStyles();
    removeStoredState(options.key);
  }

  function loadFromStorage(key: string): void {
    const stored = readStoredState(key);
    if (!stored) {
      rect = null;
      preferredRect = null;
      clearRectStyles();
      return;
    }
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
      preferredRect = { x: stored.x, y: stored.y, w: stored.w, h: stored.h };
      rect = clampRectToViewport(preferredRect);
      applyRect();
    } else {
      rect = null;
      preferredRect = null;
      clearRectStyles();
    }
  }

  function findDragHead(): HTMLElement | null {
    return node.querySelector<HTMLElement>("[data-window-drag], header");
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
    if (activeMode !== null) return;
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
      const { vw, vh } = viewportSize();
      const { minW, minH, maxW, maxH } = sizeBounds();
      let nextX = startRect.x;
      let nextY = startRect.y;
      let nextW = startRect.w;
      let nextH = startRect.h;

      if (activeDir.includes("e")) {
        nextW = clamp(startRect.w + dx, minW, Math.min(maxW, Math.max(minW, vw - startRect.x)));
      }
      if (activeDir.includes("s")) {
        nextH = clamp(startRect.h + dy, minH, Math.min(maxH, Math.max(minH, vh - startRect.y)));
      }
      if (activeDir.includes("w")) {
        const rightEdgeX = startRect.x + startRect.w;
        nextW = clamp(startRect.w - dx, minW, maxW);
        nextX = rightEdgeX - nextW;
        if (nextX < 0) {
          nextX = 0;
          nextW = clamp(rightEdgeX, minW, maxW);
        }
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
    if (rect) preferredRect = { ...rect };
    persist();
  }

  function onWindowResize(): void {
    if (!rect) return;
    rect = clampRectToViewport(preferredRect ?? rect);
    applyRect();
  }

  function syncHandlesScroll(): void {
    const sx = node.scrollLeft;
    const sy = node.scrollTop;
    const tf = sx || sy ? `translate3d(${sx}px, ${sy}px, 0)` : "";
    for (const h of handles) {
      if (h.style.transform !== tf) h.style.transform = tf;
    }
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

  loadFromStorage(options.key);
  ensurePositionedForHandles();
  syncHandlesScroll();

  const onLostPointerCapture = () => finishPointerInteraction();
  const onWindowBlur = () => finishPointerInteraction();
  node.addEventListener("pointerdown", onNodePointerDown);
  node.addEventListener("dblclick", onNodeDblClick);
  node.addEventListener("scroll", syncHandlesScroll, { passive: true });
  window.addEventListener("pointermove", onWindowPointerMove);
  window.addEventListener("pointerup", finishPointerInteraction);
  window.addEventListener("pointercancel", finishPointerInteraction);
  window.addEventListener("blur", onWindowBlur);
  node.addEventListener("lostpointercapture", onLostPointerCapture);
  window.addEventListener("resize", onWindowResize);

  return {
    update(next?: FloatingWindowOptions) {
      if (!next) return;
      const prevKey = options.key;
      if (next.key !== prevKey && activeMode !== null) {
        finishPointerInteraction();
      }
      options = { ...next };

      const nextHead = findDragHead();
      if (nextHead !== dragHead) {
        dragHead?.classList.remove("ox-fw-drag-head");
        dragHead = nextHead;
        dragHead?.classList.add("ox-fw-drag-head");
      }

      if (options.key !== prevKey) {
        loadFromStorage(options.key);
      } else if (rect) {
        rect = clampRectToViewport(preferredRect ?? rect);
        applyRect();
      }
      syncHandlesScroll();
    },
    destroy() {
      finishPointerInteraction();
      node.removeEventListener("pointerdown", onNodePointerDown);
      node.removeEventListener("dblclick", onNodeDblClick);
      node.removeEventListener("scroll", syncHandlesScroll);
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", finishPointerInteraction);
      window.removeEventListener("pointercancel", finishPointerInteraction);
      window.removeEventListener("blur", onWindowBlur);
      node.removeEventListener("lostpointercapture", onLostPointerCapture);
      window.removeEventListener("resize", onWindowResize);

      dragHead?.classList.remove("ox-fw-drag-head");
      node.classList.remove("ox-fw-dragging");
      for (const h of handles) h.remove();
      handles.length = 0;

      node.style.position = origStyle.position;
      node.style.margin = origStyle.margin;
      node.style.left = origStyle.left;
      node.style.top = origStyle.top;
      node.style.width = origStyle.width;
      node.style.height = origStyle.height;
      node.style.maxWidth = origStyle.maxWidth;
      node.style.maxHeight = origStyle.maxHeight;
      node.style.transform = origStyle.transform;
    },
  };
}
