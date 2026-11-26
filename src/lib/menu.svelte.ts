export type MenuHoldVariant = {
  label: string;
  icon?: string;
  action: () => void;
  delayMs?: number;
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
  x: number;
  y: number;
}>({
  items: [],
  strip: null,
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
) {
  event.preventDefault();
  if (items.length === 0 && !strip) return;
  currentOwner = owner ?? null;
  contextMenu.strip = strip;
  contextMenu.items = items;
  contextMenu.x = event.clientX;
  contextMenu.y = event.clientY;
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
  if (contextMenu.items.length > 0 || contextMenu.strip) {
    contextMenu.items = [];
    contextMenu.strip = null;
  }
}

/** Closes the menu only if it was opened by `owner`, avoiding late unmount races. */
export function closeMenuForOwner(owner: symbol) {
  if (currentOwner === owner) {
    closeMenu();
  }
}
