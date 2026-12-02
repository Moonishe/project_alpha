import { describe, expect, it } from "vitest";
import {
  localIsoDate,
  toLocalDateTimeInput,
  tomorrowMorningUnix,
  validateScheduleInput,
} from "../chatSchedule";

describe("chatSchedule helpers", () => {
  it("formats local datetime-local strings and ISO dates with zero-padding", () => {
    const dt = new Date(2026, 2, 5, 7, 4, 0, 0);
    expect(localIsoDate(dt)).toBe("2026-03-05");
    expect(toLocalDateTimeInput(dt.getTime())).toBe("2026-03-05T07:04");
  });

  it("computes tomorrow 09:00 local unix timestamp", () => {
    const base = new Date(2026, 5, 10, 18, 30, 0, 0);
    const expected = new Date(2026, 5, 11, 9, 0, 0, 0);
    expect(tomorrowMorningUnix(base.getTime())).toBe(Math.floor(expected.getTime() / 1000));
  });

  it("validates future timestamps and rejects past or invalid inputs", () => {
    const nowMs = new Date(2026, 5, 10, 12, 0, 0, 0).getTime();
    expect(validateScheduleInput("", nowMs)).toBeNull();
    expect(validateScheduleInput("not-a-date", nowMs)).toBeNull();
    expect(validateScheduleInput(toLocalDateTimeInput(nowMs - 60_000), nowMs)).toBeNull();

    const future = toLocalDateTimeInput(nowMs + 15 * 60_000);
    const parsed = validateScheduleInput(future, nowMs);
    expect(parsed).toBe(Math.floor(new Date(future).getTime() / 1000));
  });
});
