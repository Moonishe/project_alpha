import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import { settings } from "../settings.svelte";
import { flushSync } from "svelte";
import MediaViewer from "../MediaViewer.svelte";
import mediaViewerSource from "../MediaViewer.svelte?raw";
import { makeMessage } from "../test-setup/fixtures";
import { componentCss, declaration, ruleBody } from "../test-setup/styleCheck";

it.each(["mask", "hidden"])("blocks late hand-off and playback of a covered fullscreen round (%s)", async (reason) => {
  const old = settings.streamerMode;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const onroundplaying = vi.fn();
  try {
    const viewer = {
      video: true, src: "blob:private", loading: false, error: "", size: 1024,
      message: makeMessage(59, { kind: "round", playable: true }), resumeAt: 4,
    };
    const { container } = render(MediaViewer, { props: { viewer, onroundplaying, onclose: vi.fn() } });
    const media = container.querySelector("video")!;
    const play = vi.spyOn(media, "play").mockResolvedValue();
    const pause = vi.spyOn(media, "pause");
    Object.defineProperties(media, { paused: { value: false }, readyState: { get: () => 1 } });
    if (reason === "mask") settings.streamerMode = true;
    else {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    flushSync();
    expect.soft(pause).toHaveBeenCalled();
    await fireEvent(media, new Event("loadedmetadata"));
    await fireEvent.playing(media);
    expect.soft(onroundplaying).not.toHaveBeenCalled();
    settings.streamerMode = false;
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();
    await fireEvent(media, new Event("canplay"));
    expect.soft(play).not.toHaveBeenCalled();
    expect.soft(media.autoplay).toBe(false);
  } finally {
    visibility.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    settings.streamerMode = old;
  }
});

it("keeps late URLs paused after a background round trip until navigation", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const viewer = {
    video: true, src: "", loading: true, error: "", size: 1024,
    message: makeMessage(119, { kind: "video", playable: true }),
  };
  try {
    const { container, rerender } = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
    for (const state of ["hidden", "visible"] as const) {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
    }
    const ready = { ...viewer, message: { ...viewer.message }, loading: false, src: "blob:arrived-late" };
    await rerender({ viewer: ready });
    expect.soft(container.querySelector("video")?.autoplay).toBe(false);
    await rerender({ viewer: { ...ready, message: { ...viewer.message, id: 120 }, src: "blob:next" } });
    expect.soft(container.querySelector("video")?.autoplay).toBe(true);
  } finally {
    visibility.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
  }
});

it("applies a GIF hand-off once after metadata and retries a seek that initially throws", async () => {
  const viewer = {
    video: true, src: "blob:gif", loading: false, error: "", size: 1024,
    message: makeMessage(52, { kind: "gif", playable: true }), resumeAt: 4.25,
  };
  const { container, rerender } = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
  const first = container.querySelector("video")!;
  const play = vi.spyOn(first, "play").mockResolvedValue();
  let time = 0;
  let canSeek = false;
  Object.defineProperties(first, {
    readyState: { get: () => 1 },
    duration: { get: () => 7 },
    currentTime: {
      get: () => time,
      set: (value: number) => {
        if (!canSeek) throw new DOMException("waiting for seekable data", "InvalidStateError");
        time = value;
      },
    },
  });
  expect(first.autoplay).toBe(false);
  await fireEvent(first, new Event("loadedmetadata"));
  expect(time).toBe(0);
  expect(play).not.toHaveBeenCalled();

  canSeek = true;
  await fireEvent(first, new Event("canplay"));
  expect(time).toBe(4.25);
  expect(play).toHaveBeenCalledTimes(1);
  time = 5;
  await fireEvent(first, new Event("durationchange"));
  expect(time).toBe(5);

  await rerender({ viewer: { ...viewer, resumeAt: 0, src: "blob:next", message: makeMessage(53, { kind: "video" }) } });
  const next = container.querySelector("video")!;
  expect(next).not.toBe(first);
  expect(next.autoplay).toBe(true);
  expect(next.currentTime).toBe(0);
});

