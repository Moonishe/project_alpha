import { invoke } from "@tauri-apps/api/core";
import type { ForumCursor, ForumHistoryPage as RawForumHistoryPage, ForumTopic, ForumTopicsPage } from "./generated-types";
import type { Message } from "./ipc";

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
  ) {
    return invoke<ForumHistoryPage>("forum_topic_history", { slot, peerId, topicId, limit, beforeId, aroundId });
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
    options?: { silent?: boolean; scheduleDate?: number | null },
  ) {
    return invoke<Message>("send_message", {
      slot, peerId, topicId, text, replyTo,
      silent: options?.silent,
      scheduleDate: options?.scheduleDate,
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

