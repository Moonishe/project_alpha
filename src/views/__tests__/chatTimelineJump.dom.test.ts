import { expect, it, vi } from "vitest";
import { flushSync } from "svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { activateAccount } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import { EST_ROW_H } from "../../lib/windowing";

const viewportHeight = 400;
const count = 110;
const messages = () => Array.from({ length: count }, (_, i) => {
  const id = i + 1;
  const album = id === 30 || id === 31;
  return makeMessage(id, {
    outgoing: album ? true : i % 2 === 0,
    edited: id === 31 || id === 70 || id === 100,
    ...(album ? { groupedId: "album-1", kind: "photo", imageW: 100, imageH: 100, text: "" } : {}),
  });
});
function rectTop(row: number) {
  return (row <= 30 ? row - 1 : row - 2) * EST_ROW_H;
}
function marker(target: number) {
  const result = Array.from(document.querySelectorAll<HTMLButtonElement>(".timeline-marker"))
    .find(el => new RegExp(`сообщение ${target}(?=\\D|$)`, "i").test(el.getAttribute("aria-label") ?? ""));
  expect(result).toBeTruthy();
  return result!;
}
const highlight = () => document.querySelector<HTMLElement>(".timeline-target-flash");

async function open() {
  settings.chatTimelineScrubber = true;
  const rows = messages();
  stubCommand("history", { messages: [...rows].reverse(), nextBeforeId: null, serverHeadId: count });
  stubCommand("message_image", "local-img.jpg");
  const chat = mountChat({ cached: rows, appSettings: makeSettings() });
  await settle(16);
  await new Promise(resolve => setTimeout(resolve, 34));
  await settle();
  const scroll = document.querySelector<HTMLElement>(".messages")!;
  expect(scroll).toBeTruthy();
  const scrollHeight = (count - 1) * EST_ROW_H;
  let top = scrollHeight - viewportHeight;
  const writes: number[] = [];
  Object.defineProperties(scroll, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => viewportHeight },
    scrollTop: { configurable: true, get: () => top, set(value: number) {
      top = Math.max(0, Math.min(scrollHeight - viewportHeight, value));
      writes.push(top);
    } },
  });
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    if (this === scroll) return new DOMRect(0, 0, 600, viewportHeight);
    const row = this.closest<HTMLElement>("[data-row-key]");
    if (row) return new DOMRect(0, rectTop(Number(row.dataset.rowKey)) - scroll.scrollTop, 250, EST_ROW_H);
    return original.call(this);
  });
  scroll.dispatchEvent(new Event("scroll"));
  await new Promise(resolve => setTimeout(resolve, 30));
  await settle();
  writes.length = 0;
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", "performance"] });
  return { chat, scroll, writes };
}
async function frames(n: number) {
  for (let i = 0; i < n; i++) {
    vi.advanceTimersToNextFrame();
    flushSync();
    await settle(2);
  }
}

it("reaches an unmounted exact album marker smoothly with bounded virtual rows", async () => {
  const { scroll, writes } = await open();
  expect(document.querySelector('[data-cache-message-id="31"]')).toBeNull();
  marker(31).click();
  flushSync();
  expect(document.querySelector(".timeline-jump-veil.covered")).not.toBeNull();
  let maxRows = 0;
  for (let i = 0; i < 36; i++) {
    await frames(1);
    maxRows = Math.max(maxRows, document.querySelectorAll("[data-row-key]").length);
  }
  expect(highlight()?.dataset.cacheMessageId).toBe("31");
  expect(highlight()?.classList.contains("timeline-target-land")).toBe(true);
  expect(scroll.scrollTop).toBeCloseTo(rectTop(30) + EST_ROW_H / 2 - viewportHeight / 2);
  expect(maxRows).toBeLessThan(35);
  expect(writes.length).toBeGreaterThan(7);
  expect(callsOf("messages_around")).toHaveLength(0);
  expect(document.querySelector(".timeline-jump-veil")).toBeNull();
});

it("latest marker wins and a manual wheel interrupts without a late jump", async () => {
  const { chat, scroll, writes } = await open();
  marker(31).click();
  flushSync();
  await frames(3);
  marker(70).click();
  flushSync();
  await frames(32);
  expect(highlight()?.dataset.key).toBe("70");
  expect(document.querySelector('[data-cache-message-id="31"].timeline-target-flash')).toBeNull();
  marker(100).click();
  flushSync();
  await frames(4);
  scroll.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 3 }));
  flushSync();
  const before = scroll.scrollTop;
  const count = writes.length;
  await frames(35);
  expect(scroll.scrollTop).toBe(before);
  expect(writes.slice(count).every(top => top === before)).toBe(true);
  expect(highlight()).toBeNull();
  expect(document.querySelector(".timeline-jump-veil")).toBeNull();
  marker(31).click();
  flushSync();
  activateAccount("222");
  chat.unmount();
  const previous = writes.length;
  await frames(35);
  expect(writes).toHaveLength(previous);
});

it.each(["reducedMotion", "eco", "bgIdle"])("lands immediately with a static exact highlight under %s", async key => {
  const { scroll } = await open();
  document.documentElement.dataset[key] = "true";
  try {
    marker(31).click();
    flushSync();
    expect(highlight()?.dataset.cacheMessageId).toBe("31");
    expect(highlight()?.classList.contains("timeline-target-land")).toBe(false);
    expect(document.querySelector(".timeline-jump-veil")).toBeNull();
    expect(scroll.scrollTop).toBeCloseTo(rectTop(30) + EST_ROW_H / 2 - viewportHeight / 2);
  } finally { delete document.documentElement.dataset[key]; }
});
