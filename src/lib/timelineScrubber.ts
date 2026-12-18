export type TimelineMarker = {
  ratio: number;
  kind: "pin" | "reaction";
  index: number;
  messageId: number;
};

export type TimelineItemLike = {
  first: {
    id: number;
    date: number;
    reactions?: readonly unknown[];
  };
};

// Marker membership changes with the messages or pins, independently of row
// measurements. Keep only indices so this snapshot never retains messages.
export function timelineMarkerRows(
  items: readonly TimelineItemLike[],
  pinnedId: number | null,
  localPinIds: ReadonlySet<number>,
) {
  const pins: number[] = [];
  const reactions: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const msg = items[i].first;
    if (msg.id === pinnedId || localPinIds.has(msg.id)) pins.push(i);
    else if (msg.reactions?.length) reactions.push(i);
  }
  return { pins, reactions };
}

export function projectTimelineMarkers(
  items: readonly TimelineItemLike[],
  rows: ReturnType<typeof timelineMarkerRows>,
  maxMarkers = 32,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarker[] {
  const n = items.length;
  if (n === 0 || maxMarkers <= 0) return [];
  const useHeights = Boolean(
    cumHeights && cumHeights.length >= n && typeof totalHeight === "number" && totalHeight > 0,
  );
  const out: TimelineMarker[] = [];
  const accept = (indices: number[], kind: TimelineMarker["kind"]) => {
    let lastRatio = -1;
    for (const index of indices) {
      if (out.length >= maxMarkers) break;
      const ratio = useHeights
        ? Math.min(1, Math.max(0, (cumHeights![index] ?? 0) / totalHeight!))
        : n <= 1 ? 1 : index / (n - 1);
      // Both the row indices and cumulative heights are in ascending order.
      if (ratio - lastRatio < 0.018) continue;
      out.push({ ratio, kind, index, messageId: items[index].first.id });
      lastRatio = ratio;
    }
  };
  accept(rows.pins, "pin");
  accept(rows.reactions, "reaction");
  return out;
}

export function buildTimelineMarkers(
  items: readonly TimelineItemLike[],
  pinnedId: number | null,
  localPinIds: ReadonlySet<number>,
  maxMarkers = 32,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarker[] {
  if (maxMarkers <= 0) return [];
  return projectTimelineMarkers(items, timelineMarkerRows(items, pinnedId, localPinIds), maxMarkers, cumHeights, totalHeight);
}

export function ratioToItemIndex(
  ratio: number,
  count: number,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): number {
  if (count <= 1) return 0;
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 1;
  if (cumHeights && cumHeights.length >= count && typeof totalHeight === "number" && totalHeight > 0) {
    const targetY = clamped * totalHeight;
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if ((cumHeights[mid] ?? 0) <= targetY) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  return Math.min(count - 1, Math.max(0, Math.round(clamped * (count - 1))));
}

const scrubberDateFmt = new Intl.DateTimeFormat("ru", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

export function formatScrubberDate(unixSec: number): string {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return "";
  const ms = unixSec * 1000;
  const d = new Date(ms);
  if (!Number.isFinite(ms) || Number.isNaN(d.getTime())) return "";
  return scrubberDateFmt.format(d);
}
