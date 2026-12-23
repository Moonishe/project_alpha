import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const eventListeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
let registration: Promise<void> | undefined;

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
    if (registration) await registration;
    const list = eventListeners.get(eventName) ?? [];
    list.push(handler);
    eventListeners.set(eventName, list);
    return () => {
      const cur = eventListeners.get(eventName);
      if (!cur) return;
      const idx = cur.indexOf(handler);
      if (idx >= 0) cur.splice(idx, 1);
    };
  }),
}));

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import CustomNotificationPopup from "../CustomNotificationPopup.svelte";
import type { CustomNotificationItem, CustomNotificationSnapshot } from "../ipc";
import { callsOf, deferredInvoke, lastCallOf, resetTauriMock, stubCommand } from "../test-setup/tauri";
import { settings } from "../settings.svelte";

function emitTauriEvent(eventName: string, payload: unknown): void {
  const handlers = [...(eventListeners.get(eventName) ?? [])];
  for (const handler of handlers) {
    handler({ payload });
  }
}

async function settle(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeItem(overrides: Partial<CustomNotificationItem> = {}): CustomNotificationItem {
  return {
    id: "n-1",
    replyKey: null,
    kind: "chat",
    title: "Алиса Иванова",
    body: "Привет! Как дела?",
    attribution: "",
    avatarDataUrl: null,
    canReply: true,
    allowMarkRead: true,
    redacted: false,
    silent: true,
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

let roCallback: ResizeObserverCallback | null = null;
const OriginalResizeObserver = globalThis.ResizeObserver;

class MockResizeObserver implements ResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    roCallback = cb;
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    roCallback = null;
  }
}

function triggerResize(height: number): void {
  const viewport = document.querySelector<HTMLElement>(".notify-viewport");
  if (!viewport || !roCallback) return;
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
    width: 376,
    height,
    top: 0,
    left: 0,
    right: 376,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  roCallback(
    [
      {
        target: viewport,
        contentRect: { height, width: 360 } as DOMRectReadOnly,
        borderBoxSize: [{ blockSize: height, inlineSize: 376 }] as unknown as ResizeObserverSize[],
        contentBoxSize: [{ blockSize: height, inlineSize: 360 }] as unknown as ResizeObserverSize[],
        devicePixelContentBoxSize: [],
      } as ResizeObserverEntry,
    ],
    {} as ResizeObserver,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTauriMock();
  eventListeners.clear();
  localStorage.clear();
  settings.customNotifySound = "mute";
  roCallback = null;
  globalThis.ResizeObserver = MockResizeObserver;
});

afterEach(() => {
  registration = undefined;
  cleanup();
  globalThis.ResizeObserver = OriginalResizeObserver;
  vi.useRealTimers();
});

describe("CustomNotificationPopup", () => {
  it("bootstraps on a stalled listener and resyncs after late registration", async () => {
    let ready!: () => void;
    registration = new Promise<void>(resolve => { ready = resolve; });
    stubCommand("notify_popup_bootstrap", { items: [makeItem({ id: "fallback" })] });
    const view = render(CustomNotificationPopup);
    await vi.advanceTimersByTimeAsync(1100);
    expect(view.container.querySelector('[data-notify-id="fallback"]')).not.toBeNull();
    const sync = deferredInvoke<CustomNotificationSnapshot>("notify_popup_bootstrap");
    ready();
    await settle();
    expect(callsOf("notify_popup_bootstrap")).toHaveLength(2);
    emitTauriEvent("notify-popup:update", { items: [makeItem({ id: "fresh" })] });
    sync.resolve({ items: [] });
    await settle();
    expect(view.container.querySelector('[data-notify-id="fresh"]')).not.toBeNull();
  });

  it("recovers after rejection and ignores a late fallback snapshot", async () => {
    registration = Promise.reject(new Error("offline"));
    const initial = deferredInvoke<CustomNotificationSnapshot>("notify_popup_bootstrap");
    const view = render(CustomNotificationPopup);
    await settle();
    registration = undefined;
    stubCommand("notify_popup_bootstrap", { items: [makeItem({ id: "recovered" })] });
    await vi.advanceTimersByTimeAsync(1500);
    initial.resolve({ items: [] });
    await settle();
    expect(eventListeners.get("notify-popup:update")).toHaveLength(1);
    expect(view.container.querySelector('[data-notify-id="recovered"]')).not.toBeNull();
    view.unmount();
    expect(eventListeners.get("notify-popup:update")).toHaveLength(0);
  });

  it.each([true, false])("keeps editor B isolated from reply A (success=%s)", async success => {
    stubCommand("notify_popup_bootstrap", { items: [makeItem({ id: "a" }), makeItem({ id: "b" })] });
    const view = render(CustomNotificationPopup);
    await settle();
    await fireEvent.click(view.getAllByText("Ответить")[0]);
    const input = view.getByPlaceholderText("Написать ответ…");
    await fireEvent.input(input, { target: { value: "first" } });
    const pending = deferredInvoke<void>("notify_popup_action");
    await fireEvent.keyDown(input, { key: "Enter" });
    await fireEvent.click(view.getByText("Ответить"));
    const second = view.getByPlaceholderText("Написать ответ…") as HTMLInputElement;
    await fireEvent.input(second, { target: { value: "other draft" } });
    if (success) pending.resolve(undefined);
    else pending.reject(new Error("first failed"));
    await settle();
    expect(second.isConnected).toBe(true);
    expect(second.value).toBe("other draft");
    expect(view.queryByRole("alert")).toBeNull();
    expect(lastCallOf("notify_popup_focus_reply")?.args[0]).toEqual({ active: true });
  });

  it("moves an unsent draft only across cards with the same reply key", async () => {
    stubCommand("notify_popup_bootstrap", { items: [makeItem({ id: "a", replyKey: "group" })] });
    const view = render(CustomNotificationPopup);
    await settle();
    await fireEvent.click(view.getByText("Ответить"));
    await fireEvent.input(view.getByPlaceholderText("Написать ответ…"), { target: { value: "draft" } });
    emitTauriEvent("notify-popup:update", { items: [makeItem({ id: "a2", replyKey: "group" })] });
    await settle();
    const field = view.getByPlaceholderText("Написать ответ…") as HTMLInputElement;
    expect(field.value).toBe("draft");
    expect(document.activeElement).toBe(field);
    expect(callsOf("notify_popup_action")).toHaveLength(0);
    emitTauriEvent("notify-popup:update", { items: [makeItem({ id: "b", replyKey: "other" })] });
    await settle();
    expect(view.queryByPlaceholderText("Написать ответ…")).toBeNull();
  });

  it("subscribes before bootstrap and keeps live updates ahead of late snapshots", async () => {
    let ready!: () => void;
    registration = new Promise<void>((resolve) => { ready = resolve; });
    const snapshot = deferredInvoke<CustomNotificationSnapshot>("notify_popup_bootstrap");
    const view = render(CustomNotificationPopup);
    await settle();
    expect(callsOf("notify_popup_bootstrap")).toHaveLength(0);
    ready();
    await settle();
    expect(callsOf("notify_popup_bootstrap")).toHaveLength(1);
    emitTauriEvent("notify-popup:update", { items: [makeItem({ id: "live" })] });
    snapshot.resolve({ items: [] });
    await settle();
    expect(view.container.querySelector('[data-notify-id="live"]')).not.toBeNull();
  });

  it("releases a late subscription without bootstrapping a closed popup", async () => {
    let ready!: () => void;
    registration = new Promise<void>((resolve) => { ready = resolve; });
    const view = render(CustomNotificationPopup);
    await settle();
    view.unmount();
    ready();
    await settle();
    expect(eventListeners.get("notify-popup:update") ?? []).toHaveLength(0);
    expect(callsOf("notify_popup_bootstrap")).toHaveLength(0);
  });

  it("still shows the initial cards if subscription fails", async () => {
    registration = Promise.reject(new Error("event registration failed"));
    stubCommand("notify_popup_bootstrap", { items: [makeItem({ id: "initial" })] });
    const view = render(CustomNotificationPopup);
    await settle();
    expect(callsOf("notify_popup_bootstrap")).toHaveLength(1);
    expect(view.container.querySelector('[data-notify-id="initial"]')).not.toBeNull();
  });

  it("renders avatar image, fallback initials monogram, group sender highlight, and non-default attribution", async () => {
    const snap: CustomNotificationSnapshot = {
      items: [
        makeItem({
          id: "c-1",
          title: "Рабочий чат",
          body: "илья мбарбус: нету 6.3",
          attribution: "Работа",
          avatarDataUrl: "data:image/png;base64,iVBORw0KGgo=",
        }),
        makeItem({
          id: "c-2",
          title: "Борис Петров",
          body: "Обычное сообщение без отправителя",
          attribution: "project_alpha",
          avatarDataUrl: null,
        }),
      ],
    };
    stubCommand("notify_popup_bootstrap", snap);

    render(CustomNotificationPopup);
    await settle();

    const cards = document.querySelectorAll<HTMLElement>(".notify-card");
    expect(cards).toHaveLength(2);

    // First card: real avatar, group sender highlight, attribution pill shown.
    const firstImg = cards[0].querySelector<HTMLImageElement>("img.avatar-img");
    expect(firstImg?.src).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(cards[0].querySelector(".card-sender")?.textContent).toBe("илья мбарбус:");
    expect(cards[0].querySelector(".card-body")?.textContent).toContain("нету 6.3");
    expect(cards[0].querySelector(".card-attribution")?.textContent).toBe("Работа");

    // Second card: initials fallback, default attribution suppressed, no sender span.
    expect(cards[1].querySelector("img.avatar-img")).toBeNull();
    expect(cards[1].querySelector(".avatar-initials")?.textContent?.trim()).toBe("БП");
    expect(cards[1].querySelector(".card-attribution")).toBeNull();
    expect(cards[1].querySelector(".card-sender")).toBeNull();
  });

  it("hides avatar, sender formatting, and action buttons for redacted notifications", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [
        makeItem({
          id: "red-1",
          title: "Новое сообщение",
          body: "Отправитель: скрытый текст",
          avatarDataUrl: "data:image/png;base64,iVBORw0KGgo=",
          canReply: true,
          allowMarkRead: true,
          redacted: true,
        }),
      ],
    });

    render(CustomNotificationPopup);
    await settle();

    const card = document.querySelector<HTMLElement>(".notify-card")!;
    expect(card.querySelector("img.avatar-img")).toBeNull();
    expect(card.querySelector(".avatar-brand")?.textContent?.trim()).toBe("α");
    expect(card.querySelector(".card-sender")).toBeNull();
    expect(card.querySelector(".card-actions")).toBeNull();
    expect(card.textContent).not.toContain("Ответить");
    expect(card.textContent).not.toContain("Прочитать");
  });

  it("dispatches open, mark_read, dismiss, and dismiss_all actions cleanly", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [
        makeItem({ id: "a-1", title: "Чат 1" }),
        makeItem({ id: "a-2", title: "Чат 2" }),
        makeItem({ id: "a-3", title: "Чат 3" }),
      ],
    });

    const view = render(CustomNotificationPopup);
    await settle();

    // Click card body -> open
    const firstMain = document.querySelector<HTMLButtonElement>('[data-notify-id="a-1"] .card-main')!;
    await fireEvent.click(firstMain);
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "a-1",
      action: "open",
      replyText: null,
    });

    // Click Прочитать -> mark_read (does not fire open)
    const markReadBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-notify-id="a-2"] button')].find(
      (btn) => btn.textContent?.includes("Прочитать"),
    )!;
    await fireEvent.click(markReadBtn);
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "a-2",
      action: "mark_read",
      replyText: null,
    });

    // Add another card via live event so dismiss_all appears (> 1 item)
    emitTauriEvent("notify-popup:update", {
      items: [makeItem({ id: "a-3", title: "Чат 3" }), makeItem({ id: "a-4", title: "Чат 4" })],
    });
    await settle();

    // Click × on a-3 -> dismiss
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-notify-id="a-3"] .card-close')!;
    await fireEvent.click(closeBtn);
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "a-3",
      action: "dismiss",
      replyText: null,
    });

    // Restore 2 cards and click Скрыть все -> dismiss_all
    emitTauriEvent("notify-popup:update", {
      items: [makeItem({ id: "a-4", title: "Чат 4" }), makeItem({ id: "a-5", title: "Чат 5" })],
    });
    await settle();
    await fireEvent.click(view.getByText("Скрыть все"));
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "",
      action: "dismiss_all",
      replyText: null,
    });
    expect(document.querySelectorAll(".notify-card")).toHaveLength(0);
  });

  it("handles inline quick reply focus, Enter submit, Escape cancel, and send error", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "r-1", title: "Алиса" })],
    });

    const view = render(CustomNotificationPopup);
    await settle();

    // Open reply
    await fireEvent.click(view.getByText("Ответить"));
    await settle();
    expect(lastCallOf("notify_popup_focus_reply")?.args[0]).toEqual({ active: true });

    const input = view.getByPlaceholderText("Написать ответ…") as HTMLInputElement;
    // Escape closes and releases focus
    await fireEvent.keyDown(input, { key: "Escape" });
    await settle();
    expect(view.queryByPlaceholderText("Написать ответ…")).toBeNull();
    expect(lastCallOf("notify_popup_focus_reply")?.args[0]).toEqual({ active: false });

    // Re-open reply, type text, simulate send failure -> inline error stays visible
    await fireEvent.click(view.getByText("Ответить"));
    await settle();
    const retryInput = view.getByPlaceholderText("Написать ответ…") as HTMLInputElement;
    await fireEvent.input(retryInput, { target: { value: "Скоро буду" } });
    const failing = deferredInvoke<void>("notify_popup_action");
    await fireEvent.keyDown(retryInput, { key: "Enter" });
    await settle();
    failing.reject(new Error("Нет сети"));
    await settle();

    expect(view.getByRole("alert").textContent).toContain("Нет сети");
    expect(view.getByPlaceholderText("Написать ответ…")).toBeTruthy();

    // Retry submit succeeds -> sends reply and releases focus
    await fireEvent.keyDown(view.getByPlaceholderText("Написать ответ…"), { key: "Enter" });
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "r-1",
      action: "reply",
      replyText: "Скоро буду",
    });
    expect(lastCallOf("notify_popup_focus_reply")?.args[0]).toEqual({ active: false });
    expect(document.querySelectorAll(".notify-card")).toHaveLength(0);
  });

  it("pauses auto-dismiss timer on hover and while inline reply is open", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "t-1", title: "Таймер" })],
    });

    const view = render(CustomNotificationPopup);
    await settle();

    const card = document.querySelector<HTMLElement>('[data-notify-id="t-1"]')!;

    // Advance 3s, then hover for 10s -> must NOT dismiss
    await vi.advanceTimersByTimeAsync(3000);
    await fireEvent.mouseEnter(card);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(callsOf("notify_popup_action")).toHaveLength(0);

    // Open reply and unhover -> still paused for 10s while reply is open
    await fireEvent.click(view.getByText("Ответить"));
    await fireEvent.mouseLeave(card);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(callsOf("notify_popup_action")).toHaveLength(0);

    // Close reply with Escape -> remaining ~3.5s resumes and dismisses
    await fireEvent.keyDown(view.getByPlaceholderText("Написать ответ…"), { key: "Escape" });
    await settle();
    await vi.advanceTimersByTimeAsync(3400);
    await settle();
    expect(callsOf("notify_popup_action")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(300);
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "t-1",
      action: "dismiss",
      replyText: null,
    });
  });

  it("reports stack height via notifyPopupResize and reports 0 when empty", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "h-1", title: "Высота" })],
    });

    render(CustomNotificationPopup);
    await settle();

    triggerResize(124.2);
    await settle();
    expect(lastCallOf("notify_popup_resize")?.args[0]).toEqual({ height: 125 });

    // Dismissing the last card reports 0 so no click-blocking zone remains
    emitTauriEvent("notify-popup:update", { items: [] });
    await settle();
    expect(lastCallOf("notify_popup_resize")?.args[0]).toEqual({ height: 0 });
  });

  it("keeps notification visible with inline error and retry when mark_read fails (R25-1)", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "mr-1", title: "Алиса" })],
    });

    const view = render(CustomNotificationPopup);
    await settle();

    const failing = deferredInvoke<void>("notify_popup_action");
    await fireEvent.click(view.getByText("Прочитать"));
    await settle();

    // Still visible while pending
    expect(document.querySelector('[data-notify-id="mr-1"]')).not.toBeNull();

    failing.reject(new Error("Аккаунт недоступен"));
    await settle();

    // Preserved with error and Retry; auto-dismiss timer paused
    expect(document.querySelector('[data-notify-id="mr-1"]')).not.toBeNull();
    expect(view.getByRole("alert").textContent).toContain("Аккаунт недоступен");
    await vi.advanceTimersByTimeAsync(15_000);
    await settle();
    expect(document.querySelector('[data-notify-id="mr-1"]')).not.toBeNull();

    // Retry succeeds -> card is dismissed
    await fireEvent.click(view.getByRole("button", { name: "Повторить" }));
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "mr-1",
      action: "mark_read",
      replyText: null,
    });
    expect(document.querySelector('[data-notify-id="mr-1"]')).toBeNull();
  });

  it("pauses auto-dismiss timer while keyboard focus is inside a card and resumes on focusout (R25-2)", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "f-1", title: "Фокус 1" }), makeItem({ id: "f-2", title: "Фокус 2" })],
    });

    render(CustomNotificationPopup);
    await settle();

    const card = document.querySelector<HTMLElement>('[data-notify-id="f-1"]')!;
    const mainBtn = card.querySelector<HTMLButtonElement>(".card-main")!;

    await vi.advanceTimersByTimeAsync(3000);
    mainBtn.focus();
    await fireEvent.focusIn(mainBtn);
    await settle();

    // Card 1 stays alive while focused; Card 2 still expires after 6.5s
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(document.querySelector('[data-notify-id="f-1"]')).not.toBeNull();
    expect(document.querySelector('[data-notify-id="f-2"]')).toBeNull();

    // Moving focus out resumes the remaining ~3.5s timer
    mainBtn.blur();
    await fireEvent.focusOut(mainBtn, { relatedTarget: document.body });
    await settle();

    await vi.advanceTimersByTimeAsync(3400);
    await settle();
    expect(document.querySelector('[data-notify-id="f-1"]')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(300);
    await settle();
    expect(document.querySelector('[data-notify-id="f-1"]')).toBeNull();
  });

  it("ignores quick-reply Enter and Escape during IME composition (R35-2)", async () => {
    stubCommand("notify_popup_bootstrap", {
      items: [makeItem({ id: "ime-1", title: "IME" })],
    });

    const view = render(CustomNotificationPopup);
    await settle();

    await fireEvent.click(view.getByText("Ответить"));
    await settle();

    const input = view.getByPlaceholderText("Написать ответ…") as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "こんにちは" } });

    await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    await fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    await settle();

    expect(callsOf("notify_popup_action")).toHaveLength(0);
    expect(view.getByPlaceholderText("Написать ответ…")).toBeTruthy();

    // Non-composing Enter submits normally
    await fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(lastCallOf("notify_popup_action")?.args[0]).toEqual({
      id: "ime-1",
      action: "reply",
      replyText: "こんにちは",
    });
  });
});
