// Main and split chats share one audible source. Claim it on the gesture,
// before downloading, so an older slow request cannot take the sound back.
// Each keyed Chat supplies its own callback, even for equal message IDs.
let owner: (() => void) | null = null;

export function claimChatPlayback(stop: () => void): void {
  if (owner === stop) return;
  const previous = owner;
  owner = stop;
  previous?.();
}

export function releaseChatPlayback(stop: () => void): void {
  if (owner === stop) owner = null;
}

export function stopChatPlayback(): void {
  const previous = owner;
  owner = null;
  previous?.();
}
