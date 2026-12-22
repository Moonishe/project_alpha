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
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .compose-bar, .format-bar, .sendbox, .pp-box, .select-bar, .emoji-panel, .chat-search, .recorder, .revisions, .compact-search, .link-modal, .comments-panel, .bday-popover, .modal, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer, .composer-selection-menu, .inline-bot-overlay, .ai-text-tools";

/** Layers foreign to Chat: it must not cancel its compose bar under them.
 * Chat's own viewer/revisions are peeled before this guard is consulted. */
const FOREIGN =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .sendbox, .pp-box, .emoji-panel, .recorder, .revisions, .compact-search, .comments-panel, .bday-popover, .modal, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .composer-selection-menu, .inline-bot-overlay, .ai-text-tools, .chat-search, .select-bar, .compose-bar, .pins-drawer, .date-jump-popover";

/** Modal-like layers that swallow Ctrl+Tab / Ctrl+F entirely. `.drawer` and
 * `.modal` are Main's own menu/settings/saver/contacts surfaces. */
const MODALS =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .viewer:not(.closing), .confirm, .picker, .sendbox, .pp-box, .emoji-panel, .recorder, .revisions, .drawer, .modal, .link-modal, .comments-panel, .bday-popover, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover, .composer-selection-menu, .inline-bot-overlay, .ai-text-tools";

/** Layers that sit above Main's drawer/modals and own Escape first.
 * Excludes SettingsModal (`.settings-hub`) and FolderManagerModal (`.fm-modal`)
 * because those modals consult `overlayAboveDrawerOpen()` for their own Escape/Tab handlers. */
const OVERLAY_ABOVE_DRAWER =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .revisions, .sendbox, .pp-box, .link-modal, .comments-panel, .bday-popover, .round-report-modal, .spam-confirm-pop, .date-jump-popover, .modal:not(.settings-hub):not(.fm-modal), .composer-selection-menu, .inline-bot-overlay, .ai-text-tools";

/** Layers that sit above DialogList's compact search bar and own Escape first. */
const LAYER_ABOVE_COMPACT_SEARCH =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .chat-search, .revisions, .sendbox, .pp-box, .panel:not(.docked), .modal, .drawer, .link-modal, .comments-panel, .bday-popover, .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer, .composer-selection-menu, .inline-bot-overlay, .ai-text-tools";

/** Layers that sit above BirthdaysPill popover and own Escape first. */
const LAYER_ABOVE_BIRTHDAYS =
  ".security-curtain, .lock-overlay, .hidden-pin-backdrop, .hold-desc-popover, .gcp-shell, .whats-new-backdrop, .whats-new-err-backdrop, .welcome-root.welcome-blocking, .dlp-overlay, .dlp-box, .net-modal, .cl-popover, .fap-wrap, .fap-modal, .mirror-modal, .local-modal, .poll-modal, .channel-feed-wrap, .channel-feed-modal, .dl-modal, .local-pdf-modal, .saved-sources-modal, .admin-audit-modal, .scheduled-queue-modal, .iv-modal, .stories-modal, .qr-profile-modal, .menu[role=menu], .confirm, .picker, .viewer:not(.closing), .emoji-panel, .sendbox, .pp-box, .revisions, .link-modal, .comments-panel, .modal, .drawer, .panel:not(.docked), .round-report-modal, .spam-confirm-pop, .date-jump-popover, .pins-drawer, .composer-selection-menu, .inline-bot-overlay, .ai-text-tools";

const INACTIVE_LAYER = '[inert], [hidden], [aria-hidden="true"]';
const ALERT_DIALOG_SELECTOR = '[role="alertdialog"]';

const OVERLAY_ATTRIBUTE_FILTER = ["class", "hidden", "inert", "aria-hidden", "aria-modal", "role"];
const OVERLAYS_HOST_SELECTOR = ".app-overlays-root";

