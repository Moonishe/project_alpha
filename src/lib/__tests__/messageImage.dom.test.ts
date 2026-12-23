import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import MessageImage from "../MessageImage.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";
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

const origVideoPlay = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "play");
const origVideoPause = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "pause");

beforeEach(() => {
  ios.length = 0;
  vi.stubGlobal("IntersectionObserver", TestIO);
  HTMLVideoElement.prototype.play = vi.fn(() => Promise.resolve());
  HTMLVideoElement.prototype.pause = vi.fn();
  settings.autoplayGifs = true;
  stubCommand("message_file", () => "asset://loop.mp4");
});

afterEach(() => {
  cleanup();
  if (origVideoPlay) {
    Object.defineProperty(HTMLVideoElement.prototype, "play", origVideoPlay);
  } else {
    delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).play;
  }
  if (origVideoPause) {
    Object.defineProperty(HTMLVideoElement.prototype, "pause", origVideoPause);
  } else {
    delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).pause;
  }
  vi.unstubAllGlobals();
});

describe("MessageImage loop memory", () => {
  it("pauses a distant placeholder without changing the prefetch margin", () => {
    const view = render(MessageImage, { props: { message: makeMessage(100, { kind: "photo" }) } });
    const skeleton = view.container.querySelector<HTMLElement>(".img-skeleton")!;
    fire("0px", false);
    expect(skeleton.style.animationPlayState).toBe("paused");
    fire("0px", true);
    expect(skeleton.style.animationPlayState).toBe("");
    expect(ios.some((io) => io.opts.rootMargin === "400px" && io.targets.length)).toBe(true);
    view.unmount();
    expect(ios.find((io) => io.opts.rootMargin === "0px")?.targets).toHaveLength(0);
  });

  it("releases the GIF decoder and yields its autoplay slot behind the screen mask", async () => {
    const previous = settings.streamerMode;
    try {
      render(MessageImage, { props: { message: makeMessage(101, { kind: "gif", playable: true }) } });
      fire("100px", true);
      await vi.waitFor(() => expect(document.querySelector("video")).not.toBeNull());
      const video = document.querySelector("video")!;
      settings.streamerMode = true;
      flushSync();
      expect.soft(video.pause).toHaveBeenCalled();
      expect.soft(video.getAttribute("src")).toBeNull();
      expect.soft(document.querySelector("video")).toBeNull();
    } finally {
      settings.streamerMode = previous;
    }
  });

  it("releases decoder-failed GIF slots so queued animations can start and retry", async () => {
    const first = render(MessageImage, { props: { message: makeMessage(901, { kind: "gif", playable: true }) } });
    const second = render(MessageImage, { props: { message: makeMessage(902, { kind: "gif", playable: true }) } });
    const third = render(MessageImage, { props: { message: makeMessage(903, { kind: "gif", playable: true }) } });
    fire("100px", true);
    await vi.waitFor(() => expect(first.container.querySelector("video")).not.toBeNull());
    await vi.waitFor(() => expect(second.container.querySelector("video")).not.toBeNull());
    expect(third.container.querySelector("video")).toBeNull();
    expect(third.container.querySelector("button.image")?.getAttribute("aria-label")).toBe("Анимация в очереди");

    first.container.querySelector("video")!.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(third.container.querySelector("video")).not.toBeNull());
    expect(first.container.querySelector("button.image")?.getAttribute("aria-label")).toBe("Повторить анимацию");

    second.container.querySelector("video")!.dispatchEvent(new Event("error"));
    expect(first.container.querySelector("video")).toBeNull();
    first.container.querySelector<HTMLButtonElement>("button.image")!.click();
    await vi.waitFor(() => expect(first.container.querySelector("video")).not.toBeNull());
  });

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

  it("defers new posters and loops while hidden and resumes without another scroll", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    try {
      stubCommand("message_image", () => "asset://preview.jpg");
      const view = render(MessageImage, { props: { message: makeMessage(311, { kind: "gif", playable: true }) } });
      fire("100px", true);
      fire("400px", true);
      flushSync();
      expect.soft(callsOf("message_file")).toHaveLength(0);
      expect.soft(callsOf("message_image")).toHaveLength(0);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
      expect(callsOf("message_file")).toHaveLength(1);
      expect(callsOf("message_image")).toHaveLength(1);
    } finally {
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });

  it("cancels a pending loop in the paused margin when the page is hidden", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    let finish!: (url: string) => void;
    const first = new Promise<string>((resolve) => { finish = resolve; });
    stubCommand("message_file", () => first);
    stubCommand("cancel_download", () => true);
    try {
      const view = render(MessageImage, { props: { message: makeMessage(312, { kind: "gif", playable: true }) } });
      fire("100px", true);
      flushSync();
      expect(callsOf("message_file")).toHaveLength(1);
      fire("100px", false);
      flushSync();
      expect(callsOf("cancel_download")).toHaveLength(0);
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
      expect(callsOf("cancel_download")).toHaveLength(1);
      finish("asset://old.mp4");
      stubCommand("message_file", () => "asset://new.mp4");
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      flushSync();
      expect(callsOf("message_file")).toHaveLength(1);
      fire("100px", true);
      await vi.waitFor(() => expect(view.container.querySelector("video")?.src).toContain("new.mp4"));
      expect(callsOf("message_file")).toHaveLength(2);
    } finally {
      finish("asset://old.mp4");
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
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
