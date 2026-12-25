import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync, mount, unmount } from "svelte";
import { activateAccount, type Message } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { click, messageMenuAction, settle, typeInto } from "../../lib/test-setup/chat";
import { onTestCleanup } from "../../lib/test-setup/cleanup";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { componentCss, declaration, mediaBlock, ruleBody } from "../../lib/test-setup/styleCheck";
import Chat from "../Chat.svelte";
import chatSource from "../Chat.svelte?raw";

function mountHeaderChat(options: {
  cached?: Message[];
  otherUnreadCount?: number;
  onnextunread?: () => void;
} = {}) {
  const slot = "111";
  activateAccount(slot);
  const dialog = makeDialog();
  if (options.cached) {
    deferredInvoke<Message[]>("cached_history").resolve([...options.cached].reverse());
  }
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(Chat, {
    target,
    props: {
      dialog,
      slot,
      now: 1_700_000_000,
      otherUnreadCount: options.otherUnreadCount ?? 0,
      onnextunread: options.onnextunread,
      onread: vi.fn(),
      onsent: vi.fn(),
      oninfo: vi.fn(),
      onforward: vi.fn(),
      onopenchat: vi.fn(),
      ondraft: vi.fn(),
      onjumped: vi.fn(),
    },
  });
  flushSync();
  onTestCleanup(() => {
    unmount(component);
    flushSync();
  });
  return { component, target, dialog };
}

beforeEach(() => {
  localStorage.clear();
  settings.chatHeaderStyle = "capsule";
  settings.chatHeaderUnreadBadge = true;
  settings.chatEnterAnim = true;
});

afterEach(() => {
  vi.useRealTimers();
  settings.chatHeaderStyle = "capsule";
  settings.chatHeaderUnreadBadge = true;
  settings.chatEnterAnim = true;
});