type OverlayMutationSubscription = {
  listener: (changes: MutationRecord[]) => void;
  watchedElements: Array<Element | undefined>;
};

const overlayMutationSubscriptions = new Set<OverlayMutationSubscription>();
let overlayMutationObserver: MutationObserver | null = null;
let overlayMutationTargets = new Map<Node, string>();
let overlayDirectChildTarget: Node | null = null;

function mutationOptionsKey(options: MutationObserverInit): string {
  return [
    Boolean(options.childList),
    Boolean(options.subtree),
    Boolean(options.attributes),
    Boolean(options.attributeOldValue),
    options.attributeFilter?.join(",") ?? "",
  ].join("|");
}

function addMutationTarget(
  targets: Map<Node, MutationObserverInit>,
  target: Node,
  options: MutationObserverInit,
): void {
  const current = targets.get(target);
  if (!current) {
    targets.set(target, {
      ...options,
      childList: Boolean(options.childList),
      subtree: Boolean(options.subtree),
      attributes: Boolean(options.attributes),
      attributeOldValue: Boolean(options.attributeOldValue),
    });
    return;
  }
  current.childList = current.childList || Boolean(options.childList);
  current.subtree = current.subtree || Boolean(options.subtree);
  current.attributes = current.attributes || Boolean(options.attributes);
  current.attributeOldValue = current.attributeOldValue || Boolean(options.attributeOldValue);
  if (current.attributes) current.attributeFilter = OVERLAY_ATTRIBUTE_FILTER;
}

function collectOverlayMutationTargets(): Map<Node, MutationObserverInit> {
  const targets = new Map<Node, MutationObserverInit>();
  const host = document.querySelector<HTMLElement>(OVERLAYS_HOST_SELECTOR);
  if (!host) {
    overlayDirectChildTarget = document.body;
    // Standalone component tests have no Main shell. Watch only direct body
    // insertions and existing top-level nodes; never traverse message trees.
    addMutationTarget(targets, document.body, { childList: true });
    for (const child of document.body.children) {
      addMutationTarget(targets, child, {
        attributes: true,
        attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
        attributeOldValue: true,
      });
    }
  } else {
    overlayDirectChildTarget = host.parentElement;
    addMutationTarget(targets, host, {
      attributes: true,
      attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
      attributeOldValue: true,
      childList: true,
      subtree: true,
    });

    // Security and lock overlays are Main siblings of the portal root. Watch
    // only direct child changes along the host's ancestor chain.
    for (let ancestor = host.parentElement; ancestor; ancestor = ancestor.parentElement) {
      addMutationTarget(targets, ancestor, {
        attributes: true,
        attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
        childList: true,
      });
    }

    // Main siblings can toggle an overlay class without being remounted.
    const hostParent = host.parentElement;
    if (hostParent) {
      for (const sibling of hostParent.children) {
        addMutationTarget(targets, sibling, {
          attributes: true,
          attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
          attributeOldValue: true,
        });
      }
    }
  }

  for (const subscription of overlayMutationSubscriptions) {
    for (const element of subscription.watchedElements) {
      if (!element) continue;
      addMutationTarget(targets, element, {
        attributes: true,
        attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
        attributeOldValue: true,
      });
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        addMutationTarget(targets, ancestor, {
          childList: true,
          attributes: true,
          attributeFilter: OVERLAY_ATTRIBUTE_FILTER,
          attributeOldValue: true,
        });
      }
    }
  }
  return targets;
}

function isOverlayCandidate(node: Node): node is Element {
  return node instanceof Element && (
    node.matches(COVERING_LAYER) || node.querySelector(COVERING_LAYER) !== null ||
    node.matches(ALERT_DIALOG_SELECTOR) || node.querySelector(ALERT_DIALOG_SELECTOR) !== null
  );
}

