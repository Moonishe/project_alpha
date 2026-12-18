import type { ReadParticipant } from "./ipc";

export type MessageSeenMenuRow = {
  slot: string;
  load: (signal: AbortSignal) => Promise<ReadParticipant[] | null>;
  action: () => void;
};

export type MenuHoldVariant = {
  label: string;
  icon?: string;
  action: () => void;
  delayMs?: number;
  /** Skip hover activation when the secondary action already has its own row. */
  pressOnly?: boolean;
};

export type MenuItem = {
  label: string;
  action: () => void;
  danger?: boolean;
  /** Only these named built-ins can be moved to the quick bar. */
  quickId?: string;
  /** Key into the icon set of ContextMenu. */
  icon?: string;
  /** Optional keyboard shortcut hint shown right-aligned. */
  shortcut?: string;
  /** Render a separator line immediately before this item. */
  separator?: boolean;
  /** Disable the item (unclickable, skipped by keyboard navigation). */
  disabled?: boolean;
  /** Optional secondary action revealed smoothly after hovering/holding the item. */
  holdVariant?: MenuHoldVariant;
  /** Optional nested items rendered inline on toggle (e.g. message details). */
  submenu?: MenuItem[];
};

export type MenuQuickAction = {
  id: string;
  holdVariant?: MenuHoldVariant;
  label: string;
  icon: string;
  danger?: boolean;
  action: () => void;
};

/** Reuse the handlers and eligibility of the original commands, in the user's order. */
export function buildMenuQuickActions(items: MenuItem[], order: readonly string[]): MenuQuickAction[] {
  const result: MenuQuickAction[] = [];
  for (const id of new Set(order)) {
    const item = items.find(row => row.quickId === id);
    if (!item?.icon || item.disabled || item.submenu?.length) continue;
    const { label, icon, action, danger, holdVariant } = item;
    result.push({ id, label, icon, action, danger, holdVariant });
    if (result.length === 5) break;
  }
  return result;
}

/** Hide only promoted commands. Keep their alternatives reachable without a long press. */
export function menuRows(items: MenuItem[], quick: MenuQuickAction[]): MenuItem[] {
  if (!quick.length) return items;
  const rows: MenuItem[] = [];
  let separator = false;
  for (const item of items) {
    if (item.separator) separator = true;
    let row = item;
    if (item.quickId && quick.some(q => q.id === item.quickId && q.action === item.action)) {
      const alt = item.holdVariant;
      if (!alt || items.some(other => other.action === alt.action)) continue;
      row = { label: alt.label, icon: alt.icon ?? item.icon, action: alt.action, danger: item.danger };
    }
    const divide = separator && rows.length > 0;
    rows.push(divide === Boolean(row.separator) ? row : { ...row, separator: divide });
    separator = false;
  }
  return rows;
}

/** A row of quick reactions shown at the top of the menu. */
export type MenuStrip = {
  emojis: string[];
  /** The emoji already chosen, highlighted. */
  active: string | null;
  pick: (emoji: string) => void;
};

/** The app-wide menu can contain commands, quick actions and reactions independently. */
export const contextMenu = $state<{
  items: MenuItem[];
  strip: MenuStrip | null;
  quickActions: MenuQuickAction[];
  seenRow: MessageSeenMenuRow | null;
  onRepeatRmb: ((event: MouseEvent) => boolean) | null;
  x: number;
  y: number;
}>({
  items: [],
  strip: null,
  quickActions: [],
  seenRow: null,
  onRepeatRmb: null,
  x: 0,
  y: 0,
});

let currentOwner: symbol | null = null;

/** Opens the menu at the pointer. Call from an `oncontextmenu` handler. */
export function openMenu(
  event: MouseEvent,
  items: MenuItem[],
  strip: MenuStrip | null = null,
  owner?: symbol,
  quickActions: MenuQuickAction[] = [],
  onRepeatRmb: ((event: MouseEvent) => boolean) | null = null,
  seenRow: MessageSeenMenuRow | null = null,
) {
  event.preventDefault();
  // Keyed rows require unique keys. Keep the first command for each ID and
  // do not let an empty strip create a menu without actionable content.
  const emojis = strip ? [...new Set(strip.emojis.filter(Boolean))] : [];
  const quick: MenuQuickAction[] = [];
  for (const command of quickActions) {
    if (quick.some((existing) => existing.id === command.id)) continue;
    quick.push(command);
    if (quick.length === 5) break;
  }
  if (!items.length && !emojis.length && !quick.length && !seenRow) return;
  currentOwner = owner ?? null;
  contextMenu.strip = strip && emojis.length ? { ...strip, emojis } : null;
  contextMenu.quickActions = quick;
  contextMenu.onRepeatRmb = onRepeatRmb;
  contextMenu.seenRow = seenRow;
  contextMenu.items = items;
  if (
    event.detail === 0 &&
    event.clientX === 0 &&
    event.clientY === 0 &&
    event.currentTarget instanceof Element
  ) {
    const rect = event.currentTarget.getBoundingClientRect();
    contextMenu.x = Math.round(rect.left);
    contextMenu.y = Math.round(rect.bottom + 4);
  } else {
    contextMenu.x = event.clientX;
    contextMenu.y = event.clientY;
  }
}

/** The next focused button in a menu, wrapping at both ends. Keeps Tab and
 * arrow navigation inside the menu instead of escaping to the page behind it. */
export function nextMenuIndex(current: number, delta: number, count: number): number {
  if (count === 0) return -1;
  if (current < 0) return delta < 0 ? count - 1 : 0;
  return (current + delta + count) % count;
}

export function closeMenu() {
  currentOwner = null;
  if (
    contextMenu.items.length > 0 ||
    contextMenu.strip ||
    contextMenu.quickActions.length > 0 ||
    contextMenu.onRepeatRmb ||
    contextMenu.seenRow
  ) {
    contextMenu.items = [];
    contextMenu.strip = null;
    contextMenu.quickActions = [];
    contextMenu.onRepeatRmb = null;
    contextMenu.seenRow = null;
  }
}

/** Closes the menu only if it was opened by `owner`, avoiding late unmount races. */
export function closeMenuForOwner(owner: symbol) {
  if (currentOwner === owner) {
    closeMenu();
  }
}
