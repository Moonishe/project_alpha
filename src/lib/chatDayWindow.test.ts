import { expect, it } from "vitest";
import { chatDayWindow } from "./chatDayWindow";
import { makeMessage } from "./test-setup/fixtures";

it("matches a linear scan for sparse topic IDs, repeated timestamps and small pages", async () => {
  const rows = Array.from({ length: 220 }, (_, i) => makeMessage(1 + i * 8_000_003, {
    date: 100 + Math.floor(i / 6) * 2,
  })).reverse();
  const upper = 2_147_483_647;
  for (const start of [0, 100, 101, 102, 103, 140, 171, 172, 173]) {
    for (const limit of [1, 2, 7, 50]) {
      const requested: number[] = [];
      const result = await chatDayWindow(start, upper, async (before) => {
        requested.push(before);
        const messages = rows.filter((row) => row.id < before).slice(0, limit);
        return { messages, nextBeforeId: messages.at(-1)?.id ?? null };
      }, () => true);
      expect(result.filter((row) => row.date >= start).at(-1)?.id).toBe(rows.filter((row) => row.date >= start).at(-1)?.id);
      expect(requested.length).toBeLessThanOrEqual(32);
      expect(requested[0]).toBe(upper);
    }
  }
});

it("stops requesting pages after cancellation or a stalled cursor", async () => {
  for (const cancel of [true, false]) {
    let calls = 0;
    const result = await chatDayWindow(20, 80, async (before) => {
      calls++;
      return { messages: [makeMessage(79, { date: 22 })], nextBeforeId: cancel ? 79 : before };
    }, () => !cancel || !calls);
    expect(calls).toBe(1);
    if (cancel) expect(result).toEqual([]);
  }
});
