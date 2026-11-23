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
  ".menu[role=menu], .viewer, .confirm, .picker, .compose-bar, .sendbox, .select-bar, .emoji-panel, .chat-search, .recorder, .revisions, .compact-search, .link-modal, .comments-panel, .panel:not(.docked)";

/** Layers foreign to Chat: it must not cancel its compose bar under them.
 * Chat's own viewer/revisions are peeled before this guard is consulted. */
const FOREIGN =
  ".menu[role=menu], .viewer, .confirm, .picker, .sendbox, .emoji-panel, .recorder, .revisions, .compact-search, .comments-panel, .panel:not(.docked)";

/** Modal-like layers that swallow Ctrl+Tab / Ctrl+F entirely. `.drawer` and
 * `.modal` are Main's own menu/settings/saver/contacts surfaces. */
const MODALS =
  ".menu[role=menu], .viewer, .confirm, .picker, .sendbox, .emoji-panel, .recorder, .revisions, .drawer, .modal, .link-modal, .comments-panel, .panel:not(.docked)";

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