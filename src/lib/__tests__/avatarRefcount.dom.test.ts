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
    // first; its live reference pins it and an unreferenced entry goes.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(held.url);
    expect(fetchMock).toHaveBeenCalledTimes(129);
    held.release();
  });
});