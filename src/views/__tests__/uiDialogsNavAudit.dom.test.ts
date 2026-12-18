import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, mount, tick, unmount } from "svelte";
import Main from "../Main.svelte";
import DialogList from "../DialogList.svelte";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { settings } from "../../lib/settings.svelte";
import { stubCommand } from "../../lib/test-setup/tauri";

const me = { id: 42, name: "Alice", username: null, phone: null, photoId: null };

beforeEach(() => {
  localStorage.clear();
  stubCommand("cached_dialogs", () => []);
  stubCommand("load_dialogs", () => ({ dialogs: [], done: true, start: 0, resync_id: 1 }));
  stubCommand("folders", () => []);
  stubCommand("accounts_list", () => [
    { slot: "42", userId: 42, name: "Alice", username: null, phone: null, photoId: null, unread: 0, online: true },
  ]);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
});

afterEach(() => {
  cleanup();
  vi.doUnmock("../../lib/QuickSwitcherModal.svelte");
  vi.restoreAllMocks();
});

describe("R01-1: Main modal account menu accessibility and inert background", () => {
  it("declares role=dialog aria-modal=true around inner nav, makes .layout inert while open, and restores focus on Escape", async () => {
    const view = render(Main, { props: { me, onstate: vi.fn() } });
    await settle();

    const layout = view.container.querySelector<HTMLElement>(".layout")!;
    const opener = screen.getByRole("button", { name: "Меню" });
    opener.focus();
    expect(layout.inert).toBe(false);

    await fireEvent.click(opener);
    await settle();

    const dialog = screen.getByRole("dialog", { name: "Меню" });
    const nav = screen.getByRole("navigation", { name: "Меню" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.contains(nav)).toBe(true);
    expect(layout.inert).toBe(true);
    expect(layout.getAttribute("aria-hidden")).toBe("true");

    await fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();

    expect(screen.queryByRole("dialog", { name: "Меню" })).toBeNull();
    expect(layout.inert).toBe(false);
    expect(layout.getAttribute("aria-hidden")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("R08-1: Main Quick Switcher loading and import-failure fallback", () => {
  it("renders visible loading feedback while QuickSwitcher chunk loads and Retry/Close on failure", async () => {
    const actualQuickSwitcher = await vi.importActual<typeof import("../../lib/QuickSwitcherModal.svelte")>(
      "../../lib/QuickSwitcherModal.svelte",
    );
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const failingLoad = vi.fn(async () => {
      await firstGate;
      throw new Error("chunk failed");
    });
    vi.doMock("../../lib/QuickSwitcherModal.svelte", failingLoad);
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      render(Main, { props: { me, onstate: vi.fn() } });
      await settle();

      const openBtn = screen.getByRole("button", { name: /Быстрый переход/ });
      await fireEvent.click(openBtn);
      await vi.waitFor(() => expect(failingLoad).toHaveBeenCalledOnce());
      await tick();
      flushSync();

      const dialog = screen.getByRole("dialog", { name: "Быстрый переход" });
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.querySelector('[role="status"]')?.textContent).toContain("Загрузка быстрого перехода");

      releaseFirst();
      await settle();

      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Не удалось загрузить быстрый переход");

      vi.doMock("../../lib/QuickSwitcherModal.svelte", () => actualQuickSwitcher);
      const retryBtn = screen.getByRole("button", { name: "Повторить" });
      await fireEvent.click(retryBtn);
      await settle();

      expect(document.querySelector(".qs-card")).not.toBeNull();
    } finally {
      releaseFirst();
      logSpy.mockRestore();
      vi.doUnmock("../../lib/QuickSwitcherModal.svelte");
    }
  });
});

describe("R02-1 & R12-1: DialogList compact accessible names and full-name title reveal", () => {
  function mountDialogList(compact: boolean) {
    const target = document.createElement("div");
    document.body.append(target);
    const dialogs = [
      makeDialog({ id: 10, title: "Очень длинное название рабочего канала отдела разработки", unread: 4, muted: true }),
      makeDialog({ id: 11, title: "Анна Смирнова", unread: 0, unreadMark: true }),
    ];
    const inst = mount(DialogList, {
      target,
      props: {
        dialogs,
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        compact,
        onopen: vi.fn(),
        onopenmessage: vi.fn(),
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
      },
    });
    flushSync();
    return {
      target,
      unmount: () => {
        unmount(inst);
        target.remove();
      },
    };
  }

  it("gives compact dialog buttons an explicit aria-label with full chat title and status", async () => {
    const view = mountDialogList(true);
    try {
      await tick();
      const first = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="10"]')!;
      const second = view.target.querySelector<HTMLButtonElement>('[data-dialog-id="11"]')!;

      expect(first.getAttribute("aria-label")).toBe(
        "Очень длинное название рабочего канала отдела разработки, непрочитанных 4, без звука",
      );
      expect(second.getAttribute("aria-label")).toBe("Анна Смирнова, не прочитан");
      expect(first.querySelector(".ava")?.getAttribute("aria-hidden")).toBe("true");
    } finally {
      view.unmount();
    }
  });

  it("exposes full chat title via title attribute on .title in normal mode and hides it in streamer mode", async () => {
    const prevStreamer = settings.streamerMode;
    const view = mountDialogList(false);
    try {
      await tick();
      const titleSpan = view.target.querySelector<HTMLElement>('[data-dialog-id="10"] .title')!;
      expect(titleSpan.getAttribute("title")).toBe("Очень длинное название рабочего канала отдела разработки");

      settings.streamerMode = true;
      await settle();
      expect(titleSpan.getAttribute("title")).toBeNull();
    } finally {
      settings.streamerMode = prevStreamer;
      view.unmount();
    }
  });
});
