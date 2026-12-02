const ID_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [100_000, 1380585600], // Oct 2013
  [276_840_900, 1483228800], // Jan 2017
  [500_000_000, 1514764800], // Jan 2018
  [767_961_000, 1546300800], // Jan 2019
  [1_090_000_000, 1577836800], // Jan 2020
  [1_600_000_000, 1609459200], // Jan 2021
  [5_100_000_000, 1640995200], // Jan 2022
  [5_800_000_000, 1672531200], // Jan 2023
  [6_900_000_000, 1704067200], // Jan 2024
  [7_800_000_000, 1735689600], // Jan 2025
];

const MONTHS_RU = [
  "янв.",
  "фев.",
  "мар.",
  "апр.",
  "май",
  "июн.",
  "июл.",
  "авг.",
  "сен.",
  "окт.",
  "ноя.",
  "дек.",
];

function formatMonthYear(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  return `${MONTHS_RU[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Piecewise linear estimate of a Telegram user account's registration date
 * based on public monotonic user-ID allocation checkpoints (Nagram ProfileDateHelper style).
 */
export function estimateAccountRegistration(userId: number): string | null {
  if (!Number.isFinite(userId) || userId <= 0) return null;

  const first = ID_ANCHORS[0];
  if (userId <= first[0]) return `до ${formatMonthYear(first[1])}`;

  const last = ID_ANCHORS[ID_ANCHORS.length - 1];
  if (userId >= last[0]) return `после ${formatMonthYear(last[1])}`;

  for (let i = 1; i < ID_ANCHORS.length; i += 1) {
    const [x0, t0] = ID_ANCHORS[i - 1];
    const [x1, t1] = ID_ANCHORS[i];
    if (userId <= x1) {
      const ratio = (userId - x0) / (x1 - x0);
      const estimated = Math.round(t0 + ratio * (t1 - t0));
      return `~${formatMonthYear(estimated)}`;
    }
  }
  return null;
}

export interface PeerIdPair {
  rawId: string;
  botApiId: string | null;
}

/** Splits a user/group/channel ID into raw MTProto ID and Bot API ID (handles both +raw and -100/-negative forms). */
export function extractPeerIdPair(peerId: number, kind: string): PeerIdPair {
  if (!Number.isSafeInteger(peerId) || peerId === 0) {
    return { rawId: String(peerId), botApiId: null };
  }
  if (kind !== "channel" && kind !== "group") {
    return { rawId: String(peerId), botApiId: null };
  }
  if (peerId > 0) {
    return { rawId: String(peerId), botApiId: `-100${peerId}` };
  }
  const absStr = String(Math.abs(peerId));
  const rawId = absStr.startsWith("100") && absStr.length >= 12 ? absStr.slice(3) : absStr;
  return { rawId, botApiId: String(peerId) };
}

/** Returns Bot API `-100<id>` or `-<id>` representation for channels and groups. */
export function formatBotApiId(peerId: number, kind: string): string | null {
  return extractPeerIdPair(peerId, kind).botApiId;
}
