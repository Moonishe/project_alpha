export type TimelineMarkerKind = "deleted" | "edited" | "pin" | "reaction";

// A retained deletion is red even if it was also edited or pinned; an edit
// is yellow even if it carries reactions. Keep all other annotations in the
// accessible label instead of creating several competing targets for one ID.
export type TimelineMarkerRow = {
  index: number;
  messageId: number;
  date: number;
  kind: TimelineMarkerKind;
  kinds: readonly TimelineMarkerKind[];
};

export type TimelineMarker = TimelineMarkerRow & { ratio: number };
export type TimelineMarkerGroup = {
  ratio: number;
  kind: TimelineMarkerKind;
  kinds: TimelineMarkerKind[];
  markers: TimelineMarker[];
};

const KINDS: readonly TimelineMarkerKind[] = ["deleted", "edited", "pin", "reaction"];
export const TIMELINE_MARKER_TARGET_PX = 28;
export const TIMELINE_RAIL_INSET_PX = TIMELINE_MARKER_TARGET_PX / 2;

/** Shared endpoints for the track, thumb and marker projections. */
export function timelineRailGeometry(top: number, height: number) {
  const size = Number.isFinite(height) ? Math.max(0, height) : 0;
  const inset = Math.min(TIMELINE_RAIL_INSET_PX, size / 4);
  return { start: top + inset, travel: size - 2 * inset };
}

export function timelinePointerRatio(clientY: number, geometry: ReturnType<typeof timelineRailGeometry>, offset = 0) {
  if (geometry.travel <= 0 || !Number.isFinite(clientY)) return 1;
  return Math.min(1, Math.max(0, (clientY - geometry.start - offset) / geometry.travel));
}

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

// Membership changes with the messages/pins, independently of row sizes.
// Retain only primitive metadata, never whole messages or media objects.
export function timelineMarkerRows(
  items: readonly TimelineItemLike[],
  pinnedId: number | null,
  localPinIds: ReadonlySet<number>,
): TimelineMarkerRow[] {
  const rows: TimelineMarkerRow[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const parts = item.parts?.length ? item.parts : [item.first];
    for (const message of parts) {
      const kinds: TimelineMarkerKind[] = [];
      if (message.deleted) kinds.push("deleted");
      if (message.edited) kinds.push("edited");
      if (message.id === pinnedId || localPinIds.has(message.id)) kinds.push("pin");
      if (message.reactions?.length) kinds.push("reaction");
      if (kinds.length) rows.push({ index, messageId: message.id, date: message.date, kind: kinds[0], kinds });
    }
  }
  return rows;
}

function markerRatio(
  index: number, count: number, cumHeights?: ArrayLike<number>, totalHeight?: number,
): number {
  if (cumHeights && cumHeights.length >= count && Number.isFinite(totalHeight) && totalHeight! > 0) {
    const offset = cumHeights[index];
    if (Number.isFinite(offset)) return Math.min(1, Math.max(0, offset / totalHeight!));
  }
  return count <= 1 ? 1 : index / (count - 1);
}

export function projectTimelineMarkers(
  items: readonly TimelineItemLike[],
  rows: readonly TimelineMarkerRow[],
  maxMarkers = 32,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarker[] {
  const n = items.length;
  if (!n || maxMarkers <= 0) return [];
  const out: TimelineMarker[] = [];
  for (const kind of KINDS) {
    for (const row of rows) {
      if (out.length >= maxMarkers) break;
      if (row.kind !== kind || !Number.isInteger(row.index) || row.index < 0 || row.index >= n) continue;
      out.push({ ...row, ratio: markerRatio(row.index, n, cumHeights, totalHeight) });
    }
    if (out.length >= maxMarkers) break;
  }
  return out.sort((a, b) => a.ratio - b.ratio || a.index - b.index || a.messageId - b.messageId);
}

/** A short rail cannot fit all markers as independent 28px hit targets.
 * Cluster only occupied intervals, retaining every exact message in the group.
 * The rendering has at most 32 marker buttons regardless of message count;
 * no annotation is discarded as a result of a small viewport or an album. */
export function projectTimelineMarkerGroups(
  items: readonly TimelineItemLike[],
  rows: readonly TimelineMarkerRow[],
  railHeight: number,
  cumHeights?: ArrayLike<number>,
  totalHeight?: number,
): TimelineMarkerGroup[] {
  if (!items.length || !rows.length) return [];
  const usable = timelineRailGeometry(0, railHeight > 0 ? railHeight : 600).travel;
  const minGap = usable > 0 ? Math.max(TIMELINE_MARKER_TARGET_PX / usable, 1 / 31) : Infinity;
  const groups: TimelineMarkerGroup[] = [];
  for (const row of rows) {
    if (!Number.isInteger(row.index) || row.index < 0 || row.index >= items.length) continue;
    const ratio = markerRatio(row.index, items.length, cumHeights, totalHeight);
    const marker: TimelineMarker = { ...row, ratio };
    const previous = groups.at(-1);
    if (previous && ratio - previous.ratio < minGap - 1e-8) {
      previous.markers.push(marker);
      for (const kind of marker.kinds) if (!previous.kinds.includes(kind)) previous.kinds.push(kind);
      if (KINDS.indexOf(marker.kind) < KINDS.indexOf(previous.kind)) previous.kind = marker.kind;
    } else {
      groups.push({ ratio, kind: marker.kind, kinds: [...marker.kinds], markers: [marker] });
    }
  }
  return groups;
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
  if (cumHeights && cumHeights.length >= count && typeof totalHeight === "number" && Number.isFinite(totalHeight) && totalHeight > 0) {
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
