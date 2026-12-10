// The layers that own the keyboard while they are open. Escape peels ONE
// layer at a time, and chat-level shortcuts must not fire under a modal.
// Selectors, not component state: every layer lives in a different component
// (Chat, DialogList, Main, the lib overlays), and the DOM is the one place
// they are all visible at once.

/** Every layer Main must see before it closes the chat itself. The overlay
 * info panel (not the docked one) owns Escape too — otherwise Chat's capture
 * handler cancels the compose bar and stops the key before the panel's own
 * bubble handler can close it (final-accept HIGH-1). */
const LAYERS =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .compose-bar, .sendbox, .pp-box, .select-bar, .emoji-panel, .chat-search, .recorder, .revisions, .compact-search, .link-modal, .comments-panel, .bday-popover, .modal, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer";

/** Layers foreign to Chat: it must not cancel its compose bar under them.
 * Chat's own viewer/revisions are peeled before this guard is consulted. */
const FOREIGN =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .sendbox, .pp-box, .emoji-panel, .recorder, .revisions, .compact-search, .comments-panel, .bday-popover, .modal, .panel:not(.docked), .round-report-modal, .spam-confirm-pop";

/** Modal-like layers that swallow Ctrl+Tab / Ctrl+F entirely. `.drawer` and
 * `.modal` are Main's own menu/settings/saver/contacts surfaces. */
const MODALS =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .sendbox, .pp-box, .emoji-panel, .recorder, .revisions, .drawer, .modal, .link-modal, .comments-panel, .bday-popover, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover";

/** Layers that sit above Main's drawer/modals and own Escape first.
 * Excludes SettingsModal (`.settings-hub`) and FolderManagerModal (`.fm-modal`)
 * because those modals consult `overlayAboveDrawerOpen()` for their own Escape/Tab handlers. */
const OVERLAY_ABOVE_DRAWER =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .revisions, .sendbox, .pp-box, .link-modal, .comments-panel, .bday-popover, .round-report-modal, .spam-confirm-pop, .date-jump-popover, .modal:not(.settings-hub):not(.fm-modal)";

/** Layers that sit above DialogList's compact search bar and own Escape first. */
const LAYER_ABOVE_COMPACT_SEARCH =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .chat-search, .revisions, .sendbox, .pp-box, .panel:not(.docked), .modal, .drawer, .link-modal, .comments-panel, .bday-popover, .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer";

/** Layers that sit above BirthdaysPill popover and own Escape first. */
const LAYER_ABOVE_BIRTHDAYS =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .sendbox, .pp-box, .revisions, .link-modal, .comments-panel, .modal, .drawer, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer";

/** Whether any layer wants Escape before the chat below it. */
export function layerOpen(): boolean {
  return document.querySelector(LAYERS) !== null;
}

/** Whether a layer Chat does not own is open above it. */
export function foreignLayerOpen(): boolean {
  return document.querySelector(FOREIGN) !== null;
}

/** Whether a modal owns the keyboard (no chat switching/search underneath). */
export function modalOpen(): boolean {
  return document.querySelector(MODALS) !== null;
}

const TOP_SECURITY_OVERLAY = ".security-curtain, .lock-overlay, .hidden-pin-backdrop";

function effectiveZIndex(node: Element): number {
  if (typeof getComputedStyle !== "function") return 0;
  let cur: Element | null = node;
  while (cur && cur !== document.documentElement) {
    const raw = getComputedStyle(cur).zIndex;
    if (raw && raw !== "auto") {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    cur = cur.parentElement;
  }
  return 0;
}

/** Whether an overlay above Main's drawer/modals (and above `self` in stacking order) owns Escape. */
export function overlayAboveDrawerOpen(self?: HTMLElement | null): boolean {
  if (!self) return document.querySelector(OVERLAY_ABOVE_DRAWER) !== null;
  const selfInLayer =
    self.matches(OVERLAY_ABOVE_DRAWER) || self.closest(OVERLAY_ABOVE_DRAWER) !== null;
  const selfIsSecurity =
    self.matches(TOP_SECURITY_OVERLAY) || self.closest(TOP_SECURITY_OVERLAY) !== null;
  const selfZ = selfInLayer ? effectiveZIndex(self) : -Infinity;
  return Array.from(document.querySelectorAll(OVERLAY_ABOVE_DRAWER)).some((el) => {
    if (el === self || self.contains(el) || el.contains(self)) return false;
    if (el.hasAttribute("inert") || el.closest("[inert]")) return false;
    // Security curtains / lock screens always take precedence over non-security overlays.
    const elIsSecurity = el.matches(TOP_SECURITY_OVERLAY);
    if (!selfIsSecurity && elIsSecurity) return true;
    if (selfIsSecurity && !elIsSecurity) return false;
    if (!selfInLayer) return true;
    const elZ = effectiveZIndex(el);
    if (elZ !== selfZ) return elZ > selfZ;
    // Equal z-index: later element in DOM paints on top — prevents mutual Escape deadlock.
    return (self.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
}

/** Whether a layer above DialogList's compact search bar owns Escape. */
export function layerAboveCompactSearchOpen(): boolean {
  return document.querySelector(LAYER_ABOVE_COMPACT_SEARCH) !== null;
}

/** Whether a layer above BirthdaysPill popover owns Escape. */
export function layerAboveBirthdaysOpen(): boolean {
  return document.querySelector(LAYER_ABOVE_BIRTHDAYS) !== null;
}

const TABBABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], video[controls], [tabindex]:not([tabindex="-1"])';

function isElementVisibleInContainer(el: HTMLElement, root: HTMLElement): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hidden || cur.style.display === "none" || cur.style.visibility === "hidden") {
      return false;
    }
    if (typeof getComputedStyle === "function") {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    }
    if (cur === root) break;
    cur = cur.parentElement;
  }
  if (root.getClientRects().length > 0 && el.getClientRects().length === 0) {
    return false;
  }
  return true;
}

/** Returns keyboard-tabbable visible controls inside `root`. */
export function visibleTabbables(root: HTMLElement): HTMLElement[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR));
  return candidates.filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.matches(":disabled") || el.closest("[inert]")) return false;
    return isElementVisibleInContainer(el, root);
  });
}

/** Traps Tab/Shift+Tab inside `root` among visible focusable elements. */
export function trapFocusInContainer(event: KeyboardEvent, root: HTMLElement | undefined): boolean {
  if (event.key !== "Tab" || !root) return false;
  const items = visibleTabbables(root);
  if (items.length === 0) {
    event.preventDefault();
    if (!root.hasAttribute("tabindex")) root.setAttribute("tabindex", "-1");
    root.focus();
    return true;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  const outside = active === root || !root.contains(active) || !(active instanceof HTMLElement && items.includes(active));
  if (event.shiftKey && (active === first || outside)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || outside)) {
    event.preventDefault();
    first.focus();
  }
  return true;
}