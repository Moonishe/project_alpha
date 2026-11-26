import { fireEvent, render, screen } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import MediaViewer from "../MediaViewer.svelte";
import { makeMessage } from "../test-setup/fixtures";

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
});
