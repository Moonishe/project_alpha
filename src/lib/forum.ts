import { invoke } from "@tauri-apps/api/core";
import type { ForumCursor, ForumHistoryPage as RawForumHistoryPage, ForumTopic, ForumTopicsPage } from "./generated-types";
import type { Message, LinkPreviewOptions } from "./ipc";

export type { ForumCursor, ForumTopic };

export const GENERAL_TOPIC_ID = 1;
type ForumHistoryPage = Omit<RawForumHistoryPage, "messages"> & { messages: Message[] };

export const forumApi = {
  topics(slot: string, peerId: number, cursor: ForumCursor | null = null, topicIds: number[] | null = null) {
    return invoke<ForumTopicsPage | null>("forum_topics", { slot, peerId, cursor, topicIds });
  },
  history(
    slot: string,
    peerId: number,
    topicId: number,
    limit: number,
    beforeId: number | null = null,
    aroundId: number | null = null,
    offsetDate?: number,
  ) {
    return invoke<ForumHistoryPage>("forum_topic_history", {
      slot, peerId, topicId, limit, beforeId, aroundId, ...(offsetDate === undefined ? {} : { offsetDate }),
    });
  },
  markRead(slot: string, peerId: number, topicId: number, maxId: number) {
    return invoke<void>("forum_topic_mark_read", { slot, peerId, topicId, maxId });
  },
  send(
    slot: string,
    peerId: number,
    topicId: number,
    text: string,
    replyTo: number | null,
    options?: { silent?: boolean; scheduleDate?: number | null; linkPreview?: LinkPreviewOptions },
  ) {
    return invoke<Message>("send_message", {
      slot, peerId, topicId, text, replyTo,
      silent: options?.silent,
      scheduleDate: options?.scheduleDate,
      ...(options?.linkPreview ? { linkPreview: options.linkPreview } : {}),
    });
  },
};

export function isPossibleForum(peer: { id: number; kind: string; removed?: boolean }): boolean {
  return peer.kind === "group" && peer.id < -1_000_000_000_000 && !peer.removed;
}

export function forumDraftKey(slot: string, peerId: number, topicId: number | null): string {
  const chatKey = `${slot}:${peerId}`;
  return topicId === null ? chatKey : `${chatKey}:${topicId}`;
}

export function mergeForumTopics(
  existing: ForumTopic[],
  incoming: ForumTopic[],
  deletedIds: number[],
): ForumTopic[] {
  const topics = new Map(existing.map((topic) => [topic.id, topic]));
  for (const topic of incoming) topics.set(topic.id, topic);
  for (const id of deletedIds) topics.delete(id);
  return [...topics.values()];
}

/** Merge a network page with events applied since it was requested. A newer
 * message wins over an older preview, but a rename can still be applied. */
export function mergeForumPage(
  atRequest: ForumTopic[], current: ForumTopic[], page: ForumTopicsPage, firstPage = false,
): ForumTopic[] {
  const before = atRequest === current ? null : new Map(atRequest.map((topic) => [topic.id, topic]));
  const rows = new Map(current.map((topic) => [topic.id, topic]));
  const incoming: ForumTopic[] = [];
  for (const topic of page.topics) {
    const local = rows.get(topic.id);
    if (!local) {
      // A root removed after the request must stay removed.
      if (!before?.has(topic.id)) incoming.push(topic);
      continue;
    }
    // A deliberate server-side deletion can also lower topMessageId. Keep
    // the local preview only when a newer message arrived during this request.
    const newer = before && local.topMessageId > topic.topMessageId &&
      local.topMessageId !== before.get(topic.id)?.topMessageId;
    const next = newer
      ? { ...topic, topMessageId: local.topMessageId, lastDate: local.lastDate, preview: local.preview, unread: local.unread }
      : topic;
    const readInboxMaxId = Math.max(local.readInboxMaxId, topic.readInboxMaxId);
    incoming.push({
      ...next, readInboxMaxId, readOutboxMaxId: Math.max(local.readOutboxMaxId, topic.readOutboxMaxId),
      unread: readInboxMaxId > 0 && next.topMessageId <= readInboxMaxId ? 0 : next.unread,
    });
  }
  if (!firstPage) return mergeForumTopics(current, incoming, page.deletedIds);
  for (const topic of incoming) rows.delete(topic.id);
  return mergeForumTopics(incoming, [...rows.values()], page.deletedIds);
}

