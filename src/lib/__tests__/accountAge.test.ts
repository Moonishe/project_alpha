import { describe, expect, it } from "vitest";
import { estimateAccountRegistration, extractPeerIdPair, formatBotApiId } from "../accountAge";

describe("accountAge and Bot API ID helpers", () => {
  it("estimates boundary and interpolated account registration dates", () => {
    expect(estimateAccountRegistration(0)).toBeNull();
    expect(estimateAccountRegistration(-100)).toBeNull();
    expect(estimateAccountRegistration(50_000)).toBe("до окт. 2013");
    expect(estimateAccountRegistration(8_500_000_000)).toBe("после янв. 2025");

    const mid = estimateAccountRegistration(1_090_000_000);
    expect(mid).toBe("~янв. 2020");
  });

  it("formats Bot API and raw IDs for both positive and negative channel/group IDs", () => {
    expect(formatBotApiId(1234567890, "channel")).toBe("-1001234567890");
    expect(formatBotApiId(987654321, "group")).toBe("-100987654321");
    expect(formatBotApiId(-1001234567890, "channel")).toBe("-1001234567890");
    expect(formatBotApiId(-987654321, "group")).toBe("-987654321");
    expect(extractPeerIdPair(-1001234567890, "channel")).toEqual({
      rawId: "1234567890",
      botApiId: "-1001234567890",
    });
    expect(extractPeerIdPair(-987654321, "group")).toEqual({
      rawId: "987654321",
      botApiId: "-987654321",
    });
    expect(extractPeerIdPair(-100500, "group")).toEqual({
      rawId: "100500",
      botApiId: "-100500",
    });
    expect(formatBotApiId(555, "user")).toBeNull();
  });
});
