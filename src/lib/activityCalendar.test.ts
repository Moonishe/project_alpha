import { describe, expect, it } from "vitest";
import {
  calendarDate, calendarPages, calendarWeeks, chatDays, dayValue,
  humanDuration, localToday, normalizeActivityLogin,
} from "./activityCalendar";

describe("activity calendar", () => {
  it.each(["2024-03-03", "2024-03-04", "2024-03-05", "2024-11-06", "2024-08-01", "2024-12-27", "2024-12-28"])(
    "lays out 365 distinct dates through %s once, Monday first, across leap days and DST", end => {
      const weeks = calendarWeeks([], end);
      expect(weeks).toHaveLength(53);
      const pages = calendarPages(weeks);
      expect(pages.map(part => part.columns.length)).toEqual([14, 13, 13, 13]);
      const dates = pages.flatMap(part => part.days.map(d => d.date));
      expect(dates).toHaveLength(365);
      const zoomed = calendarPages(weeks, true);
      expect(zoomed.every(part => part.columns.length <= 7)).toBe(true);
      expect(zoomed.flatMap(part => part.days.map(d => d.date))).toEqual(dates);
      expect(new Set(dates).size).toBe(365);
      expect(dates).toContain("2024-02-29");
      expect(dates[364]).toBe(end);
      expect(dates[0]).toBe(new Date(Date.parse(end) - 364 * 86400000).toISOString().slice(0, 10));
      expect(weeks.every(week => week.every((d, i) => !d || new Date(d.date).getUTCDay() === (i + 1) % 7))).toBe(true);
    },
  );

  it("formats a local date independently of the offset", () => {
    expect(localToday(new Date(2024, 1, 29, 0, 1))).toBe("2024-02-29");
    expect(calendarDate("2024-02-29")).toContain("29 февраля 2024");
  });

  it("preserves message targets, ignores out-of-window dates and handles sparse histories", () => {
    const rows = [0, 1, 3, 9, 100000].map((count, i) => ({ count, messageId: i + 1, date: "2024-02-2" + i }));
    const result = chatDays(rows);
    expect(result.map(d => d.level)).toEqual([0, 2, 3, 4, 4]);
    expect(chatDays([])).toEqual([]);
    expect(chatDays([rows[1]])[0].level).toBe(4);
    const days = calendarWeeks(result, "2024-02-23").flat();
    expect(days.at(-3)).toMatchObject({ date: "2024-02-23", messageId: 4, value: 9 });
    expect(days.some(d => d?.messageId === 5)).toBe(false);
    expect(days.find(d => d?.date === "2024-02-19")).toEqual({ date: "2024-02-19", level: 0, value: null });
  });

  it("distinguishes missing values, levels, counts, and coding time", () => {
    const day = { date: "2024-01-01", value: null, level: 0 };
    expect(dayValue(day, "chat")).toBe("Нет данных");
    expect(dayValue({ ...day, level: 2 }, "github")).toContain("2 из 4");
    expect([1, 2, 11, 21].map(value => dayValue({ ...day, value }, "chat"))).toEqual([
      "1 сообщение", "2 сообщения", "11 сообщений", "21 сообщение",
    ]);
    expect(dayValue({ ...day, value: 3 }, "github")).toBe("3 действия");
    expect(dayValue({ ...day, value: 3719 }, "wakatime")).toBe("1 ч 1 мин");
    expect([0, 25, 60, 3600].map(humanDuration)).toEqual(["0 мин", "< 1 мин", "1 мин", "1 ч"]);
  });

  it("accepts only public account names, never paths or URLs", () => {
    for (const source of ["github", "wakatime"] as const) {
      for (const input of ["", "  ", "@", "@@abc", "name/name", "https://example.org", "a?x=1", "a.b", "a".repeat(65)]) {
        expect(normalizeActivityLogin(source, input)).toBe("");
      }
      expect(normalizeActivityLogin(source, " @abc-123 ")).toBe("abc-123");
    }
    for (const input of ["a--x", "a-", "-a", "x_k", "x".repeat(40)]) expect(normalizeActivityLogin("github", input)).toBe("");
    for (const input of ["Current", "_-_"]) expect(normalizeActivityLogin("wakatime", input)).toBe("");
    expect(normalizeActivityLogin("wakatime", "dev_42")).toBe("dev_42");
  });
});