function elementMatchedBeforeMutation(
  target: Element,
  attributeName: string,
  oldValue: string | null,
  selector = COVERING_LAYER,
): boolean {
  const before = target.cloneNode(false) as Element;
  if (oldValue === null) before.removeAttribute(attributeName);
  else before.setAttribute(attributeName, oldValue);
  return before.matches(selector);
}

function recordAffectsOverlay(record: MutationRecord): boolean {
  if (record.type === "attributes") {
    const target = record.target;
    if (!(target instanceof Element)) return false;
    const attributeName = record.attributeName ?? "";
    if (attributeName === "class") {
      if (target.matches(COVERING_LAYER)) return true;
      if (!(record.oldValue ?? "").split(/\s+/).some((name) => COVERING_LAYER_CLASSES.has(name))) return false;
      return elementMatchedBeforeMutation(target, attributeName, record.oldValue);
    }
    if (attributeName === "aria-modal") {
      return target.matches(COVERING_LAYER) || elementMatchedBeforeMutation(target, attributeName, record.oldValue);
    }
    if (attributeName === "role") {
      return target.matches(ALERT_DIALOG_SELECTOR) ||
        elementMatchedBeforeMutation(target, attributeName, record.oldValue, ALERT_DIALOG_SELECTOR);
    }
    if (attributeName === "hidden" || attributeName === "inert" || attributeName === "aria-hidden") {
      return target.matches(OVERLAYS_HOST_SELECTOR) || target.matches(COVERING_LAYER) || target.querySelector(COVERING_LAYER) !== null ||
        target.matches(ALERT_DIALOG_SELECTOR) || target.querySelector(ALERT_DIALOG_SELECTOR) !== null ||
        [...overlayMutationSubscriptions].some(({ watchedElements }) => watchedElements.some((element) => !!element && target.contains(element)));
    }
    return false;
  }
  if (record.type !== "childList") return false;
  return [...record.addedNodes, ...record.removedNodes].some((node) =>
    isOverlayCandidate(node) || node instanceof Element && node.matches(OVERLAYS_HOST_SELECTOR) ||
    [...overlayMutationSubscriptions].some(({ watchedElements }) => watchedElements.some((element) => !!element && (node === element || node.contains(element))))
  );
}

function childListCanChangeObserverTargets(record: MutationRecord): boolean {
  if (record.type !== "childList") return false;
  // The portal's siblings are observed individually for overlay attributes.
  // When a new sibling is inserted, rebuild targets so a later class/role
  // change on that node is also observed. In standalone mode, the same rule
  // applies to direct children of body.
  if (overlayDirectChildTarget && record.target === overlayDirectChildTarget) return true;

  const changedNodes = [...record.addedNodes, ...record.removedNodes];
  return changedNodes.some((node) => {
    if (node instanceof Element && (
      node.matches(OVERLAYS_HOST_SELECTOR) || node.querySelector(OVERLAYS_HOST_SELECTOR) !== null
    )) return true;
    return [...overlayMutationSubscriptions].some(({ watchedElements }) =>
      watchedElements.some((element) => !!element && (node === element || node.contains(element)))
    );
  });
}

function syncOverlayMutationObserver(): void {
  if (!overlayMutationSubscriptions.size || typeof MutationObserver === "undefined" || typeof document === "undefined") {
    overlayMutationObserver?.disconnect();
    overlayMutationObserver = null;
    overlayMutationTargets.clear();
    overlayDirectChildTarget = null;
    return;
  }

  const nextTargets = collectOverlayMutationTargets();
  const nextKeys = new Map([...nextTargets].map(([target, options]) => [target, mutationOptionsKey(options)]));
  if (
    overlayMutationObserver && nextKeys.size === overlayMutationTargets.size &&
    [...nextKeys].every(([target, key]) => overlayMutationTargets.get(target) === key)
  ) return;

  overlayMutationObserver?.disconnect();
  overlayMutationObserver = new MutationObserver((changes) => {
    const relevant = changes.filter(recordAffectsOverlay);
    if (relevant.length) {
      for (const subscription of [...overlayMutationSubscriptions]) subscription.listener(relevant);
    }
    // Inner child insertions are already covered by the portal subtree watch;
    // they cannot change our observer targets. Recompute for direct changes to
    // the host's sibling list, a moved portal/pane, or a host class toggle.
    if (changes.some((change) => childListCanChangeObserverTargets(change) ||
      change.type === "attributes" && change.attributeName === "class" && change.target instanceof Element &&
      (change.target.matches(OVERLAYS_HOST_SELECTOR) || (change.oldValue ?? "").split(/\s+/).includes("app-overlays-root")))) {
      syncOverlayMutationObserver();
    }
  });
  for (const [target, options] of nextTargets) overlayMutationObserver.observe(target, options);
  overlayMutationTargets = nextKeys;
}

