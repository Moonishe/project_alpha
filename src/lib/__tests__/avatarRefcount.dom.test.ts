import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import Avatar from "../Avatar.svelte";
import { acquireSizedAvatar, forgetMediaUrls } from "../ipc";
import { stubCommand } from "../test-setup/tauri";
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

  it("revokes a blob forgotten mid-decode and decodes afresh on the next acquire", async () => {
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

    // The stranded blob may not be reused: it is revoked exactly once and the
    // waiting holder falls back to the never-revoked asset URL.
    expect(held.url).toBe("asset://slow.jpg");
    expect(close).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");

    // A later acquire starts a new decode instead of resurrecting the entry.
    bitmapMock.mockImplementation(async () => ({ width: 800, height: 600, close: vi.fn() }));
    const again = await acquireSizedAvatar("asset://slow.jpg", 42);
    expect(again.url).toBe("blob:mock-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);

    held.release();
    again.release();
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
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-1");

    first.release();
    second.release();
  });
});
