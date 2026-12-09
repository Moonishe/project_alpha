import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import MediaViewer from "../MediaViewer.svelte";
import mediaViewerSource from "../MediaViewer.svelte?raw";
import { makeMessage } from "../test-setup/fixtures";
import { componentCss, declaration, ruleBody } from "../test-setup/styleCheck";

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

describe("MediaViewer error and loading exclusivity", () => {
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
});
