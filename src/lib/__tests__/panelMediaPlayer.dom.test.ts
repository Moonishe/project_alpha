import { afterEach, describe, expect, it, vi } from "vitest";
import { startPanelMedia } from "../panelMediaPlayer";
import type { PanelFrameCache } from "../panelPlayerPool.svelte";

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function tile() {
  const node = document.createElement("button");
  node.innerHTML = '<img class="picker-thumb" src="https://example.test/thumb.webp">';
  document.body.append(node);
  return node;
}
const frames = () => ({ capture: vi.fn().mockResolvedValue(undefined) } as unknown as PanelFrameCache);

describe("panel decoder leases", () => {
  it("ignores a download response after the tile loses its lease", async () => {
    const node = tile();
    const controller = new AbortController();
    let finish!: (value: { url: string; kind: "mp4" }) => void;
    const load = () => new Promise<{ url: string; kind: "mp4" }>((resolve) => { finish = resolve; });
    startPanelMedia(node, controller.signal, load, frames(), "gif:1", 96);
    controller.abort();
    finish({ url: "asset://gif.mp4", kind: "mp4" });
    await flush();
    expect(node.querySelector("video")).toBeNull();
    expect(node.querySelector("span")).toBeNull();
    expect(node.querySelector("img")!.style.opacity).toBe("");
  });

  it("pauses and unloads a live decoder when closing or scrolling away", async () => {
    const node = tile();
    const controller = new AbortController();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const unload = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    startPanelMedia(node, controller.signal, async () => ({ url: "asset://gif.mp4", kind: "mp4" }), frames(), "gif:1", 96);
    await flush();
    const video = node.querySelector("video")!;
    expect(video.muted && video.loop).toBe(true);
    expect(video.getAttribute("src")).toBe("asset://gif.mp4");
    controller.abort();
    expect(pause).toHaveBeenCalledOnce();
    expect(unload).toHaveBeenCalledOnce();
    expect(video.getAttribute("src")).toBeNull();
    expect(node.querySelector("video")).toBeNull();
  });
});
