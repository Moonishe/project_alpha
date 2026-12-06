export type IdRange = [number, number];

type SerializedDedupV2 = {
  v: 2;
  ranges: IdRange[];
};

function normalizeId(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function mergeRanges(rawRanges: IdRange[]): IdRange[] {
  if (rawRanges.length === 0) return [];
  const valid: IdRange[] = [];
  for (const r of rawRanges) {
    const start = normalizeId(r[0]);
    const end = normalizeId(r[1]);
    if (start === null || end === null) continue;
    valid.push(start <= end ? [start, end] : [end, start]);
  }
  if (valid.length === 0) return [];
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: IdRange[] = [valid[0]];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 1) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

/**
 * Durable, range-compressed set of copied message IDs.
 * Contiguous histories of any length collapse into a single `[start, end]` interval,
 * avoiding ring-buffer eviction on long chats while keeping localStorage tiny.
 */
export class MirrorDedupStore {
  private ranges: IdRange[];

  constructor(ranges: IdRange[] = []) {
    this.ranges = mergeRanges(ranges);
  }

  static parse(raw: string | null | undefined): MirrorDedupStore {
    if (!raw) return new MirrorDedupStore();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        // Legacy v1 format: flat array of message IDs.
        const ranges: IdRange[] = [];
        for (const item of parsed) {
          const id = normalizeId(item);
          if (id !== null) ranges.push([id, id]);
        }
        return new MirrorDedupStore(ranges);
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed as { v?: unknown }).v === 2 &&
        Array.isArray((parsed as { ranges?: unknown }).ranges)
      ) {
        const rawRanges = (parsed as { ranges: unknown[] }).ranges;
        const ranges: IdRange[] = [];
        for (const entry of rawRanges) {
          if (Array.isArray(entry) && entry.length === 2) {
            const a = normalizeId(entry[0]);
            const b = normalizeId(entry[1]);
            if (a !== null && b !== null) {
              ranges.push(a <= b ? [a, b] : [b, a]);
            }
          }
        }
        return new MirrorDedupStore(ranges);
      }
    } catch {
      // Corrupt entry fails safe to empty store.
    }
    return new MirrorDedupStore();
  }

  has(id: number): boolean {
    if (!Number.isInteger(id) || id <= 0 || this.ranges.length === 0) return false;
    let lo = 0;
    let hi = this.ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const [start, end] = this.ranges[mid];
      if (id < start) {
        hi = mid - 1;
      } else if (id > end) {
        lo = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  }

  add(id: number): void {
    const valid = normalizeId(id);
    if (valid === null) return;
    if (this.has(valid)) return;
    this.ranges = mergeRanges([...this.ranges, [valid, valid]]);
  }

  addMany(ids: Iterable<number>): void {
    const additions: IdRange[] = [];
    for (const id of ids) {
      const valid = normalizeId(id);
      if (valid !== null) additions.push([valid, valid]);
    }
    if (additions.length === 0) return;
    this.ranges = mergeRanges([...this.ranges, ...additions]);
  }

  get size(): number {
    let total = 0;
    for (const [start, end] of this.ranges) {
      total += end - start + 1;
    }
    return total;
  }

  getRanges(): IdRange[] {
    return this.ranges.map(([a, b]) => [a, b]);
  }

  serialize(): string {
    const payload: SerializedDedupV2 = { v: 2, ranges: this.ranges };
    return JSON.stringify(payload);
  }
}
