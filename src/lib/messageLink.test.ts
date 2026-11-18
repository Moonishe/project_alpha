import { describe, expect, it } from "vitest";
import { canonicalMessageLink, type Entity } from "./ipc";

function part(text: string, entities: Entity[]) {
  return { text, entities };
}

describe("canonical message menu links", () => {
  it("recovers a username mention hidden behind href=#", () => {
    expect(canonicalMessageLink([
      part("hello @alice", [{ kind: "mention", offset: 6, length: 6 }]),
    ], "@alice", "#")).toEqual({
      kind: "mention",
      username: "alice",
      url: "https://t.me/alice",
    });
  });

  it("recovers a mentionName user id from the matching entity", () => {
    expect(canonicalMessageLink([
      part("hello Alice", [{ kind: "mentionName", offset: 6, length: 5, target: "12345" }]),
    ], "Alice", "#")).toEqual({
      kind: "mentionId",
      id: 12345,
      url: "tg://user?id=12345",
    });
  });

  it("returns an unresolved null instead of copying # for an unknown anchor", () => {
    expect(canonicalMessageLink([part("plain", [])], "plain", "#")).toBeNull();
  });

  it("keeps a real external href unchanged", () => {
    expect(canonicalMessageLink([], "site", "https://example.com/a")).toEqual({
      kind: "url",
      url: "https://example.com/a",
    });
  });
});
