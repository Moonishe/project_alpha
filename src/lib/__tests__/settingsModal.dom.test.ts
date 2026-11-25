import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SettingsModal from "../SettingsModal.svelte";
import { settings } from "../settings.svelte";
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
  settings.listDensity = "comfortable";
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

    const chip200 = [...panel.querySelectorAll<HTMLButtonElement>("button.chip-pill")].find(
      (btn) => btn.textContent?.trim() === "200%",
    );
    expect(chip200).toBeDefined();
    await fireEvent.click(chip200!);
    await settle();
    expect(settings.textScalePct).toBe(200);
    expect(document.documentElement.style.getPropertyValue("--scale")).toBe("2");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("2");

    const chip100 = [...panel.querySelectorAll<HTMLButtonElement>("button.chip-pill")].find(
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

    const compactBubbleBtn = [
      ...panel.querySelectorAll<HTMLButtonElement>('[aria-label="Стиль пузырей"] button[role="radio"]'),
    ].find((btn) => btn.textContent?.trim() === "Компактные");
    expect(compactBubbleBtn).toBeDefined();
    await fireEvent.click(compactBubbleBtn!);
    await settle();
    expect(settings.bubbleRadius).toBe("compact");
    expect(compactBubbleBtn!.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--bubble-radius")).toBe("10px");
    expect(preview.style.getPropertyValue("--bubble-radius")).toBe("10px");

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
});
