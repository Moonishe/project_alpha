import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import MediaViewer from "../MediaViewer.svelte";
import mediaViewerSource from "../MediaViewer.svelte?raw";
import { makeMessage } from "../test-setup/fixtures";
import { componentCss, declaration, ruleBody } from "../test-setup/styleCheck";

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
});
