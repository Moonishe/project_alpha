import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import MediaViewer, { type ViewerState } from "../MediaViewer.svelte";
import { makeMessage } from "../test-setup/fixtures";

function makeViewer(overrides: Partial<ViewerState> = {}): ViewerState {
  return {
    video: false,
    src: "blob:test-image",
    loading: false,
    error: "",
    size: 1024,
    message: makeMessage(1, { kind: "photo" }),
    ...overrides,
  };
}

function getStage(): HTMLElement {
  const el = document.querySelector<HTMLElement>(".viewer-stage");
  if (!el) throw new Error("Expected .viewer-stage element");
  return el;
}

function parseTransform(transform: string) {
  const t = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)/.exec(transform);
  const s = /scale\(([-\d.]+)\)/.exec(transform);
  const r = /rotate\(([-\d.]+)deg\)/.exec(transform);
  return {
    tx: t ? Number(t[1]) : NaN,
    ty: t ? Number(t[2]) : NaN,
    scale: s ? Number(s[1]) : NaN,
    rotate: r ? Number(r[1]) : NaN,
  };
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  opts: { clientX?: number; clientY?: number; pointerId?: number; button?: number } = {},
) {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: opts.button ?? 0,
    clientX: opts.clientX ?? 0,
    clientY: opts.clientY ?? 0,
  });
  if (!("pointerId" in event)) {
    Object.defineProperty(event, "pointerId", { value: opts.pointerId ?? 1 });
  } else if (opts.pointerId !== undefined) {
    Object.defineProperty(event, "pointerId", { value: opts.pointerId });
  }
  target.dispatchEvent(event);
  flushSync();
}

let rafQueue: FrameRequestCallback[] = [];
let nowMs = 1000;

