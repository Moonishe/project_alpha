import { describe, expect, it } from "vitest";
import { extractImageDominantHex, fallbackPeerTint, PEER_TINTS } from "../peerTint";

describe("peerTint", () => {
  it("picks deterministic palette tint from peerId", () => {
    expect(PEER_TINTS.length).toBe(7);
    expect(fallbackPeerTint(0)).toBe(PEER_TINTS[0]);
    expect(fallbackPeerTint(-14)).toBe(PEER_TINTS[0]);
    expect(fallbackPeerTint(8)).toBe(PEER_TINTS[1]);
  });

  it("falls back cleanly when extraction cannot run", async () => {
    expect(await extractImageDominantHex("", "#65aadd")).toBe("#65aadd");
  });
});
