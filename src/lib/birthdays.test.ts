import { describe, expect, it } from "vitest";
import {
  daysUntilBirthday,
  formatBirthdayShort,
  nearestBirthdays,
  turnsAge,
  type BirthdayEntry,
} from "./birthdays";

const entry = (peerId: number, name: string, day: number, month: number, year: number | null = null): BirthdayEntry => ({
  peerId,
  name,
  photoId: null,
  day,
  month,
  year,
});

describe("birthdays", () => {
  it("computes daysUntilBirthday including today, tomorrow, and year rollover", () => {
    const dec20 = new Date(2026, 11, 20, 18, 30);
    expect(daysUntilBirthday(20, 12, dec20)).toBe(0);
    expect(daysUntilBirthday(21, 12, dec20)).toBe(1);
    expect(daysUntilBirthday(5, 1, dec20)).toBe(16);
    expect(daysUntilBirthday(entry(1, "Ivan", 19, 12), dec20)).toBe(364);
  });

  it("filters and sorts nearestBirthdays within window", () => {
    const now = new Date(2026, 4, 10); // May 10
    const list = [
      entry(1, "Far", 1, 8),
      entry(2, "Boris", 12, 5, 1995),
      entry(3, "Anna", 10, 5, 2000),
      entry(4, "Alex", 12, 5),
    ];
    const nearest = nearestBirthdays(list, 14, now);
    expect(nearest.map((b) => [b.name, b.daysUntil])).toEqual([
      ["Anna", 0],
      ["Alex", 2],
      ["Boris", 2],
    ]);
  });

  it("formats short birthday labels and computes turnsAge", () => {
    const now = new Date(2026, 4, 10); // May 10
    expect(formatBirthdayShort(10, 5, now)).toBe("сегодня");
    expect(formatBirthdayShort(11, 5, now)).toBe("завтра");
    expect(formatBirthdayShort(20, 5, now)).toContain("20");

    expect(turnsAge(entry(1, "Anna", 10, 5, 2000), now)).toBe(26);
    expect(turnsAge(entry(2, "Past", 9, 5, 2000), now)).toBe(27);
    expect(turnsAge(entry(3, "NoYear", 15, 5, null), now)).toBeNull();
  });
});
