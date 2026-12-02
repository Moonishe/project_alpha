import { describe, expect, it } from "vitest";
import { hiddenByBlockList, latestBlockedPeers } from "../moderation";

describe("blocked peer visibility", () => {
  const blocked = new Set([10]);
  const message = { peerId: -120, senderId: 15, outgoing: false, replyToId: 7 };
  const quoted = { senderId: 10, outgoing: false };

  it("keeps own messages and only hides incoming one-hop replies once the quote resolves", () => {
    expect(hiddenByBlockList({ ...message, senderId: 10 }, blocked, false)).toBe(true);
    expect(hiddenByBlockList(message, blocked, true)).toBe(false);
    expect(hiddenByBlockList(message, blocked, true, quoted)).toBe(true);
    expect(hiddenByBlockList(message, blocked, false, quoted)).toBe(false);
    expect(hiddenByBlockList({ ...message, outgoing: true }, blocked, true, quoted)).toBe(false);
    expect(hiddenByBlockList(message, blocked, true, { ...quoted, outgoing: true })).toBe(false);
    expect(hiddenByBlockList({ ...message, replyToId: null }, blocked, true, quoted)).toBe(false);
  });

  it("uses a private peer when Telegram omitted the incoming sender", () => {
    expect(hiddenByBlockList({ ...message, peerId: 10, senderId: null }, blocked, false)).toBe(true);
    expect(hiddenByBlockList({ ...message, peerId: -120, senderId: null }, new Set([-120]), false)).toBe(false);
  });

  it("prevents a stale in-flight snapshot from reviving removed peers", () => {
    const recent = { revision: 3, peers: [], ready: true };
    expect(latestBlockedPeers(recent, { revision: 2, peers: [10], ready: true })).toBe(recent);
    expect(latestBlockedPeers(recent, { revision: 4, peers: [12], ready: true }).peers).toEqual([12]);
  });
});
