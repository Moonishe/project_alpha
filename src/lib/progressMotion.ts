/**
 * Unified Fluid Liquid Glass progress & single-shot completion sheen lifecycle.
 *
 * Ensures every determinate transfer (app update, file save, media upload, media load)
 * fires at most ONE completion sheen (`data-progress-sheen="true"`) on an observed
 * `running | indeterminate -> complete` transition, and settles immediately when motion
 * is restricted (`reduced-motion`, `eco`, `hq="false"`, `bg-idle`).
 */

export type ProgressState = "idle" | "indeterminate" | "running" | "complete" | "error";

export interface ProgressMotionOptions {
  transferId: string;
  state: ProgressState;
  onsettled?: () => void;
}

const SHEEN_WATCHDOG_MS = 600;

export function isProgressMotionAllowed(): boolean {
  if (typeof document === "undefined") return false;
  const ds = document.documentElement.dataset;
  if (
    ds.reducedMotion === "true" ||
    ds.eco === "true" ||
    ds.hq === "false" ||
    ds.bgIdle === "true"
  ) {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return false;
  }
  return true;
}

export function normalizeProgress(done: number, total: number | null | undefined): number {
  if (total === null || total === undefined || !Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(done) || done <= 0) return 0;
  return Math.min(1, Math.max(0, done / total));
}

export function progressMotion(node: HTMLElement, initial: ProgressMotionOptions) {
  let current = initial;
  let sawActive = initial.state === "running" || initial.state === "indeterminate";
  let completedForTransfer = false;
  let completionSeq = 0;
  let sheenActive = false;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  let settledForTransfer = false;

  const clearTimer = () => {
    if (watchdog !== null) {
      clearTimeout(watchdog);
      watchdog = null;
    }
  };

  const finishSheen = () => {
    clearTimer();
    if (sheenActive) {
      sheenActive = false;
      node.setAttribute("data-progress-sheen", "false");
    }
    if (!settledForTransfer) {
      settledForTransfer = true;
      current.onsettled?.();
    }
  };

  const handleAnimationEnd = (event: AnimationEvent) => {
    if (!sheenActive) return;
    if (event.animationName && event.animationName !== "glass-completion-sheen") return;
    finishSheen();
  };

  const syncMotionRestriction = () => {
    if (sheenActive && !isProgressMotionAllowed()) {
      finishSheen();
    }
  };

  const mql =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;
  const onMediaChange = () => syncMotionRestriction();
  mql?.addEventListener?.("change", onMediaChange);

  const observer =
    typeof MutationObserver !== "undefined" && typeof document !== "undefined"
      ? new MutationObserver(syncMotionRestriction)
      : null;
  if (observer && typeof document !== "undefined") {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduced-motion", "data-eco", "data-hq", "data-bg-idle"],
    });
  }

  node.addEventListener("animationend", handleAnimationEnd);

  const apply = (next: ProgressMotionOptions) => {
    const transferChanged = next.transferId !== current.transferId;
    if (transferChanged) {
      clearTimer();
      sheenActive = false;
      sawActive = false;
      completedForTransfer = false;
      settledForTransfer = false;
      node.setAttribute("data-progress-sheen", "false");
    }

    current = next;
    node.setAttribute("data-transfer-id", next.transferId);
    node.setAttribute("data-progress-state", next.state);

    if (next.state === "running" || next.state === "indeterminate") {
      sawActive = true;
      if (sheenActive) {
        clearTimer();
        sheenActive = false;
        node.setAttribute("data-progress-sheen", "false");
      }
      return;
    }

    if (next.state === "error" || next.state === "idle") {
      clearTimer();
      sheenActive = false;
      sawActive = false;
      node.setAttribute("data-progress-sheen", "false");
      return;
    }

    if (next.state === "complete") {
      if (completedForTransfer) {
        if (!sheenActive && !settledForTransfer && sawActive) {
          settledForTransfer = true;
          next.onsettled?.();
        }
        return;
      }
      completedForTransfer = true;

      if (!sawActive) {
        // Initially complete content gets no completion sweep.
        node.setAttribute("data-progress-sheen", "false");
        return;
      }

      if (!isProgressMotionAllowed()) {
        node.setAttribute("data-progress-sheen", "false");
        if (!settledForTransfer) {
          settledForTransfer = true;
          next.onsettled?.();
        }
        return;
      }

      completionSeq += 1;
      sheenActive = true;
      node.setAttribute("data-completion-seq", String(completionSeq));
      node.setAttribute("data-progress-sheen", "true");
      clearTimer();
      const rawScale =
        typeof document !== "undefined"
          ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--anim-speed-scale"))
          : 1;
      const speedScale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(4, rawScale) : 1;
      watchdog = setTimeout(finishSheen, Math.round(SHEEN_WATCHDOG_MS * speedScale));
    }
  };

  node.setAttribute("data-completion-seq", "0");
  node.setAttribute("data-progress-sheen", "false");
  apply(initial);

  return {
    update(next: ProgressMotionOptions) {
      apply(next);
    },
    destroy() {
      clearTimer();
      node.removeEventListener("animationend", handleAnimationEnd);
      mql?.removeEventListener?.("change", onMediaChange);
      observer?.disconnect();
    },
  };
}
