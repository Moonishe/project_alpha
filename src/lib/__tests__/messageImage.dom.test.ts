import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import MessageImage from "../MessageImage.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { stubCommand } from "../test-setup/tauri";
import { settings } from "../settings.svelte";

// A controllable IntersectionObserver: the global stub is inert, so record
// instances and let the test fire near/far callbacks on demand.
type IO = {
  cb: IntersectionObserverCallback;
  opts: IntersectionObserverInit;
  targets: Element[];
};
const ios: IO[] = [];
class TestIO {
  cb: IntersectionObserverCallback;
  opts: IntersectionObserverInit;
  targets: Element[] = [];
  constructor(cb: IntersectionObserverCallback, opts: IntersectionObserverInit = {}) {
    this.cb = cb;
    this.opts = opts;
    ios.push(this);
  }
  observe(el: Element) {
    this.targets.push(el);
  }
  unobserve() {}
  disconnect() {
    this.targets = [];
  }
  takeRecords() {
    return [];
  }
}
function fire(rootMargin: string, isIntersecting: boolean) {
  for (const io of ios) {
    if (io.opts.rootMargin === rootMargin && io.targets.length) {
      io.cb(
        io.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
        io as unknown as IntersectionObserver,
      );
    }
  }
}

beforeEach(() => {
  ios.length = 0;
  vi.stubGlobal("IntersectionObserver", TestIO);
  HTMLVideoElement.prototype.play = vi.fn(() => Promise.resolve());
  HTMLVideoElement.prototype.pause = vi.fn();
  settings.autoplayGifs = true;
  stubCommand("message_file", () => "asset://loop.mp4");
});

describe("MessageImage loop memory", () => {
  it("reports the position of the currently mounted GIF when its bubble opens", async () => {
    const onopen = vi.fn();
    render(MessageImage, { props: { message: makeMessage(201, { kind: "gif", playable: true }), onopen } });
    fire("100px", true);
    await vi.waitFor(() => expect(document.querySelector("video")).not.toBeNull());
    const video = document.querySelector("video")!;
    video.currentTime = 3.25;

    document.querySelector<HTMLButtonElement>("button.image")!.click();
    expect(onopen).toHaveBeenCalledWith("", 3.25);

    fire("300px", false);
    flushSync();
    document.querySelector<HTMLButtonElement>("button.image")!.click();
    expect(onopen).toHaveBeenLastCalledWith("");
  });

  it("releases the loop buffer far off-screen and reloads on return", async () => {
    render(MessageImage, { props: { message: makeMessage(1, { kind: "gif", playable: true }) } });
    flushSync();
    expect(document.querySelector("video")).toBeNull();

    // Near the viewport: load the loop.
    fire("100px", true);
    await vi.waitFor(() => expect(document.querySelector("video")).not.toBeNull());

    // Well off-screen: a paused <video> still holds its buffer, so it must be
    // released (the old code kept it mounted forever).
    fire("300px", false);
    flushSync();
    expect(document.querySelector("video")).toBeNull();

    // Back near the viewport: reload the loop.
    fire("100px", true);
    await vi.waitFor(() => expect(document.querySelector("video")).not.toBeNull());
  });

  it("pauses looping media when the page is hidden", async () => {
    render(MessageImage, { props: { message: makeMessage(2, { kind: "gif", playable: true }) } });
    flushSync();
    fire("100px", true);
    await vi.waitFor(() => expect(document.querySelector("video")).not.toBeNull());
    const video = document.querySelector("video")!;

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    flushSync();
    expect(video.pause).toHaveBeenCalled();
  });

  it("releases a photo far off-screen and reloads on return", async () => {
    stubCommand("message_image", () => "asset://photo.jpg");
    render(MessageImage, {
      props: { message: makeMessage(3, { kind: "photo", playable: false, imageW: 800, imageH: 600 }) },
    });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());

    // Well off-screen: release the picture (the old code kept src until the
    // chat unmounted, retaining every scrolled-past photo).
    fire("800px", false);
    flushSync();
    expect(document.querySelector("img")).toBeNull();

    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());
  });
});
