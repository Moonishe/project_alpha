import type { HoldDescriptionPayload } from "./holdDescription";

class HoldDescriptionStore {
  current = $state<HoldDescriptionPayload | null>(null);
}

export const holdDescriptionState = new HoldDescriptionStore();

export function showHoldDescription(payload: HoldDescriptionPayload): void {
  holdDescriptionState.current = payload;
}

export function closeHoldDescription(): void {
  holdDescriptionState.current = null;
}
