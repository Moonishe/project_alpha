import type { Message } from "../../lib/ipc";
import { extractUrlsFromTextAndEntities } from "../../lib/linkGuard";

export const chatSearchFilters = {
  all: "Все", photo: "Фото", video: "Видео", document: "Файлы", link: "Ссылки", voice: "Голосовые",
} as const;
export type ChatSearchFilter = keyof typeof chatSearchFilters;
export type ChatSearchHit = { message: Message; topicId: number | null };
export type ChatSearchCriteria = { media: ChatSearchFilter; sender: string; from: string; until: string };

function dayBoundary(value: string, nextDay = false): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00`);
  if (!Number.isFinite(date.getTime())) return null;
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.getTime() / 1000;
}

export function matchesChatSearch(message: Message, criteria: ChatSearchCriteria): boolean {
  const sender = criteria.sender.trim().toLocaleLowerCase();
  if (sender && String(message.senderId ?? "") !== sender &&
      !(message.outgoing ? "вы" : message.senderName).toLocaleLowerCase().includes(sender)) return false;
  const from = dayBoundary(criteria.from);
  const until = dayBoundary(criteria.until, true);
  if (from !== null && message.date < from) return false;
  if (until !== null && message.date >= until) return false;
  if (criteria.media === "all") return true;
  if (criteria.media === "link") {
    return Boolean(message.web) || extractUrlsFromTextAndEntities(message.text, message.entities).length > 0;
  }
  return message.kind === criteria.media;
}

/** A search belongs to one account. Dedup within that account and reject stray peers. */
export function mergeChatSearchHits(current: ChatSearchHit[], incoming: ChatSearchHit[], peerId: number): ChatSearchHit[] {
  const seen = new Set(current.map(({ message }) => `${message.peerId}:${message.id}`));
  const appended = incoming.filter(({ message }) => {
    if (message.peerId !== peerId) return false;
    const key = `${message.peerId}:${message.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...current, ...appended];
}
