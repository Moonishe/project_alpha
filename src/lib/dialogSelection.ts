/** Stable list-selection helpers. The UI stores peer IDs, never virtual row indexes. */
export type SelectionModifiers = { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean };

export type DialogSelectionResult = {
  peerIds: number[];
  anchorPeerId: number;
};

export function updateDialogSelection(
  selectedPeerIds: readonly number[],
  visiblePeerIds: readonly number[],
  peerId: number,
  anchorPeerId: number | null,
  modifiers: SelectionModifiers = {},
): DialogSelectionResult {
  const selected = new Set(selectedPeerIds.filter(Number.isSafeInteger));
  const visible = [...new Set(visiblePeerIds.filter(Number.isSafeInteger))];
  const toggle = Boolean(modifiers.ctrlKey || modifiers.metaKey);

  if (modifiers.shiftKey && anchorPeerId !== null) {
    const from = visible.indexOf(anchorPeerId);
    const to = visible.indexOf(peerId);
    if (from >= 0 && to >= 0) {
      selected.clear();
      for (const id of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(id);
      return { peerIds: [...selected], anchorPeerId };
    }
  }

  if (toggle || selected.size > 0) {
    if (selected.has(peerId)) selected.delete(peerId);
    else selected.add(peerId);
    return { peerIds: [...selected], anchorPeerId: peerId };
  }

  return { peerIds: [peerId], anchorPeerId: peerId };
}

export function reconcileDialogSelection(
  selectedPeerIds: readonly number[],
  visiblePeerIds: readonly number[],
): { peerIds: number[]; removedCount: number } {
  const visible = new Set(visiblePeerIds);
  const peerIds = [...new Set(selectedPeerIds)].filter((id) => visible.has(id));
  return { peerIds, removedCount: selectedPeerIds.length - peerIds.length };
}

export function dialogIdsAlreadyInFolder(
  selectedPeerIds: readonly number[],
  folder: { include: readonly number[]; exclude: readonly number[]; pinnedPeers?: readonly number[] },
): number[] {
  const included = new Set([...folder.include, ...(folder.pinnedPeers ?? [])]);
  const excluded = new Set(folder.exclude);
  return [...new Set(selectedPeerIds)].filter((id) => !excluded.has(id) && included.has(id));
}
