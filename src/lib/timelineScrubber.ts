export type TimelineMarker = {
  ratio: number;
  kind: "pin" | "deleted" | "edited" | "reaction";
  index: number;
  messageId: number;
};

type TimelineMarkerRow = { index: number; messageId: number };
type TimelineMarkerRows = {
  pins: TimelineMarkerRow[];
  deleted: TimelineMarkerRow[];
  edited: TimelineMarkerRow[];
  reactions: TimelineMarkerRow[];
};

export type TimelineItemLike = {
  first: {
    id: number;
    date: number;
    reactions?: readonly unknown[];
    edited?: boolean;
    deleted?: boolean;
  };
  parts?: readonly TimelineItemLike["first"][];
};

// Marker membership changes with the messages or pins, independently of row
// measurements. Keep only indices so this snapshot never retains messages.
export function timelineMarkerRows(
  items: readonly TimelineItemLike[],
  pinnedId: number | null,
  localPinIds: ReadonlySet<number>,
) {
  const pins: TimelineMarkerRow[] = [];
  const deleted: TimelineMarkerRow[] = [];
  const edited: TimelineMarkerRow[] = [];
  const reactions: TimelineMarkerRow[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const parts = item.parts?.length ? item.parts : [item.first];
    for (const message of parts) {
      if (message.id === pinnedId || localPinIds.has(message.id)) pins.push({ index: i, messageId: message.id });
      if (message.deleted) deleted.push({ index: i, messageId: message.id });
      if (message.edited) edited.push({ index: i, messageId: message.id });
      if (message.reactions?.length) reactions.push({ index: i, messageId: message.id });
    }
  }
  return { pins, deleted, edited, reactions };
}

export function projectTimelineMarkers(
  items: readonly TimelineItemLike[],
  rows: TimelineMarkerRows,
  maxMarkers = 32,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarker[] {
  const n = items.length;
  if (n === 0 || maxMarkers <= 0) return [];
  const useHeights = Boolean(
    cumHeights && cumHeights.length >= n && Number.isFinite(totalHeight) && totalHeight! > 0,
  );
  const out: TimelineMarker[] = [];
  const accept = (markerRows: TimelineMarkerRow[], kind: TimelineMarker["kind"]) => {
    for (const row of markerRows) {
      if (out.length >= maxMarkers) break;
      const index = row.index;
      if (!Number.isInteger(index) || index < 0 || index >= n) continue;
      let ratio = useHeights
        ? Math.min(1, Math.max(0, (cumHeights![index] ?? 0) / totalHeight!))
        : n <= 1 ? 1 : index / (n - 1);
      // Keep markers from every category distinct. Pins get first choice, then
      // retained deletes, edits, and reactions fill the gaps in that order.
      // Checking the small accepted set is bounded by maxMarkers (32 in the UI).
      const collision = out.find((marker) => Math.abs(marker.ratio - ratio) < 0.018);
      if (collision) {
        // A message may have several marker categories; keep its highest
        // priority marker only. Album siblings have distinct IDs, so stack
        // them at a slight offset to preserve exact-message targets.
        if (out.some((marker) => marker.index === index && marker.messageId === row.messageId)) continue;
        if (!out.some((marker) => marker.index === index)) continue;
        const direction = ratio <= 0.5 ? 1 : -1;
        let placed = false;
        for (let step = 1; step <= 7; step++) {
          const candidate = Math.min(1, Math.max(0, ratio + direction * 0.024 * step));
          if (out.every((marker) => Math.abs(marker.ratio - candidate) >= 0.018)) {
            ratio = candidate;
            placed = true;
            break;
          }
        }
        if (!placed) continue;
      }
      out.push({ ratio, kind, index, messageId: row.messageId });
    }
  };
  accept(rows.pins, "pin");
  accept(rows.deleted, "deleted");
  accept(rows.edited, "edited");
  accept(rows.reactions, "reaction");
  return out.sort((a, b) => a.ratio - b.ratio || a.index - b.index);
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
