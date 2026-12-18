export type HoldDescriptionRect = {
  left: number;
  top: number;
  width: number;
  height: number;
  bottom: number;
  right: number;
};

export type HoldDescriptionPointer = {
  x: number;
  y: number;
};

export type HoldDescriptionPayload = {
  title?: string;
  text: string;
  rect: HoldDescriptionRect;
  pointer?: HoldDescriptionPointer;
};

export type HoldPopoverLayout = {
  left: number;
  top: number;
  maxW: number;
  maxH: number;
  placement: "below" | "above";
};

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  if (hi <= lo) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes viewport-safe fixed coordinates for a hold-description popover.
 * Anchors near the user's cursor on wide/tall elements, flips above/below based on
 * actual measured height (with a text-length pre-paint estimate), and strictly clamps
 * within the viewport margins so popovers never clip offscreen or under modals.
 */
export function computeHoldPopoverLayout(
  item: HoldDescriptionPayload,
  measuredW: number,
  measuredH: number,
  viewportW: number,
  viewportH: number,
): HoldPopoverLayout {
  const vw = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1024;
  const vh = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 768;
  const margin = Math.min(12, Math.max(4, Math.floor(Math.min(vw, vh) * 0.08)));
  const gap = 10;
  const maxW = Math.min(340, Math.max(1, vw - margin * 2));
  const maxH = Math.max(1, vh - margin * 2);

  const charsPerLine = Math.max(22, Math.floor((maxW - 28) / 7.1));
  const estBodyLines = Math.max(1, Math.ceil((item.text?.length ?? 0) / charsPerLine));
  const estTitleLines = item.title ? Math.max(1, Math.ceil(item.title.length / Math.max(16, charsPerLine - 6))) : 0;
  const estH = Math.min(maxH, Math.max(84, 34 + estTitleLines * 20 + estBodyLines * 19));

  const popW = Number.isFinite(measuredW) && measuredW > 0 ? Math.min(maxW, Math.ceil(measuredW)) : maxW;
  const popH = Number.isFinite(measuredH) && measuredH > 0 ? Math.min(maxH, Math.ceil(measuredH)) : estH;

  const hasPointer =
    item.pointer !== undefined &&
    Number.isFinite(item.pointer.x) &&
    Number.isFinite(item.pointer.y) &&
    (item.pointer.x > 0 || item.pointer.y > 0);
  const px = hasPointer ? clampNum(item.pointer!.x, margin, vw - margin) : 0;
  const py = hasPointer ? clampNum(item.pointer!.y, margin, vh - margin) : 0;

  const hasRect =
    Number.isFinite(item.rect.width) &&
    Number.isFinite(item.rect.height) &&
    (item.rect.width > 0 || item.rect.height > 0);

  if (!hasRect) {
    const rawLeft = hasPointer ? px - popW * 0.42 : (vw - popW) * 0.5;
    const rawTop = hasPointer ? py + gap : vh * 0.32;
    const left = clampNum(rawLeft, margin, vw - popW - margin);
    const placement: "below" | "above" = rawTop + popH <= vh - margin ? "below" : "above";
    const top =
      placement === "below"
        ? clampNum(rawTop, margin, vh - popH - margin)
        : clampNum(hasPointer ? py - gap - popH : rawTop, margin, vh - popH - margin);
    return {
      left: Math.round(left),
      top: Math.round(top),
      maxW: Math.round(maxW),
      maxH: Math.round(maxH),
      placement,
    };
  }

  // Intersect partially scrolled elements with the visible viewport.
  const visLeft = clampNum(item.rect.left, 0, vw);
  const visRight = clampNum(item.rect.right, visLeft, vw);
  const visTop = clampNum(item.rect.top, 0, vh);
  const visBottom = clampNum(item.rect.bottom, visTop, vh);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;

  // Horizontally: follow cursor on wide setting rows so the card appears right where the user pressed.
  let rawLeft: number;
  if (hasPointer && visW > popW + 24) {
    const cursorLeft = px - popW * 0.4;
    const rowMin = Math.max(margin, visLeft);
    const rowMax = Math.min(vw - popW - margin, visRight - popW);
    rawLeft = rowMax >= rowMin ? clampNum(cursorLeft, rowMin, rowMax) : cursorLeft;
  } else if (visW > 0) {
    rawLeft = visLeft + (visW - popW) * 0.5;
  } else {
    rawLeft = item.rect.left;
  }
  const left = clampNum(rawLeft, margin, vw - popW - margin);

  // Vertically: anchor around cursor on tall container blocks so popover never jumps far away.
  const anchorTop = hasPointer && visH > 140 ? Math.max(visTop, py - 18) : visTop;
  const anchorBottom = hasPointer && visH > 140 ? Math.min(visBottom, py + 18) : visBottom;

  const spaceBelow = vh - margin - (anchorBottom + gap);
  const spaceAbove = anchorTop - gap - margin;
  let placement: "below" | "above";
  if (spaceBelow >= popH) {
    placement = "below";
  } else if (spaceAbove >= popH) {
    placement = "above";
  } else {
    placement = spaceAbove > spaceBelow ? "above" : "below";
  }

  const rawTop = placement === "below" ? anchorBottom + gap : anchorTop - gap - popH;
  const top = clampNum(rawTop, margin, vh - popH - margin);

  return {
    left: Math.round(left),
    top: Math.round(top),
    maxW: Math.round(maxW),
    maxH: Math.round(maxH),
    placement,
  };
}

class HoldDescriptionStore {
  current = $state<HoldDescriptionPayload | null>(null);
}

export const holdDescriptionState = new HoldDescriptionStore();

export function showHoldDescription(payload: HoldDescriptionPayload): void {
  holdDescriptionState.current = payload;
}

export function closeHoldDescription(): void {
  holdDescriptionState.current = null;
}
