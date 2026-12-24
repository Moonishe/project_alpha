import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProfileNavigation from "./ProfileNavigation.svelte";
import navigationSource from "./ProfileNavigation.svelte?raw";
import infoPanelSource from "../views/InfoPanel.svelte?raw";

afterEach(cleanup);

const categories = [
  { kind: "media" as const, label: "Медиа", count: 12, icon: "image" as const },
  { kind: "file" as const, label: "Файлы", count: 5, icon: "file" as const },
  { kind: "link" as const, label: "Ссылки", count: 9, icon: "link" as const },
  { kind: "voice" as const, label: "Голосовые", count: 3, icon: "mic" as const },
  { kind: "audio" as const, label: "Музыка", count: 2, icon: "music" as const },
];

async function renderNavigation(onselect = vi.fn()) {
  const view = render(ProfileNavigation, {
    props: {
      tabs: categories,
      active: null,
      activityOpen: false,
      loading: false,
      kind: "user",
      prefix: "test",
      onselect,
      onactivity: vi.fn(),
    },
  });
  const panel = view.container.querySelector<HTMLElement>(".library")?.parentElement;
  if (panel) panel.getBoundingClientRect = () => ({ width: 340, height: 600, x: 0, y: 0, top: 0, left: 0, right: 340, bottom: 600, toJSON: () => ({}) });
  window.dispatchEvent(new Event("resize"));
  await tick();
  return { ...view, onselect };
}

describe("ProfileNavigation narrow layout", () => {
  it("keeps every attachment category visible in the compact layout", async () => {
    const { container } = await renderNavigation();
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal");
    expect(tablist.querySelectorAll("[role=tab]")).toHaveLength(5);
    expect(container.querySelector(".attachments-toggle")).toBeNull();
    expect([...tablist.querySelectorAll<HTMLElement>("[role=tab]")].map(tab => tab.getAttribute("aria-label"))).toEqual([
      "Медиа · 12", "Файлы · 5", "Ссылки · 9", "Голосовые · 3", "Музыка · 2",
    ]);
  });

  it.each([false, true])("keeps the notification switch named and operable in the compact profile (activity=%s)", async activityOpen => {
    const toggle = vi.fn();
    const { container, rerender } = render(ProfileNavigation, {
      props: { tabs: categories, active: null, activityOpen, loading: false, kind: "user", prefix: "notifications",
        onselect: vi.fn(), onactivity: vi.fn(), notifications: { enabled: false, busy: false, error: "", toggle } },
    });
    const panel = container.querySelector<HTMLElement>(".library")!.parentElement!;
    panel.getBoundingClientRect = () => ({ width: 340, height: 600, x: 0, y: 0, top: 0, left: 0, right: 340, bottom: 600, toJSON: () => ({}) });
    window.dispatchEvent(new Event("resize"));
    await tick();
    const control = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(control.getAttribute("aria-label")).toBe("Уведомления");
    expect(control.querySelector(".section-name")?.textContent).toBe("Уведомления");
    expect(control.getAttribute("aria-checked")).toBe("false");
    await fireEvent.click(control);
    expect(toggle).toHaveBeenCalledOnce();
    await rerender({ notifications: { enabled: true, busy: false, error: "", toggle } });
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(control.querySelector(".count")?.textContent).toBe("Вкл.");
  });

  it("selects the voice category directly and preserves its accessible count", async () => {
    const { container, onselect } = await renderNavigation();
    const voice = container.querySelector<HTMLButtonElement>('[role="tab"][data-kind="voice"]')!;
    expect(voice.getAttribute("aria-label")).toBe("Голосовые · 3");
    await fireEvent.click(voice);
    expect(onselect).toHaveBeenCalledExactlyOnceWith("voice");
  });

  it.each([300, 340, 380, 560])("updates orientation and keyboard selection after an observed resize to %ipx", async (width) => {
    let notify = () => {};
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { notify = callback; }
      observe = observe;
      disconnect = disconnect;
    });
    try {
      const { container, onselect, unmount } = await renderNavigation();
      expect(observe).toHaveBeenCalled();
      const panel = container.querySelector<HTMLElement>(".library")?.parentElement;
      if (panel) panel.getBoundingClientRect = () => ({ width, height: 600, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 600, toJSON: () => ({}) });
      notify();
      await tick();
      expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe(width < 480 ? "horizontal" : "vertical");
      const media = container.querySelector<HTMLButtonElement>('[data-kind="media"]')!;
      media.focus();
      await fireEvent.keyDown(media, { key: "End" });
      expect(onselect).toHaveBeenLastCalledWith("audio");
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the profile header centered through 480px while preserving the two-column layout above it", () => {
    expect(navigationSource).toContain("@container profile-panel (max-width: 479.98px)");
    expect(navigationSource).toContain("@container profile-panel (min-width: 480px)");
    expect(navigationSource).not.toContain(".library .notify .section-name { display: none; }");
    expect(navigationSource).toMatch(/\.library \.notify \.section-name\s*\{[^}]*white-space: normal[^}]*overflow-wrap: anywhere/);
    expect(navigationSource).toContain("grid-template-columns: repeat(2, minmax(0, 1fr));");
    expect(navigationSource).toContain(".tab-strip .count");
    expect(navigationSource).toContain("@container profile-panel (width < 170px)");
    expect(navigationSource).not.toContain(".tabs {\n      display: flex;");
    expect(navigationSource).not.toContain("overflow-x: auto;");
    expect(infoPanelSource).toMatch(/@container profile-panel \(max-width: 479\.98px\)\s*\{\s*\.hero \{[^}]*justify-items: center; text-align: center;/);
    expect(navigationSource).toContain("@container profile-panel (min-width: 480px)");
    const compactRule = navigationSource.match(/@container profile-panel \(max-width: 479\.98px\)/)?.[0];
    expect(compactRule).toBeTruthy();

  });

  it("uses two roomy rows in activity so every shortcut label has space", () => {
    expect(navigationSource).toContain(".library.activity { grid-template-columns: minmax(0, 1fr); gap: 4px; }");
    expect(navigationSource).toContain(".library.activity .tab-strip { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); }");
    expect(navigationSource).toContain(".library.activity .tab-strip .section-name { width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }");
    expect(navigationSource).toContain(".library.activity .tab-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }");
  });

  it("announces horizontal activity shortcuts even in a wide panel", async () => {
    const view = await renderNavigation();
    const panel = view.container.querySelector<HTMLElement>(".library")!.parentElement!;
    panel.getBoundingClientRect = () => ({ width: 560, height: 160, x: 0, y: 0, top: 0, left: 0, right: 560, bottom: 160, toJSON: () => ({}) });
    window.dispatchEvent(new Event("resize"));
    await tick();
    await view.rerender({ activityOpen: true });
    expect(view.container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");
    await view.rerender({ activityOpen: false });
    expect(view.container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("vertical");
  });

  it("caps the intrinsic activity navigation in short panels regardless of media or width", () => {
    // Layout is browser-owned; guard the explicit bound and its cascade scope here.
    // Four classes outrank both the no-media (three) and narrow shared (two) rules.
    expect(infoPanelSource).toMatch(/\.profile-workspace\.activity\s*>\s*\.profile-scroll\.activity-navigation\s*\{[^}]*flex:\s*0 1 auto;[^}]*max-height:\s*45%;[^}]*padding:\s*0;/);
  });
});
