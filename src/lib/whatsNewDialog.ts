import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

/** Shared by the lazy release notes and their built-in load error dialog. */
export function whatsNewDialog(root: HTMLElement, { onEscape }: { onEscape: () => void }) {
  const priority = ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const siblings: HTMLElement[] = [];
  if (!document.querySelector(priority) && !overlayAboveDrawerOpen(root)) {
    root.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    for (const child of Array.from(root.parentElement?.children ?? [])) {
      if (child !== root && child instanceof HTMLElement && !child.inert &&
        !child.matches(priority) && !child.querySelector(priority)) {
        child.inert = true;
        siblings.push(child);
      }
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== "Tab" && event.key !== "Escape") return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      document.querySelector(priority) || overlayAboveDrawerOpen(root)) return;
    event.stopImmediatePropagation();
    if (event.key === "Tab") {
      trapFocusInContainer(event, root);
    } else {
      event.preventDefault();
      if (!event.repeat) onEscape();
    }
  }

  window.addEventListener("keydown", onKeyDown, true);
  return {
    destroy() {
      window.removeEventListener("keydown", onKeyDown, true);
      for (const el of siblings) el.inert = false;
      if (!document.querySelector(priority) && previous?.isConnected && !previous.closest("[inert]")) {
        previous.focus({ preventScroll: true });
      }
    },
  };
}
