import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  channels: [] as { onmessage: ((bytes: number) => void) | null }[],
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class {
    onmessage: ((bytes: number) => void) | null = null;
    constructor() {
      tauri.channels.push(this);
    }
  },
}));

import {
  avatarUrl,
  forgetMediaUrls,
  forgetFailedViewerSource,
  messageImageUrl,
  invalidateEvictedMessageMedia,
  messageFileUrl,
  pickerMediaThumbUrl,
} from "./ipc";
import {
  beginMessageCacheEviction,
  clearEvictedMediaCache,
  messageCacheState,
} from "./messageMediaCache.svelte";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.channels.length = 0;
  forgetMediaUrls();
});

describe("media cache generations", () => {
  it("decoder failure evicts only that message, slot, kind and exact request", async () => {
    tauri.invoke.mockResolvedValue("same-asset");
    const a = messageImageUrl(7, 9, "111");
    const b = messageImageUrl(7, 9, "222");
    const neighbor = messageImageUrl(8, 9, "111");
    await Promise.all([a, b, neighbor]);
    forgetFailedViewerSource(7, 9, "111", "file", a);
    expect(messageImageUrl(7, 9, "111")).toBe(a);
    forgetFailedViewerSource(7, 9, "111", "image", a);
    const fresh = messageImageUrl(7, 9, "111");
    await fresh;
    expect(fresh).not.toBe(a);
    forgetFailedViewerSource(7, 9, "111", "image", a);
    expect(messageImageUrl(7, 9, "111")).toBe(fresh);
    expect(messageImageUrl(7, 9, "222")).toBe(b);
    expect(messageImageUrl(8, 9, "111")).toBe(neighbor);
    expect(tauri.invoke).toHaveBeenCalledTimes(4);
  });

  it("an old failure cannot evict the replacement promise after forgetMediaUrls", async () => {
    const old = deferred<string>();
    tauri.invoke
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValueOnce("new.jpg");

    const oldUrl = avatarUrl(7, "photo", "111");
    forgetMediaUrls();
    const newUrl = avatarUrl(7, "photo", "111");
    old.reject(new Error("old download failed"));

    await expect(oldUrl).rejects.toThrow("old download failed");
    await expect(newUrl).resolves.toBe("new.jpg");
    await expect(avatarUrl(7, "photo", "111")).resolves.toBe("new.jpg");
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
  });

  it("an old download channel cannot notify listeners registered after forgetMediaUrls", async () => {
    const old = deferred<string>();
    const fresh = deferred<string>();
    tauri.invoke
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => fresh.promise);
    const oldBytes: number[] = [];
    const freshBytes: number[] = [];

    const oldUrl = messageFileUrl(7, 9, (bytes) => oldBytes.push(bytes), "111");
    forgetMediaUrls();
    const freshUrl = messageFileUrl(7, 9, (bytes) => freshBytes.push(bytes), "111");
    expect(tauri.channels).toHaveLength(2);

    tauri.channels[0].onmessage?.(10);
    expect(freshBytes).toEqual([]);
    tauri.channels[1].onmessage?.(20);
    expect(freshBytes).toEqual([20]);

    old.resolve("old.mp4");
    fresh.resolve("fresh.mp4");
    await expect(oldUrl).resolves.toBe("old.mp4");
    await expect(freshUrl).resolves.toBe("fresh.mp4");
    expect(oldBytes).toEqual([]);
  });

  it("an old pickerMediaThumbUrl failure cannot evict a newer replacement promise", async () => {
    const old = deferred<string | null>();
    tauri.invoke
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValueOnce("new-thumb.webp");

    const oldThumb = pickerMediaThumbUrl("42", "111");
    forgetMediaUrls("111");
    const newThumb = pickerMediaThumbUrl("42", "111");

    old.reject(new Error("old thumb failed"));
    await expect(oldThumb).resolves.toBeNull();
    await expect(newThumb).resolves.toBe("new-thumb.webp");
    await expect(pickerMediaThumbUrl("42", "111")).resolves.toBe("new-thumb.webp");
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
  });

  it("forgetMediaUrls preserves manual per-message cache evictions across account switches", () => {
    clearEvictedMediaCache();
    const finishA = beginMessageCacheEviction("slot-a", 10, [100]);
    const finishB = beginMessageCacheEviction("slot-b", 20, [200]);
    finishA?.([100]);
    finishB?.([200]);

    forgetMediaUrls();
    forgetMediaUrls("slot-a");
    expect(messageCacheState("slot-a", 10, 100)).toBe("evicted");
    expect(messageCacheState("slot-b", 20, 200)).toBe("evicted");

    clearEvictedMediaCache("slot-a");
    expect(messageCacheState("slot-a", 10, 100)).toBeNull();
    expect(messageCacheState("slot-b", 20, 200)).toBe("evicted");
    clearEvictedMediaCache();
  });

  it("invalidateEvictedMessageMedia prevents an in-flight auto download from repopulating imageUrls", async () => {
    const autoDeferred = deferred<string>();
    tauri.invoke
      .mockImplementationOnce(() => autoDeferred.promise)
      .mockResolvedValueOnce("fresh-manual.mp4");

    const autoReq = messageFileUrl(7, 42, undefined, "111", true);
    invalidateEvictedMessageMedia(7, 42, "111");
    autoDeferred.resolve("stale-auto.mp4");
    await expect(autoReq).resolves.toBe("stale-auto.mp4");

    // Because `:auto` flight was invalidated, a subsequent manual request must fetch fresh media.
    await expect(messageFileUrl(7, 42, undefined, "111", false)).resolves.toBe("fresh-manual.mp4");
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
  });
});
