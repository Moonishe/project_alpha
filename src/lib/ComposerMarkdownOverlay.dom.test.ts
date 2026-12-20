import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { applyTextSize, settings } from "./settings.svelte";
import { applyTheme, currentTheme } from "./theme";
import ComposerMarkdownOverlay from "./ComposerMarkdownOverlay.svelte";
import ChatComposer from "../views/chat/ChatComposer.svelte";

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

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
    render(ChatComposer, { props: { value: "**a**", highlight: true } });
    const field = screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
    const overlay = document.querySelector<HTMLElement>(".composer-markdown-overlay")!;
    expect(overlay.classList.contains("composing")).toBe(false);

    await fireEvent.compositionStart(field);
    expect(overlay.classList.contains("composing")).toBe(true);
    field.value = "**あ**";
    await fireEvent.input(field);
    expect(overlay.textContent).toBe("**あ**");

    await fireEvent.compositionEnd(field);
    expect(overlay.classList.contains("composing")).toBe(false);
    expect(overlay.textContent).toBe("**あ**");
  });
  it("resynchronizes font metrics from app appearance changes without a MutationObserver", async () => {
    const field = document.createElement("textarea");
    field.style.fontSize = "12px";
    field.style.lineHeight = "18px";
    field.style.whiteSpace = "pre-wrap";
    field.style.overflowWrap = "break-word";
    Object.defineProperties(field, {
      clientWidth: { configurable: true, value: 180 },
      clientHeight: { configurable: true, value: 96 },
    });
    document.body.append(field);
    const originalScale = settings.textScalePct;
    const root = document.documentElement;
    const previousTextScale = root.style.getPropertyValue("--text-scale");
    const previousScale = root.style.getPropertyValue("--scale");
    let originalTheme: "dark" | "light" = "dark";
    const stopThemeRead = currentTheme.subscribe((theme) => { originalTheme = theme; });
    stopThemeRead();
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const view = render(ComposerMarkdownOverlay, { props: { field, text: "**font**" } });
    try {
      const overlay = view.container.querySelector<HTMLElement>(".composer-markdown-overlay")!;
      expect(overlay.style.fontSize).toBe("12px");
      expect(overlay.style.width).toBe("180px");
      expect(overlay.style.height).toBe("96px");
      expect(overlay.style.lineHeight).toBe("18px");
      expect(overlay.style.overflowWrap).toBe("break-word");

      field.style.fontSize = "22px";
      applyTheme(originalTheme === "dark" ? "light" : "dark");
      await tick();
      await nextFrame();
      await tick();
      expect(overlay.style.fontSize).toBe("22px");

      settings.textScalePct = 200;
      applyTextSize();
      expect(root.style.getPropertyValue("--text-scale")).toBe("2");
      // JSDOM does not resolve CSS var() in computed font-size, so apply the
      // stylesheet's 12px × scale result as the resolved browser value.
      field.style.fontSize = `${12 * Number(root.style.getPropertyValue("--text-scale"))}px`;
      field.style.lineHeight = "36px";
      await tick();
      await nextFrame();
      await tick();
      expect(overlay.style.fontSize).toBe("24px");
      expect(overlay.style.lineHeight).toBe("36px");
      expect(observe).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      settings.textScalePct = originalScale;
      applyTextSize();
      if (previousTextScale) root.style.setProperty("--text-scale", previousTextScale);
      else root.style.removeProperty("--text-scale");
      if (previousScale) root.style.setProperty("--scale", previousScale);
      else root.style.removeProperty("--scale");
      applyTheme(originalTheme);
      observe.mockRestore();
    }
  });

  it("coalesces appearance metric changes and cancels a pending sync on unmount", async () => {
    const field = document.createElement("textarea");
    field.style.fontSize = "16px";
    document.body.append(field);
    const originalScale = settings.textScalePct;
    let originalTheme: "dark" | "light" = "dark";
    const stopThemeRead = currentTheme.subscribe((theme) => { originalTheme = theme; });
    stopThemeRead();

    const frames: Array<{ id: number; callback: FrameRequestCallback }> = [];
    let frameId = 0;
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      const id = ++frameId;
      frames.push({ id, callback });
      return id;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const getStyle = vi.spyOn(window, "getComputedStyle");
    const view = render(ComposerMarkdownOverlay, { props: { field, text: "**font**" } });
    try {
      const overlay = view.container.querySelector<HTMLElement>(".composer-markdown-overlay")!;
      const readsAfterMount = getStyle.mock.calls.filter(([target]) => target === field).length;
      expect(overlay.style.fontSize).toBe("16px");

      field.style.fontSize = "22px";
      applyTheme(originalTheme === "dark" ? "light" : "dark");
      settings.textScalePct = originalScale === 200 ? 199 : originalScale + 1;
      await tick();
      applyTheme(originalTheme);
      settings.textScalePct = originalScale === 200 ? 198 : originalScale + 2;
      await tick();
      expect(getStyle.mock.calls.filter(([target]) => target === field)).toHaveLength(readsAfterMount);

      for (let index = 0; index < frames.length; index += 1) {
        frames[index].callback(0);
        await tick();
      }
      expect(getStyle.mock.calls.filter(([target]) => target === field)).toHaveLength(readsAfterMount + 1);
      expect(overlay.style.fontSize).toBe("22px");

      const beforeResize = frames.length;
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("resize"));
      await tick();
      expect(frames).toHaveLength(beforeResize + 1);
      const readsBeforeUnmount = getStyle.mock.calls.filter(([target]) => target === field).length;
      view.unmount();
      expect(cancel).toHaveBeenCalledWith(frames.at(-1)!.id);
      frames.at(-1)!.callback(0);
      await tick();
      expect(getStyle.mock.calls.filter(([target]) => target === field)).toHaveLength(readsBeforeUnmount);
    } finally {
      view.unmount();
      request.mockRestore();
      cancel.mockRestore();
      getStyle.mockRestore();
      settings.textScalePct = originalScale;
      applyTheme(originalTheme);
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

  it("resyncs metrics and scroll on visualViewport resize/scroll during composition without altering text or caret", async () => {
    const field = document.createElement("textarea");
    const source = "👨‍👩‍👧‍👦 مرحبا ꧁Имя꧂ 𓂀𓆣 **bold**";
    field.value = source;
    field.style.fontSize = "14px";
    field.style.lineHeight = "20px";
    field.setSelectionRange(10, 10);
    Object.defineProperties(field, {
      clientWidth: { configurable: true, value: 240 },
      clientHeight: { configurable: true, value: 80 },
    });
    document.body.append(field);

    const vp = new EventTarget();
    const originalViewport = window.visualViewport;
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vp });
    const view = render(ComposerMarkdownOverlay, { props: { field, text: source, composing: true } });
    try {
      const overlay = view.container.querySelector<HTMLElement>(".composer-markdown-overlay")!;
      expect(overlay.classList.contains("composing")).toBe(true);
      expect(overlay.textContent).toBe(source);

      field.style.fontSize = "21px";
      field.style.lineHeight = "30px";
      field.scrollTop = 18;
      vp.dispatchEvent(new Event("resize"));
      vp.dispatchEvent(new Event("scroll"));
      await nextFrame();
      await tick();

      expect(overlay.style.fontSize).toBe("21px");
      expect(overlay.style.lineHeight).toBe("30px");
      expect(overlay.querySelector<HTMLElement>(".markup-runs")!.style.transform).toBe("translate(0px, -18px)");
      expect(field.value).toBe(source);
      expect([field.selectionStart, field.selectionEnd]).toEqual([10, 10]);

      field.scrollTop = 30;
      await view.rerender({ field, text: source, composing: false });
      await nextFrame();
      await tick();
      expect(overlay.classList.contains("composing")).toBe(false);
      expect(overlay.querySelector<HTMLElement>(".markup-runs")!.style.transform).toBe("translate(0px, -30px)");

      view.unmount();
      field.style.fontSize = "28px";
      vp.dispatchEvent(new Event("resize"));
      await nextFrame();
      await tick();
    } finally {
      view.unmount();
      Object.defineProperty(window, "visualViewport", { configurable: true, value: originalViewport });
    }
  });
});
