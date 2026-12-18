import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import Avatar from "../Avatar.svelte";
import CustomEmoji from "../CustomEmoji.svelte";
import {
  acquireMessageFileUrl,
  acquireSizedAvatar,
  evictUnreferencedAvatars,
  forgetMediaUrls,
  invalidateMessageMedia,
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
  it("reloads only the affected visible emoji and ignores its pre-clear response", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const stale = deferredInvoke<string>("custom_emoji");
    stubCommand("custom_emoji", () => "asset://current.webp");
    const emoji = render(CustomEmoji, { props: { id: "123", slot: "B" } });
    await settle();
    expect(callsOf("custom_emoji")).toHaveLength(1);
    forgetMediaUrls("A");
    await settle();
    expect(callsOf("custom_emoji")).toHaveLength(1);
    forgetMediaUrls("B");
    await settle();
    stale.resolve("asset://stale.webp");
    await settle();
    expect(callsOf("custom_emoji")).toHaveLength(2);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["asset://current.webp"]);
    const firstUrl = emoji.container.querySelector("img")?.getAttribute("src");
    expect(firstUrl).toMatch(/^blob:/);
    forgetMediaUrls("B");
    await settle();
    expect(callsOf("custom_emoji")).toHaveLength(3);
    const nextUrl = emoji.container.querySelector("img")?.getAttribute("src");
    expect(nextUrl).toMatch(/^blob:/);
    expect(nextUrl).not.toBe(firstUrl);
  });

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

    // The obsolete decode closes its bitmap before encoding. B has reloaded once.
    const close = vi.fn();
    resolveLateB({ width: 800, height: 600, close });
    const lateB = await lateBPending;
    await settle();
    expect(lateB.url).toBe("asset://B-late.jpg");
    expect(close).toHaveBeenCalledTimes(1);
    expect(avatarB.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-3");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(3);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);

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
      onProgress: { id: number; onmessage: ((b: number) => void) | null };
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
      channelId: chan.id,
    });

    download.resolve("late.mp4");
    await expect(first.promise).resolves.toBe("late.mp4");
    await expect(second.promise).resolves.toBe("late.mp4");
  });

  it("publishes the URL in the same turn that handles the backend reply", async () => {
    const download = deferredInvoke<string>("message_file");
    const first = acquireMessageFileUrl(7, 42, undefined, "A");
    download.resolve("first.mp4");
    // Another viewer can mount immediately after the IPC promise resolves.
    await Promise.resolve();
    first.release();
    const second = acquireMessageFileUrl(7, 42, undefined, "A");
    expect(callsOf("cancel_download")).toHaveLength(0);
    expect(callsOf("message_file")).toHaveLength(1);
    await expect(second.promise).resolves.toBe("first.mp4");
    second.release();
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

  it.each([true, false])("withdraws the correct manual and automatic channels (auto first %s)", async (auto) => {
    const a = deferredInvoke<string>("message_file");
    const b = deferredInvoke<string>("message_file");
    const first = acquireMessageFileUrl(7, 300, undefined, "A", auto);
    const last = acquireMessageFileUrl(7, 300, undefined, "A", !auto);
    const ids = callsOf("message_file").map((c) => (c.args[0] as { onProgress: { id: number } }).onProgress.id);
    expect(ids).toEqual([expect.any(Number), expect.any(Number)]);
    expect(ids[0]).not.toBe(ids[1]);
    first.release();
    expect(callsOf("cancel_download")).toHaveLength(1);
    last.release();
    last.release();
    expect(callsOf("cancel_download").map((c) => c.args[0])).toEqual(
      ids.map((channelId) => ({ slot: "A", peerId: 7, messageId: 300, channelId })),
    );
    a.resolve("first.png");
    b.resolve("last.png");
    await Promise.all([first.promise, last.promise]);
  });

  it("releases every reopened viewer while the same inline file is still loading", async () => {
    const background = deferredInvoke<string>("message_file");
    const inline = acquireMessageFileUrl(7, 301, undefined, "A", true);
    const pending = [];
    for (let i = 0; i < 6; i++) {
      const request = deferredInvoke<string>("message_file");
      const viewer = acquireMessageFileUrl(7, 301, undefined, "A");
      viewer.release();
      viewer.release();
      pending.push({ request, viewer });
    }
    const ids = callsOf("message_file").map((c) => (c.args[0] as { onProgress: { id: number } }).onProgress.id);
    expect(new Set(ids).size).toBe(7);
    const cancelled = () => callsOf("cancel_download").map((c) => (c.args[0] as { channelId: number }).channelId);
    expect(cancelled()).toEqual(ids.slice(1));
    inline.release();
    expect(cancelled()).toEqual([...ids.slice(1), ids[0]]);
    for (const { request } of pending) request.resolve("viewer.png");
    background.resolve("inline.png");
    await Promise.all([inline.promise, ...pending.map(({ viewer }) => viewer.promise)]);
  });

  it.each(["message", "slot"])("releases only the detached channel after %s invalidation", async (scope) => {
    const firstFile = deferredInvoke<string>("message_file");
    const reopenedFile = deferredInvoke<string>("message_file");
    const updates = vi.fn();
    const first = acquireMessageFileUrl(7, 305, updates, "A");
    const second = acquireMessageFileUrl(7, 305, undefined, "A");
    if (scope === "message") invalidateMessageMedia(7, 305, "A");
    else forgetMediaUrls("A");
    const fresh = acquireMessageFileUrl(7, 305, updates, "A");
    const [stale, current] = callsOf("message_file").map((call) =>
      (call.args[0] as { onProgress: { id: number; onmessage(bytes: number): void } }).onProgress,
    );
    stale.onmessage(10);
    first.release();
    expect(updates).not.toHaveBeenCalled();
    expect(callsOf("cancel_download")).toHaveLength(0);
    second.release();
    second.release();
    expect(callsOf("cancel_download").map((call) => call.args[0])).toEqual([
      { slot: "A", peerId: 7, messageId: 305, channelId: stale.id },
    ]);
    firstFile.resolve("old.mp4");
    await first.promise;
    current.onmessage(20);
    expect(updates.mock.calls).toEqual([[20]]);
    reopenedFile.resolve("current.mp4");
    await expect(fresh.promise).resolves.toBe("current.mp4");
    fresh.release();
    expect(callsOf("cancel_download")).toHaveLength(1);
  });

  it("retries a close that raced registration once, without cancelling the reopened channel", async () => {
    vi.useFakeTimers();
    try {
      stubCommand("cancel_download", false);
      const oldFile = deferredInvoke<string>("message_file");
      const freshFile = deferredInvoke<string>("message_file");
      const old = acquireMessageFileUrl(7, 303, undefined, "A");
      old.release();
      const fresh = acquireMessageFileUrl(7, 303, undefined, "A");
      const [original, replacement] = callsOf("message_file").map((call) =>
        (call.args[0] as { onProgress: { id: number } }).onProgress.id,
      );
      expect(original).not.toBe(replacement);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(callsOf("cancel_download").map((call) => call.args[0])).toEqual(
        [original, original].map((channelId) => ({ slot: "A", peerId: 7, messageId: 303, channelId })),
      );
      oldFile.resolve("stale.mp4");
      freshFile.resolve("fresh.mp4");
      await Promise.all([old.promise, fresh.promise]);
      fresh.release();
      expect(callsOf("cancel_download")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["success", "failure"])("skips a missed cancel retry after %s", async (outcome) => {
    vi.useFakeTimers();
    try {
      stubCommand("cancel_download", false);
      const request = deferredInvoke<string>("message_file");
      const file = acquireMessageFileUrl(7, 304, undefined, "A");
      file.release();
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "success") request.resolve("cached.mp4");
      else request.reject(new Error("closed"));
      await Promise.allSettled([file.promise]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(callsOf("cancel_download")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["success", "failure"])("ignores late %s and progress from a replaced download", async (result) => {
    const oldFile = deferredInvoke<string>("message_file");
    const file = deferredInvoke<string>("message_file");
    const oldProgress = vi.fn();
    const progress = vi.fn();
    const old = acquireMessageFileUrl(7, 300, oldProgress, "A");
    invalidateMessageMedia(7, 300, "A");
    const fresh = acquireMessageFileUrl(7, 300, progress, "A");
    const [stale, active] = callsOf("message_file").map((call) =>
      (call.args[0] as { onProgress: { onmessage(bytes: number): void } }).onProgress,
    );
    stale.onmessage(10);
    active.onmessage(20);
    if (result === "success") {
      oldFile.resolve("stale.png");
      await expect(old.promise).resolves.toBe("stale.png");
    } else {
      oldFile.reject(new Error("old"));
      await expect(old.promise).rejects.toThrow("old");
    }
    old.release();
    const shared = acquireMessageFileUrl(7, 300, progress, "A");
    active.onmessage(30);
    fresh.release();
    active.onmessage(40);
    expect(oldProgress).not.toHaveBeenCalled();
    expect(progress.mock.calls).toEqual([[20], [30], [30], [40]]);
    expect(callsOf("cancel_download")).toHaveLength(0);
    file.resolve("latest.png");
    await expect(shared.promise).resolves.toBe("latest.png");
    await expect(acquireMessageFileUrl(7, 300, undefined, "A").promise).resolves.toBe("latest.png");
    shared.release();
    expect(callsOf("message_file")).toHaveLength(2);
  });

  it("drops a settled file transfer immediately and keeps release() idempotent", async () => {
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
