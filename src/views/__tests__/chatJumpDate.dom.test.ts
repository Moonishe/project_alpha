import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { activateAccount, type Message } from "../../lib/ipc";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const midnight = (day: number) => new Date(2026, 10, day).getTime() / 1000;
const message = (id: number, day: number, seconds = 0) => makeMessage(id, { date: midnight(day) + seconds });

async function jump(day: number) {
  document.querySelector<HTMLButtonElement>(".day-btn")!.click();
  await settle();
  const input = document.querySelector<HTMLInputElement>(".dj-date-input")!;
  input.value = `2026-11-${String(day).padStart(2, "0")}`;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
}

async function openChat() {
  stubCommand("history", { messages: [message(90, 15), message(80, 14)], nextBeforeId: 80, serverHeadId: 90 });
  const chat = mountChat({ cached: [], now: midnight(16) });
  await settle(15);
  // happy-dom has no layout. Avoid the normal scrollTop < LOAD_MARGIN prefetch.
  Object.defineProperty(document.querySelector(".messages")!, "scrollTop", { value: 500, writable: true });
  return chat;
}

const highlight = () => document.querySelector(".message.flash")?.getAttribute("data-key");

it("finds the first available message on an older local day, including midnight", async () => {
  await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  expect(callsOf("messages_around")).toHaveLength(1);
  expect(callsOf("messages_around")[0]?.args[0]).toEqual({
    slot: "111", peerId: 7, messageId: 0, limit: 50, offsetDate: midnight(4),
  });
  // Once the row mounts, normal gap prefetch can run independently of the lookup.
  expect(callsOf("history")).toHaveLength(1);
  pending.resolve([message(5, 5), message(4, 4, 8), message(3, 4), message(2, 3)]);
  await settle();
  expect(highlight()).toBe("3");
});

it("keeps a day already in view local", async () => {
  await openChat();
  await jump(15);
  expect(highlight()).toBe("90");
  expect(callsOf("history")).toHaveLength(1);
  expect(callsOf("messages_around")).toHaveLength(0);
});

it.each([[2026, 28], [2028, 29]])("clamps the month preset on March 31 of %i to February %i", async (year, lastDay) => {
  const row = (id: number, month: number, day: number) => makeMessage(id, {
    date: new Date(year, month - 1, day, 11).getTime() / 1000,
  });
  const today = row(90, 3, 31);
  stubCommand("history", {
    messages: [today, row(80, 3, 31 - lastDay), row(70, 2, lastDay), row(60, 2, lastDay - 1)],
    nextBeforeId: null, serverHeadId: 90,
  });
  mountChat({ cached: [], now: today.date });
  await settle(15);
  document.querySelector<HTMLButtonElement>(".day-btn")!.click();
  await settle();
  const presets = Array.from(document.querySelectorAll<HTMLButtonElement>(".dj-preset"));
  presets.find((el) => el.textContent?.trim() === "Месяц назад")!.click();
  await settle();
  expect(highlight()).toBe("70");
  expect(callsOf("messages_around")).toHaveLength(0);
});

it("finds the beginning of a day when only its tail is loaded", async () => {
  await openChat();
  stubCommand("messages_around", [message(80, 14), message(61, 14), message(60, 13)]);
  await jump(14);
  expect(highlight()).toBe("61");
  expect(callsOf("messages_around")).toHaveLength(1);
  expect(callsOf("messages_around")[0]?.args[0]).toMatchObject({ offsetDate: midnight(14) });
});

it("keeps the loaded day available when its beginning cannot be fetched offline", async () => {
  await openChat();
  stubCommand("messages_around", () => { throw new Error("offline"); });
  stubCommand("cached_history", []);
  await jump(14);
  expect(highlight()).toBe("80");
  expect(document.querySelector(".reveal-state[role=alert]")).toBeNull();
});

it("skips a hidden first row even when the next cached message is on another page", async () => {
  const chat = await openChat();
  const rows = Array.from({ length: 79 }, (_, i) => message(79 - i, 79 - i < 15 ? 3 : 4, 100 - i));
  stubCommand("messages_around", () => { throw new Error("offline"); });
  stubCommand("cached_history", ([{ beforeId }]: [{ beforeId: number }]) => {
    const messages = rows.filter((m) => m.id < beforeId).slice(0, 50);
    if (beforeId === 16) chat.component.receive({ type: "deleted", peerId: 7, ids: [15], keepLocally: false });
    return messages;
  });
  await jump(4);
  await settle(25);
  expect(highlight()).toBe("16");
  expect(document.querySelector('.message[data-key="15"]')).toBeNull();
});

it("leaves the current history intact when both neighbors belong to other days", async () => {
  await openChat();
  stubCommand("messages_around", [message(5, 5), { ...message(3, 4), peerId: 66 }, message(2, 3)]);
  await jump(4);
  expect(highlight()).toBeUndefined();
  expect(document.querySelector(".reveal-state[role=alert]")?.textContent).toContain("за выбранный день");
  expect(document.querySelector('.message[data-key="5"]')).toBeNull();
  expect(document.querySelector('.message[data-key="80"]')).not.toBeNull();
});

it("clears an earlier highlight when the next day has no messages", async () => {
  await openChat();
  await jump(15);
  expect(highlight()).toBe("90");
  stubCommand("messages_around", []);
  await jump(4);
  expect(highlight()).toBeUndefined();
  expect(document.querySelector(".reveal-state[role=alert]")?.textContent).toContain("за выбранный день");
  expect(callsOf("cached_history")).toHaveLength(1);
  expect(callsOf("history")).toHaveLength(1);
});

