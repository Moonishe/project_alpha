import { describe, expect, it, vi } from "vitest";
import { ChatRenderCache } from "./ChatRenderCache";
import { makeMessage } from "../../lib/test-setup/fixtures";

describe("per-pane render cache", () => {
  it("reuses album aggregates and invalidates an edited member without relying on album IDs", () => {
    const cache = new ChatRenderCache();
    const first = makeMessage(1, { reactions: [{ emoji: "❤", count: 2, mine: false, recent: [{ peerId: 9, date: 1 }] }] });
    const second = makeMessage(2, { reactions: [{ emoji: "❤", count: 1, mine: true, recent: [{ peerId: 9, date: 3 }] }] });
    const before = cache.aggregateReactions([first, second]);
    expect(cache.aggregateReactions([first, second])).toBe(before);
    expect(before.list).toEqual([{ emoji: "❤", count: 3, mine: true, recent: [{ peerId: 9, date: 3 }] }]);
    expect(before.targetByEmoji.get("❤")).toBe(second);
    const changed = { ...second, reactions: [] };
    const after = cache.aggregateReactions([first, changed]);
    expect(after).not.toBe(before);
    expect(after.list[0].count).toBe(2);
    expect(after.targetByEmoji.get("❤")).toBe(first);
    expect(cache.aggregateReactions([first]).list[0].count).toBe(2);
  });

  it("invalidates detection when whitelist contents or message text changes", () => {
    const cache = new ChatRenderCache();
    const dialog = { id: 7, kind: "channel" };
    const config = { adBlockEnabled: true, adBlockKeywords: "promoted", adBlockWhitelist: [] as number[] };
    const message = makeMessage(1, { text: "promoted" });
    const detected = cache.ad(message, dialog, config);
    expect(detected.isAd).toBe(true);
    expect(cache.ad(message, dialog, config)).toBe(detected);
    config.adBlockWhitelist.push(7);
    expect(cache.ad(message, dialog, config).isAd).toBe(false);
    config.adBlockWhitelist.length = 0;
    expect(cache.ad({ ...message, text: "a normal message" }, dialog, config).isAd).toBe(false);
  });

  it("does not serialize ad settings on a cache hit", () => {
    const cache = new ChatRenderCache();
    const dialog = { id: 7, kind: "channel" };
    const config = { adBlockEnabled: true, adBlockKeywords: "promoted", adBlockWhitelist: [] as number[] };
    const message = makeMessage(1, { text: "promoted" });
    const result = cache.ad(message, dialog, config);
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      expect(cache.ad(message, dialog, config)).toBe(result);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it("bounds retained entries and releases all references on pane reset", () => {
    const cache = new ChatRenderCache(2);
    const first = makeMessage(1, { reactions: [{ emoji: "x", count: 1, mine: false }] });
    const saved = cache.aggregateReactions([first]);
    cache.aggregateReactions([makeMessage(2)]);
    cache.aggregateReactions([makeMessage(3)]);
    expect(cache.size).toBe(2);
    expect(cache.aggregateReactions([first])).not.toBe(saved);
    const otherPane = new ChatRenderCache();
    expect(otherPane.aggregateReactions([first])).not.toBe(cache.aggregateReactions([first]));
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("retains unchanged timeline item identities while replacing edited messages", () => {
    const cache = new ChatRenderCache();
    const messages = [makeMessage(1), makeMessage(2)];
    const first = cache.groups(messages, false, true);
    const next = cache.groups([...messages], false, true);
    expect(next[0]).toBe(first[0]);
    expect(next[1]).toBe(first[1]);
    const edited = cache.groups([messages[0], { ...messages[1], text: "edited" }], false, true);
    expect(edited[0]).toBe(first[0]);
    expect(edited[1]).not.toBe(first[1]);
  });
});
