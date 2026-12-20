import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import TelegramAppearance from "../TelegramAppearance.svelte";
import telegramAppearanceSource from "../TelegramAppearance.svelte?raw";
import { settings } from "../settings.svelte";

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

afterEach(() => {
  cleanup();
  settings.textScalePct = 100;
});

describe("TelegramAppearance responsive stacking and high contrast", () => {
  it("stays horizontal at 100% text scale and switches to stacked 1-column layout at 150% and 200%", async () => {
    settings.textScalePct = 100;
    const view = render(TelegramAppearance, {
      props: { theme: "dark", undo: null },
    });
    await settle();

    const preset = view.container.querySelector<HTMLElement>(".preset")!;
    expect(preset.classList.contains("stacked")).toBe(false);
    expect(view.getByRole("button", { name: /оформление Telegram/i })).toBeTruthy();

    settings.textScalePct = 150;
    await settle();
    expect(preset.classList.contains("stacked")).toBe(true);

    settings.textScalePct = 200;
    await settle();
    expect(preset.classList.contains("stacked")).toBe(true);
    const applyBtn = view.getByRole("button", { name: /оформление Telegram/i });
    expect(applyBtn).toBeTruthy();
  });

  it("declares @container (max-width: 340px) stacking and @media (forced-colors: active) styles", () => {
    expect(telegramAppearanceSource).toContain("@container (max-width: 340px)");
    expect(telegramAppearanceSource).toContain("@media (forced-colors: active)");
    expect(telegramAppearanceSource).toContain("CanvasText");
    expect(telegramAppearanceSource).toContain("Highlight");
  });
});
