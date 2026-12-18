import { SvelteMap } from "svelte/reactivity";
import { untrack } from "svelte";
import {
  api,
  describeError,
  startAccountJob,
  type AccountJob,
  type Message,
  type TranslatedMessage,
  type TranslatedPoll,
} from "../../lib/ipc";
import { showToast } from "../../lib/notify.svelte";

type TranslationQueueEntry = {
  id: number;
  text: string;
  generation: number;
  peerId: number;
  slot: string;
  visit: AccountJob;
};

export function createChatTranslations(context: {
  peerId: () => number;
  slot: () => string;
  mountJob: () => AccountJob;
  destroyed: () => boolean;
  isCurrent: (job: AccountJob) => boolean;
  messageById: (id: number) => Message | undefined;
  revocablePromise: <T>(promise: Promise<T>) => Promise<T>;
}) {
  const translations = new SvelteMap<number, TranslatedMessage>();
  const translatingIds = new Set<number>();
  const pollTranslations = new SvelteMap<number, TranslatedPoll>();
  const translatingPollIds = new SvelteMap<number, boolean>();
  const autoTranslateTried = new Set<number>();
  const translateReqVersions = new Map<number, number>();
  const pollTranslateReqVersions = new Map<number, number>();
  const autoTranslationRequests = new Map<number, number>();
  const autoTranslateQueue: TranslationQueueEntry[] = [];
  let requestId = 0;
  let autoTranslateGeneration = 0;
  let autoTranslateActive = 0;

  function invalidatePending() {
    autoTranslateGeneration += 1;
    autoTranslationRequests.clear();
    autoTranslateTried.clear();
    translateReqVersions.clear();
    pollTranslateReqVersions.clear();
    autoTranslateQueue.length = 0;
    translatingIds.clear();
    translatingPollIds.clear();
  }

  function stillCurrent(job: AccountJob, peerId: number, slot: string): boolean {
    return !context.destroyed() &&
      context.peerId() === peerId &&
      context.slot() === slot &&
      context.isCurrent(job);
  }

  function clear() {
    translations.clear();
    pollTranslations.clear();
    invalidatePending();
  }

  function forgetText(id: number) {
    translateReqVersions.delete(id);
    autoTranslationRequests.delete(id);
    for (let index = autoTranslateQueue.length - 1; index >= 0; index -= 1) {
      if (autoTranslateQueue[index].id === id) autoTranslateQueue.splice(index, 1);
    }
    autoTranslateTried.delete(id);
    translations.delete(id);
    translatingIds.delete(id);
  }

  function forgetPoll(id: number) {
    pollTranslateReqVersions.delete(id);
    pollTranslations.delete(id);
    translatingPollIds.delete(id);
  }

  function itemTranslation(parts: Message[], fallbackId: number): TranslatedMessage | undefined {
    if (!translations.size) return undefined;
    for (const part of parts) {
      const translated = translations.get(part.id);
      if (translated) return translated;
    }
    return translations.get(fallbackId);
  }

  async function translateMessage(message: Message, force = false) {
    if (!message.text?.trim() || translatingIds.has(message.id) || !context.isCurrent(context.mountJob())) return;
    autoTranslationRequests.delete(message.id);
    const peerId = context.peerId();
    const slot = context.slot();
    const job = startAccountJob(slot);
    const text = message.text;
    const version = ++requestId;
    translateReqVersions.set(message.id, version);
    translatingIds.add(message.id);
    try {
      const result = await context.revocablePromise(api.translateMessage(peerId, message.id, { slot, force }));
      const liveMessage = context.messageById(message.id);
      if (
        stillCurrent(job, peerId, slot) &&
        translateReqVersions.get(message.id) === version &&
        (!liveMessage || liveMessage.text === text)
      ) {
        translations.set(message.id, result);
      }
    } catch (error) {
      const liveMessage = context.messageById(message.id);
      if (
        stillCurrent(job, peerId, slot) &&
        translateReqVersions.get(message.id) === version &&
        (!liveMessage || liveMessage.text === text)
      ) {
        showToast(describeError(error));
      }
    } finally {
      if (translateReqVersions.get(message.id) === version) {
        translatingIds.delete(message.id);
        translateReqVersions.delete(message.id);
      }
      if (!context.destroyed()) pumpQueue();
    }
  }

  async function translatePoll(message: Message) {
    if (pollTranslations.delete(message.id)) return;
    if (translatingPollIds.has(message.id) || !context.isCurrent(context.mountJob())) return;
    const peerId = context.peerId();
    const slot = context.slot();
    const job = startAccountJob(slot);
    const version = ++requestId;
    pollTranslateReqVersions.set(message.id, version);
    translatingPollIds.set(message.id, true);
    try {
      const result = await context.revocablePromise(api.translatePoll(peerId, message.id, slot));
      if (
        stillCurrent(job, peerId, slot) &&
        pollTranslateReqVersions.get(message.id) === version
      ) {
        pollTranslations.set(message.id, result);
      }
    } catch (error) {
      if (
        stillCurrent(job, peerId, slot) &&
        pollTranslateReqVersions.get(message.id) === version
      ) {
        showToast(describeError(error));
      }
    } finally {
      if (pollTranslateReqVersions.get(message.id) === version) {
        translatingPollIds.delete(message.id);
        pollTranslateReqVersions.delete(message.id);
      }
    }
  }

  function pumpQueue() {
    const deferred: TranslationQueueEntry[] = [];
    while (autoTranslateActive < 3 && autoTranslateQueue.length > 0) {
      const job = autoTranslateQueue.shift()!;
      const { id } = job;
      if (
        !context.isCurrent(job.visit) ||
        job.generation !== autoTranslateGeneration ||
        context.peerId() !== job.peerId ||
        context.slot() !== job.slot
      ) {
        autoTranslateTried.delete(id);
        continue;
      }
      if (translations.has(id)) continue;
      if (translatingIds.has(id)) {
        deferred.push(job);
        continue;
      }
      const version = ++requestId;
      autoTranslationRequests.set(id, version);
      translateReqVersions.set(id, version);
      autoTranslateActive += 1;
      void context.revocablePromise(api.translateMessage(job.peerId, id, { slot: job.slot }))
        .then((result) => {
          const liveMessage = context.messageById(id);
          if (
            !context.isCurrent(job.visit) ||
            job.generation !== autoTranslateGeneration ||
            context.peerId() !== job.peerId ||
            context.slot() !== job.slot ||
            translateReqVersions.get(id) !== version ||
            !liveMessage ||
            liveMessage.deleted ||
            liveMessage.text !== job.text
          ) {
            return;
          }
          translations.set(id, result);
        })
        .catch(() => {
          // Allow manual retry without thrashing auto-translate.
        })
        .finally(() => {
          if (autoTranslationRequests.get(id) === version) autoTranslationRequests.delete(id);
          if (translateReqVersions.get(id) === version) translateReqVersions.delete(id);
          autoTranslateActive -= 1;
          pumpQueue();
        });
    }
    if (deferred.length > 0) autoTranslateQueue.unshift(...deferred);
  }

  function queueLatest(
    groups: ReadonlyArray<{ parts: Message[] }>,
    enabled: boolean,
    visit: AccountJob,
  ) {
    if (!enabled) {
      autoTranslateGeneration += 1;
      autoTranslationRequests.clear();
      autoTranslateTried.clear();
      autoTranslateQueue.length = 0;
      return;
    }
    if (!context.isCurrent(visit)) return;
    const generation = autoTranslateGeneration;
    const peerId = context.peerId();
    const slot = context.slot();
    const candidates: Message[] = [];
    let remaining = 15;
    for (let i = groups.length - 1; i >= 0 && remaining; i -= 1) {
      const parts = groups[i].parts;
      for (let j = parts.length - 1; j >= 0 && remaining; j -= 1, remaining -= 1) {
        const message = parts[j];
        if (
          !message.outgoing &&
          !message.deleted &&
          !autoTranslateTried.has(message.id) &&
          message.text?.trim() &&
          !untrack(() => translations.has(message.id))
        ) candidates.push(message);
      }
    }
    if (candidates.length === 0) return;
    if (autoTranslateTried.size > 500) autoTranslateTried.clear();
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const { id, text } = candidates[i];
      autoTranslateTried.add(id);
      autoTranslateQueue.push({ id, text, generation, peerId, slot, visit });
    }
    pumpQueue();
  }

  return {
    translations,
    translatingIds,
    pollTranslations,
    translatingPollIds,
    autoTranslateTried,
    translateReqVersions,
    pollTranslateReqVersions,
    autoTranslationRequests,
    invalidatePending,
    clear,
    forgetText,
    forgetPoll,
    itemTranslation,
    translateMessage,
    translatePoll,
    queueLatest,
  };
}
