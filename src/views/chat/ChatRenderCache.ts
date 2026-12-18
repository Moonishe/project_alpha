import { groupChatMessages, type ChatItem } from "../../lib/chatTimeline";
import { isAdMessage, type AdBlockConfig, type AdBlockDialogRef, type AdDetectionResult } from "../../lib/adBlock";
import type { Message } from "../../lib/ipc";

export type AggregatedReactions = { list: Message["reactions"]; targetByEmoji: Map<string, Message> };
type AdCacheEntry = {
  message: Message;
  dialogId: number | null;
  dialogKind: string | null;
  dialogUsername: string | null;
  enabled: boolean;
  keywords: string;
  excludeChannels: boolean;
  whitelist: number[];
  value: AdDetectionResult;
};
const emptyReactions: AggregatedReactions = { list: [], targetByEmoji: new Map() };

function aggregate(parts: readonly Message[]): AggregatedReactions {
  if (!parts.some(part => part.reactions.length)) return emptyReactions;
  const byEmoji = new Map<string, { emoji: string; count: number; mine: boolean; recentByPeer: Map<number, { peerId: number; date: number }> }>();
  const targetByEmoji = new Map<string, Message>();
  for (const part of parts) for (const reaction of part.reactions) {
    let entry = byEmoji.get(reaction.emoji);
    if (!entry) {
      entry = { emoji: reaction.emoji, count: 0, mine: false, recentByPeer: new Map() };
      byEmoji.set(reaction.emoji, entry);
      targetByEmoji.set(reaction.emoji, part);
    } else if (reaction.mine) targetByEmoji.set(reaction.emoji, part);
    entry.count += reaction.count;
    entry.mine ||= reaction.mine;
    for (const recent of reaction.recent ?? []) {
      const previous = entry.recentByPeer.get(recent.peerId);
      if (!previous || recent.date > previous.date) entry.recentByPeer.set(recent.peerId, recent);
    }
  }
  return {
    targetByEmoji,
    list: [...byEmoji.values()].map(entry => {
      const recent = [...entry.recentByPeer.values()].sort((a, b) => b.date - a.date).slice(0, 3);
      return { emoji: entry.emoji, count: entry.count, mine: entry.mine, ...(recent.length ? { recent } : {}) };
    }),
  };
}

/** One instance per pane. Message identity invalidates edits, including albums;
 * preference revisions invalidate detection without retaining an entire settings object.
 * Async plugin decoration keeps its own renderQueue cache and must not be memoized here. */
export class ChatRenderCache {
  private previous: ChatItem[] = [];
  private reactions = new Map<number, { parts: readonly Message[]; value: AggregatedReactions }>();
  private ads = new Map<number, AdCacheEntry>();
  constructor(private readonly capacity = 512) {}

  private remember<T>(cache: Map<number, T>, key: number, value: T): T {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > Math.max(1, this.capacity)) cache.delete(cache.keys().next().value!);
    return value;
  }

  groups(messages: readonly Message[], saved: boolean, showSenders: boolean): ChatItem[] {
    this.previous = groupChatMessages(messages, this.previous, saved, showSenders);
    return this.previous;
  }

  aggregateReactions(parts: readonly Message[]): AggregatedReactions {
    if (!parts.length) return emptyReactions;
    const key = parts[0].id;
    const cached = this.reactions.get(key);
    if (cached && cached.parts.length === parts.length && cached.parts.every((part, at) => part === parts[at])) {
      this.remember(this.reactions, key, cached);
      return cached.value;
    }
    return this.remember(this.reactions, key, { parts: [...parts], value: aggregate(parts) }).value;
  }

  ad(message: Message, dialog: AdBlockDialogRef | null, config: AdBlockConfig): AdDetectionResult {
    const cached = this.ads.get(message.id);
    if (
      cached?.message === message &&
      cached.dialogId === (dialog?.id ?? null) &&
      cached.dialogKind === (dialog?.kind ?? null) &&
      cached.dialogUsername === (dialog?.username ?? null) &&
      cached.enabled === config.adBlockEnabled &&
      cached.keywords === config.adBlockKeywords &&
      cached.excludeChannels === !!config.filterExcludeChannels &&
      cached.whitelist.length === config.adBlockWhitelist.length &&
      cached.whitelist.every((peerId, index) => peerId === config.adBlockWhitelist[index])
    ) {
      this.remember(this.ads, message.id, cached);
      return cached.value;
    }
    return this.remember(this.ads, message.id, {
      message,
      dialogId: dialog?.id ?? null,
      dialogKind: dialog?.kind ?? null,
      dialogUsername: dialog?.username ?? null,
      enabled: config.adBlockEnabled,
      keywords: config.adBlockKeywords,
      excludeChannels: !!config.filterExcludeChannels,
      whitelist: [...config.adBlockWhitelist],
      value: isAdMessage(message, dialog, config),
    }).value;
  }

  clear(): void { this.previous = []; this.reactions.clear(); this.ads.clear(); }
  get size(): number { return this.reactions.size + this.ads.size; }
}
