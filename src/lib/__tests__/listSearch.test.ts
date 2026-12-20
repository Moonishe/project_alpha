import { describe, expect, it } from "vitest";
import type { SearchGlobalPage } from "../ipc";
import { mergeGlobalSearchHits, visibleSearchMessages } from "../listSearch";
import { makeMessage, makePeer } from "../test-setup/fixtures";

describe("listSearch global pagination helpers", () => {
  it("deduplicates by peerId + messageId while keeping same ids across different peers", () => {
    const first = [
      { message: makeMessage(10, { peerId: 1, text: "peer 1 msg 10" }), peer: makePeer({ title: "One" }) },
      { message: makeMessage(10, { peerId: 2, text: "peer 2 msg 10" }), peer: makePeer({ title: "Two" }) },
    ];
    const second = [
      { message: makeMessage(10, { peerId: 1, text: "dup peer 1 msg 10" }), peer: makePeer({ title: "One" }) },
      { message: makeMessage(11, { peerId: 2, text: "peer 2 msg 11" }), peer: makePeer({ title: "Two" }) },
      { message: makeMessage(11, { peerId: 2, text: "dup peer 2 msg 11" }), peer: makePeer({ title: "Two" }) },
    ];

    const merged = mergeGlobalSearchHits(first, second);
    expect(merged.map((hit) => `${hit.message.peerId}:${hit.message.id}`)).toEqual(["1:10", "2:10", "2:11"]);
    expect(merged[0].message.text).toBe("peer 1 msg 10");
  });

  it("consumes a serialized Rust SearchGlobalPage JSON object", () => {
    const serialized = JSON.stringify({
      messages: [
        { message: makeMessage(7, { peerId: 42, text: "rust page hit" }), peer: makePeer({ title: "Rust Chat" }) },
      ],
      nextCursor: "s1",
      hasMore: true,
    } satisfies SearchGlobalPage);

    const parsed = JSON.parse(serialized) as SearchGlobalPage;
    expect(Array.isArray(parsed)).toBe(false);
    expect(parsed.nextCursor).toBe("s1");
    expect(parsed.hasMore).toBe(true);

    const visible = visibleSearchMessages(parsed.messages, null, null);
    expect(visible).toHaveLength(1);
    expect(visible[0].hit.message.text).toBe("rust page hit");
    expect(visible[0].redact).toBe(false);
  });
});
