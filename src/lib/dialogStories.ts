import type { Dialog, PeerStoryGroup } from "./ipc";

/** Keep expiry checks and read counts independent of dialog traffic. Index only story peers. */
export function prepareStories(stories: PeerStoryGroup[], now: number) {
  const groups: PeerStoryGroup[] = [];
  const byPeer = new Map<number, number>();
  for (const group of stories) {
    const items = group.items?.filter(({ expireDate }) => !expireDate || expireDate > now);
    if (!items?.length) continue;
    let unreadCount = 0;
    for (const item of items) if (item.id > group.maxReadId && !item.out) unreadCount++;
    byPeer.set(group.peerId, groups.length);
    // Remote mute and archive metadata outrank an unverified placeholder dialog.
    groups.push({ ...group, items, unreadCount, muted: Boolean(group.muted || group.storiesHidden) });
  }

  // Only the latest projection survives. Never retain dialog rows or earlier snapshots.
  let last = groups;
  return (dialogs: Dialog[]) => {
    if (!groups.length) return groups;
    const live: (Dialog | undefined)[] = [];
    let remaining = byPeer.size;
    for (const dialog of dialogs) {
      const index = byPeer.get(dialog.id);
      if (index === undefined || live[index]) continue;
      live[index] = dialog;
      if (--remaining === 0) break;
    }
    let result = last;
    for (let i = 0; i < groups.length; i++) {
      const source = groups[i], row = live[i];
      const archived = row?.archived ? true : source.archived;
      const photoId = row ? row.photoId : (source.photoId ?? null);
      if (archived === last[i].archived && photoId === (last[i].photoId ?? null)) continue;
      if (result === last) result = last.slice();
      result[i] = { ...source, archived, photoId };
    }
    last = result;
    return result;
  };
}

export function visibleStoryGroups(groups: PeerStoryGroup[], archive: boolean) {
  return groups.filter((group) => archive ? group.archived === true : group.archived === false && !group.storiesHidden);
}
