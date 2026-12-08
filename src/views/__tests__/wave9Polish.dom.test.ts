import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup } from "@testing-library/svelte";
import { flushSync, mount, unmount } from "svelte";
import Chat from "../Chat.svelte";
import { activateAccount, type Message } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { onTestCleanup } from "../../lib/test-setup/cleanup";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wave 9 chat polish", () => {
  it("shows the exact pin count on the drawer button even for a single pin", async () => {
    stubCommand("pinned_summary", () => ({
      total: 12,
      latest: makeMessage(12, { text: "Latest pin" }),
    }));
    const manyView = mountChat({
      slot: "111",
      cached: [makeMessage(100, { text: "Head" })],
    });
    await settle();

    expect(document.querySelector(".pin-all")?.textContent?.trim()).toBe("12");
    manyView.unmount();

    stubCommand("pinned_summary", () => ({
      total: 1,
      latest: makeMessage(1, { text: "Single pin" }),
    }));
    mountChat({
      slot: "111",
      cached: [makeMessage(100, { text: "Head" })],
    });
    await settle();

    const singlePin = document.querySelector(".pin-all");
    expect(singlePin?.textContent?.trim()).toBe("1");
    expect(singlePin?.getAttribute("aria-label")).toBe("Все закреплённые сообщения (1)");
  });

  it("jumps to an unloaded pinned message via 1 messages_around RPC and shows 'Переход к сообщению…' after 250ms", async () => {
    vi.useFakeTimers();

    const around = deferredInvoke<Message[]>("messages_around");
    stubCommand("pinned_summary", () => ({
      total: 4,
      latest: makeMessage(10, { text: "Old pinned target" }),
    }));
    stubCommand("history", () => [makeMessage(200, { text: "Newest" })]);

    mountChat({
      slot: "111",
      cached: [makeMessage(200, { text: "Newest" })],
    });
    await settle();

    const scrolled: HTMLElement[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      scrolled.push(this);
    });

    const historyCallsBefore = callsOf("history").length;
    const pinBody = document.querySelector<HTMLButtonElement>(".pin-body");
    expect(pinBody).not.toBeNull();
    pinBody!.click();
    flushSync();

    // Delayed banner does not flash immediately before 250ms.
    expect(document.querySelector(".reveal-state")).toBeNull();

    vi.advanceTimersByTime(250);
    flushSync();

    const banner = document.querySelector(".reveal-state");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("Переход к сообщению…");
    expect(banner?.textContent).not.toContain("Поиск сообщения…");

    expect(callsOf("messages_around")).toHaveLength(1);
    expect(callsOf("messages_around")[0].args[0]).toEqual({
      slot: "111",
      peerId: 7,
      messageId: 10,
      limit: 50,
    });
    expect(callsOf("history")).toHaveLength(historyCallsBefore);

    around.resolve([
      makeMessage(11, { text: "After target" }),
      makeMessage(10, { text: "Old pinned target" }),
      makeMessage(9, { text: "Before target" }),
    ]);
    await settle();

    expect(callsOf("history")).toHaveLength(historyCallsBefore);
    expect(scrolled.some((el) => el.getAttribute("data-key") === "10")).toBe(true);
    expect(document.querySelector(".reveal-state")).toBeNull();
  });

  it("handles FLOOD_WAIT on open() with cached messages by scheduling a silent retry without showing .error", async () => {
    vi.useFakeTimers();

    let historyAttempt = 0;
    const cached = [makeMessage(1, { text: "Cached hello" })];
    stubCommand("history", () => {
      historyAttempt += 1;
      if (historyAttempt === 1) {
        throw { code: "FLOOD_WAIT", message: "FLOOD_WAIT_11", waitSeconds: 11 };
      }
      return [makeMessage(2, { text: "Fresh after wait" }), ...cached];
    });

    mountChat({ slot: "111", cached });
    await settle();

    expect(historyAttempt).toBe(1);
    expect(document.querySelector('.error[role="alert"]')).toBeNull();
    expect(document.body.textContent).not.toContain("Telegram просит подождать");

    vi.advanceTimersByTime(11_999);
    await settle();
    expect(historyAttempt).toBe(1);

    vi.advanceTimersByTime(1);
    await settle();
    expect(historyAttempt).toBe(2);
    expect(document.querySelector('.error[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("Fresh after wait");
  });

  it("renders .cleaner-icon-btn inside <header> when onclean is passed and invokes the callback", async () => {
    activateAccount("111");
    const onclean = vi.fn();
    const target = document.createElement("div");
    document.body.append(target);
    const comp = mount(Chat, {
      target,
      props: {
        dialog: makeDialog(),
        slot: "111",
        now: 1_700_000_000,
        onread: vi.fn(),
        onsent: vi.fn(),
        oninfo: vi.fn(),
        onforward: vi.fn(),
        onopenchat: vi.fn(),
        ondraft: vi.fn(),
        onjumped: vi.fn(),
        onclean,
      },
    });
    flushSync();
    onTestCleanup(() => {
      unmount(comp);
      flushSync();
    });
    await settle();

    const btn = target.querySelector<HTMLButtonElement>("header .cleaner-icon-btn");
    expect(btn).not.toBeNull();
    expect(btn?.getAttribute("aria-label")).toBe("Очистка сообщений");
    btn!.click();
    flushSync();
    expect(onclean).toHaveBeenCalledTimes(1);
  });
});
