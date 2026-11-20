import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "oxigram.settings";

afterEach(() => {
  localStorage.removeItem(KEY);
  vi.resetModules();
});

describe("settings storage sanitization", () => {
  it("falls back to defaults for a foreign textSize and a non-boolean switch", async () => {
    // A build with a fourth size or a legacy string boolean must not leak
    // into CSS: an unknown textSize used to produce `--scale: undefined`.
    localStorage.setItem(KEY, JSON.stringify({ textSize: "huge", autoloadImages: "yes" }));
    vi.resetModules();

    const { settings, applyTextSize } = await import("./settings.svelte");

    expect(settings.textSize).toBe("normal");
    expect(settings.autoloadImages).toBe(true);

    applyTextSize();
    const scale = document.documentElement.style.getPropertyValue("--scale");
    expect(scale).toBe("1");
    expect(scale).not.toBe("undefined");
  });
});