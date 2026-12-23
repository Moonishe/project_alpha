import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import BirthdaysPill from "../BirthdaysPill.svelte";
import WelcomeIntro from "../WelcomeIntro.svelte";
import {
  foreignLayerOpen,
  layerAboveBirthdaysOpen,
  layerAboveCompactSearchOpen,
  layerOpen,
  modalOpen,
  overlayAboveDrawerOpen,
} from "../overlay";
import { activateAccount, type AccountInfo, type Dialog } from "../ipc";
import { settings } from "../settings.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.reducedMotion;
  delete document.documentElement.dataset.eco;
  delete document.documentElement.dataset.hq;
  delete document.documentElement.dataset.bgIdle;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("R02-2: QuickChatsDock unread badge scales with --text-scale", () => {
  it("uses --text-scale for .chip-badge font-size and dimensions instead of fixed 9px", () => {
    const src = readFileSync(resolve(process.cwd(), "src/lib/QuickChatsDock.svelte"), "utf8");
    const badgeBlock = src.match(/\.chip-badge\s*\{[\s\S]*?\}/)?.[0] ?? "";
    expect(badgeBlock).toContain("--text-scale");
    expect(badgeBlock).not.toMatch(/font-size:\s*9px/);
    expect(badgeBlock).not.toMatch(/height:\s*14px/);
  });
});

describe("R08-2: QuickSwitcherModal exact command ranking", () => {
  it("ranks exact command 'Настройки' above chats with preview or prefix matches so Enter runs the command", async () => {
    const dialogs: Dialog[] = [
      makeDialog({ id: 1, title: "Чат с коллегой", lastText: "Посмотри настройки проекта" }),
      makeDialog({ id: 2, title: "Настройки сервера", lastText: "Ок" }),
      makeDialog({ id: 3, title: "Случайный чат", lastText: "н а с т р о й к и" }),
    ];
    const onopenchat = vi.fn();
    const onopensettings = vi.fn();
    render(QuickSwitcherModal, {
      props: {
        dialogs,
        folders: [],
        accounts: [],
        activeSlot: "1",
        theme: "dark",
        onclose: vi.fn(),
        onopenchat,
        onselectfolder: vi.fn(),
        onswitchaccount: vi.fn(),
        onopensaved: vi.fn(),
        onopensettings,
        onopencontacts: vi.fn(),
        onopencleaner: vi.fn(),
        ontoggletheme: vi.fn(),
      },
    });
    await settle();

    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    await fireEvent.input(input, { target: { value: "Настройки" } });
    await settle();

    const titles = [...document.querySelectorAll<HTMLElement>('[role="option"] .qs-title')].map(
      (el) => el.textContent?.trim(),
    );
    expect(titles[0]).toBe("Настройки");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();

    expect(onopensettings).toHaveBeenCalledTimes(1);
    expect(onopenchat).not.toHaveBeenCalled();
  });
});