beforeEach(() => {
  rafQueue = [];
  nowMs = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function flushRaf() {
  const pending = rafQueue.splice(0);
  for (const cb of pending) {
    cb(nowMs);
  }
  flushSync();
}

describe("MediaViewer", () => {
  it("zooms in, out, and resets via toolbar buttons", async () => {
    const view = render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    const zoomInBtn = view.getByRole("button", { name: "Увеличить" });
    const zoomOutBtn = view.getByRole("button", { name: "Уменьшить" });
    const resetBtn = view.getByRole("button", { name: "Сбросить масштаб" });

    expect(resetBtn.textContent).toBe("100%");
    expect((zoomOutBtn as HTMLButtonElement).disabled).toBe(true);

    await fireEvent.click(zoomInBtn);
    expect(resetBtn.textContent).toBe("125%");
    expect(parseTransform(getStage().style.transform).scale).toBeCloseTo(1.25, 4);
    expect((zoomOutBtn as HTMLButtonElement).disabled).toBe(false);

    await fireEvent.click(zoomInBtn);
    expect(resetBtn.textContent).toBe("156%");

    await fireEvent.click(zoomOutBtn);
    expect(resetBtn.textContent).toBe("125%");

    await fireEvent.click(resetBtn);
    expect(resetBtn.textContent).toBe("100%");
    const tr = parseTransform(getStage().style.transform);
    expect(tr.scale).toBe(1);
    expect(tr.tx).toBe(0);
    expect(tr.ty).toBe(0);
  });

  it("rotates by +90 degrees on button click and R key", async () => {
    const view = render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    const rotateBtn = view.getByRole("button", { name: "Повернуть" });
    await fireEvent.click(rotateBtn);
    expect(parseTransform(getStage().style.transform).rotate).toBe(90);

    await fireEvent.keyDown(window, { code: "KeyR", key: "r" });
    expect(parseTransform(getStage().style.transform).rotate).toBe(180);

    await fireEvent.keyDown(window, { code: "Digit0", key: "0" });
    expect(parseTransform(getStage().style.transform).rotate).toBe(0);
  });

  it("toggles 1x <-> 2.5x on double-click", async () => {
    render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    const stage = getStage();
    await fireEvent.dblClick(stage, { clientX: 100, clientY: 100 });
    expect(parseTransform(stage.style.transform).scale).toBe(2.5);

    await fireEvent.dblClick(stage, { clientX: 100, clientY: 100 });
    const tr = parseTransform(stage.style.transform);
    expect(tr.scale).toBe(1);
    expect(tr.tx).toBe(0);
    expect(tr.ty).toBe(0);
  });

  it("coalesces wheel zoom in requestAnimationFrame", async () => {
    render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    const viewport = document.querySelector<HTMLElement>(".viewer-viewport")!;
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await fireEvent.wheel(viewport, { deltaY: -100, clientX: 400, clientY: 300 });
    await fireEvent.wheel(viewport, { deltaY: -100, clientX: 400, clientY: 300 });

    // Coalesced into a single rAF callback; scale hasn't changed until rAF flushes.
    expect(rafQueue).toHaveLength(1);
    expect(parseTransform(getStage().style.transform).scale).toBe(1);

    flushRaf();
    expect(parseTransform(getStage().style.transform).scale).toBeGreaterThan(1);
  });

  it("pans on pointer drag when scale > 1 and ignores drag when scale === 1", async () => {
    const view = render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    const stage = getStage();

    // At scale === 1, dragging does not pan.
    dispatchPointer(stage, "pointerdown", { clientX: 100, clientY: 100, pointerId: 1 });
    dispatchPointer(window, "pointermove", { clientX: 150, clientY: 140, pointerId: 1 });
    flushRaf();
    dispatchPointer(window, "pointerup", { clientX: 150, clientY: 140, pointerId: 1 });
    expect(parseTransform(stage.style.transform)).toMatchObject({ tx: 0, ty: 0, scale: 1 });

    // Zoom in first, then drag-pan.
    await fireEvent.click(view.getByRole("button", { name: "Увеличить" }));
    dispatchPointer(stage, "pointerdown", { clientX: 100, clientY: 100, pointerId: 2 });
    dispatchPointer(window, "pointermove", { clientX: 160, clientY: 130, pointerId: 2 });
    expect(rafQueue).toHaveLength(1);
    flushRaf();
    dispatchPointer(window, "pointerup", { clientX: 160, clientY: 130, pointerId: 2 });

    const tr = parseTransform(stage.style.transform);
    expect(tr.tx).toBe(60);
    expect(tr.ty).toBe(30);
  });

  it("navigates with prev/next buttons and Arrow keys, and resets transform on message id change", async () => {
    const onprev = vi.fn();
    const onnext = vi.fn();
    const view = render(MediaViewer, {
      props: {
        viewer: makeViewer({ message: makeMessage(10, { kind: "photo" }) }),
        hasPrev: true,
        hasNext: true,
        onprev,
        onnext,
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(view.getByRole("button", { name: "Предыдущее" }));
    await fireEvent.click(view.getByRole("button", { name: "Следующее" }));
    expect(onprev).toHaveBeenCalledTimes(1);
    expect(onnext).toHaveBeenCalledTimes(1);

    await fireEvent.keyDown(window, { key: "ArrowLeft" });
    await fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onprev).toHaveBeenCalledTimes(2);
    expect(onnext).toHaveBeenCalledTimes(2);

    // Zoom and rotate, then switch message id -> transform resets.
    await fireEvent.click(view.getByRole("button", { name: "Увеличить" }));
    await fireEvent.click(view.getByRole("button", { name: "Повернуть" }));
    expect(parseTransform(getStage().style.transform).scale).toBeGreaterThan(1);
    expect(parseTransform(getStage().style.transform).rotate).toBe(90);

    await view.rerender({
      viewer: makeViewer({
        src: "blob:test-image-2",
        message: makeMessage(11, { kind: "photo" }),
      }),
      hasPrev: true,
      hasNext: true,
      onprev,
      onnext,
      onclose: vi.fn(),
    });
    flushSync();

    expect(parseTransform(getStage().style.transform)).toEqual({
      tx: 0,
      ty: 0,
      scale: 1,
      rotate: 0,
    });
  });

  it("renders round video notes inside .round-frame", () => {
    render(MediaViewer, {
      props: {
        viewer: makeViewer({
          video: true,
          src: "blob:round-video",
          message: makeMessage(20, { kind: "round" }),
        }),
        onclose: vi.fn(),
      },
    });

    const roundFrame = document.querySelector(".round-frame");
    expect(roundFrame).not.toBeNull();
    expect(roundFrame?.querySelector("video")?.getAttribute("src")).toBe("blob:round-video");
  });

  it("explicitly pauses, clears src, and calls load() on video unmount", () => {
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => {});

    const view = render(MediaViewer, {
      props: {
        viewer: makeViewer({
          video: true,
          src: "blob:video-1",
          message: makeMessage(30, { kind: "video" }),
        }),
        onclose: vi.fn(),
      },
    });

    const videoEl = document.querySelector("video")!;
    expect(videoEl.getAttribute("src")).toBe("blob:video-1");

    view.unmount();
    flushSync();

    expect(pauseSpy).toHaveBeenCalled();
    expect(loadSpy).toHaveBeenCalled();
    expect(videoEl.hasAttribute("src")).toBe(false);
  });

  it("guards backdrop click for 300ms after mount", async () => {
    const onclose = vi.fn();
    render(MediaViewer, {
      props: { viewer: makeViewer(), onclose },
    });

    const backdrop = document.querySelector<HTMLButtonElement>(".viewer-backdrop")!;
    nowMs = 1150;
    await fireEvent.click(backdrop);
    expect(onclose).not.toHaveBeenCalled();

    nowMs = 1350;
    await fireEvent.click(backdrop);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("does not rotate or zoom on Ctrl+R / Ctrl+Plus / Ctrl+Minus / Ctrl+0", async () => {
    render(MediaViewer, {
      props: { viewer: makeViewer(), onclose: vi.fn() },
    });

    await fireEvent.keyDown(window, { code: "KeyR", key: "r", ctrlKey: true });
    await fireEvent.keyDown(window, { code: "Equal", key: "=", ctrlKey: true });
    await fireEvent.keyDown(window, { code: "Minus", key: "-", ctrlKey: true });
    await fireEvent.keyDown(window, { code: "Digit0", key: "0", ctrlKey: true });

    expect(parseTransform(getStage().style.transform)).toEqual({
      tx: 0,
      ty: 0,
      scale: 1,
      rotate: 0,
    });
  });

  it("releases old video element on viewer.message.id change without clobbering new src", async () => {
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});
    const loadSpy = vi
      .spyOn(HTMLMediaElement.prototype, "load")
      .mockImplementation(() => {});

    const view = render(MediaViewer, {
      props: {
        viewer: makeViewer({
          video: true,
          src: "blob:video-1",
          message: makeMessage(40, { kind: "video" }),
        }),
        onclose: vi.fn(),
      },
    });

    const oldVideo = document.querySelector("video")!;
    expect(oldVideo.getAttribute("src")).toBe("blob:video-1");

    await view.rerender({
      viewer: makeViewer({
        video: true,
        src: "blob:video-2",
        message: makeMessage(41, { kind: "video" }),
      }),
      onclose: vi.fn(),
    });
    flushSync();

    const newVideo = document.querySelector("video")!;
    expect(newVideo).not.toBe(oldVideo);
    expect(oldVideo.hasAttribute("src")).toBe(false);
    expect(newVideo.getAttribute("src")).toBe("blob:video-2");
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores double-click inside the bottom 52px video controls bar", async () => {
    render(MediaViewer, {
      props: {
        viewer: makeViewer({
          video: true,
          src: "blob:video-controls",
          message: makeMessage(50, { kind: "video" }),
        }),
        onclose: vi.fn(),
      },
    });

    const video = document.querySelector("video")!;
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      right: 640,
      bottom: 360,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Click inside bottom 52px controls bar (clientY >= 308): does not zoom.
    await fireEvent.dblClick(video, { clientX: 200, clientY: 340 });
    expect(parseTransform(getStage().style.transform).scale).toBe(1);

    // Click above controls bar: toggles zoom to 2.5x.
    await fireEvent.dblClick(video, { clientX: 200, clientY: 150 });
    expect(parseTransform(getStage().style.transform).scale).toBe(2.5);
  });
});
