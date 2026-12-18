import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SettingsModal from "../SettingsModal.svelte";
import { api, type FilterBatchResponse } from "../ipc";
import { updater } from "../updater.svelte";
import NeuralText from "../NeuralText.svelte";
import { HELLAS_NEURAL_PRESET_ID, applyNeuralPreset } from "../neuralTyping";
import { deriveCustomAccentTokens, saveSettingsOnly, settings, TELEGRAM_APPEARANCE } from "../settings.svelte";
import { getPasscodeState, setPasscode } from "../passcode";
import { contrastRatio } from "../test-setup/styleCheck";
import { saveSettingsPreset } from "../settingsPresets";
import { toastState } from "../notify.svelte";
import { makeMessage, makeSettings } from "../test-setup/fixtures";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

async function settleSearch(): Promise<void> {
  await settle();
  const stage = document.querySelector<HTMLElement>(".hub-stage");
  if (!stage || stage.getAttribute("aria-busy") !== "true") return;
  await vi.waitFor(async () => {
    await settle();
    expect(stage.getAttribute("aria-busy")).not.toBe("true");
  }, { timeout: 3000, interval: 10 });
}

it("allows a six-digit accent to be typed past its three-digit shorthand", async () => {
  const { accentPalette, customAccentColor } = settings;
  try {
    settings.accentPalette = "custom";
    const view = mountSettingsModal("settings", { initialTab: "appearance" });
    await settle();
    const input = view.getByLabelText("HEX цвет акцента") as HTMLInputElement;
    input.focus();
    await fireEvent.input(input, { target: { value: "#123" } });
    await settle();
    expect(input.value).toBe("#123");
    for (const digit of "456") await fireEvent.input(input, { target: { value: input.value + digit } });
    input.blur();
    await settle();
    expect(settings.customAccentColor).toBe("#123456");
  } finally {
    Object.assign(settings, { accentPalette, customAccentColor });
    cleanup();
  }
});

function mountSettingsModal(
  mode: "settings" | "saver" = "settings",
  overrides: Record<string, unknown> = {},
) {
  return render(SettingsModal, {
    props: {
      mode,
      me: {
        id: 1,
        name: "Test User",
        username: "testuser",
        phone: null,
        photoId: null,
      },
      version: "0.1.0",
      theme: "light",
      ontoggleTheme: vi.fn(),
      privacy: makeSettings(),
      autostart: false,
      cacheBytes: 1024,
      clearingMedia: false,
      filterDate: "2026-11-25",
      filterBusy: false,
      proxyDraft: "",
      proxyBusy: false,
      deviceModelDraft: "",
      systemVersionDraft: "",
      appVersionDraft: "",
      devicePreset: "default",
      deviceDirty: false,
      deviceBusy: false,
      confirmSignOut: false,
      ontoggleSetting: vi.fn(),
      ontoggleAutostart: vi.fn(),
      onclearMedia: vi.fn(),
      onrefreshFilter: vi.fn(),
      onresetFilter: vi.fn(),
      onapplyProxy: vi.fn(),
      onchooseDevicePreset: vi.fn(),
      onapplyDeviceFingerprint: vi.fn(),
      onresetDeviceFingerprint: vi.fn(),
      onaskSignOut: vi.fn(),
      oncancelSignOut: vi.fn(),
      onsignOut: vi.fn(),
      onopenGroupMentions: vi.fn(),
      onopenCleaner: vi.fn(),
      onrefreshDialogs: vi.fn(),
      onclose: vi.fn(),
      ...overrides,
    },
  });
}

function findTab(label: string): HTMLButtonElement {
  const tab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (el) => el.textContent?.trim() === label,
  );
  if (!tab) throw new Error(`Tab not found: ${label}`);
  return tab;
}

it("does not reload the storage breakdown when cached media bytes change", async () => {
  const cacheBreakdown = vi.spyOn(api, "cacheBreakdown").mockResolvedValue({
    totalBytes: 1024,
    photosBytes: 100,
    videosBytes: 0,
    audioBytes: 0,
    stickersBytes: 0,
    documentsBytes: 0,
    avatarsBytes: 0,
    dbBytes: 924,
    antiDeleteBytes: 0,
  });
  try {
    const view = mountSettingsModal("settings", { initialTab: "memory" });
    await settle();
    expect(cacheBreakdown).toHaveBeenCalledTimes(1);

    await view.rerender({ cacheBytes: 2048 });
    await settle();
    expect(cacheBreakdown).toHaveBeenCalledTimes(1);
  } finally {
    cacheBreakdown.mockRestore();
  }
});

it("keeps new-chat muting opt-in and sends the backend setting key", async () => {
  const ontoggleSetting = vi.fn();
  mountSettingsModal("settings", { initialTab: "tools", ontoggleSetting });
  await settle();
  const input = findSwitchByTitle("Новые чаты без звука");
  expect(input.checked).toBe(false);
  await fireEvent.click(input);
  expect(ontoggleSetting).toHaveBeenCalledWith("autoMuteNewChats", true, expect.anything());
});

function findSwitchByTitle(titleText: string): HTMLInputElement {
  const row = [...document.querySelectorAll<HTMLElement>("label.pref-row")].find((el) =>
    el.querySelector(".pref-title")?.textContent?.includes(titleText),
  );
  const input = row?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`Switch not found: ${titleText}`);
  return input;
}

beforeEach(() => {
  localStorage.clear();
  settings.autoUpdateTrackingFilter = true;
  settings.textScalePct = 100;
  settings.textSize = "normal";
  settings.accentPalette = "glacier";
  settings.bubbleRadius = "rounded";
  settings.bubbleRadiusPct = 70;
  settings.glassTransparency = 65;
  settings.atmosphere = "aurora";
  settings.listDensity = "comfortable";
  settings.listDensityPct = 50;
  settings.autoArchiveEnabled = false;
  settings.cleanUrlsOnSend = false;
  settings.linkGuardMode = "warn";
  settings.adBlockEnabled = true;
  settings.scamRegistryEnabled = false;
  settings.theLookerEnabled = true;
  settings.neuralTyping = {
    ...settings.neuralTyping,
    enabled: true,
    animateIncoming: true,
    animateOutgoing: true,
  };
  document.documentElement.style.removeProperty("--scale");
  document.documentElement.style.removeProperty("--text-scale");
  document.documentElement.style.removeProperty("--ui-scale");
  document.documentElement.style.removeProperty("--bubble-radius");
  delete document.documentElement.dataset.accent;
  delete document.documentElement.dataset.density;
});

afterEach(() => {
  cleanup();
});

