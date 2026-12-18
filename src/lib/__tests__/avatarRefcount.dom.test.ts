import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import Avatar from "../Avatar.svelte";
import { acquireSizedAvatar, forgetMediaUrls } from "../ipc";
import { callsOf, stubCommand } from "../test-setup/tauri";
import { settings } from "../settings.svelte";

// The real ipc chain is exercised (avatarUrl -> acquireSizedAvatar ->
// sizedImageUrl); only the browser image APIs are stubbed so a re-encode
// yields a controllable blob: URL from the setup's mock.
let fetchMock: ReturnType<typeof vi.fn>;
let bitmapMock: ReturnType<typeof vi.fn>;

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  forgetMediaUrls();
  settings.avatars = true;
  stubCommand("avatar", "asset://avatar.jpg");
  fetchMock = vi.fn(async () => ({
    blob: async () => new Blob(["px"], { type: "image/jpeg" }),
  }));
  bitmapMock = vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("createImageBitmap", bitmapMock);
  // happy-dom's canvas has no 2D context: give sizedImageUrl a canvas that
  // re-encodes synchronously, so the chain settles under the test's control.
  const realCreateElement = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((
    tagName: string,
  ) =>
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
  forgetMediaUrls();
  vi.unstubAllGlobals();
});

describe("shared sized avatars", () => {
  it("defers a hidden avatar without decoding a loaded one again on window restore", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    try {
      const view = render(Avatar, { props: { peerId: 7, photoId: "photo-1", title: "Ann", size: 42 } });
      await settle();
      expect.soft(callsOf("avatar")).toHaveLength(0);
      expect.soft(bitmapMock).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
      const img = view.container.querySelector("img");
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(view.container.querySelector("img")).toBe(img);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(bitmapMock).toHaveBeenCalledTimes(1);
    } finally {
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });

  it("ignores an error from an old image after changing the account", async () => {
    const props = { peerId: 7, photoId: "photo-1", title: "Ann", size: 42, slot: "slot-a" };
    const view = render(Avatar, { props });
    const img = () => view.container.querySelector("img");
    await vi.waitFor(() => expect(img()).not.toBeNull());
    const old = img()!;
    await view.rerender({ ...props, slot: "slot-b" });
    await vi.waitFor(() => expect(img()?.getAttribute("src")).toBe("blob:mock-2"));
    expect(old.isConnected).toBe(false);
    old.dispatchEvent(new Event("error"));
    await settle();
    expect(img()?.getAttribute("src")).toBe("blob:mock-2");
    expect(bitmapMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a shared blob alive until the last mounted Avatar releases it", async () => {
    const props = { peerId: 7, photoId: "photo-1", title: "Ann", size: 42 };
    const first = render(Avatar, { props });
    const second = render(Avatar, { props });
    flushSync();

    const firstImg = () => first.container.querySelector("img");
    const secondImg = () => second.container.querySelector("img");
    await vi.waitFor(() => {
      expect(firstImg()?.getAttribute("src")).toBe("blob:mock-1");
      expect(secondImg()?.getAttribute("src")).toBe("blob:mock-1");
    });
    // One fetch and one decode for both Avatars: the blob is shared.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bitmapMock).toHaveBeenCalledTimes(1);

    // Scrolling the dialog row out must not blank the avatar still in the
    // chat header: the unmounted Avatar only drops its reference.
    first.unmount();
    flushSync();
    await settle();

    expect(secondImg()?.getAttribute("src")).toBe("blob:mock-1");
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    second.unmount();
    flushSync();
    await settle();

    // refs reached zero, but the entry stays cached for scrolling back; only
    // an LRU eviction or an explicit cache wipe revokes it.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    forgetMediaUrls();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");
  });

  it("reuses the cached blob when an avatar remounts after scrolling away", async () => {
    const props = { peerId: 8, photoId: "photo-2", title: "Bob", size: 42 };
    const first = render(Avatar, { props });
    flushSync();
    await vi.waitFor(() => {
      expect(first.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-1");
    });
    first.unmount();
    flushSync();
    await settle();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    const again = render(Avatar, { props });
    flushSync();
    await vi.waitFor(() => {
      expect(again.container.querySelector("img")?.getAttribute("src")).toBe("blob:mock-1");
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bitmapMock).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it("limits idle blob bytes across accounts without charging mounted or re-acquired images", async () => {
    const mib = 1024 * 1024;
    const size = vi.spyOn(Blob.prototype, "size", "get").mockReturnValue(4 * mib);
    try {
      const acquire = (id: string, slot: string) => acquireSizedAvatar("asset://" + id, 42, slot);
      const first = await acquire("first", "A");
      first.release();
      const second = await acquire("second", "B");
      second.release();
      const pinned = await acquire("first", "A");
      expect(pinned.url).toBe(first.url);
      (await acquire("third", "B")).release();
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      pinned.release();
      pinned.release();
      expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(second.url);
      forgetMediaUrls("A");
      (await acquire("fourth", "B")).release();
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
      size.mockReturnValue(9 * mib);
      const huge = await acquire("huge", "B");
      huge.release();
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
      expect(URL.revokeObjectURL).toHaveBeenLastCalledWith(huge.url);
    } finally {
      size.mockRestore();
    }
  });

  it("trims a burst of pinned images without scanning the whole cache for each release", async () => {
    const iter = vi.spyOn(Map.prototype, Symbol.iterator);
    try {
      const held = await Promise.all(Array.from({ length: 256 }, (_, i) =>
        acquireSizedAvatar("asset://burst-" + i, 42, "A")));
      expect(URL.revokeObjectURL).not.toHaveBeenCalled();
      for (const image of held.slice(128)) image.release();
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(128);
      const scans = iter.mock.contexts.filter((cache) => cache instanceof Map && cache.has("A|asset://burst-0|42"));
      expect(scans.length).toBeLessThanOrEqual(1);
      for (const image of held.slice(0, 128)) image.release();
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(128);
    } finally {
      iter.mockRestore();
    }
  });

  it("never evicts a referenced entry once the LRU limit is crossed", async () => {
    const held = await acquireSizedAvatar("asset://held.jpg", 42);
    expect(held.url).toBe("blob:mock-1");

    for (let i = 0; i < 128; i += 1) {
      const extra = await acquireSizedAvatar(`asset://filler-${i}.jpg`, 42);
      extra.release();
    }

    // The held entry is the oldest, so a plain LRU would have evicted it
    // first; its live reference pins it and the oldest UNREFERENCED filler
    // (the first one, blob:mock-2) is the entry that actually went.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-2");
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(held.url);
    expect(fetchMock).toHaveBeenCalledTimes(129);

    held.release();
    // With the reference dropped the same entry is now evictable: the next
    // acquire over the limit releases it (and only it) as the oldest.
    const later = await acquireSizedAvatar("asset://later.jpg", 42);
    later.release();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(held.url);
  });

  it("skips encoding a bitmap forgotten mid-decode and decodes afresh on the next acquire", async () => {
    let resolveBitmap!: (value: {
      width: number;
      height: number;
      close: ReturnType<typeof vi.fn>;
    }) => void;
    bitmapMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBitmap = resolve;
        }),
    );

    const pending = acquireSizedAvatar("asset://slow.jpg", 42);
    await vi.waitFor(() => expect(bitmapMock).toHaveBeenCalledTimes(1));

    // Account switch clears the cache while the decode is still in flight.
    forgetMediaUrls();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    const close = vi.fn();
    resolveBitmap({ width: 800, height: 600, close });
    const held = await pending;

    expect(held.url).toBe("asset://slow.jpg");
    expect(close).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    bitmapMock.mockImplementation(async () => ({ width: 800, height: 600, close: vi.fn() }));
    const again = await acquireSizedAvatar("asset://slow.jpg", 42);
    expect(again.url).toBe("blob:mock-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    held.release();
    again.release();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it("revokes exactly once if invalidation races the final blob URL", async () => {
    vi.mocked(URL.createObjectURL).mockImplementationOnce(() => {
      forgetMediaUrls();
      return "blob:late";
    });
    const held = await acquireSizedAvatar("asset://late.jpg", 42);
    expect(held.url).toBe("asset://late.jpg");
    held.release();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:late");
  });

  it("removes abandoned requests even while all four decoders are busy", async () => {
    const bitmap = { width: 800, height: 600, close: vi.fn() };
    const unblock: Array<() => void> = [];
    bitmapMock.mockImplementation(() => new Promise((resolve) => unblock.push(() => resolve(bitmap))));
    const busy = Array.from({ length: 4 }, (_, i) => acquireSizedAvatar(
      "asset://busy-" + i, 42,
    ));
    await vi.waitFor(() => expect(unblock).toHaveLength(4));
    try {
      const abandoned = Array.from({ length: 150 }, (_, i) => {
        const controller = new AbortController();
        const pending = acquireSizedAvatar("asset://old-" + i, 42, "A", controller.signal);
        controller.abort();
        return pending;
      });
      const handles = await Promise.all(abandoned);
      handles.forEach((handle, i) => {
        expect(handle.url).toBe("asset://old-" + i);
        handle.release();
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(bitmapMock).toHaveBeenCalledTimes(4);
    } finally {
      bitmapMock.mockResolvedValue(bitmap);
      unblock.forEach((done) => done());
      (await Promise.all(busy)).forEach((handle) => handle.release());
    }
    const fresh = await acquireSizedAvatar("asset://old-73", 42, "A");
    expect(fresh.url).toBe("blob:mock-5");
    expect(fetchMock).toHaveBeenCalledTimes(5);
    fresh.release();
  });

  it("cancels the underlying fetch only when the last subscriber has left", async () => {
    const a = new AbortController();
    const b = new AbortController();
    const url = "asset://shared-pending.jpg";
    fetchMock.mockImplementationOnce((_, { signal }: RequestInit) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    }));
    const first = acquireSizedAvatar(url, 42, "A", a.signal);
    const second = acquireSizedAvatar(url, 42, "A", b.signal);
    const fetchSignal = fetchMock.mock.calls[0][1].signal;
    a.abort();
    expect(fetchSignal.aborted).toBe(false);
    b.abort();
    expect(fetchSignal.aborted).toBe(true);
    const fresh = await acquireSizedAvatar(url, 42, "A");
    for (const handle of await Promise.all([first, second])) {
      expect(handle.url).toBe(url);
      handle.release();
    }
    expect(fresh.url).toBe("blob:mock-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bitmapMock).toHaveBeenCalledTimes(1);
    fresh.release();
  });

  it("treats a double release as one drop and keeps another holder pinned", async () => {
    const first = await acquireSizedAvatar("asset://shared.jpg", 42);
    const second = await acquireSizedAvatar("asset://shared.jpg", 42);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.url).toBe(first.url);

    // The handle is idempotent: two cleanups from one holder must not underflow
    // the shared refcount (which would make the blob evictable while mounted).
    first.release();
    first.release();

    for (let i = 0; i < 128; i += 1) {
      const filler = await acquireSizedAvatar(`asset://filler-${i}.jpg`, 42);
      filler.release();
    }

    // Only an unreferenced filler was evicted; the shared entry stays pinned by
    // the second holder even though it is the oldest.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(second.url);

    second.release();
    const late = await acquireSizedAvatar("asset://after.jpg", 42);
    late.release();
    // The last reference is gone, so the next acquire over the limit evicts it
    // once — no underflow, no leaked blob.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(second.url);
  });

  it("hands a second caller joining an in-flight acquire the assetUrl if forgetMediaUrls() runs before resolution", async () => {
    let resolveBitmap!: (value: {
      width: number;
      height: number;
      close: ReturnType<typeof vi.fn>;
    }) => void;
    bitmapMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBitmap = resolve;
        }),
    );

    const firstPending = acquireSizedAvatar("asset://slow-shared.jpg", 42);
    await vi.waitFor(() => expect(bitmapMock).toHaveBeenCalledTimes(1));

    const secondPending = acquireSizedAvatar("asset://slow-shared.jpg", 42);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    forgetMediaUrls();

    const close = vi.fn();
    resolveBitmap({ width: 800, height: 600, close });

    const [first, second] = await Promise.all([firstPending, secondPending]);
    expect(first.url).toBe("asset://slow-shared.jpg");
    expect(second.url).toBe("asset://slow-shared.jpg");
    expect(close).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    first.release();
    second.release();
  });
});
