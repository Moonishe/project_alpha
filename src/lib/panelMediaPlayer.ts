import { decodeTgs } from "./giftAnimation";
import type { PanelFrameCache, PanelFrameSize } from "./panelPlayerPool.svelte";

type PanelSource = { url: string; kind: "tgs" | "webm" | "mp4" };

/** One decoder owned by a pool lease. Async responses never outlive that lease. */
export function startPanelMedia(node: HTMLElement, signal: AbortSignal, load: () => Promise<PanelSource | null>,
  frames: PanelFrameCache, id: string, size: PanelFrameSize): () => void {
  const host = document.createElement("span");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden;display:grid;place-items:center";
  const thumb = node.querySelector<HTMLImageElement>(".picker-thumb");
  let disposed = false;
  let destroyDecoder: (() => void) | undefined;
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener("abort", dispose);
    destroyDecoder?.();
    destroyDecoder = undefined;
    host.remove();
    if (thumb) thumb.style.opacity = "";
  }
  const current = () => !disposed && !signal.aborted;
  function present(frame: HTMLCanvasElement | HTMLVideoElement) {
    if (!current()) return;
    if (thumb) thumb.style.opacity = "0";
    void frames.capture(id, frame, size, signal);
  }
  if (signal.aborted) { dispose(); return dispose; }
  signal.addEventListener("abort", dispose, { once: true });
  void (async () => {
    const source = await load();
    if (!source || !current()) { dispose(); return; }
    node.append(host);
    if (source.kind !== "tgs") {
      const video = document.createElement("video");
      video.muted = video.loop = video.playsInline = true;
      video.disablePictureInPicture = true;
      video.preload = "auto";
      video.style.cssText = "width:100%;height:100%;object-fit:contain";
      destroyDecoder = () => {
        video.onloadeddata = video.onloadedmetadata = video.onerror = null;
        video.pause(); video.removeAttribute("src"); video.load(); video.remove();
      };
      video.onloadedmetadata = () => {
        if (!(video.videoWidth > 0 && video.videoWidth <= 1024 && video.videoHeight > 0 && video.videoHeight <= 1024 &&
          Number.isFinite(video.duration) && video.duration > 0 && video.duration <= 30)) dispose();
      };
      video.onloadeddata = () => { if (current()) { present(video); void video.play().catch(dispose); } };
      video.onerror = dispose;
      host.append(video);
      video.src = source.url;
      return;
    }
    const response = await fetch(source.url, { signal, credentials: "omit" });
    if (!response.ok || !response.body) throw new Error("Missing sticker animation");
    const data = await decodeTgs(response.body, signal);
    const { default: lottie } = await import("lottie-web/build/player/lottie_light_canvas.js");
    if (!current()) return;
    const animation = lottie.loadAnimation({ container: host, renderer: "canvas", animationData: data,
      loop: true, autoplay: false, rendererSettings: { dpr: 1, preserveAspectRatio: "xMidYMid meet" } });
    destroyDecoder = () => animation.destroy();
    animation.addEventListener("error", dispose);
    animation.addEventListener("data_failed", dispose);
    animation.addEventListener("DOMLoaded", () => {
      if (!current()) return;
      animation.goToAndStop(0, true);
      const canvas = host.querySelector("canvas");
      if (!canvas) { dispose(); return; }
      present(canvas);
      animation.play();
    });
  })().catch(dispose);
  return dispose;
}
