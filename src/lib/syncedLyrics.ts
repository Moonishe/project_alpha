export interface LyricLine {
  timeSec: number;
  text: string;
}

export interface ParsedSyncedLyrics {
  lines: LyricLine[];
  offsetMs: number;
}

export interface TrackLyricsEntry {
  key: string;
  synced: LyricLine[];
  plain: string;
  status: "loaded" | "empty" | "error";
  error: string;
  fetchedAt: number;
}

const TIMESTAMP_TAG_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_TAG_RE = /^\[offset\s*:\s*([+-]?\d+)\s*\]$/i;
const META_TAG_RE = /^\[(?:ar|ti|al|by|length|re|ve|la|id|au|tool|version)\s*:.*\]$/i;

const MAX_CACHE_ENTRIES = 64;

export function lyricsTrackKey(artist: string, title: string): string {
  return `${artist.trim().toLowerCase()}::${title.trim().toLowerCase()}`;
}

export function formatLyricTimestamp(timeSec: number): string {
  const safe = Number.isFinite(timeSec) ? Math.max(0, Math.floor(timeSec)) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function fractionToSeconds(raw: string | undefined): number {
  if (!raw) return 0;
  if (raw.length === 1) return Number(raw) / 10;
  if (raw.length === 2) return Number(raw) / 100;
  return Number(raw.slice(0, 3)) / 1000;
}

/**
 * Parse LRC formatted lyrics with support for `[mm:ss]`, `[mm:ss.xx]`,
 * `[mm:ss.xxx]`, multiple timestamps per line, `[offset:±ms]`, and metadata
 * tag skipping. Returns chronologically sorted lines with offset applied.
 */
export function parseSyncedLyricsDetailed(raw: string | null | undefined): ParsedSyncedLyrics {
  if (typeof raw !== "string" || !raw.trim()) return { lines: [], offsetMs: 0 };

  const rawLines = raw.split(/\r?\n/);
  let offsetMs = 0;
  let offsetSeen = false;

  const staged: Array<{ timeSec: number; text: string; order: number }> = [];
  let order = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (!offsetSeen) {
      const offsetMatch = trimmed.match(OFFSET_TAG_RE);
      if (offsetMatch) {
        const parsed = Number.parseInt(offsetMatch[1], 10);
        if (Number.isFinite(parsed)) {
          offsetMs = parsed;
          offsetSeen = true;
        }
        continue;
      }
    }

    if (META_TAG_RE.test(trimmed)) continue;

    TIMESTAMP_TAG_RE.lastIndex = 0;
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = TIMESTAMP_TAG_RE.exec(trimmed)) !== null) {
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) continue;
      timestamps.push(mins * 60 + secs + fractionToSeconds(match[3]));
    }

    if (timestamps.length === 0) continue;

    const text = trimmed.replace(TIMESTAMP_TAG_RE, "").trim();
    if (!text) continue;

    for (const ts of timestamps) {
      staged.push({ timeSec: ts, text, order: order++ });
    }
  }

  if (staged.length === 0) return { lines: [], offsetMs };

  // LRC convention: positive offset shifts lyrics earlier (subtract from raw time).
  const offsetSec = offsetMs / 1000;
  const lines = staged
    .map((entry) => ({
      timeSec: Math.max(0, Math.round((entry.timeSec - offsetSec) * 1000) / 1000),
      text: entry.text,
      order: entry.order,
    }))
    .sort((a, b) => (a.timeSec !== b.timeSec ? a.timeSec - b.timeSec : a.order - b.order))
    .map(({ timeSec, text }) => ({ timeSec, text }));

  return { lines, offsetMs };
}

export function parseSyncedLyrics(raw: string | null | undefined): LyricLine[] {
  return parseSyncedLyricsDetailed(raw).lines;
}

/**
 * Binary search returning the index of the active lyric line for `currentTimeSec`,
 * or `-1` before the first timestamp (or for empty/invalid inputs).
 */
export function findActiveLyricIndex(lines: readonly LyricLine[], currentTimeSec: number): number {
  if (!lines.length || !Number.isFinite(currentTimeSec)) return -1;
  if (currentTimeSec < lines[0].timeSec) return -1;

  let lo = 0;
  let hi = lines.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeSec <= currentTimeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

type Listener = () => void;

function createSyncedLyricsStore() {
  const entries = new Map<string, TrackLyricsEntry>();
  const listeners = new Set<Listener>();

  function emit() {
    for (const listener of listeners) listener();
  }

  return {
    get(key: string): TrackLyricsEntry | undefined {
      const hit = entries.get(key);
      if (!hit) return undefined;
      // Refresh insertion order for simple LRU eviction.
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(entry: TrackLyricsEntry): void {
      if (entries.has(entry.key)) entries.delete(entry.key);
      entries.set(entry.key, entry);
      while (entries.size > MAX_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      emit();
    },
    delete(key: string): void {
      if (entries.delete(key)) emit();
    },
    clear(): void {
      if (entries.size === 0) return;
      entries.clear();
      emit();
    },
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get size(): number {
      return entries.size;
    },
  };
}

/** Shared in-memory lyrics cache for FullAudioPlayerModal and mini-player. */
export const syncedLyricsStore = createSyncedLyricsStore();
