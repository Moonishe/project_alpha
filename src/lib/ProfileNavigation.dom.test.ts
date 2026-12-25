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
    const state = control.querySelector(".notification-state")!;
    expect(state.textContent).toBe("Вкл.");
    expect(state.getAttribute("aria-hidden")).toBe("true");
    expect(control.querySelector("button")).toBeNull();
    expect(control.querySelector(".os-switch")).toBeNull();
    expect(control.closest('[role="tablist"]')).toBeNull();
    control.focus();
    await rerender({ notifications: { enabled: false, busy: true, error: "", toggle } });
    expect(state.textContent).toBe("Ждите");
    expect(control.getAttribute("aria-disabled")).toBe("true");
    expect(control.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(control);
    await fireEvent.click(control);
    expect(toggle).toHaveBeenCalledOnce();
    await rerender({ notifications: { enabled: false, busy: false, error: "Не удалось изменить уведомления", toggle } });
    expect(state.textContent).toBe("Выкл.");
    expect(control.getAttribute("aria-disabled")).toBe("false");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Не удалось изменить уведомления");
  });

  it("keeps a solo setting full width and marks odd tile counts for a final full-width row", async () => {
    const { container, rerender } = render(ProfileNavigation, {
      props: { tabs: categories.slice(0, 2), active: null, activityOpen: false, loading: false, kind: "group", prefix: "odd",
        onselect: vi.fn(), onactivity: vi.fn(), notifications: { enabled: true, busy: false, error: "", toggle: vi.fn() } },
    });
    const grid = container.querySelector(".tab-strip")!;
    expect(grid.classList.contains("multiple")).toBe(true);
    expect(grid.classList.contains("odd")).toBe(true);
    expect(grid.querySelectorAll("button")).toHaveLength(3);
    await rerender({ tabs: [] });
    expect(grid.classList.contains("multiple")).toBe(false);
    expect(grid.querySelectorAll("button")).toHaveLength(1);
    expect(grid.querySelector("button")?.getAttribute("role")).toBe("switch");
  });

  it("selects the voice category directly and preserves its accessible count", async () => {
    const { container, onselect } = await renderNavigation();
    const voice = container.querySelector<HTMLButtonElement>('[role="tab"][data-kind="voice"]')!;
    expect(voice.getAttribute("aria-label")).toBe("Голосовые · 3");
    await fireEvent.click(voice);
    expect(onselect).toHaveBeenCalledExactlyOnceWith("voice");
  });

  it.each([200, 300, 340, 380, 560])("keeps focus and keyboard selection after resize to %ipx", async (width) => {
    const { container, onselect } = await renderNavigation();
    const panel = container.querySelector<HTMLElement>(".library")?.parentElement;
    if (panel) panel.getBoundingClientRect = () => ({ width, height: 600, x: 0, y: 0, left: 0, right: width, top: 0, bottom: 600, toJSON: () => ({}) });
    window.dispatchEvent(new Event("resize"));
    await tick();
    expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe(width < 320 ? "vertical" : "horizontal");
    const media = container.querySelector<HTMLButtonElement>('[data-kind="media"]')!;
    media.focus();
    await fireEvent.keyDown(media, { key: "End" });
    expect(onselect).toHaveBeenLastCalledWith("audio");
    expect(document.activeElement?.getAttribute("data-kind")).toBe("audio");
  });

  it("sizes category and section tracks for their available rail, not the outer profile", () => {
    expect(navigationSource).toMatch(/container: nav \/ inline-size/);
    expect(navigationSource).toMatch(/\.sections\s*\{[^}]*repeat\(auto-fit, minmax\(min\(100%, [\d.]+em\), 1fr\)\)/);
    expect(navigationSource).toMatch(/\.tab-strip\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(navigationSource).toMatch(/@container nav \(width >= 268px\) and \(width >= 20em\)\s*\{[^}]*\.tab-strip\.multiple\s*\{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    expect(navigationSource).toMatch(/\.tab-strip\.multiple \.notification-setting \.notify[\s\S]*?grid-column:\s*1 \/ -1;/);
    expect(navigationSource).toMatch(/\.tabs, \.notification-setting\s*\{[^}]*display: contents/);
    expect(infoPanelSource).toMatch(/@container profile-panel \(max-width: 479\.98px\)\s*\{\s*\.hero \{[^}]*justify-items: center; text-align: center;/);
  });

  it("keeps activity and home labels readable at the user's scale, including counts", () => {
    expect(navigationSource).toMatch(/\.section-name\s*\{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere/);
    expect(navigationSource).toMatch(/\.count\s*\{[^}]*font-size: [\d.]+em/);
    expect(navigationSource).not.toMatch(/\.library\.activity[^{}]*\.(?:count|section-name)\s*\{[^}]*font-size: [\d.]+px/);
  });

  it("preserves the two-column shortcuts in a wide activity panel", async () => {
    const view = await renderNavigation();
    const panel = view.container.querySelector<HTMLElement>(".library")!.parentElement!;
    panel.getBoundingClientRect = () => ({ width: 560, height: 160, x: 0, y: 0, top: 0, left: 0, right: 560, bottom: 160, toJSON: () => ({}) });
    window.dispatchEvent(new Event("resize"));
    await tick();
    await view.rerender({ activityOpen: true });
    expect(view.container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");
    await view.rerender({ activityOpen: false });
    expect(view.container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("horizontal");
  });

  it("caps the intrinsic activity navigation in short panels regardless of media or width", () => {
    // Layout is browser-owned; guard the explicit bound and its cascade scope here.
    // Four classes outrank both the no-media (three) and narrow shared (two) rules.
    expect(infoPanelSource).toMatch(/\.profile-workspace\.activity\s*>\s*\.profile-scroll\.activity-navigation\s*\{[^}]*flex:\s*0 1 auto;[^}]*max-height:\s*45%;[^}]*padding:\s*0;/);
  });
});
