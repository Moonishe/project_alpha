import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import Avatar from "../Avatar.svelte";
import {
  acquireMessageFileUrl,
  acquireSizedAvatar,
  evictUnreferencedAvatars,
  forgetMediaUrls,
  messageImageUrl,
  sizedImageUrl,
} from "../ipc";
import { settings } from "../settings.svelte";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";

let fetchMock: ReturnType<typeof vi.fn>;
let bitmapMock: ReturnType<typeof vi.fn>;

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  resetTauriMock();
  forgetMediaUrls();
  settings.avatars = true;
  fetchMock = vi.fn(async () => ({
    blob: async () => new Blob(["px"], { type: "image/jpeg" }),
  }));
  bitmapMock = vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("createImageBitmap", bitmapMock);
  const realCreateElement = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tagName: string) =>
    tagName === "canvas"
      ? ({
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {} }),
          toBlob: (done: (blob: Blob | null) => void, type: string) =>
            done(new Blob(["px"], { type })),
        } as unknown as HTMLElement)
      : realCreateElement(tagName)) as typeof document.createElement);
});

afterEach(() => {
  cleanup();
  forgetMediaUrls();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("slot-scoped media invalidation and avatar lifecycle", () => {
  it("forgetMediaUrls('B') preserves slot A avatars & progress, revokes late B decode, and reloads visible B avatars", async () => {
    stubCommand("avatar", (args: unknown[]) => {
      const payload = args[0] as { slot: string; photoId: string };
      return `asset://${payload.slot}-${payload.photoId}.jpg`;
    });

    const avatarA = render(Avatar, {
      props: { peerId: 1, photoId: "p1", title: "Alice", size: 42, slot: "A" },
    });
    const avatarB = render(Avatar, {
      props: { peerId: 2, photoId: "p2", title: "Bob", size: 42, slot: "B" },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(avatarA.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-1");
      expect(avatarB.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-2");
    });

    // Also start one file download per slot and attach progress listeners.
    const fileA = deferredInvoke<string>("message_file");
    const fileB = deferredInvoke<string>("message_file");
    const progressA: number[] = [];
    const progressB: number[] = [];
    const flightA = acquireMessageFileUrl(7, 10, (b) => progressA.push(b), "A");
    const flightB = acquireMessageFileUrl(7, 10, (b) => progressB.push(b), "B");
    const fileCalls = callsOf("message_file");
    expect(fileCalls).toHaveLength(2);
    const chanA = (fileCalls[0].args[0] as { onProgress: { onmessage: ((b: number) => void) | null } }).onProgress;
    const chanB = (fileCalls[1].args[0] as { onProgress: { onmessage: ((b: number) => void) | null } }).onProgress;

    // Start an in-flight decode for slot B that will resolve AFTER forgetMediaUrls("B").
    let resolveLateB!: (v: { width: number; height: number; close: ReturnType<typeof vi.fn> }) => void;
    bitmapMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateB = resolve;
        }),
    );
    const lateBPending = acquireSizedAvatar("asset://B-late.jpg", 42, "B");
    await vi.waitFor(() => expect(bitmapMock).toHaveBeenCalledTimes(3));

    const avatarCallsBefore = callsOf("avatar").length;

    // Invalidate ONLY slot B.
    forgetMediaUrls("B");
    await settle();

    // Slot B's mounted blob was revoked; slot A's mounted blob was NOT revoked.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-2");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:mock-1");
    expect(avatarA.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-1");

    // Visible slot B avatar re-requests its URL cleanly; slot A does not.
    const avatarCallsAfter = callsOf("avatar").slice(avatarCallsBefore);
    expect(avatarCallsAfter.some((c) => (c.args[0] as { slot: string }).slot === "B")).toBe(true);
    expect(avatarCallsAfter.some((c) => (c.args[0] as { slot: string }).slot === "A")).toBe(false);

    // Slot A download progress still fires; slot B's invalidated listener is detached.
    chanA.onmessage?.(128);
    chanB.onmessage?.(256);
    expect(progressA).toEqual([128]);
    expect(progressB).toEqual([]);

    // Resolving the late slot B decode revokes its stranded blob and falls back to raw assetUrl.
    // Note: avatarB's reload after forgetMediaUrls("B") already created blob:mock-3, so lateB gets blob:mock-4.
    resolveLateB({ width: 800, height: 600, close: vi.fn() });
    const lateB = await lateBPending;
    expect(lateB.url).toBe("asset://B-late.jpg");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-4");

    lateB.release();
    fileA.resolve("a.mp4");
    fileB.resolve("b.mp4");
    await Promise.all([flightA.promise, flightB.promise]);
    flightA.release();
    flightB.release();
  });

  it("performs 1 controlled retry on Avatar img error without infinite looping", async () => {
    stubCommand("avatar", "asset://broken.jpg");
    // Ensure sizedImageUrl returns raw URL so we test img error retry directly.
    bitmapMock.mockResolvedValue({ width: 32, height: 32, close: vi.fn() });

    const view = render(Avatar, {
      props: { peerId: 3, photoId: "p3", title: "Eve", size: 42, slot: "A" },
    });
    await settle();

    const img1 = view.container.querySelector("img")!;
    expect(img1.getAttribute("src")).toBe("asset://broken.jpg");
    const fetchBefore = fetchMock.mock.calls.length;

    await fireEvent.error(img1);
    await settle();
    expect(fetchMock.mock.calls.length).toBe(fetchBefore + 1);

    const img2 = view.container.querySelector("img")!;
    await fireEvent.error(img2);
    await settle();
    // Second error falls back to initial and does not trigger another retry.
    expect(view.container.querySelector("img")).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(fetchBefore + 1);
  });

  it("caps concurrent image decodes at MAX_CONCURRENT_DECODES = 4", async () => {
    let active = 0;
    let maxActive = 0;
    const waiters: (() => void)[] = [];
    bitmapMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          waiters.push(() => {
            active -= 1;
            resolve({ width: 800, height: 600, close: vi.fn() });
          });
        }),
    );

    const acquires = Array.from({ length: 8 }, (_, i) =>
      acquireSizedAvatar(`asset://img-${i}.jpg`, 42, "A"),
    );
    await vi.waitFor(() => expect(waiters).toHaveLength(4));
    expect(maxActive).toBe(4);

    let settledCount = 0;
    const tracked = acquires.map((p) =>
      p.then((h) => {
        settledCount += 1;
        return h;
      }),
    );
    while (settledCount < acquires.length) {
      const done = waiters.shift();
      if (done) done();
      await Promise.resolve();
    }

    const settled = await Promise.all(tracked);
    expect(maxActive).toBe(4);
    for (const handle of settled) handle.release();
  });
});

