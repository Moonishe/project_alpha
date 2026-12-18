import { overlayAboveDrawerOpen } from "./overlay";

/** Stop output in the page and in any native surface owned by this specific element. */
export function stopVideo(video: HTMLVideoElement | null | undefined): void {
  if (!video) return;
  video.autoplay = false;
  video.pause();
  const doc = video.ownerDocument;
  if (doc.pictureInPictureElement === video) void doc.exitPictureInPicture?.().catch(() => {});
  if (doc.fullscreenElement === video) void doc.exitFullscreen?.().catch(() => {});
}

/** A newer dialog keeps ownership of keyboard and clipboard input. */
export function mediaInputBlocked(root?: HTMLElement): boolean {
  return Array.from(document.querySelectorAll('[role="alertdialog"]')).some(
    (dialog) => !dialog.closest("[inert], [hidden]"),
  ) || overlayAboveDrawerOpen(root);
}

/** Native video fullscreen consumes its first Escape without closing the app viewer. */
export function mediaKeyBlocked(event: KeyboardEvent, root?: HTMLElement): boolean {
  return event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
    (event.key === "Escape" && (event.repeat || !!document.fullscreenElement)) || mediaInputBlocked(root);
}
