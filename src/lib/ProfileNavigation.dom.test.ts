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
  const more = view.getByRole("button", { name: "Ещё" });
  Object.defineProperty(more, "offsetWidth", { configurable: true, value: 52 });
  window.dispatchEvent(new Event("resize"));
  await tick();
  return { ...view, more, onselect };
}

describe("ProfileNavigation narrow layout", () => {
  it("keeps common attachment tabs visible and places rare tabs under Ещё", async () => {
    // Container queries cannot be laid out by jsdom; exercise the compact state
    // through the same measured control used by the resize/focus recovery path.
    const { container, more } = await renderNavigation();
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(tablist.getAttribute("aria-orientation")).toBe("horizontal");
    expect([...tablist.querySelectorAll<HTMLElement>("[role=tab]")].filter(tab => !tab.classList.contains("rare"))).toHaveLength(3);
    expect([...tablist.querySelectorAll<HTMLElement>("[role=tab].rare")]).toHaveLength(2);
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens Ещё for rare categories and preserves tab selection and counts", async () => {
    const { container, more, onselect } = await renderNavigation();
    const voice = container.querySelector<HTMLButtonElement>('[role="tab"][data-kind="voice"]')!;
    expect(voice.getAttribute("aria-label")).toBe("Голосовые · 3");
    await fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    await fireEvent.click(voice);
    expect(onselect).toHaveBeenCalledExactlyOnceWith("voice");
    expect(more.getAttribute("aria-expanded")).toBe("false");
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
      const { container, more, onselect, unmount } = await renderNavigation();
      expect(observe).toHaveBeenCalled();
      Object.defineProperty(more, "offsetWidth", { configurable: true, value: width < 480 ? 52 : 0 });
      notify();
      await tick();
      expect(container.querySelector('[role="tablist"]')?.getAttribute("aria-orientation")).toBe(width < 480 ? "horizontal" : "vertical");
      const media = container.querySelector<HTMLButtonElement>('[data-kind="media"]')!;
      media.focus();
      await fireEvent.keyDown(media, { key: "End" });
      expect(onselect).toHaveBeenLastCalledWith(width < 480 ? "link" : "audio");
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps the profile header centered through 480px while preserving the two-column layout above it", () => {
    expect(navigationSource).toContain("@container profile-panel (max-width: 479.98px)");
    expect(navigationSource).toContain("@container profile-panel (min-width: 480px)");
    expect(navigationSource).toContain(".attachments:not(.expanded) .tabs .rare { display: none; }");
    expect(navigationSource).toContain(".attachments.expanded .tabs .rare { display: flex; flex: 0 0 88px; }");
    expect(infoPanelSource).toMatch(/@container profile-panel \(max-width: 479\.98px\)\s*\{\s*\.hero \{[^}]*justify-items: center; text-align: center;/);
    expect(navigationSource).toContain("@container profile-panel (min-width: 480px)");
    const compactRule = navigationSource.match(/@container profile-panel \(max-width: 479\.98px\)/)?.[0];
    expect(compactRule).toBeTruthy();

  });
});
