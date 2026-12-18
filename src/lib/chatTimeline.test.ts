import { expect, it, vi } from "vitest";
import { collapseSpamItems } from "./antiSpam";
import { groupChatMessages } from "./chatTimeline";
import { createIdleTimer } from "./idleTimer";
import { makeMessage } from "./test-setup/fixtures";

it("moves idle deadlines both ways and lets the callback schedule a fresh cycle", () => {
  vi.useFakeTimers();
  try {
    const fired: number[] = [];
    const timer = createIdleTimer(180, () => {
      expect(timer.pending).toBe(false);
      fired.push(performance.now());
      if (fired.length === 1) timer.schedule();
    });
    timer.schedule();
    vi.advanceTimersByTime(20);
    timer.schedule(500);
    vi.advanceTimersByTime(180);
    expect(fired).toEqual([]);
    timer.schedule(10);
    vi.advanceTimersByTime(10);
    expect(fired).toEqual([210]);
    expect(timer.pending).toBe(true);
    vi.advanceTimersByTime(600);
    expect(fired).toEqual([210, 390]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the trailing scroll deadlines without replacing each timer every frame", () => {
  vi.useFakeTimers();
  const schedule = vi.spyOn(globalThis, "setTimeout");
  try {
    const fired: number[] = [];
    const delays = [140, 160, 1400, 1500];
    const timers = delays.map(ms => createIdleTimer(ms, () => fired.push(performance.now())));
    for (let frame = 0; frame < 60; frame++) {
      if (frame) vi.advanceTimersByTime(16);
      for (const timer of timers) timer.schedule();
    }
    expect(fired).toEqual([]);
    expect(timers.every(t => t.pending)).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(fired).toEqual(delays.map(ms => 59 * 16 + ms));
    expect(schedule.mock.calls.length).toBeLessThan(24);
    for (const timer of timers) {
      expect(timer.pending).toBe(false);
      timer.schedule();
      timer.cancel();
      expect(timer.pending).toBe(false);
    }
    vi.advanceTimersByTime(1500);
    expect(fired).toHaveLength(4);
  } finally {
    schedule.mockRestore();
    vi.useRealTimers();
  }
});

it("reuses only unchanged rows across edits, prepend, and trimming", () => {
  const messages = Array.from({ length: 800 }, (_, i) => makeMessage(i + 2));
  const before = groupChatMessages(messages, [], false, true);
  messages[300] = { ...messages[300], reactions: [{ emoji: "🙂", count: 1, mine: true }] };
  const after = groupChatMessages(messages, before, false, true);
  const rows = collapseSpamItems(after, true, new Set());
  expect(rows.filter((row, i) => row !== before[i])).toEqual([after[300]]);
  expect(rows[300].first).toBe(messages[300]);
  const shifted = groupChatMessages([makeMessage(1), ...messages.slice(0, -1)], after, false, true);
  expect(shifted[1]).toMatchObject({ head: false, joined: true });
  expect(shifted[2]).toBe(after[1]);
  expect(shifted.at(-1)).toMatchObject({ tail: true });
  expect(before[0]).toMatchObject({ joined: false, head: true });
});

it("rechecks only the neighbours of a changed text row and handles newly adjacent messages", () => {
  let reads = 0;
  const messages = Array.from({ length: 800 }, (_, id) => {
    const message = makeMessage(id + 1);
    const text = message.text;
    Object.defineProperty(message, "text", { get() { reads++; return text; } });
    return message;
  });
  const groups = groupChatMessages(messages, [], false, true);
  const previousExact = collapseSpamItems(groups, true, new Set());
  messages[400] = { ...messages[400], text: messages[399].text };
  const updated = groupChatMessages(messages, groups, false, true);
  reads = 0;
  const collapsed = collapseSpamItems(updated, true, new Set(), { previousExact });
  expect(reads).toBeLessThan(10);
  expect(collapsed[399].parts.map(m => m.id)).toEqual([400, 401]);
  expect(collapsed).toEqual(collapseSpamItems(updated, true, new Set()));

  const rows = ["x", "a", "b", "a", "y"].map((text, i) => makeMessage(i + 1, { text }));
  const before = groupChatMessages(rows, [], false, true);
  const history = collapseSpamItems(before, true, new Set());
  rows.splice(2, 1);
  const after = groupChatMessages(rows, before, false, true);
  expect(after[1]).toBe(before[1]);
  expect(after[2]).toBe(before[3]);
  const merged = collapseSpamItems(after, true, new Set(), { previousExact: history });
  expect(merged[1].parts.map(m => m.id)).toEqual([2, 4]);
  const expanded = collapseSpamItems(after, true, new Set([4]), { previousExact: merged });
  expect(expanded).toEqual(after);
});

it("invalidates edited album parts and recomputes sender, time and sticker boundaries", () => {
  const a = makeMessage(1, { groupedId: "g", text: "один" });
  const b = makeMessage(2, { groupedId: "g", text: "два" });
  const next = makeMessage(3, { date: b.date + 300 });
  const old = groupChatMessages([a, b, next], [], false, true);
  expect(old[0]).toMatchObject({ head: true, tail: false, text: "один\nдва" });
  const edit = { ...b, text: "три" };
  const updated = groupChatMessages([a, edit, next], old, false, true);
  expect(updated[0].text).toBe("один\nтри");
  expect(updated[1]).toBe(old[1]);
  for (const changed of [
    { ...next, date: next.date + 1 },
    { ...next, senderId: 73 },
    makeMessage(3, { kind: "sticker", imageW: 100, imageH: 100 }),
  ]) {
    const split = groupChatMessages([a, edit, changed], updated, false, true);
    expect(split[0]).toMatchObject({ head: false, tail: true });
    expect(split[1].joined).toBe(false);
  }
});

it("rechecks mutable sticker previews without retaining a normalized payload", () => {
  const messages = [1, 2].map((id) => makeMessage(id, {
    kind: "sticker", text: "", imageW: 10, imageH: 10, stripped: "thumb",
  }));
  const rows = groupChatMessages(messages, [], false, false);
  expect(collapseSpamItems(rows, true, new Set())[0].spamCount).toBe(2);
  messages[1].stripped = null;
  const previousExact = collapseSpamItems(rows, true, new Set());
  expect(previousExact).toHaveLength(2);
  messages[0].stripped = null;
  expect(collapseSpamItems(rows, true, new Set(), { previousExact })[0].spamCount).toBe(2);
});
