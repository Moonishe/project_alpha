import { folderMatcher, type Dialog, type Folder } from "./ipc";

/** Resolve only a connected folder button in the owning strip. */
export function folderIdAtPoint(
  x: number, y: number,
  elementAtPoint: (x: number, y: number) => Element | null = (left, top) => document.elementFromPoint(left, top),
  validFolderIds: ReadonlySet<number> = new Set(),
  folderList?: Element | null,
): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || folderList === null) return null;
  const hit = elementAtPoint(x, y);
  const target = hit?.closest<HTMLElement>("[data-folder-id]");
  if (!target || !target.isConnected || (folderList && !folderList.contains(target))) return null;
  const rawId = target.dataset.folderId;
  if (rawId === undefined || rawId.trim() === "") return null;
  const folderId = Number(rawId);
  return Number.isSafeInteger(folderId) && validFolderIds.has(folderId) ? folderId : null;
}

export type FolderDropPlan = { peerIds: number[]; localAddPeerIds: number[]; already: number; missing: number };

/** Local membership is a hint; the server rechecks every selected, present chat. */
export function planFolderDrop(peerIds: readonly number[], dialogs: readonly Dialog[], folder: Folder): FolderDropPlan {
  const uniqueIds = [...new Set(peerIds)];
  const dialogById = new Map(dialogs.map(dialog => [dialog.id, dialog]));
  const presentIds = uniqueIds.filter(id => dialogById.has(id));
  const matches = folderMatcher(folder);
  const localAddPeerIds = presentIds.filter(id => !matches(dialogById.get(id)!));
  return { peerIds: presentIds, localAddPeerIds, already: presentIds.length - localAddPeerIds.length, missing: uniqueIds.length - presentIds.length };
}