/** Subscribe to overlay changes through one shared observer. In the app it
 * observes the portal root and shallow Main ancestors; pane ancestors receive
 * attribute-only observation. Standalone tests observe direct body children
 * only, without a body-wide subtree scan. */
export function subscribeOverlayMutations(
  listener: (changes: MutationRecord[]) => void,
  watchedElements: Array<Element | undefined> = [],
): (() => void) | undefined {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  const subscription = { listener, watchedElements };
  overlayMutationSubscriptions.add(subscription);
  syncOverlayMutationObserver();
  return () => {
    if (!overlayMutationSubscriptions.delete(subscription)) return;
    syncOverlayMutationObserver();
  };
}

/** Notify overlay subscribers when a pane changes dialog state below the
 * shallow DOM boundary watched by the shared observer. */
export function notifyOverlayMutationSubscribers(): void {
  for (const subscription of [...overlayMutationSubscriptions]) subscription.listener([]);
}

function hasInteractiveLayer(selector: string): boolean {
  const first = document.querySelector(selector);
  if (!first) return false;
  if (!first.closest(INACTIVE_LAYER)) return true;
  return Array.from(document.querySelectorAll(selector)).some(el => !el.closest(INACTIVE_LAYER));
}

// Let the focused dock navigate back without consuming shortcuts from the chat.
function focusedProfileLayer(): boolean {
  const panel = document.activeElement?.closest(".panel.docked");
  return !!panel && !panel.closest(INACTIVE_LAYER) &&
    (panel.hasAttribute("data-has-back") || !!panel.querySelector(".profile-gifts[data-detail]"));
}

/** Whether any layer wants Escape before the chat below it. */
export function layerOpen(): boolean {
  return focusedProfileLayer() || hasInteractiveLayer(LAYERS);
}

/** Whether a layer Chat does not own is open above it. */
export function foreignLayerOpen(): boolean {
  return focusedProfileLayer() || hasInteractiveLayer(FOREIGN);
}

/** Whether a modal owns the keyboard (no chat switching/search underneath). */
export function modalOpen(): boolean {
  return hasInteractiveLayer(MODALS);
}

export function ariaModalOpen(): boolean {
  return hasInteractiveLayer('[aria-modal="true"]');
}

const COVERING_LAYER = `${MODALS}, [aria-modal="true"]`;
const COVERING_LAYER_CLASSES = new Set([...COVERING_LAYER.matchAll(/\.([\w-]+)/g)].map((match) => match[1]));

function activeCoveringLayer(): Element | null {
  return Array.from(document.querySelectorAll(COVERING_LAYER)).find((element) => !element.closest(INACTIVE_LAYER)) ?? null;
}

/** Notify Windows when a modal covers either pane. Inspect added subtrees only,
 * so chat messages and virtual-list churn don't trigger full document scans. */
