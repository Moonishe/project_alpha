vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

const { invalidationListeners } = vi.hoisted(() => ({
  invalidationListeners: new Set<(slot: string | null) => void>(),
}));

// sizedImageUrl is the async boundary under test: it re-encodes the photo and
// resolves with a NEW blob URL the component owns. Everything else in ipc
// stays real so the load chain (messageImageUrl -> sizedImageUrl) is exercised
// end to end; only the re-encode's timing is controlled.
vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return {
    ...actual,
    sizedImageUrl: vi.fn(),
    acquireSharedSizedImage: vi.fn(actual.acquireSharedSizedImage),
    invalidateMessageMedia: vi.fn(actual.invalidateMessageMedia),
    subscribeMediaInvalidation: vi.fn((cb: (slot: string | null) => void) => {
      invalidationListeners.add(cb);
      const maybeActual = (
        actual as unknown as {
          subscribeMediaInvalidation?: (fn: (slot: string | null) => void) => () => void;
        }
      ).subscribeMediaInvalidation;
      const unsubActual = typeof maybeActual === "function" ? maybeActual(cb) : undefined;
      return () => {
        invalidationListeners.delete(cb);
        unsubActual?.();
      };
    }),
  };
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, tick } from "svelte";
import MessageImage from "../MessageImage.svelte";
import {
  acquireSharedSizedImage,
  forgetMediaUrls,
  invalidateMessageMedia,
  sizedImageUrl,
} from "../ipc";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";
import { settings } from "../settings.svelte";

// Controllable IntersectionObserver, same shape as messageImage.dom.test.ts.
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

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

const photo = { kind: "photo", playable: false, imageW: 800, imageH: 600 } as const;
const sticker = {
  kind: "sticker",
  playable: false,
  imageW: 512,
  imageH: 512,
  fileName: "stk.webp",
  fileSize: 1024,
} as const;

function emitMediaInvalidation(slot: string | null) {
  for (const cb of [...invalidationListeners]) cb(slot);
}

