import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { forgetMediaUrls } from "../../lib/ipc";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import { EST_ROW_H } from "../../lib/windowing";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

function mountMain() {
  const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: 9, title: "Bob" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => []);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const view = render(Main, { props: { me, onstate: vi.fn() } });
  render(ContextMenu);
  return view;
}

function pressKey(init: KeyboardEventInit) {
  fireEvent.keyDown(window, init);
  flushSync();
}

function configureScroller(scroller: HTMLElement, totalHeight: number, clientHeight = 400) {
  Object.defineProperty(scroller, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(scroller, "scrollHeight", {
    configurable: true,
    get: () => totalHeight,
  });
}

async function scrollTo(scroller: HTMLElement, top: number) {
  scroller.scrollTop = top;
  await fireEvent.scroll(scroller);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  forgetMediaUrls();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Wave 8 UI upgrade — Main.svelte", () => {
  it("switches the drawer theme with Russian labels", async () => {
    mountMain();
    await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Меню" }));
    await settle();
    const themeSwitch = screen.getByRole("switch", { name: /Включить (светлую|тёмную) тему/ });
    expect(themeSwitch.querySelector(".theme-label")?.textContent?.trim()).toBe("Включить светлую тему");
    await fireEvent.click(themeSwitch);
    await settle();
    expect(themeSwitch.getAttribute("aria-checked")).toBe("false");
    expect(themeSwitch.querySelector(".theme-label")?.textContent?.trim()).toBe("Включить тёмную тему");
    await fireEvent.click(themeSwitch);
    await settle();
    expect(themeSwitch.getAttribute("aria-checked")).toBe("true");
  });

  it("renders .empty-card.glass-panel-static with quick-action buttons when no chat is selected", async () => {
    mountMain();
    await settle();

    const emptyCard = document.querySelector(".empty-card.glass-panel-static");
    expect(emptyCard).not.toBeNull();
    expect(emptyCard?.querySelector(".empty-title")?.textContent).toContain("Привет, Alice");

    const actions = [...(emptyCard?.querySelectorAll("button.empty-action") ?? [])];
    expect(actions).toHaveLength(3);
    expect(actions[0].getAttribute("aria-keyshortcuts")).toBe("Control+/ Control+Shift+K");
    expect(actions[0].querySelector("kbd")?.textContent).toBe("Ctrl+/");
    expect(actions.map((b) => b.querySelector(":scope > span")?.textContent?.trim())).toEqual([
      "Быстрый переход",
      "Избранное",
      "Настройки",
    ]);
  });

  it("falls back cleanly when clicking 'Избранное' with no 'saved' dialog in initial dialogs", async () => {
    mountMain();
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Избранное" }));
    await settle();

    expect(document.querySelector(".empty-card")).toBeNull();
    expect(document.querySelector(".chat")).not.toBeNull();
    expect(document.querySelector(".chat header")?.textContent).toContain("Избранное");

    const activeChatCalls = callsOf("set_active_chat");
    expect(activeChatCalls.some((c) => (c.args[0] as { peerId?: number | null })?.peerId === me.id)).toBe(true);

    const savedRow = [...document.querySelectorAll<HTMLButtonElement>("button.dialog")].find(
      (b) => b.textContent?.includes("Избранное"),
    );
    expect(savedRow).toBeDefined();
    expect(savedRow?.classList.contains("active")).toBe(true);
  });

  it("opens QuickSwitcherModal on Ctrl+/ and Ctrl+Shift+K, but not on plain Ctrl+K", async () => {
    mountMain();
    await settle();

    // Plain Ctrl+K must NOT open QuickSwitcherModal (reserved for Chat Insert Link).
    pressKey({ key: "k", code: "KeyK", ctrlKey: true });
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Быстрый переход"]')).toBeNull();

    // Ctrl+/ opens QuickSwitcherModal.
    pressKey({ key: "/", code: "Slash", ctrlKey: true });
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Быстрый переход"]')).not.toBeNull();

    // Escape closes it.
    pressKey({ key: "Escape", code: "Escape" });
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Быстрый переход"]')).toBeNull();

    // Ctrl+Shift+K also opens QuickSwitcherModal.
    pressKey({ key: "K", code: "KeyK", ctrlKey: true, shiftKey: true });
    await settle();
    expect(document.querySelector('[role="dialog"][aria-label="Быстрый переход"]')).not.toBeNull();
  });
});