export function observeNotificationPanes(
  primary: HTMLElement | undefined,
  split: HTMLElement | undefined,
  update: (primary: boolean, split: boolean) => void,
): (() => void) | undefined {
  if (!primary && !split) {
    update(false, false);
    return;
  }
  let layer: Element | null = null;
  const shown = (pane?: HTMLElement) => !!pane?.isConnected && !layer && !pane.closest(INACTIVE_LAYER);
  const refresh = () => {
    layer = activeCoveringLayer();
    update(shown(primary), shown(split));
  };
  refresh();
  return subscribeOverlayMutations(() => refresh(), [primary, split]);
}

const TOP_SECURITY_OVERLAY = ".security-curtain, .lock-overlay, .hidden-pin-backdrop";
const DLP_OVERLAY = ".dlp-overlay, .dlp-box";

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
  if (!self) return hasInteractiveLayer(OVERLAY_ABOVE_DRAWER);
  if (self.closest(INACTIVE_LAYER)) return true;
  const selfInLayer =
    self.matches(OVERLAY_ABOVE_DRAWER) || self.closest(OVERLAY_ABOVE_DRAWER) !== null;
  const selfIsSecurity =
    self.matches(TOP_SECURITY_OVERLAY) || self.closest(TOP_SECURITY_OVERLAY) !== null;
  const selfIsDlp =
    self.matches(DLP_OVERLAY) || self.closest(DLP_OVERLAY) !== null;
  // Settings are intentionally absent from OVERLAY_ABOVE_DRAWER so generic
  // callers do not treat the settings modal as an overlay above itself. When
  // Settings passes its own root, still compare higher layers against it.
  const selfIsSettings = self.matches(".settings-hub") || self.closest(".settings-hub") !== null;
  const comparableSelf = selfInLayer || selfIsSettings;
  const selfZ = comparableSelf ? effectiveZIndex(self) : -Infinity;
  return Array.from(document.querySelectorAll(OVERLAY_ABOVE_DRAWER)).some((el) => {
    if (el === self || self.contains(el) || el.contains(self)) return false;
    if (el.closest(INACTIVE_LAYER)) return false;
    // Security curtains / lock screens always take precedence over non-security overlays.
    const elIsSecurity = el.matches(TOP_SECURITY_OVERLAY);
    if (!selfIsSecurity && elIsSecurity) return true;
    if (selfIsSecurity && !elIsSecurity) return false;
    // Plugin DLP prompts (--z-dlp: 85) always sit above menus/modals and below lock/security curtains.
    const elIsDlp = el.matches(DLP_OVERLAY);
    if (!selfIsDlp && elIsDlp) return true;
    if (selfIsDlp && !elIsDlp) return false;
    if (!comparableSelf) return true;
    const elZ = effectiveZIndex(el);
    if (elZ !== selfZ) return elZ > selfZ;
    // Equal z-index: later element in DOM paints on top — prevents mutual Escape deadlock.
    return (self.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
}

/** Whether a layer above DialogList's compact search bar owns Escape. */
export function layerAboveCompactSearchOpen(): boolean {
  return hasInteractiveLayer(LAYER_ABOVE_COMPACT_SEARCH);
}

/** Whether a layer above BirthdaysPill popover owns Escape. */
export function layerAboveBirthdaysOpen(): boolean {
  return hasInteractiveLayer(LAYER_ABOVE_BIRTHDAYS);
}

const TABBABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], video[controls], details > summary:first-of-type, [contenteditable], [tabindex]:not([tabindex="-1"])';

function isDefaultSequentialTabStop(el: HTMLElement): boolean {
  const editable = el.getAttribute("contenteditable")?.toLowerCase();
  return el.matches("details > summary:first-of-type") || editable === "" || editable === "true" || editable === "plaintext-only";
}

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
    if (el.hasAttribute("tabindex") && el.tabIndex < 0) return false;
    // Some DOM implementations do not reflect the native sequential focusability
    // of summary/contenteditable elements in `tabIndex` when it is not explicit.
    if (el.tabIndex < 0 && !isDefaultSequentialTabStop(el)) return false;
    if (el.matches(":disabled") || el.closest(INACTIVE_LAYER)) return false;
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
