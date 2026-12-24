import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { settings } from "../../lib/settings.svelte";

const fresh = (id: number, outgoing = false) =>
  makeMessage(id, { date: Math.floor(Date.now() / 1000), outgoing });
const arrival = (id: number) => document.querySelector(
  `[data-row-key="${id}"] .msg-bubble-col[data-arrival]`,
);
const typing = settings.neuralTyping.enabled;

afterEach(() => {
  settings.neuralTyping.enabled = typing;
  for (const flag of ["eco", "reducedMotion", "bgIdle"]) delete document.documentElement.dataset[flag];
});

describe("Chat live arrival motion", () => {
  it("enters once on a live row and ignores cached rows, late receipts and backfills", async () => {
    const { component } = mountChat({ cached: [fresh(2)] });
    await settle();
    expect(arrival(2)).toBeNull();
    const message = fresh(3, true);
    component.receive({ type: "message", peer: makePeer(), message });
    await settle();
    const bubble = arrival(3);
    expect(bubble).not.toBeNull();
    bubble!.firstElementChild!.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(arrival(3)).toBe(bubble);
    bubble!.dispatchEvent(new Event("animationend"));
    expect(arrival(3)).toBeNull();
    component.receive({ type: "outgoingQueue", peerId: 7, topicId: null, messages: [message, makeMessage(4)] });
    component.receive({ type: "message", peer: makePeer(), message: fresh(1) });
    await settle();
    expect(document.querySelectorAll("[data-row-key]")).toHaveLength(4);
    expect(document.querySelector("[data-arrival]")).toBeNull();
  });

  it("bounds simultaneous arrivals in a burst and releases cancelled entrances", async () => {
    const { component } = mountChat();
    await settle();
    // This spec checks the cap, not elapsed wall time on a busy CI worker.
    // Keep the 500 ms stale-frame behavior covered independently below.
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      for (let id = 1; id <= 12; id++) {
        component.receive({ type: "message", peer: makePeer(), message: fresh(id) });
      }
      await settle();
      expect(document.querySelectorAll("[data-arrival]")).toHaveLength(4);
      expect(arrival(8)).toBeNull();
      component.receive({ type: "message", peer: makePeer(), message: fresh(13) });
      await settle();
      expect(arrival(9)).toBeNull();
      expect(arrival(13)).not.toBeNull();
      expect(document.querySelectorAll("[data-arrival]")).toHaveLength(4);
      arrival(12)!.dispatchEvent(new Event("animationcancel"));
      expect(arrival(12)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it.each([{ age: 499, shown: true }, { age: 500, shown: false }])("honors the live entrance age boundary at $age ms", async ({ age, shown }) => {
    const { component } = mountChat();
    await settle();
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    try {
      component.receive({ type: "message", peer: makePeer(), message: fresh(1) });
      clock.mockReturnValue(1000 + age);
      await settle();
      expect(document.querySelector('[data-row-key="1"]')).not.toBeNull();
      expect(arrival(1) !== null).toBe(shown);
    } finally { clock.mockRestore(); }
  });

  it("respects the OS preference and resumes typing for the next live row", async () => {
    settings.neuralTyping.enabled = true;
    const { component } = mountChat();
    await settle();
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reduced = vi.spyOn(window, "matchMedia").mockImplementation(() => {
      Object.defineProperty(media, "matches", { value: true, configurable: true });
      return media;
    });
    try {
      component.receive({ type: "message", peer: makePeer(), message: fresh(1) });
      await settle();
      expect(arrival(1)).toBeNull();
      expect(document.querySelector(".nt-root")).toBeNull();
    } finally {
      reduced.mockRestore();
    }
    component.receive({ type: "message", peer: makePeer(), message: fresh(2) });
    await settle();
    expect(arrival(2)?.querySelector(".nt-root")).not.toBeNull();
  });

  it("does not replay a live arrival or start another while reading older rows", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    settings.neuralTyping.enabled = true;
    const { component, target } = mountChat({ cached: Array.from({ length: 120 }, (_, i) => makeMessage(i + 1)) });
    const scroller = target.querySelector<HTMLElement>(".messages")!;
    Object.defineProperties(scroller, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 120 * 72 },
    });
    const scroll = async (top: number) => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
      vi.advanceTimersToNextFrame();
      await settle();
    };
    await settle();
    component.receive({ type: "message", peer: makePeer(), message: fresh(121) });
    await settle();
    expect(arrival(121)?.querySelector(".nt-root")).not.toBeNull();
    await scroll(900);
    expect(target.querySelector('[data-row-key="121"]')).toBeNull();
    component.receive({ type: "message", peer: makePeer(), message: fresh(122) });
    await settle();
    expect(scroller.scrollTop).toBe(900);
    await scroll(scroller.scrollHeight - scroller.clientHeight);
    expect(target.querySelector('[data-row-key="121"]')).not.toBeNull();
    expect(target.querySelector('[data-row-key="122"]')).not.toBeNull();
    expect(target.querySelector("[data-arrival], .nt-root")).toBeNull();
  });

  it("uses only the centred reveal for a date jump", async () => {
    const today = fresh(2);
    const yesterday = new Date(today.date * 1000);
    yesterday.setDate(yesterday.getDate() - 1);
    mountChat({
      now: today.date,
      cached: [makeMessage(1, { date: yesterday.getTime() / 1000 }), today],
    });
    await settle();
    const scroller = document.querySelector<HTMLElement>(".messages")!;
    const scrollTo = vi.spyOn(scroller, "scrollTo");
    document.querySelector<HTMLButtonElement>(".day-btn")!.click();
    await settle();
    const presets = document.querySelectorAll<HTMLButtonElement>(".dj-preset");
    Array.from(presets).find((button) => button.textContent?.trim() === "Сегодня")!.click();
    await settle();
    expect(scrollTo).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    expect(document.querySelector(".message.flash")?.getAttribute("data-key")).toBe("2");
  });

  it.each(["reducedMotion", "eco", "bgIdle"])("skips motion under %s", async (flag) => {
    const { component } = mountChat();
    await settle();
    document.documentElement.dataset[flag] = "true";
    settings.neuralTyping.enabled = true;
    component.receive({ type: "message", peer: makePeer(), message: fresh(1) });
    await settle();
    expect(document.querySelector('[data-key="1"]')?.textContent).toContain("message 1");
    expect(document.querySelector("[data-arrival]")).toBeNull();
  });
});
