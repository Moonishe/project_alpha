import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("main.ts startup parallelization and performance marks", () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<div id="app"></div>';
    performance.clearMarks?.();
    performance.clearMeasures?.();
  });

  afterEach(() => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.doUnmock("../../App.svelte");
    vi.doUnmock("../../views/Main.svelte");
    vi.doUnmock("../../lib/theme");
    vi.doUnmock("../../lib/settings.svelte");
    vi.doUnmock("svelte");
    vi.doUnmock("../../lib/bootstrapStorage");
    vi.doUnmock("../../app.css");
  });

  it("preloads Main.svelte in parallel with system icon theme and records startup marks/measures", async () => {
    let resolveTheme!: () => void;
    const themePromise = new Promise<void>((resolve) => {
      resolveTheme = resolve;
    });
    const events: string[] = [];

    const markSpy = vi.spyOn(performance, "mark");
    const measureSpy = vi.spyOn(performance, "measure");

    vi.doMock("../../lib/bootstrapStorage", () => ({}));
    vi.doMock("../../app.css", () => ({}));
    vi.doMock("../../App.svelte", () => ({ default: {} }));
    vi.doMock("../../views/Main.svelte", () => {
      events.push("main-import-resolved");
      return { default: {} };
    });
    vi.doMock("../../lib/theme", () => ({
      savedTheme: () => "dark",
      applyTheme: () => events.push("applyTheme"),
      initSystemIconTheme: () => {
        events.push("initSystemIconTheme-start");
        return themePromise;
      },
    }));
    vi.doMock("../../lib/settings.svelte", () => ({
      applyTextSize: vi.fn(),
      applyVisualSettings: vi.fn(),
    }));
    vi.doMock("svelte", () => ({
      mount: vi.fn(() => {
        events.push("mount");
        return {};
      }),
    }));

    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};

    await import("../../main");
    // Flush microtasks so the dynamic Main import starts and resolves BEFORE theme finishes.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toContain("initSystemIconTheme-start");
    expect(events).toContain("main-import-resolved");
    // Mount has not waited on Main, and is still waiting on theme (or 80ms race).
    expect(events).not.toContain("mount");

    resolveTheme();
    await new Promise((r) => setTimeout(r, 0));

    expect(events).toContain("mount");

    const markNames = markSpy.mock.calls.map((c) => c[0]);
    expect(markNames).toContain("app:theme:start");
    expect(markNames).toContain("app:theme:end");
    expect(markNames).toContain("app:main-import:start");
    expect(markNames).toContain("app:main-import:end");
    expect(markNames).toContain("app:mount:start");
    expect(markNames).toContain("app:mount:end");
    expect(markNames).toContain("app:state");

    const measureNames = measureSpy.mock.calls.map((c) => c[0]);
    expect(measureNames).toContain("app:theme");
    expect(measureNames).toContain("app:main-import");
    expect(measureNames).toContain("app:mount");
  });
});
