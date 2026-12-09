import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import TrayIconPreview from "../TrayIconPreview.svelte";
import { syncDesktopAppearance } from "../desktopAppearance";
import iconSource from "../Icon.svelte?raw";
import { callsOf, deferredInvoke, resetTauriMock } from "../test-setup/tauri";

const VALID_PAYLOAD = new Uint8Array(3 * 32 * 32 * 4).fill(128).buffer;
const APP_CSS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../../app.css");

afterEach(() => {
  cleanup();
  resetTauriMock();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.iconTheme;
  delete document.documentElement.dataset.iconTint;
  document.documentElement.style.removeProperty("--accent");
});

describe("TrayIconPreview Fluid Liquid Glass & state resilience", () => {
  it("renders static loading skeletons first, then locks taskbar theme to rendered snapshot, and supports retry", async () => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.iconTheme = "light";
    document.documentElement.style.setProperty("--accent", "#5ba4f5");
    syncDesktopAppearance(document.documentElement, "hellas", ["#f4dfb0", "#7ea9e8"]);

    const first = deferredInvoke<ArrayBuffer>("render_tray_preview");
    const { container } = render(TrayIconPreview);

    const section = container.querySelector("section.tray-preview-card")!;
    expect(section.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll(".tray-skeleton")).toHaveLength(3);
    expect(container.querySelectorAll('[role="img"]')).toHaveLength(0);
    expect(container.textContent).toContain("Загрузка предпросмотра");

    await vi.waitFor(() => {
      expect(callsOf("render_tray_preview")).toHaveLength(1);
    });

    first.resolve(VALID_PAYLOAD);
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="img"]')).toHaveLength(3);
    });

    expect(section.getAttribute("aria-busy")).toBe("false");
    const taskbar = container.querySelector(".tray-taskbar.glass-surface")!;
    expect(taskbar.getAttribute("data-taskbar-theme")).toBe("light");

    // Failed update keeps last rendered preview visible and exposes a working retry button.
    const failedUpdate = deferredInvoke<ArrayBuffer>("render_tray_preview");
    document.documentElement.dataset.iconTheme = "dark";
    syncDesktopAppearance(document.documentElement, "alpha", null);
    await vi.waitFor(() => {
      expect(callsOf("render_tray_preview")).toHaveLength(2);
    });
    failedUpdate.reject(new Error("ipc failed"));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Не удалось обновить предпросмотр");
    });

    expect(container.querySelectorAll('[role="img"]')).toHaveLength(3);
    expect(taskbar.getAttribute("data-taskbar-theme")).toBe("light");

    const retryReq = deferredInvoke<ArrayBuffer>("render_tray_preview");
    const retryBtn = container.querySelector<HTMLButtonElement>(".tray-retry-btn")!;
    await fireEvent.click(retryBtn);
    await vi.waitFor(() => {
      expect(callsOf("render_tray_preview")).toHaveLength(3);
    });
    retryReq.resolve(VALID_PAYLOAD);
    await vi.waitFor(() => {
      expect(taskbar.getAttribute("data-taskbar-theme")).toBe("dark");
    });

    // Confirm no reactive self-loop fired extra IPC calls after settling.
    await new Promise((r) => setTimeout(r, 120));
    expect(callsOf("render_tray_preview")).toHaveLength(3);
  });

  it("recovers from an initial IPC failure via Retry", async () => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.dataset.iconTheme = "dark";
    syncDesktopAppearance(document.documentElement, "alpha", null);

    const initialFail = deferredInvoke<ArrayBuffer>("render_tray_preview");
    const { container } = render(TrayIconPreview);
    await vi.waitFor(() => {
      expect(callsOf("render_tray_preview")).toHaveLength(1);
    });
    initialFail.reject(new Error("boom"));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Предпросмотр трея недоступен");
    });

    const retryBtn = container.querySelector<HTMLButtonElement>(".tray-retry-btn")!;
    const okReq = deferredInvoke<ArrayBuffer>("render_tray_preview");
    await fireEvent.click(retryBtn);
    await vi.waitFor(() => {
      expect(callsOf("render_tray_preview")).toHaveLength(2);
    });
    okReq.resolve(VALID_PAYLOAD);
    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="img"]')).toHaveLength(3);
    });
  });

  it("preserves debounce while a render is in flight and re-arms DPR listener across scale changes", async () => {
    const prevDpr = window.devicePixelRatio;
    const prevMatchMedia = window.matchMedia;
    const listeners = new Map<string, Set<() => void>>();
    const mockMatchMedia = vi.fn((query: string) => {
      if (!listeners.has(query)) listeners.set(query, new Set());
      return {
        matches: true,
        media: query,
        onchange: null,
        addEventListener: (_event: string, cb: () => void) => listeners.get(query)!.add(cb),
        removeEventListener: (_event: string, cb: () => void) => listeners.get(query)!.delete(cb),
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    });
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1.5 });
    Object.defineProperty(window, "matchMedia", { configurable: true, value: mockMatchMedia });
    try {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.iconTheme = "dark";
      syncDesktopAppearance(document.documentElement, "alpha", null);

      const first = deferredInvoke<ArrayBuffer>("render_tray_preview");
      const { container } = render(TrayIconPreview);
      await vi.waitFor(() => {
        expect(callsOf("render_tray_preview")).toHaveLength(1);
      });

      // Trigger a drag update while first render is still in flight; resolve first immediately.
      syncDesktopAppearance(document.documentElement, "hellas", ["#dceeff", "#7ba7f0"]);
      const second = deferredInvoke<ArrayBuffer>("render_tray_preview");
      first.resolve(VALID_PAYLOAD);
      await new Promise((r) => setTimeout(r, 20));
      // Debounce timer (65ms) must NOT be bypassed by first render's finally block.
      expect(callsOf("render_tray_preview")).toHaveLength(1);

      const canvas = container.querySelector<HTMLCanvasElement>("canvas")!;
      expect(canvas.width).toBe(24);
      expect(canvas.height).toBe(24);

      // Moving 1.5 -> 2.0 -> 1.25 must re-arm the resolution media query each time.
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
      for (const cb of [...(listeners.get("(resolution: 1.5dppx)") ?? [])]) cb();
      await vi.waitFor(() => {
        expect(canvas.width).toBe(32);
      });
      expect(listeners.get("(resolution: 2dppx)")?.size).toBe(1);

      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 1.25 });
      for (const cb of [...(listeners.get("(resolution: 2dppx)") ?? [])]) cb();
      await vi.waitFor(() => {
        expect(canvas.width).toBe(20);
      });

      await vi.waitFor(() => {
        expect(callsOf("render_tray_preview")).toHaveLength(2);
      });
      second.resolve(VALID_PAYLOAD);
      await vi.waitFor(() => {
        expect(container.querySelector("section.tray-preview-card")?.getAttribute("aria-busy")).toBe("false");
      });
    } finally {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: prevDpr });
      Object.defineProperty(window, "matchMedia", { configurable: true, value: prevMatchMedia });
    }
  });
});

