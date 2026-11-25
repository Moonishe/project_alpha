import { describe, expect, it } from "vitest";
import { CHAT_WEEKDAY_MODES, formatChatDay } from "./chatDay";
import { dayKey } from "./ipc";

function localUnixSeconds(year: number, monthIndex: number, day: number): number {
  return Math.floor(new Date(year, monthIndex, day, 12, 0, 0).getTime() / 1000);
}

describe("formatChatDay", () => {
  const monday = localUnixSeconds(2026, 10, 23); // 2026-11-23 is Monday
  const sunday = localUnixSeconds(2026, 10, 29); // 2026-11-29 is Sunday

  it("exports all four weekday modes", () => {
    expect(CHAT_WEEKDAY_MODES).toEqual(["off", "long", "short", "iso"]);
  });

  it("returns dateLabel unchanged when mode is off", () => {
    expect(formatChatDay("23 ноября 2026 г.", monday, "off")).toBe("23 ноября 2026 г.");
  });

  it("formats long and short Russian weekday names", () => {
    const expectedLong = new Intl.DateTimeFormat("ru", { weekday: "long" }).format(
      new Date(monday * 1000),
    );
    const expectedShort = new Intl.DateTimeFormat("ru", { weekday: "short" }).format(
      new Date(monday * 1000),
    );

    expect(formatChatDay("23 ноября", monday, "long")).toBe(`23 ноября, ${expectedLong}`);
    expect(formatChatDay("23 ноября", monday, "short")).toBe(`23 ноября, ${expectedShort}`);
  });

  it("formats ISO weekday 1 for Monday and 7 for Sunday in local timezone matching dayKey", () => {
    expect(dayKey(monday)).toBe(new Date(monday * 1000).toDateString());
    expect(dayKey(sunday)).toBe(new Date(sunday * 1000).toDateString());
    expect(formatChatDay("23 ноября", monday, "iso")).toBe("23 ноября, 1");
    expect(formatChatDay("29 ноября", sunday, "iso")).toBe("29 ноября, 7");
  });

  it("handles epoch timestamp in local timezone and leaves invalid timestamps unchanged", () => {
    const epochDay = new Date(0);
    const expectedIso = String(epochDay.getDay() || 7);
    expect(formatChatDay("1 января 1970", 0, "iso")).toBe(`1 января 1970, ${expectedIso}`);

    expect(formatChatDay("Invalid", Number.NaN, "iso")).toBe("Invalid");
    expect(formatChatDay("Invalid", Number.POSITIVE_INFINITY, "long")).toBe("Invalid");
    expect(formatChatDay("Invalid", 1e20, "short")).toBe("Invalid");
  });
});
