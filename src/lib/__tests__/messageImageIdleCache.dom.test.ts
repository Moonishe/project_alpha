vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return {
    ...actual,
    sizedImageUrl: vi.fn(),
  };
});

import { cleanup, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, tick } from "svelte";
import MessageImage, {
  clearPhotoIdleCache,
  evictIdlePhotos,
  getPhotoIdleCacheStats,
} from "../MessageImage.svelte";
import { forgetMediaUrls, sizedImageUrl } from "../ipc";
import { makeMessage } from "../test-setup/fixtures";
import { stubCommand } from "../test-setup/tauri";
import { settings } from "../settings.svelte";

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

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

const photo = { kind: "photo" as const, mediaPath: "photo.jpg", imageW: 800, imageH: 600 };

beforeEach(() => {
  ios.length = 0;
  clearPhotoIdleCache();
  forgetMediaUrls();
  vi.stubGlobal("IntersectionObserver", TestIO);
  settings.autoloadImages = true;
  stubCommand("message_image", (_args: unknown) => {
    const a = _args as { messageId?: number; slot?: string };
    return `asset://photo-${a.slot ?? "0"}-${a.messageId ?? 0}.jpg`;
  });
  vi.mocked(sizedImageUrl).mockReset();
});

afterEach(() => {
  cleanup();
  clearPhotoIdleCache();
  forgetMediaUrls();
  vi.unstubAllGlobals();
});

describe("MessageImage photo idle cache", () => {
  it("reuses cached blob URL on scroll-back after far-release without re-decoding", async () => {
    vi.mocked(sizedImageUrl).mockImplementation(async (_url, _w, _sig, onEncoded) => {
      onEncoded?.(1024);
      return "blob:photo-1";
    });

    const view = render(MessageImage, { props: { message: makeMessage(1, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(view.container.querySelector("img")?.getAttribute("src")).toBe("blob:photo-1"),
    );
    expect(sizedImageUrl).toHaveBeenCalledTimes(1);

    // Far-release parks the blob in the idle cache instead of revoking it.
    fire("400px", false);
    fire("800px", false);
    await settle();
    expect(view.container.querySelector("img")).toBeNull();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:photo-1");
    expect(getPhotoIdleCacheStats()).toMatchObject({ idleEntries: 1, idleBytes: 1024 });

    // Scrolling back in reuses the cached blob without calling sizedImageUrl again.
    fire("800px", true);
    fire("400px", true);
    await vi.waitFor(() =>
      expect(view.container.querySelector("img")?.getAttribute("src")).toBe("blob:photo-1"),
    );
    expect(sizedImageUrl).toHaveBeenCalledTimes(1);
    expect(getPhotoIdleCacheStats()).toMatchObject({ idleEntries: 0, idleBytes: 0 });
  });

  it("isolates cached photos across account slots and revokes on slot clear or lock", async () => {
    let seq = 0;
    vi.mocked(sizedImageUrl).mockImplementation(async (_url, _w, _sig, onEncoded) => {
      onEncoded?.(2048);
      return `blob:slot-${++seq}`;
    });

    const viewA = render(MessageImage, { props: { message: makeMessage(2, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(viewA.container.querySelector("img")?.getAttribute("src")).toBe("blob:slot-1"),
    );
    fire("400px", false);
    fire("800px", false);
    await settle();
    viewA.unmount();

    // Mounting the same message id in slot-b must not hit slot-a's cache.
    const viewB = render(MessageImage, { props: { message: makeMessage(2, photo), slot: "slot-b" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(viewB.container.querySelector("img")?.getAttribute("src")).toBe("blob:slot-2"),
    );
    expect(sizedImageUrl).toHaveBeenCalledTimes(2);

    // Clearing slot-a revokes slot-a's idle blob while keeping slot-b active.
    forgetMediaUrls("slot-a");
    await settle();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:slot-1");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:slot-2");

    // Global lock/clear revokes slot-b once released (and clears the cache).
    viewB.unmount();
    forgetMediaUrls();
    await settle();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:slot-2");
    expect(getPhotoIdleCacheStats().totalEntries).toBe(0);
  });

  it("refcounts concurrent holders and enforces strict byte budget via LRU eviction", async () => {
    let seq = 0;
    const bytesByCall = [1000, 3 * 1024 * 1024, 2 * 1024 * 1024];
    vi.mocked(sizedImageUrl).mockImplementation(async (_url, _w, _sig, onEncoded) => {
      const bytes = bytesByCall[seq] ?? 1000;
      onEncoded?.(bytes);
      return `blob:sized-${++seq}`;
    });

    // Two concurrent holders for message 3 share one entry with refcount = 2.
    const v1 = render(MessageImage, { props: { message: makeMessage(3, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(v1.container.querySelector("img")?.getAttribute("src")).toBe("blob:sized-1"),
    );

    const v2 = render(MessageImage, { props: { message: makeMessage(3, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(v2.container.querySelector("img")?.getAttribute("src")).toBe("blob:sized-1"),
    );
    expect(sizedImageUrl).toHaveBeenCalledTimes(1);

    v1.unmount();
    await settle();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(getPhotoIdleCacheStats().idleEntries).toBe(0);

    v2.unmount();
    await settle();
    expect(getPhotoIdleCacheStats()).toMatchObject({ idleEntries: 1, idleBytes: 1000 });

    // Now push 3 MiB + 2 MiB (> 4 MiB maxBytes) into idle cache; oldest must be evicted & revoked.
    const v10 = render(MessageImage, { props: { message: makeMessage(10, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(v10.container.querySelector("img")?.getAttribute("src")).toBe("blob:sized-2"),
    );
    v10.unmount();
    await settle();

    const v11 = render(MessageImage, { props: { message: makeMessage(11, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() =>
      expect(v11.container.querySelector("img")?.getAttribute("src")).toBe("blob:sized-3"),
    );
    v11.unmount();
    await settle();

    const stats = getPhotoIdleCacheStats();
    expect(stats.idleBytes).toBeLessThanOrEqual(stats.maxBytes);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sized-1");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sized-2");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:sized-3");
  });

  it("evictIdlePhotos revokes unreferenced blobs while preserving mounted photos", async () => {
    let seq = 0;
    vi.mocked(sizedImageUrl).mockImplementation(async (_url, _w, _sig, onEncoded) => {
      onEncoded?.(2048);
      return `blob:evict-${++seq}`;
    });

    const mounted = render(MessageImage, { props: { message: makeMessage(21, photo), slot: "slot-a" } });
    const idleView = render(MessageImage, { props: { message: makeMessage(22, photo), slot: "slot-a" } });
    flushSync();
    fire("400px", true);
    await vi.waitFor(() => {
      expect(mounted.container.querySelector("img")?.getAttribute("src")).toBe("blob:evict-1");
      expect(idleView.container.querySelector("img")?.getAttribute("src")).toBe("blob:evict-2");
    });

    idleView.unmount();
    await settle();
    expect(evictIdlePhotos()).toBe(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:evict-2");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:evict-1");
    expect(getPhotoIdleCacheStats().idleEntries).toBe(0);
    expect(getPhotoIdleCacheStats().totalEntries).toBe(1);

    mounted.unmount();
    await settle();
  });
});