beforeEach(() => {
  ios.length = 0;
  invalidationListeners.clear();
  forgetMediaUrls();
  vi.stubGlobal("IntersectionObserver", TestIO);
  settings.autoloadImages = true;
  stubCommand("message_image", () => "asset://photo.jpg");
  vi.mocked(sizedImageUrl).mockReset();
  vi.mocked(acquireSharedSizedImage).mockClear();
  vi.mocked(invalidateMessageMedia).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("MessageImage late resize revoke", () => {
  it("revokes the sized blob URL when the component unmounts mid-resize", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValue(late.promise);
    const view = render(MessageImage, { props: { message: makeMessage(3, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));

    view.unmount();
    late.resolve("blob:late-sized");
    await settle();

    // The re-encode finished for a dead component: its blob must not leak.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:late-sized");
  });

  it("revokes the sized blob URL when a far release fired mid-resize", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValue(late.promise);
    render(MessageImage, { props: { message: makeMessage(3, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));

    // Scrolling out crosses the near margin first, then the far one releases.
    fire("400px", false);
    fire("800px", false);
    flushSync();
    late.resolve("blob:late-sized");
    await settle();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:late-sized");
    // The released bubble must not resurrect with the late picture either.
    expect(document.querySelector("img")).toBeNull();
  });

  it.each(["video", "sticker"] as const)("keeps a loaded %s poster when preservation supplies a video, but never across slots", async (kind) => {
    const autoplay = settings.autoplayGifs;
    settings.autoplayGifs = false;
    try {
      const message = makeMessage(62, { ...photo, kind, playable: true, stripped: null, fileSize: 0 });
      vi.mocked(sizedImageUrl).mockResolvedValue("blob:poster");
      const view = render(MessageImage, { props: { message, slot: "A" } });
      flushSync();
      fire("400px", true);
      await settle();
      const poster = () => view.container.querySelector("img")?.getAttribute("src");
      expect(poster()).toBe("blob:poster");
      const deleted = { ...message, deleted: true };
      await view.rerender({ message: deleted, slot: "A" });
      const kept = { ...deleted, mediaPath: kind === "video" ? "62.mp4" : "62.webm" };
      await view.rerender({ message: kept, slot: "A" });
      await settle();
      expect(poster()).toBe("blob:poster");
      expect(callsOf("deleted_media_path")).toHaveLength(0);
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:poster");
      fire("400px", false);
      await view.rerender({ message: kept, slot: "B" });
      expect(poster()).toBeUndefined();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:poster");
    } finally {
      settings.autoplayGifs = autoplay;
    }
  });

  it.each([true, false])("refreshes a recovered local copy without losing the user's request (autoload %s)", async (auto) => {
    settings.autoloadImages = auto;
    const first = deferredInvoke<string>("deleted_media_path");
    const second = deferredInvoke<string>("deleted_media_path");
    const message = makeMessage(61, { ...photo, deleted: true, mediaPath: "61.jpg" });
    vi.mocked(sizedImageUrl).mockResolvedValue("blob:recovered");
    const view = render(MessageImage, { props: { message, slot: "A" } });
    flushSync();
    if (!auto) await fireEvent.click(view.getByRole("button"));
    fire("400px", true);
    await settle();
    expect(callsOf("deleted_media_path")).toHaveLength(1);

    invalidateMessageMedia(message.peerId, message.id, "A");
    await view.rerender({ message: { ...message, mediaPath: "61.recovered.jpg" }, slot: "A" });
    first.reject(new Error("old file is empty"));
    second.resolve("asset://61.recovered.jpg");
    await settle();
    expect(callsOf("deleted_media_path")).toHaveLength(2);
    expect(callsOf("message_image")).toHaveLength(0);
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe("blob:recovered");
  });

  it("keeps the same resize and observers when only the message text changes", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValue(late.promise);
    const message = makeMessage(31, photo);
    const view = render(MessageImage, { props: { message } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));
    const count = ios.length;
    await view.rerender({ message: { ...message, text: "edited caption" } });
    await settle();
    expect(ios).toHaveLength(count);
    expect(vi.mocked(sizedImageUrl).mock.calls[0][2]?.aborted).toBe(false);
    late.resolve("blob:same");
    await settle();
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe("blob:same");
    expect(sizedImageUrl).toHaveBeenCalledTimes(1);
  });

  it("starts fresh on quick re-entry and discards an obsolete resize", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValueOnce(late.promise).mockResolvedValue("blob:fresh");
    const view = render(MessageImage, { props: { message: makeMessage(32, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));
    fire("400px", false);
    fire("800px", false);
    expect(vi.mocked(sizedImageUrl).mock.calls[0][2]?.aborted).toBe(true);
    fire("800px", true);
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(2));
    late.resolve("blob:aborted");
    await settle();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:aborted");
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe("blob:fresh");
  });

  it("revokes the stale blob when the message row is replaced mid-resize", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl)
      .mockImplementationOnce(() => late.promise)
      .mockImplementation(async (url) => url);
    const view = render(MessageImage, { props: { message: makeMessage(3, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));

    // A reaction/edit patch replaces the row object: the old load is stale,
    // the new one loads and displays the shared asset URL.
    view.rerender({ message: makeMessage(4, photo) });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());

    late.resolve("blob:late-sized");
    await settle();

    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:late-sized");
    // The live picture points at the shared asset URL, which must survive.
    expect(document.querySelector("img")!.getAttribute("src")).toBe("asset://photo.jpg");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("asset://photo.jpg");
  });

  it("leaves a shared asset URL alone when the resize falls back after unmount", async () => {
    const late = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValue(late.promise);
    const view = render(MessageImage, { props: { message: makeMessage(3, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(sizedImageUrl).toHaveBeenCalledTimes(1));

    view.unmount();
    // sizedImageUrl falls back to the asset URL (no createImageBitmap, decode
    // failure): that URL belongs to the ipc cache, not to this component.
    late.resolve("asset://photo.jpg");
    await settle();

    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe("MessageImage delayed IPC decode guard and invalidation", () => {
  it("starts 0 resize or createImageBitmap decodes when unmounted while photo IPC is pending", async () => {
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    const pending = deferredInvoke<string>("message_image");

    const view = render(MessageImage, { props: { message: makeMessage(21, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(1));

    view.unmount();
    pending.resolve("asset://delayed-unmount.jpg");
    await settle();

    expect(sizedImageUrl).not.toHaveBeenCalled();
    expect(createBitmapSpy).not.toHaveBeenCalled();
  });

  it("starts 0 resize or createImageBitmap decodes when far-exiting (800px) while photo IPC is pending", async () => {
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    const pending = deferredInvoke<string>("message_image");

    render(MessageImage, { props: { message: makeMessage(22, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(1));

    fire("800px", false);
    flushSync();
    pending.resolve("asset://delayed-far.jpg");
    await settle();

    expect(sizedImageUrl).not.toHaveBeenCalled();
    expect(createBitmapSpy).not.toHaveBeenCalled();
    expect(document.querySelector("img")).toBeNull();
  });

  it("starts 0 resize or createImageBitmap decodes for stale message on identity rerender while IPC is pending", async () => {
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    const staleIpc = deferredInvoke<string>("message_image");
    vi.mocked(sizedImageUrl).mockImplementation(async (url) => url);

    const view = render(MessageImage, { props: { message: makeMessage(23, photo) } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(1));

    view.rerender({ message: makeMessage(24, photo) });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());

    staleIpc.resolve("asset://stale-23.jpg");
    await settle();

    expect(sizedImageUrl).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sizedImageUrl).mock.calls[0][0]).not.toBe("asset://stale-23.jpg");
    expect(createBitmapSpy).not.toHaveBeenCalled();
    expect(document.querySelector("img")!.getAttribute("src")).toBe("asset://photo.jpg");
  });

  it("skips acquireSharedSizedImage when sticker unmounts or far-exits while IPC is pending, and forwards explicit slot otherwise", async () => {
    const createBitmapSpy = vi.fn();
    vi.stubGlobal("createImageBitmap", createBitmapSpy);
    const pendingUnmount = deferredInvoke<string>("message_image");

    const view = render(MessageImage, {
      props: { message: makeMessage(25, sticker), slot: "slot-a" },
    });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(1));

    view.unmount();
    pendingUnmount.resolve("asset://sticker-unmount.webp");
    await settle();

    expect(acquireSharedSizedImage).not.toHaveBeenCalled();
    expect(createBitmapSpy).not.toHaveBeenCalled();

    // Now verify normal sticker load forwards explicit `slot` to acquireSharedSizedImage.
    forgetMediaUrls();
    render(MessageImage, {
      props: { message: makeMessage(26, sticker), slot: "slot-a" },
    });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(acquireSharedSizedImage).toHaveBeenCalledTimes(1));
    expect(acquireSharedSizedImage).toHaveBeenCalledWith(
      "asset://photo.jpg",
      expect.any(Number),
      "slot-a",
      expect.any(AbortSignal),
    );
  });

  it("re-fetches visible image only when media invalidation matches its slot (or null)", async () => {
    vi.mocked(sizedImageUrl).mockImplementation(async (url) => url);
    render(MessageImage, { props: { message: makeMessage(27, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());
    expect(callsOf("message_image")).toHaveLength(1);

    // Different slot invalidation must not drop or re-fetch slot-a's image.
    emitMediaInvalidation("slot-b");
    await settle();
    expect(callsOf("message_image")).toHaveLength(1);
    expect(document.querySelector("img")?.getAttribute("src")).toBe("asset://photo.jpg");

    // Matching slot invalidation releases and re-fetches.
    forgetMediaUrls();
    stubCommand("message_image", () => "asset://photo-reloaded.jpg");
    emitMediaInvalidation("slot-a");
    await settle();
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(2));
    await vi.waitFor(() =>
      expect(document.querySelector("img")?.getAttribute("src")).toBe("asset://photo-reloaded.jpg"),
    );

    // Global invalidation (null) also releases and re-fetches.
    forgetMediaUrls();
    stubCommand("message_image", () => "asset://photo-global.jpg");
    emitMediaInvalidation(null);
    await settle();
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(3));
    await vi.waitFor(() =>
      expect(document.querySelector("img")?.getAttribute("src")).toBe("asset://photo-global.jpg"),
    );
  });

  it("ignores a late error after scrolling away and remounting a photo", async () => {
    vi.mocked(sizedImageUrl).mockResolvedValueOnce("blob:first").mockResolvedValue("blob:second");
    const view = render(MessageImage, { props: { message: makeMessage(28, photo), slot: "slot-a" } });
    const img = () => view.container.querySelector("img");
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(img()?.getAttribute("src")).toBe("blob:first"));
    const old = img()!;
    fire("400px", false);
    fire("800px", false);
    await settle();
    expect(old.isConnected).toBe(false);
    fire("800px", true);
    fire("400px", true);
    await vi.waitFor(() => expect(img()?.getAttribute("src")).toBe("blob:second"));
    await fireEvent.error(old);
    await settle();
    expect(invalidateMessageMedia).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:second");
    expect(img()?.getAttribute("src")).toBe("blob:second");
  });

  it("retries once on img onerror by invalidating message media and stops at failed on second error", async () => {
    vi.mocked(sizedImageUrl).mockImplementation(async (url) => url);
    render(MessageImage, { props: { message: makeMessage(28, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelector("img")).not.toBeNull());
    expect(callsOf("message_image")).toHaveLength(1);

    // First error: invalidates cached URL and retries once.
    stubCommand("message_image", () => "asset://photo-retried.jpg");
    await fireEvent.error(document.querySelector("img")!);
    await settle();
    expect(invalidateMessageMedia).toHaveBeenCalledTimes(1);
    expect(invalidateMessageMedia).toHaveBeenCalledWith(7, 28, "slot-a");
    await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(2));
    await vi.waitFor(() =>
      expect(document.querySelector("img")?.getAttribute("src")).toBe("asset://photo-retried.jpg"),
    );

    // Second error for the same identity: stops retrying and enters failed state.
    await fireEvent.error(document.querySelector("img")!);
    await settle();
    expect(invalidateMessageMedia).toHaveBeenCalledTimes(1);
    expect(callsOf("message_image")).toHaveLength(2);
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector(".state")?.textContent).toBe("Не удалось загрузить");
  });

  it("defers stripped placeholder blob until near-viewport and revokes it once real src loads", async () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stripped-placeholder");
    const deferred = defer<string>();
    vi.mocked(sizedImageUrl).mockReturnValue(deferred.promise);

    const stripped = btoa(String.fromCharCode(1, 16, 16, 0));
    render(MessageImage, { props: { message: makeMessage(29, { ...photo, stripped }) } });
    flushSync();

    // Off-screen mount must not allocate a stripped placeholder blob URL.
    expect(createSpy).not.toHaveBeenCalled();
    expect(document.querySelector("img")).toBeNull();

    // Entering near-viewport creates the stripped placeholder immediately.
    fire("400px", true);
    await settle();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector("img")?.getAttribute("src")).toBe("blob:stripped-placeholder");

    // Once the real image loads, the placeholder blob URL is revoked immediately.
    deferred.resolve("blob:real-sized");
    await settle();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:stripped-placeholder");
    expect(document.querySelector("img")?.getAttribute("src")).toBe("blob:real-sized");
    createSpy.mockRestore();
  });

  it("shows stripped placeholder near viewport even when autoloadImages is false, without fetching full image", async () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stripped-placeholder");
    settings.autoloadImages = false;
    try {
      const stripped = btoa(String.fromCharCode(1, 16, 16, 0));
      render(MessageImage, { props: { message: makeMessage(30, { ...photo, stripped }) } });
      flushSync();

      expect(createSpy).not.toHaveBeenCalled();
      expect(document.querySelector("img")).toBeNull();

      fire("400px", true);
      await settle();
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(document.querySelector("img")?.getAttribute("src")).toBe("blob:stripped-placeholder");
      expect(callsOf("message_image")).toHaveLength(0);

      fire("800px", false);
      await settle();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:stripped-placeholder");
      expect(document.querySelector("img")).toBeNull();
    } finally {
      settings.autoloadImages = true;
      createSpy.mockRestore();
    }
  });
});
