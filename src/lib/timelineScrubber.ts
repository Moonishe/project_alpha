export type TimelineMarker = {
  ratio: number;
  kind: "pin" | "reaction";
  index: number;
  messageId: number;
};

type TimelineItemLike = {
  first: {
    id: number;
    date: number;
    reactions?: readonly unknown[];
  };
};

export function buildTimelineMarkers(
  items: readonly TimelineItemLike[],
  pinnedId: number | null,
  localPinIds: ReadonlySet<number>,
  maxMarkers = 32,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarker[] {
  const n = items.length;
  if (n === 0 || maxMarkers <= 0) return [];
  const useHeights = Boolean(
    cumHeights && cumHeights.length >= n && typeof totalHeight === "number" && totalHeight > 0,
  );
  const pins: TimelineMarker[] = [];
  const reactions: TimelineMarker[] = [];

  for (let i = 0; i < n; i++) {
    const msg = items[i].first;
    const ratio = useHeights
      ? Math.min(1, Math.max(0, (cumHeights![i] ?? 0) / totalHeight!))
      : n <= 1
        ? 1
        : i / (n - 1);
    if ((pinnedId !== null && msg.id === pinnedId) || localPinIds.has(msg.id)) {
      pins.push({ ratio, kind: "pin", index: i, messageId: msg.id });
    } else if (msg.reactions && msg.reactions.length > 0) {
      reactions.push({ ratio, kind: "reaction", index: i, messageId: msg.id });
    }
  }

  const out: TimelineMarker[] = [];
  const accept = (list: TimelineMarker[]) => {
    let lastRatio = -1;
    for (const m of list) {
      if (out.length >= maxMarkers) break;
      if (lastRatio >= 0 && Math.abs(m.ratio - lastRatio) < 0.018) continue;
      if (out.some((existing) => existing.kind === m.kind && Math.abs(existing.ratio - m.ratio) < 0.018)) {
        continue;
      }
      out.push(m);
      lastRatio = m.ratio;
    }
  };
  accept(pins);
  accept(reactions);
  return out;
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
