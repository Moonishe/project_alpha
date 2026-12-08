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
  label: string;
  icon: string;
  danger?: boolean;
  action: () => void;
};

/** A row of quick reactions shown at the top of the menu. */
export type MenuStrip = {
  emojis: string[];
  /** The emoji already chosen, highlighted. */
  active: string | null;
  pick: (emoji: string) => void;
};

/** The one context menu of the app; empty `items` means it is closed. */
export const contextMenu = $state<{
  items: MenuItem[];
  strip: MenuStrip | null;
  quickActions: MenuQuickAction[];
  onRepeatRmb: ((event: MouseEvent) => boolean) | null;
  x: number;
  y: number;
}>({
  items: [],
  strip: null,
  quickActions: [],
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
) {
  event.preventDefault();
  if (items.length === 0 && !strip && quickActions.length === 0) return;
  currentOwner = owner ?? null;
  contextMenu.strip = strip;
  contextMenu.quickActions = quickActions.slice(0, 5);
  contextMenu.onRepeatRmb = onRepeatRmb;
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
    contextMenu.onRepeatRmb
  ) {
    contextMenu.items = [];
    contextMenu.strip = null;
    contextMenu.quickActions = [];
    contextMenu.onRepeatRmb = null;
  }
}

/** Closes the menu only if it was opened by `owner`, avoiding late unmount races. */
export function closeMenuForOwner(owner: symbol) {
  if (currentOwner === owner) {
    closeMenu();
  }
}