describe("SettingsModal", () => {
  it("keeps one tab stop per visual radio group and selects with arrows, Home and End", async () => {
    const before = JSON.parse(JSON.stringify(settings));
    try {
      Object.assign(settings, { glassTier: "realistic", highQuality: true });
      const view = mountSettingsModal("settings", { initialTab: "appearance" });
      await settle();
      const group = view.getByRole("radiogroup", { name: "Режим стекла" });
      const tiers = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
      expect(tiers.map(button => button.tabIndex)).toEqual([0, -1, -1]);
      tiers[0].focus();
      for (const [key, index, expected] of [
        ["ArrowUp", 2, "soft"], ["ArrowRight", 0, "realistic"], ["End", 2, "soft"],
        ["ArrowLeft", 1, "natural"], ["Home", 0, "realistic"], ["ArrowDown", 1, "natural"],
      ] as const) {
        await fireEvent.keyDown(document.activeElement!, { key });
        await settle();
        expect(document.activeElement).toBe(tiers[index]);
        expect(tiers.filter(button => button.tabIndex === 0)).toEqual([tiers[index]]);
        expect(tiers[index].getAttribute("aria-checked")).toBe("true");
        expect(settings.glassTier).toBe(expected);
      }
      await fireEvent.keyDown(tiers[1], { key: "ArrowDown", ctrlKey: true });
      await fireEvent.keyDown(tiers[1], { key: "ArrowDown", isComposing: true });
      expect(settings.glassTier).toBe("natural");
      await fireEvent.click(findSwitchByTitle("Высококачественные текстуры"));
      await settle();
      expect(tiers.every(button => button.disabled)).toBe(true);
      await fireEvent.keyDown(tiers[1], { key: "ArrowDown" });
      expect(settings.glassTier).toBe("natural");
    } finally {
      Object.assign(settings, before);
    }
  });

  it("shows a Telegram preview and restores only the visual preferences the user has not edited since", async () => {
    const before = JSON.parse(JSON.stringify(settings));
    try {
      Object.assign(settings, {
        textScalePct: 130, iconPack: "hellas", accentPalette: "custom", customAccentColor: "#bb5533",
        chatHeaderStyle: "capsule", sendWithCtrlEnter: true, linkGuardMode: "strict", hidePhoneMode: "off",
      });
      const initial = JSON.parse(JSON.stringify(settings));
      const ontoggleSetting = vi.fn();
      const ontoggleTheme = vi.fn();
      const view = mountSettingsModal("settings", { initialTab: "appearance", ontoggleSetting, ontoggleTheme });
      await settle();
      expect(view.getByRole("img", { name: "Предпросмотр оформления Telegram" }).dataset.theme).toBe("light");
      expect(settings).toEqual(initial);
      await fireEvent.click(view.getByRole("button", { name: "Применить оформление Telegram" }));
      await settle();
      expect(settings).toEqual({ ...initial, ...TELEGRAM_APPEARANCE });
      expect(JSON.parse(localStorage.getItem("project_alpha.settings")!)).toMatchObject({ atmosphere: "classic", chatHeaderStyle: "bar", customAccentColor: "#bb5533", textScalePct: 130 });
      expect(document.documentElement.dataset.atmosphere).toBe("classic");
      expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("10px");
      expect(ontoggleSetting).not.toHaveBeenCalled();
      expect(ontoggleTheme).not.toHaveBeenCalled();
      settings.accentPalette = "emerald";
      settings.bubbleRadiusPct = 25;
      settings.sendWithCtrlEnter = false;
      await fireEvent.click(findTab("Интерфейс и папки"));
      await fireEvent.click(findTab("Оформление"));
      await fireEvent.click(view.getByRole("button", { name: "Отменить оформление Telegram" }));
      await settle();
      expect(settings).toEqual({ ...initial, accentPalette: "emerald", bubbleRadius: "compact", bubbleRadiusPct: 25, sendWithCtrlEnter: false });
      expect(document.documentElement.dataset.atmosphere).toBe(initial.atmosphere);
      expect(JSON.parse(localStorage.getItem("project_alpha.settings")!)).toMatchObject({ chatHeaderStyle: "capsule", iconPack: "hellas", accentPalette: "emerald" });
    } finally {
      Object.assign(settings, before);
    }
  });

  it("offers a saved choice of send shortcut in message settings", async () => {
    const previous = settings.sendWithCtrlEnter;
    try {
      settings.sendWithCtrlEnter = false;
      const view = mountSettingsModal("settings", { initialTab: "interface" });
      await settle();
      await fireEvent.click(view.getByRole("button", { name: "Сообщения, метаданные и антиспам" }));
      const ctrl = view.getByRole("radio", { name: /^(Ctrl|⌘) \+ Enter$/ }) as HTMLInputElement;
      expect(ctrl.checked).toBe(false);
      await fireEvent.click(ctrl);
      expect(settings.sendWithCtrlEnter).toBe(true);
      expect(JSON.parse(localStorage.getItem("project_alpha.settings")!).sendWithCtrlEnter).toBe(true);
      await fireEvent.click(view.getByRole("radio", { name: "Enter" }));
      expect(settings.sendWithCtrlEnter).toBe(false);
    } finally {
      settings.sendWithCtrlEnter = previous;
    }
  });

  it("keeps find and Escape scoped to the settings search even with a Cyrillic layout", async () => {
    const onclose = vi.fn();
    mountSettingsModal("settings", { onclose });
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    const modal = document.querySelector<HTMLElement>(".settings-hub")!;
    await fireEvent.keyDown(modal, { ctrlKey: true, key: "а", code: "KeyF" });
    expect(document.activeElement).toBe(input);
    await fireEvent.input(input, { target: { value: "память" } });
    await fireEvent.keyDown(input, { metaKey: true, key: "f" });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(input.value).toBe("память");
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(onclose).not.toHaveBeenCalled();
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    await fireEvent.keyDown(input, { key: "Escape", repeat: true });
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("lets Settings keep keyboard ownership above an inline bot overlay in the background", async () => {
    const onclose = vi.fn();
    const backgroundOverlay = document.createElement("div");
    backgroundOverlay.className = "inline-bot-overlay";
    document.body.append(backgroundOverlay);
    try {
      mountSettingsModal("settings", { onclose });
      await settle();
      const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
      const modal = document.querySelector<HTMLElement>(".settings-hub")!;
      await fireEvent.keyDown(modal, { ctrlKey: true, key: "f", code: "KeyF" });
      expect(document.activeElement).toBe(input);
      await fireEvent.input(input, { target: { value: "кэш" } });
      await fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("");
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      backgroundOverlay.remove();
    }
  });

  it("yields Escape to a security curtain above the settings modal", async () => {
    const onclose = vi.fn();
    mountSettingsModal("settings", { onclose });
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    await fireEvent.input(input, { target: { value: "память" } });
    const curtain = document.createElement("div");
    curtain.className = "security-curtain";
    document.body.append(curtain);
    try {
      await fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("память");
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      curtain.remove();
    }
  });

  it("does not capture find under a menu or close during composition", async () => {
    const onclose = vi.fn();
    mountSettingsModal("settings", { onclose });
    await settle();
    const modal = document.querySelector<HTMLElement>(".settings-hub")!;
    const other = document.createElement("button");
    other.className = "menu";
    other.setAttribute("role", "menu");
    document.body.append(other);
    try {
      other.focus();
      await fireEvent.keyDown(other, { key: "f", ctrlKey: true });
      expect(document.activeElement).toBe(other);
    } finally {
      other.remove();
    }
    await fireEvent.keyDown(modal, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(modal, { key: "Escape", keyCode: 229 });
    expect(onclose).not.toHaveBeenCalled();
  });

  it("matches Russian е/ё and extra spaces, resets scroll and preserves focus on clear", async () => {
    mountSettingsModal();
    await settle();
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    const panel = document.querySelector<HTMLElement>(".hub-stage")!;
    await fireEvent.input(input, { target: { value: "другой запрос" } });
    panel.scrollTop = 100;
    await fireEvent.input(input, { target: { value: "   ЛЕГКИЙ   ВСТРОЕННЫЙ  сигнал  " } });
    await settleSearch();
    const select = panel.querySelector('select[aria-label="Звук уведомлений"]')!;
    expect(select.closest<HTMLElement>(".stage-section")!.style.display).not.toBe("none");
    expect(select.closest("[data-search-key]")?.classList.contains("open")).toBe(true);
    expect(panel.scrollTop).toBe(0);
    const clear = document.querySelector<HTMLButtonElement>(".hub-search-clear")!;
    clear.focus();
    await fireEvent.click(clear);
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
  });

  async function searchFor(text: string) {
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    await fireEvent.input(input, { target: { value: text } });
    await settleSearch();
    return document.querySelector<HTMLElement>(".hub-stage")!;
  }

  it("counts the translator once, including its nested categories", async () => {
    mountSettingsModal();
    const stage = await searchFor("Движок перевода");
    const control = stage.querySelector('select[aria-label="Движок перевода"]')!;
    expect(control.closest('[inert], [style*="display: none"]')).toBeNull();
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 1");
    await searchFor("TranslationEntities");
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 1");
  });

  it("refreshes cached search results after an external notes mutation", async () => {
    mountSettingsModal();
    const stage = await searchFor("late mutation needle");
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 0");

    const section = stage.querySelector<HTMLElement>(".stage-section")!;
    section.dataset.searchNotes = "late mutation needle";
    await settleSearch();
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 1");

    section.dataset.searchNotes = "changed after indexing";
    await settleSearch();
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 0");
  });

  it("restarts an in-flight search after a settings mutation", async () => {
    mountSettingsModal();
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    await fireEvent.input(input, { target: { value: "late mutation needle" } });
    // The first cross-tab scan is intentionally delayed. Mutate the active
    // section before it captures its initial index.
    const section = document.querySelector<HTMLElement>(".hub-stage .stage-section")!;
    section.dataset.searchNotes = "late mutation needle";
    await fireEvent.click(section);
    await settleSearch();
    expect(document.querySelector(".hub-stage .search-status")?.textContent?.trim()).toBe("Найдено разделов — 1");
  });

  it("searches accessible labels, tooltips and placeholders without indexing entered values", async () => {
    mountSettingsModal();
    const stage = await searchFor("Стратегия IP");
    const field = stage.querySelector('[aria-label="Стратегия IP"]')!;
    expect(field.closest('[inert], [style*="display: none"], details:not([open])')).toBeNull();
    await searchFor("Поменять цвета местами");
    const reverse = stage.querySelector('[title="Поменять цвета местами"]')!;
    expect(reverse.closest('[inert], [style*="display: none"]')).toBeNull();
    await searchFor("127.0.0.1:9050");
    const proxy = stage.querySelector<HTMLInputElement>("#proxy-draft-input")!;
    expect(proxy.closest('[inert], [style*="display: none"]')).toBeNull();
    await fireEvent.input(proxy, { target: { value: "unsearchable-draft" } });
    await searchFor("unsearchable-draft");
    expect(stage.querySelector(".search-status")?.textContent?.trim()).toBe("Найдено разделов — 0");
  });

  it("reveals nested native details and closes only auto-opened ones when the query changes", async () => {
    mountSettingsModal();
    const stage = await searchFor("Блокировать автозагрузку архивов");
    const advanced = stage.querySelector<HTMLDetailsElement>(".net-advanced")!;
    const diagnostic = stage.querySelector<HTMLDetailsElement>(".net-diag")!;
    expect(advanced.open).toBe(true);
    expect(diagnostic.open).toBe(false);
    diagnostic.open = true;
    await searchFor("мульти-прокси");
    expect(advanced.open).toBe(false);
    expect(diagnostic.open).toBe(true);
    await searchFor("Проверить текст на совпадение");
    expect(stage.querySelector<HTMLDetailsElement>(".regex-filter-box")?.open).toBe(true);
    expect(stage.querySelector('[data-search-key="protection"]')?.classList.contains("open")).toBe(true);
  });

  it("keeps privacy expansion during search independent from normal browsing, including nested rows", async () => {
    mountSettingsModal();
    await settle();
    const panel = (key: string) => document.querySelector<HTMLElement>(
      '.smooth-collapse[data-search-key="' + key + '"]',
    )!;
    const button = (key: string) => panel(key).parentElement!.querySelector<HTMLButtonElement>(
      "button.ghost-chevron-btn, button.pref-details-summary",
    )!;
    expect(panel("protection").classList.contains("open")).toBe(false);
    await searchFor("Ключевые слова фильтра");
    for (const key of ["adblock", "protection"]) {
      expect(button(key).getAttribute("aria-expanded")).toBe("true");
      await fireEvent.click(button(key));
      expect(button(key).getAttribute("aria-expanded")).toBe("false");
      expect(panel(key).classList.contains("open")).toBe(false);
      expect(panel(key).hasAttribute("inert")).toBe(true);
    }
    await searchFor("Разрешённые домены");
    expect(button("allowlist").getAttribute("aria-expanded")).toBe("true");
    await fireEvent.keyDown(panel("protection").parentElement!.querySelector(".accordion-head-row")!, { key: "Enter" });
    expect(button("protection").getAttribute("aria-expanded")).toBe("false");
    await searchFor("");
    expect(panel("protection").classList.contains("open")).toBe(false);
    expect(panel("allowlist").classList.contains("open")).toBe(false);
  });

  it("preserves a previously open Ghost section when collapsing the same result", async () => {
    mountSettingsModal("settings", { privacy: makeSettings({ ghostRead: true }) });
    await settle();
    const ghost = () => document.querySelector<HTMLButtonElement>('[aria-label="Свернуть Ghost Мод"]')!;
    expect(ghost()).not.toBeNull();
    await searchFor("Затирать свои сообщения");
    await fireEvent.click(ghost());
    expect(ghost()).toBeNull();
    await searchFor("");
    expect(ghost()).not.toBeNull();
  });

  it("keeps unsaved translation fields while searching within the active tab", async () => {
    mountSettingsModal("settings", { initialTab: "tools", privacy: makeSettings({ translationProvider: "deepl" }) });
    await settle();
    const translator = () => document.querySelector<HTMLSelectElement>('select[aria-label="Движок перевода"]')!;
    const key = () => document.querySelector<HTMLInputElement>("#tr-deepl-key");
    const toggle = document.querySelector('[data-search-key="tools-translation"] .acc-trigger')!;
    if (toggle.getAttribute("aria-expanded") !== "true") await fireEvent.click(toggle);
    await fireEvent.input(key()!, { target: { value: "synthetic draft" } });
    await searchFor("Движок перевода");
    expect(translator().value).toBe("deepl");
    expect(key()?.value).toBe("synthetic draft");
    await searchFor("Стратегия IP");
    await searchFor("");
    expect(translator().closest('[style*="display: none"]')).toBeNull();
    expect(key()?.value).toBe("synthetic draft");
  });

  it("retains an open network editor and user-opened details across search", async () => {
    mountSettingsModal("settings", { initialTab: "memory" });
    await settle();
    const currentHost = () => document.querySelector<HTMLInputElement>('[aria-label="Хост прокси"]');
    const advanced = () => document.querySelector<HTMLDetailsElement>(".net-advanced")!;
    const diag = () => document.querySelector<HTMLDetailsElement>(".net-diag")!;
    diag().open = true;
    await fireEvent.click(document.querySelector('.net-actions button[aria-expanded]')!);
    await fireEvent.input(currentHost()!, { target: { value: "example.test" } });
    await searchFor("Стратегия IP");
    expect(currentHost()?.value).toBe("example.test");
    expect(advanced().open).toBe(true);
    await searchFor("");
    expect(advanced().open).toBe(false);
    expect(diag().open).toBe(true);
    expect(currentHost()?.value).toBe("example.test");
  });

  it("moves to the requested field by shortcut and ignores composition and modifiers", async () => {
    mountSettingsModal();
    const stage = await searchFor("Стратегия IP");
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    input.focus();
    for (const options of [{ isComposing: true }, { ctrlKey: true }, { altKey: true }]) {
      await fireEvent.keyDown(input, { key: "Enter", ...options });
      expect(stage.querySelector("[data-search-hit]")).toBeNull();
    }
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(stage.querySelector('[aria-label="Стратегия IP"]')?.hasAttribute("data-search-hit")).toBe(true);
    expect(document.activeElement).toBe(input);
    await searchFor("Ночной режим");
    expect(stage.querySelector("[data-search-hit]")).toBeNull();
    await fireEvent.click(stage.querySelector("button.search-jump")!);
    expect(stage.querySelector("[data-search-hit]")?.textContent).toContain("Ночной режим");
    await searchFor("");
    expect(document.querySelector("[data-search-hit]")).toBeNull();
  });

  it("offers the controlling field for conditional settings and never changes it by searching", async () => {
    const change = vi.fn();
    mountSettingsModal("settings", { ontoggleSetting: change });
    const search = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    for (const [query, control, hint] of [
      ["DeepL Auth Key", "Движок перевода", "DeepL"],
      ["Свой DoH URL", "Провайдер DoH", "Свой URL"],
      ["Авто-сохранение View-Once", "Сохранять исчезающие медиа", "исчезающих медиа"],
    ]) {
      const stage = await searchFor(query);
      expect(stage.querySelector(".search-hint")?.textContent).toContain(hint);
      await fireEvent.keyDown(search, { key: "Enter" });
      const field = stage.querySelector('[aria-label="' + control + '"]')!;
      expect(field.closest("[data-search-hit]")).not.toBeNull();
      expect(field.closest('[inert], [style*="display: none"], details:not([open])')).toBeNull();
    }
    expect(change).not.toHaveBeenCalled();
    await searchFor("DeepL Auth Key");
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Движок перевода"]')?.value).toBe("google");
  });

  it("reopens a manually collapsed match only on explicit navigation", async () => {
    mountSettingsModal();
    const stage = await searchFor("Стратегия IP");
    const control = stage.querySelector('[aria-label="Стратегия IP"]')!;
    const heading = stage.querySelector("#acc-trig-memory-network")!;
    const advanced = stage.querySelector<HTMLDetailsElement>(".net-advanced")!;
    advanced.open = false;
    await fireEvent.click(heading);
    await settle();
    expect(control.closest("[inert]")).not.toBeNull();
    expect(advanced.open).toBe(false);
    await fireEvent.click(stage.querySelector(".search-jump")!);
    await settle();
    expect(control.closest("[inert]")).toBeNull();
    expect(advanced.open).toBe(true);
    expect(control.hasAttribute("data-search-hit")).toBe(true);
  });

  it("updates search hints when a conditional control appears or disappears", async () => {
    mountSettingsModal();
    const stage = await searchFor("Название подписки");
    const openEditor = stage.querySelector<HTMLButtonElement>(".net-row-inline button[aria-expanded]")!;
    expect(stage.querySelector(".search-hint")?.textContent).toContain("Подписка");
    await fireEvent.click(openEditor);
    await settle();
    expect(stage.querySelector(".search-hint")).toBeNull();
    await fireEvent.click(stage.querySelector(".search-jump")!);
    expect(stage.querySelector("[data-search-hit]")?.getAttribute("aria-label")).toBe("Название подписки");
    await fireEvent.click(openEditor);
    await settle();
    expect(stage.querySelector(".search-hint")?.textContent).toContain("Подписка");
    await searchFor("Путь WebSocket");
    await fireEvent.click(stage.querySelector(".net-actions button[aria-expanded]")!);
    await settle();
    expect(stage.querySelector(".search-hint")?.textContent).toContain("типа прокси");
    await searchFor("HEX цвет акцента");
    expect(stage.querySelector(".search-hint")?.textContent).toContain("Свой цвет");
  });

  it("jumps to a composed label, cycles both ways, and finds the typing preview before mount", async () => {
    mountSettingsModal();
    const stage = await searchFor("Эллада Античная чеканка и орнамент");
    const input = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    const selected = () => stage.querySelector("[data-search-hit]");
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(selected()?.classList.contains("icon-pack-card")).toBe(true);
    await searchFor("Тип сообщения для предпросмотра");
    expect(stage.querySelector(".nt-side-toggle")?.closest("[inert]")).toBeNull();
    await searchFor("Удалить");
    await fireEvent.keyDown(input, { key: "Enter" });
    const first = selected();
    expect(first).not.toBeNull();
    await fireEvent.keyDown(input, { key: "Enter" });
    expect(selected()).not.toBe(first);
    await fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(selected()).toBe(first);
  });

  it("keeps edited search results private to this window and account across clearing and tabs", async () => {
    const props = { accountSlot: "A", privacy: makeSettings({ translationProvider: "deepl" }) };
    const view = mountSettingsModal("settings", props);
    const stage = await searchFor("DeepL Auth Key");
    const key = () => stage.querySelector<HTMLInputElement>("#tr-deepl-key");
    const host = () => stage.querySelector<HTMLInputElement>('[aria-label="Хост прокси"]');
    await fireEvent.input(key()!, { target: { value: "synthetic draft" } });
    await searchFor("Хост прокси");
    await fireEvent.click(stage.querySelector('.net-actions button[aria-expanded]')!);
    await fireEvent.input(host()!, { target: { value: "example.test" } });
    await searchFor("");
    expect(key()?.closest("[hidden]")).toBeTruthy();
    expect(host()?.closest("[hidden]")).toBeTruthy();
    await fireEvent.click(document.querySelector("#settings-tab-memory")!);
    await settle();
    expect(host()?.closest("[hidden]")).toBeNull();
    expect(host()?.value).toBe("example.test");
    await searchFor("DeepL Auth Key");
    expect(key()?.value).toBe("synthetic draft");
    expect(key()?.closest('[hidden], [inert], [style*="display: none"]')).toBeNull();
    await view.rerender({ accountSlot: "B", privacy: makeSettings({ translationProvider: "deepl" }) });
    await settleSearch();
    expect(host()).toBeNull();
    expect(key()?.value).toBe("");
    expect(stage.querySelector(".search-status")?.textContent).toContain("— 1");
  });

  it("discovers descriptions added after first search without overriding a manual collapse", async () => {
    mountSettingsModal("settings", { initialTab: "appearance" });
    const stage = await searchFor("uncommon synthetic note");
    const status = () => stage.querySelector(".search-status")?.textContent;
    const heading = stage.querySelector("#acc-trig-appearance-glass")!;
    expect(status()).toContain("— 0");
    const field = stage.querySelector<HTMLElement>('[data-search-key="appearance-glass"] .pref-title')!;
    field.dataset.searchNotes = "uncommon synthetic note";
    await settle();
    expect(status()).toContain("— 1");
    expect(heading.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(heading);
    field.dataset.searchNotes = "uncommon synthetic note with another word";
    await settle();
    expect(heading.getAttribute("aria-expanded")).toBe("false");
  });

  it("preserves custom filters across a failed list load and lets the user retry", async () => {
    const packs = vi.spyOn(api, "filterPresetPacks")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue([{ id: "test", title: "Редкие фразы", description: "test", rules: [] }]);
    const prev = settings.adRegexCustom;
    try {
      settings.adRegexCustom = ["сохранённое правило"];
      mountSettingsModal();
      await settle();
      const details = document.querySelector<HTMLDetailsElement>(".regex-filter-box")!;
      details.open = true;
      await fireEvent(details, new Event("toggle"));
      await settle();
      const editor = details.querySelector("textarea")!;
      expect(editor.value).toBe("сохранённое правило");
      await fireEvent.input(editor, { target: { value: "текущее правило" } });
      const retry = details.querySelector<HTMLButtonElement>(".regex-retry")!;
      expect(retry).toBeTruthy();
      await fireEvent.click(retry);
      await settle();
      expect(packs).toHaveBeenCalledTimes(2);
      expect(editor.value).toBe("текущее правило");
      expect(details.textContent).toContain("Редкие фразы");
    } finally {
      cleanup();
      settings.adRegexCustom = prev;
      packs.mockRestore();
    }
  });

  it.each(["text", "rules"])("discards old filter matches after editing %s", async (field) => {
    let complete!: (value: FilterBatchResponse) => void;
    const probe = vi.spyOn(api, "filterMatchBatch").mockReturnValue(new Promise((r) => (complete = r)));
    const prev = settings.adRegexCustom;
    try {
      mountSettingsModal();
      await settle();
      const input = document.querySelector<HTMLInputElement>(".regex-probe-row input")!;
      const rules = document.querySelector<HTMLTextAreaElement>(".regex-textarea")!;
      await fireEvent.input(input, { target: { value: "прежний текст" } });
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(probe).toHaveBeenCalledTimes(1);
      await fireEvent.input(field === "text" ? input : rules, { target: { value: "новый текст" } });
      complete({ matches: [{ index: 0, matched: true, rule: "прежний", packId: null }], errors: [], compiledCount: 1 });
      await settle();
      expect(document.querySelector(".regex-probe-out")).toBeNull();
      expect(document.querySelector<HTMLButtonElement>(".regex-probe-row button")!.disabled).toBe(false);
    } finally {
      cleanup();
      settings.adRegexCustom = prev;
      probe.mockRestore();
    }
  });

  it("does not submit an unfinished filter probe or submit one twice", async () => {
    const probe = vi.spyOn(api, "filterMatchBatch").mockReturnValue(new Promise(() => {}));
    try {
      mountSettingsModal();
      await settle();
      const input = document.querySelector<HTMLInputElement>(".regex-probe-row input")!;
      await fireEvent.input(input, { target: { value: "образец" } });
      await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(probe).not.toHaveBeenCalled();
      await fireEvent.keyDown(input, { key: "Enter" });
      await fireEvent.keyDown(input, { key: "Enter" });
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
    }
  });

  it("only offers another update check when it can run without discarding a ready package", async () => {
    const previous = updater.state;
    const item = {
      attemptId: "att-done",
      release: { id: "abc", version: "1.2.3", displayVersion: "1.2.3", sizeBytes: 30, notes: [] },
    };
    try {
      const view = mountSettingsModal();
      await fireEvent.click(findTab("Аккаунт и устройство"));
      const canCheck = () => !view.container.querySelector<HTMLButtonElement>(".updater-inline-controls button")!.disabled;
      updater.setStateForTest({ ...item, kind: "available", release: { ...item.release, manualOnly: true } });
      await settle();
      expect(view.getByText(/менеджер пакетов/)).toBeTruthy();
      expect(view.container.querySelector(".updater-inline-status button")).toBeNull();
      updater.setStateForTest({ ...item, kind: "waiting_recording" });
      await settle();
      await fireEvent.click(view.getByText("Позже"));
      expect(updater.state.kind).toBe("ready_to_install");
      await settle();
      expect(canCheck()).toBe(false);
      expect(view.getByText("Перезапустить и установить").hasAttribute("disabled")).toBe(false);
      for (const stage of ["prepare", "install", "download"] as const) {
        updater.setStateForTest({ ...item, kind: "error", stage, message: "Сбой", retryable: true });
        await settle();
        expect(canCheck()).toBe(stage === "download");
      }
    } finally {
      updater.setStateForTest(previous);
    }
  });

  it("lets the user retry a failed update cancellation in account settings", async () => {
    const previous = updater.state;
    const cancel = vi.spyOn(updater, "cancelDownload").mockResolvedValue(undefined);
    try {
      const state = {
        kind: "downloading" as const, attemptId: "att-1", receivedBytes: 15, totalBytes: 30,
        release: { id: "abc", version: "1.2.3", displayVersion: "1.2.3", sizeBytes: 30, notes: [] },
      };
      updater.setStateForTest(state);
      const view = mountSettingsModal();
      await fireEvent.click(findTab("Аккаунт и устройство"));
      await settle();
      await fireEvent.click(view.getByText("Отменить загрузку"));
      expect(cancel).toHaveBeenCalledOnce();
      updater.setStateForTest({ ...state, cancelError: "IPC offline" });
      await settle();
      expect(view.getByText(/Не удалось отменить загрузку/).getAttribute("role")).toBe("alert");
      await fireEvent.click(view.getByText("Повторить отмену"));
      expect(cancel).toHaveBeenCalledTimes(2);
      updater.setStateForTest({ ...state, cancelPending: true });
      await settle();
      expect(view.getByText("Отменяем…").hasAttribute("disabled")).toBe(true);
      expect(view.queryByText(/Не удалось отменить загрузку/)).toBeNull();
    } finally {
      cancel.mockRestore();
      updater.setStateForTest(previous);
    }
  });

  it("offers a retry after storage failure and hides the warning after a successful save", async () => {
    const view = mountSettingsModal();
    const storage = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem() { throw new Error("quota"); },
    });
    try {
      saveSettingsOnly();
    } finally {
      vi.unstubAllGlobals();
    }
    await settle();
    expect(view.container.querySelector(".storage-warning[role=alert]")).not.toBeNull();
    await fireEvent.click(view.getByText("Повторить сохранение"));
    expect(view.container.querySelector(".storage-warning")).toBeNull();
    expect(storage.getItem("project_alpha.settings")).not.toBeNull();
  });

  describe("backup controls", () => {
    async function mountBackup() {
      const view = mountSettingsModal("settings", { accountSlot: "A" });
      await fireEvent.click(findTab("Аккаунт и устройство"));
      await settle();
      const input = view.getByLabelText("Загрузить JSON файл настроек") as HTMLInputElement;
      const draft = view.getByLabelText("JSON настроек") as HTMLTextAreaElement;
      async function pick(text: () => Promise<string>, size = 10) {
        Object.defineProperty(input, "files", { configurable: true, value: [{ name: "settings.json", size, text }] });
        await fireEvent.change(input);
        await settle();
      }
      return { ...view, draft, pick };
    }

    it("provides manual copy when no clipboard is available, and resets the draft for the next account", async () => {
      const view = await mountBackup();
      const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      settings.quickChatsBarPeersBySlot = { A: [7], B: [9] };
      try {
        await fireEvent.click(view.getByText("Экспортировать JSON"));
        await settle();
        expect(view.container.textContent).not.toContain("скопированы в буфер");
        expect(view.container.textContent).toContain("вручную");
        expect(JSON.parse(view.draft.value).settings.quickChatsBarPeersBySlot).toEqual({ A: [7] });
        await view.rerender({ accountSlot: "B" });
        await settle();
        expect(view.draft.value).toBe("");
        expect(view.container.textContent).not.toContain("вручную");
      } finally {
        if (previous) Object.defineProperty(navigator, "clipboard", previous);
        else delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    });

    it("rejects oversized files before reading and displays read failures without applying them", async () => {
      const view = await mountBackup();
      const text = vi.fn(async () => '{"textScalePct":180}');
      await view.pick(text, 512 * 1024 + 1);
      expect(text).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain("512 КБ");
      await view.pick(async () => { throw new Error("unreadable"); });
      expect(view.container.textContent).toContain("Не удалось прочитать файл");
      expect(view.draft.value).toBe("");
      expect(settings.textScalePct).toBe(100);
      await view.pick(text);
      expect(settings.textScalePct).toBe(180);
    });

    it.each(["account", "paste", "file"])("ignores a delayed file after a newer %s action", async (action) => {
      const view = await mountBackup();
      let finish!: (text: string) => void;
      await view.pick(() => new Promise((resolve) => { finish = resolve; }));
      if (action === "account") await view.rerender({ accountSlot: "B" });
      if (action === "paste") await fireEvent.input(view.draft, { target: { value: "new paste" } });
      if (action === "file") await view.pick(async () => "", 6 * 1024 * 1024);
      await settle();
      finish('{"textScalePct":180}');
      await settle();
      expect(view.draft.value).toBe(action === "paste" ? "new paste" : "");
      expect(settings.textScalePct).toBe(100);
    });

    it("keeps a newer manual restore when a Saved Messages search resolves late", async () => {
      const view = await mountBackup();
      let finish!: (messages: Awaited<ReturnType<typeof api.searchChat>>) => void;
      const delayed = new Promise<Awaited<ReturnType<typeof api.searchChat>>>((resolve) => { finish = resolve; });
      const search = vi.spyOn(api, "searchChat").mockReturnValue(delayed);
      try {
        await fireEvent.click(view.getByText("Загрузить из «Избранного»"));
        await fireEvent.input(view.draft, { target: { value: '{"textScalePct":125}' } });
        await fireEvent.click(view.getByText("Применить JSON"));
        expect(settings.textScalePct).toBe(125);
        finish([makeMessage(310, { text: '#project_alpha_preset stale\n{"schemaVersion":1,"settings":{"textScalePct":160}}' })]);
        await settle();
        expect(settings.textScalePct).toBe(125);
      } finally {
        search.mockRestore();
      }
    });
  });

  it("shows only presets from the displayed account when switching slots", async () => {
    saveSettingsPreset("Alpha preset", "light", "A");
    saveSettingsPreset("Beta preset", "dark", "B");
    const view = mountSettingsModal("settings", { accountSlot: "A" });
    await fireEvent.click(findTab("Аккаунт и устройство"));
    await settle();
    expect(view.container.textContent).toContain("Alpha preset");
    await view.rerender({ accountSlot: "B" });
    await settle();
    expect(view.container.textContent).not.toContain("Alpha preset");
    expect(view.container.textContent).toContain("Beta preset");
  });

  it("offers hiding direct replies only while hiding blocked authors is enabled", async () => {
    const disabled = mountSettingsModal("settings", { privacy: { ...makeSettings(), hideBlockedMessages: false } });
    await settle();
    expect(findSwitchByTitle("Скрывать ответы заблокированным").disabled).toBe(true);
    disabled.unmount();

    const toggle = vi.fn();
    mountSettingsModal("settings", {
      privacy: { ...makeSettings(), hideBlockedMessages: true },
      ontoggleSetting: toggle,
    });
    await settle();
    const replies = findSwitchByTitle("Скрывать ответы заблокированным");
    expect(replies.disabled).toBe(false);
    await fireEvent.click(replies);
    expect(toggle).toHaveBeenCalledWith("hideBlockedReplies", true, expect.any(Event));
  });

  it("previews the chosen double-click action on a sample incoming message", async () => {
    const previous = settings.doubleTapIncoming;
    const view = mountSettingsModal();
    await fireEvent.click(findTab("Интерфейс и папки"));
    await settle();

    try {
      const select = view.getByLabelText("Двойной клик: входящее сообщение");
      await fireEvent.change(select, { target: { value: "copy" } });
      await fireEvent.dblClick(view.getByRole("button", { name: "Входящее сообщение в предпросмотре" }));
      expect(view.getByRole("status", { name: "Действие в предпросмотре" }).textContent).toContain("Копировать текст");
    } finally {
      settings.doubleTapIncoming = previous;
    }
  });

  it("shows the current avatar shape next to its radius slider as it changes", async () => {
    settings.avatarRadiusPct = 50;
    const view = mountSettingsModal();
    await fireEvent.click(findTab("Оформление"));
    await settle();

    const slider = view.getByLabelText("Скругление аватаров");
    const preview = view.getByRole("img", { name: "Предпросмотр скругления аватара" });
    expect(preview.textContent?.trim()).toBe("T");
    expect(preview.style.getPropertyValue("--avatar-radius")).toBe("50%");

    await fireEvent.input(slider, { target: { value: "23" } });
    expect(preview.style.getPropertyValue("--avatar-radius")).toBe("23%");
    settings.avatarRadiusPct = 50;
  });

  it("binds compact and full-width memory switches to independent preferences", async () => {
    mountSettingsModal("saver");
    await settle();
    const controls = [
      ["Фото на аватарках", "avatars"],
      ["Загружать картинки в чатах сами", "autoloadImages"],
      ["Проигрывать GIF и видеостикеры", "autoplayGifs"],
      ["Кастомные эмодзи в реакциях", "customEmoji"],
      ["Подгружать верхние чаты заранее", "prefetchChats"],
    ] as const;
    const initial = controls.map(([, key]) => settings[key]);
    for (const [title, key] of controls) {
      const input = findSwitchByTitle(title);
      const checked = settings[key];
      expect(input.checked).toBe(checked);
      await fireEvent.click(input);
      await settle();
      expect(settings[key]).toBe(!checked);
      expect(input.checked).toBe(!checked);
      expect(input.nextElementSibling?.classList.contains("on")).toBe(!checked);
      await fireEvent.click(input);
      await settle();
      expect(controls.map(([, name]) => settings[name])).toEqual(initial);
    }
  });

  it("Fix #9: switches tabs from Memory mode without snapping back to memory", async () => {
    mountSettingsModal("saver");
    await settle();

    const memoryTab = findTab("Память и сеть");
    const appearanceTab = findTab("Оформление");
    const privacyTab = findTab("Приватность");
    const interfaceTab = findTab("Интерфейс и папки");
    const panel = () => document.querySelector<HTMLElement>('[role="tabpanel"]')!;

    expect(memoryTab.getAttribute("aria-selected")).toBe("true");
    expect(panel().textContent).toContain("Загрузка и память");

    // Appearance ("Внешний вид" / "Оформление")
    await fireEvent.click(appearanceTab);
    await settle();
    expect(appearanceTab.getAttribute("aria-selected")).toBe("true");
    expect(memoryTab.getAttribute("aria-selected")).toBe("false");
    expect(panel().textContent).toContain("Анимация тайпинга");
    expect(panel().textContent).not.toContain("Загрузка и память");

    // Privacy ("Конфиденциальность" / "Приватность")
    await fireEvent.click(privacyTab);
    await settle();
    expect(privacyTab.getAttribute("aria-selected")).toBe("true");
    expect(memoryTab.getAttribute("aria-selected")).toBe("false");
    expect(panel().textContent).toContain("Режим невидимки");
    expect(panel().textContent).not.toContain("Загрузка и память");

    // Interface ("Интерфейс" / "Интерфейс и папки")
    await fireEvent.click(interfaceTab);
    await settle();
    expect(interfaceTab.getAttribute("aria-selected")).toBe("true");
    expect(memoryTab.getAttribute("aria-selected")).toBe("false");
    expect(panel().textContent).toContain("Папки");
    expect(panel().textContent).not.toContain("Загрузка и память");
  });

  it("Fix #4: toggles settings.autoUpdateTrackingFilter from the tracking auto-update switch", async () => {
    mountSettingsModal("settings");
    await settle();

    expect(settings.autoUpdateTrackingFilter).toBe(true);
    const toggle = findSwitchByTitle("Автообновление при запуске Telegram");
    expect(toggle.checked).toBe(true);

    await fireEvent.click(toggle);
    await settle();
    expect(settings.autoUpdateTrackingFilter).toBe(false);
    expect(toggle.checked).toBe(false);

    await fireEvent.click(toggle);
    await settle();
    expect(settings.autoUpdateTrackingFilter).toBe(true);
    expect(toggle.checked).toBe(true);
  });

  it("Fix #5: uses Russian typing animation heading, toggles incoming/outgoing, and scales text 0-200%", async () => {
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Оформление"));
    await settle();

    const panel = document.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const headings = [...panel.querySelectorAll<HTMLElement>("h3.group-title")].map((h) =>
      h.textContent?.trim(),
    );
    expect(headings).toContain("Анимация тайпинга");
    expect(panel.textContent).not.toContain("Neural Typing");

    // Incoming / outgoing neural typing toggles
    const incomingToggle = findSwitchByTitle("Для собеседников (кто пишет)");
    const outgoingToggle = findSwitchByTitle("Для вас (ваши сообщения)");
    expect(incomingToggle.checked).toBe(true);
    expect(outgoingToggle.checked).toBe(true);

    await fireEvent.click(incomingToggle);
    await settle();
    expect(settings.neuralTyping.animateIncoming).toBe(false);

    await fireEvent.click(outgoingToggle);
    await settle();
    expect(settings.neuralTyping.animateOutgoing).toBe(false);

    // Text scaling 0% - 200% via slider and chips
    const slider = document.querySelector<HTMLInputElement>("#text-scale-pct")!;
    expect(slider).not.toBeNull();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("200");

    await fireEvent.input(slider, { target: { value: "0" } });
    await settle();
    expect(settings.textScalePct).toBe(0);
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("0.35");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("0.35");

    const textScaleStack = slider.closest(".pref-stack")!;
    const chip200 = [...textScaleStack.querySelectorAll<HTMLButtonElement>("button.chip-pill")].find(
      (btn) => btn.textContent?.trim() === "200%",
    );
    expect(chip200).toBeDefined();
    await fireEvent.click(chip200!);
    await settle();
    expect(settings.textScalePct).toBe(200);
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("2");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("2");

    const chip100 = [...textScaleStack.querySelectorAll<HTMLButtonElement>("button.chip-pill")].find(
      (btn) => btn.textContent?.trim() === "100%",
    );
    expect(chip100).toBeDefined();
    await fireEvent.click(chip100!);
    await settle();
    expect(settings.textScalePct).toBe(100);
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("1");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("1");
  });

  it("updates accentPalette, bubbleRadius, listDensity and supports searching them", async () => {
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Оформление"));
    await settle();

    const panel = document.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const preview = panel.querySelector<HTMLElement>(".preview-stage")!;
    expect(preview.getAttribute("data-accent")).toBe("glacier");
    expect(preview.style.getPropertyValue("--bubble-radius")).toBe("18px");

    const emeraldBtn = [...panel.querySelectorAll<HTMLButtonElement>("button.palette-swatch")].find((btn) =>
      btn.textContent?.includes("Изумруд"),
    );
    expect(emeraldBtn).toBeDefined();
    await fireEvent.click(emeraldBtn!);
    await settle();
    expect(settings.accentPalette).toBe("emerald");
    expect(emeraldBtn!.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.accent).toBe("emerald");
    expect(preview.getAttribute("data-accent")).toBe("emerald");

    const bubbleSlider = panel.querySelector<HTMLInputElement>("#bubble-radius-pct")!;
    expect(bubbleSlider).not.toBeNull();
    expect(bubbleSlider.min).toBe("0");
    expect(bubbleSlider.max).toBe("100");
    await fireEvent.input(bubbleSlider, { target: { value: "0" } });
    await settle();
    expect(settings.bubbleRadiusPct).toBe(0);
    expect(bubbleSlider.style.getPropertyValue("--range-fill")).toBe("0");
    expect(settings.bubbleRadius).toBe("compact");
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("4px");
    expect(preview.style.getPropertyValue("--bubble-radius")).toBe("4px");

    const compactBubbleBtn = [...panel.querySelectorAll<HTMLButtonElement>("button.chip-pill")].find(
      (btn) => btn.textContent?.trim() === "Компактные",
    );
    expect(compactBubbleBtn).toBeDefined();
    await fireEvent.click(compactBubbleBtn!);
    await settle();
    expect(settings.bubbleRadiusPct).toBe(30);
    // Presets change the bound value without dispatching a native input event.
    expect(bubbleSlider.style.getPropertyValue("--range-fill")).toBe("0.3");
    expect(bubbleSlider.getAttribute("aria-valuetext")).toContain("30%");
    expect(settings.bubbleRadius).toBe("compact");
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("10px");
    expect(preview.style.getPropertyValue("--bubble-radius")).toBe("10px");

    const glassSlider = panel.querySelector<HTMLInputElement>("#glass-transparency-pct")!;
    expect(glassSlider).not.toBeNull();
    await fireEvent.input(glassSlider, { target: { value: "90" } });
    await settle();
    expect(settings.glassTransparency).toBe(90);
    expect(document.documentElement.dataset.glassTransparency).toBe("90");

    await fireEvent.click(findTab("Интерфейс и папки"));
    await settle();

    const compactDensityBtn = [
      ...panel.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Плотность списка чатов"] button[role="radio"]',
      ),
    ].find((btn) => btn.textContent?.trim() === "Компактная");
    expect(compactDensityBtn).toBeDefined();
    await fireEvent.click(compactDensityBtn!);
    await settle();
    expect(settings.listDensity).toBe("compact");
    expect(compactDensityBtn!.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.dataset.density).toBe("compact");

    const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    for (const [query, expectedTitle] of [
      ["палитра", "Акцентная палитра"],
      ["пузыр", "Стиль пузырей"],
      ["прозрач", "Прозрачность стекла"],
      ["плотност", "Плотность списка чатов"],
    ] as const) {
      await fireEvent.input(searchInput, { target: { value: query } });
      await settleSearch();
      const visibleSections = [...panel.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")].filter(
        (sec) => sec.style.display !== "none",
      );
      expect(visibleSections.some((sec) => sec.textContent?.includes(expectedTitle))).toBe(true);
    }
  });

  it("rejects scam registry files larger than 2 MiB without calling file.text()", async () => {
    const onimportScamRegistry = vi.fn().mockResolvedValue(undefined);
    mountSettingsModal("settings", { onimportScamRegistry, scamRegistryCount: 0 });
    await settle();

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept*=".json"]');
    expect(fileInput).not.toBeNull();

    const textSpy = vi.fn(async () => "{}");
    const oversizedFile = {
      name: "huge-scam.json",
      size: 2 * 1024 * 1024 + 1,
      text: textSpy,
    } as unknown as File;

    Object.defineProperty(fileInput!, "files", {
      configurable: true,
      value: [oversizedFile],
    });
    await fireEvent.change(fileInput!);
    await settle();

    expect(textSpy).not.toHaveBeenCalled();
    expect(onimportScamRegistry).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Файл реестра превышает 2 МиБ");
  });

  it("switches to custom accent palette and applies custom color picker values", async () => {
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Оформление"));
    await settle();

    const panel = document.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const customBtn = [...panel.querySelectorAll<HTMLButtonElement>("button.palette-swatch")].find((btn) =>
      btn.textContent?.includes("Свой цвет"),
    );
    expect(customBtn).toBeDefined();
    await fireEvent.click(customBtn!);
    await settle();

    expect(settings.accentPalette).toBe("custom");
    const colorTrigger = panel.querySelector<HTMLButtonElement>("#custom-accent-color")!;
    expect(colorTrigger).not.toBeNull();
    await fireEvent.click(colorTrigger);
    await settle();

    const hexInput = document.body.querySelector<HTMLInputElement>('[data-testid="glass-color-hex"]')!;
    expect(hexInput).not.toBeNull();
    await fireEvent.input(hexInput, { target: { value: "#ff5e7e" } });
    await settle();

    expect(settings.customAccentColor).toBe("#ff5e7e");
    expect(document.documentElement.dataset.accent).toBe("custom");
    expect(document.documentElement.style.getPropertyValue("--accent")).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("traps Tab strictly inside visible Settings controls when filtering by search", async () => {
    mountSettingsModal("settings");
    await settle();

    const modal = document.querySelector<HTMLElement>(".settings-hub")!;
    const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    await fireEvent.input(searchInput, { target: { value: "Прозрачность" } });
    await settleSearch();

    const glassSlider = document.querySelector<HTMLInputElement>("#glass-transparency-pct")!;
    const lastChip = glassSlider
      .closest(".pref-stack")!
      .querySelector<HTMLButtonElement>("button.chip-pill:last-of-type")!;
    lastChip.focus();

    await fireEvent.keyDown(modal, { key: "Tab" });
    await settle();

    expect(modal.contains(document.activeElement)).toBe(true);
    const activeSection = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(".stage-section");
    expect(activeSection?.style.display).not.toBe("none");
  });

  it("supports Privacy quick presets, shredBeforeDelete toggle, and compact Auto-Archive hour chips", async () => {
    const toggled: [string, boolean][] = [];
    let currentPrivacy = makeSettings();
    const view = mountSettingsModal("settings", {
      privacy: currentPrivacy,
      ontoggleSetting: (key: string, val: boolean) => {
        toggled.push([key, val]);
        currentPrivacy = { ...currentPrivacy, [key]: val };
        void view.rerender({ privacy: currentPrivacy });
      },
    });
    await settle();

    const stealthBtn = [...document.querySelectorAll<HTMLButtonElement>("button.preset-chip")].find(
      (b) => b.textContent?.trim() === "Скрытный",
    )!;
    await fireEvent.click(stealthBtn);
    await settle();
    // Must disclose retention effects before applying (R28-2).
    expect(toggled).toEqual([]);
    const confirmRegion = view.getByRole("region", { name: "Подтверждение профиля приватности" });
    expect(confirmRegion.textContent).toContain("удалённых сообщений");
    await fireEvent.click(view.getByRole("button", { name: "Применить «Скрытный»" }));
    await settle();
    expect(toggled).toContainEqual(["ghostRead", true]);
    expect(toggled).toContainEqual(["saveDeleted", true]);
    expect(toggled).toContainEqual(["cacheRemovedChats", true]);

    const shredSwitch = findSwitchByTitle("Затирать свои сообщения перед удалением");
    await fireEvent.click(shredSwitch);
    await settle();
    expect(toggled).toContainEqual(["shredBeforeDelete", true]);

    await fireEvent.click(findTab("Инструменты"));
    await settle();
    const chip30d = [...document.querySelectorAll<HTMLButtonElement>("button.mini-chip")].find(
      (b) => b.textContent?.trim() === "30д",
    )!;
    await fireEvent.click(chip30d);
    await settle();
    expect(settings.autoArchiveInactiveHours).toBe(720);
  });

  it("blurs account phone until first click, copies phone on second click, copies username, and switches icon pack", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      settings.iconPack = "default";
      settings.theLookerEnabled = true;

      mountSettingsModal("settings", {
        me: {
          id: 1,
          name: "Test User",
          username: "testuser",
          phone: "70000000000",
          photoId: null,
        },
      });
      await settle();

      const lookerSwitch = findSwitchByTitle("Наблюдатель за чатами (TheLooker)");
      expect(lookerSwitch.checked).toBe(true);
      await fireEvent.click(lookerSwitch);
      await settle();
      expect(settings.theLookerEnabled).toBe(false);

      await fireEvent.click(findTab("Оформление"));
      await settle();
      const upixelRadio = [
        ...document.querySelectorAll<HTMLButtonElement>('[aria-label="Набор иконок"] [role="radio"]'),
      ].find((btn) => btn.textContent?.includes("UPixel"))!;
      await fireEvent.click(upixelRadio);
      await settle();
      expect(settings.iconPack).toBe("upixel");
      expect(document.documentElement.dataset.iconPack).toBe("upixel");

      const tintButtons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Оттенок иконок"] button')];
      const accentTintBtn = tintButtons.find((btn) => btn.textContent?.trim() === "Акцент")!;
      const monoTintBtn = tintButtons.find((btn) => btn.textContent?.trim() === "Монохром")!;
      expect(accentTintBtn).toBeDefined();
      expect(monoTintBtn).toBeDefined();

      await fireEvent.click(accentTintBtn);
      await settle();
      expect(settings.iconTint).toBe("accent");
      expect(document.documentElement.dataset.iconTint).toBe("accent");

      await fireEvent.click(monoTintBtn);
      await settle();
      expect(settings.iconTint).toBe("mono");
      expect(document.documentElement.dataset.iconTint).toBe("mono");

      await fireEvent.click(findTab("Аккаунт и устройство"));
      await settle();

      const phoneBtn = document.querySelector<HTMLButtonElement>("button.account-phone-btn")!;
      // Default hidePhoneMode="off" must not blur and copies on first click (#047).
      expect(phoneBtn.classList.contains("blurred")).toBe(false);
      await fireEvent.click(phoneBtn);
      await settle();
      expect(writeText).toHaveBeenCalledWith("+70000000000");

      writeText.mockClear();
      settings.hidePhoneMode = "spoiler";
      await settle();
      expect(phoneBtn.classList.contains("blurred")).toBe(true);
      await fireEvent.click(phoneBtn);
      await settle();
      expect(phoneBtn.classList.contains("blurred")).toBe(false);
      expect(writeText).not.toHaveBeenCalled();

      await fireEvent.click(phoneBtn);
      await settle();
      expect(writeText).toHaveBeenCalledWith("+70000000000");

      const usernameBtn = [...document.querySelectorAll<HTMLButtonElement>("button.account-copy-btn")].find((btn) =>
        btn.textContent?.includes("@testuser"),
      )!;
      await fireEvent.click(usernameBtn);
      await settle();
      expect(writeText).toHaveBeenCalledWith("@testuser");
    } finally {
      settings.iconPack = "default";
      settings.iconTint = "adaptive";
      settings.theLookerEnabled = true;
      settings.hidePhoneMode = "off";
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      }
    }
  });

  it("updates custom listDensityPct slider and Просторная preset", async () => {
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Интерфейс и папки"));
    await settle();

    const panel = document.querySelector<HTMLElement>('[role="tabpanel"]')!;
    const slider = panel.querySelector<HTMLInputElement>("#list-density-pct")!;
    expect(slider).not.toBeNull();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("100");

    await fireEvent.input(slider, { target: { value: "20" } });
    await settle();
    expect(settings.listDensityPct).toBe(20);
    expect(settings.listDensity).toBe("compact");
    expect(document.documentElement.dataset.density).toBe("compact");

    const spaciousBtn = [
      ...panel.querySelectorAll<HTMLButtonElement>(
        '[aria-label="Плотность списка чатов"] button[role="radio"]',
      ),
    ].find((btn) => btn.textContent?.trim() === "Просторная")!;
    expect(spaciousBtn).toBeDefined();
    await fireEvent.click(spaciousBtn);
    await settle();
    expect(settings.listDensityPct).toBe(100);
    expect(spaciousBtn.getAttribute("aria-checked")).toBe("true");
    expect(settings.listDensity).toBe("comfortable");
  });

  it("toggles Auto-Archive .smooth-collapse.open via master switch", async () => {
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Инструменты"));
    await settle();

    const masterSwitch = findSwitchByTitle("Автоматический архив");
    const cardGroup = masterSwitch.closest(".card-group")!;
    const collapse = cardGroup.querySelector<HTMLElement>('.smooth-collapse[data-search-key="auto-archive"]')!;
    expect(masterSwitch.checked).toBe(false);
    expect(collapse.classList.contains("open")).toBe(false);

    await fireEvent.click(masterSwitch);
    await settle();
    expect(settings.autoArchiveEnabled).toBe(true);
    expect(collapse.classList.contains("open")).toBe(true);

    await fireEvent.click(masterSwitch);
    await settle();
    expect(settings.autoArchiveEnabled).toBe(false);
    expect(collapse.classList.contains("open")).toBe(false);
  });

  it("opens .hold-desc-popover after press-and-hold without flipping checkbox and preserves search notes", async () => {
    vi.useFakeTimers();
    try {
      mountSettingsModal("settings");
      await settle();

      const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
      await fireEvent.input(searchInput, { target: { value: "utm-метки" } });
      await settle();
      const visibleSections = [...document.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")].filter(
        (sec) => sec.style.display !== "none",
      );
      expect(visibleSections.some((sec) => sec.textContent?.includes("Защита"))).toBe(true);

      await fireEvent.input(searchInput, { target: { value: "" } });
      await settle();

      const cacheRow = [...document.querySelectorAll<HTMLLabelElement>('label.pref-row[data-has-hold-desc="true"]')].find(
        (el) => el.querySelector(".pref-title")?.textContent?.includes("Кэшировать удалённые чаты"),
      )!;
      expect(cacheRow).toBeDefined();
      const checkbox = cacheRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      expect(checkbox.checked).toBe(false);

      await fireEvent.pointerDown(cacheRow, { button: 0, pointerType: "mouse" });
      await vi.advanceTimersByTimeAsync(1150);
      await settle();

      const popover = document.querySelector<HTMLElement>(".hold-desc-popover");
      expect(popover).not.toBeNull();
      expect(popover!.textContent).toContain("Кэшировать удалённые чаты");
      expect(popover!.textContent).toContain("При кике или удалении история остаётся в архиве.");

      // Post-hold release + click must be swallowed and NOT flip the checkbox.
      await fireEvent.pointerUp(cacheRow, { button: 0, pointerType: "mouse" });
      await fireEvent.click(cacheRow);
      await settle();
      expect(checkbox.checked).toBe(false);

      const closeBtn = popover!.querySelector<HTMLButtonElement>(".hold-desc-close")!;
      await fireEvent.click(closeBtn);
      await settle();
      expect(document.querySelector(".hold-desc-popover")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports Ghost Мод master toggle, Щит и защита presets, and new atmosphere swatches", async () => {
    const toggled: [string, boolean][] = [];
    let currentPrivacy = makeSettings();
    const view = mountSettingsModal("settings", {
      privacy: currentPrivacy,
      ontoggleSetting: (key: string, val: boolean) => {
        toggled.push([key, val]);
        currentPrivacy = { ...currentPrivacy, [key]: val };
        void view.rerender({ privacy: currentPrivacy });
      },
    });
    await settle();

    const ghostMasterSwitch = document.querySelector<HTMLInputElement>(
      'label[aria-label="Включить Ghost Мод"] input[type="checkbox"]',
    )!;
    expect(ghostMasterSwitch.checked).toBe(true);
    await fireEvent.click(ghostMasterSwitch);
    await settle();
    expect(settings.theLookerEnabled).toBe(false);
    expect(ghostMasterSwitch.checked).toBe(false);

    await fireEvent.click(ghostMasterSwitch);
    await settle();
    expect(toggled).toContainEqual(["ghostRead", true]);
    expect(toggled).toContainEqual(["ghostTyping", true]);
    expect(toggled).toContainEqual(["ghostOnline", true]);

    const shieldGroup = document.querySelector<HTMLElement>('[aria-label="Профили защиты"]')!;
    const strictBtn = [...shieldGroup.querySelectorAll<HTMLButtonElement>("button.preset-chip")].find(
      (b) => b.textContent?.trim() === "Строгая",
    )!;
    await fireEvent.click(strictBtn);
    await settle();
    expect(settings.cleanUrlsOnSend).toBe(true);
    expect(settings.linkGuardMode).toBe("strict");
    expect(settings.adBlockEnabled).toBe(true);
    expect(settings.scamRegistryEnabled).toBe(true);

    const offBtn = [...shieldGroup.querySelectorAll<HTMLButtonElement>("button.preset-chip")].find(
      (b) => b.textContent?.trim() === "Выкл",
    )!;
    await fireEvent.click(offBtn);
    await settle();
    expect(settings.linkGuardMode).toBe("off");
    expect(settings.adBlockEnabled).toBe(false);
    expect(settings.scamRegistryEnabled).toBe(false);

    // Consolidated Privacy tab has 3 unified cards + collapsible Access & Protection + working Ghost/Access sub-tabs.
    expect(document.querySelectorAll(".stage-panel .stage-section")).toHaveLength(3);

    const accessChevron = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Развернуть Доступ и приватность"]',
    )!;
    expect(accessChevron).not.toBeNull();
    const accessCollapse = accessChevron.closest(".card-group")!.querySelector(".smooth-collapse")!;
    expect(accessCollapse.classList.contains("open")).toBe(false);
    await fireEvent.click(accessChevron);
    await settle();
    expect(accessCollapse.classList.contains("open")).toBe(true);

    const protectionChevron = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Развернуть Защиту"]',
    );
    if (protectionChevron) {
      await fireEvent.click(protectionChevron);
      await settle();
    }

    const accountScopeTab = document.querySelector<HTMLButtonElement>('[aria-label="Область Ghost Мода"] [role="tab"]:nth-child(2)')!;
    await fireEvent.click(accountScopeTab);
    await settle();
    expect(accountScopeTab.getAttribute("aria-selected")).toBe("true");
    expect(document.body.textContent).toContain("Нет доступных слотов аккаунтов.");

    const hiddenAccessTab = document.querySelector<HTMLButtonElement>('[aria-label="Режим защиты доступа"] [role="tab"]:nth-child(2)')!;
    await fireEvent.click(hiddenAccessTab);
    await settle();
    expect(document.body.textContent).toContain("Rust PIN");

    await fireEvent.click(findTab("Оформление"));
    await settle();

    // Glass Touch segmented controls render proper <button role="radio"> without broken .seg-option wrappers.
    expect(document.querySelector(".seg-option")).toBeNull();
    const pressGroup = document.querySelector<HTMLElement>('[aria-label="Стиль нажатия"]')!;
    const jellyBtn = [...pressGroup.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find(
      (b) => b.textContent?.trim() === "Желе",
    )!;
    await fireEvent.click(jellyBtn);
    await settle();
    expect(settings.pressStyle).toBe("jelly");

    const speedGroup = document.querySelector<HTMLElement>('[aria-label="Скорость анимаций"]')!;
    const smoothBtn = [...speedGroup.querySelectorAll<HTMLButtonElement>('button[role="radio"]')].find(
      (b) => b.textContent?.trim() === "Плавно",
    )!;
    await fireEvent.click(smoothBtn);
    await settle();
    expect(settings.animSpeed).toBe("smooth");

    const atmGroup = document.querySelector<HTMLElement>('[aria-label="Атмосфера фона"]')!;
    for (const [label, id] of [
      ["Туман", "fog"],
      ["Абрикос", "apricot"],
      ["Мох", "moss"],
      ["Сумерки", "dusk"],
    ] as const) {
      const pill = [...atmGroup.querySelectorAll<HTMLButtonElement>("button.atm-pill")].find(
        (b) => b.textContent?.trim() === label,
      )!;
      expect(pill).toBeDefined();
      expect(pill.querySelector(".atm-swatch")).not.toBeNull();
      await fireEvent.click(pill);
      await settle();
      expect(settings.atmosphere).toBe(id);
      expect(document.documentElement.dataset.atmosphere).toBe(id);
    }
  });

  it("does not swallow Enter keydown on shield preset buttons inside the Защита accordion header", async () => {
    mountSettingsModal("settings");
    await settle();

    const protectionHeader = [...document.querySelectorAll<HTMLElement>(".accordion-head-row")].find(
      (el) => el.textContent?.includes("Защита"),
    )!;
    expect(protectionHeader).toBeDefined();
    expect(protectionHeader.getAttribute("aria-expanded")).toBe("false");

    const strictBtn = [...protectionHeader.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Строгая",
    )!;
    expect(strictBtn).toBeDefined();

    const evt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    strictBtn.dispatchEvent(evt);
    await settle();

    expect(evt.defaultPrevented).toBe(false);
    expect(protectionHeader.getAttribute("aria-expanded")).toBe("false");
  });

  it("displays account ID pill in SettingsModal, copies it, handles clipboard failure, and ignores stale completion after account switch", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let resolveCopy = () => {};
    const writeText = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    try {
      const view = mountSettingsModal("settings", {
        me: {
          id: 1930060042,
          name: "Alex",
          username: "alex",
          phone: null,
          photoId: null,
        },
      });
      await settle();
      await fireEvent.click(findTab("Аккаунт и устройство"));
      await settle();

      const pill = document.querySelector<HTMLButtonElement>(".account-id-pill");
      expect(pill).not.toBeNull();
      expect(pill?.textContent?.trim()).toBe("1930060042");
      expect(pill?.getAttribute("aria-label")).toBe("Скопировать ID 1930060042");

      const seqBeforeStale = toastState.seq;
      await fireEvent.click(pill!);
      expect(writeText).toHaveBeenCalledWith("1930060042");

      // Switch account while clipboard write is still pending: stale toast must be suppressed.
      await view.rerender({
        me: {
          id: 777000,
          name: "Other",
          username: null,
          phone: null,
          photoId: null,
        },
      });
      await settle();
      resolveCopy();
      await settle();
      expect(toastState.seq).toBe(seqBeforeStale);

      const pillAfter = document.querySelector<HTMLButtonElement>(".account-id-pill");
      expect(pillAfter?.textContent?.trim()).toBe("777000");

      // Clipboard rejection surfaces error toast cleanly.
      writeText.mockRejectedValueOnce(new Error("denied"));
      await fireEvent.click(pillAfter!);
      await settle();
      expect(writeText).toHaveBeenLastCalledWith("777000");
      expect(toastState.seq).toBeGreaterThan(seqBeforeStale);
      expect(toastState.kind).toBe("error");
      expect(toastState.text).toContain("Не удалось скопировать");
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("themes crystal preview stage reactively, uses circular bokeh orbs, and mounts hold popover outside clipped settings-hub", async () => {
    vi.useFakeTimers();
    const prevPack = settings.iconPack;
    const prevTint = settings.iconTint;
    const prevSync = settings.systemAccentSync;
    try {
      const view = mountSettingsModal("settings", { theme: "dark" });
      await settle();
      await fireEvent.click(findTab("Оформление"));
      await settle();

      const stage = document.querySelector<HTMLElement>(".preview-stage");
      expect(stage).not.toBeNull();
      expect(stage?.dataset.theme).toBe("dark");
      expect(stage?.dataset.atm).toBe("aurora");
      expect(stage?.dataset.accent).toBe("glacier");
      // Bokeh orbs must be circular CSS spans, not distorted SVG <circle> under preserveAspectRatio="none".
      expect(stage?.querySelectorAll(".stage-orb")).toHaveLength(2);
      expect(stage?.querySelectorAll(".wave-bg circle")).toHaveLength(0);

      // Theme, palette, icon tint, and icon pack changes propagate to preview-stage and crystal icons.
      await view.rerender({ theme: "light" });
      await settle();
      expect(stage?.dataset.theme).toBe("light");

      const emeraldBtn = [...document.querySelectorAll<HTMLButtonElement>(".palette-swatch")].find((b) =>
        b.textContent?.includes("Изумруд"),
      );
      expect(emeraldBtn).toBeTruthy();
      await fireEvent.click(emeraldBtn!);
      await settle();
      expect(stage?.dataset.accent).toBe("emerald");

      const accentTintBtn = [...document.querySelectorAll<HTMLButtonElement>(".seg-btn")].find(
        (b) => b.textContent?.trim() === "Акцент",
      );
      if (accentTintBtn) {
        await fireEvent.click(accentTintBtn);
        await settle();
        expect(stage?.dataset.iconTint).toBe("accent");
      }

      // Neural typing preset "Эллада" sits right before "Свой" and activates Ancient Greek scramble.
      const presetBtns = [...document.querySelectorAll<HTMLButtonElement>(".chip-row .chip-pill")];
      const names = presetBtns.map((b) => b.textContent?.trim());
      const hellasIdx = names.indexOf("Эллада");
      const customIdx = names.indexOf("Свой");
      expect(hellasIdx).toBeGreaterThan(-1);
      expect(customIdx).toBe(hellasIdx + 1);

      await fireEvent.click(presetBtns[hellasIdx]!);
      await settle();
      expect(settings.neuralTyping.preset).toBe(HELLAS_NEURAL_PRESET_ID);
      expect(settings.neuralTyping.scramble).toBe(true);
      expect(settings.neuralTyping.scrambleScript).toBe("hellas");
      expect(settings.neuralTyping.glowColor).toBe("marble");

      // Hold-description popover must render as a sibling OUTSIDE .settings-hub so overflow:hidden never clips it.
      const hub = document.querySelector<HTMLElement>(".settings-hub");
      const overlay = document.querySelector<HTMLElement>(".settings-overlay");
      const row = document.querySelector<HTMLElement>("label.pref-row");
      expect(hub).not.toBeNull();
      expect(overlay).not.toBeNull();
      expect(row).not.toBeNull();

      await fireEvent.pointerDown(row!, { button: 0, pointerId: 31, pointerType: "mouse", clientX: 280, clientY: 620 });
      await vi.advanceTimersByTimeAsync(700);
      await settle();

      const pop = document.querySelector<HTMLElement>(".global-hold-desc");
      expect(pop).not.toBeNull();
      expect(overlay?.contains(pop)).toBe(true);
      expect(hub?.contains(pop)).toBe(false);

      await fireEvent.pointerUp(row!, { button: 0, pointerId: 31, pointerType: "mouse" });
    } finally {
      vi.useRealTimers();
      settings.iconPack = prevPack;
      settings.iconTint = prevTint;
      settings.systemAccentSync = prevSync;
    }
  });

  it("animates NeuralText in Hellas preset from Ancient Greek glyphs into final text on a persistent token node", async () => {
    vi.useFakeTimers();
    const rafQueue: FrameRequestCallback[] = [];
    let nowMs = 0;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const origNow = performance.now.bind(performance);
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);

    const stepFrame = async (dtMs: number) => {
      nowMs += dtMs;
      const pending = rafQueue.splice(0);
      for (const cb of pending) cb(nowMs);
      await settle();
    };

    try {
      const onComplete = vi.fn();
      const cfg = applyNeuralPreset(HELLAS_NEURAL_PRESET_ID, {
        ...settings.neuralTyping,
        enabled: true,
      });
      const view = render(NeuralText, {
        props: { text: "Привет", config: cfg, onComplete },
      });
      await settle();

      // Step enough time to reveal first characters while still inside the Greek hold window.
      await stepFrame(60);
      await stepFrame(60);
      const firstTokBefore = view.container.querySelector<HTMLElement>(".nt-tok");
      const greekOverlay = view.container.querySelector<HTMLElement>(".nt-hellas-greek");
      const realSpan = view.container.querySelector<HTMLElement>(".nt-hellas-real");
      expect(firstTokBefore).not.toBeNull();
      expect(greekOverlay).not.toBeNull();
      expect(greekOverlay?.getAttribute("aria-hidden")).toBe("true");
      expect(greekOverlay?.textContent?.trim().length).toBeGreaterThan(0);
      expect(realSpan?.textContent).toBe("П");
      expect(onComplete).not.toHaveBeenCalled();

      // Advance past full reveal + Greek hold + smooth morph tail (~1200ms).
      for (let i = 0; i < 24; i += 1) {
        await stepFrame(60);
      }
      await vi.advanceTimersByTimeAsync(150);
      await settle();

      // The exact same outer .nt-tok node stays mounted across morph completion (no double-bounce remount).
      const firstTokAfter = view.container.querySelector<HTMLElement>(".nt-tok");
      expect(firstTokAfter).toBe(firstTokBefore);
      expect(view.container.querySelector(".nt-hellas-greek")).toBeNull();
      expect(view.container.textContent?.trim()).toBe("Привет");
      expect([...view.container.querySelectorAll(".nt-tok")].map((el) => el.textContent).join("")).toBe("Привет");
      expect(onComplete).toHaveBeenCalledTimes(1);
      view.unmount();

      // Word mode with attached emoji ("Привет🔥! Мир"): maps letters to Greek while keeping 🔥! intact.
      const onWordComplete = vi.fn();
      const wordCfg = {
        ...applyNeuralPreset(HELLAS_NEURAL_PRESET_ID, settings.neuralTyping),
        enabled: true,
        byWords: true,
      };
      const wordView = render(NeuralText, {
        props: { text: "Привет🔥! Мир", config: wordCfg, onComplete: onWordComplete },
      });
      await settle();
      await stepFrame(80);
      await stepFrame(80);
      await stepFrame(80);
      await stepFrame(80);
      const wordGreek = wordView.container.querySelector<HTMLElement>(".nt-hellas-greek");
      expect(wordGreek).not.toBeNull();
      expect(wordGreek?.textContent?.endsWith("🔥!")).toBe(true);
      expect(wordGreek?.textContent).not.toBe("Привет🔥!");
      wordView.unmount();

      // App-level data-reduced-motion="true" before mount renders plain immediately,
      // and unmounting before microtask flushes suppresses stale onComplete.
      document.documentElement.setAttribute("data-reduced-motion", "true");
      const onReducedBefore = vi.fn();
      const plainView = render(NeuralText, {
        props: { text: "Афины", config: cfg, onComplete: onReducedBefore },
      });
      expect(plainView.container.querySelector(".nt-plain")?.textContent).toBe("Афины");
      expect(plainView.container.querySelector(".nt-hellas-greek")).toBeNull();
      plainView.unmount();
      await Promise.resolve();
      await settle();
      expect(onReducedBefore).not.toHaveBeenCalled();

      // Switching from reduced (enabled: false) to animated synchronously before microtask flushes
      // cancels the stale reduced microtask instead of firing onComplete on the new animated run.
      document.documentElement.removeAttribute("data-reduced-motion");
      const onSwitchComplete = vi.fn();
      const switchView = render(NeuralText, {
        props: { text: "Спарта", config: { ...cfg, enabled: false }, onComplete: onSwitchComplete },
      });
      // Immediately flip to animated in the same tick before queueMicrotask runs.
      const rerenderPromise = switchView.rerender({
        text: "Спарта",
        config: { ...cfg, enabled: true },
        onComplete: onSwitchComplete,
      });
      await rerenderPromise;
      await settle();
      expect(onSwitchComplete).not.toHaveBeenCalled();
      expect(switchView.container.querySelector(".nt-done")).toBeNull();
      switchView.unmount();

      // Mid-morph toggle of data-reduced-motion="true" cancels active Hellas animation immediately.
      const onMidReduced = vi.fn();
      const midView = render(NeuralText, {
        props: { text: "Эллада", config: cfg, onComplete: onMidReduced },
      });
      await settle();
      await stepFrame(60);
      await stepFrame(60);
      expect(midView.container.querySelector(".nt-hellas-greek")).not.toBeNull();
      expect(onMidReduced).not.toHaveBeenCalled();

      document.documentElement.setAttribute("data-reduced-motion", "true");
      await settle();
      expect(midView.container.querySelector(".nt-plain")?.textContent).toBe("Эллада");
      expect(midView.container.querySelector(".nt-hellas-greek")).toBeNull();
      expect(onMidReduced).toHaveBeenCalledTimes(1);
      midView.unmount();
    } finally {
      document.documentElement.removeAttribute("data-reduced-motion");
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      performance.now = origNow;
      vi.useRealTimers();
    }
  });

  it("collapses and expands SettingsAccordionCard sections with inert focus guard, fold-all button, and search auto-expand", async () => {
    sessionStorage.clear();
    mountSettingsModal("settings");
    await settle();

    await fireEvent.click(findTab("Память и сеть"));
    await settle();

    const storageTrigger = document.querySelector<HTMLButtonElement>("#acc-trig-memory-storage")!;
    const mediaTrigger = document.querySelector<HTMLButtonElement>("#acc-trig-memory-media")!;
    const mediaPanel = document.querySelector<HTMLElement>("#acc-panel-memory-media")!;
    expect(storageTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(mediaTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(mediaPanel.hasAttribute("inert")).toBe(true);

    // Search matching header-only title ("Запуск и поведение окна") also auto-expands its card.
    const searchInput = document.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    await fireEvent.input(searchInput, { target: { value: "поведение окна" } });
    await settleSearch();
    expect(document.querySelector<HTMLElement>("#acc-panel-memory-launch")?.classList.contains("open")).toBe(true);

    // Search "EXIF" auto-expands the collapsed memory-media card, and clearing restores collapsed state.
    await fireEvent.input(searchInput, { target: { value: "EXIF" } });
    await settleSearch();
    expect(document.querySelector<HTMLElement>("#acc-panel-memory-media")?.classList.contains("open")).toBe(true);

    await fireEvent.input(searchInput, { target: { value: "" } });
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#acc-trig-memory-media")?.getAttribute("aria-expanded")).toBe("false");

    // Tab-level "Свернуть все" / "Развернуть все" toggles every card on the active tab.
    const foldBtn = document.querySelector<HTMLButtonElement>(".stage-fold-btn")!;
    expect(foldBtn.textContent).toContain("Свернуть все");
    await fireEvent.click(foldBtn);
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#acc-trig-memory-storage")?.getAttribute("aria-expanded")).toBe("false");
    expect(foldBtn.textContent).toContain("Развернуть все");

    await fireEvent.click(foldBtn);
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#acc-trig-memory-storage")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector<HTMLButtonElement>("#acc-trig-memory-media")?.getAttribute("aria-expanded")).toBe("true");
    sessionStorage.clear();
  });

  it("supports roving tabindex, Arrow/Home/End keyboard navigation, and tabpanel wiring on nested settings tabs (R05-1)", async () => {
    mountSettingsModal("settings", { privacy: makeSettings({ ghostRead: true }) });
    await settle();

    // Ghost scope nested tablist
    const ghostGlobal = document.querySelector<HTMLButtonElement>("#ghost-scope-tab-global")!;
    const ghostAccount = document.querySelector<HTMLButtonElement>("#ghost-scope-tab-account")!;
    expect(ghostGlobal.tabIndex).toBe(0);
    expect(ghostAccount.tabIndex).toBe(-1);
    expect(ghostGlobal.getAttribute("aria-controls")).toBe("ghost-scope-panel-global");
    expect(document.querySelector("#ghost-scope-panel-global")?.getAttribute("role")).toBe("tabpanel");
    expect(document.querySelector("#ghost-scope-panel-global")?.getAttribute("aria-labelledby")).toBe("ghost-scope-tab-global");

    ghostGlobal.focus();
    await fireEvent.keyDown(ghostGlobal, { key: "ArrowRight" });
    await settle();
    expect(document.activeElement).toBe(ghostAccount);
    expect(ghostAccount.getAttribute("aria-selected")).toBe("true");
    expect(ghostAccount.tabIndex).toBe(0);
    expect(ghostGlobal.tabIndex).toBe(-1);
    expect(document.querySelector("#ghost-scope-panel-account")?.getAttribute("role")).toBe("tabpanel");

    await fireEvent.keyDown(ghostAccount, { key: "Home" });
    await settle();
    expect(document.activeElement).toBe(ghostGlobal);
    expect(ghostGlobal.getAttribute("aria-selected")).toBe("true");

    await fireEvent.keyDown(ghostGlobal, { key: "End" });
    await settle();
    expect(document.activeElement).toBe(ghostAccount);

    await fireEvent.keyDown(ghostAccount, { key: "ArrowLeft" });
    await settle();
    expect(document.activeElement).toBe(ghostGlobal);

    // Access protection nested tablist
    const accessChevron = document.querySelector<HTMLButtonElement>('button[aria-label="Развернуть Доступ и приватность"]')!;
    await fireEvent.click(accessChevron);
    await settle();

    const passcodeTab = document.querySelector<HTMLButtonElement>("#access-tab-passcode")!;
    const hiddenTab = document.querySelector<HTMLButtonElement>("#access-tab-hidden")!;
    expect(passcodeTab.tabIndex).toBe(0);
    expect(hiddenTab.tabIndex).toBe(-1);
    expect(document.querySelector("#access-panel-passcode")?.getAttribute("role")).toBe("tabpanel");

    passcodeTab.focus();
    await fireEvent.keyDown(passcodeTab, { key: "ArrowRight" });
    await settle();
    expect(document.activeElement).toBe(hiddenTab);
    expect(hiddenTab.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector("#access-panel-hidden")?.getAttribute("role")).toBe("tabpanel");
  });

  it("uses unambiguous label and requires confirmation before disabling app passcode (R05-2)", async () => {
    await setPasscode("2468", "9110", 5);
    const onpasscodeChanged = vi.fn();
    const view = mountSettingsModal("settings", { onpasscodeChanged });
    await settle();

    const accessChevron = document.querySelector<HTMLButtonElement>('button[aria-label="Развернуть Доступ и приватность"]')!;
    await fireEvent.click(accessChevron);
    await settle();

    const disableBtn = view.getByRole("button", { name: "Отключить код-пароль" });
    expect(disableBtn).toBeTruthy();

    // First click opens confirmation without clearing passcode.
    await fireEvent.click(disableBtn);
    await settle();
    expect(getPasscodeState().enabled).toBe(true);
    const confirmBox = view.getByRole("region", { name: "Подтверждение отключения код-пароля" });
    expect(confirmBox.textContent).toContain("код паники");

    // Cancel keeps passcode enabled.
    await fireEvent.click(confirmBox.querySelector<HTMLButtonElement>("button.ghost")!);
    await settle();
    expect(getPasscodeState().enabled).toBe(true);
    expect(view.queryByRole("region", { name: "Подтверждение отключения код-пароля" })).toBeNull();

    // Confirming disables passcode.
    await fireEvent.click(disableBtn);
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Подтвердить отключение" }));
    await settle();
    expect(getPasscodeState().enabled).toBe(false);
    expect(onpasscodeChanged).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it("computes AA-readable foreground ink for outgoing preview across all built-in accents and custom colors in light and dark themes (R13-1)", async () => {
    const builtIn: Record<"dark" | "light", Record<"glacier" | "emerald" | "violet" | "amber" | "rose" | "graphite", string>> = {
      dark: {
        glacier: "#23354f",
        emerald: "#1b5e46",
        violet: "#4c3582",
        amber: "#6b4416",
        rose: "#702944",
        graphite: "#363c44",
      },
      light: {
        glacier: "#d9e7f8",
        emerald: "#3cae7e",
        violet: "#9d80ef",
        amber: "#e09234",
        rose: "#e46c92",
        graphite: "#8a99aa",
      },
    };
    const toHex = (raw: string) => {
      const m = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(raw.trim());
      if (m) {
        return `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("")}`;
      }
      return raw.trim();
    };

    for (const theme of ["light", "dark"] as const) {
      for (const accent of ["glacier", "emerald", "violet", "amber", "rose", "graphite"] as const) {
        settings.accentPalette = accent;
        const view = mountSettingsModal("settings", { initialTab: "interface", theme });
        await settle();
        const btn = view.container.querySelector<HTMLButtonElement>(".preview-outgoing")!;
        const inkHex = toHex(btn.style.color);
        expect(contrastRatio(builtIn[theme][accent], inkHex), `${theme}/${accent} (${inkHex})`).toBeGreaterThanOrEqual(4.5);
        cleanup();
      }

      for (const customHex of ["#ffffff", "#000000", "#3399ff", "#ffdb00", "#ff2d55"]) {
        settings.accentPalette = "custom";
        settings.customAccentColor = customHex;
        const view = mountSettingsModal("settings", { initialTab: "interface", theme });
        await settle();
        const btn = view.container.querySelector<HTMLButtonElement>(".preview-outgoing")!;
        const inkHex = toHex(btn.style.color);
        const derivedBg = deriveCustomAccentTokens(customHex, theme).bubbleOut;
        expect(contrastRatio(derivedBg, inkHex), `${theme}/custom ${customHex} (${inkHex} on ${derivedBg})`).toBeGreaterThanOrEqual(4.5);
        cleanup();
      }
    }
  });

  it("reflects effective account overrides and ghostStories in Ghost master status without erasing other accounts (R28-1)", async () => {
    settings.theLookerEnabled = false;
    const setAccountSpy = vi.spyOn(api, "setAccountPrivacy").mockImplementation(async (slot, profile) => {
      return {
        ...currentPrivacy,
        accountPrivacy: {
          ...currentPrivacy.accountPrivacy,
          [slot]: profile,
        },
      };
    });

    let currentPrivacy = makeSettings({
      ghostRead: false,
      ghostStories: true,
      accountPrivacy: {
        "slot-a": {
          ghostRead: true,
          ghostTyping: false,
          ghostOnline: false,
          markReadAfterSend: false,
          saveDeleted: true,
          saveTtl: false,
          cacheRemovedChats: false,
          spoilerChatIds: [],
        },
        "slot-b": {
          ghostRead: true,
          ghostTyping: true,
          ghostOnline: false,
          markReadAfterSend: false,
          saveDeleted: false,
          saveTtl: false,
          cacheRemovedChats: false,
          spoilerChatIds: [],
        },
      },
    });
    const toggled: [string, boolean][] = [];
    try {
      const view = mountSettingsModal("settings", {
        accountSlot: "slot-a",
        privacy: currentPrivacy,
        ontoggleSetting: (key: string, val: boolean) => {
          toggled.push([key, val]);
          currentPrivacy = { ...currentPrivacy, [key]: val };
          void view.rerender({ accountSlot: "slot-a", privacy: currentPrivacy });
        },
        onprivacyUpdated: (next: ReturnType<typeof makeSettings>) => {
          currentPrivacy = next;
          void view.rerender({ accountSlot: "slot-a", privacy: currentPrivacy });
        },
      });
      await settle();

      const masterInput = document.querySelector<HTMLInputElement>('label[aria-label="Включить Ghost Мод"] input[type="checkbox"]')!;
      expect(masterInput.checked).toBe(true);
      expect(view.container.querySelector(".ghost-status-pill")?.textContent?.trim()).toBe("Активен");
      expect(view.container.textContent).toContain("Профиль аккаунта");
      expect(view.container.textContent).toContain("Другие аккаунты: 1");

      // Turning master OFF disables current account override + ghostStories, while preserving slot-b override and disclosing it.
      await fireEvent.click(masterInput);
      await settle();
      expect(setAccountSpy).toHaveBeenCalledWith(
        "slot-a",
        expect.objectContaining({ ghostRead: false, saveDeleted: false }),
      );
      expect(toggled).toContainEqual(["ghostStories", false]);
      expect(masterInput.checked).toBe(false);
      expect(view.container.querySelector(".ghost-status-pill")?.textContent?.trim()).toBe("Выкл (есть др. аккаунты)");
      expect(currentPrivacy.accountPrivacy["slot-b"]?.ghostRead).toBe(true);
    } finally {
      setAccountSpy.mockRestore();
    }
  });

  it("discloses retention and rewriting effects before applying Maximum privacy preset and supports Cancel (R28-2)", async () => {
    const toggled: [string, boolean][] = [];
    const view = mountSettingsModal("settings", {
      privacy: makeSettings(),
      ontoggleSetting: (key: string, val: boolean) => toggled.push([key, val]),
    });
    await settle();

    const maxBtn = [...document.querySelectorAll<HTMLButtonElement>("button.preset-chip")].find(
      (b) => b.textContent?.trim() === "Максимум",
    )!;
    await fireEvent.click(maxBtn);
    await settle();

    expect(toggled).toEqual([]);
    const panel = view.getByRole("region", { name: "Подтверждение профиля приватности" });
    expect(panel.textContent).toContain("Исчезающие медиа");
    expect(panel.textContent).toContain("Перезапись сообщений");

    // Cancelling leaves settings untouched.
    await fireEvent.click(panel.querySelector<HTMLButtonElement>("button.ghost")!);
    await settle();
    expect(toggled).toEqual([]);
    expect(view.queryByRole("region", { name: "Подтверждение профиля приватности" })).toBeNull();

    // Confirming applies preset through ontoggleSetting (Rust remains source of truth).
    await fireEvent.click(maxBtn);
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Применить «Максимум»" }));
    await settle();
    expect(toggled).toContainEqual(["saveTtl", true]);
    expect(toggled).toContainEqual(["shredBeforeDelete", true]);
  });
});