describe("Icon & Fluid Liquid Glass tint contracts", () => {
  it("keeps composite-only icon transitions, direct custom endpoints, and glass-panel tint propagation", () => {
    const appCssSource = readFileSync(APP_CSS_PATH, "utf8");
    expect(iconSource).not.toMatch(/transition:\s*[^;]*stop-color/);
    expect(iconSource).not.toMatch(/transition:\s*[^;]*background-position/);
    expect(iconSource).toContain("--ox-peak: var(\n      --icon-gradient-start,");
    expect(iconSource).toContain("background-size: 100% 100%;");
    expect(iconSource).toContain("var(--ox-mid) 47%");
    expect(iconSource).toMatch(
      /\.ox-icon(?:\.ox-tone-solid|:where\([^)]*\.ox-tone-solid[^)]*\))\s*\{[^}]*--ox-paint:\s*currentColor/,
    );
    expect(appCssSource).toContain("var(--theme-glass-tint-panel, var(--theme-glass-tint, none))");
    expect(appCssSource).toContain("var(--theme-glass-tint-static, var(--theme-glass-tint, none))");
    // Backing & accent-nesting contract: accent controls get on-accent icon stops,
    // while backed glass hosts exclude accent controls and explicitly reset to -default stops.
    expect(appCssSource).toMatch(
      /:root:not\(\[data-icon-tint="mono"\]\)\s*:is\(\s*\.accent-bg,\s*button\.primary[^)]*\)\s*\{[^}]*--icon-gradient-start:\s*var\(--icon-gradient-start-on-accent(?:,\s*[^)]+)?\)/,
    );
    expect(appCssSource).toMatch(
      /:root\[data-icon-gradient-backing="true"\]\s*:is\(\.glass-surface,\s*\.glass-panel:where\(:not\(\.glass-panel-static\)\)\):not\([^)]*\.accent-bg[^)]*button\.primary[^)]*\):has\(\.ox-icon:not\(\.ox-tone-solid,\s*\.ox-tone-muted,\s*\.ox-tone-danger\)\)\s*\{[^}]*background-color:\s*var\(--icon-backing-bg\);[^}]*--icon-gradient-start:\s*var\(--icon-gradient-start-default\);[^}]*--icon-gradient-end:\s*var\(--icon-gradient-end-default\);/,
    );
  });
});
