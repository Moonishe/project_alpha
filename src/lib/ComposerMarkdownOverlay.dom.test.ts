import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { settings } from "./settings.svelte";
import { applyTheme, currentTheme } from "./theme";
import ComposerMarkdownOverlay from "./ComposerMarkdownOverlay.svelte";

afterEach(() => { cleanup(); document.querySelectorAll("textarea").forEach(node => node.remove()); });

describe("composer Markdown backdrop", () => {
  it("decorates escaped source without HTML injection or changing the editor", async () => {
    const field = document.createElement("textarea");
    const source = '**А🌍Б** <img src="x" onerror="alert(1)">\n`x`';
    field.value = source;
    field.setSelectionRange(2, 6);
    field.style.fontSize = "20px";
    field.style.lineHeight = "28px";
    document.body.append(field);
    const view = render(ComposerMarkdownOverlay, { props: { field, text: source } });
    const overlay = view.container.querySelector<HTMLElement>(".composer-markdown-overlay")!;
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    expect(overlay.querySelector("img")).toBeNull();
    expect(overlay.textContent).toBe(source);
    expect(overlay.style.fontSize).toBe("20px");
    expect(overlay.style.lineHeight).toBe("28px");
    field.scrollTop = 28;
    field.scrollLeft = 5;
    await fireEvent.scroll(field);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await tick();
    expect(overlay.querySelector<HTMLElement>(".markup-runs")!.style.transform).toBe("translate(-5px, -28px)");
    expect(field.value).toBe(source);
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 6]);
  });
  it("hides decorations during composition and updates from source afterwards", async () => {
    const view = render(ComposerMarkdownOverlay, { props: { text: "**a**", composing: true } });
    expect(view.container.querySelector(".composing")).not.toBeNull();
    await view.rerender({ text: "**あ**", composing: false });
    expect(view.container.querySelector(".composing")).toBeNull();
    expect(view.container.textContent).toBe("**あ**");
  });
  it("resynchronizes font metrics from app appearance changes without a MutationObserver", async () => {
    const field = document.createElement("textarea");
    field.style.fontSize = "16px";
    document.body.append(field);
    const originalScale = settings.textScalePct;
    let originalTheme: "dark" | "light" = "dark";
    const stopThemeRead = currentTheme.subscribe((theme) => { originalTheme = theme; });
    stopThemeRead();
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const view = render(ComposerMarkdownOverlay, { props: { field, text: "**font**" } });
    try {
      const overlay = view.container.querySelector<HTMLElement>(".composer-markdown-overlay")!;
      expect(overlay.style.fontSize).toBe("16px");

      field.style.fontSize = "22px";
      applyTheme(originalTheme === "dark" ? "light" : "dark");
      await tick();
      expect(overlay.style.fontSize).toBe("22px");

      field.style.fontSize = "24px";
      settings.textScalePct = originalScale === 200 ? 199 : originalScale + 1;
      await tick();
      expect(overlay.style.fontSize).toBe("24px");
      expect(observe).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      settings.textScalePct = originalScale;
      applyTheme(originalTheme);
      observe.mockRestore();
    }
  });

  it("coalesces scroll updates per frame without reading computed font metrics", async () => {
    const field = document.createElement("textarea");
    document.body.append(field);
    const frames: FrameRequestCallback[] = [];
    let frameId = 0;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return ++frameId;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const getStyle = vi.spyOn(window, "getComputedStyle");
    const view = render(ComposerMarkdownOverlay, { props: { field, text: "scroll" } });
    await tick();
    const readsAfterMount = getStyle.mock.calls.length;

    field.scrollTop = 32;
    field.scrollLeft = 7;
    field.dispatchEvent(new Event("scroll"));
    field.dispatchEvent(new Event("scroll"));
    field.dispatchEvent(new Event("scroll"));
    expect(request).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
    frames[0](0);
    await tick();
    const overlay = view.container.querySelector<HTMLElement>(".markup-runs")!;
    expect(overlay.style.transform).toBe("translate(-7px, -32px)");
    expect(getStyle).toHaveBeenCalledTimes(readsAfterMount);

    view.unmount();
    field.scrollTop = 40;
    field.dispatchEvent(new Event("scroll"));
    expect(request).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });
});