it("does not acknowledge a fullscreen round paused before the queued playing event", async () => {
  const viewer = {
    video: true, src: "blob:round", loading: false, error: "", size: 1024,
    message: makeMessage(54, { kind: "round", playable: true }),
  };
  const onroundplaying = vi.fn();
  const { container } = render(MediaViewer, { props: { viewer, onroundplaying, onclose: vi.fn() } });
  const video = container.querySelector("video")!;
  await fireEvent.play(video);
  await fireEvent.pause(video);
  await fireEvent.playing(video);
  expect(onroundplaying).not.toHaveBeenCalled();
  Object.defineProperty(video, "paused", { value: false });
  await fireEvent.play(video);
  await fireEvent.playing(video);
  expect(onroundplaying).toHaveBeenCalledWith(viewer.message);
});

describe("MediaViewer zoom and pointer controls", () => {
  function photo() {
    const viewer = {
      video: false, src: "blob:photo", loading: false, error: "", size: 2048,
      message: makeMessage(3, { kind: "photo" }),
    };
    const view = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
    const stage = view.container.querySelector<HTMLElement>(".viewer-stage")!;
    const label = () => view.container.querySelector(".viewer-zoom-label")!.textContent;
    return { viewer, view, stage, label };
  }

  it("applies the final drag position and resets transforms when navigating", async () => {
    const { viewer, view, stage, label } = photo();
    await fireEvent.doubleClick(stage, { clientX: 0, clientY: 0 });
    expect(label()).toBe("250%");
    await fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 5, clientY: 5 });
    await fireEvent.pointerMove(window, { pointerId: 1, clientX: 25, clientY: 35 });
    await fireEvent.pointerUp(window, { pointerId: 1, clientX: 25, clientY: 35 });
    expect(stage.style.transform).toContain("translate3d(20px, 30px, 0)");
    await fireEvent.keyDown(window, { key: "r" });
    expect(stage.style.transform).toContain("rotate(90deg)");
    await view.rerender({ viewer: { ...viewer, message: makeMessage(4, { kind: "photo" }) } });
    expect(label()).toBe("100%");
    expect(stage.style.transform).toContain("rotate(0deg)");
    await fireEvent.keyDown(window, { key: "+" });
    expect(label()).toBe("125%");
    await fireEvent.keyDown(window, { key: "-" });
    expect(label()).toBe("100%");
  });

  it("fits the turned image into the other axis and preserves native pixel size", async () => {
    const { view, stage, label } = photo();
    const image = stage.querySelector("img")!;
    const frame = stage.closest(".viewer-viewport")!;
    Object.defineProperties(image, {
      clientWidth: { get: () => frame.classList.contains("sideways") ? 300 : 600 },
      naturalWidth: { value: 1200 }, naturalHeight: { value: 450 },
    });
    await fireEvent.load(image);
    await fireEvent.keyDown(window, { key: "r" });
    expect.soft(frame.classList.contains("sideways")).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: "Исходный размер 1 к 1" }));
    expect.soft(label()).toBe("400%");
    await fireEvent.keyDown(window, { key: "r" });
    expect(frame.classList.contains("sideways")).toBe(false);
    expect(label()).toBe("200%");
    await fireEvent.keyDown(window, { key: "r" });
    expect.soft(label()).toBe("400%");
  });

  it("shows a very large photo at native size and steps back down smoothly", async () => {
    const { view, stage, label } = photo();
    const image = stage.querySelector("img")!;
    Object.defineProperties(image, {
      clientWidth: { value: 500 }, naturalWidth: { value: 6000 }, naturalHeight: { value: 3000 },
    });
    await fireEvent.load(image);
    await fireEvent.click(view.getByRole("button", { name: "Исходный размер 1 к 1" }));
    expect(label()).toBe("1200%");
    await fireEvent.keyDown(window, { key: "-" });
    expect(label()).toBe("960%");
  });

  it.each([[0, 250, 400], [1, 100, 250], [2, 250, 100], [3, 400, 250]])(
    "leaves the transformed video controls clickable after %i rotations",
    async (turns, clientX, clientY) => {
      const viewer = {
        video: true, src: "blob:video", loading: false, error: "", size: 1024,
        message: makeMessage(3, { kind: "video" }),
      };
      const view = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
      const stage = view.container.querySelector<HTMLElement>(".viewer-stage")!;
      const video = stage.querySelector("video")!;
      vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 500, 500));
      await fireEvent.doubleClick(stage);
      for (let i = 0; i < turns; i++) await fireEvent.keyDown(window, { key: "r" });
      await fireEvent.doubleClick(video, { clientX, clientY });
      expect(stage.style.transform).toContain("scale(2.5)");
      await fireEvent.doubleClick(video, { clientX: 250, clientY: 250 });
      expect(stage.style.transform).toContain("scale(1)");
    },
  );

  it("discards a queued zoom when the viewer is hidden", async () => {
    const { stage, label } = photo();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    vi.useFakeTimers();
    try {
      await fireEvent.wheel(stage, { deltaY: -120, cancelable: true });
      visibility.mockReturnValue("hidden");
      await fireEvent(document, new Event("visibilitychange"));
      visibility.mockReturnValue("visible");
      await fireEvent(document, new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(32);
      expect(label()).toBe("100%");
      await fireEvent.wheel(stage, { deltaY: -120, cancelable: true });
      await vi.advanceTimersByTimeAsync(32);
      expect(label()).not.toBe("100%");
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not apply pending wheel input after choosing 1:1", async () => {
    const { view, stage, label } = photo();
    const image = stage.querySelector("img")!;
    Object.defineProperties(image, {
      clientWidth: { value: 200 }, naturalWidth: { value: 600 }, naturalHeight: { value: 300 },
    });
    await fireEvent.load(image);
    const button = view.getByRole("button", { name: "Исходный размер 1 к 1" });
    const frames = new Map<number, FrameRequestCallback>();
    let token = 0;
    const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => {
      frames.set(++token, fn);
      return token;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
    try {
      await fireEvent.wheel(stage, { deltaY: -120, cancelable: true });
      expect(frames.size).toBeGreaterThan(0);
      await fireEvent.click(button);
      for (const fn of [...frames.values()]) fn(performance.now());
      await Promise.resolve();
      expect(label()).toBe("300%");
      await fireEvent.click(button);
      expect(label()).toBe("100%");
    } finally {
      schedule.mockRestore();
      cancel.mockRestore();
    }
  });
});

describe("MediaViewer error and loading exclusivity", () => {
  it("does not reopen a failed decoder on a caption update and allows a new source", async () => {
    const viewer = {
      video: true, src: "blob:broken", loading: false, error: "", size: 1024,
      message: makeMessage(134, { kind: "video", playable: true }),
    };
    const { container, rerender } = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
    await fireEvent.error(container.querySelector("video")!);
    await rerender({ viewer: { ...viewer, message: { ...viewer.message, text: "caption" } } });
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelector(".viewer-state.error")).not.toBeNull();
    await rerender({ viewer: { ...viewer, src: "blob:replacement" } });
    expect(container.querySelector("video")?.getAttribute("src")).toBe("blob:replacement");
  });

  it("never renders loading spinner together with unplayable error state", () => {
    render(MediaViewer, {
      props: {
        viewer: {
          video: true,
          src: "",
          loading: false,
          error: "Этот формат видео пока не воспроизводится.",
          size: 3_000_000,
          message: makeMessage(1, { kind: "video", playable: false }),
        },
        bytes: 0,
        onclose: vi.fn(),
      },
    });

    expect(screen.getByText("Этот формат видео пока не воспроизводится.")).toBeTruthy();
    expect(document.querySelector(".viewer-loading")).toBeNull();
  });

  it("hides loading spinner if both loading=true and error is set, and catches video decode errors", async () => {
    const { container } = render(MediaViewer, {
      props: {
        viewer: {
          video: true,
          src: "blob:mock-video",
          loading: false,
          error: "",
          size: 1024,
          message: makeMessage(2, { kind: "video", playable: true }),
        },
        onclose: vi.fn(),
      },
    });

    const video = container.querySelector("video")!;
    expect(video).not.toBeNull();
    await fireEvent.error(video);
    expect(screen.getByText("Этот формат видео пока не воспроизводится.")).toBeTruthy();
    expect(container.querySelector(".viewer-loading")).toBeNull();
  });

  it("renders liquid glass toolbar and nav buttons without transform centering conflicts", () => {
    const css = componentCss(mediaViewerSource);
    const toolbarCss = ruleBody(css, ".viewer-toolbar");
    expect(declaration(toolbarCss, "background")).toBeNull();
    expect(declaration(toolbarCss, "border")).toBeNull();

    const navCss = ruleBody(css, ".viewer-nav");
    expect(declaration(navCss, "top")).toBe("calc(50% - 22px)");
    expect(declaration(navCss, "transform")).toBeNull();
    expect(declaration(navCss, "background")).toBeNull();
    expect(declaration(navCss, "border")).toBeNull();

    const innerToolCss = ruleBody(css, ".viewer-tool");
    expect(declaration(innerToolCss, "backdrop-filter")).toBeNull();

    const { container } = render(MediaViewer, {
      props: {
        viewer: {
          video: false,
          src: "blob:mock-image",
          loading: false,
          error: "",
          size: 2048,
          message: makeMessage(3, { kind: "photo" }),
        },
        hasPrev: true,
        hasNext: true,
        onprev: vi.fn(),
        onnext: vi.fn(),
        onclose: vi.fn(),
      },
    });

    const toolbar = container.querySelector(".viewer-toolbar.glass-surface");
    expect(toolbar).not.toBeNull();
    expect(container.querySelector(".viewer-nav.viewer-prev.glass-surface")).not.toBeNull();
    expect(container.querySelector(".viewer-nav.viewer-next.glass-surface")).not.toBeNull();
  });

  it("includes video[controls] in the Tab focus trap so focus wraps back to the first control", async () => {
    const { container } = render(MediaViewer, {
      props: {
        viewer: {
          video: true,
          src: "blob:mock-video",
          loading: false,
          error: "",
          size: 4096,
          message: makeMessage(4, { kind: "video" }),
        },
        onclose: vi.fn(),
      },
    });
    const video = container.querySelector("video[controls]") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    const firstBtn = container.querySelector(".viewer-toolbar button:not([disabled])") as HTMLButtonElement | null;
    expect(firstBtn).not.toBeNull();
    video!.focus();
    expect(document.activeElement).toBe(video);
    await fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(firstBtn);
  });

  it("portals into .app-overlays-root with frosted backdrop blur, guards double close, and yields Escape to higher Confirm overlays", async () => {
    const css = componentCss(mediaViewerSource);
    const backdropCss = ruleBody(css, ".viewer-backdrop");
    expect(declaration(backdropCss, "backdrop-filter")).toMatch(/blur\(/);

    const host = document.createElement("div");
    host.className = "app-overlays-root";
    document.body.appendChild(host);
    // Disable transition delay in test so unmount/close assertions stay synchronous.
    document.documentElement.dataset.reducedMotion = "true";

    const onclose = vi.fn();
    const confirmEl = document.createElement("div");
    confirmEl.className = "confirm";
    confirmEl.style.zIndex = "79";

    try {
      const { container, unmount } = render(MediaViewer, {
        props: {
          viewer: {
            video: false,
            src: "blob:mock-portal",
            loading: false,
            error: "",
            size: 1024,
            message: makeMessage(5, { kind: "photo" }),
          },
          onclose,
        },
      });

      const viewerEl = host.querySelector<HTMLElement>(".viewer");
      expect(viewerEl).not.toBeNull();
      expect(container.querySelector(".viewer")).toBeNull();

      // Higher Confirm dialog owns Escape before MediaViewer.
      host.appendChild(confirmEl);
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(onclose).not.toHaveBeenCalled();
      confirmEl.remove();

      // Closing via close button synchronously marks the root closing + inert BEFORE onclose()
      // runs (so parent {#if} branch teardown never leaves an active .viewer blocking overlays),
      // and is idempotent on double-click.
      let sawClosingDuringOnclose = false;
      let sawInertDuringOnclose = false;
      onclose.mockImplementation(() => {
        sawClosingDuringOnclose = viewerEl!.classList.contains("closing");
        sawInertDuringOnclose = viewerEl!.hasAttribute("inert");
      });
      const closeBtn = viewerEl!.querySelector<HTMLButtonElement>(".viewer-close");
      expect(closeBtn).not.toBeNull();
      await fireEvent.click(closeBtn!);
      await fireEvent.click(closeBtn!);
      expect(onclose).toHaveBeenCalledTimes(1);
      expect(sawClosingDuringOnclose).toBe(true);
      expect(sawInertDuringOnclose).toBe(true);

      unmount();
      expect(host.querySelector(".viewer")).toBeNull();
    } finally {
      confirmEl.remove();
      host.remove();
      delete document.documentElement.dataset.reducedMotion;
    }
  });
});

it.each([true, false])("masks media captions, supports explicit reveal, and re-covers on item change (video=%s)", async (video) => {
  const message = makeMessage(456, { kind: video ? "video" : "photo", text: "Photo W3PHOTO", entities: [{ kind: "spoiler", offset: 6, length: 7 }] });
  const viewer = { video, src: "blob:sample", loading: false, error: "", size: 5, message };
  const onclose = vi.fn();
  const view = render(MediaViewer, { props: { viewer, onclose } });
  const caption = () => view.container.querySelector(".viewer-caption")!;
  expect(caption().textContent).toContain("Photo •••••••");
  expect(caption().textContent).not.toContain("W3PHOTO");
  await fireEvent.click(screen.getByText("Показать спойлер"));
  expect(caption().textContent).toContain("W3PHOTO");
  await view.rerender({ viewer: { ...viewer, message: { ...message, id: 457 } }, onclose });
  expect(caption().textContent).toContain("Photo •••••••");
  expect(caption().textContent).not.toContain("W3PHOTO");
  await fireEvent.click(screen.getByText("Показать спойлер"));
  await view.rerender({ viewer: { ...viewer, message: { ...message, id: 457, text: "Plain text", entities: [] } }, onclose });
  expect(caption().textContent?.trim()).toBe("Plain text");
});

it("disables caption spoiler reveal button while masked", async () => {
  const old = settings.streamerMode;
  try {
    const message = makeMessage(458, { kind: "photo", text: "Photo SECRET", entities: [{ kind: "spoiler", offset: 6, length: 6 }] });
    const viewer = { video: false, src: "blob:sample", loading: false, error: "", size: 5, message };
    const view = render(MediaViewer, { props: { viewer, onclose: vi.fn() } });
    const btn = view.container.querySelector<HTMLButtonElement>(".caption-reveal")!;
    expect(btn.disabled).toBe(false);
    settings.streamerMode = true;
    flushSync();
    expect(btn.disabled).toBe(true);
    settings.streamerMode = false;
    flushSync();
    expect(btn.disabled).toBe(false);
  } finally {
    settings.streamerMode = old;
  }
});