it("discards a pending date jump after a newer jump to a loaded day", async () => {
  await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  await jump(15);
  pending.resolve([message(3, 4)]);
  await settle();
  expect(highlight()).toBe("90");
  expect(document.querySelector('.message[data-key="3"]')).toBeNull();
});

it("discards a stale result after an account round trip", async () => {
  await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  activateAccount("222");
  activateAccount("111");
  pending.resolve([message(3, 4)]);
  await settle();
  expect(highlight()).toBeUndefined();
  expect(document.querySelector('.message[data-key="3"]')).toBeNull();
  expect(document.querySelector(".reveal-state")).toBeNull();
});

it("ignores a date response after another chat has been mounted", async () => {
  const old = await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  old.unmount();
  stubCommand("history", [{ ...message(120, 14), peerId: 8 }]);
  mountChat({ dialog: { id: 8 }, cached: [], now: midnight(16) });
  await settle(15);
  pending.resolve([message(3, 4)]);
  await settle();
  expect(highlight()).toBeUndefined();
  expect(document.querySelector('.message[data-key="3"]')).toBeNull();
  expect(document.querySelector('.message[data-key="120"]')).not.toBeNull();
});

async function openTopic(topicId: number) {
  const peerId = -1000000000055;
  const row = (id: number, day: number) => ({ ...message(id, day), peerId, topicId });
  stubCommand("forum_topic_history", { messages: [row(90, 15)], nextBeforeId: 90 });
  const chat = mountChat({
    dialog: { id: peerId, kind: "group" }, cached: [], now: midnight(16),
    forumTopic: {
      id: topicId, title: "Планы", iconColor: 0, iconEmojiId: null, topMessageId: 90, lastDate: midnight(15),
      readInboxMaxId: 90, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false, hidden: false, preview: "",
    },
  });
  await settle(15);
  return { chat, peerId, row };
}

it("discards the old response when switching topics within one forum", async () => {
  const first = await openTopic(21);
  const pending = deferredInvoke("forum_topic_history");
  await jump(4);
  first.chat.unmount();
  await openTopic(42);
  pending.resolve({ messages: [first.row(30, 4)], nextBeforeId: 30 });
  await settle();
  expect(highlight()).toBeUndefined();
  expect(document.querySelector('.message[data-key="30"]')).toBeNull();
  expect(document.querySelector('.message[data-key="90"]')).not.toBeNull();
  expect(document.querySelector(".reveal-state")).toBeNull();
});

it.each([1, 21])("requests the same forum topic %i for a date jump", async (topicId) => {
  const { peerId, row } = await openTopic(topicId);
  stubCommand("forum_topic_history", {
    messages: [row(30, 4), { ...row(29, 4), topicId: 42 }, row(28, 3)], nextBeforeId: 28,
  });
  await jump(4);
  expect(highlight()).toBe("30");
  expect(callsOf("forum_topic_history")[1]?.args[0]).toMatchObject({
    slot: "111", peerId, topicId, beforeId: null, aroundId: null, offsetDate: midnight(4),
  });
  expect(callsOf("messages_around")).toHaveLength(0);
  expect(callsOf("history")).toHaveLength(0);
});

it("retries the requested day after a transport error without paging the whole chat", async () => {
  await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  pending.reject(new Error("offline"));
  await settle();
  expect(highlight()).toBeUndefined();
  expect(document.querySelector(".reveal-state[role=alert]")).not.toBeNull();
  expect(callsOf("history")).toHaveLength(1);
  stubCommand("messages_around", [message(3, 4)]);
  document.querySelector<HTMLButtonElement>(".reveal-state .link")!.click();
  await settle();
  expect(callsOf("messages_around")[1]?.args[0]).toEqual(callsOf("messages_around")[0]?.args[0]);
  expect(highlight()).toBe("3");
});

it("skips a target deleted during the date lookup", async () => {
  const chat = await openChat();
  const pending = deferredInvoke<Message[]>("messages_around");
  await jump(4);
  chat.component.receive({ type: "deleted", peerId: 7, ids: [3], keepLocally: false });
  pending.resolve([message(4, 4, 2), message(3, 4), message(2, 3)]);
  await settle();
  expect(highlight()).toBe("4");
  expect(document.querySelector('.message[data-key="3"]')).toBeNull();
});

it("jumps again inside a gap without inserting the other pages visited by the search", async () => {
  await openChat();
  stubCommand("messages_around", ([{ offsetDate }]: [{ offsetDate: number }]) => offsetDate === midnight(4)
    ? [message(22, 5), message(21, 4), message(12, 2)]
    : [message(62, 11), message(41, 10), message(30, 9)]);
  await jump(4);
  await settle(20);
  expect(highlight()).toBe("21");
  expect(document.querySelector('.message[data-key="41"]')).toBeNull();
  await jump(10);
  await settle(20);
  expect(highlight()).toBe("41");
  expect(document.querySelectorAll('.message[data-key="21"]')).toHaveLength(1);
});

it("uses only an exact cached hit when offline and retains the original scope", async () => {
  await openChat();
  stubCommand("messages_around", () => { throw new Error("offline"); });
  stubCommand("cached_history", [message(71, 12), message(23, 4), message(12, 3)]);
  await jump(4);
  expect(callsOf("cached_history")[1]?.args[0]).toMatchObject({ slot: "111", peerId: 7, topicId: null, beforeId: 80 });
  expect(highlight()).toBe("23");
  expect(document.querySelector('.message[data-key="71"]')).toBeNull();
  expect(document.querySelector('.message[data-key="12"]')).toBeNull();
});
