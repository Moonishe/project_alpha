import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import GlassColorPicker from "../GlassColorPicker.svelte";

describe("GlassColorPicker", () => {
  it("opens portaled glass popover with dark/light live previews, validates HEX, and closes cleanly on Escape", async () => {
    const oninput = vi.fn();
    const oncommit = vi.fn();
    const { getByTestId } = render(GlassColorPicker, {
      props: {
        value: "#3B82F6",
        label: "Начало градиента",
        preview: {
          kind: "icon-gradient",
          stops: ["#3B82F6", "#A78BFA"],
          stopIndex: 0,
        },
        oninput,
        oncommit,
      },
    });

    const trigger = getByTestId("glass-color-trigger");
    await fireEvent.click(trigger);

    const popover = document.body.querySelector('[data-testid="glass-color-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.parentElement).toBe(document.body);
    expect(document.body.querySelector('[data-testid="glass-preview-dark"]')?.textContent).toContain("Тёмный");
    expect(document.body.querySelector('[data-testid="glass-preview-light"]')?.textContent).toContain("Светлый");

    const hue = popover!.querySelector<HTMLInputElement>('[aria-label="Оттенок"]')!;
    await fireEvent.input(hue, { target: { value: "120" } });
    expect(hue.getAttribute("aria-valuetext")).toBe("120°");
    const saturation = popover!.querySelector<HTMLInputElement>('[aria-label="Насыщенность"]')!;
    await fireEvent.input(saturation, { target: { value: "45" } });
    expect(saturation.getAttribute("aria-valuetext")).toBe("45%");

    const hexInput = document.body.querySelector<HTMLInputElement>('[data-testid="glass-color-hex"]')!;
    await fireEvent.input(hexInput, { target: { value: "not-a-hex" } });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");

    await fireEvent.input(hexInput, { target: { value: "0f8" } });
    expect(hexInput.getAttribute("aria-invalid")).toBe("false");
    expect(oninput).toHaveBeenLastCalledWith("#00FF88");

    await fireEvent.blur(hexInput);
    expect(oncommit).toHaveBeenLastCalledWith("#00FF88");

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(document.body.querySelector('[data-testid="glass-color-popover"]')).toBeNull();
  });

  it("portals into .app-overlays-root when present so lock inert covers it", async () => {
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    document.body.appendChild(host);
    try {
      const { getByTestId } = render(GlassColorPicker, {
        props: {
          value: "#3B82F6",
          label: "Цвет акцента",
          oninput: vi.fn(),
          oncommit: vi.fn(),
        },
      });
      await fireEvent.click(getByTestId("glass-color-trigger"));
      const popover = host.querySelector('[data-testid="glass-color-popover"]');
      expect(popover).not.toBeNull();
      expect(popover?.parentElement).toBe(host);
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(host.querySelector('[data-testid="glass-color-popover"]')).toBeNull();
    } finally {
      host.remove();
    }
  });
});