describe("R22-1: ForwardPicker cross-account pagination and boundary feedback", () => {
  const accounts: AccountInfo[] = [
    { slot: "1", userId: 1, name: "Основной", username: null, phone: null, photoId: null, unread: 0, online: true },
    { slot: "2", userId: 2, name: "Рабочий", username: null, phone: null, photoId: null, unread: 0, online: true },
  ];

  it("loads additional server pages beyond initial page and distinguishes partial vs final empty search", async () => {
    activateAccount("1");
    stubCommand("cached_dialogs", () => []);
    let pageCalls = 0;
    stubCommand("load_dialogs", (args: unknown[]) => {
      const payload = (args[0] ?? {}) as { reset?: boolean; slot?: string };
      pageCalls += 1;
      if (pageCalls === 1) {
        expect(payload.reset).toBe(true);
        return {
          dialogs: [makeDialog({ id: 201, title: "Первый чат" })],
          done: false,
          start: 0,
          resync_id: 1,
        };
      }
      expect(payload.reset).toBe(false);
      return {
        dialogs: [
          makeDialog({ id: 201, title: "Первый чат" }),
          makeDialog({ id: 202, title: "Скрытый целевой чат" }),
        ],
        done: true,
        start: 1,
        resync_id: 1,
      };
    });

    const onpick = vi.fn();
    const view = render(ForwardPicker, {
      props: { dialogs: [], accounts, activeSlot: "1", onpick, onclose: vi.fn() },
    });
    await settle();

    await fireEvent.click(view.getByText("Рабочий"));
    await view.findByText("Первый чат");

    // Partial search distinguishes unloaded pages from final empty result.
    await fireEvent.input(view.getByRole("searchbox"), { target: { value: "Скрытый целевой" } });
    await settle();
    expect(view.getByText("Среди загруженных чатов ничего не найдено")).toBeTruthy();

    // Load next server page via loadDialogs(false, slot).
    await fireEvent.click(view.getByRole("button", { name: "Загрузить ещё чаты" }));
    const found = await view.findByText("Скрытый целевой чат");
    expect(found).toBeTruthy();
    expect(callsOf("load_dialogs")).toHaveLength(2);
    expect(view.queryByRole("button", { name: "Загрузить ещё чаты" })).toBeNull();

    // Once done: true, unmatched query shows final empty state without load-more hint.
    await fireEvent.input(view.getByRole("searchbox"), { target: { value: "Точно нет такого" } });
    await settle();
    expect(view.getByText("Ничего не найдено")).toBeTruthy();
  });

  it("preserves already loaded foreign dialogs and allows retry when loading the next page fails", async () => {
    activateAccount("1");
    stubCommand("cached_dialogs", () => [makeDialog({ id: 301, title: "Из кэша" })]);
    let fail = true;
    stubCommand("load_dialogs", () => {
      if (fail) throw new Error("Временный сбой");
      return {
        dialogs: [makeDialog({ id: 302, title: "С сервера" })],
        done: true,
        start: 0,
        resync_id: 1,
      };
    });

    const view = render(ForwardPicker, {
      props: { dialogs: [], accounts, activeSlot: "1", onpick: vi.fn(), onclose: vi.fn() },
    });
    await settle();

    await fireEvent.click(view.getByText("Рабочий"));
    await view.findByText("Из кэша");

    await fireEvent.click(view.getByRole("button", { name: "Загрузить ещё чаты" }));
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("Временный сбой");
    expect(view.getByText("Из кэша")).toBeTruthy();

    fail = false;
    await fireEvent.click(view.getByRole("button", { name: "Повторить загрузку" }));
    await view.findByText("С сервера");
    expect(view.getByText("Из кэша")).toBeTruthy();
  });
});

describe("R24-2: BirthdaysPill error preservation and reconnect recovery", () => {
  it("shows a compact retry control on initial error and recovers automatically on reconnect", async () => {
    const prevShow = settings.showBirthdaysPill;
    settings.showBirthdaysPill = true;
    const today = new Date();
    let shouldFail = true;
    stubCommand("upcoming_birthdays", () => {
      if (shouldFail) throw new Error("Network offline");
      return [
        {
          peerId: 55,
          name: "Елена",
          photoId: null,
          day: today.getDate(),
          month: today.getMonth() + 1,
          year: 1994,
        },
      ];
    });

    try {
      const view = render(BirthdaysPill, {
        props: { slot: "1", online: false, onopenchat: vi.fn() },
      });

      const retry = await view.findByRole("button", { name: /Не удалось загрузить дни рождения/ });
      expect(retry).toBeTruthy();

      shouldFail = false;
      await view.rerender({ slot: "1", online: true, onopenchat: vi.fn() });

      await waitFor(() => {
        expect(view.container.textContent).toContain("Сегодня");
      });
    } finally {
      settings.showBirthdaysPill = prevShow;
    }
  });

  it("preserves previously loaded birthdays for the same slot when a refresh errors", async () => {
    const prevShow = settings.showBirthdaysPill;
    settings.showBirthdaysPill = true;
    const today = new Date();
    let call = 0;
    stubCommand("upcoming_birthdays", () => {
      call += 1;
      if (call === 1) {
        return [
          {
            peerId: 77,
            name: "Дмитрий",
            photoId: null,
            day: today.getDate(),
            month: today.getMonth() + 1,
            year: 1990,
          },
        ];
      }
      if (call === 2) throw new Error("Transient RPC failure");
      return [
        {
          peerId: 78,
          name: "Ирина",
          photoId: null,
          day: today.getDate(),
          month: today.getMonth() + 1,
          year: 1991,
        },
      ];
    });

    try {
      const view = render(BirthdaysPill, {
        props: { slot: "1", online: true, onopenchat: vi.fn() },
      });

      await waitFor(() => {
        expect(view.container.textContent).toContain("Сегодня");
      });

      // Drop offline then come back online; even if a refresh fails, existing birthdays remain visible.
      await view.rerender({ slot: "1", online: false, onopenchat: vi.fn() });
      await view.rerender({ slot: "1", online: true, onopenchat: vi.fn() });
      await settle();

      expect(callsOf("upcoming_birthdays")).toHaveLength(2);
      expect(view.container.textContent).toContain("Сегодня");
      await fireEvent.click(view.getByRole("button", { name: /Дни рождения:/ }));
      expect(view.getByRole("alert").textContent).toContain("Не удалось обновить");

      await fireEvent.click(view.getByRole("button", { name: "Повторить" }));
      await waitFor(() => expect(callsOf("upcoming_birthdays")).toHaveLength(3));
      await waitFor(() => expect(view.getByText("Ирина")).toBeTruthy());
      expect(view.queryByRole("alert")).toBeNull();
    } finally {
      settings.showBirthdaysPill = prevShow;
    }
  });
});

