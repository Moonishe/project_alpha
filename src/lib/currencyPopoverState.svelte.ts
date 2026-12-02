import type { CurrencyMatch } from "./currencyLens";

export type CurrencyPopoverState = {
  open: boolean;
  matches: CurrencyMatch[];
  activeIndex: number;
  x: number;
  y: number;
};

export const currencyPopover = $state<CurrencyPopoverState>({
  open: false,
  matches: [],
  activeIndex: 0,
  x: 0,
  y: 0,
});

export function openCurrencyPopover(
  matches: CurrencyMatch[],
  anchor: { left: number; bottom: number; top?: number },
  activeIndex = 0,
): void {
  if (matches.length === 0) return;
  currencyPopover.matches = matches;
  currencyPopover.activeIndex = activeIndex;
  currencyPopover.x = anchor.left;
  currencyPopover.y = anchor.bottom + 6;
  currencyPopover.open = true;
}

export function closeCurrencyPopover(): void {
  currencyPopover.open = false;
  currencyPopover.matches = [];
  currencyPopover.activeIndex = 0;
}
