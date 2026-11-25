import { describe, expect, it } from "vitest";
import { mergeMessagePins } from "./messagePins";

describe("mergeMessagePins", () => {
  it("returns empty array when both inputs are empty", () => {
    expect(mergeMessagePins([], [], true)).toEqual([]);
    expect(mergeMessagePins([], [], false)).toEqual([]);
  });

  it("places local pins first in input order followed by remaining server pins", () => {
    expect(mergeMessagePins([30, 10], [40, 20], true)).toEqual([
      { messageId: 30, local: true, server: false },
      { messageId: 10, local: true, server: false },
      { messageId: 40, local: false, server: true },
      { messageId: 20, local: false, server: true },
    ]);
  });

  it("deduplicates overlapping IDs and marks both local and server as true", () => {
    expect(mergeMessagePins([5, 3, 5], [9, 3, 1, 9], true)).toEqual([
      { messageId: 5, local: true, server: false },
      { messageId: 3, local: true, server: true },
      { messageId: 9, local: false, server: true },
      { messageId: 1, local: false, server: true },
    ]);
  });

  it("marks local-only entries as unknown when serverComplete is false and false when true", () => {
    expect(mergeMessagePins([12, 7], [7], false)).toEqual([
      { messageId: 12, local: true, server: "unknown" },
      { messageId: 7, local: true, server: true },
    ]);

    expect(mergeMessagePins([12, 7], [7], true)).toEqual([
      { messageId: 12, local: true, server: false },
      { messageId: 7, local: true, server: true },
    ]);
  });
});