describe("R24-3 & overlay.ts: WelcomeIntro overlay registration, inert background, and DLP/feed priority", () => {
  it("registers blocking WelcomeIntro across all 6 overlay lists, marks sibling main inert, focuses Skip, and blocks Alt+ArrowDown", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const host = document.createElement("div");
    const main = document.createElement("main");
    main.innerHTML = '<button type="button">Chat button</button>';
    host.append(main);
    document.body.append(host);

    const onfinish = vi.fn();
    render(WelcomeIntro, { target: host, props: { replay: true, onfinish } });
    await settle();

    const dialog = host.querySelector<HTMLElement>(".welcome-root.welcome-blocking");
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-label")).toBe("Приветствие project_alpha");
    expect(main.inert).toBe(true);

    // Registered in all 6 overlay.ts lists.
    expect(layerOpen()).toBe(true);
    expect(foreignLayerOpen()).toBe(true);
    expect(modalOpen()).toBe(true);
    expect(overlayAboveDrawerOpen()).toBe(true);
    expect(layerAboveCompactSearchOpen()).toBe(true);
    expect(layerAboveBirthdaysOpen()).toBe(true);
    expect(overlayAboveDrawerOpen(dialog)).toBe(false);

    // Initial focus moves to Skip button; Alt+ArrowDown does not leak to background.
    const skipBtn = host.querySelector<HTMLButtonElement>(".skip-pill")!;
    expect(document.activeElement).toBe(skipBtn);

    const leaked = vi.fn();
    window.addEventListener("keydown", leaked);
    try {
      const altDown = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      skipBtn.dispatchEvent(altDown);
      expect(altDown.defaultPrevented).toBe(true);
      expect(leaked).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", leaked);
    }

    // Escape peels WelcomeIntro and releases inert + overlay stack.
    await fireEvent.keyDown(skipBtn, { key: "Escape" });
    await settle();
    expect(onfinish).toHaveBeenCalledWith("skip");
    expect(main.inert).toBe(false);
    expect(modalOpen()).toBe(false);
  });

  it("enforces DLP priority above context menu regardless of DOM order and registers .channel-feed-wrap", () => {
    const dlp = document.createElement("div");
    dlp.className = "dlp-overlay";
    const menu = document.createElement("div");
    menu.className = "menu";
    menu.setAttribute("role", "menu");
    // Mirror App.svelte DOM order where ContextMenu mounts after Main/PluginDlpModal.
    document.body.append(dlp, menu);

    expect(overlayAboveDrawerOpen(menu)).toBe(true);
    expect(overlayAboveDrawerOpen(dlp)).toBe(false);

    const lock = document.createElement("div");
    lock.className = "lock-overlay";
    document.body.append(lock);
    expect(overlayAboveDrawerOpen(dlp)).toBe(true);
    expect(overlayAboveDrawerOpen(lock)).toBe(false);

    dlp.remove();
    menu.remove();
    lock.remove();

    const lowerModal = document.createElement("div");
    lowerModal.className = "modal";
    const feedWrap = document.createElement("div");
    feedWrap.className = "channel-feed-wrap";
    const feedInner = document.createElement("div");
    feedInner.className = "modal channel-feed-modal";
    feedWrap.append(feedInner);
    document.body.append(lowerModal, feedWrap);

    expect(layerOpen()).toBe(true);
    expect(foreignLayerOpen()).toBe(true);
    expect(modalOpen()).toBe(true);
    expect(layerAboveCompactSearchOpen()).toBe(true);
    expect(layerAboveBirthdaysOpen()).toBe(true);
    expect(overlayAboveDrawerOpen(feedWrap)).toBe(false);
  });
});
