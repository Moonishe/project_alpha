import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

// sizedImageUrl is the async boundary under test: it re-encodes the photo and
// resolves with a NEW blob URL the component owns. Everything else in ipc
// stays real so the load chain (messageImageUrl -> sizedImageUrl) is exercised
// end to end; only the re-encode's timing is controlled.
vi.mock("../ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ipc")>();
  return { ...actual, sizedImageUrl: vi.fn() };
});

import { render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import MessageImage from "../MessageImage.svelte";
import { sizedImageUrl } from "../ipc";
import { makeMessage } from "../test-setup/fixtures";
import { stubCommand } from "../test-setup/tauri";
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

beforeEach(() => {
  ios.length = 0;
  vi.stubGlobal("IntersectionObserver", TestIO);
  settings.autoloadImages = true;
  stubCommand("message_image", () => "asset://photo.jpg");
  vi.mocked(sizedImageUrl).mockReset();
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