describe("acquireMessageFileUrl shared flight and cancellation", () => {
  it("keeps download alive when 1 of 2 consumers releases, cancels only when last consumer releases", async () => {
    const download = deferredInvoke<string>("message_file");
    const p1: number[] = [];
    const p2: number[] = [];

    const first = acquireMessageFileUrl(7, 99, (b) => p1.push(b), "A");
    const second = acquireMessageFileUrl(7, 99, (b) => p2.push(b), "A");

    expect(callsOf("message_file")).toHaveLength(1);
    const chan = (callsOf("message_file")[0].args[0] as {
      onProgress: { onmessage: ((b: number) => void) | null };
    }).onProgress;

    chan.onmessage?.(50);
    expect(p1).toEqual([50]);
    expect(p2).toEqual([50]);

    // Release first consumer (idempotent even if called twice): download stays active.
    first.release();
    first.release();
    expect(callsOf("cancel_download")).toHaveLength(0);

    chan.onmessage?.(120);
    expect(p1).toEqual([50]);
    expect(p2).toEqual([50, 120]);

    // Release last consumer while still in flight: cancels backend download once.
    second.release();
    second.release();
    expect(callsOf("cancel_download")).toHaveLength(1);
    expect(callsOf("cancel_download")[0].args[0]).toEqual({
      slot: "A",
      peerId: 7,
      messageId: 99,
    });

    download.resolve("late.mp4");
    await expect(first.promise).resolves.toBe("late.mp4");
    await expect(second.promise).resolves.toBe("late.mp4");
  });

  it("does not cancel an already-settled download and is immune to imageUrls LRU eviction", async () => {
    const activeDownload = deferredInvoke<string>("message_file");
    const flight = acquireMessageFileUrl(7, 500, undefined, "A");

    // Fill imageUrls past IMAGE_URL_LIMIT (256) with thumbnails.
    stubCommand("message_image", (args: unknown[]) => {
      const p = args[0] as { messageId: number };
      return `asset://thumb-${p.messageId}.jpg`;
    });
    await Promise.all(
      Array.from({ length: 280 }, (_, i) => messageImageUrl(7, 1000 + i, "A")),
    );

    // Re-acquiring the active download still joins the same in-flight entry (no duplicate invoke).
    const second = acquireMessageFileUrl(7, 500, undefined, "A");
    expect(callsOf("message_file")).toHaveLength(1);

    activeDownload.resolve("video.mp4");
    await expect(flight.promise).resolves.toBe("video.mp4");
    await expect(second.promise).resolves.toBe("video.mp4");

    flight.release();
    second.release();
    expect(callsOf("cancel_download")).toHaveLength(0);
  });

  it("deletes the fileProgress entry immediately when acquireMessageFileUrl settles and keeps release() idempotent", async () => {
    const activeDownload = deferredInvoke<string>("message_file");
    const progress: number[] = [];
    const deleteSpy = vi.spyOn(Map.prototype, "delete");
    const flight = acquireMessageFileUrl(7, 777, (b) => progress.push(b), "A");

    activeDownload.resolve("settled.mp4");
    await expect(flight.promise).resolves.toBe("settled.mp4");
    await Promise.resolve();

    expect(deleteSpy).toHaveBeenCalledWith("A:f:7:777");

    deleteSpy.mockClear();
    flight.release();
    expect(deleteSpy).not.toHaveBeenCalledWith("A:f:7:777");

    deleteSpy.mockClear();
    flight.release();
    expect(deleteSpy).not.toHaveBeenCalledWith("A:f:7:777");
  });

  it("preserves image/webp in sizedImageUrl instead of re-encoding WebP stickers as PNG, falling back only when WebP encode fails", async () => {
    fetchMock.mockImplementation(async () => ({
      blob: async () => new Blob(["px"], { type: "image/webp" }),
    }));
    const toBlobTypes: string[] = [];
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) =>
      tagName === "canvas"
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: () => {} }),
            toBlob: (done: (blob: Blob | null) => void, type: string) => {
              toBlobTypes.push(type);
              done(new Blob(["px"], { type }));
            },
          } as unknown as HTMLElement)
        : realCreateElement(tagName)) as typeof document.createElement);

    const url = await sizedImageUrl("asset://sticker.webp", 128);
    expect(url).toBe("blob:mock-1");
    expect(toBlobTypes).toEqual(["image/webp"]);

    // Fallback to image/png when encoder rejects/ignores image/webp (out.type !== mime).
    const fallbackTypes: string[] = [];
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) =>
      tagName === "canvas"
        ? ({
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: () => {} }),
            toBlob: (done: (blob: Blob | null) => void, type: string) => {
              fallbackTypes.push(type);
              done(new Blob(["px"], { type: "image/png" }));
            },
          } as unknown as HTMLElement)
        : realCreateElement(tagName)) as typeof document.createElement);

    const fallbackUrl = await sizedImageUrl("asset://sticker-fallback.webp", 128);
    expect(fallbackUrl).toBe("blob:mock-2");
    expect(fallbackTypes).toEqual(["image/webp", "image/png"]);
  });

  it("evictUnreferencedAvatars frees refs === 0 entries while keeping active refs > 0 avatars", async () => {
    const held = await acquireSizedAvatar("asset://held-avatar.jpg", 42, "A");
    const idle = await acquireSizedAvatar("asset://idle-avatar.jpg", 42, "A");
    idle.release();

    vi.mocked(URL.revokeObjectURL).mockClear();
    const evicted = evictUnreferencedAvatars();
    expect(evicted).toBe(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(idle.url);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(held.url);

    held.release();
    expect(evictUnreferencedAvatars()).toBe(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(held.url);
  });
});