describe("Chat iOS adaptive header, search navigation & selection bar", () => {
  it("renders split-capsule slots in capsule mode and omits .ios-capsule in bar mode", async () => {
    settings.chatHeaderStyle = "capsule";
    mountHeaderChat({ cached: [makeMessage(1)] });
    await settle();

    const header = document.querySelector<HTMLElement>("header");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("ios-capsule")).toBe(true);
    expect(header?.classList.contains("glass-surface")).toBe(false);
    expect(header?.querySelector(".header-peer-slot")?.classList.contains("glass-surface")).toBe(true);
    expect(header?.querySelector(".header-actions-slot")?.classList.contains("glass-surface")).toBe(true);

    settings.chatHeaderStyle = "bar";
    await settle();

    expect(header?.classList.contains("ios-capsule")).toBe(false);
    expect(header?.classList.contains("glass-surface")).toBe(true);
    expect(header?.querySelector(".header-peer-slot")?.classList.contains("glass-surface")).toBe(false);
    expect(header?.querySelector(".header-actions-slot")?.classList.contains("glass-surface")).toBe(false);
  });

  it("renders unread badge (12 and 99+) when enabled and invokes onnextunread on click", async () => {
    const onnextunread = vi.fn();
    mountHeaderChat({
      cached: [makeMessage(1)],
      otherUnreadCount: 12,
      onnextunread,
    });
    await settle();

    const pill = document.querySelector<HTMLButtonElement>("button.header-unread-pill");
    expect(pill).not.toBeNull();
    expect(pill?.querySelector(".unread-badge-num")?.textContent).toBe("12");

    pill!.click();
    flushSync();
    expect(onnextunread).toHaveBeenCalledTimes(1);

    settings.chatHeaderUnreadBadge = false;
    await settle();
    expect(document.querySelector(".header-unread-pill")).toBeNull();

    settings.chatHeaderUnreadBadge = true;
    await settle();
    const { target } = mountHeaderChat({
      cached: [makeMessage(2)],
      otherUnreadCount: 150,
      onnextunread,
    });
    await settle();
    const badge99 = target.querySelector<HTMLElement>(".unread-badge-num");
    expect(badge99?.textContent).toBe("99+");
  });

  it("navigates search results with chevron-down, chevron-up, and Enter", async () => {
    vi.useFakeTimers();
    const hits = [
      makeMessage(10, { text: "alpha needle" }),
      makeMessage(20, { text: "beta needle" }),
    ];
    stubCommand("search_chat", { messages: hits, nextCursor: null, hasMore: false });
    stubCommand("history_around", hits);

    mountHeaderChat({ cached: hits });
    await settle();

    click("button.search-btn");
    await settle();

    typeInto('.chat-search input[type="search"]', "needle");
    await vi.advanceTimersByTimeAsync(400);
    await settle();

    const countEl = () => document.querySelector<HTMLElement>(".cs-count")?.textContent?.trim();
    expect(countEl()).toBe("1/2");

    const prevBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Предыдущее совпадение"]')!;
    const nextBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Следующее совпадение"]')!;
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.disabled).toBe(false);

    nextBtn.click();
    await settle();
    expect(countEl()).toBe("2/2");

    prevBtn.click();
    await settle();
    expect(countEl()).toBe("1/2");

    const searchInput = document.querySelector<HTMLInputElement>('.chat-search input[type="search"]')!;
    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }),
    );
    await settle();
    expect(countEl()).toBe("2/2");

    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await settle();
    expect(countEl()).toBe("1/2");
  });

  it("preserves .select-bar, .sb-count (Выбрано: N), and selection action buttons", async () => {
    mountHeaderChat({ cached: [makeMessage(1), makeMessage(2)] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();

    const selectBar = document.querySelector<HTMLElement>(".select-bar");
    expect(selectBar).not.toBeNull();
    expect(selectBar?.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");

    const buttonLabels = [...selectBar!.querySelectorAll<HTMLButtonElement>("button.ghost")].map((b) =>
      b.textContent?.trim(),
    );
    expect(buttonLabels).toEqual(["Копировать", "Переслать", "Удалить"]);
    // In a narrow pane only the icons and the numeric count are visible.
    expect(selectBar?.querySelector(".sb-count")?.getAttribute("aria-label")).toBe("Выбрано: 1");
    for (const button of selectBar!.querySelectorAll<HTMLButtonElement>("button.ghost")) {
      expect(button.getAttribute("aria-label")).toBe(button.textContent?.trim());
      expect(button.title).toBe(button.getAttribute("aria-label"));
    }
  });

  it("filters the loaded chat search matches by type and resets navigation", async () => {
    vi.useFakeTimers();
    const hits = [
      makeMessage(10, { kind: "photo", text: "needle photo" }),
      makeMessage(20, { kind: "document", text: "needle document" }),
      makeMessage(30, { kind: "text", text: "needle https://example.com" }),
      makeMessage(40, { kind: "voice", text: "needle voice" }),
    ];
    stubCommand("search_chat", { messages: hits, nextCursor: null, hasMore: false });
    const { target } = mountHeaderChat({ cached: hits });
    await settle();
    click("button.search-btn");
    await settle();
    typeInto('.chat-search input[type="search"]', "needle");
    await vi.advanceTimersByTimeAsync(400);
    await settle();
    click('button[aria-label="Следующее совпадение"]');
    await settle();

    const filter = target.querySelector<HTMLSelectElement>('select[aria-label="Тип совпадений"]');
    expect(filter).not.toBeNull();
    const results = () => [...target.querySelectorAll(".cs-hit .cs-text")].map((hit) => hit.textContent?.trim());
    for (const [value, match] of [
      ["photo", "needle photo"],
      ["document", "needle document"],
      ["link", "needle https://example.com"],
      ["voice", "needle voice"],
    ]) {
      filter!.value = value;
      filter!.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(400);
      await settle();
      expect(results()).toEqual([match]);
      expect(target.querySelector(".cs-count")?.textContent?.trim()).toBe("1/1");
    }

    click('button[aria-label="Закрыть поиск"]');
    click("button.search-btn");
    await settle();
    expect(target.querySelector<HTMLSelectElement>('select[aria-label="Тип совпадений"]')?.value).toBe("all");
  });

  it("keeps .peer hover cohesive without an inner cutout and boosts header glass readability", () => {
    const css = componentCss(chatSource);

    expect(declaration(ruleBody(css, ".header-peer-slot"), "padding")).toBe("3px 10px 3px 6px");
    expect(declaration(ruleBody(css, ".peer"), "padding")).toBe("2px 6px 2px 2px");
    expect(declaration(ruleBody(css, ".peer:hover"), "background")).toBe("transparent");
    expect(declaration(ruleBody(css, ".peer:hover"), "box-shadow")).toBe("none");
    expect(declaration(ruleBody(css, ".peer:focus-visible"), "outline")).toBe("2px solid var(--accent)");

    const hoverLift = ruleBody(css, "header.ios-capsule .header-peer-slot:has(.peer:hover)");
    expect(declaration(hoverLift, "box-shadow")).toContain("var(--accent)");
    expect(declaration(hoverLift, "filter")).toBeNull();

    const glassHeader = ruleBody(css, "header:not(.ios-capsule).glass-surface");
    expect(declaration(glassHeader, "--chat-header-surface-alpha")).toContain(
      "clamp(0.54, calc(var(--glass-surface-alpha, 0.38) * 0.62 + 0.40), 0.98)",
    );
    expect(declaration(glassHeader, "background-color")).toContain("var(--chat-header-surface-alpha)");
    for (const property of ["backdrop-filter", "-webkit-backdrop-filter"]) {
      expect(declaration(glassHeader, property)).toBe(
        "var(--lg-filter, var(--chat-bar-blur, var(--glass-panel-blur, var(--glass-blur))))",
      );
    }
    const glassMedia = mediaBlock(css, "(prefers-reduced-transparency: no-preference) and (forced-colors: none)");
    const realistic = ruleBody(glassMedia, ':global(:root[data-hq="true"][data-glass="realistic"]:not([data-eco="true"])) .chat');
    expect(declaration(realistic, "--chat-bar-blur")).toBe("var(--glass-blur)");
    expect(declaration(realistic, "--chat-fade-strength")).toContain("var(--glass-transparency");
    expect(declaration(realistic, "--chat-bar-tint")).toContain("clamp(0.24,");
    const lightRealistic = ruleBody(glassMedia, ':global(:root[data-theme="light"][data-hq="true"][data-glass="realistic"]:not([data-eco="true"])) .chat');
    expect(declaration(lightRealistic, "--chat-bar-tint")).toContain("clamp(0.42,");

    const lightGlassHeader = ruleBody(
      css,
      ':global(:root[data-theme="light"]) header:not(.ios-capsule).glass-surface',
    );
    expect(declaration(lightGlassHeader, "--chat-header-surface-alpha")).toContain(
      "clamp(0.66, calc(var(--glass-surface-alpha, 0.56) * 0.56 + 0.46), 0.99)",
    );
    expect(declaration(lightGlassHeader, "background-color")).toContain("var(--chat-header-surface-alpha)");

    expect(declaration(ruleBody(css, ".status"), "color")).toBe("var(--text-dim-glass, var(--text-dim))");
  });
});
