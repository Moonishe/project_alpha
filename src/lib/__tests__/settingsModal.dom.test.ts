import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SettingsModal from "../SettingsModal.svelte";
import NeuralText from "../NeuralText.svelte";
import { HELLAS_NEURAL_PRESET_ID, applyNeuralPreset } from "../neuralTyping";
import { settings } from "../settings.svelte";
import { toastState } from "../notify.svelte";
import { makeSettings } from "../test-setup/fixtures";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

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
      await settle();
      const visibleSections = [...panel.querySelectorAll<HTMLElement>(".stage-section")].filter(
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
    await settle();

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
      const visibleSections = [...document.querySelectorAll<HTMLElement>(".stage-section")].filter(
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
    await settle();
    expect(document.querySelector<HTMLElement>("#acc-panel-memory-launch")?.classList.contains("open")).toBe(true);

    // Search "EXIF" auto-expands the collapsed memory-media card, and clearing restores collapsed state.
    await fireEvent.input(searchInput, { target: { value: "EXIF" } });
    await settle();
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
});