describe("Wave 8 UI upgrade — Chat.svelte", () => {
  it("shows .floating-day via lowerBound on scroll and opens .date-jump-popover from .floating-day or .day-btn", async () => {
    // 20 messages across two distinct days; alternating outgoing prevents grouping so each row is 1 item.
    const day1 = 1_700_000_000; // 14 Nov 2023 UTC
    const day2 = day1 + 86_400; // 15 Nov 2023 UTC
    const msgs = Array.from({ length: 20 }, (_, i) =>
      makeMessage(i + 1, {
        outgoing: i % 2 === 0,
        date: (i < 10 ? day1 : day2) + i * 60,
        text: `msg ${i + 1}`,
      }),
    );

    mountChat({ cached: msgs, now: day2 });
    await settle(12);
    await new Promise((resolve) => setTimeout(resolve, 35));
    await settle();

    const scroller = document.querySelector<HTMLElement>(".messages")!;
    configureScroller(scroller, msgs.length * EST_ROW_H, 400);

    // Scroll into Day 1 (rows 0..9).
    await scrollTo(scroller, 100);
    const floatingDay1 = document.querySelector<HTMLButtonElement>(".floating-day");
    expect(floatingDay1).not.toBeNull();
    const day1Key = floatingDay1!.dataset.dayKey;
    expect(day1Key).toBe(new Date(day1 * 1000).toDateString());

    // Scroll into Day 2 (rows 10..19 start at 10 * EST_ROW_H = 720).
    await scrollTo(scroller, 12 * EST_ROW_H);
    const floatingDay2 = document.querySelector<HTMLButtonElement>(".floating-day");
    expect(floatingDay2).not.toBeNull();
    expect(floatingDay2!.dataset.dayKey).toBe(new Date(day2 * 1000).toDateString());
    expect(floatingDay2!.dataset.dayKey).not.toBe(day1Key);

    // Click .floating-day to open .date-jump-popover.
    await fireEvent.click(floatingDay2!);
    await settle();
    const popover = document.querySelector(".date-jump-popover");
    expect(popover).not.toBeNull();
    expect(popover?.querySelectorAll(".dj-preset").length).toBeGreaterThanOrEqual(4);
    expect(popover?.querySelector('input[type="date"]')).not.toBeNull();

    // Escape closes .date-jump-popover.
    pressKey({ key: "Escape", code: "Escape" });
    await settle();
    expect(document.querySelector(".date-jump-popover")).toBeNull();

    // Clicking an in-flow .day .day-btn also opens .date-jump-popover.
    const dayBtn = document.querySelector<HTMLButtonElement>(".day .day-btn");
    expect(dayBtn).not.toBeNull();
    await fireEvent.click(dayBtn!);
    await settle();
    expect(document.querySelector(".date-jump-popover")).not.toBeNull();

    // Escape closes it again.
    pressKey({ key: "Escape", code: "Escape" });
    await settle();
    expect(document.querySelector(".date-jump-popover")).toBeNull();
  });

  it("renders .to-reactions orb with badge count when dialog.unreadReactions > 0", async () => {
    const view = mountChat({
      cached: [makeMessage(1, { reactions: [{ emoji: "👍", count: 1, mine: false }] })],
      dialog: { unreadReactions: 7 },
    });
    await settle(12);

    const orb = document.querySelector(".to-reactions");
    expect(orb).not.toBeNull();
    expect(orb?.querySelector(".badge")?.textContent?.trim()).toBe("7");
    expect(orb?.getAttribute("aria-label")).toBe("Непрочитанные реакции: 7");
    expect(orb?.querySelector('svg path[fill="currentColor"]')).not.toBeNull();
    view.unmount();

    mountChat({
      cached: [makeMessage(2)],
      dialog: { unreadReactions: 0 },
    });
    await settle(12);
    expect(document.querySelector(".to-reactions")).toBeNull();
  });

  it("reveals .composer-selection-menu on composer selection, wraps Bold with ** keeping focus, and hides on collapse or Escape", async () => {
    mountChat({ cached: [makeMessage(1)] });
    await settle(12);

    const textarea = document.querySelector<HTMLTextAreaElement>("footer textarea")!;
    textarea.focus();
    await fireEvent.input(textarea, { target: { value: "hello world" } });
    await settle();
    expect(document.querySelector(".composer-selection-menu")).toBeNull();

    // Select "world" -> .composer-selection-menu appears.
    textarea.setSelectionRange(6, 11);
    await fireEvent(textarea, new Event("select", { bubbles: true }));
    await settle();
    expect(document.querySelector(".composer-selection-menu")).not.toBeNull();

    // Click Bold -> wraps with ** and preserves textarea focus.
    const boldBtn = screen.getByRole("button", { name: "Жирный" });
    await fireEvent.click(boldBtn);
    await settle();
    expect(textarea.value).toBe("hello **world**");
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(8);
    expect(textarea.selectionEnd).toBe(13);

    // Collapsing selection hides .composer-selection-menu.
    textarea.setSelectionRange(8, 8);
    await fireEvent(textarea, new Event("select", { bubbles: true }));
    await settle();
    expect(document.querySelector(".composer-selection-menu")).toBeNull();

    // Re-select and press Escape -> hides .composer-selection-menu.
    textarea.setSelectionRange(8, 13);
    await fireEvent(textarea, new Event("select", { bubbles: true }));
    await settle();
    expect(document.querySelector(".composer-selection-menu")).not.toBeNull();

    await fireEvent.keyDown(textarea, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();
    expect(document.querySelector(".composer-selection-menu")).toBeNull();
  });

  it("shows .audio-mini-player when active voice scrolls off-screen, cycles playbackRate, and stops on Close", async () => {
    stubCommand("message_file", () => "asset://voice-1.ogg");

    const msgs = [
      makeMessage(1, { kind: "voice", playable: true, duration: 12, text: "", outgoing: true }),
      ...Array.from({ length: 34 }, (_, i) =>
        makeMessage(i + 2, { outgoing: i % 2 === 0, text: `msg ${i + 2}` }),
      ),
    ];

    mountChat({ cached: msgs });
    await settle(12);
    await new Promise((resolve) => setTimeout(resolve, 35));
    await settle();

    const scroller = document.querySelector<HTMLElement>(".messages")!;
    configureScroller(scroller, msgs.length * EST_ROW_H, 400);

    // Scroll to the top so message 1 (voice) is visible in-window.
    await scrollTo(scroller, 0);
    const voiceBtn = document.querySelector<HTMLButtonElement>('.message[data-key="1"] button.voice-play');
    expect(voiceBtn).not.toBeNull();
    const waveform = () => document.querySelector('.message[data-key="1"] .voice-wave');
    expect(waveform()?.getAttribute("data-playing")).toBe("false");

    await fireEvent.click(voiceBtn!);
    await settle(12);
    expect(document.querySelector(".audio-mini-player")).toBeNull();
    expect(waveform()?.getAttribute("data-playing")).toBe("true");

    const inlineAudio = document.querySelector("audio")!;
    expect(inlineAudio).not.toBeNull();
    inlineAudio.currentTime = 6.25;
    // Scroll message 1 off-screen -> .audio-mini-player appears.
    await scrollTo(scroller, 2000);
    const miniPlayer = document.querySelector(".audio-mini-player");
    expect(miniPlayer).not.toBeNull();

    const audioEl = document.querySelector("audio")!;
    expect.soft(audioEl === inlineAudio).toBe(true);
    expect.soft(audioEl.currentTime).toBe(6.25);
    expect.soft(callsOf("message_file")).toHaveLength(1);

    // The top chrome ignores pointer events. A full player must escape it.
    const overlays = document.createElement("div");
    overlays.className = "app-overlays-root";
    document.body.append(overlays);
    const expand = miniPlayer!.querySelector<HTMLButtonElement>('[aria-label="Полный аудиоплеер"]')!;
    expand.focus();
    expand.click();
    await settle();
    const modal = document.querySelector<HTMLElement>(".fap-modal")!;
    expect(modal).not.toBeNull();
    expect.soft(overlays.contains(modal)).toBe(true);
    expect.soft(modal.textContent).not.toContain("Текст песни");
    pressKey({ key: "Escape" });
    await settle();
    expect.soft(document.querySelector(".fap-modal")).toBeNull();
    expect.soft(document.activeElement === expand).toBe(true);
    overlays.remove();

    const speedBtn = miniPlayer!.querySelector<HTMLButtonElement>("button.amp-speed")!;
    expect(speedBtn.textContent?.trim()).toBe("1×");
    expect(audioEl.playbackRate).toBe(1);

    await fireEvent.click(speedBtn);
    await settle();
    expect(speedBtn.textContent?.trim()).toBe("1.5×");
    expect(audioEl.playbackRate).toBe(1.5);

    await fireEvent.click(speedBtn);
    await settle();
    expect(speedBtn.textContent?.trim()).toBe("2×");
    expect(audioEl.playbackRate).toBe(2);

    await fireEvent.click(speedBtn);
    await settle();
    expect(speedBtn.textContent?.trim()).toBe("1×");
    expect(audioEl.playbackRate).toBe(1);

    // Close stops and clears playback.
    const pauseSpy = vi.spyOn(audioEl, "pause").mockImplementation(() => {});
    const closeBtn = miniPlayer!.querySelector<HTMLButtonElement>("button.amp-close")!;
    await fireEvent.click(closeBtn);
    await settle();

    expect(pauseSpy).toHaveBeenCalled();
    expect(document.querySelector(".audio-mini-player")).toBeNull();

    // Scroll back to top: voice message is no longer playing.
    await scrollTo(scroller, 0);
    expect(waveform()?.getAttribute("data-playing")).toBe("false");
    expect(
      document.querySelector('.message[data-key="1"] button.voice-play')?.getAttribute("aria-label"),
    ).toBe("Воспроизвести");
  });
});
