<script module lang="ts">
  import type { Message as CachedPinnedMessage } from "../lib/ipc";

  const MAX_PINNED_CACHE = 64;
  const pinnedCache = new Map<string, CachedPinnedMessage | null>();

  function getPinnedCache(key: string): CachedPinnedMessage | null | undefined {
    if (!pinnedCache.has(key)) return undefined;
    const val = pinnedCache.get(key) ?? null;
    pinnedCache.delete(key);
    pinnedCache.set(key, val);
    return val;
  }

  function setPinnedCache(key: string, val: CachedPinnedMessage | null) {
    const stored = val?.stripped ? { ...val, stripped: null } : val;
    pinnedCache.delete(key);
    pinnedCache.set(key, stored);
    if (pinnedCache.size > MAX_PINNED_CACHE) {
      const oldest = pinnedCache.keys().next().value;
      if (oldest !== undefined) pinnedCache.delete(oldest);
    }
  }

  type RevocableBox = { fn: ((...args: never[]) => void) | null };

  /** Holds slow async continuations behind revocable wrappers at module scope
   * so clearing them on unmount severs pending IPC promises from the Chat
   * instance closure. */
  function createRevocableScope() {
    const pending = new Set<RevocableBox>();
    const revokers = new Set<() => void>();
    let active = true;

    function revocable<Args extends unknown[]>(
      fn: (...args: Args) => void,
    ): (...args: Args) => void {
      if (!active) return () => {};
      const box: RevocableBox = { fn: fn as unknown as (...args: never[]) => void };
      pending.add(box);
      return (...args: Args) => {
        const target = box.fn as ((...args: Args) => void) | null;
        box.fn = null;
        pending.delete(box);
        if (active && target) target(...args);
      };
    }

    function revocablePromise<T>(promise: Promise<T>): Promise<T> {
      if (!active) return new Promise<T>(() => {});
      return new Promise<T>((resolve, reject) => {
        let onResolve: ((value: T) => void) | null = resolve;
        let onReject: ((err: unknown) => void) | null = reject;
        const revoke = () => {
          onResolve = null;
          onReject = null;
        };
        revokers.add(revoke);
        promise.then(
          (value) => {
            const fn = onResolve;
            revoke();
            revokers.delete(revoke);
            if (active && fn) fn(value);
          },
          (err) => {
            const fn = onReject;
            revoke();
            revokers.delete(revoke);
            if (active && fn) fn(err);
          },
        );
      });
    }

    function revokeAll() {
      active = false;
      for (const box of pending) {
        box.fn = null;
      }
      pending.clear();
      for (const revoke of revokers) {
        revoke();
      }
      revokers.clear();
    }

    return { revocable, revocablePromise, revokeAll };
  }
</script>

<script lang="ts">
  import { hiddenByBlockList } from "../lib/moderation";
  import { blockedPeersFor } from "../lib/moderation.svelte";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import EphemeralChatOverlay from "../lib/EphemeralChatOverlay.svelte";
  import { forumApi, forumDraftKey, GENERAL_TOPIC_ID, type ForumTopic } from "../lib/forum";
  import { tick, flushSync, onDestroy, untrack } from "svelte";
  import { allowedLinkHref } from "../lib/richText";
  import { EST_ROW_H, OVERSCAN_PX } from "../lib/windowing";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import { revealItemInDir } from "@tauri-apps/plugin-opener";
  import {
    api,
    acquireMessageFileUrl,
    avatarUrl,
    videoInfo,
    accountJobIsCurrent,
    canonicalMessageLink,
    dayKey,
    describeError,
    deletedMediaUrl,
    dialogTitle,
    effectivePrivacy,
    errorCode,
    formatDay,
    formatCount,
    formatDuration,
    toMarkup,
    formatFileSize,
    formatListDate,
    formatTime,
    hasOwnMessageIds,
    isOnline,
    mergeEditedMessage,
    mergeHistoryPage,
    invalidateEvictedMessageMedia,
    invalidateMessageMedia,
    presenceText,
    previewText,
    setRecordingAudioMute,
    setShowSeconds,
    startAccountJob,
    transcribeMedia,
    kindLabel,
    markupLoss,
    messageFileUrl,
    messageImageUrl,
    textUrlTargetOk,
    escapeLinkLabel,
    type AccountJob,
    type AppSettings,
    type ApproxActivity,
    type ChannelStatus,
    type ChatUiEvent,
    type Dialog,
    type DraftUpdate,
    type InlineButton,
    type LastSeen,
    type LocalMessagePin,
    type Message,
    type MessageReactionEntry,
    type MessageTechnicalDetails,
    type PinnedSummary,
    type QuotePreview,
    type ReadParticipant,
    type Revision,
    type TranslatedMessage,
    type TranslatedPoll,
    type TypingAction,
    typingText,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import ClientBadges from "../lib/ClientBadges.svelte";
  import CustomEmoji from "../lib/CustomEmoji.svelte";
  import { settings as prefs, saveSettings, visualTransition } from "../lib/settings.svelte";
  import MessageImage from "../lib/MessageImage.svelte";
  import { allowMessageCacheLoad, beginMessageCacheEviction } from "../lib/messageMediaCache.svelte";
  import type { ViewerState } from "../lib/MediaViewer.svelte";
  import { lazyComponent } from "../lib/lazy.svelte";
  import RoundVideo from "../lib/RoundVideo.svelte";
  import RichText from "../lib/RichText.svelte";
  import RichMessageBlocks from "../lib/RichMessageBlocks.svelte";
  import { outboxApi, type QueueEntry } from "../lib/outbox";
  import type { RichDocument } from "../lib/richMessage";
  import NeuralText from "../lib/NeuralText.svelte";
  import UndoSendBar from "../lib/UndoSendBar.svelte";
  import InlineKeyboard from "../lib/InlineKeyboard.svelte";
  import { localIsoDate, toLocalDateTimeInput } from "../lib/chatSchedule";
  import Confirm from "../lib/Confirm.svelte";
  import Icon from "../lib/Icon.svelte";
  import { formatLookerStatus, getLookerEntry } from "../lib/theLooker.svelte";
  import { extractCurrencyMatches } from "../lib/currencyLens";
  import { openCurrencyPopover } from "../lib/currencyPopoverState.svelte";

  const MediaViewerLazy = lazyComponent(() => import("../lib/MediaViewer.svelte"));
  const CommentsPanelLazy = lazyComponent(() => import("../lib/CommentsPanel.svelte"));
  const FullAudioPlayerModalLazy = lazyComponent(() => import("../lib/FullAudioPlayerModal.svelte"));
  const SendFilesLazy = lazyComponent(() => import("../lib/SendFiles.svelte"));
  const PhotoPickerModalLazy = lazyComponent(() => import("../lib/PhotoPickerModal.svelte"));
  const RichEditorModalLazy = lazyComponent(() => import("../lib/RichEditorModal.svelte"));
  const EmojiPickerLazy = lazyComponent(() => import("../lib/EmojiPicker.svelte"));
  const CreatePollModalLazy = lazyComponent(() => import("../lib/CreatePollModal.svelte"));
  const ScheduleSendModalLazy = lazyComponent(() => import("../lib/ScheduleSendModal.svelte"));
  const VoiceRecorderLazy = lazyComponent(() => import("../lib/VoiceRecorder.svelte"));
  import { getRecentToastAnchor, showToast, type ToastAnchor } from "../lib/notify.svelte";
  import { closeMenu, closeMenuForOwner, openMenu, type MenuItem, type MenuQuickAction } from "../lib/menu.svelte";
  import { offWindowStrippedIds } from "../lib/ramLighten";
  import { foreignLayerOpen, modalOpen, trapFocusInContainer } from "../lib/overlay";
  import {
    cleanTextUrls,
    cleanUrlForOpen,
    getTrackingCleaner,
    setTrackingSettings,
  } from "../lib/urlCleaner";
  import { answerPercent, pollPreviewVisible } from "../lib/poll";
  import { liquidGlass, overscroll, squish } from "../lib/liquidGlass";
  import { floatingWindow } from "../lib/floatingWindow";
  import { collapseSpamItems, type SpamCollapsedItem } from "../lib/antiSpam";
  import { applyDeletedReplyQuote } from "../lib/deletedReplyQuote";
  import TextFilePreview from "../lib/TextFilePreview.svelte";
  import { isTextPreviewableFile } from "../lib/textPreview";
  import { extractTrailingInlineMath } from "../lib/inlineMath";
  import { getCompiledKeywordRadar, matchKeywordRadar } from "../lib/keywordRadar";
  import { expandGroupMentions, loadGroupMentions, saveGroupMentions } from "../lib/groupMentions";
  import { detectRoundClientFromFilename, formatRoundReport } from "../lib/roundDetector";
  import { isAdMessage, isChatFilterExcluded } from "../lib/adBlock";
  import { parseSettingsDeeplink } from "../lib/settingsDeeplink";
  import type { SettingsTab } from "../lib/devicePresets";
  import { fallbackPeerTint, extractImageDominantHex } from "../lib/peerTint";
  import ChatTimelineScrubber from "../lib/ChatTimelineScrubber.svelte";
  import P2pSealedMessage from "../lib/P2pSealedMessage.svelte";
  import {
    createKeyOffer,
    encryptInvisibleInk,
    encryptTimeCapsule,
    hasPeerKey,
    parseP2pEnvelope,
  } from "../lib/p2pCrypto";
  import { formatChatDay } from "../lib/chatDay";
  import { mergeMessagePins } from "../lib/messagePins";
  import {
    DELETED_AT_LABEL,
    formatMessageDetailsJson,
    formatTechnicalDetailRows,
    sanitizeDetailsExport,
  } from "../lib/messageDetails";
  import {
    assessWebLink,
    openCheckedLink,
    describeLinkReasons,
    extractUrlsFromTextAndEntities,
    type LinkDecision,
    type LinkOpenRequest,
  } from "../lib/linkGuard";
  import { roundPlayback } from "../lib/roundPlayback.svelte";

  let {
    dialog,
    slot,
    onread,
    onsent,
    oninfo,
    onforward,
    onopenchat,
    now,
    typing = null,
    otherUnreadCount = 0,
    onnextunread,
    initialDraft = "",
    ondraft,
    jumpTo = null,
    onjumped,
    appSettings = null,
    onsettingsUpdated,
    onclean,
    forumTopic = null,
    onforum,
    onforumresult,
    onforumread,
    selfName = "",
    selfUsername = null,
    onopensettings = undefined,
  }: {
    /** Live app settings from Main; null keeps the open() snapshot. */
    appSettings?: AppSettings | null;
    onsettingsUpdated?: (next: AppSettings) => void;
    onopensettings?: (tab: SettingsTab) => void;
    selfName?: string;
    selfUsername?: string | null;
    /** Scroll to this message once the history is loaded. */
    jumpTo?: number | null;
    onjumped: () => void;
    /** Unsent text left in this chat earlier. */
    initialDraft?: string;
    /** Legacy text first while Main migrates; the second argument is the immutable captured draft payload. */
    ondraft: (text: string, update?: DraftUpdate & { topicId?: number }) => void;
    /** Open another chat: by @username (mentions, t.me links) or by ID. */
    onopenchat: (target: { username?: string; id?: number }) => void;
    /** The user wants to forward these messages of this chat. */
    onforward: (ids: number[], dropAuthor?: boolean) => void;
    dialog: Dialog;
    /** Account captured by Main when this chat was mounted. */
    slot: string;
    /** Unix seconds, for the "был(а) …" line. */
    now: number;
    /** Someone is typing here right now. */
    typing?: { userId: number; action: TypingAction } | null;
    /** Unread count across other non-muted, non-archived dialogs. */
    otherUnreadCount?: number;
    /** Jump to the next unread dialog. */
    onnextunread?: () => void;
    onread: (peerId: number) => void;
    onsent: (message: Message) => void;
    oninfo: () => void;
    onclean?: () => void;
    forumTopic?: ForumTopic | null;
    onforum?: () => void;
    onforumresult?: (topicId: number, messageId: number) => void;
    onforumread?: (topicId: number, maxId: number) => void;
  } = $props();

  // Main keys the mounted chat by account, peer and topic.
  // svelte-ignore state_referenced_locally
  const topicId = forumTopic?.id ?? null;
  const scopeUnread = $derived(forumTopic?.unread ?? dialog.unread);
  let topicNextBeforeId: number | null = null;
  let topicReadSent = 0;

  const PAGE = 50;
  // Props can outlive an async continuation by one microtask; this immutable
  // copy is the account every send from this mounted chat must keep using.
  // svelte-ignore state_referenced_locally
  const accountSlot = slot;
  const menuOwner = Symbol("chat");
  const { revocable, revocablePromise, revokeAll } = createRevocableScope();

  /** How the backend names a custom emoji reaction: this, then its document ID. */
  const CUSTOM = "custom:";
  /** A paid (Telegram Stars) reaction: shown, but never set from here. */
  const PAID = "paid";

  /**
   * The reactions to draw. Unless custom emoji are switched on, they are not
   * fetched at all and are counted together as one sparkle.
   */
  function shownReactions(list: Message["reactions"]): Message["reactions"] {
    if (prefs.customEmoji) return list;
    const plain = list.filter((reaction) => reaction.emoji && !reaction.emoji.startsWith(CUSTOM));
    const custom = list.filter((reaction) => !reaction.emoji || reaction.emoji.startsWith(CUSTOM));
    if (custom.length === 0) return plain;
    return [
      ...plain,
      {
        emoji: "",
        count: custom.reduce((sum, reaction) => sum + reaction.count, 0),
        mine: custom.some((reaction) => reaction.mine),
      },
    ];
  }

  function aggregateReactions(parts: Message[]): {
    list: Message["reactions"];
    targetByEmoji: Map<string, Message>;
  } {
    const byEmoji = new Map<
      string,
      {
        emoji: string;
        count: number;
        mine: boolean;
        recentByPeer: Map<number, { peerId: number; date: number }>;
      }
    >();
    const targetByEmoji = new Map<string, Message>();
    for (const part of parts) {
      for (const r of part.reactions) {
        let entry = byEmoji.get(r.emoji);
        if (!entry) {
          entry = {
            emoji: r.emoji,
            count: 0,
            mine: false,
            recentByPeer: new Map(),
          };
          byEmoji.set(r.emoji, entry);
          targetByEmoji.set(r.emoji, part);
        } else if (r.mine) {
          targetByEmoji.set(r.emoji, part);
        }
        entry.count += r.count;
        entry.mine = entry.mine || r.mine;
        for (const rec of r.recent ?? []) {
          const prev = entry.recentByPeer.get(rec.peerId);
          if (!prev || rec.date > prev.date) {
            entry.recentByPeer.set(rec.peerId, { peerId: rec.peerId, date: rec.date });
          }
        }
      }
    }
    const list: Message["reactions"] = [];
    for (const entry of byEmoji.values()) {
      const recent = [...entry.recentByPeer.values()]
        .sort((a, b) => b.date - a.date)
        .slice(0, 3);
      list.push({
        emoji: entry.emoji,
        count: entry.count,
        mine: entry.mine,
        ...(recent.length > 0 ? { recent } : {}),
      });
    }
    return { list, targetByEmoji };
  }
  /** Start fetching older messages this close to the top, in pixels. */
  const LOAD_MARGIN = 300;
  /** Closer than this to the end counts as "at the bottom". Small: a wide margin
   *  re-pins the view on every content resize while the user scrolls near the
   *  end, trapping them at the bottom. */
  const BOTTOM_MARGIN = 8;
  const URL_PATTERN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

  // Oldest first, the order they are drawn in.
  let messages = $state.raw<Message[]>([]);
  let freshMsgIds = $state.raw(new Set<number>());
  const freshTimers = new Map<number, ReturnType<typeof setTimeout>>();

  function markFreshMessage(id: number) {
    if (destroyed) return;
    if (typeof document !== "undefined" && document.documentElement.dataset.eco === "true") return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return;
    }
    const existing = freshTimers.get(id);
    if (existing !== undefined) clearTimeout(existing);
    const next = new Set(freshMsgIds);
    next.add(id);
    freshMsgIds = next;
    freshTimers.set(
      id,
      setTimeout(() => {
        freshTimers.delete(id);
        if (destroyed || !freshMsgIds.has(id)) return;
        const copy = new Set(freshMsgIds);
        copy.delete(id);
        freshMsgIds = copy;
      }, 320),
    );
  }
  let saveDeleted = $state(false);
  let saveTtl = $state(false);
  /** Ghost read: burning an INCOMING ephemeral still sends a read receipt
   * (the deliberate exception that starts the server's destroy timer), so
   * the burn Confirm must warn about it when this is on. */
  let ghostRead = $state(false);
  let stripOnPaste = $state(true);
  /** Show the original date in forward headers (dateOfForwardedMsg). */
  let dateOfForwardedMsg = $state(true);
  /** Show poll results before voting (showResultsBeforeVoting). */
  let showResultsBeforeVoting = $state(true);
  // The settings overlay does not unmount this chat, so open()'s snapshot
  // goes stale: follow the live settings whenever Main hands them over.
  // Seconds and tracking-on-open live in module globals — not duplicated here.
  $effect(() => {
    if (!appSettings) return;
    const eff = effectivePrivacy(appSettings, accountSlot);
    if (eff) {
      saveDeleted = eff.saveDeleted;
      saveTtl = eff.saveTtl;
      ghostRead = eff.ghostRead;
    }
    stripOnPaste = appSettings.stripTrackingOnPaste;
    dateOfForwardedMsg = appSettings.dateOfForwardedMsg;
    showResultsBeforeVoting = appSettings.showResultsBeforeVoting;
  });
  /** AyuMode spy: when the other side last read our messages here. */
  let readAt = $state<number | null>(null);
  /** Live watermark of OUR messages read by the other side. The dialog prop
   *  can lag: a chat opened from search starts as a stub with readOutbox 0. */
  let readBox = $state(0);
  let approxActivity = $state<ApproxActivity | null>(null);
  let translations = $state<Record<number, TranslatedMessage>>({});
  let translatingIds = $state<Record<number, boolean>>({});
  let pollTranslations = $state<Record<number, TranslatedPoll>>({});
  let translatingPollIds = $state<Record<number, boolean>>({});
  let autoTranslateOverride = $state<boolean | null>(null);
  const autoTranslateEnabled = $derived(
    autoTranslateOverride ?? Boolean(appSettings?.autoTranslateChatsBySlot?.[accountSlot]?.includes(dialog.id)),
  );
  const autoTranslateTried = new Set<number>();
  let autoTranslateGen = 0;
  let autoTranslateActive = 0;
  const autoTranslateQueue: Array<{ msg: Message; gen: number; reqPeer: number; reqSlot: string }> = [];
  let pendingMediaConfirm = $state<{
    files: File[];
    caption: string;
    asPhoto: boolean;
    kind: "sticker" | "gif";
  } | null>(null);
  let adminConfirm = $state<{ kind: "ban" | "purge"; userId: number; label: string } | null>(null);
  let cachedSelfId = $state<number | null>(null);
  let avatarHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let peerTint = $state("#65aadd");
  let appliedRecordMute = false;

  let peerTintKey = "";
  $effect(() => {
    const pid = dialog.id;
    const photoId = dialog.photoId;
    const slotCopy = accountSlot;
    const enabled = prefs.peerTintedGlass;
    const key = `${slotCopy}:${pid}:${photoId ?? ""}:${enabled ? 1 : 0}`;
    if (key === peerTintKey) return;
    peerTintKey = key;
    const fb = fallbackPeerTint(pid);
    peerTint = fb;
    if (!enabled || !photoId) return;
    let live = true;
    void Promise.resolve(avatarUrl(pid, photoId, slotCopy))
      .then((url) => {
        if (!live || !url) return;
        return extractImageDominantHex(url, fb).then((hex) => {
          if (live) peerTint = hex;
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  });

  $effect(() => {
    if (recording && prefs.muteSystemOnRecord) {
      stopAudio();
      if (typeof document !== "undefined") {
        document.querySelectorAll("audio, video").forEach((m) => {
          try {
            (m as HTMLMediaElement).pause();
          } catch {
            // ignore
          }
        });
      }
      if (!appliedRecordMute) {
        appliedRecordMute = true;
        void setRecordingAudioMute(true).catch(() => {
          appliedRecordMute = false;
        });
      }
    } else if (appliedRecordMute) {
      appliedRecordMute = false;
      void setRecordingAudioMute(false).catch(() => {
        appliedRecordMute = true;
      });
    }
  });

  $effect(() => {
    if (commentsPost) void CommentsPanelLazy.load();
    if (fullAudioOpen && activeAudioMessage && activeAudioPlayer) void FullAudioPlayerModalLazy.load();
    if (recording) void VoiceRecorderLazy.load();
    if (emojiOpen) void EmojiPickerLazy.load();
    if (photoPickerOpen) void PhotoPickerModalLazy.load();
    if (picked) void SendFilesLazy.load();
    if (richEditorOpen) void RichEditorModalLazy.load();
    if (scheduleOpen) void ScheduleSendModalLazy.load();
    if (pollModalOpen) void CreatePollModalLazy.load();
    if (viewer) void MediaViewerLazy.load();
  });

  function cancelAvatarHold() {
    if (avatarHoldTimer !== null) {
      clearTimeout(avatarHoldTimer);
      avatarHoldTimer = null;
    }
  }

  function startAvatarHold(event: PointerEvent, userId: number, label: string) {
    if (event.button !== 0) return;
    cancelAvatarHold();
    const synth = { clientX: event.clientX, clientY: event.clientY } as MouseEvent;
    avatarHoldTimer = setTimeout(() => {
      avatarHoldTimer = null;
      openMemberAdminMenu(synth, userId, label);
    }, 500);
  }

  $effect(() => {
    const job = startAccountJob(accountSlot);
    cachedSelfId = null;
    void resolveSelfPeerId().then((id) => {
      if (jobLive(job)) cachedSelfId = id;
    });
  });

  let lastResetKey = "";
  $effect(() => {
    const resetKey = `${accountSlot}:${peerId}:${topicId ?? "all"}`;
    if (resetKey === lastResetKey) return;
    lastResetKey = resetKey;
    cancelAvatarHold();
    translations = {};
    translatingIds = {};
    pollTranslations = {};
    translatingPollIds = {};
    autoTranslateOverride = null;
    autoTranslateTried.clear();
    translateReqVersions.clear();
    pollTranslateReqVersions.clear();
    deletedDuringLoadIds.clear();
    autoTranslateGen += 1;
    autoTranslateQueue.length = 0;
    pendingMediaConfirm = null;
    adminConfirm = null;
    pickedCaption = "";
  });

  const hasTranslations = $derived(Object.keys(translations).length > 0);
  const translateReqVersions = new Map<number, number>();
  const pollTranslateReqVersions = new Map<number, number>();
  let autoTranslateToggleSeq = 0;

  function itemTranslation(parts: Message[], fallbackId: number): TranslatedMessage | undefined {
    if (!hasTranslations) return undefined;
    for (const part of parts) {
      const tr = translations[part.id];
      if (tr) return tr;
    }
    return translations[fallbackId];
  }

  async function translateSingleMessage(msg: Message, force = false) {
    if (!msg.text?.trim() || translatingIds[msg.id]) return;
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    const ver = (translateReqVersions.get(msg.id) ?? 0) + 1;
    translateReqVersions.set(msg.id, ver);
    translatingIds = { ...translatingIds, [msg.id]: true };
    try {
      const res = await api.translateMessage(reqPeer, msg.id, { slot: reqSlot, force });
      if (peerId === reqPeer && accountSlot === reqSlot && translateReqVersions.get(msg.id) === ver) {
        translations = { ...translations, [msg.id]: res };
      }
    } catch (err) {
      if (peerId === reqPeer && accountSlot === reqSlot) showToast(describeError(err));
    } finally {
      if (translateReqVersions.get(msg.id) === ver) {
        const next = { ...translatingIds };
        delete next[msg.id];
        translatingIds = next;
      }
    }
  }

  async function translateSinglePoll(msg: Message) {
    if (pollTranslations[msg.id]) {
      const next = { ...pollTranslations };
      delete next[msg.id];
      pollTranslations = next;
      return;
    }
    if (translatingPollIds[msg.id]) return;
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    const ver = (pollTranslateReqVersions.get(msg.id) ?? 0) + 1;
    pollTranslateReqVersions.set(msg.id, ver);
    translatingPollIds = { ...translatingPollIds, [msg.id]: true };
    try {
      const res = await api.translatePoll(reqPeer, msg.id, reqSlot);
      if (peerId === reqPeer && accountSlot === reqSlot && pollTranslateReqVersions.get(msg.id) === ver) {
        pollTranslations = { ...pollTranslations, [msg.id]: res };
      }
    } catch (err) {
      if (peerId === reqPeer && accountSlot === reqSlot) showToast(describeError(err));
    } finally {
      if (pollTranslateReqVersions.get(msg.id) === ver) {
        const next = { ...translatingPollIds };
        delete next[msg.id];
        translatingPollIds = next;
      }
    }
  }

  async function toggleChatAutoTranslate() {
    const target = !autoTranslateEnabled;
    const seq = ++autoTranslateToggleSeq;
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    autoTranslateOverride = target;
    try {
      const updated = await api.toggleChatAutoTranslate(reqPeer, target, reqSlot);
      if (destroyed || peerId !== reqPeer || accountSlot !== reqSlot || seq !== autoTranslateToggleSeq) return;
      autoTranslateOverride = null;
      onsettingsUpdated?.(updated);
      showToast(target ? "Автоперевод чата включён" : "Автоперевод чата выключен");
    } catch (err) {
      if (!destroyed && peerId === reqPeer && accountSlot === reqSlot && seq === autoTranslateToggleSeq) {
        autoTranslateOverride = !target;
        showToast(describeError(err));
      }
    }
  }

  function pumpAutoTranslateQueue() {
    while (autoTranslateActive < 3 && autoTranslateQueue.length > 0) {
      const job = autoTranslateQueue.shift()!;
      if (job.gen !== autoTranslateGen || peerId !== job.reqPeer || accountSlot !== job.reqSlot) {
        autoTranslateTried.delete(job.msg.id);
        continue;
      }
      if (translatingIds[job.msg.id]) {
        continue;
      }
      const ver = (translateReqVersions.get(job.msg.id) ?? 0) + 1;
      translateReqVersions.set(job.msg.id, ver);
      autoTranslateActive += 1;
      void api
        .translateMessage(job.reqPeer, job.msg.id, { slot: job.reqSlot })
        .then((res) => {
          if (
            job.gen !== autoTranslateGen ||
            peerId !== job.reqPeer ||
            accountSlot !== job.reqSlot ||
            translateReqVersions.get(job.msg.id) !== ver
          ) {
            return;
          }
          translations = { ...translations, [job.msg.id]: res };
        })
        .catch(() => {
          // Allow manual retry without thrashing auto-translate.
        })
        .finally(() => {
          autoTranslateActive -= 1;
          pumpAutoTranslateQueue();
        });
    }
  }

  $effect(() => {
    const enabled = autoTranslateEnabled;
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    if (!enabled) {
      autoTranslateGen += 1;
      for (const item of autoTranslateQueue) autoTranslateTried.delete(item.msg.id);
      autoTranslateQueue.length = 0;
      return;
    }
    const gen = autoTranslateGen;
    const visibleParts = grouped.flatMap((g) => g.parts);
    const candidates = visibleParts
      .slice(-15)
      .filter(
        (m) =>
          !m.outgoing &&
          !m.deleted &&
          Boolean(m.text?.trim()) &&
          !autoTranslateTried.has(m.id) &&
          !untrack(() => Boolean(translations[m.id])),
      );
    if (candidates.length === 0) return;
    if (autoTranslateTried.size > 500) autoTranslateTried.clear();
    for (const msg of candidates) {
      autoTranslateTried.add(msg.id);
      autoTranslateQueue.push({ msg, gen, reqPeer, reqSlot });
    }
    pumpAutoTranslateQueue();
  });

  async function runMemberAdminAction(
    kind: "mute1h" | "mute24h" | "kick" | "ban" | "purge",
    userId: number,
    label: string,
  ) {
    const job = startAccountJob(accountSlot);
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      if (kind === "mute1h") {
        await api.restrictMember(reqPeer, userId, nowSec + 3600, reqSlot);
        if (!destroyed && jobLive(job)) showToast(`${label}: мут на 1 час`);
      } else if (kind === "mute24h") {
        await api.restrictMember(reqPeer, userId, nowSec + 86400, reqSlot);
        if (!destroyed && jobLive(job)) showToast(`${label}: мут на 24 часа`);
      } else if (kind === "kick") {
        await api.kickMember(reqPeer, userId, reqSlot);
        if (!destroyed && jobLive(job)) showToast(`${label}: исключён`);
      } else if (kind === "ban") {
        await api.banMember(reqPeer, userId, true, reqSlot);
        if (!destroyed && jobLive(job)) showToast(`${label}: заблокирован`);
      } else {
        await api.deleteUserMessages(reqPeer, userId, reqSlot);
        if (!destroyed && jobLive(job)) showToast(`${label}: сообщения удалены`);
      }
    } catch (err) {
      if (!destroyed && jobLive(job)) showToast(describeError(err));
    }
  }

  function openMemberAdminMenu(event: MouseEvent, userId: number, label: string) {
    if (destroyed || dialog.kind !== "group" || !Number.isSafeInteger(userId) || userId <= 0) return;
    if (userId === dialog.id || (cachedSelfId !== null && userId === cachedSelfId)) return;
    openMenu(
      event,
      [
        {
          label: `Замутить ${label} (1 ч)`,
          icon: "mute",
          action: () => void runMemberAdminAction("mute1h", userId, label),
        },
        {
          label: "Замутить (24 ч)",
          icon: "mute",
          action: () => void runMemberAdminAction("mute24h", userId, label),
        },
        {
          label: "Исключить (кик)",
          icon: "leave",
          action: () => void runMemberAdminAction("kick", userId, label),
        },
        {
          label: "Забанить",
          icon: "shield",
          danger: true,
          action: () => {
            adminConfirm = { kind: "ban", userId, label };
          },
        },
        {
          label: "Удалить все сообщения участника",
          icon: "clear",
          danger: true,
          action: () => {
            adminConfirm = { kind: "purge", userId, label };
          },
        },
      ],
      null,
      menuOwner,
    );
  }

  async function openMentionUsernameAdminMenu(event: MouseEvent, username: string, label: string) {
    const clean = username.replace(/^@+/, "");
    if (!clean || dialog.kind !== "group") return;
    if (selfUsername && clean.toLowerCase() === selfUsername.toLowerCase()) return;
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    const job = startAccountJob(reqSlot);
    try {
      const chat = await api.resolveUsername(clean, reqSlot);
      if (destroyed || !jobLive(job) || peerId !== reqPeer || accountSlot !== reqSlot) return;
      if (chat.kind === "user" && chat.id > 0) {
        openMemberAdminMenu(event, chat.id, label || chat.title || `@${clean}`);
      }
    } catch {
      // Ignore unresolvable handles.
    }
  }

  const compactDayFormat = new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit" });
  function formatCompactDayTime(unixSeconds: number): string {
    return `${compactDayFormat.format(unixSeconds * 1000)} ${formatTime(unixSeconds)}`;
  }

  function approxActivityTitle(a: ApproxActivity): string {
    if (a.source === "group") {
      return a.chatTitle
        ? `Последняя активность: сообщение в группе «${a.chatTitle}»`
        : "Последняя активность: сообщение в группе";
    }
    if (a.source === "dm") return "Последняя активность: сообщение в ЛС";
    if (a.source === "read") return "Последняя активность: прочтение";
    if (a.source === "typing") return "Последняя активность: набор текста";
    if (a.source === "online") return "Последняя активность: был(а) в сети";
    return "Приблизительное время активности";
  }

  $effect(() => {
    if (dialog.kind === "user" && typing && typing.userId === peerId) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (!approxActivity || nowSec > approxActivity.at) {
        approxActivity = { at: nowSec, source: "typing", chatTitle: null };
      }
    }
  });
  /** Sorted suffix-min receipt index for O(log N) per-message read timestamp lookup. */
  let receiptsAsc = $state.raw<{ maxId: number; minAt: number }[]>([]);

  function buildReceiptsAsc(rows: { maxId: number; at: number }[]): { maxId: number; minAt: number }[] {
    if (rows.length === 0) return [];
    const byId = new Map<number, number>();
    for (const r of rows) {
      const prev = byId.get(r.maxId);
      if (prev === undefined || r.at < prev) byId.set(r.maxId, r.at);
    }
    const arr = [...byId.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([maxId, minAt]) => ({ maxId, minAt }));
    for (let i = arr.length - 2; i >= 0; i--) {
      if (arr[i + 1].minAt < arr[i].minAt) arr[i].minAt = arr[i + 1].minAt;
    }
    return arr;
  }

  function receiptReadAt(msgId: number): number | null {
    const arr = receiptsAsc;
    if (arr.length === 0) return null;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid].maxId < msgId) lo = mid + 1;
      else hi = mid;
    }
    return lo < arr.length ? arr[lo].minAt : null;
  }
  let loading = $state(true);
  let loadingOlder = $state(false);
  /** The server has nothing older than what is shown. */
  let reachedStart = $state(false);
  // Tracks live edits landing DURING the head history request so the stale
  // snapshot cannot roll them back (a second edit keeps edited=true, so a
  // boolean heuristic cannot establish recency — the id set does).
  let headRefreshPending = false;
  let liveEditedIds = new Set<number>();
  let headScroll: { top: number; moved: boolean } | null = null;
  let error = $state("");
  // svelte-ignore state_referenced_locally
  let draft = $state(initialDraft);
  /** First unread message when the chat was opened, marked with a divider. */
  let unreadFrom = $state<number | null>(null);
  let sending = $state(false);
  let atBottom = $state(true);
  /** Messages that arrived while the user was reading older ones. */
  let unseen = $state(0);
  /** The full-window viewer for a photo or a video. */
  type Viewer = ViewerState;
  // Raw: `view` compares it by identity to drop the result of a viewer
  // that was closed meanwhile, which a deep proxy would break.
  let viewer = $state.raw<Viewer | null>(null);
  /** Bytes of the viewed file downloaded so far. */
  let viewerBytes = $state(0);
  /** Files being saved or saved to Downloads, by message ID. */
  let saves = $state<Record<number, { path: string; busy: boolean; error: string }>>({});
  /** Attachment kinds that are a file one can keep. */
  const SAVABLE = new Set(["photo", "video", "gif", "round", "voice", "audio", "document", "sticker"]);
  /** Special message kinds rendered as informative cards instead of broken file downloads. */
  const SPECIAL_MEDIA = new Set([
    "paid_media",
    "story",
    "giveaway",
    "giveaway_results",
    "todo",
    "game",
    "invoice",
    "video_stream",
    "widget",
    "unsupported",
  ]);
  /** Audio players that were started, by message ID. */
  let audio = $state<
    Record<
      number,
      { src: string; loading: boolean; error: string; position: number; duration: number; playing: boolean }
    >
  >({});
  /** Only one <audio> element is mounted at a time; switching unmounts the
   * previous player and frees its buffer (the cached src string stays). */
  let activeAudioId = $state<number | null>(null);
  let fullAudioOpen = $state(false);
  let audioEl = $state<HTMLAudioElement>();
  let playbackRate = $state<1 | 1.5 | 2>(1);
  /** The round video note currently playing (only one at a time). */
  let roundActive = $state<number | null>(null);

  $effect(() => {
    if (audioEl) audioEl.playbackRate = playbackRate;
  });

  // Pause the voice player when the window is hidden (rounds pause themselves).
  $effect(() => {
    const update = () => {
      if (document.visibilityState !== "visible") audioEl?.pause();
    };
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  });

  /** Quick reactions offered in the message menu. */
  const QUICK = ["👍", "❤", "🔥", "😁", "😱", "😢", "🙏"];
  /** Reactions this chat allows: `null` any, a list only these; unknown at first. */
  let allowed = $state.raw<string[] | null>(null);

  /** The quick reactions for the menu: the usual ones the chat allows first. */
  function quickReactions(): string[] {
    if (!allowed) return QUICK;
    const usual = QUICK.filter((emoji) => allowed?.includes(emoji));
    const others = allowed.filter((emoji) => !QUICK.includes(emoji));
    return [...usual, ...others].slice(0, QUICK.length);
  }
  /** The message the next send replies to. */
  let replyTo = $state.raw<Message | null>(null);
  /** The message whose text is being edited in the input. */
  let editing = $state.raw<Message | null>(null);
  /** A voice note is being recorded: the recorder replaces the footer. */
  let recording = $state(false);
  /** What was typed before editing began; restored afterwards. */
  let savedDraft = "";
  let confirmDel = $state<{
    ids: number[];
    checkbox: string;
    secondCheckbox: string;
    secondChecked: boolean;
  } | null>(null);
  /** Expand confirmation for collapsed sticker runs or large spam bursts (>= 8). */
  let confirmSpamExpand = $state<{
    key: number;
    count: number;
    isSticker: boolean;
    x: number;
    y: number;
  } | null>(null);
  /** Wave 6 plugins state: AdBlock reveal, Neural Typing live IDs, Round detector modal, Channel status, UndoSend. */
  let revealedAdIds = $state(new Set<number>());
  let revealedPluginIds = $state(new Set<number>());
  let liveStreamIds = $state(new Set<number>());
  let roundReportModal = $state<{ title: string; body: string } | null>(null);
  let channelStatus = $state<ChannelStatus | null>(null);
  let channelJoinBusy = $state(false);
  let localChannelBusy = $state(false);
  let undoSendJob = $state<{
    mode: "delayed" | "revoke";
    text: string;
    reply: Message | null;
    source: string;
    sentIds: number[];
    remainingMs: number;
    totalMs: number;
  } | null>(null);
  const pendingUndoDraft = $derived(undoSendJob?.mode === "delayed" ? undoSendJob.source : "");
  let undoSendTimer: ReturnType<typeof setInterval> | null = null;
  /** Burn confirmation for self-destructing messages (irreversible). */
  let confirmBurn = $state<{ ids: number[] } | null>(null);
  /** Edit confirmation for a message whose formatting the draft cannot keep
   * (N-07): entering edit mode would silently drop those entities. */
  let confirmEdit = $state.raw<Message | null>(null);
  /** Burning an INCOMING ephemeral calls messages.ReadMessageContents, which
   * sends a read receipt and starts the server's destroy timer EVEN under
   * ghost_read (a deliberate exception — see chats.rs burn_ephemeral). The
   * burn is an explicit user action, so we do not block it; we only inform.
   * True when ghost_read is on and any message being burned is incoming. */
  const burnSendsReceipt = $derived.by(() => {
    const job = confirmBurn;
    if (!ghostRead || !job) return false;
    return messages.some((message) => !message.outgoing && job.ids.includes(message.id));
  });
  /** AyuMode edit history overlay. Raw so a late fetch result can be dropped
   * by identity when the user closed the overlay meanwhile (as the viewer). */
  let revisionsOverlay = $state.raw<{
    messageId: number;
    items: Revision[];
    loading: boolean;
    error: string;
  } | null>(null);
  /** Local message-info card opened from the context menu. */
  type MessageInfoState = {
    message: Message;
    readAt: number | null;
    lastSeen: LastSeen | null;
    participants: ReadParticipant[];
    reactions: MessageReactionEntry[];
    loadingExtra: boolean;
    techOpen: boolean;
    techLoading: boolean;
    techError: string;
    techDetails: MessageTechnicalDetails | null;
    exportBusy: boolean;
  };
  let messageInfo = $state.raw<MessageInfoState | null>(null);
  let infoSeq = 0;
  function closeMessageInfo() {
    infoSeq += 1;
    messageInfo = null;
  }
  /** Active channel post comments panel. */
  let commentsPost = $state.raw<Message | null>(null);

  let scroller = $state<HTMLDivElement>();
  let content = $state<HTMLDivElement>();
  let input = $state<HTMLTextAreaElement>();
  let searchBtnEl = $state<HTMLButtonElement>();
  const sendMode = $derived(draft.trim() !== "" || Boolean(editing));
  let topChromeEl = $state<HTMLDivElement>();
  let bottomChromeEl = $state<HTMLDivElement>();
  let topInset = $state(0);
  let bottomInset = $state(0);

  // This component is re-created per chat (`{#key}` in Main), so the props
  // read here never change during its lifetime.
  // svelte-ignore state_referenced_locally
  const peerId = dialog.id;
  // svelte-ignore state_referenced_locally
  const showSenders = dialog.kind === "group";
  const showAvatarColumn = $derived(
    dialog.kind === "group" || (dialog.kind === "user" && prefs.avatarInDm),
  );

  let lookerNowMs = $state(Date.now());
  const activeLookerEntry = $derived(
    prefs.theLookerEnabled && dialog.kind === "user"
      ? getLookerEntry(accountSlot, peerId)
      : null,
  );
  $effect(() => {
    const entry = activeLookerEntry;
    if (
      !entry ||
      entry.peerId === dialog.id ||
      entry.action === "message" ||
      entry.action === "read" ||
      Date.now() - entry.at >= 9000
    ) {
      return;
    }
    lookerNowMs = Date.now();
    const timer = setInterval(() => {
      const t = Date.now();
      lookerNowMs = t;
      if (t - entry.at >= 9000) clearInterval(timer);
    }, 2000);
    return () => clearInterval(timer);
  });

  function isApproxPresenceKind(kind: NonNullable<Dialog["presence"]>["kind"] | undefined): boolean {
    return kind === "recently" || kind === "week" || kind === "month" || kind === "hidden";
  }

  const isApproxPresence = $derived(
    dialog.kind === "user" && isApproxPresenceKind(dialog.presence?.kind),
  );
  let approxFetchKey = "";
  $effect(() => {
    if (!isApproxPresence) return;
    const key = `${accountSlot}:${peerId}`;
    if (approxFetchKey === key && approxActivity !== null) return;
    approxFetchKey = key;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    api.userApproxActivity(peerId, accountSlot).then(
      revocable((res) => {
        if (jobLive(job) && res && res.at > 0 && (!approxActivity || res.at >= approxActivity.at)) {
          approxActivity = res;
        }
      }),
      () => {},
    );
  });

  let expandedSpamKeys = $state.raw<Set<number>>(new Set());
  let prevAntiSpamPref = prefs.antiSpamCollapse;
  let prevSmartFloodPref = prefs.smartFloodCollapse;
  $effect(() => {
    const anti = prefs.antiSpamCollapse;
    const flood = prefs.smartFloodCollapse;
    if (anti !== prevAntiSpamPref || flood !== prevSmartFloodPref) {
      prevAntiSpamPref = anti;
      prevSmartFloodPref = flood;
      expandedSpamKeys = new Set();
    }
  });
  function toggleSpamExpand(key: number) {
    const next = new Set(expandedSpamKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    expandedSpamKeys = next;
  }

  const TRANSCRIPT_CACHE_MAX = 40;
  let transcripts = $state.raw<Map<number, { text: string; open: boolean }>>(new Map());
  let transcribingIds = $state.raw<Set<number>>(new Set());

  function isTranscribable(m: Message): boolean {
    return m.kind === "voice" || m.kind === "round" || m.kind === "audio" || m.kind === "video";
  }

  function setTranscriptEntry(id: number, entry: { text: string; open: boolean }) {
    const next = new Map(transcripts);
    if (next.has(id)) next.delete(id);
    next.set(id, entry);
    while (next.size > TRANSCRIPT_CACHE_MAX) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    transcripts = next;
  }

  async function runTranscribe(message: Message, quoteIntoReply = false) {
    if (message.exportProtected) {
      showToast("Медиа защищено от копирования");
      return;
    }
    const apiKey = prefs.groqApiKey.trim();
    if (!apiKey) {
      showToast("Укажите Groq API ключ в Настройках");
      return;
    }
    const cached = transcripts.get(message.id);
    if (cached) {
      if (quoteIntoReply) {
        startReply(message);
        draft = cached.text;
        await tick();
        input?.focus();
      } else {
        setTranscriptEntry(message.id, { ...cached, open: !cached.open });
      }
      return;
    }
    if (transcribingIds.has(message.id)) return;
    const nextBusy = new Set(transcribingIds);
    nextBusy.add(message.id);
    transcribingIds = nextBusy;
    const job = startAccountJob(accountSlot);
    const capturedDraft = draft;
    const capturedDraftRev = draftRevision;
    const capturedReply = replyTo;
    try {
      const rawLang = prefs.groqLanguage.trim();
      const lang = rawLang && rawLang !== "auto" ? rawLang : null;
      const model = prefs.groqModel.trim() || "whisper-large-v3-turbo";
      const rawText = (await transcribeMedia(peerId, message.id, apiKey, model, lang, accountSlot)).trim();
      if (!jobLive(job) || destroyed) return;
      const value = rawText || "(пустая расшифровка)";
      setTranscriptEntry(message.id, { text: value, open: true });
      if (quoteIntoReply) {
        if (draft === capturedDraft && draftRevision === capturedDraftRev && replyTo === capturedReply) {
          startReply(message);
          draft = value;
          await tick();
          input?.focus();
        } else {
          showToast("Расшифровка сохранена");
        }
      }
    } catch (err) {
      if (jobLive(job) && !destroyed) showToast(describeError(err));
    } finally {
      const done = new Set(transcribingIds);
      done.delete(message.id);
      transcribingIds = done;
    }
  }

  /** A bubble: one message, or several that form an album. */
  type Item = {
    key: number;
    first: Message;
    parts: Message[];
    text: string;
    /** Drawn on the right: own messages, and everything in «Избранное». */
    out: boolean;
    /** First bubble of a multi-message same-sender run. */
    head: boolean;
    /** Continues the run of the previous bubble (small gap above). */
    joined: boolean;
    /** Last of its run: gets the tail corner. */
    tail: boolean;
  };

  // Same reasoning as above: constant for the lifetime of the component.
  // svelte-ignore state_referenced_locally
  const saved = dialog.kind === "saved";
  /** Longest pause inside one run of a group member's messages, in seconds. */
  const RUN_GAP = 300;
  /** Name colours by sender, Telegram's order, tuned for the dark background. */
  const NAME_COLORS = ["#ff7a7a", "#ffa94d", "#b794f6", "#6fd388", "#4fd1d9", "#6ab3f3", "#ff85b8"];
  /** Darkened light-theme palette so sender names clear 4.5:1 on white bubbles. */
  const NAME_COLORS_LIGHT = ["#c42b2b", "#a34f00", "#6941b8", "#187a34", "#0e6e78", "#165ea8", "#b22864"];

  function nameColor(senderId: number | null): string {
    return NAME_COLORS[Math.abs(senderId ?? 0) % NAME_COLORS.length];
  }

  function nameColorLight(senderId: number | null): string {
    return NAME_COLORS_LIGHT[Math.abs(senderId ?? 0) % NAME_COLORS_LIGHT.length];
  }

  function hasImage(message: Message): boolean {
    return message.imageW > 0 && message.imageH > 0;
  }

  /** Visual media that renders inline (MessageImage) instead of a file card.
   *  Normal media carries dims; TTL/ephemeral media has none (describe gates
   *  it) but still plays — a preserved copy locally, live TTL once save_ttl
   *  lifts the download gate. Without this every self-destructing photo /
   *  video / round fell into the "Сохранено · показать в папке" card. */
  function inlineMedia(message: Message): boolean {
    // A video note is always a round player, even without thumbnail dims.
    if (message.kind === "round") return true;
    if (hasImage(message)) return true;
    const visual =
      message.kind === "photo" ||
      message.kind === "video" ||
      message.kind === "round" ||
      message.kind === "gif";
    if (!visual) return false;
    return (message.deleted && !!message.mediaPath) || !!message.ephemeral;
  }

  /** Has a bubble to join to a run (stickers and service lines do not). */
  function bubbled(message: Message): boolean {
    return message.kind !== "service" && !(message.kind === "sticker" && hasImage(message));
  }

  function continues(prev: Item, next: Item): boolean {
    const a = prev.parts[prev.parts.length - 1];
    const b = next.first;
    if (!bubbled(a) || !bubbled(b) || prev.out !== next.out) return false;
    if (dayKey(a.date) !== dayKey(b.date)) return false;
    if (showSenders && !next.out) return a.senderId === b.senderId && b.date - a.date <= RUN_GAP;
    return true;
  }

  const grouped = $derived.by(() => {
    const result: Item[] = [];
    const hideFrom = appSettings?.hideBlockedMessages ? blockedPeersFor(accountSlot) : null;
    const hideReplies = appSettings?.hideBlockedReplies ?? false;
    for (const message of messages) {
      if (hideFrom && hiddenByBlockList(
        message,
        hideFrom,
        hideReplies,
        hideReplies && message.replyToId !== null
          ? quoteForBlockList(message.replyToId, byId.get(message.replyToId))
          : undefined,
      )) continue;
      const last = result[result.length - 1];
      if (last && message.groupedId && last.first.groupedId === message.groupedId) {
        last.parts.push(message);
        if (message.text) last.text = last.text ? `${last.text}\n${message.text}` : message.text;
      } else {
        result.push({
          key: message.id,
          first: message,
          parts: [message],
          text: message.text,
          out: saved || message.outgoing,
          head: false,
          joined: false,
          tail: true,
        });
      }
    }
    for (let i = 1; i < result.length; i++) {
      if (continues(result[i - 1], result[i])) {
        result[i].joined = true;
        result[i - 1].tail = false;
      }
    }
    for (const item of result) {
      item.head = !item.joined && !item.tail;
    }
    return result;
  });

  const viewerMedia = $derived(
    grouped
      .flatMap((item) => item.parts)
      .filter(
        (m) => m.kind === "photo" || m.kind === "video" || m.kind === "gif" || m.kind === "round",
      ),
  );
  const viewerIndex = $derived(
    viewer?.message ? viewerMedia.findIndex((m) => m.id === viewer!.message.id) : -1,
  );

  const items = $derived(
    collapseSpamItems(
      grouped,
      prefs.antiSpamCollapse && !isChatFilterExcluded(dialog.kind, prefs),
      expandedSpamKeys,
      {
        smartFlood: prefs.smartFloodCollapse,
        isGroup: dialog.kind === "group" || dialog.kind === "channel",
      },
    ),
  );

  const radarCompiled = $derived(
    prefs.keywordRadarEnabled
      ? getCompiledKeywordRadar(
          prefs.keywordRadarWords,
          prefs.keywordRadarAutoSelf ? selfName : "",
          prefs.keywordRadarAutoSelf ? selfUsername : "",
        )
      : null,
  );

  function matchItemRadar(item: SpamCollapsedItem<Item>): string | null {
    if (item.out || !radarCompiled) return null;
    for (const part of item.parts) {
      if (!part.text) continue;
      let safeText = part.text;
      const spoilerRanges = part.entities.filter((e) => e.kind === "spoiler");
      if (spoilerRanges.length > 0) {
        const chars = part.text.split("");
        for (const sp of spoilerRanges) {
          const end = Math.min(chars.length, sp.offset + sp.length);
          for (let idx = Math.max(0, sp.offset); idx < end; idx++) chars[idx] = " ";
        }
        safeText = chars.join("");
      }
      const hit = matchKeywordRadar(safeText, radarCompiled);
      if (hit) return hit;
    }
    return null;
  }

  const inlineMathHint = $derived(
    prefs.inlineMathEnabled ? extractTrailingInlineMath(draft) : null,
  );

  function applyInlineMath(suffix = "") {
    const match = inlineMathHint;
    if (!match) return;
    draft = `${draft.slice(0, match.start)}${match.value}${suffix}${draft.slice(match.end)}`;
  }

  // Wave 3C: live onComposerChange plugin hook (strictly idle when no active plugin declares it).
  let lastPluginComposerDraft: string | null = null;
  $effect(() => {
    if (!pluginEngine.hasComposerHooks) {
      lastPluginComposerDraft = null;
      return;
    }
    const currentDraft = draft;
    const currentPeerId = peerId;
    const currentKind = dialog.kind === "channel" ? "channel" : dialog.kind === "group" ? "group" : "user";
    const currentSlot = accountSlot;
    const suppressedDraft = lastPluginComposerDraft;
    lastPluginComposerDraft = null;
    if (suppressedDraft !== null && currentDraft === suppressedDraft) {
      return;
    }
    if (!currentDraft) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled || destroyed) return;
      void pluginEngine
        .runComposerChange({
          peerId: currentPeerId,
          chatKind: currentKind,
          draft: currentDraft,
          slot: currentSlot,
        })
        .then((res) => {
          if (cancelled || destroyed || peerId !== currentPeerId || accountSlot !== currentSlot) return;
          if (res.toast) showToast(res.toast);
          if (typeof res.setDraft === "string" && res.setDraft !== draft) {
            lastPluginComposerDraft = res.setDraft;
            draft = res.setDraft;
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  // --- Render windowing (T10): bound DOM/component count regardless of history
  // depth. Only items intersecting the viewport (+overscan) are mounted; the
  // rest are represented by measured-height spacers. Heights are measured per
  // row once mounted; unmeasured rows use an estimate until they render.
  const rowHeights = new Map<number, number>();
  let rowHeightsRevision = $state(0);
  let winTop = $state(0);
  let winHeight = $state(800);
  const rowH = (key: number) => rowHeights.get(key) ?? EST_ROW_H;
  // Rebuild the prefix when items or measured heights change. Batch writes
  // to the height map so publishing a measurement does not copy the cache.
  const layout = $derived.by(() => {
    void rowHeightsRevision;
    const cum = new Float64Array(items.length + 1);
    for (let i = 0; i < items.length; i++) cum[i + 1] = cum[i] + rowH(items[i].key);
    return { cum, total: cum[items.length] };
  });
  /** First index i with cum[i] >= value (cum.length when none). cum is
   *  non-decreasing, so this is a binary search — O(log N) per scroll tick. */
  function lowerBound(cum: Float64Array, value: number): number {
    let lo = 0;
    let hi = cum.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < value) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  // Primitive window edges: Svelte 5 skips the windowed/#each recompute while
  // these numbers are unchanged, so a scroll inside the window stays cheap.
  const winStart = $derived(
    Math.min(items.length, Math.max(0, lowerBound(layout.cum, Math.max(0, winTop - OVERSCAN_PX)) - 1)),
  );
  const winEnd = $derived(
    Math.min(items.length, Math.max(winStart, lowerBound(layout.cum, winTop + winHeight + OVERSCAN_PX))),
  );
  const windowed = $derived.by(() => ({
    start: winStart,
    end: winEnd,
    topPad: layout.cum[winStart],
    bottomPad: Math.max(0, layout.total - layout.cum[winEnd]),
    list: items.slice(winStart, winEnd),
  }));

  let floatingDayVisible = $state(false);
  let floatingDayHovered = $state(false);
  let floatingDayFocused = $state(false);
  let floatingDayTimer: ReturnType<typeof setTimeout> | null = null;

  function clearFloatingDayTimer() {
    if (floatingDayTimer !== null) {
      clearTimeout(floatingDayTimer);
      floatingDayTimer = null;
    }
  }

  function scheduleFloatingDayHide() {
    clearFloatingDayTimer();
    floatingDayTimer = setTimeout(() => {
      floatingDayTimer = null;
      if (!floatingDayHovered && !floatingDayFocused) floatingDayVisible = false;
    }, 1500);
  }

  function showFloatingDay() {
    if (items.length === 0) {
      floatingDayVisible = false;
      clearFloatingDayTimer();
      return;
    }
    floatingDayVisible = true;
    scheduleFloatingDayHide();
  }

  const floatingDayInfo = $derived.by(() => {
    if (items.length === 0) return null;
    const topInsetPx = topInset > 0 ? topInset : (topChromeEl?.offsetHeight ?? 0);
    const probe = Math.max(0, winTop + topInsetPx);
    const lb = lowerBound(layout.cum, probe);
    const idx = Math.min(
      items.length - 1,
      Math.max(0, lb > 0 && (lb >= layout.cum.length || layout.cum[lb] > probe) ? lb - 1 : lb),
    );
    const msg = items[idx].first;
    return {
      label: formatChatDay(formatDay(msg.date), msg.date, prefs.chatWeekdayMode),
      dayKey: dayKey(msg.date),
      date: msg.date,
    };
  });

  let dateJumpOpen = $state(false);
  let dateJumpCustom = $state("");
  let scheduleOpen = $state(false);
  let richEditorOpen = $state(false);
  let p2pMenuOpen = $state(false);
  let p2pBusy = $state(false);
  let scheduleInput = $state("");

  const loadedDayChips = $derived.by(() => {
    const seen = new Set<string>();
    const out: { key: string; label: string; iso: string; date: number }[] = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const msg = items[i].first;
      const key = dayKey(msg.date);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        key,
        label: formatChatDay(formatDay(msg.date), msg.date, prefs.chatWeekdayMode),
        iso: localIsoDate(new Date(msg.date * 1000)),
        date: msg.date,
      });
      if (out.length >= 10) break;
    }
    return out;
  });

  function toggleDateJump() {
    dateJumpOpen = !dateJumpOpen;
    if (dateJumpOpen && !dateJumpCustom) {
      const seed = floatingDayInfo?.date ?? items[items.length - 1]?.first.date ?? now;
      dateJumpCustom = localIsoDate(new Date(seed * 1000));
    }
  }

  function jumpToDate(target: Date) {
    dateJumpOpen = false;
    if (items.length === 0) return;
    const start = new Date(target.getFullYear(), target.getMonth(), target.getDate(), 0, 0, 0, 0);
    const startUnix = Math.floor(start.getTime() / 1000);
    const targetKey = start.toDateString();
    let idx = items.findIndex((it) => dayKey(it.first.date) === targetKey);
    if (idx < 0) idx = items.findIndex((it) => it.first.date >= startUnix);
    if (idx < 0) idx = items.length - 1;
    const targetItem = items[idx];
    if (!targetItem) return;
    if (scroller) {
      const topInsetPx = topInset > 0 ? topInset : (topChromeEl?.offsetHeight ?? 0);
      const offset = Math.max(0, layout.cum[idx] - topInsetPx - 8);
      winTop = offset;
      flushSync();
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: offset, behavior: "smooth" });
      } else {
        setScrollTop(scroller, offset);
      }
    }
    void revealMessage(targetItem.first.id);
  }

  function jumpToIsoDate(iso: string) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
    if (!match) return;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (Number.isNaN(date.getTime())) return;
    dateJumpCustom = iso;
    jumpToDate(date);
  }

  function jumpPresetDays(daysAgo: number, monthsAgo = 0) {
    const d = new Date(now * 1000);
    if (monthsAgo > 0) d.setMonth(d.getMonth() - monthsAgo);
    if (daysAgo > 0) d.setDate(d.getDate() - daysAgo);
    jumpToDate(d);
  }

  $effect(() => {
    if (!dateJumpOpen) return;
    const onDocClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".date-jump-popover, .floating-day, .day-btn")) return;
      dateJumpOpen = false;
    };
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  });

  // --- RAM: release the stripped placeholder off-window --------------------
  // The base64 `stripped` JPEG is the fattest per-row payload. Rows outside the
  // rendered window keep their id/text/deleted flags (quotes, selection and
  // anti-delete need them) but drop the placeholder; MessageImage loads the
  // real picture on re-entry, so the placeholder is only an instant nicety.
  // Deep history only, and one O(n) pass per ~100 scrolled rows.
  const LIGHTEN_MIN_ROWS = 120;
  const LIGHTEN_MARGIN = 60;
  const MAX_LIVE_MESSAGES = 800;
  let lightenStart = -1;
  let lightenEnd = -1;
  let lightenLen = 0;
  $effect(() => {
    const { start, end } = windowed;
    if (messages.length <= LIGHTEN_MIN_ROWS) return;
    if (
      lightenStart >= 0 &&
      Math.abs(start - lightenStart) < 100 &&
      Math.abs(end - lightenEnd) < 100 &&
      Math.abs(messages.length - lightenLen) < 50
    ) {
      return;
    }
    lightenStart = start;
    lightenEnd = end;
    lightenLen = messages.length;
    const list = windowed.list;
    if (list.length === 0) return;
    const firstParts = list[0].parts;
    const lastParts = list[list.length - 1].parts;
    const firstId = firstParts[0]?.id ?? 0;
    const lastId = lastParts[lastParts.length - 1]?.id ?? firstId;
    const release = new Set(
      offWindowStrippedIds(messages, { firstId, lastId }, LIGHTEN_MARGIN),
    );
    if (release.size > 0) {
      for (const message of messages) {
        // `$state.raw` is shallow: this frees bytes on rows that are not mounted
        // and does not invalidate the keyed derived maps (stripped is not keyed).
        if (release.has(message.id)) message.stripped = null;
      }
    }
    if (rowHeights.size > 1600) {
      const liveKeys = new Set(untrack(() => items).map((it) => it.key));
      for (const key of rowHeights.keys()) {
        if (!liveKeys.has(key)) rowHeights.delete(key);
      }
    }
  });

  /** Border-box height of a measured row. contentRect.height is the content-box
   *  (excludes the bubble padding/margin), which drifted the windowing model. */
  function measured(entry: ResizeObserverEntry): number {
    const size = entry.borderBoxSize?.[0]?.blockSize;
    return size ?? (entry.target as HTMLElement).offsetHeight;
  }

  function recordRowHeight(row: HTMLElement, height: number): boolean {
    const key = Number(row.dataset.rowKey);
    if (!Number.isFinite(key) || !Number.isFinite(height) || height <= 0 || Math.abs(height - rowH(key)) <= 0.5) {
      return false;
    }
    rowHeights.set(key, height);
    return true;
  }

  /** The first row whose bottom is below the scroller's top edge — the scroll
   *  anchor. It stays mounted across a window flush (start moves only above it,
   *  end only below it). */
  function firstVisibleRow(): HTMLElement | null {
    if (!content || !scroller) return null;
    const top = scroller.getBoundingClientRect().top + topInset;
    for (const el of content.querySelectorAll<HTMLElement>("[data-row-key]")) {
      if (el.getBoundingClientRect().bottom > top) return el;
    }
    return null;
  }

  let rowObserver: ResizeObserver | null = null;
  let rowFlushRaf = 0;
  const pendingRowSizes = new Map<HTMLElement, number>();
  let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelPendingRowFlush() {
    if (rowFlushRaf) {
      cancelAnimationFrame(rowFlushRaf);
      rowFlushRaf = 0;
    }
    pendingRowSizes.clear();
  }

  // Created lazily on the first observeRow action: Svelte runs actions before
  // the parent's $effect, so an effect-created observer would not exist yet
  // when the first row asks to be observed (T3.2).
  function flushRowMeasurements() {
    rowFlushRaf = 0;
    if (destroyed || pendingRowSizes.size === 0) return;
    let changed = false;
    for (const [el, size] of pendingRowSizes) {
      if (el.isConnected && recordRowHeight(el, size)) changed = true;
    }
    pendingRowSizes.clear();
    if (!changed) return;
    const wasAtBottom = atBottom;
    const anchor = firstVisibleRow();
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
    if (rowHeights.size > items.length + 200) {
      const liveKeys = new Set(items.map((it) => it.key));
      for (const key of rowHeights.keys()) {
        if (!liveKeys.has(key)) rowHeights.delete(key);
      }
    }
    rowHeightsRevision += 1;
    flushSync();
    const liveAtBottom = scroller
      ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < BOTTOM_MARGIN
      : false;
    if (wasAtBottom && liveAtBottom && scroller && scroller.scrollHeight > scroller.clientHeight) {
      setScrollTop(scroller, scroller.scrollHeight);
      winTop = scroller.scrollTop;
      atBottom = true;
    } else if (anchor?.isConnected && scroller) {
      const delta = anchor.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) >= 1) {
        setScrollTop(scroller, Math.max(0, scroller.scrollTop + delta));
        winTop = scroller.scrollTop;
      }
    }
  }
  function ensureRowObserver(): ResizeObserver {
    if (rowObserver) return rowObserver;
    rowObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        pendingRowSizes.set(entry.target as HTMLElement, measured(entry));
      }
      if (!rowFlushRaf && pendingRowSizes.size > 0) {
        rowFlushRaf = requestAnimationFrame(flushRowMeasurements);
      }
    });
    return rowObserver;
  }
  onDestroy(() => {
    cancelPendingRowFlush();
    if (scrollIdleTimer !== null) {
      clearTimeout(scrollIdleTimer);
      scrollIdleTimer = null;
    }
    clearFloatingDayTimer();
    rowObserver?.disconnect();
    rowObserver = null;
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
  });
  // use:observeRow on every row replaces the querySelectorAll observe/unobserve
  // effect: the action observes the row when it mounts and unobserves it on
  // destroy, so the observer never retains a detached DOM subtree.
  function observeRow(el: HTMLElement) {
    const obs = ensureRowObserver();
    obs.observe(el);
    return {
      destroy() {
        obs.unobserve(el);
      },
    };
  }

  function commentsLabel(count?: number | null): string {
    const n = count ?? 0;
    if (n <= 0) return "Оставить комментарий";
    const tens = n % 100;
    const ones = n % 10;
    let word = "комментариев";
    if (tens < 11 || tens > 14) {
      if (ones === 1) word = "комментарий";
      else if (ones >= 2 && ones <= 4) word = "комментария";
    }
    return `${formatCount(n)} ${word}`;
  }

  function cleanOutgoingText(text: string): string {
    if (!prefs.cleanUrlsOnSend || !text) return text;
    const cleaner = getTrackingCleaner();
    if (!cleaner) return text;
    return cleanTextUrls(text, cleaner.clean);
  }

  type LinkGuardPrompt = {
    decision: Extract<LinkDecision, { kind: "confirm" }>;
    resolve: (allow: boolean) => void;
  };
  type LinkAuditEntry = {
    request: LinkOpenRequest;
    decision: LinkDecision;
    cleanedHref: string;
  };
  let linkGuardModal = $state.raw<LinkGuardPrompt | null>(null);
  let pendingLinkGuard: LinkGuardPrompt | null = null;
  let linkGuardBoxEl = $state<HTMLDivElement>();
  let linkGuardCancelBtn = $state<HTMLButtonElement>();
  let linkGuardReturn: HTMLElement | null = null;
  let linkGuardOpened = false;
  let openLinkSeq = 0;
  let linkAuditModal = $state.raw<LinkAuditEntry[] | null>(null);
  let linkAuditBoxEl = $state<HTMLDivElement>();

  function preservesCanonicalTarget(originalHref: string, cleanedHref: string): boolean {
    try {
      const original = new URL(originalHref);
      const cleaned = new URL(cleanedHref);
      return (
        original.protocol === cleaned.protocol &&
        original.hostname === cleaned.hostname &&
        original.port === cleaned.port &&
        original.pathname === cleaned.pathname &&
        original.username === cleaned.username &&
        original.password === cleaned.password
      );
    } catch {
      return false;
    }
  }

  function resolveLinkGuard(allow: boolean) {
    const pending = pendingLinkGuard;
    if (!pending) return;
    pendingLinkGuard = null;
    linkGuardModal = null;
    pending.resolve(allow);
  }

  function confirmLinkGuard(
    decision: Extract<LinkDecision, { kind: "confirm" }>,
  ): Promise<boolean> {
    resolveLinkGuard(false);
    linkGuardReturn =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return new Promise<boolean>((resolve) => {
      const entry = { decision, resolve };
      pendingLinkGuard = entry;
      linkGuardModal = entry;
    });
  }

  function allowlistAndOpenLink(host: string) {
    const normalized = host.trim().toLowerCase();
    if (normalized && !prefs.linkGuardAllowlist.includes(normalized)) {
      prefs.linkGuardAllowlist = [...prefs.linkGuardAllowlist, normalized];
      saveSettings();
    }
    resolveLinkGuard(true);
  }

  $effect(() => {
    if (linkGuardModal && linkGuardCancelBtn && !linkGuardOpened) {
      linkGuardOpened = true;
      if (!linkGuardReturn) {
        linkGuardReturn =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      linkGuardCancelBtn.focus();
    } else if (!linkGuardModal && linkGuardOpened) {
      linkGuardOpened = false;
      const ret = linkGuardReturn;
      linkGuardReturn = null;
      if (ret?.isConnected) void tick().then(() => ret.focus());
    }
  });

  $effect(() => {
    void dialog.id;
    void slot;
    return () => {
      openLinkSeq += 1;
      resolveLinkGuard(false);
      linkAuditModal = null;
      pinsDrawerOpen = false;
      serverPinnedTotal = 0;
      clearRevealShowTimer();
      clearFloodRetryTimer();
      dateJumpOpen = false;
      dateJumpCustom = "";
      composerHasSelection = false;
    };
  });

  /** Splits text into plain runs and links. */
  /** t.me links open the chat here; anything else goes through Link Guard + backend opener. */
  async function openLink(request: string | LinkOpenRequest) {
    let req: LinkOpenRequest = typeof request === "string" ? { href: request } : request;
    const settingsTab = parseSettingsDeeplink(req.href);
    if (settingsTab) {
      onopensettings?.(settingsTab);
      return;
    }
    if (allowedLinkHref(req.href) === null) return;
    if (pluginEngine.hasLinkHooks) {
      const targetPeer = peerId;
      const targetSlot = accountSlot;
      const hookRes = await pluginEngine.runLinkClick({
        href: req.href,
        label: req.label,
        peerId: targetPeer,
      });
      if (destroyed || peerId !== targetPeer || accountSlot !== targetSlot) return;
      if (hookRes.toast) showToast(hookRes.toast);
      if (hookRes.action === "block") return;
      if (hookRes.action === "rewrite" && hookRes.href) {
        req = { ...req, href: hookRes.href };
        if (allowedLinkHref(req.href) === null) return;
      }
    }
    const linkOpts = {
      mode: prefs.linkGuardMode,
      allowlist: prefs.linkGuardAllowlist,
    };
    const initialDecision = assessWebLink(req, linkOpts);
    if (initialDecision.kind === "reject") return;

    const cleaned = cleanUrlForOpen(initialDecision.href);
    const candidateHref = preservesCanonicalTarget(initialDecision.href, cleaned)
      ? cleaned
      : initialDecision.href;
    const decision = assessWebLink(
      { href: candidateHref, label: req.label },
      linkOpts,
    );

    const job = startAccountJob(accountSlot);
    const seq = ++openLinkSeq;
    await openCheckedLink(
      decision,
      confirmLinkGuard,
      () =>
        !destroyed &&
        dialog.id === peerId &&
        accountJobIsCurrent(job) &&
        openLinkSeq === seq,
      async (finalHref) => {
        const match =
          /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/.exec(
            finalHref,
          );
        if (
          match &&
          !["joinchat", "addstickers", "share", "proxy", "socks"].includes(
            match[1].toLowerCase(),
          )
        ) {
          onopenchat({ username: match[1] });
          return;
        }
        await api.openCheckedExternalUrl(finalHref).catch(() => {});
      },
    );
  }

  function segments(text: string): { text: string; link: boolean }[] {
    return text
      .split(URL_PATTERN)
      .map((part, index) => ({ text: part, link: index % 2 === 1 }))
      .filter((seg) => seg.text !== "");
  }

  function measureChromeHeight(entry: ResizeObserverEntry): number {
    const h =
      entry.borderBoxSize?.[0]?.blockSize ??
      entry.contentRect?.height ??
      (entry.target as HTMLElement).offsetHeight;
    return Number.isFinite(h) && h > 0 ? Math.round(h) : 0;
  }

  // Keep dynamic padding/scroll-padding and scroll anchor synced with the
  // floating top/bottom crystal chrome capsules, sharing the content observer
  // so Chat keeps exactly two ResizeObservers (rowObserver + layout observer).
  $effect(() => {
    if (!content) return;
    const topEl = topChromeEl;
    const bottomEl = bottomChromeEl;
    const hasRealTop = !!topEl && topEl.getBoundingClientRect().height > 0;
    const hasRealBottom = !!bottomEl && bottomEl.getBoundingClientRect().height > 0;
    if (hasRealTop) topInset = Math.round(topEl.getBoundingClientRect().height);
    if (hasRealBottom) bottomInset = Math.round(bottomEl.getBoundingClientRect().height);

    let chromeRaf = 0;
    let pendingTop = topInset;
    let pendingBottom = bottomInset;
    const applyChromeInsets = () => {
      chromeRaf = 0;
      const deltaTop = pendingTop - topInset;
      const bottomChanged = pendingBottom !== bottomInset;
      if (Math.abs(deltaTop) <= 0.5 && !bottomChanged) return;
      const wasAtBottom = atBottom;
      const wasAtTop = scroller ? scroller.scrollTop <= 2 : false;
      topInset = pendingTop;
      bottomInset = pendingBottom;
      if (scroller) {
        flushSync();
        if (wasAtBottom) {
          setScrollTop(scroller, scroller.scrollHeight);
          winTop = scroller.scrollTop;
          atBottom = true;
        } else if (deltaTop !== 0 && !wasAtTop) {
          setScrollTop(scroller, Math.max(0, scroller.scrollTop + deltaTop));
          syncScrollWindow(scroller);
        }
      }
    };

    const observer = new ResizeObserver((entries) => {
      let chromeChanged = false;
      let contentResized = false;
      for (const entry of entries) {
        if (entry.target === topEl) {
          const h = measureChromeHeight(entry);
          if (Math.abs(h - pendingTop) > 0.5) {
            pendingTop = h;
            chromeChanged = true;
          }
        } else if (entry.target === bottomEl) {
          const h = measureChromeHeight(entry);
          if (Math.abs(h - pendingBottom) > 0.5) {
            pendingBottom = h;
            chromeChanged = true;
          }
        } else if (entry.target === content) {
          contentResized = true;
        }
      }
      if (chromeChanged && !chromeRaf) {
        chromeRaf = requestAnimationFrame(applyChromeInsets);
      }
      if (contentResized) {
        if (!scroller) return;
        const prevHeight = lastScrollHeight || scroller.scrollHeight;
        lastScrollHeight = scroller.scrollHeight;
        if (scrollIdleTimer !== null) return;
        if (!atBottom || scroller.scrollHeight <= scroller.clientHeight) return;
        // A window shift / row measurement also resizes the content. Only re-pin
        // when the previous geometry said we were at the end; otherwise this is
        // not "stuck to the bottom" and pinning would trap the user there.
        if (prevHeight - scroller.scrollTop - scroller.clientHeight > BOTTOM_MARGIN) {
          atBottom = false;
          return;
        }
        setScrollTop(scroller, scroller.scrollHeight);
        winTop = scroller.scrollTop;
      }
    });
    observer.observe(content);
    if (topEl) observer.observe(topEl);
    if (bottomEl) observer.observe(bottomEl);
    return () => {
      if (chromeRaf) cancelAnimationFrame(chromeRaf);
      observer.disconnect();
    };
  });

  const senderNameById = $derived.by(() => {
    const map = new Map<number, string>();
    for (const m of messages) {
      if (m.senderId != null && m.senderName && !map.has(m.senderId)) {
        map.set(m.senderId, m.senderName);
      }
    }
    return map;
  });

  /** Resolves a peer's display title and photoId from already-loaded chat state (zero RPC). */
  function peerProfile(id: number): { title: string; photoId: string | null } {
    if (dialog.id === id) {
      return { title: dialogTitle(dialog), photoId: dialog.photoId };
    }
    const name = senderNameById.get(id);
    if (name) {
      return { title: name, photoId: null };
    }
    return { title: `Пользователь ${id}`, photoId: null };
  }

  /** Opens the extended message-info card and lazily fetches read/reaction details. */
  async function openMessageInfo(msg: Message) {
    const job = startAccountJob(accountSlot);
    const seq = ++infoSeq;
    messageInfo = {
      message: msg,
      readAt: null,
      lastSeen: null,
      participants: [],
      reactions: [],
      loadingExtra: true,
      techOpen: false,
      techLoading: false,
      techError: "",
      techDetails: null,
      exportBusy: false,
    };

    const tasks: Promise<void>[] = [];
    let readAt: number | null = null;
    let lastSeen: LastSeen | null = null;
    let participants: ReadParticipant[] = [];
    let reactions: MessageReactionEntry[] = [];

    if (msg.outgoing && dialog.kind === "user") {
      if (msg.id <= Math.max(dialog.readOutbox, readBox)) {
        tasks.push(
          api
            .messageReadAt(peerId, msg.id, accountSlot)
            .then((at) => {
              readAt = at;
            })
            .catch(() => {}),
        );
      } else if (dialog.presence?.kind === "online") {
        lastSeen = { kind: "online", at: dialog.presence.at };
      } else if (dialog.presence && dialog.presence.at > 0 && dialog.presence.kind !== "hidden") {
        lastSeen = { kind: dialog.presence.kind, at: dialog.presence.at };
      } else {
        tasks.push(
          api
            .contactLastSeen(peerId, accountSlot)
            .then((seen) => {
              lastSeen = seen;
            })
            .catch(() => {}),
        );
      }
    } else if (msg.outgoing && dialog.kind === "group") {
      tasks.push(
        api
          .messageReadParticipants(peerId, msg.id, accountSlot)
          .then((list) => {
            participants = list;
          })
          .catch(() => {}),
      );
    }

    if (msg.reactions.length > 0) {
      tasks.push(
        api
          .messageReactionsList(peerId, msg.id, accountSlot)
          .then((list) => {
            reactions = list;
          })
          .catch(() => {
            reactions = msg.reactions.flatMap((r) =>
              (r.recent ?? []).map((p) => {
                const prof = peerProfile(p.peerId);
                return {
                  peerId: p.peerId,
                  name: prof.title,
                  photoId: prof.photoId,
                  emoji: r.emoji,
                  date: p.date,
                };
              }),
            );
          }),
      );
    }

    await Promise.all(tasks);
    if (!jobLive(job) || infoSeq !== seq || !messageInfo || messageInfo.message.id !== msg.id) return;
    messageInfo = {
      ...messageInfo,
      readAt,
      lastSeen,
      participants,
      reactions,
      loadingExtra: false,
    };
  }

  async function toggleTechDetails() {
    const info = messageInfo;
    if (!info) return;
    if (info.techOpen) {
      messageInfo = { ...info, techOpen: false };
      return;
    }
    if (info.techDetails || info.techLoading) {
      messageInfo = { ...info, techOpen: true };
      return;
    }
    const seq = infoSeq;
    const msgId = info.message.id;
    const job = startAccountJob(accountSlot);
    messageInfo = { ...info, techOpen: true, techLoading: true, techError: "" };
    try {
      const details = await api.messageTechnicalDetails(peerId, msgId, accountSlot);
      if (!jobLive(job) || infoSeq !== seq || messageInfo?.message.id !== msgId) return;
      messageInfo = {
        ...messageInfo,
        techLoading: false,
        techDetails: details,
        techError: details === null ? "Технические данные недоступны" : "",
      };
    } catch (err) {
      if (!jobLive(job) || infoSeq !== seq || messageInfo?.message.id !== msgId) return;
      messageInfo = {
        ...messageInfo,
        techLoading: false,
        techError: describeError(err),
      };
    }
  }

  async function copyMessageInfoJson(event?: MouseEvent) {
    const info = messageInfo;
    if (!info || info.exportBusy) return;
    const anchor =
      event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : null;
    const seq = infoSeq;
    const msgId = info.message.id;
    const job = startAccountJob(accountSlot);
    messageInfo = { ...info, exportBusy: true };
    try {
      const dto = await api.messageDetailsExport(peerId, msgId, accountSlot);
      if (!jobLive(job) || infoSeq !== seq || messageInfo?.message.id !== msgId) return;
      if (dto === null) {
        showToast("Экспорт пока недоступен: сообщение ещё не кэшировано", "info", anchor ? 1450 : 2400, anchor);
        return;
      }
      const json = formatMessageDetailsJson(
        sanitizeDetailsExport(dto as unknown as Parameters<typeof sanitizeDetailsExport>[0]),
      );
      await navigator.clipboard.writeText(json);
      if (!jobLive(job) || infoSeq !== seq || messageInfo?.message.id !== msgId) return;
      showToast("JSON скопирован", "ok", anchor ? 1450 : 2400, anchor);
    } catch (err) {
      if (jobLive(job) && infoSeq === seq && messageInfo?.message.id === msgId) {
        showToast(describeError(err));
      }
    } finally {
      if (jobLive(job) && infoSeq === seq && messageInfo?.message.id === msgId && messageInfo) {
        messageInfo = { ...messageInfo, exportBusy: false };
      }
    }
  }

  // Closing / switching the viewer releases this consumer's shared file flight;
  // only the last active consumer cancels the underlying backend download.
  let viewerFlight: { peer: number; id: number; release: () => void } | null = null;
  function releaseViewerFlight() {
    viewerFlight?.release();
    viewerFlight = null;
  }
  $effect(() => {
    const cur = viewer?.message
      ? { peer: viewer.message.peerId, id: viewer.message.id }
      : null;
    if (viewerFlight && (!cur || cur.id !== viewerFlight.id || cur.peer !== viewerFlight.peer)) {
      releaseViewerFlight();
    }
  });
  $effect(() => () => {
    releaseViewerFlight();
  });

  async function view(message: Message, thumbnail: string, resumeAt?: number) {
    const preserved = message.deleted && !!message.mediaPath;
    if (!preserved && !allowMessageCacheLoad(accountSlot, message.peerId, message.id)) return;
    // One sound at a time: opening the fullscreen viewer silences the inline
    // voice player and round video note.
    stopAudio();
    roundActive = null;
    const video = message.kind === "video" || message.kind === "gif" || message.kind === "round";
    // A preserved copy opens even without thumbnail dims and when the WebView
    // flagged the format unplayable (N-10): the file is local, not on Telegram.
    // A photo opens on its thumbnail instantly; the full original is fetched
    // only on Save. Downloading it here left the viewer on a spinner (and hogged
    // a download slot), which read as "the message does not open".
    const needsFile = video || preserved;
    const loadingImage = !video && !preserved && !thumbnail;
    const unplayableVideo = video && !message.playable && !preserved;
    const opened: Viewer = {
      video,
      src: thumbnail,
      loading: (needsFile || loadingImage) && !unplayableVideo,
      error: unplayableVideo ? "Этот формат видео пока не воспроизводится." : "",
      size: message.fileSize,
      message,
      resumeAt,
    };
    viewer = opened;
    viewerBytes = 0;
    if (!needsFile || (!message.playable && !preserved)) {
      releaseViewerFlight();
      // Photo: the thumbnail shows instantly; if it has not loaded yet, fetch it
      // (not the full original) so the viewer is never an empty box.
      if (!video && !thumbnail) {
        try {
          const url = await messageImageUrl(message.peerId, message.id, accountSlot);
          if (viewer === opened) viewer = { ...opened, src: url, loading: false };
        } catch (err) {
          if (viewer === opened) viewer = { ...opened, loading: false, error: describeError(err) };
        }
      }
      return;
    }
    if (preserved) {
      releaseViewerFlight();
      try {
        const src = await deletedMediaUrl(message.peerId, message.id, accountSlot);
        if (viewer === opened) viewer = { ...opened, src, loading: false };
      } catch (err) {
        if (viewer === opened) viewer = { ...opened, loading: false, error: describeError(err) };
      }
      return;
    }
    const prevFlight = viewerFlight;
    const flight = acquireMessageFileUrl(
      message.peerId,
      message.id,
      (bytes) => {
        if (viewer === opened) viewerBytes = bytes;
      },
      accountSlot,
    );
    viewerFlight = { peer: message.peerId, id: message.id, release: flight.release };
    prevFlight?.release();
    try {
      const src = await flight.promise;
      // Ignore the result if the user closed the viewer or opened another file.
      if (viewer === opened) viewer = { ...opened, src, loading: false };
    } catch (err) {
      if (viewer === opened) viewer = { ...opened, loading: false, error: describeError(err) };
    }
  }

  let audioFlight: { promise: Promise<string>; release: () => void } | null = null;
  function releaseAudioFlight() {
    audioFlight?.release();
    audioFlight = null;
  }

  async function play(message: Message, startAt?: number) {
    const preserved = message.deleted && !!message.mediaPath;
    if (!preserved && !allowMessageCacheLoad(accountSlot, message.peerId, message.id)) return;
    const current = audio[message.id];
    if (current?.loading) return;
    roundActive = null;
    roundPlayback.stopForExternalAudio();
    // Switching players pauses the previous one (its element unmounts).
    if (activeAudioId !== null && activeAudioId !== message.id && audio[activeAudioId]) {
      audio[activeAudioId].playing = false;
    }
    if (current?.src) {
      // Re-activate the cached player: its element unmounted when another
      // message took over the single shared player.
      activeAudioId = message.id;
      audio[message.id].position = startAt ?? current.position;
      audio[message.id].playing = true;
      return;
    }
    if (current?.error) {
      const next = { ...audio };
      delete next[message.id];
      audio = next; // A failed URL must not suppress an explicit Retry click.
    }
    audio[message.id] = {
      src: "",
      loading: true,
      error: "",
      position: startAt ?? 0,
      duration: message.duration,
      playing: false,
    };
    const pending = audio[message.id];
    activeAudioId = message.id;
    const job = startAccountJob(accountSlot);
    releaseAudioFlight();
    try {
      let src: string;
      if (preserved) {
        src = await deletedMediaUrl(message.peerId, message.id, accountSlot);
      } else {
        const flight = acquireMessageFileUrl(message.peerId, message.id, undefined, accountSlot);
        audioFlight = flight;
        src = await flight.promise;
      }
      if (!jobLive(job) || audio[message.id] !== pending) return;
      audio[message.id] = {
        src,
        loading: false,
        error: "",
        // A seek issued while the file was loading must survive the load.
        position: audio[message.id]?.position ?? startAt ?? 0,
        duration: message.duration,
        playing: activeAudioId === message.id,
      };
    } catch (err) {
      if (!jobLive(job) || audio[message.id] !== pending) return;
      audio[message.id] = {
        src: "",
        loading: false,
        error: describeError(err),
        position: startAt ?? 0,
        duration: message.duration,
        playing: false,
      };
    }
  }

  /** Play/pause the shared player for a voice/audio message. */
  function toggleSound(file: Message) {
    const player = audio[file.id];
    if (activeAudioId === file.id && audioEl && player?.src) {
      if (audioEl.paused) {
        roundActive = null;
        roundPlayback.stopForExternalAudio();
        audioEl.play().catch(() => {});
      } else {
        audioEl.pause();
      }
    } else {
      void play(file);
    }
  }

  function trackAudioMount(el: HTMLAudioElement, id: number) {
    return {
      destroy() {
        queueMicrotask(() => {
          if (destroyed) return;
          if (activeAudioId === id && audio[id] && audioEl !== el && !audioEl) {
            audio[id].playing = false;
          }
        });
      },
    };
  }

  /** Scrub to a position; loads the file first if this player is not active. */
  function seekSound(file: Message, seconds: number) {
    const player = audio[file.id];
    if (player) player.position = seconds;
    if (activeAudioId === file.id && audioEl && player?.src) {
      audioEl.currentTime = seconds;
    } else {
      void play(file, seconds);
    }
  }

  function cyclePlaybackRate() {
    playbackRate = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    if (audioEl) audioEl.playbackRate = playbackRate;
  }

  /** Silence the voice player when a round video starts (one sound at a time). */
  function stopAudio() {
    releaseAudioFlight();
    if (activeAudioId !== null && audio[activeAudioId]) audio[activeAudioId].playing = false;
    audioEl?.pause();
    activeAudioId = null;
    fullAudioOpen = false;
    roundPlayback.stopForExternalAudio();
  }

  async function save(message: Message) {
    if (message.exportProtected) return;
    const current = saves[message.id];
    if (current?.busy) return;
    if (current?.path) return reveal(current.path);
    saves[message.id] = { path: "", busy: true, error: "" };
    const job = startAccountJob(accountSlot);
    try {
      const path = await api.saveFile(message.peerId, message.id, accountSlot);
      if (!jobLive(job) || destroyed) return;
      saves[message.id] = { path, busy: false, error: "" };
      showToast(`Файл сохранён: ${path}`, "ok");
    } catch (err) {
      if (!jobLive(job) || destroyed) return;
      saves[message.id] = { path: "", busy: false, error: describeError(err) };
    }
  }

  const richDocumentSaves = new Map<string, string>();

  async function loadRichContent(message: Message) {
    const slot = accountSlot;
    const job = startAccountJob(slot);
    try {
      const rich = await api.loadRichMessage(message.peerId, message.id, slot);
      return !destroyed && jobLive(job) ? rich : null;
    } catch (err) {
      if (!destroyed && jobLive(job)) showToast(describeError(err));
      return null;
    }
  }

  async function saveRichDocument(message: Message, document: RichDocument) {
    if (message.exportProtected) return;
    const key = `${accountSlot}:${message.peerId}:${message.id}:${document.id}`;
    if (richDocumentSaves.has(key)) {
      const path = richDocumentSaves.get(key);
      if (path) reveal(path);
      return;
    }
    const slot = accountSlot;
    const job = startAccountJob(slot);
    if (richDocumentSaves.size >= 128) {
      const oldest = richDocumentSaves.keys().next().value;
      if (oldest !== undefined) richDocumentSaves.delete(oldest);
    }
    richDocumentSaves.set(key, "");
    try {
      const path = await api.saveRichDocument(message.peerId, message.id, document.id, slot);
      if (!jobLive(job)) return;
      richDocumentSaves.set(key, path);
      showToast(`Документ сохранён: ${path}`, "ok");
    } catch (err) {
      richDocumentSaves.delete(key);
      if (jobLive(job)) showToast(describeError(err));
    } finally {
      if (!jobLive(job)) richDocumentSaves.delete(key);
    }
  }

  /** Puts the picture open in the viewer on the clipboard, as PNG. */
  async function copyImage(src: string) {
    try {
      const bitmap = await createImageBitmap(await (await fetch(src)).blob());
      let bitmapClosed = false;
      let png: Blob;
      try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
        bitmap.close();
        bitmapClosed = true;
        png = await canvas.convertToBlob({ type: "image/png" });
      } finally {
        if (!bitmapClosed) bitmap.close();
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      const anchor = getRecentToastAnchor();
      showToast("Картинка скопирована", "ok", anchor ? 1450 : 2400, anchor);
    } catch {
      showToast("Не удалось скопировать картинку");
    }
  }

  /** Right click in the full-screen viewer. */
  function viewerMenu(event: MouseEvent) {
    const opened = viewer;
    if (!opened || opened.loading) return event.preventDefault();
    const { message, src } = opened;
    const items: MenuItem[] = [];
    if (src && !opened.video && !message?.exportProtected) {
      items.push({ label: "Копировать картинку", icon: "copy", action: () => copyImage(src) });
    }
    if (message && SAVABLE.has(message.kind) && !message.exportProtected) {
      items.push({
        label: saves[message.id]?.path ? "Показать в папке" : "Сохранить файл",
        icon: "save",
        action: () => save(message),
      });
    }
    if (message) {
      items.push({
        label: "Переслать",
        icon: "forward",
        action: () => {
          viewer = null;
          onforward([message.id]);
        },
      });
      if (message.text && !message.exportProtected) {
        items.push({
          label: "Копировать подпись",
          icon: "copy",
          action: () => void copyToClipboard(message.text, "Текст скопирован"),
        });
      }
    }
    openMenu(event, items, null, menuOwner);
  }

  function reveal(path: string) {
    revealItemInDir(path).catch((err) => (error = describeError(err)));
  }

  const byId = $derived(new Map(messages.map((message) => [message.id, message])));
  const activeAudioMessage = $derived(
    activeAudioId !== null ? (byId.get(activeAudioId) ?? null) : null,
  );
  const activeAudioPlayer = $derived(
    activeAudioId !== null ? (audio[activeAudioId] ?? null) : null,
  );
  const activeAudioItemIndex = $derived.by(() => {
    if (activeAudioId === null) return -1;
    return items.findIndex((it) => it.key === activeAudioId || it.parts.some((p) => p.id === activeAudioId));
  });
  const activeAudioInWindow = $derived.by(() => {
    if (activeAudioId === null) return false;
    const idx = activeAudioItemIndex;
    if (idx < winStart || idx >= winEnd) return false;
    const it = items[idx];
    if (!it) return false;
    const renderedParts = it.spamCount > 1 ? [it.first] : it.parts;
    return renderedParts.some((p) => p.id === activeAudioId);
  });
  const activeAudioVisible = $derived.by(() => {
    if (activeAudioId === null || !activeAudioInWindow) return false;
    const idx = activeAudioItemIndex;
    const rowTop = layout.cum[idx];
    const rowBottom = layout.cum[idx + 1] ?? rowTop + rowH(items[idx].key);
    const topInsetPx = topInset > 0 ? topInset : (topChromeEl?.offsetHeight ?? 0);
    const bottomInsetPx = bottomInset > 0 ? bottomInset : (bottomChromeEl?.offsetHeight ?? 0);
    const viewTop = winTop + topInsetPx;
    const viewBottom = winTop + Math.max(topInsetPx + 1, winHeight - bottomInsetPx);
    return rowBottom >= viewTop && rowTop <= viewBottom;
  });
  const showAudioMiniPlayer = $derived(
    activeAudioId !== null &&
    activeAudioPlayer !== null &&
    activeAudioMessage !== null &&
    (activeAudioPlayer.playing || activeAudioPlayer.position > 0) &&
    !activeAudioVisible,
  );

  function scrollToUnreadReaction() {
    let target: Message | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].reactions.length > 0) {
        target = messages[i];
        break;
      }
    }
    if (target) {
      void revealMessage(target.id);
    } else {
      void scrollToBottom();
    }
  }

  /** Reply targets that are not in the loaded array (paged out, or deleted by
   * the other side and kept by anti-delete) resolve compact quote previews in
   * microtask-coalesced batches instead of N+1 individual IPC calls. */
  const MAX_QUOTE_PENDING = 48;
  const MAX_QUOTE_CACHE = 160;
  const QUOTE_MISS_TTL_MS = 15_000;

  let quoteRows = $state.raw(new Map<number, QuotePreview>());
  type QuoteAuthor = Pick<QuotePreview, "senderId" | "outgoing">;
  // Keep author metadata for loaded replies after the corresponding full
  // preview leaves the window cache. Releasing preview text must not unhide a reply.
  let quoteAuthors = $state.raw(new Map<number, QuoteAuthor>());
  let quoteRefreshTick = $state(0);
  const quoteInFlight = new Map<number, number>();
  const quoteQueued = new Set<number>();
  const quoteMisses = new Map<number, number>();
  let quoteBatchQueued = false;
  let quoteRequestSeq = 0;

  function quoteForBlockList(id: number, canonical?: Message): QuoteAuthor | undefined {
    return canonical ?? quoteRows.get(id) ?? quoteAuthors.get(id);
  }

  function activeWindowQuoteIds(): Set<number> {
    const ids = new Set<number>();
    for (const item of windowed.list) {
      for (const message of item.parts) {
        if (message.replyToId != null) ids.add(message.replyToId);
      }
    }
    return ids;
  }

  function pruneQuoteRows(map: Map<number, QuotePreview>): Map<number, QuotePreview> {
    if (map.size <= MAX_QUOTE_CACHE) return map;
    const keep = activeWindowQuoteIds();
    for (const id of map.keys()) {
      if (map.size <= MAX_QUOTE_CACHE) break;
      if (keep.has(id)) continue;
      map.delete(id);
    }
    for (const id of map.keys()) {
      if (map.size <= MAX_QUOTE_CACHE) break;
      map.delete(id);
    }
    return map;
  }

  function flushQuoteBatch() {
    quoteBatchQueued = false;
    if (destroyed || quoteQueued.size === 0) return;
    const batchIds: number[] = [];
    for (const id of quoteQueued) {
      quoteQueued.delete(id);
      batchIds.push(id);
      if (batchIds.length >= MAX_QUOTE_PENDING) break;
    }
    if (quoteQueued.size > 0 && !quoteBatchQueued) {
      quoteBatchQueued = true;
      queueMicrotask(flushQuoteBatch);
    }
    const capturedSlot = accountSlot;
    const capturedPeerId = peerId;
    const job = startAccountJob(capturedSlot);
    if (!jobLive(job)) return;
    const reqToken = ++quoteRequestSeq;
    for (const id of batchIds) quoteInFlight.set(id, reqToken);

    api.quotePreviews(capturedPeerId, batchIds, capturedSlot).then(
      revocable((rows) => {
        if (
          destroyed ||
          !jobLive(job) ||
          accountSlot !== capturedSlot ||
          peerId !== capturedPeerId
        ) {
          for (const id of batchIds) {
            if (quoteInFlight.get(id) === reqToken) quoteInFlight.delete(id);
          }
          return;
        }
        const byPreviewId = new Map<number, QuotePreview>();
        for (const row of rows ?? []) byPreviewId.set(row.id, row);

        const missTime = Date.now();
        let nextRows: Map<number, QuotePreview> | null = null;
        let nextAuthors: Map<number, QuoteAuthor> | null = null;
        const trackAuthors = Boolean(appSettings?.hideBlockedMessages && appSettings.hideBlockedReplies);
        for (const id of batchIds) {
          if (quoteInFlight.get(id) !== reqToken) continue;
          quoteInFlight.delete(id);
          const row = byPreviewId.get(id);
          if (row) {
            quoteMisses.delete(id);
            if (!nextRows) nextRows = new Map(quoteRows);
            nextRows.delete(id);
            nextRows.set(id, row);
            if (trackAuthors) {
              nextAuthors ??= new Map(quoteAuthors);
              nextAuthors.set(id, { senderId: row.senderId, outgoing: row.outgoing });
            }
          } else {
            quoteMisses.set(id, missTime);
          }
        }
        if (nextRows) {
          quoteRows = pruneQuoteRows(nextRows);
        }
        if (nextAuthors) {
          const referenced = new Set(messages.map((message) => message.replyToId));
          for (const id of nextAuthors.keys()) {
            if (!referenced.has(id)) nextAuthors.delete(id);
          }
          quoteAuthors = nextAuthors;
        }
      }),
      () => {
        // Transient RPC failure: leave quoteMisses untouched so the next pass retries.
        for (const id of batchIds) {
          if (quoteInFlight.get(id) === reqToken) quoteInFlight.delete(id);
        }
      },
    );
  }

  $effect(() => {
    void quoteRefreshTick;
    const nowMs = Date.now();
    let queuedAny = false;
    for (const item of windowed.list) {
      for (const message of item.parts) {
        const id = message.replyToId;
        if (
          id == null ||
          byId.has(id) ||
          quoteRows.has(id) ||
          quoteInFlight.has(id) ||
          quoteQueued.has(id)
        ) {
          continue;
        }
        const missAt = quoteMisses.get(id);
        if (missAt !== undefined) {
          if (nowMs - missAt < QUOTE_MISS_TTL_MS) continue;
          quoteMisses.delete(id);
        }
        quoteQueued.add(id);
        queuedAny = true;
      }
    }
    if (queuedAny && !quoteBatchQueued) {
      quoteBatchQueued = true;
      queueMicrotask(flushQuoteBatch);
    }
  });

  /** Forgets cached, missed, queued, and in-flight quote state so edited,
   * deleted, or newly arrived messages refresh immediately. */
  function forgetQuoteRows(ids: Iterable<number>) {
    let next: Map<number, QuotePreview> | null = null;
    let touched = false;
    for (const id of ids) {
      if (quoteQueued.delete(id)) touched = true;
      if (quoteInFlight.delete(id)) touched = true;
      if (quoteMisses.delete(id)) touched = true;
      if (!quoteRows.has(id)) continue;
      if (!next) next = new Map(quoteRows);
      next.delete(id);
      touched = true;
    }
    if (next) quoteRows = next;
    else if (touched) quoteRefreshTick += 1;
  }

  function senderOf(message: Pick<QuotePreview, "outgoing" | "senderName">): string {
    return message.outgoing ? "Вы" : sanitizeDisplayLabel(message.senderName) || dialogTitle(dialog);
  }

  /** One line describing a message, for quotes and the reply bar. */
  function snippet(message: Pick<QuotePreview, "text" | "kind">): string {
    const rawLine = (message.text || kindLabel(message.kind) || "Сообщение").split("\n")[0];
    return previewText(rawLine);
  }

  function startReply(message: Message) {
    if (forumTopic?.closed) return;
    if (editing) cancelCompose();
    replyTo = message;
    input?.focus();
  }

  /** Russian names of the formatting an edit draft drops, for the warning. */
  const LOSS_LABELS: Record<string, string> = {
    underline: "подчёркивание",
    quote: "цитата",
    textUrl: "ссылка со скрытым адресом",
    mentionName: "упоминание по имени",
  };
  const editLossText = $derived.by(() => {
    if (!confirmEdit) return "";
    const lost = markupLoss(confirmEdit.entities, confirmEdit.text).map((kind) => LOSS_LABELS[kind] ?? kind);
    return `Поле ввода не поддерживает это форматирование: ${lost.join(", ")}. При сохранении правки оно будет потеряно.`;
  });

  function startEdit(message: Message) {
    if (forumTopic?.closed) return;
    // The typing markup cannot carry every entity (see markupLoss): warn
    // first, so the loss is the user's choice rather than a silent drop.
    if (markupLoss(message.entities, message.text).length > 0) {
      confirmEdit = message;
      return;
    }
    beginEdit(message);
  }

  function beginEdit(message: Message) {
    if (!editing) savedDraft = draft;
    replyTo = null;
    editing = message;
    draft = toMarkup(message.text, message.entities);
    input?.focus();
  }

  function cancelCompose() {
    if (editing) draft = savedDraft;
    editing = null;
    replyTo = null;
  }

  type RevealState = { id: number; fromPin: boolean; loading: boolean; error: string };
  let revealState = $state.raw<RevealState | null>(null);
  let pinReturn = $state.raw<{ anchor: ViewportAnchor; job: AccountJob } | null>(null);
  let revealShowTimer: ReturnType<typeof setTimeout> | null = null;
  let revealSeq = 0;

  function clearRevealShowTimer() {
    if (revealShowTimer !== null) {
      clearTimeout(revealShowTimer);
      revealShowTimer = null;
    }
  }

  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let flashEl: HTMLElement | null = null;

  function scrollLoadedMessage(id: number): boolean {
    const target = items.find((item) => item.parts.some((part) => part.id === id));
    const element = target && content?.querySelector<HTMLElement>(`[data-key="${target.key}"]`);
    if (!element) return false;
    // Instant (not smooth): revealMessage re-windows around the post-scroll
    // scrollTop synchronously; a smooth animation would land against the
    // model-height layout and then be re-windowed around the pre-scroll position.
    element.scrollIntoView({ block: "center", behavior: "auto" });
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (flashEl && flashEl !== element) {
      flashEl.classList.remove("flash");
    }
    flashEl = element;
    element.classList.add("flash");
    flashTimer = setTimeout(() => {
      flashTimer = null;
      flashEl = null;
      element.classList.remove("flash");
    }, 1300);
    return true;
  }

  function capturePinReturn(): ViewportAnchor | null {
    const scroll = scroller;
    if (!scroll || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < BOTTOM_MARGIN) return null;
    const row = firstVisibleRow();
    if (!row) return null;
    const viewport = scroll.getBoundingClientRect();
    const top = row.getBoundingClientRect().top;
    if (top >= viewport.top + scroll.clientHeight - bottomInset) return null;
    const item = windowed.list.find((item) => item.key === Number(row.dataset.rowKey));
    if (!item || item.first.id <= 0) return null;
    return { id: item.first.id, offset: top - viewport.top - topInset };
  }

  /** Reveals a loaded message or jumps/pages back to it, with an honest Retry state. */
  async function revealMessage(id: number, fromPin = false) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    if (!fromPin || (pinReturn && !jobLive(pinReturn.job))) pinReturn = null;
    const origin = fromPin ? pinReturn?.anchor ?? capturePinReturn() : null;
    const seq = ++revealSeq;
    clearRevealShowTimer();
    const state: RevealState = { id, fromPin, loading: true, error: "" };
    let bannerShown = false;
    const isCurrent = () => jobLive(job) && seq === revealSeq && (!bannerShown || revealState === state);

    const scrollToTarget = () => {
      // The target can be the 2nd+ photo of an album: the row key is the first
      // part's id, so match any part, not only the key (T3.2).
      const targetIndex = rowIndexOf(id);
      if (targetIndex < 0) {
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
        return;
      }
      // Re-window around the target's model offset so its row mounts without
      // rendering the whole history; scrollLoadedMessage centres the real
      // element and onscroll() re-windows around the live scrollTop.
      winTop = Math.max(0, layout.cum[targetIndex]);
      flushSync();
      if (!isCurrent()) {
        // The reveal was superseded while the re-window flushed: put the
        // window back where the user actually is, or the aborted jump would
        // leave the list rendered around a target nobody asked to see.
        winTop = scroller?.scrollTop ?? winTop;
        return;
      }
      const found = scrollLoadedMessage(id);
      onscroll();
      if (found) {
        revealState = null;
        if (fromPin) {
          bottomPinToken += 1;
          pinReturn = origin ? { anchor: origin, job } : null;
        }
      } else {
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
      }
    };

    if (messages.some((message) => message.id === id)) {
      revealState = null;
      scrollToTarget();
      return;
    }

    revealShowTimer = setTimeout(() => {
      revealShowTimer = null;
      if (jobLive(job) && seq === revealSeq) {
        bannerShown = true;
        revealState = state;
      }
    }, 250);

    try {
      let aroundLoaded = false;
      try {
        const aroundRaw = await revocablePromise(topicId === null
          ? api.messagesAround(peerId, id, PAGE, accountSlot)
          : forumApi.history(accountSlot, peerId, topicId, PAGE, null, id).then((page) => page.messages));
        if (!isCurrent()) return;
        if (Array.isArray(aroundRaw) && aroundRaw.length > 0) {
          aroundLoaded = true;
          const around = [...aroundRaw].reverse();
          const prevOldestId = messages.length > 0 ? messages[0].id : null;
          const aroundMaxId = around[around.length - 1]?.id ?? null;
          if (
            prevOldestId !== null &&
            aroundMaxId !== null &&
            aroundMaxId < prevOldestId &&
            !around.some((m) => m.id >= prevOldestId)
          ) {
            gapBeforeIds.add(prevOldestId);
          }
          const mergedMap = new Map<number, Message>();
          for (const m of messages) mergedMap.set(m.id, m);
          for (const m of around) {
            const prev = mergedMap.get(m.id);
            mergedMap.set(m.id, prev ? mergeEditedMessage(prev, m) : m);
          }
          messages = [...mergedMap.values()].sort((a, b) => a.id - b.id);
        }
      } catch {
        // Fall back to paging older history when messages_around is unavailable or fails.
      }

      if (!aroundLoaded) {
        while (isCurrent() && !messages.some((message) => message.id === id) && !reachedStart) {
          const previousFirst = messages[0]?.id;
          await revocablePromise(loadOlder());
          if (!isCurrent()) return;
          if (!messages.some((message) => message.id === id) && messages[0]?.id === previousFirst && !reachedStart) {
            break; // A shared/already-finished page made no progress: do not spin.
          }
        }
      }
      if (!isCurrent()) return;
      clearRevealShowTimer();
      scrollToTarget();
    } catch (err) {
      if (seq === revealSeq) clearRevealShowTimer();
      if (isCurrent()) {
        revealState = { ...state, loading: false, error: describeError(err) };
      }
    } finally {
      if (seq === revealSeq) clearRevealShowTimer();
    }
  }

  const reactionVersions = new Map<number, number>();
  const editVersions = new Map<number, number>();
  let reactionBurst = $state<{ msgId: number; emoji: string; seq: number } | null>(null);
  let reactionBurstSeq = 0;
  let reactionBurstTimer: ReturnType<typeof setTimeout> | null = null;

  /** Sets (or, if already chosen, removes) the own reaction; shown at once. */
  function react(target: Message, emoji: string) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    const old = target.reactions;
    // Both sides carry the server's own emoticon form (pills via chats::reactions,
    // picker via allowed_reactions), so character-wise equality is exact —
    // U+FE0F never differs between them (the FE0F spelling does not occur in
    // the server's reaction dictionaries today; `react` strips it on send
    // anyway, see actions.rs).
    const next = old.some((r) => r.mine && r.emoji === emoji) ? "" : emoji;
    const version = (reactionVersions.get(target.id) ?? 0) + 1;
    reactionVersions.set(target.id, version);
    let reactions = old
      .map((r) => (r.mine ? { ...r, count: r.count - 1, mine: false } : r))
      .filter((r) => r.count > 0);
    if (next) {
      reactions = reactions.some((r) => r.emoji === next)
        ? reactions.map((r) => (r.emoji === next ? { ...r, count: r.count + 1, mine: true } : r))
        : [...reactions, { emoji: next, count: 1, mine: true }];
      const seq = ++reactionBurstSeq;
      reactionBurst = { msgId: target.id, emoji: next, seq };
      if (reactionBurstTimer !== null) clearTimeout(reactionBurstTimer);
      reactionBurstTimer = setTimeout(() => {
        if (reactionBurst?.seq === seq) reactionBurst = null;
        reactionBurstTimer = null;
      }, 520);
    }
    const set = (value: Message["reactions"]) =>
      (messages = messages.map((m) => (m.id === target.id ? { ...m, reactions: value } : m)));
    set(reactions);
    api.react(peerId, target.id, next, accountSlot).catch((err) => {
      if (!jobLive(job) || reactionVersions.get(target.id) !== version) return;
      set(old);
      // A rejected reaction is a small, recoverable miss (a premium-only or
      // custom pill, a chat that forbids it): a red banner used to stay under
      // the composer until the next send. Other failures keep the banner.
      const code = errorCode(err);
      if (
        code === "PREMIUM_ACCOUNT_REQUIRED" ||
        code === "REACTIONS_TOO_MANY" ||
        code === "REACTION_INVALID"
      ) {
        // These codes describe limits on ADDING a reaction. A failed removal
        // (next === "", usually "already gone") is already undone by the
        // rollback above, so it stays quiet instead of showing an unrelated
        // "too many reactions" toast for an un-react action.
        if (next) showToast(describeError(err));
      } else {
        error = describeError(err);
      }
    });
  }

  /** Multiple-choice selections in progress, by message ID. */
  let pollSelection = $state<Record<number, string[]>>({});
  /** Votes in flight, by message ID (a double click must not double-vote). */
  let voting = $state<Record<number, boolean>>({});

  function togglePollOption(messageId: number, option: string) {
    const current = pollSelection[messageId] ?? [];
    pollSelection = {
      ...pollSelection,
      [messageId]: current.includes(option)
        ? current.filter((value) => value !== option)
        : [...current, option],
    };
  }

  /** Sends a vote. The results arrive through the edited event: the
   * backend replays the vote echo via the live-update path. Showing a
   * preview never calls this — only an explicit answer click does. */
  async function vote(message: Message, options: string[]) {
    const poll = message.poll;
    if (!poll || poll.closed || options.length === 0 || voting[message.id]) return;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    voting = { ...voting, [message.id]: true };
    try {
      await api.sendVote(message.peerId, message.id, options, accountSlot);
      if (!jobLive(job)) return;
      pollSelection = { ...pollSelection, [message.id]: [] };
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    } finally {
      if (jobLive(job)) voting = { ...voting, [message.id]: false };
    }
  }

  let inlineBusyKey = $state<string | null>(null);
  let pollModalOpen = $state(false);
  let pollBusy = $state(false);

  async function pressInlineButton(message: Message, btn: InlineButton, key: string) {
    if (btn.kind === "url" || btn.kind === "webApp") {
      if (btn.data) void openLink({ href: btn.data, label: btn.text });
      return;
    }
    if (btn.kind === "copy") {
      if (btn.data) void copyToClipboard(btn.data, "Скопировано");
      return;
    }
    if (btn.kind === "switchInline") {
      const q = btn.data?.trim() ?? "";
      showToast(
        q
          ? `Inline-режим ботов пока не поддерживается (запрос: ${q.slice(0, 64)})`
          : "Inline-режим ботов пока не поддерживается",
        "info",
        3500,
      );
      return;
    }
    if (btn.kind !== "callback" || !btn.data) return;
    const reqKey = `${message.id}:${key}`;
    if (inlineBusyKey === reqKey) return;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    inlineBusyKey = reqKey;
    try {
      const res = await api.botCallbackAnswer(message.peerId, message.id, btn.data, accountSlot);
      if (!jobLive(job)) return;
      if (res.message) showToast(res.message, res.alert ? "info" : "ok", res.alert ? 4000 : 2400);
      if (res.url) void openLink({ href: res.url, label: btn.text });
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    } finally {
      if (inlineBusyKey === reqKey) inlineBusyKey = null;
    }
  }

  async function submitPoll(payload: {
    question: string;
    options: string[];
    anonymous: boolean;
    multipleChoice: boolean;
    quiz: boolean;
    correctOption: number | null;
  }) {
    if (pollBusy || destroyed) return;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    pollBusy = true;
    try {
      const reply = replyTo;
      const sent = await api.sendPoll(
        peerId,
        { ...payload, replyTo: reply?.deleted ? null : (reply?.id ?? null), topicId: topicId ?? undefined },
        accountSlot,
      );
      if (!jobLive(job)) return;
      pollModalOpen = false;
      if (replyTo === reply) replyTo = null;
      append(sent);
      onsent(sent);
      await scrollToBottom(job);
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    } finally {
      if (jobLive(job)) pollBusy = false;
    }
  }

  let emojiOpen = $state(false);

  /** Puts an emoji where the cursor is in the input. */
  async function insertEmoji(emoji: string) {
    const field = input;
    const start = field?.selectionStart ?? draft.length;
    const end = field?.selectionEnd ?? draft.length;
    draft = draft.slice(0, start) + emoji + draft.slice(end);
    await tick();
    field?.focus();
    field?.setSelectionRange(start + emoji.length, start + emoji.length);
  }

  async function sendPickerDocument(docId: string, label: string) {
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job) || sending || p2pBusy || forumTopic?.closed) return;
    const replyId = replyTo?.id ?? null;
    sending = true;
    try {
      await api.sendSavedDocument(scope.peerId, docId, replyId, scope.topicId, scope.slot);
      if (!jobLive(job)) return;
      if (replyTo && replyTo.id === replyId) replyTo = null;
    } catch (err) {
      if (jobLive(job)) showToast(`Не удалось отправить ${label}: ${describeError(err)}`, "error");
    } finally {
      if (jobLive(job)) sending = false;
    }
  }

  /** Arrow Up in an empty input edits the last own text message, as in Telegram. */
  function editLast() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.outgoing && !message.deleted && message.kind === "text" && !message.groupedId) {
        startEdit(message);
        return true;
      }
    }
    return false;
  }

  // Searching inside the chat: the magnifier in the header.
  let searchOpen = $state(false);
  let searchQuery = $state("");
  type ChatSearchHit = { message: Message; topicId: number | null };
  let searchResults = $state.raw<ChatSearchHit[]>([]);
  let searchHitIndex = $state(0);
  let searchResultsHidden = $state(false);
  let searchBusy = $state(false);
  let searchEveryTopic = $state(false);
  const searchLabel = $derived(topicId !== null && !searchEveryTopic ? "Поиск в теме" :
    topicId !== null || onforumresult ? "Поиск по форуму" : "Поиск в чате");
  let searchInput = $state<HTMLInputElement>();

  $effect(() => {
    const needle = searchQuery.trim();
    const forumSearch = topicId !== null || onforumresult !== undefined;
    const inTopic = searchEveryTopic ? null : topicId;
    searchResults = [];
    searchHitIndex = 0;
    searchResultsHidden = false;
    if (!searchOpen || needle.length < 1) return;
    searchBusy = true;
    const job = startAccountJob(accountSlot);
    let live = true;
    const current = () => live && jobLive(job) && dialog.id === peerId && (forumTopic?.id ?? null) === topicId;
    const timer = setTimeout(() => {
      if (!current()) return;
      const request: Promise<ChatSearchHit[]> = forumSearch
        ? api.searchForum(accountSlot, peerId, inTopic, needle)
        : api.searchChat(peerId, needle, accountSlot).then((list) => list.map((message) => ({ message, topicId: null })));
      void request.then(
        (list) => {
          if (!current()) return;
          searchResults = forumSearch && appSettings?.hideBlockedMessages
            ? list.filter(({ message }) => !hiddenByBlockList(message, blockedPeersFor(accountSlot), false))
            : list;
          searchHitIndex = 0;
        },
        (err) => { if (current()) error = describeError(err); },
      ).finally(() => { if (current()) searchBusy = false; });
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
      searchBusy = false;
    };
  });

  function jumpToSearchHit(delta: number) {
    const len = searchResults.length;
    if (len === 0) return;
    const next = (searchHitIndex + delta + len) % len;
    searchHitIndex = next;
    searchResultsHidden = true;
    revealSearchHit(searchResults[next]);
  }

  function revealSearchHit(hit: ChatSearchHit) {
    if (hit.topicId !== null && onforumresult) {
      onforumresult(hit.topicId, hit.message.id);
    } else {
      void revealMessage(hit.message.id);
    }
  }

  async function openSearch() {
    searchOpen = true;
    await tick();
    searchInput?.focus();
  }

  function closeSearch(restoreFocus = false) {
    searchOpen = false;
    searchQuery = "";
    searchEveryTopic = false;
    searchHitIndex = 0;
    searchResultsHidden = false;
    if (restoreFocus) {
      void tick().then(() => {
        if (searchBtnEl?.isConnected) searchBtnEl.focus();
        else input?.focus();
      });
    }
  }

  // Selecting several messages: "Выделить" in the menu, then clicks toggle.
  let selected = $state<Set<number>>(new Set());
  const selecting = $derived(selected.size > 0);
  const selectedItems = $derived(items.filter((item) => selected.has(item.key)));

  function toggleSelect(item: Item) {
    const next = new Set(selected);
    if (next.has(item.key)) next.delete(item.key);
    else next.add(item.key);
    selected = next;
  }

  function clearSelection() {
    selected = new Set();
    dragAnchor = -1;
    dragMoved = false;
    dragPointer = null;
    dragRange = null;
  }

  /** While selecting, a click anywhere on a bubble toggles it instead. */
  function selectClick(event: MouseEvent, item: Item) {
    // A drag that just finished replays its pointerup as a click; it has
    // already selected a range and must not toggle one row again.
    if (suppressClick) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!selecting) return;
    // The "изменено" badge opens the revisions panel in any mode. This runs on
    // the capture phase, BEFORE the button's own handler, so stopPropagation
    // inside that handler could not have prevented the toggle.
    if (
      (event.target as Element | null)?.closest(
        ".edited-btn, .spam-badge, .spam-collapse, .transcript-btn, .transcript-copy, .msg-avatar-btn, .client-badge",
      )
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    toggleSelect(item);
  }

  // --- Drag-select (mouse only): press inside a row (or its 44px gutter),
  // move >4px, and the rows between anchor and pointer get selected. ---
  let dragAnchor = -1;
  // `$state` (not a plain let): the template reads it for the `dragselect`
  // class, which must flip the same tick the drag starts.
  let dragMoved = $state(false);
  let dragPointer: { x: number; y: number } | null = null;
  let dragRange: [number, number] | null = null;
  let dragRaf = 0;
  let suppressClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  /** The rAF body shared with the scroll handler: one slot, latest state. */
  function dragTrack() {
    if (!dragMoved || !dragPointer || !scroller) return;
    const under = document.elementFromPoint(dragPointer.x, dragPointer.y);
    const row = under?.closest("[data-row-key]") as HTMLElement | null;
    if (!row) return;
    const index = items.findIndex((it) => it.key === Number(row.dataset.rowKey));
    if (index < 0) return;
    const lo = Math.min(dragAnchor, index);
    const hi = Math.max(dragAnchor, index);
    if (dragRange && dragRange[0] === lo && dragRange[1] === hi) return;
    dragRange = [lo, hi];
    // Service rows have no message id the server would forward or delete, so
    // they never join the range.
    selected = new Set(
      items
        .slice(lo, hi + 1)
        .filter((it) => it.first.kind !== "service")
        .map((it) => it.key),
    );
  }

  function dragStop(event: PointerEvent) {
    window.removeEventListener("pointermove", dragMove);
    window.removeEventListener("pointerup", dragStop);
    window.removeEventListener("pointercancel", dragStop);
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    if (dragMoved) {
      // A quick release can beat the pending frame: apply the last pointer
      // position now, so the range under the cursor is what stays selected.
      dragTrack();
      // The pointerup is followed by a synthetic click on the row under the
      // pointer; swallow exactly that one.
      suppressClick = true;
      if (suppressClickTimer !== null) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => {
        suppressClickTimer = null;
        suppressClick = false;
      }, 0);
      event.preventDefault?.();
    }
    dragPointer = null;
    dragRange = null;
    dragAnchor = -1;
    dragMoved = false;
  }

  function dragMove(event: PointerEvent) {
    if (!dragPointer) return;
    const moved = Math.hypot(event.clientX - dragPointer.x, event.clientY - dragPointer.y);
    if (dragMoved) {
      dragPointer = { x: event.clientX, y: event.clientY };
      if (!dragRaf) {
        dragRaf = requestAnimationFrame(() => {
          dragRaf = 0;
          dragTrack();
          onscroll();
        });
      }
      return;
    }
    if (moved <= 4) return;
    dragMoved = true;
    // A drag from the gutter can begin after the browser already started a
    // native text selection on pointerdown; drop it so the two never run at
    // once.
    document.getSelection()?.removeAllRanges();
    dragPointer = { x: event.clientX, y: event.clientY };
    if (!dragRaf) {
      dragRaf = requestAnimationFrame(() => {
        dragRaf = 0;
        dragTrack();
        onscroll();
      });
    }
  }

  function dragStart(event: PointerEvent) {
    if (event.pointerType !== "mouse" || event.button !== 0) return;
    // A drag launched from the checkbox or interactive elements must not
    // initiate row drag-select.
    if ((event.target as Element | null)?.closest(".row-check, a, button, input, textarea, select, video, audio")) return;
    const row = (event.target as Element | null)?.closest("[data-row-key]") as HTMLElement | null;
    if (!row) return;
    const rect = row.getBoundingClientRect();
    // In select mode the whole row is a handle; otherwise only the narrow
    // gutter at its left edge starts a selection drag.
    const inGutter = event.clientX - rect.left <= 44;
    if (!selecting && !inGutter) return;
    dragAnchor = items.findIndex((it) => it.key === Number(row.dataset.rowKey));
    if (dragAnchor < 0) return;
    dragPointer = { x: event.clientX, y: event.clientY };
    dragRange = null;
    window.addEventListener("pointermove", dragMove);
    window.addEventListener("pointerup", dragStop, { once: true });
    window.addEventListener("pointercancel", dragStop, { once: true });
  }

  /** Alt+Click on a link copies its address without opening it: the link may
   *  be far down a long message and the context menu is an extra hop. */
  function altClick(event: MouseEvent) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const anchor = (event.target as Element | null)?.closest("a");
    const href = anchor?.getAttribute("href") ?? null;
    // "#" is RichText's fallback href for action links (mention/phone): there
    // is no address to copy, so leave the click to RichText's own handler.
    if (href === null || href === "#" || allowedLinkHref(href) === null) return;
    event.preventDefault();
    // Capture on the ancestor does not stop RichText's own click handler on
    // the <a> itself; kill it so the link is copied but never opened.
    event.stopImmediatePropagation();
    copyLink(href, event);
  }

  function copyLink(href: string, event?: MouseEvent) {
    const anchor =
      event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : null;
    void copyToClipboard(cleanUrlForOpen(href), "Ссылка скопирована", anchor);
  }

  function selectedIds(): number[] {
    return selectedItems.flatMap((item) => item.parts.map((part) => part.id)).sort((a, b) => a - b);
  }

  let copySeq = 0;

  async function copyToClipboard(text: string, toastMsg = "Текст скопирован", anchor?: ToastAnchor | null) {
    const resolvedAnchor = anchor ?? getRecentToastAnchor();
    const duration = resolvedAnchor ? 1450 : 2400;
    const seq = ++copySeq;
    let finalText = text;
    try {
      if (pluginEngine.hasCopyHooks) {
        const hookRes = await pluginEngine.runCopyText({ text: finalText, peerId });
        if (destroyed || seq !== copySeq) return;
        if (hookRes.toast) showToast(hookRes.toast, "info", duration, resolvedAnchor);
        if (hookRes.action === "block") return;
        if (hookRes.action === "modify" && typeof hookRes.text === "string") {
          finalText = hookRes.text;
        }
      }
      await navigator.clipboard.writeText(finalText);
      if (!destroyed && seq === copySeq) showToast(toastMsg, "ok", duration, resolvedAnchor);
    } catch {
      if (!destroyed && seq === copySeq) showToast("Не удалось скопировать", "error", duration, resolvedAnchor);
    }
  }

  function copySelected(event?: MouseEvent) {
    const anchor =
      event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : null;
    const text = selectedItems
      .flatMap((item) => item.parts)
      .filter((part) => !part.exportProtected && Boolean(part.text))
      .map((part) => {
        const spoilerRanges = part.entities.filter((e) => e.kind === "spoiler");
        if (spoilerRanges.length === 0) return part.text;
        const chars = part.text.split("");
        for (const sp of spoilerRanges) {
          const end = Math.min(chars.length, sp.offset + sp.length);
          for (let idx = Math.max(0, sp.offset); idx < end; idx++) chars[idx] = "•";
        }
        return chars.join("");
      })
      .join("\n\n");
    if (text) {
      void copyToClipboard(text, "Текст скопирован", anchor);
    } else {
      showToast("В выделенных сообщениях нет текста", "info", anchor ? 1450 : 2400, anchor);
    }
    clearSelection();
  }

  export function clearChatSelection() {
    clearSelection();
  }

  function forwardSelected() {
    onforward(selectedIds());
  }

  function selectBetween() {
    if (selected.size < 2) return;
    let minIdx = Infinity;
    let maxIdx = -1;
    for (let i = 0; i < items.length; i++) {
      if (selected.has(items[i].key)) {
        if (i < minIdx) minIdx = i;
        if (i > maxIdx) maxIdx = i;
      }
    }
    if (minIdx > maxIdx) return;
    const next = new Set(selected);
    for (let i = minIdx; i <= maxIdx; i++) {
      if (items[i].first.kind !== "service") next.add(items[i].key);
    }
    selected = next;
  }

  function deleteSelected() {
    const own = selectedItems.every((item) => item.parts.every((part) => part.outgoing));
    const checkbox =
      !hasOwnMessageIds(peerId) && own && !saved
        ? dialog.kind === "user"
          ? "Удалить также у собеседника"
          : "Удалить также у всех"
        : "";
    confirmDel = {
      ids: selectedIds(),
      checkbox,
      secondCheckbox: "Оставить у себя локально",
      secondChecked: saveDeleted || prefs.keepLocallyPeers.includes(peerId),
    };
    clearSelection();
  }

  function askDelete(item: Item) {
    const own = item.parts.every((part) => part.outgoing);
    const checkbox =
      !hasOwnMessageIds(peerId) && own && !saved
        ? dialog.kind === "user"
          ? "Удалить также у собеседника"
          : "Удалить также у всех"
        : "";
    confirmDel = {
      ids: item.parts.map((part) => part.id),
      checkbox,
      secondCheckbox: "Оставить у себя локально",
      secondChecked: saveDeleted || prefs.keepLocallyPeers.includes(peerId),
    };
  }

  async function doDelete(checked: boolean, keepLocallyChecked = false) {
    const job = startAccountJob(accountSlot);
    const confirmation = confirmDel;
    confirmDel = null;
    if (!confirmation || !jobLive(job)) return;
    const forEveryone = hasOwnMessageIds(peerId) || (confirmation.checkbox !== "" && checked);
    const keepLocally = confirmation.secondCheckbox ? keepLocallyChecked : saveDeleted;
    const keepLocallyParam = keepLocally !== saveDeleted ? keepLocally : undefined;
    try {
      // The captured slot binds the RPC to this chat's account even if the
      // window switches while the delete is in flight (N-02/N-11).
      await api.deleteMessages(peerId, confirmation.ids, forEveryone, accountSlot, keepLocallyParam);
      if (!jobLive(job)) return;
      if (keepLocally && !prefs.keepLocallyPeers.includes(peerId)) {
        prefs.keepLocallyPeers = [peerId, ...prefs.keepLocallyPeers].slice(0, 500);
        saveSettings();
      } else if (!keepLocally && prefs.keepLocallyPeers.includes(peerId)) {
        prefs.keepLocallyPeers = prefs.keepLocallyPeers.filter((id) => id !== peerId);
        saveSettings();
      }
      applyDeletion(confirmation.ids, keepLocally);
      if (!keepLocally) {
        const gone = new Set(confirmation.ids);
        if (replyTo && gone.has(replyTo.id)) replyTo = null;
        if (editing && gone.has(editing.id)) cancelCompose();
      }
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    }
  }

  /** Burns the confirmed self-destructing messages; the server then removes
   * them (the deletion event mirrors the local state, as with any delete). */
  async function doBurn() {
    const job = startAccountJob(accountSlot);
    const confirmation = confirmBurn;
    if (!confirmation || !jobLive(job)) return;
    confirmBurn = null;
    // Only successfully burned ids leave the UI: a failed burn stays on
    // the server, and hiding it would be a lie until the next sync.
    confirmation.ids.forEach((id) => burning.add(id));
    const burned: { id: number; path: string | null }[] = [];
    for (const id of confirmation.ids) {
      // Burning is irreversible. Revalidate the captured account/epoch before
      // EVERY RPC: a switch between two ids must stop the remaining burns.
      if (!jobLive(job)) return;
      try {
        const path = await api.burnEphemeral(peerId, id, accountSlot);
        if (!jobLive(job)) return;
        burned.push({ id, path });
      } catch (err) {
        if (!jobLive(job)) return;
        error = describeError(err);
      }
    }
    // One synchronous publish block: account epoch cannot change between the
    // guard and these mutations, so no result can leak into a new chat.
    if (!jobLive(job)) return;
    const burnedIds = new Set(burned.map((b) => b.id));
    confirmation.ids.forEach((id) => {
      if (!burnedIds.has(id)) burning.delete(id);
    });
    if (burned.length > 0) {
      if (saveTtl) {
        // The media was preserved: keep the rows as chips carrying the file
        // path, so the kept media stays openable even with saveDeleted off.
        const deletedAt = Math.floor(Date.now() / 1000);
        const paths = new Map(burned.map((b) => [b.id, b.path]));
        messages = messages.map((message) =>
          paths.has(message.id)
            ? {
                ...message,
                deleted: true,
                deletedAt: message.deletedAt ?? deletedAt,
                mediaPath: paths.get(message.id) ?? message.mediaPath,
              }
            : message,
        );
        burned.forEach((b) => burning.delete(b.id));
      } else {
        burned.forEach((b) => burning.delete(b.id));
        applyDeletion(burned.map((b) => b.id));
      }
    }
  }

  let chatModalInvoker: HTMLElement | null = null;
  let revisionsBoxEl = $state<HTMLDivElement>();
  let messageInfoBoxEl = $state<HTMLDivElement>();
  let linkModalEl = $state<HTMLDivElement>();

  function trapChatModalTab(event: KeyboardEvent, container?: HTMLElement) {
    trapFocusInContainer(event, container);
  }

  function closeRevisions() {
    revisionsOverlay = null;
    const ret = chatModalInvoker;
    chatModalInvoker = null;
    if (ret?.isConnected) void tick().then(() => ret.focus());
  }

  $effect(() => {
    if (!revisionsOverlay && !messageInfo && !linkAuditModal) return;
    if (!chatModalInvoker && document.activeElement instanceof HTMLElement) {
      chatModalInvoker = document.activeElement;
    }
    const targetEl = revisionsOverlay
      ? revisionsBoxEl
      : messageInfo
        ? messageInfoBoxEl
        : linkAuditBoxEl;
    if (targetEl && !targetEl.contains(document.activeElement)) {
      void tick().then(() =>
        (revisionsOverlay
          ? revisionsBoxEl
          : messageInfo
            ? messageInfoBoxEl
            : linkAuditBoxEl)?.focus(),
      );
    }
  });

  /** Opens the archived previous versions of an edited message. */
  async function openRevisions(message: Message) {
    // A second click on the same badge must not restart message_revisions
    // while it is still loading: the first result would be dropped by
    // identity below. Another message intentionally restarts the overlay.
    if (revisionsOverlay?.loading && revisionsOverlay.messageId === message.id) return;
    const job = { messageId: message.id, items: [] as Revision[], loading: true, error: "" };
    revisionsOverlay = job;
    try {
      const items = await api.messageRevisions(peerId, message.id, accountSlot);
      if (revisionsOverlay === job) revisionsOverlay = { ...job, items, loading: false };
    } catch (err) {
      if (revisionsOverlay === job) {
        revisionsOverlay = { ...job, loading: false, error: describeError(err) };
      }
    }
  }

  const pinCacheKey = forumDraftKey(accountSlot, peerId, topicId);
  /** The newest pinned message, shown as a bar under the header. */
  // svelte-ignore state_referenced_locally
  let pinned = $state<Message | null>(getPinnedCache(pinCacheKey) ?? null);
  let pinnedHidden = $state(false);
  let localPins = $state.raw<LocalMessagePin[]>([]);
  let serverPins = $state.raw<Message[]>([]);
  let serverPinnedTotal = $state(0);
  let serverPinnedComplete = $state(false);
  let topicPinNextBeforeId: number | null = null;
  let pinSummaryGeneration = 0;
  let pinDrawerGeneration = 0;
  let pinsDrawerOpen = $state(false);
  let pinsDrawerLoading = $state(false);
  let pinsDrawerLoadingMore = $state(false);
  let confirmClearLocalPins = $state(false);

  const localPinnedIds = $derived(new Set(localPins.map((p) => p.messageId)));
  const serverPinById = $derived(new Map(serverPins.map((m) => [m.id, m])));
  const localPinById = $derived(new Map(localPins.map((p) => [p.messageId, p])));
  const mergedPins = $derived(
    mergeMessagePins(
      localPins.map((p) => p.messageId),
      serverPins.map((m) => m.id),
      serverPinnedComplete,
    ),
  );
  const localOnlyPinCount = $derived.by(() => {
    let count = 0;
    for (const id of localPinnedIds) {
      if (!serverPinById.has(id)) count += 1;
    }
    return count;
  });
  const totalPinBadgeCount = $derived.by(() => {
    const best = Math.max(mergedPins.length, serverPinnedTotal + localOnlyPinCount);
    return best > 0 ? best : pinned ? 1 : 0;
  });

  function pickNewestPinned(
    serverPin: Message | null,
    locals: readonly LocalMessagePin[],
  ): Message | null {
    let bestLocal: Message | null = null;
    let bestLocalAt = -1;
    for (const lp of locals) {
      const msg = lp.message ?? byId.get(lp.messageId) ?? null;
      if (!msg) continue;
      const ts = lp.pinnedAt || msg.date;
      if (bestLocal === null || ts > bestLocalAt) {
        bestLocal = msg;
        bestLocalAt = ts;
      }
    }
    if (!serverPin) return bestLocal;
    if (!bestLocal) return serverPin;
    return bestLocalAt >= serverPin.date ? bestLocal : serverPin;
  }

  async function fetchServerPinnedSummary(): Promise<PinnedSummary> {
    if (topicId !== null) {
      const { total, rows } = await api.forumTopicPins(accountSlot, peerId, topicId, null, 1);
      return { total, latest: rows[0] ?? null };
    }
    try {
      const summary = await api.pinnedSummary(peerId, accountSlot);
      if (summary && typeof summary === "object" && typeof summary.total === "number") {
        return summary;
      }
    } catch {
      // Older backends or unit test mocks without pinned_summary fall back to sharedMedia.
    }
    const list = await api.sharedMedia(peerId, "pinned", null, 1, accountSlot);
    return { total: list.length, latest: list[0] ?? null };
  }

  function loadPinned(job = startAccountJob(accountSlot)) {
    if (!pinScopeLive(job)) return;
    const generation = ++pinSummaryGeneration;
    Promise.allSettled([
      fetchServerPinnedSummary(),
      topicId === null ? api.listLocalMessagePins(peerId, accountSlot) : Promise.resolve([]),
    ]).then(
      revocable(([serverRes, localRes]) => {
        if (!pinScopeLive(job) || generation !== pinSummaryGeneration) return;
        if (serverRes.status === "fulfilled") {
          const total = Math.max(0, serverRes.value.total ?? 0);
          const latest = serverRes.value.latest ?? null;
          serverPinnedTotal = total;
          if (total === 0 && !latest) {
            serverPins = [];
            serverPinnedComplete = true;
          } else if (!pinsDrawerOpen && serverPins.length === 0) {
            serverPins = latest ? [latest] : [];
            serverPinnedComplete = total <= (latest ? 1 : 0);
          }
        }
        if (localRes.status === "fulfilled") {
          localPins = localRes.value;
        }
        if (serverRes.status === "fulfilled" || localRes.status === "fulfilled") {
          const serverCandidate =
            serverRes.status === "fulfilled"
              ? (serverRes.value.latest ?? serverPins[0] ?? null)
              : (serverPins[0] ?? null);
          const nextPinned = pickNewestPinned(serverCandidate, localPins);
          pinned = nextPinned;
          setPinnedCache(pinCacheKey, nextPinned);
          pinnedHidden = false;
        }
      }),
    );
  }

  function pinScopeLive(job: AccountJob) {
    return jobLive(job) && dialog.id === peerId && (forumTopic?.id ?? null) === topicId;
  }

  async function loadPinsDrawer(reset: boolean) {
    const job = startAccountJob(accountSlot);
    if (!pinScopeLive(job)) return;
    if (reset) {
      if (topicId !== null) pinSummaryGeneration++;
      pinsDrawerLoading = true;
    } else {
      if (pinsDrawerLoadingMore || serverPinnedComplete) return;
      pinsDrawerLoadingMore = true;
    }
    const generation = ++pinDrawerGeneration;
    const current = () => pinScopeLive(job) && pinDrawerGeneration === generation;
    try {
      const beforeId = reset ? null : topicId === null ? serverPins.at(-1)?.id ?? null : topicPinNextBeforeId;
      const [page, localList] = await revocablePromise(
        Promise.all([
          topicId === null
            ? api.sharedMedia(peerId, "pinned", beforeId, 20, accountSlot).then((rows) => ({ rows, total: null, nextBeforeId: null }))
            : api.forumTopicPins(accountSlot, peerId, topicId, beforeId, 20),
          reset && topicId === null ? api.listLocalMessagePins(peerId, accountSlot) : Promise.resolve(localPins),
        ]),
      );
      if (!current()) return;
      const serverPage = page.rows;
      if (reset) {
        localPins = localList;
        serverPins = serverPage;
      } else {
        const existing = new Set(serverPins.map((m) => m.id));
        serverPins = [...serverPins, ...serverPage.filter((m) => !existing.has(m.id))];
      }
      topicPinNextBeforeId = page.nextBeforeId;
      serverPinnedComplete = topicId === null ? serverPage.length < 20 : page.nextBeforeId === null;
      serverPinnedTotal = page.total ?? (serverPinnedComplete
        ? serverPins.length
        : Math.max(serverPinnedTotal, serverPins.length));
      const nextPinned = pickNewestPinned(serverPins[0] ?? null, localPins);
      pinned = nextPinned;
      setPinnedCache(pinCacheKey, nextPinned);
    } catch {
      // Keep existing state on transient error.
    } finally {
      if (current()) {
        pinsDrawerLoading = false;
        pinsDrawerLoadingMore = false;
      }
    }
  }

  async function togglePinsDrawer() {
    if (pinsDrawerOpen) {
      pinsDrawerOpen = false;
      return;
    }
    pinsDrawerOpen = true;
    await loadPinsDrawer(true);
  }

  async function toggleLocalPin(message: Message, pin: boolean) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    try {
      await api.setLocalMessagePin(peerId, message.id, pin, accountSlot);
      if (!jobLive(job)) return;
      if (pin) {
        const entry: LocalMessagePin = {
          peerId,
          messageId: message.id,
          pinnedAt: Math.floor(Date.now() / 1000),
          message,
        };
        localPins = [entry, ...localPins.filter((p) => p.messageId !== message.id)];
      } else {
        localPins = localPins.filter((p) => p.messageId !== message.id);
      }
      const serverCandidate = serverPins[0] ?? (pinned && pinned.id !== message.id ? pinned : null);
      const nextPinned = pickNewestPinned(serverCandidate, localPins);
      pinned = nextPinned;
      setPinnedCache(`${accountSlot}:${peerId}`, nextPinned);
      pinnedHidden = false;
      showToast(pin ? "Закреплено у себя" : "Откреплено у себя");
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    }
  }

  async function removeLocalPinById(messageId: number) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    try {
      await api.setLocalMessagePin(peerId, messageId, false, accountSlot);
      if (!jobLive(job)) return;
      localPins = localPins.filter((p) => p.messageId !== messageId);
      const nextPinned = pickNewestPinned(serverPins[0] ?? null, localPins);
      pinned = nextPinned;
      setPinnedCache(`${accountSlot}:${peerId}`, nextPinned);
      showToast("Откреплено у себя");
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    }
  }

  async function doClearLocalPins() {
    confirmClearLocalPins = false;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    try {
      await api.clearLocalMessagePins(peerId, accountSlot);
      if (!jobLive(job)) return;
      localPins = [];
      const nextPinned = pickNewestPinned(serverPins[0] ?? null, []);
      pinned = nextPinned;
      setPinnedCache(`${accountSlot}:${peerId}`, nextPinned);
      showToast("Локальные закрепы очищены");
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err));
    }
  }

  // In groups the typing line names who types, when their name is known.
  const typingLine = $derived.by(() => {
    if (!typing) return "";
    const text = typingText(typing.action);
    if (dialog.kind === "user") return text;
    let who = "";
    for (let i = messages.length - 1; i >= 0 && !who; i--) {
      if (messages[i].senderId === typing.userId) who = sanitizeDisplayLabel(messages[i].senderName);
    }
    return who ? `${who.split(" ")[0]} ${text}` : text;
  });

  /** When the typing status was last sent, to repeat it at most every 5 s. */
  let typingSentAt = 0;
  function announceTyping() {
    if (forumTopic?.closed || dialog.kind === "channel" || dialog.kind === "saved" || editing) return;
    const now = Date.now();
    if (now - typingSentAt < 5000) return;
    typingSentAt = now;
    api.setTyping(peerId, accountSlot, topicId ?? undefined).catch(() => {});
  }

  async function pinMessage(message: Message, pin = pinned?.id !== message.id) {
    if (topicId !== null && (message.peerId !== peerId || message.id <= 0)) return;
    const job = startAccountJob(accountSlot);
    if (!pinScopeLive(job)) return;
    try {
      await api.pinMessage(peerId, message.id, pin, accountSlot);
      if (!pinScopeLive(job)) return;
      pinSummaryGeneration++;
      if (pin) {
        const alreadyKnown = serverPinById.has(message.id);
        serverPins = [message, ...serverPins.filter((m) => m.id !== message.id)];
        if (!alreadyKnown) serverPinnedTotal += 1;
        pinned = message;
        setPinnedCache(pinCacheKey, message);
      } else {
        const wasKnown = serverPinById.has(message.id);
        serverPins = serverPins.filter((m) => m.id !== message.id);
        if (wasKnown) serverPinnedTotal = Math.max(0, serverPinnedTotal - 1);
        const nextPinned = pickNewestPinned(serverPins[0] ?? null, localPins);
        pinned = nextPinned;
        setPinnedCache(pinCacheKey, nextPinned);
      }
      pinnedHidden = false;
      showToast(pin ? "Сообщение закреплено" : "Сообщение откреплено");
      if (pinsDrawerOpen && topicId !== null) void loadPinsDrawer(true);
      else if (!pin) loadPinned(job);
    } catch (err) {
      if (pinScopeLive(job)) error = describeError(err);
    }
  }

  async function evictMessageCache(message: Message, album: boolean) {
    const slot = accountSlot;
    const job = startAccountJob(slot);
    if (!jobLive(job)) return;
    const expectedIds = album && message.groupedId
      ? messages.filter((row) => row.groupedId === message.groupedId).map((row) => row.id)
      : [message.id];
    const finish = beginMessageCacheEviction(slot, peerId, expectedIds);
    if (!finish) return;
    let affectedIds: number[] = [];
    try {
      const result = await api.evictMessageMediaCache(peerId, message.id, album, slot);
      affectedIds = result.messageIds;
      for (const id of affectedIds) invalidateEvictedMessageMedia(peerId, id, slot);
      if (!jobLive(job)) return;
      const affected = new Set(affectedIds);
      if (viewer?.message && affected.has(viewer.message.id) && !viewer.message.mediaPath) {
        releaseViewerFlight();
        viewer = null;
      }
      for (const id of affectedIds) {
        if (byId.get(id)?.mediaPath) continue;
        if (activeAudioId === id) stopAudio();
        delete audio[id];
      }
      if (result.failedPaths > 0) {
        showToast(`Удалено файлов: ${result.removedFiles}. Не удалось удалить: ${result.failedPaths}.`, "error");
      } else {
        showToast(result.removedFiles > 0 ? "Кэш медиа очищен" : "Кэш медиа пуст", "ok");
      }
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err), "error");
    } finally {
      finish(affectedIds);
    }
  }

  function messageMenu(event: MouseEvent, item: Item) {
    const first = item.first;
    if (first.kind === "service") return;
    const items: MenuItem[] = [];
    const pushGroup = (group: MenuItem[]) => {
      if (group.length === 0) return;
      if (items.length > 0) {
        group[0] = { ...group[0], separator: true };
      }
      items.push(...group);
    };

    // Group 1: Core message actions
    const coreGroup: MenuItem[] = [{ label: "Ответить", icon: "reply", action: () => startReply(first) }];
    coreGroup.push({
      label: "Переслать",
      icon: "forward",
      action: () => onforward(item.parts.map((part) => part.id), false),
      holdVariant: {
        label: "Переслать без автора",
        icon: "forward",
        action: () => onforward(item.parts.map((part) => part.id), true),
        delayMs: 450,
      },
    });
    const canExportItem = !item.parts.some((p) => p.exportProtected);
    const selection = window.getSelection()?.toString() ?? "";
    if (selection && canExportItem) {
      coreGroup.push({
        label: "Копировать выделенное",
        icon: "copy",
        action: () => void copyToClipboard(selection, "Текст скопирован"),
      });
    }
    if (item.text) {
      const textMsg = item.parts.find((p) => Boolean(p.text?.trim())) ?? first;
      if (canExportItem) {
        coreGroup.push({
          label: "Копировать текст",
          icon: "copy",
          action: () => void copyToClipboard(item.text, "Текст скопирован"),
        });
      }
      coreGroup.push({
        label: translations[textMsg.id] ? "Скрыть перевод" : "Перевести",
        icon: "sparkle",
        action: () => {
          if (translations[textMsg.id]) {
            const next = { ...translations };
            delete next[textMsg.id];
            translations = next;
          } else {
            void translateSingleMessage(textMsg);
          }
        },
      });
    }
    if (first.kind === "photo" && !first.deleted) {
      coreGroup.push({
        label: "Копировать фото",
        icon: "image",
        action: () => void copyPhotoToClipboard(first),
      });
    }
    if (first.outgoing && !first.deleted && item.parts.length === 1 && (first.kind === "text" || Boolean(first.text))) {
      coreGroup.push({ label: "Изменить", icon: "edit", action: () => startEdit(first) });
    }
    const firstPinned = pinned?.id === first.id || serverPinById.has(first.id);
    const canLocalPin = topicId === null && !first.deleted && !first.ephemeral;
    const isLocallyPinned = localPinnedIds.has(first.id);
    coreGroup.push({
      label: firstPinned ? "Открепить" : "Закрепить",
      icon: firstPinned ? "unpin" : "pin",
      action: () => pinMessage(first, !firstPinned),
      holdVariant: canLocalPin
        ? {
            label: isLocallyPinned ? "Открепить у себя" : "Закрепить у себя",
            icon: isLocallyPinned ? "unpin" : "pin",
            action: () => void toggleLocalPin(first, !isLocallyPinned),
            delayMs: 450,
          }
        : undefined,
    });
    pushGroup(coreGroup);

    // Group 2: Media, links, and voice tools
    const toolsGroup: MenuItem[] = [];
    const mediaParts = item.parts.filter((m) => SAVABLE.has(m.kind));
    const savableParts = mediaParts.filter((m) => !m.exportProtected);
    if (savableParts.length > 0) {
      const unsaved = savableParts.filter((m) => !saves[m.id]?.path);
      if (unsaved.length === 0) {
        const done = saves[savableParts[0].id]?.path;
        if (done) toolsGroup.push({ label: "Показать в папке", icon: "folder", action: () => reveal(done) });
      } else {
        toolsGroup.push({
          icon: "save",
          label: savableParts.length > 1 ? "Сохранить доступные файлы" : "Сохранить файл",
          action: () => unsaved.forEach(save),
        });
      }
    }
    if (mediaParts.length > 0) {
      const cellId = Number((event.target as Element).closest<HTMLElement>("[data-cache-message-id]")?.dataset.cacheMessageId);
      const cacheTarget = mediaParts.find((part) => part.id === cellId) ?? mediaParts[0];
      if (!cacheTarget.deleted && cacheTarget.id > 0) {
        toolsGroup.push({
          label: "Очистить кэш файла",
          icon: "delete",
          action: () => void evictMessageCache(cacheTarget, false),
        });
        if (cacheTarget.groupedId) {
          toolsGroup.push({
            label: "Очистить кэш альбома",
            icon: "delete",
            action: () => void evictMessageCache(cacheTarget, true),
          });
        }
      }
    }
    const anchor = (event.target as HTMLElement).closest("a, button[data-copy-url]");
    const detectedPrices = prefs.currencyLensEnabled && first.text ? extractCurrencyMatches(first.text) : [];
    if (detectedPrices.length > 1) {
      toolsGroup.push({
        label: `Пересчитать все суммы (${detectedPrices.length})`,
        icon: "search",
        action: () =>
          openCurrencyPopover(detectedPrices, new DOMRect(event.clientX, event.clientY, 0, 0), -1),
      });
    }
    const link = anchor
      ? canonicalMessageLink(
          item.parts, anchor.textContent ?? "", anchor.getAttribute("href") ?? anchor.getAttribute("data-copy-url") ?? "",
        )
      : null;
    if (link) {
      toolsGroup.push({
        label: "Копировать ссылку",
        icon: "link",
        action: () => copyLink(link.url),
      });
      toolsGroup.push({
        label: "Открыть ссылку",
        icon: "link",
        action: () => {
          if (link.kind === "mention") onopenchat({ username: link.username });
          else if (link.kind === "mentionId") onopenchat({ id: link.id });
          else void openLink({ href: link.url, label: anchor?.textContent ?? undefined });
        },
      });
    }
    const transcribable = item.parts.find((p) => isTranscribable(p) && !p.exportProtected);
    if (transcribable) {
      const cachedTr = transcripts.get(transcribable.id);
      toolsGroup.push({
        label: "Расшифровать (Groq)",
        icon: "quote",
        action: () => void runTranscribe(transcribable),
      });
      if (cachedTr) {
        toolsGroup.push({
          label: "Копировать расшифровку",
          icon: "copy",
          action: () => void copyToClipboard(cachedTr.text, "Расшифровка скопирована"),
        });
        toolsGroup.push({
          label: "Расшифровать в ответ",
          icon: "reply",
          action: () => void runTranscribe(transcribable, true),
        });
      }
    }
    const seenMessageLinks = new Set<string>();
    const messageLinks: LinkOpenRequest[] = [];
    for (const part of item.parts) {
      const spoilerRanges = part.entities.filter((e) => e.kind === "spoiler");
      const hasConcealedSpoiler = spoilerRanges.length > 0;
      let safeText = part.text;
      let safeEntities = part.entities;
      if (hasConcealedSpoiler) {
        const chars = part.text.split("");
        for (const sp of spoilerRanges) {
          const end = Math.min(chars.length, sp.offset + sp.length);
          for (let idx = Math.max(0, sp.offset); idx < end; idx++) chars[idx] = " ";
        }
        safeText = chars.join("");
        safeEntities = part.entities.filter(
          (e) =>
            !spoilerRanges.some(
              (sp) => e.offset < sp.offset + sp.length && sp.offset < e.offset + e.length,
            ),
        );
      }
      for (const req of extractUrlsFromTextAndEntities(safeText, safeEntities)) {
        const key = `${req.href}\0${req.label ?? ""}`;
        if (!seenMessageLinks.has(key)) {
          seenMessageLinks.add(key);
          messageLinks.push(req);
        }
      }
    }
    if (messageLinks.length > 0) {
      toolsGroup.push({
        label: "Проверить ссылки",
        icon: "link",
        action: () => {
          const linkOpts = { mode: prefs.linkGuardMode, allowlist: prefs.linkGuardAllowlist };
          const cleaner = getTrackingCleaner();
          linkAuditModal = messageLinks.map((req) => ({
            request: req,
            decision: assessWebLink(req, linkOpts),
            cleanedHref: cleaner ? cleaner.clean(req.href) : cleanUrlForOpen(req.href),
          }));
        },
      });
      toolsGroup.push({
        label: "Копировать очищенные ссылки",
        icon: "copy",
        action: () => {
          const cleaner = getTrackingCleaner();
          const cleaned = messageLinks.map((req) =>
            cleaner ? cleaner.clean(req.href) : cleanUrlForOpen(req.href),
          );
          void copyToClipboard(
            cleaned.join("\n"),
            cleaned.length === 1 ? "Ссылка скопирована" : "Очищенные ссылки скопированы",
          );
        },
      });
    }
    pushGroup(toolsGroup);

    // Group 3: Selection and inspection
    const inspectGroup: MenuItem[] = [
      { label: "Выделить", icon: "select", action: () => toggleSelect(item) },
    ];
    if (first.edited || item.parts.some((part) => part.edited)) {
      const editedPart = item.parts.find((part) => part.edited) ?? first;
      inspectGroup.push({ label: "История правок", icon: "edit", action: () => openRevisions(editedPart) });
    }
    inspectGroup.push({ label: "Информация", icon: "info", action: () => void openMessageInfo(first) });
    const detailRows: MenuItem[] = [
      {
        label: `ID: ${first.id}`,
        action: () => void copyToClipboard(String(first.id), "ID сообщения скопирован"),
      },
      {
        label: `Чат ID: ${peerId}`,
        action: () => void copyToClipboard(String(peerId), "ID чата скопирован"),
      },
      {
        label: `Дата: ${formatDay(first.date)} ${formatTime(first.date)} (${first.date})`,
        action: () =>
          void copyToClipboard(
            `${formatDay(first.date)} ${formatTime(first.date)} (${first.date})`,
            "Дата скопирована",
          ),
      },
    ];
    if (first.senderId) {
      detailRows.push({
        label: `Автор ID: ${first.senderId}`,
        action: () => void copyToClipboard(String(first.senderId), "ID автора скопирован"),
      });
    }
    if (first.fileName) {
      detailRows.push({
        label: `Файл: ${first.fileName}`,
        action: () => void copyToClipboard(first.fileName, "Имя файла скопировано"),
      });
    }
    if (first.fileSize > 0) {
      detailRows.push({
        label: `Размер: ${formatFileSize(first.fileSize)}`,
        action: () => void copyToClipboard(formatFileSize(first.fileSize), "Размер скопирован"),
      });
    }
    inspectGroup.push({
      label: "Детали сообщения",
      icon: "info",
      submenu: detailRows,
      action: () => {},
    });
    const roundPart = item.parts.find((p) => p.kind === "round");
    if (roundPart && prefs.roundClientDetails) {
      inspectGroup.push({
        label: "Откуда записан кружок",
        icon: "info",
        action: async () => {
          try {
            const report = await api.inspectRoundVideo(peerId, roundPart.id, accountSlot);
            if (!destroyed && dialog.id === peerId) {
              roundReportModal = {
                title: "Источник кружка",
                body: formatRoundReport(report),
              };
            }
          } catch (err) {
            showToast(describeError(err));
          }
        },
      });
    }
    const videoPart = item.parts.find((p) => p.kind === "video" && !p.deleted);
    if (videoPart && !forumTopic?.closed) {
      const targetPeer = peerId;
      const targetSlot = accountSlot;
      const sourceMsgId = videoPart.id;
      inspectGroup.push({
        label: "Отправить как кружок (ffmpeg)",
        icon: "video",
        action: async () => {
          showToast("Конвертация видео в кружок…");
          try {
            const sent = await api.sendVideoAsRound(
              targetPeer,
              targetPeer,
              sourceMsgId,
              null,
              false,
              targetSlot,
              topicId ?? undefined,
            );
            if (!destroyed && dialog.id === targetPeer) {
              append(sent);
              onsent(sent);
              showToast("Кружок отправлен", "ok");
            }
          } catch (err) {
            showToast(describeError(err));
          }
        },
      });
    }
    pushGroup(inspectGroup);

    // Group 4: Destructive actions
    const dangerGroup: MenuItem[] = [
      { label: "Удалить", icon: "delete", danger: true, action: () => askDelete(item) },
    ];
    const burnable = item.parts.filter(
      (part) => part.ephemeral && !part.deleted && (part.outgoing || dialog.kind !== "channel"),
    );
    if (burnable.length > 0) {
      dangerGroup.push({
        label: "Сжечь сейчас",
        icon: "delete",
        danger: true,
        action: () => (confirmBurn = { ids: burnable.map((part) => part.id) }),
      });
    }
    pushGroup(dangerGroup);

    const pluginMenuItems = pluginEngine.getMenuItems("message");
    if (pluginMenuItems.length > 0) {
      const pluginGroup: MenuItem[] = pluginMenuItems.map((pm) => ({
        label: pm.label,
        icon: (pm.icon as MenuItem["icon"]) || "sparkle",
        danger: pm.danger,
        action: () => {
          const targetPeer = peerId;
          const targetSlot = accountSlot;
          const capturedDraft = draft;
          const capturedRev = draftRevision;
          void pluginEngine
            .invokeMenuItem(pm.pluginId, pm.id, {
              peerId: targetPeer,
              messageId: first.id,
              chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
              text: item.text,
              senderName: first.senderName,
              slot: targetSlot,
            })
            .then(async (res) => {
              if (!res || destroyed || peerId !== targetPeer || accountSlot !== targetSlot) return;
              if (res.copyText) await copyToClipboard(res.copyText, "Скопировано");
              if (
                typeof res.insertDraft === "string" &&
                draft === capturedDraft &&
                draftRevision === capturedRev
              ) {
                lastPluginComposerDraft = res.insertDraft;
                draft = res.insertDraft;
                await tick();
                input?.focus();
              }
              if (res.toast) showToast(res.toast);
            })
            .catch((err) => {
              if (!destroyed && peerId === targetPeer && accountSlot === targetSlot) {
                showToast(describeError(err));
              }
            });
        },
      }));
      pushGroup(pluginGroup);
    }

    const target = item.parts.find((part) => part.reactions.length > 0) ?? first;
    const quick = quickReactions();
    const canEditMsg =
      first.outgoing && !first.deleted && item.parts.length === 1 && (first.kind === "text" || Boolean(first.text));
    const quickActions: MenuQuickAction[] = [];
    for (const actionId of prefs.contextQuickActions) {
      if (quickActions.length >= 5) break;
      if (actionId === "reply") {
        quickActions.push({ id: "reply", label: "Ответить", icon: "reply", action: () => startReply(first) });
      } else if (actionId === "copy" && item.text && !item.parts.some((p) => p.exportProtected)) {
        quickActions.push({
          id: "copy",
          label: "Копировать",
          icon: "copy",
          action: () => void copyToClipboard(item.text, "Текст скопирован"),
        });
      } else if (actionId === "forward") {
        quickActions.push({
          id: "forward",
          label: "Переслать",
          icon: "forward",
          action: () => onforward(item.parts.map((part) => part.id), false),
        });
      } else if (actionId === "pin") {
        quickActions.push({
          id: "pin",
          label: firstPinned ? "Открепить" : "Закрепить",
          icon: firstPinned ? "unpin" : "pin",
          action: () => pinMessage(first, !firstPinned),
        });
      } else if (actionId === "delete") {
        quickActions.push({
          id: "delete",
          label: "Удалить",
          icon: "delete",
          danger: true,
          action: () => askDelete(item),
        });
      } else if (actionId === "edit" && canEditMsg) {
        quickActions.push({ id: "edit", label: "Изменить", icon: "edit", action: () => startEdit(first) });
      } else if (actionId === "select") {
        quickActions.push({ id: "select", label: "Выделить", icon: "select", action: () => toggleSelect(item) });
      }
    }

    const repeatHandler =
      prefs.doubleRmbAction !== "none"
        ? () => {
            if (item.first.id === lastRmbMsgId && performance.now() - lastRmbAt <= 350) {
              lastRmbAt = 0;
              lastRmbMsgId = 0;
              closeMenu();
              executeDoubleRmbAction(item);
              return true;
            }
            return false;
          }
        : null;

    openMenu(
      event,
      items,
      quick.length > 0
        ? {
            emojis: quick,
            active: target.reactions.find((r) => r.mine)?.emoji ?? null,
            pick: (emoji) => react(target, emoji),
          }
        : null,
      menuOwner,
      quickActions,
      repeatHandler,
    );
  }

  let lastRmbMsgId = 0;
  let lastRmbAt = 0;

  function executeDoubleRmbAction(item: Item) {
    const rmbAction = prefs.doubleRmbAction;
    if (rmbAction === "reply") startReply(item.first);
    else if (rmbAction === "copy" && item.text && !item.parts.some((p) => p.exportProtected)) {
      void copyToClipboard(item.text, "Текст скопирован");
    }
    else if (rmbAction === "forward") onforward(item.parts.map((p) => p.id), false);
    else if (rmbAction === "pin") {
      const isPinned = pinned?.id === item.first.id || serverPinById.has(item.first.id);
      pinMessage(item.first, !isPinned);
    } else if (rmbAction === "delete") askDelete(item);
    else if (rmbAction === "select") toggleSelect(item);
  }

  function handleMessageContextMenu(event: MouseEvent, item: Item) {
    const mentionEl = (event.target as Element | null)?.closest<HTMLElement>("[data-mention-id], [data-mention-username]");
    if (dialog.kind === "group" && mentionEl) {
      const uid = Number(mentionEl.dataset.mentionId);
      if (Number.isSafeInteger(uid) && uid > 0 && uid !== dialog.id && (cachedSelfId === null || uid !== cachedSelfId)) {
        event.preventDefault();
        openMemberAdminMenu(event, uid, mentionEl.textContent?.trim() || "Участник");
        return;
      }
      const uname = mentionEl.dataset.mentionUsername;
      if (uname && (!selfUsername || uname.toLowerCase() !== selfUsername.toLowerCase())) {
        event.preventDefault();
        void openMentionUsernameAdminMenu(event, uname, mentionEl.textContent?.trim() || `@${uname}`);
        return;
      }
    }
    const rmbAction = prefs.doubleRmbAction;
    if (rmbAction !== "none" && item.first.kind !== "service") {
      const nowMs = performance.now();
      if (item.first.id === lastRmbMsgId && nowMs - lastRmbAt <= 350) {
        event.preventDefault();
        lastRmbAt = 0;
        lastRmbMsgId = 0;
        closeMenu();
        executeDoubleRmbAction(item);
        return;
      }
      lastRmbMsgId = item.first.id;
      lastRmbAt = nowMs;
    }
    messageMenu(event, item);
  }

  function albumColumns(count: number): number {
    return count === 2 || count === 4 ? 2 : 3;
  }

  function noteHeadScroll() {
    if (!headScroll || !scroller || scroller.scrollTop === headScroll.top) return;
    headScroll.top = scroller.scrollTop;
    headScroll.moved = true;
  }

  let lastScrollHeight = 0;

  function setScrollTop(scroll: HTMLElement, top: number) {
    // A user scroll can happen before the browser delivers its scroll event.
    noteHeadScroll();
    scroll.scrollTop = top;
    lastScrollHeight = scroll.scrollHeight;
    if (headScroll) headScroll.top = scroll.scrollTop;
  }

  function syncScrollWindow(scroll: HTMLElement) {
    winTop = scroll.scrollTop;
    winHeight = scroll.clientHeight || winHeight;
    lastScrollHeight = scroll.scrollHeight;
    atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < BOTTOM_MARGIN;
    if (atBottom) unseen = 0;
  }

  let bottomPinToken = 0;
  let bottomPinRaf = 0;

  async function scrollToBottom(job?: AccountJob) {
    const token = ++bottomPinToken;
    unreadFrom = null;
    revealState = null;
    await tick();
    if (destroyed || token !== bottomPinToken || (job && !jobLive(job))) return;
    if (scroller) {
      winHeight = scroller.clientHeight || winHeight;
      winTop = Math.max(0, layout.total - winHeight);
      flushSync();
      if (destroyed || token !== bottomPinToken || (job && !jobLive(job)) || !scroller) return;

      for (let pass = 0; pass < 2; pass++) {
        let changed = false;
        for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
          const h = row.getBoundingClientRect().height || row.offsetHeight;
          if (recordRowHeight(row, h)) changed = true;
        }
        pendingRowSizes.clear();
        if (!changed) break;
        rowHeightsRevision += 1;
        winTop = Math.max(0, layout.total - (scroller.clientHeight || winHeight));
        flushSync();
        if (destroyed || token !== bottomPinToken || (job && !jobLive(job)) || !scroller) return;
      }

      setScrollTop(scroller, scroller.scrollHeight);
      syncScrollWindow(scroller);
      if (bottomPinRaf) cancelAnimationFrame(bottomPinRaf);
      bottomPinRaf = requestAnimationFrame(() => {
        bottomPinRaf = 0;
        if (destroyed || token !== bottomPinToken || (job && !jobLive(job)) || !scroller) return;
        setScrollTop(scroller, scroller.scrollHeight);
        syncScrollWindow(scroller);
        atBottom = true;
        unseen = 0;
      });
    }
    atBottom = true;
    unseen = 0;
  }

  /** First index of the row that carries `id` (albums: any part, as in
   *  revealMessage), or -1 when it is not in the loaded page. */
  function rowIndexOf(id: number): number {
    return items.findIndex((item) => item.key === id || item.parts.some((part) => part.id === id));
  }

  type ViewportAnchor = { id: number; offset: number };

  function captureHeadAnchor(scroll: HTMLElement, merged: Message[]): ViewportAnchor | null {
    const top = scroll.getBoundingClientRect().top + topInset;
    const survivingIds = new Set(merged.map((message) => message.id));
    for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      if (rect.top >= top + scroll.clientHeight) break;
      const item = items.find((item) => item.key === Number(row.dataset.rowKey));
      const part = item?.parts.find((part) => survivingIds.has(part.id));
      if (part) return { id: part.id, offset: rect.top - top };
    }
    return null;
  }

  function restoreViewport(
    scroll: HTMLElement,
    anchor: ViewportAnchor | null,
    previousTop: number,
    job: AccountJob,
  ) {
    cancelPendingRowFlush();
    const index = anchor ? rowIndexOf(anchor.id) : -1;
    if (anchor && index >= 0) winTop = Math.max(0, layout.cum[index] - anchor.offset);
    flushSync();
    if (!jobLive(job) || scroll !== scroller) return false;

    let top: number | null = null;
    if (anchor && index >= 0) {
      const key = String(items[index].key);
      const viewportTop = scroll.getBoundingClientRect().top + topInset;
      let changed = false;
      // Seed the model from the rendered rows before syncing winTop. A large
      // height change above the anchor can otherwise window it out again
      // before the ResizeObserver has a chance to measure the new page.
      for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
        const rect = row.getBoundingClientRect();
        if (recordRowHeight(row, rect.height)) changed = true;
        if (row.dataset.rowKey === key) top = scroll.scrollTop + rect.top - viewportTop - anchor.offset;
      }
      if (changed) {
        rowHeightsRevision += 1;
        flushSync();
        if (!jobLive(job) || scroll !== scroller) return false;
        for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
          if (row.dataset.rowKey === key) {
            top = scroll.scrollTop + row.getBoundingClientRect().top - viewportTop - anchor.offset;
            break;
          }
        }
      }
    }
    setScrollTop(scroll, Math.max(0, top ?? previousTop));
    syncScrollWindow(scroll);
    return top !== null;
  }

  function navigateDown() {
    const origin = pinReturn;
    pinReturn = null;
    const job = origin?.job ?? startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    revealSeq += 1;
    clearRevealShowTimer();
    revealState = null;
    if (origin) {
      bottomPinToken += 1;
      if (scroller && restoreViewport(scroller, origin.anchor, scroller.scrollTop, job)) return;
      if (jobLive(job)) void scrollToBottom(job);
      return;
    }
    const hadUnseen = unseen > 0;
    void scrollToBottom(job);
    if (hadUnseen && !ghostRead) void markRead();
  }

  /** The id of the first unread incoming row of `rows` (oldest first): the
   *  last `unread` incoming rows are the unread ones, so the anchor is their
   *  oldest — the message the divider is drawn before. */
  function unreadAnchorId(rows: Message[], unread: number): number | null {
    if (unread <= 0) return null;
    const incoming = rows.filter((message) => !message.outgoing);
    if (incoming.length === 0) return null;
    return incoming[Math.max(0, incoming.length - unread)].id;
  }

  /** Re-bases the render window on the unread divider and scrolls there
   *  WITHOUT requiring the row to be mounted: the divider usually sits far
   *  above the current window, where querySelector finds nothing. The model
   *  offset mounts it first, then the real element position refines it. */
  async function scrollToUnread(job: AccountJob) {
    await tick();
    if (destroyed || !jobLive(job) || !scroller) return;
    const index = unreadFrom === null ? -1 : rowIndexOf(unreadFrom);
    if (index < 0) return; // Not in the loaded page: keep the current position.
    const offset = Math.max(0, layout.cum[index] - 12);
    winTop = offset;
    flushSync();
    if (!jobLive(job) || !scroller) return;
    // The divider's row may be positioned. Measure against the scroller
    // viewport so the offset includes earlier rows and the day pill above it.
    const divider = content?.querySelector(".unread-divider")?.getBoundingClientRect();
    const top = divider && divider.height > 0
      ? scroller.scrollTop + divider.top - scroller.getBoundingClientRect().top - scroller.clientTop - topInset - 12
      : offset;
    setScrollTop(scroller, Math.max(0, top));
    syncScrollWindow(scroller);
  }

  // An account switch unmounts this chat; in-flight async work must not keep
  // calling the API under the NEW active account (a cross-account read/send).
  let destroyed = false;
  onDestroy(() => {
    // A same-account chat close flushes synchronously. Logout/account switch
    // invalidates draftJob first, so an unmount cannot resurrect a purged draft.
    flushDraft();
    destroyed = true;
    cancelAvatarHold();
    revokeAll();
    closeMenuForOwner(menuOwner);
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    clearRevealShowTimer();
    clearFloodRetryTimer();
    if (appliedRecordMute) {
      appliedRecordMute = false;
      void setRecordingAudioMute(false).catch(() => {});
    }
    if (timelineHideTimer !== null) {
      clearTimeout(timelineHideTimer);
      timelineHideTimer = null;
    }
    if (scrollPauseTimer !== null) {
      clearTimeout(scrollPauseTimer);
      scrollPauseTimer = null;
    }
    scroller?.removeAttribute("data-scrolling");
    if (reactionBurstTimer !== null) {
      clearTimeout(reactionBurstTimer);
      reactionBurstTimer = null;
    }
    for (const t of freshTimers.values()) clearTimeout(t);
    freshTimers.clear();
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    flashEl?.classList.remove("flash");
    flashEl = null;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    suppressClick = false;
    if (bottomPinRaf) {
      cancelAnimationFrame(bottomPinRaf);
      bottomPinRaf = 0;
    }
    // A drag in flight must not keep listening on a dead chat. The two
    // `{once}` listeners are removed too: removal without a matching add is
    // harmless, and the pending one would otherwise survive the unmount.
    window.removeEventListener("pointermove", dragMove);
    window.removeEventListener("pointerup", dragStop);
    window.removeEventListener("pointercancel", dragStop);
    if (dragRaf) {
      cancelAnimationFrame(dragRaf);
      dragRaf = 0;
    }
    olderRequest = null;
    transcripts = new Map();
    transcribingIds = new Set();
    expandedSpamKeys = new Set();
    liveStreamIds = new Set();
    revealedAdIds = new Set();
    revealedPluginIds = new Set();
    scheduleOpen = false;
    pollModalOpen = false;
    p2pMenuOpen = false;
    inlineBusyKey = null;
    releaseViewerFlight();
    releaseAudioFlight();
    gapBeforeIds.clear();
    gapFillInFlight.clear();
    messages = [];
    quoteRows = new Map();
    quoteAuthors = new Map();
    quoteInFlight.clear();
    quoteQueued.clear();
    quoteMisses.clear();
    quoteBatchQueued = false;
    rowHeights.clear();
    rowHeightsRevision += 1;
    audio = {};
    activeAudioId = null;
    fullAudioOpen = false;
    serverPins = [];
    serverPinnedTotal = 0;
    localPins = [];
    searchResults = [];
    saves = {};
    richDocumentSaves.clear();
    failedOutgoing = [];
    outgoingQueue = [];
    outboxLoad += 1;
    uploads = [];
    reactionVersions.clear();
    editVersions.clear();
    burning.clear();
    liveEditedIds.clear();
    receiptsAsc = [];
    if (undoSendTimer !== null) {
      clearInterval(undoSendTimer);
      undoSendTimer = null;
    }
    undoSendJob = null;
    openLinkSeq += 1;
    resolveLinkGuard(false);
  });

  /** A switch invalidates the account epoch; unmount invalidates local work. */
  function jobLive(job: AccountJob): boolean {
    return !destroyed && accountJobIsCurrent(job);
  }

  const draftJob = startAccountJob(accountSlot);
  const composerDraft = $derived(editing ? savedDraft : draft);
  let draftRevision = 0;
  let draftPublishRevision = 0;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;

  function publishDraft(text: string, revision: number) {
    if (destroyed || !accountJobIsCurrent(draftJob)) return;
    const update = { slot: accountSlot, peerId, text, revision, ...(topicId === null ? {} : { topicId }) };
    // Main saves under update.slot/update.peerId: on a fast chat switch the
    // unmount flush lands after open() already moved its mutable fallbacks.
    ondraft(text, update);
  }

  function flushDraft() {
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    publishDraft(mergeDrafts(pendingUndoDraft, composerDraft), ++draftPublishRevision);
  }

  $effect(() => {
    // Track editor changes independently so a countdown cannot invalidate a send.
    void composerDraft;
    draftRevision += 1;
  });

  $effect(() => {
    const text = mergeDrafts(pendingUndoDraft, composerDraft);
    const revision = ++draftPublishRevision;
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    if (destroyed || !accountJobIsCurrent(draftJob)) return;
    draftTimer = setTimeout(() => {
      draftTimer = null;
      publishDraft(text, revision);
    }, 400);
  });

  // Ids with a burn in flight: the server's deletion event can arrive BEFORE
  // the burn response returns the preserved path, so applyDeletion must not
  // drop the row out from under the pending chip.
  let burning = new Set<number>();

  async function markRead() {
    const job = startAccountJob(accountSlot);
    // Check immediately before the RPC: an await earlier in open() must not
    // send a receipt after the window was hidden or the account switched.
    if (!jobLive(job) || document.visibilityState !== "visible" || !document.hasFocus()) return;
    if (topicId !== null) {
      const maxId = messages.reduce((maxId, message) => Math.max(maxId, message.id), 0);
      if (maxId <= Math.max(topicReadSent, forumTopic?.readInboxMaxId ?? 0)) return;
      topicReadSent = maxId;
      try {
        await forumApi.markRead(accountSlot, peerId, topicId, maxId);
        if (jobLive(job)) onforumread?.(topicId, maxId);
      } catch {
        if (topicReadSent === maxId) topicReadSent = 0;
      }
      return;
    }
    try {
      await api.markRead(peerId, accountSlot);
      if (!jobLive(job)) return;
      onread(peerId);
    } catch {
      // Not worth interrupting the user: the next open tries again.
    }
  }

  async function loadHistoryPage(beforeId: number | null) {
    if (topicId === null) {
      const rows = await api.history(peerId, beforeId, PAGE, accountSlot);
      return { messages: rows, nextBeforeId: rows.length < PAGE ? null : rows.at(-1)?.id ?? null };
    }
    return forumApi.history(accountSlot, peerId, topicId, PAGE, beforeId);
  }

  function applyOpenSettings(prefs: AppSettings) {
    const eff = effectivePrivacy(prefs, accountSlot);
    if (eff) {
      saveDeleted = eff.saveDeleted;
      saveTtl = eff.saveTtl;
      ghostRead = eff.ghostRead;
    }
    stripOnPaste = prefs.stripTrackingOnPaste;
    dateOfForwardedMsg = prefs.dateOfForwardedMsg;
    showResultsBeforeVoting = prefs.showResultsBeforeVoting;
    setTrackingSettings({ onOpen: prefs.stripTrackingOnOpen, onPaste: prefs.stripTrackingOnPaste });
    setShowSeconds(prefs.showSeconds);
  }

  let floodRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let floodRetryUsed = false;

  function clearFloodRetryTimer() {
    if (floodRetryTimer !== null) {
      clearTimeout(floodRetryTimer);
      floodRetryTimer = null;
    }
  }

  function floodWaitSecondsFromError(err: unknown): number {
    if (typeof err === "object" && err !== null) {
      const rec = err as { code?: unknown; waitSeconds?: unknown; message?: unknown };
      const isFloodCode = rec.code === "FLOOD_WAIT" || rec.code === "FLOOD_PREMIUM_WAIT";
      const hasWait = typeof rec.waitSeconds === "number" && Number.isFinite(rec.waitSeconds) && rec.waitSeconds > 0;
      if (hasWait && (isFloodCode || !("code" in err) || rec.code === undefined || rec.code === null)) {
        return rec.waitSeconds as number;
      }
      if (isFloodCode && typeof rec.message === "string") {
        const m = /FLOOD_(?:PREMIUM_)?WAIT[_\s:]*(\d+)/i.exec(rec.message);
        if (m) return Number(m[1]);
      }
    }
    return 0;
  }

  function open() {
    closeMenuForOwner(menuOwner);
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    floodRetryUsed = false;
    clearFloodRetryTimer();
    loadPinned(job);
    if (!jobLive(job)) return;
    api.allowedReactions(peerId, accountSlot).then(
      revocable((list) => {
        if (jobLive(job)) allowed = list;
      }),
      () => {},
    );
    // Ticks are drawn in user and group chats; chat_receipts is a local
    // mirror of the readOutbox events, so a stub dialog (opened from search)
    // can seed the watermark without waiting for a live event.
    approxActivity = null;
    approxFetchKey = "";
    if (topicId === null && (dialog.kind === "user" || dialog.kind === "group") && jobLive(job)) {
      api.chatReceipts(peerId, 500, accountSlot).then(
        revocable((list) => {
          if (!jobLive(job) || !Array.isArray(list) || list.length === 0) return;
          readAt ??= list[0]?.at ?? null;
          readBox = Math.max(readBox, list[0]?.maxId ?? 0);
          receiptsAsc = buildReceiptsAsc(list);
        }),
        () => {},
      );
    }
    if (dialog.kind === "channel" && jobLive(job)) {
      api.channelStatus(peerId, accountSlot).then(
        revocable((status) => {
          if (jobLive(job) && status) channelStatus = status;
        }),
        () => {},
      );
    }

    const loadFresh = () => {
      if (!jobLive(job)) return;
      clearFloodRetryTimer();
      liveEditedIds = new Set();
      deletedDuringLoadIds.clear();
      headRefreshPending = true;
      if (scroller && messages.length > 0) headScroll = { top: scroller.scrollTop, moved: false };
      loadHistoryPage(null).then(
        revocable((page) => {
          if (!jobLive(job)) return;
          try {
            const fresh = page.messages.reverse();
            noteHeadScroll();
            const scroll = headScroll?.moved ? scroller : undefined;
            headScroll = null;
            if (scroll) {
              // The network can resolve before the scroll event's animation frame.
              // Mount the rows at the live position before choosing the anchor.
              syncScrollWindow(scroll);
              flushSync();
              if (!jobLive(job)) return;
            }
            const previousTop = scroll?.scrollTop ?? 0;
            const merged = mergeHistoryPage(messages, fresh, liveEditedIds, deletedDuringLoadIds);
            const anchor = scroll ? captureHeadAnchor(scroll, merged) : null;
            messages = merged;
            headRefreshPending = false;
            topicNextBeforeId = page.nextBeforeId;
            reachedStart = page.nextBeforeId === null;
            unreadFrom = unreadAnchorId(messages, scopeUnread);
            const finishFresh = () => {
              if (!jobLive(job)) return;
              if (scopeUnread > 0 && !ghostRead) markRead();
              headScroll = null;
              loading = false;
            };
            if (scroll) {
              restoreViewport(scroll, anchor, previousTop, job);
              finishFresh();
            } else {
              const scrolled = unreadFrom !== null ? scrollToUnread(job) : scrollToBottom(job);
              scrolled.then(revocable(finishFresh), revocable(finishFresh));
            }
          } catch (err) {
            if (jobLive(job)) {
              error = describeError(err);
              headScroll = null;
              loading = false;
            }
          }
        }),
        revocable((err) => {
          if (!jobLive(job)) return;
          headScroll = null;
          const waitSec = floodWaitSecondsFromError(err);
          if (!floodRetryUsed && waitSec > 0 && (messages.length > 0 || waitSec <= 30)) {
            floodRetryUsed = true;
            headRefreshPending = false;
            if (messages.length > 0) loading = false;
            floodRetryTimer = setTimeout(() => {
              floodRetryTimer = null;
              if (jobLive(job)) loadFresh();
            }, (waitSec + 1) * 1000);
            return;
          }
          error = describeError(err);
          headRefreshPending = false;
          loading = false;
        }),
      );
    };

    const loadCached = () => {
      if (!jobLive(job)) return;
      api.cachedHistory(peerId, null, PAGE, accountSlot, topicId).then(
        revocable((cached) => {
          if (!jobLive(job)) return;
          try {
            const cachedRows = cached.reverse();
            if (cachedRows.length > 0) {
              messages = messages.length > 0 ? mergeHistoryPage(messages, cachedRows, liveEditedIds, deletedDuringLoadIds) : cachedRows;
              // With unread messages the first painted frame must already sit on the
              // divider: jumping to the bottom here made the view hop once the fresh
              // page landed (and left the divider row outside the render window).
              unreadFrom = unreadAnchorId(messages, scopeUnread);
              const positioned = unreadFrom !== null ? scrollToUnread(job) : scrollToBottom(job);
              positioned.then(
                revocable(() => {
                  if (jobLive(job) && headScroll && !headScroll.moved && scroller) {
                    headScroll.top = scroller.scrollTop;
                  }
                }),
              );
            }
          } catch {
            // The cache is best-effort; the network load reports errors.
          }
          loadFresh();
        }),
        revocable(() => {
          // The cache is only a head start; the network load reports errors.
          loadFresh();
        }),
      );
    };

    const startInitialLoad = () => {
      if (!jobLive(job)) return;
      loadCached();
    };

    // Live settings arrive as a prop; the null snapshot (tests, Main still
    // loading) pays one IPC round-trip for the same fields.
    if (appSettings) {
      applyOpenSettings(appSettings);
      startInitialLoad();
      return;
    }
    api.getSettings().then(
      revocable((prefs) => {
        if (!jobLive(job)) return;
        applyOpenSettings(appSettings ?? prefs);
        startInitialLoad();
      }),
      revocable(() => {
        // Off is the safe fallback: a deleted row disappears as in plain Telegram.
        startInitialLoad();
      }),
    );
  }

  // A message to show from the global search, now or once history is in.
  $effect(() => {
    if (jumpTo === null || loading) return;
    const target = jumpTo;
    revealMessage(target)
      .catch((err) => {
        if (!destroyed) showToast(describeError(err));
      })
      .finally(() => {
        if (!destroyed && jumpTo === target) onjumped();
      });
  });

  let olderRequest: Promise<void> | null = null;
  const gapBeforeIds = new Set<number>();
  const gapFillInFlight = new Set<number>();
  const deletedDuringLoadIds = new Set<number>();

  async function fillHistoryGap(gapId: number) {
    if (gapFillInFlight.has(gapId) || !gapBeforeIds.has(gapId)) return;
    const job = startAccountJob(accountSlot);
    if (destroyed || !jobLive(job)) return;
    gapFillInFlight.add(gapId);
    try {
      const result = await revocablePromise(loadHistoryPage(gapId));
      const page = result.messages.reverse().filter((m) => !deletedDuringLoadIds.has(m.id));
      if (destroyed || !jobLive(job)) return;
      gapBeforeIds.delete(gapId);
      if (page.length === 0) return;
      const minLoaded = page[0].id;
      let olderExisting: Message | undefined;
      for (let idx = messages.length - 1; idx >= 0; idx--) {
        if (messages[idx].id < gapId) {
          olderExisting = messages[idx];
          break;
        }
      }
      const overlapped =
        result.nextBeforeId === null ||
        (olderExisting !== undefined && minLoaded <= olderExisting.id);
      if (!overlapped) {
        gapBeforeIds.add(minLoaded);
      }
      const mergedMap = new Map<number, Message>();
      for (const m of messages) mergedMap.set(m.id, m);
      for (const m of page) {
        const prev = mergedMap.get(m.id);
        mergedMap.set(m.id, prev ? mergeEditedMessage(prev, m) : m);
      }
      messages = [...mergedMap.values()].sort((a, b) => a.id - b.id);
    } catch {
      // Leave gapId tracked so a later scroll can retry.
    } finally {
      gapFillInFlight.delete(gapId);
    }
  }

  function loadOlder(): Promise<void> {
    if (olderRequest) return olderRequest;
    const job = startAccountJob(accountSlot);
    if (loading || loadingOlder || reachedStart || (messages.length === 0 && topicNextBeforeId === null) || !scroller || !jobLive(job)) {
      return Promise.resolve();
    }
    loadingOlder = true;
    error = "";
    olderRequest = (async () => {
      try {
        const beforeId = topicId === null ? (messages[0]?.id ?? null) : topicNextBeforeId;
        const page = await revocablePromise(loadHistoryPage(beforeId));
        const older = page.messages.reverse().filter((m) => !deletedDuringLoadIds.has(m.id));
        if (!jobLive(job)) return;
        topicNextBeforeId = page.nextBeforeId;
        reachedStart = page.nextBeforeId === null;
        if (older.length > 0) {
          // Keep the message under the user's eyes where it was and de-dupe
          // any live row that arrived while this page was in flight.
          const present = new Set(messages.map((message) => message.id));
          const scroll = scroller;
          const before = scroll.scrollHeight - scroll.scrollTop;
          const merged = [...older.filter((message) => !present.has(message.id)), ...messages];
          const anchor = captureHeadAnchor(scroll, merged);
          cancelPendingRowFlush();
          messages = merged;
          if (anchor) {
            restoreViewport(scroll, anchor, scroll.scrollTop, job);
          } else {
            flushSync();
            if (!jobLive(job) || scroll !== scroller) return;
            setScrollTop(scroll, Math.max(0, scroll.scrollHeight - before));
            syncScrollWindow(scroll);
          }
        }
      } finally {
        olderRequest = null;
        if (jobLive(job)) loadingOlder = false;
      }
    })();
    return olderRequest;
  }

  let headerScrolled = $state(false);
  let headerCollapsed = $state(false);
  let timelineVisible = $state(false);
  let timelineRatio = $state(1);
  let timelineHideTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    void dialog.id;
    headerScrolled = false;
    headerCollapsed = false;
    timelineVisible = false;
    timelineRatio = 1;
    if (timelineHideTimer !== null) {
      clearTimeout(timelineHideTimer);
      timelineHideTimer = null;
    }
  });

  $effect(() => {
    if (!prefs.collapseHeaderOnScroll || selecting || searchOpen) {
      headerCollapsed = false;
    }
  });

  function scrubToItemIndex(idx: number) {
    if (!scroller || items.length === 0) return;
    const clamped = Math.max(0, Math.min(items.length - 1, idx));
    const top = layout.cum[clamped] ?? 0;
    setScrollTop(scroller, top);
    syncScrollWindow(scroller);
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    timelineRatio = maxScrollTop > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScrollTop)) : 1;
    if (prefs.chatTimelineScrubber && items.length >= 25) {
      timelineVisible = true;
      if (timelineHideTimer !== null) clearTimeout(timelineHideTimer);
      timelineHideTimer = setTimeout(() => {
        timelineHideTimer = null;
        timelineVisible = false;
      }, 1400);
    }
  }

  let lastGapScrollTop = 0;
  function onscroll() {
    if (!scroller) return;
    if (scrollIdleTimer !== null) clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => {
      scrollIdleTimer = null;
    }, 140);
    const curScrollTop = scroller.scrollTop;
    const prevGapScrollTop = lastGapScrollTop;
    const scrolledDown = curScrollTop > prevGapScrollTop && curScrollTop > 0;
    const scrolledUp = prevGapScrollTop > 0 && curScrollTop < prevGapScrollTop;
    lastGapScrollTop = curScrollTop;
    const distFromBottom = Math.max(0, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
    headerScrolled =
      scroller.scrollHeight > scroller.clientHeight + 24 &&
      (distFromBottom > 36 || scroller.scrollTop > 24);
    if (prefs.collapseHeaderOnScroll && !selecting && !searchOpen) {
      if (!scrolledDown && distFromBottom > 260 && curScrollTop > 120) {
        headerCollapsed = true;
      } else if (scrolledDown || distFromBottom < 120) {
        headerCollapsed = false;
      }
    }
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    timelineRatio = maxScrollTop > 0 ? Math.min(1, Math.max(0, curScrollTop / maxScrollTop)) : 1;
    if (prefs.chatTimelineScrubber && items.length >= 25) {
      timelineVisible = true;
      if (timelineHideTimer !== null) clearTimeout(timelineHideTimer);
      timelineHideTimer = setTimeout(() => {
        timelineHideTimer = null;
        timelineVisible = false;
      }, 1400);
    } else {
      timelineVisible = false;
    }
    syncScrollWindow(scroller);
    showFloatingDay();
    if (scroller.scrollTop < LOAD_MARGIN) {
      loadOlder().catch((err) => {
        if (!destroyed) error = describeError(err);
      });
    }
    if ((scrolledDown || scrolledUp) && gapBeforeIds.size > 0 && windowed.list.length > 0) {
      const firstId = windowed.list[0].first.id;
      const lastItem = windowed.list[windowed.list.length - 1];
      const lastId = lastItem.parts[lastItem.parts.length - 1]?.id ?? lastItem.first.id;
      for (const gapId of gapBeforeIds) {
        if (gapId >= firstId && gapId <= lastId) {
          void fillHistoryGap(gapId);
          break;
        }
      }
    }
  }

  let scrollRaf = 0;
  let scrollPauseTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleScroll() {
    noteHeadScroll();
    if (prefs.pauseAnimationsOnScroll && scroller) {
      if (!scroller.hasAttribute("data-scrolling")) {
        scroller.setAttribute("data-scrolling", "1");
      }
      if (scrollPauseTimer !== null) clearTimeout(scrollPauseTimer);
      scrollPauseTimer = setTimeout(() => {
        scrollPauseTimer = null;
        scroller?.removeAttribute("data-scrolling");
      }, 160);
    } else if (scrollPauseTimer !== null) {
      clearTimeout(scrollPauseTimer);
      scrollPauseTimer = null;
      scroller?.removeAttribute("data-scrolling");
    }
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      onscroll();
      // A wheel scroll under a stationary dragging pointer moves a different
      // row under it; the drag range must follow without a pointermove.
      if (dragMoved) dragTrack();
    });
  }

  function append(message: Message) {
    if (messages.some((existing) => existing.id === message.id)) return false;
    messages = [...messages, message];
    markFreshMessage(message.id);
    return true;
  }

  /** The deletion event carries no anti-delete flag, so mirror the current setting. */
  function applyDeletion(ids: number[], keepLocallyOverride?: boolean) {
    const gone = new Set(ids);
    const forceSave = keepLocallyOverride ?? saveDeleted;
    if (!forceSave) {
      for (const id of gone) deletedDuringLoadIds.add(id);
    }
    if (forceSave) {
      const deletedAt = Math.floor(Date.now() / 1000);
      messages = messages.map((message) =>
        gone.has(message.id)
          ? { ...message, deleted: true, deletedAt: message.deletedAt ?? deletedAt }
          : message,
      );
    } else {
      // Preserved media (a burn with save_ttl) and rows already kept by
      // anti-delete stay reachable: the row becomes a chip instead of
      // vanishing together with the file.
      const deletedAt = Math.floor(Date.now() / 1000);
      messages = messages
        .map((message) => {
          const keepExisting = keepLocallyOverride === undefined && message.deleted;
          return gone.has(message.id) &&
            (message.mediaPath || burning.has(message.id) || keepExisting)
            ? { ...message, deleted: true, deletedAt: message.deletedAt ?? deletedAt }
            : message;
        })
        .filter(
          (message) => {
            const keepExisting = keepLocallyOverride === undefined && message.deleted;
            return !(
              gone.has(message.id) &&
              !message.mediaPath &&
              !burning.has(message.id) &&
              !keepExisting
            );
          },
        );
    }
    if (replyTo && gone.has(replyTo.id)) {
      replyTo = messages.find((m) => m.id === replyTo!.id) ?? null;
    }
    const alive = new Set(messages.map((message) => message.id));
    forgetQuoteRows(ids.filter((id) => !alive.has(id)));
    const remainingSelected = [...selected].filter((id) => !gone.has(id));
    if (remainingSelected.length !== selected.size) selected = new Set(remainingSelected);
  }

  /** Live events from Telegram, routed here by Main while this chat is open. */
  // Sending files: chosen with the clip button, pasted, or dropped.
  let picked = $state<File[] | null>(null);
  let pickedCaption = $state("");
  let photoPickerOpen = $state(false);
  /** Formats Telegram accepts as a compressed photo (WebP stickers stay raw). */
  const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/bmp"]);
  /** Telegram's limit of items in one album. */
  const ALBUM_MAX = 10;
  let dragging = $state(false);
  let fileInput = $state<HTMLInputElement>();
  /** Files being uploaded right now, shown as a strip above the input. */
  let uploads = $state<{ token: string; name: string; size: number; done: number }[]>([]);

  type FileEntry = { file: File; token: string; asPhoto: boolean; video: string };
  type OutgoingPayload =
    | { kind: "text"; text: string; reply: Message | null; sendOpts?: { silent?: boolean; scheduleDate?: number | null; raw?: boolean } }
    | { kind: "voice"; blob: Blob; reply: Message | null }
    | {
        kind: "files";
        files: File[];
        caption: string;
        asPhoto: boolean;
        reply: Message | null;
        /** Null until metadata probing. A local staging failure keeps all groups. */
        groups: FileEntry[][] | null;
      };
  type FailedOutgoing = { id: number; error: string; payload: OutgoingPayload };
  let failedOutgoing = $state.raw<FailedOutgoing[]>([]);
  let outgoingQueue = $state.raw<QueueEntry[]>([]);
  let outboxLoad = 0;
  let queueAction = $state<number | null>(null);
  let retrying = $state<Record<number, boolean>>({});
  let nextOutgoingId = 0;

  function outgoingScope() {
    return { slot: accountSlot, peerId, topicId };
  }

  async function refreshOutgoingQueue() {
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    const serial = ++outboxLoad;
    if (!jobLive(job)) return;
    try {
      const rows = await outboxApi.list(scope);
      if (jobLive(job) && serial === outboxLoad && peerId === scope.peerId && topicId === scope.topicId) {
        outgoingQueue = rows ?? [];
      }
    } catch {
      // The queue remains on disk and becomes visible on the next refresh.
    }
  }

  async function changeOutgoingQueue(entry: QueueEntry, cancel: boolean) {
    const slot = accountSlot;
    const job = startAccountJob(slot);
    if (!jobLive(job) || queueAction !== null) return;
    queueAction = entry.id;
    try {
      await outboxApi.change(slot, entry.id, cancel);
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err), "error");
    } finally {
      if (jobLive(job)) {
        queueAction = null;
        void refreshOutgoingQueue();
      }
    }
  }

  function failOutgoing(payload: OutgoingPayload, err: unknown, id?: number) {
    const failure = { id: id ?? ++nextOutgoingId, error: describeError(err), payload };
    failedOutgoing = [...failedOutgoing.filter((item) => item.id !== failure.id), failure];
    error = failure.error;
  }

  function outgoingLabel(payload: OutgoingPayload): string {
    if (payload.kind === "text") return payload.text;
    if (payload.kind === "voice") return "Голосовое сообщение";
    const count = payload.groups?.flat().length ?? payload.files.length;
    return count === 1 ? (payload.files[0]?.name || "Файл") : `Файлы: ${count}`;
  }

  function pick(files: FileList | File[] | null | undefined) {
    const list = [...(files ?? [])].filter((file) => file.size > 0);
    if (forumTopic?.closed) return;
    // More files while the send box is open join the ones already there.
    if (list.length > 0) picked = picked ? [...picked, ...list] : list;
  }

  function expandMentionsForSend(raw: string): string {
    if (!raw) return raw;
    const config = loadGroupMentions();
    const nowMs = Date.now();
    const res = expandGroupMentions(raw, dialog.kind, config, nowMs);
    if (res.expanded) {
      saveGroupMentions(res.config);
      return res.text;
    }
    if (config.enabled && (!config.groupsOnly || dialog.kind === "group")) {
      let maxWait = 0;
      for (const g of config.groups) {
        if (!g.enabled || !g.trigger.trim() || g.usernames.length === 0) continue;
        if (g.cooldownSec <= 0 || typeof g.lastUsedAt !== "number") continue;
        const remainingMs = g.cooldownSec * 1000 - (nowMs - g.lastUsedAt);
        if (remainingMs <= 0) continue;
        const escaped = g.trigger.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const re = new RegExp(`(?<![\\p{L}\\p{N}_@/])(${escaped})(?![\\p{L}\\p{N}_])`, "iu");
        if (re.test(raw)) {
          maxWait = Math.max(maxWait, Math.ceil(remainingMs / 1000));
        }
      }
      if (maxWait > 0) {
        showToast(`Кулдаун упоминания: подождите ${maxWait} сек.`);
      }
    }
    return raw;
  }

  async function sendFiles(files: File[], caption: string, asPhoto: boolean, bypassConfirm = false) {
    if (!bypassConfirm && files.length > 0) {
      const isSticker = files.some((f) => f.type === "image/webp" || /\.webp$|\.tgs$/i.test(f.name));
      const isGif = files.some((f) => f.type === "image/gif" || /\.gif$/i.test(f.name));
      if (appSettings?.askBeforeSendingSticker && isSticker) {
        picked = null;
        pickedCaption = caption;
        pendingMediaConfirm = { files, caption, asPhoto, kind: "sticker" };
        return;
      }
      if (appSettings?.askBeforeSendingGif && isGif) {
        picked = null;
        pickedCaption = caption;
        pendingMediaConfirm = { files, caption, asPhoto, kind: "gif" };
        return;
      }
    }
    const reply = replyTo;
    picked = null;
    pickedCaption = "";
    const expandedCaption = cleanOutgoingText(expandMentionsForSend(caption));
    await sendFilePayload({ kind: "files", files, caption: expandedCaption, asPhoto, reply, groups: null });
  }

  async function sendFilePayload(payload: Extract<OutgoingPayload, { kind: "files" }>, failedId?: number) {
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job)) return;
    let groups = payload.groups;
    try {
      if (!groups) {
        const entries = await Promise.all(
          payload.files.map(async (file, index) => {
            const isPicture = PHOTO_TYPES.has(file.type) && file.size <= 10 * 1024 * 1024;
            const photo = payload.asPhoto && isPicture;
            return {
              file,
              token: `${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`,
              asPhoto: photo,
              video: photo ? "" : await videoInfo(file),
            };
          }),
        );
        if (!jobLive(job) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return;
        const visual = entries.filter((entry) => entry.asPhoto || entry.video);
        const plain = entries.filter((entry) => !entry.asPhoto && !entry.video);
        groups = [];
        for (const list of [visual, plain]) {
          for (let at = 0; at < list.length; at += ALBUM_MAX) groups.push(list.slice(at, at + ALBUM_MAX));
        }
      }
    } catch (err) {
      if (jobLive(job)) failOutgoing(payload, err, failedId);
      return;
    }
    if (!jobLive(job) || groups.length === 0) return;
    uploads = [
      ...uploads,
      ...groups.flat().map(({ file, token }) => ({
        token,
        name: file.name || "Файл",
        size: file.size,
        done: 0,
      })),
    ];

    let text = payload.caption;
    const reply = payload.reply;
    let effectiveReplyToId = reply?.id ?? null;
    if (reply?.deleted) {
      const quoted = applyDeletedReplyQuote(text, reply, dialog.kind === "group" || dialog.kind === "channel");
      text = quoted.text;
      effectiveReplyToId = quoted.replyToId;
    }
    let accepted = false;
    try {
      const receipt = await outboxApi.files(scope, effectiveReplyToId, groups, text);
      accepted = true;
      if (!jobLive(job)) return;
      if (receipt.queued) void refreshOutgoingQueue();
      for (const message of receipt.messages) {
        append(message);
        onsent(message);
      }
      if (replyTo === reply) replyTo = null;
      if (failedId !== undefined) failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
    } catch (err) {
      if (!accepted && jobLive(job)) failOutgoing({ ...payload, groups }, err, failedId);
    } finally {
      if (jobLive(job)) {
        const done = new Set(groups.flat().map((entry) => entry.token));
        uploads = uploads.filter((upload) => !done.has(upload.token));
      }
    }
    if (accepted && jobLive(job)) await scrollToBottom(job);
  }

  async function onpaste(event: ClipboardEvent) {
    // Tracking params are stripped from pasted URLs before they reach the
    // draft; untouched text falls through to the native paste / file path.
    const raw = event.clipboardData?.getData("text/plain");
    if (stripOnPaste && raw) {
      const cleaner = getTrackingCleaner();
      const cleaned = cleaner ? cleanTextUrls(raw, cleaner.clean) : raw;
      if (cleaned !== raw) {
        event.preventDefault();
        const field = event.currentTarget as HTMLTextAreaElement | null;
        const start = field?.selectionStart ?? draft.length;
        const end = field?.selectionEnd ?? draft.length;
        draft = draft.slice(0, start) + cleaned + draft.slice(end);
        await tick();
        field?.focus();
        field?.setSelectionRange(start + cleaned.length, start + cleaned.length);
        return;
      }
    }
    const files = event.clipboardData?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      pick(files);
    }
  }

  function ondragover(event: DragEvent) {
    const hasFiles = Boolean(event.dataTransfer?.types.includes("Files"));
    if (!hasFiles) {
      const t = event.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      event.preventDefault();
      return;
    }
    event.preventDefault();
    if (!forumTopic?.closed) dragging = true;
  }

  function ondrop(event: DragEvent) {
    dragging = false;
    const hasFiles = Boolean(event.dataTransfer?.files.length);
    if (!hasFiles) {
      const t = event.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      event.preventDefault();
      return;
    }
    event.preventDefault();
    pick(event.dataTransfer!.files);
  }

  export function receive(event: ChatUiEvent) {
    receiveBatch([event]);
  }

  /** Applies a batch of envelopes with ONE messages rebuild: a busy group used
   * to copy the whole history per event (edited/reactions/mediaPreserved each
   * did messages.map). Mutate a working copy and publish once. */
  export function receiveBatch(events: ChatUiEvent[]) {
    if (destroyed) return;
    let next: Message[] | null = null;
    const ensureNext = () => (next ??= [...messages]);
    let changed = false;
    let scroll = false;
    let read = false;
    for (const event of events) {
      if (event.type === "outgoingQueue" && event.peerId === peerId &&
        (topicId === null || (event.topicId ?? GENERAL_TOPIC_ID) === topicId)) {
        void refreshOutgoingQueue();
        for (const message of event.messages) {
          if (message.id <= 0 || (next ?? messages).some((row) => row.id === message.id)) continue;
          ensureNext().push(message);
          changed = true;
          markFreshMessage(message.id);
          onsent(message);
          if (atBottom) scroll = true;
        }
      } else if (topicId === null && event.type === "readOutbox" && event.peerId === peerId) {
        const previous = Math.max(dialog.readOutbox, readBox);
        readBox = Math.max(readBox, event.maxId);
        // The GetPeerDialogs snapshot gives us the watermark alone. A live
        // update records the observation time when nothing was known yet or
        // when the other side advanced past the previously known read.
        if (event.source === "live" && (readAt === null || event.maxId > previous)) {
          const nowSec = Math.floor(Date.now() / 1000);
          readAt = nowSec;
          receiptsAsc = buildReceiptsAsc([
            ...receiptsAsc.map((r) => ({ maxId: r.maxId, at: r.minAt })),
            { maxId: event.maxId, at: nowSec },
          ]);
        }
        if (event.source === "live" && dialog.kind === "user") {
          const nowSec = Math.floor(Date.now() / 1000);
          if (!approxActivity || nowSec >= approxActivity.at) {
            approxActivity = { at: nowSec, source: "read", chatTitle: null };
          }
        }
      } else if (event.type === "forwards" && event.peerId === peerId) {
        const source = next ?? messages;
        const at = source.findIndex((m) => m.id === event.id);
        if (at >= 0) {
          const copy = ensureNext();
          copy[at] = { ...copy[at], forwards: event.forwards };
          changed = true;
        }
      } else if (topicId === null && event.type === "readInbox" && event.peerId === peerId) {
        unseen = event.stillUnread;
      } else if (event.type === "upload") {
        uploads = uploads.map((upload) =>
          upload.token === event.token ? { ...upload, done: event.bytes } : upload,
        );
      } else if (event.type === "mediaPreserved") {
        if (event.peerId === peerId) {
          const source = next ?? messages;
          const at = source.findIndex((m) => m.id === event.id);
          if (at >= 0) {
            const copy = ensureNext();
            copy[at] = { ...copy[at], mediaPath: event.path };
            changed = true;
          }
          invalidateMessageMedia(peerId, event.id, accountSlot);
        }
      } else if (event.type === "pinned") {
        if (event.peerId === peerId) {
          if (pinsDrawerOpen && topicId !== null) void loadPinsDrawer(true);
          else loadPinned();
        }
      } else if (event.type === "message" && event.message.peerId === peerId &&
        (topicId === null || (event.topicId ?? GENERAL_TOPIC_ID) === topicId)) {
        const source = next ?? messages;
        if (!source.some((m) => m.id === event.message.id)) {
          ensureNext().push(event.message);
          changed = true;
          forgetQuoteRows([event.message.id]);
          if (dialog.kind === "user" && !event.message.outgoing) {
            const actAt = event.message.date || Math.floor(Date.now() / 1000);
            if (!approxActivity || actAt >= approxActivity.at) {
              approxActivity = { at: actAt, source: "dm", chatTitle: null };
            }
          }
          if (appSettings?.hideBlockedMessages && (event.hiddenByBlockList || hiddenByBlockList(
            event.message,
            blockedPeersFor(accountSlot),
            appSettings.hideBlockedReplies,
            event.message.replyToId !== null
              ? quoteForBlockList(event.message.replyToId, source.find((message) => message.id === event.message.replyToId))
              : undefined,
          ))) {
            if (!event.message.outgoing && atBottom && document.hasFocus()) read = true;
            continue;
          }
          if (atBottom) scroll = true;
          else unseen += 1;
          if (!event.message.outgoing && atBottom && document.hasFocus()) read = true;
          const nowSec = Math.floor(Date.now() / 1000);
          const msg = event.message;
          if (Math.abs(nowSec - msg.date) <= 15) {
            enqueueTypingAnimation(msg);
            markFreshMessage(msg.id);
          }
          if (pluginEngine.hasIncomingHooks) {
            void pluginEngine
              .runIncomingMessage({
                peerId,
                messageId: msg.id,
                chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
                text: msg.text,
                outgoing: msg.outgoing,
                senderName: msg.senderName,
                slot: accountSlot,
              })
              .then((res) => {
                if (!destroyed && res.toast) showToast(res.toast);
              });
          }
        }
      } else if (event.type === "edited" && event.message.peerId === peerId) {
        const edited = event.message;
        editVersions.set(edited.id, (editVersions.get(edited.id) ?? 0) + 1);
        if (headRefreshPending) liveEditedIds.add(edited.id);
        forgetQuoteRows([edited.id]);
        const source = next ?? messages;
        const at = source.findIndex((m) => m.id === edited.id);
        if (at >= 0) {
          const copy = ensureNext();
          copy[at] = mergeEditedMessage(copy[at], edited);
          changed = true;
        }
      } else if (event.type === "reactions" && event.peerId === peerId) {
        reactionVersions.set(event.id, (reactionVersions.get(event.id) ?? 0) + 1);
        const source = next ?? messages;
        const at = source.findIndex((m) => m.id === event.id);
        if (at >= 0) {
          const copy = ensureNext();
          copy[at] = { ...copy[at], reactions: event.reactions };
          changed = true;
        }
      } else if (event.type === "deleted") {
        const here = event.peerId === peerId || (event.peerId === null && !hasOwnMessageIds(peerId));
        if (!here) continue;
        const copy = ensureNext();
        const gone = new Set(event.ids);
        const deletedAt = Math.floor(Date.now() / 1000);
        // Rows already kept by anti-delete survive a replayed deletion even
        // with the switch now off (the backend keeps them as local records).
        const alreadyFlagged = new Set(
          copy.filter((m) => gone.has(m.id) && m.deleted).map((m) => m.id),
        );
        for (let i = 0; i < copy.length; i++) {
          const m = copy[i];
          if (!gone.has(m.id)) continue;
          copy[i] = { ...m, deleted: true, deletedAt: m.deletedAt ?? deletedAt };
        }
        // Remove only rows that should vanish (not preserved/anti-delete).
        const kept = copy.filter(
          (m) =>
            !gone.has(m.id) ||
            saveDeleted ||
            m.mediaPath ||
            burning.has(m.id) ||
            alreadyFlagged.has(m.id),
        );
        copy.length = 0;
        copy.push(...kept);
        const aliveAfter = new Set(copy.map((m) => m.id));
        forgetQuoteRows(event.ids.filter((id) => !aliveAfter.has(id)));
        changed = true;
        if (editing && gone.has(editing.id)) cancelCompose();
        if (replyTo && gone.has(replyTo.id)) {
          replyTo = copy.find((m) => m.id === replyTo!.id) ?? null;
        } else if (replyTo && !aliveAfter.has(replyTo.id)) {
          replyTo = null;
        }
        const remainingSelected = [...selected].filter((id) => !gone.has(id));
        if (remainingSelected.length !== selected.size) selected = new Set(remainingSelected);
      }
    }
    if (changed && next) {
      const updated = next as Message[];
      if (scroll && updated.length > MAX_LIVE_MESSAGES) {
        const dropCount = updated.length - MAX_LIVE_MESSAGES;
        for (let i = 0; i < dropCount; i++) {
          rowHeights.delete(updated[i].id);
        }
        messages = updated.slice(dropCount);
        reachedStart = false;
      } else {
        messages = updated;
      }
    }
    if (scroll) scrollToBottom();
    if (read) markRead();
  }

  function clearUndoSendTimer() {
    if (undoSendTimer !== null) {
      clearInterval(undoSendTimer);
      undoSendTimer = null;
    }
  }

  function mergeDrafts(earlier: string, current: string): string {
    if (!earlier) return current;
    return current ? `${earlier}\n\n${current}` : earlier;
  }

  async function flushUndoSendNow() {
    const job = undoSendJob;
    if (!job || job.mode !== "delayed") return;
    clearUndoSendTimer();
    undoSendJob = null;
    await sendTextPayload(job.text, job.reply, null);
  }

  async function cancelUndoSend() {
    const job = undoSendJob;
    if (!job) return;
    clearUndoSendTimer();
    undoSendJob = null;
    if (job.mode === "delayed") {
      if (editing) {
        savedDraft = mergeDrafts(job.source, savedDraft);
      } else {
        if (!draft && !replyTo) replyTo = job.reply;
        draft = mergeDrafts(job.source, draft);
      }
      await tick();
      input?.focus();
      return;
    }

    const accountJob = startAccountJob(accountSlot);
    if (job.sentIds.length === 0 || !jobLive(accountJob)) return;
    try {
      await api.deleteMessages(peerId, job.sentIds, true, accountSlot);
      if (!jobLive(accountJob)) return;
      applyDeletion(job.sentIds);
      showToast("Отправка отменена");
    } catch (err) {
      if (jobLive(accountJob)) error = describeError(err);
    }
  }

  function startUndoSendCountdown(
    mode: "delayed" | "revoke",
    payload: { text: string; reply: Message | null; source: string; sentIds: number[] },
  ) {
    clearUndoSendTimer();
    const totalMs = Math.max(1, Math.min(60, prefs.undoSendSeconds || 5)) * 1000;
    undoSendJob = {
      mode,
      ...payload,
      remainingMs: totalMs,
      totalMs,
    };
    const startedAt = Date.now();
    undoSendTimer = setInterval(() => {
      if (destroyed || !undoSendJob) {
        clearUndoSendTimer();
        return;
      }
      const left = totalMs - (Date.now() - startedAt);
      if (left <= 0) {
        if (undoSendJob.mode === "delayed") {
          void flushUndoSendNow();
        } else {
          clearUndoSendTimer();
          undoSendJob = null;
        }
      } else {
        undoSendJob = { ...undoSendJob, remainingMs: left };
      }
    }, 100);
  }

  function enqueueTypingAnimation(msg: Message) {
    if (!prefs.neuralTyping.enabled) return;
    if (prefs.neuralTyping.onlyPrivate && dialog.kind !== "user") return;
    const allowedDir = msg.outgoing
      ? prefs.neuralTyping.animateOutgoing
      : prefs.neuralTyping.animateIncoming;
    if (!allowedDir || msg.text.trim().length === 0) return;
    const cap = Math.min(6, Math.max(1, prefs.neuralTyping.maxActive || 6));
    const nextLive = new Set(liveStreamIds);
    while (nextLive.size >= cap) {
      const oldest = nextLive.values().next().value;
      if (oldest === undefined) break;
      nextLive.delete(oldest);
    }
    nextLive.add(msg.id);
    liveStreamIds = nextLive;
  }

  async function sendTextPayload(
    text: string,
    reply: Message | null,
    clearDraft: { source: string; revision: number } | null,
    failedId?: number,
    sendOpts?: { silent?: boolean; scheduleDate?: number | null; raw?: boolean },
    scopeOverride?: ReturnType<typeof outgoingScope>,
  ): Promise<Message | null> {
    const scope = scopeOverride ?? outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job) || forumTopic?.closed) return null;
    if (failedId === undefined) sending = true;
    error = "";
    let outgoingText = sendOpts?.raw ? text : cleanOutgoingText(text);
    let effectiveReplyToId: number | null = reply?.id ?? null;
    if (reply?.deleted) {
      if (sendOpts?.raw) {
        effectiveReplyToId = null;
      } else {
        const quoted = applyDeletedReplyQuote(
          outgoingText,
          reply,
          dialog.kind === "group" || dialog.kind === "channel",
        );
        outgoingText = quoted.text;
        effectiveReplyToId = quoted.replyToId;
      }
    }
    const isScheduled = sendOpts?.scheduleDate != null;
    let accepted = false;
    let sent: Message | null = null;
    try {
      const receipt = isScheduled ? null : await outboxApi.submit(scope, effectiveReplyToId, {
        kind: "text", body: outgoingText, silent: sendOpts?.silent ?? false,
      });
      sent = receipt ? receipt.messages[0] ?? null : scope.topicId == null
        ? await api.sendMessage(scope.peerId, outgoingText, effectiveReplyToId, scope.slot, sendOpts)
        : await forumApi.send(scope.slot, scope.peerId, scope.topicId, outgoingText, effectiveReplyToId, sendOpts);
      accepted = true;
      if (!jobLive(job)) return null;
      const ownsDraft = clearDraft && draft === clearDraft.source && draftRevision === clearDraft.revision;
      if (ownsDraft) draft = "";
      if ((ownsDraft || failedId !== undefined) && replyTo === reply) replyTo = null;
      if (isScheduled) {
        showToast("Сообщение запланировано", "ok");
      } else {
        if (receipt?.queued) void refreshOutgoingQueue();
        if (sent) {
          append(sent);
          if (failedId === undefined) enqueueTypingAnimation(sent);
          onsent(sent);
        }
        if (failedId !== undefined) failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
        if (sendOpts?.silent && sent) showToast("Отправлено без звука");
      }
    } catch (err) {
      if (!accepted && jobLive(job) && !isScheduled) {
        failOutgoing(
          { kind: "text", text: outgoingText, reply: effectiveReplyToId === null ? null : reply, sendOpts },
          err,
          failedId,
        );
      } else if (jobLive(job) && isScheduled) {
        showToast(describeError(err), "error");
      }
      return null;
    } finally {
      if (jobLive(job)) {
        if (failedId === undefined) sending = false;
        input?.focus();
      }
    }
    if (accepted && !isScheduled && jobLive(job)) {
      await scrollToBottom(job);
    }
    return sent;
  }

  async function sendRichDraft(markdown: string) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job) || sending || forumTopic?.closed) return;
    const reply = replyTo;
    const original = draft;
    const revision = draftRevision;
    sending = true;
    try {
      let payload = cleanOutgoingText(markdown);
      if (pluginEngine.hasSendHooks) {
        const pluginRes = await pluginEngine.runSendMessage({
          peerId,
          chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
          text: payload,
          slot: accountSlot,
        });
        if (!jobLive(job)) return;
        if (pluginRes.toast) showToast(pluginRes.toast);
        if (pluginRes.action === "cancel") return;
        if (pluginRes.action === "modify" && typeof pluginRes.text === "string") payload = pluginRes.text;
      }
      const receipt = await outboxApi.submit(outgoingScope(), reply?.deleted ? null : (reply?.id ?? null), {
        kind: "rich", markdown: payload,
      });
      if (!jobLive(job)) return;
      if (draft === original && draftRevision === revision) draft = "";
      if (replyTo === reply) replyTo = null;
      richEditorOpen = false;
      if (receipt.queued) void refreshOutgoingQueue();
      for (const sent of receipt.messages) { append(sent); onsent(sent); }
      await scrollToBottom(job);
      input?.focus();
    } finally {
      if (jobLive(job)) sending = false;
    }
  }

  const ALL_MENTION_TOKEN_RE = /(^|\s)@all(?=$|[\s.,!?:;])/i;
  const showAllMentionSuggest = $derived(
    dialog.kind === "group" && !editing && /(?:^|\s)@al{1,2}$/i.test(draft),
  );

  async function completeAllMention() {
    draft = draft.replace(/(^|\s)@al{1,2}$/i, "$1@all ");
    await tick();
    input?.focus();
  }

  async function sendWithAllMention(
    rawText: string,
    reply: Message | null,
    clearDraft: { source: string; revision: number } | null,
    scopeOverride?: ReturnType<typeof outgoingScope>,
  ): Promise<Message | null> {
    const scope = scopeOverride ?? outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job)) return null;
    let members = [] as Awaited<ReturnType<typeof api.groupMembers>>;
    try {
      members = await api.groupMembers(scope.peerId, 500, scope.slot);
    } catch {
      if (!jobLive(job) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return null;
      return sendTextPayload(rawText, reply, clearDraft, undefined, undefined, scope);
    }
    if (!jobLive(job) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return null;
    const targets = members.filter((m) => !m.isSelf && !m.isBot);
    if (targets.length === 0) {
      return sendTextPayload(rawText, reply, clearDraft, undefined, undefined, scope);
    }
    const mentions = targets.map((m) => {
      if (m.username) return `@${m.username}`;
      const name = `${m.firstName} ${m.lastName}`.trim() || "Участник";
      return `[${escapeLinkLabel(name)}](tg://user?id=${m.id})`;
    });
    const batches: string[][] = [];
    for (let i = 0; i < mentions.length; i += 35) {
      batches.push(mentions.slice(i, i + 35));
    }
    const firstBatch = batches[0].join(" ");
    let replacedFirst = false;
    const firstText = rawText.replace(
      new RegExp(ALL_MENTION_TOKEN_RE.source, "gi"),
      (_m, lead: string) => {
        if (!replacedFirst) {
          replacedFirst = true;
          return `${lead}${firstBatch}`;
        }
        return lead;
      },
    );
    const firstSent = await sendTextPayload(firstText, reply, clearDraft, undefined, undefined, scope);
    if (!firstSent) return null;
    let delivered = 1;
    for (let i = 1; i < batches.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (!jobLive(job)) break;
      const batchSent = await sendTextPayload(batches[i].join(" "), null, null, undefined, undefined, scope);
      if (!batchSent) break;
      delivered++;
    }
    if (jobLive(job) && delivered === batches.length) {
      showToast(`Упомянуто участников: ${targets.length}`);
    }
    return firstSent;
  }

  async function sendP2pKeyOffer() {
    if (p2pBusy || sending || dialog.kind !== "user") return;
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    p2pBusy = true;
    try {
      const offer = await createKeyOffer(scope.slot, scope.peerId);
      if (!jobLive(job) || peerId !== scope.peerId || accountSlot !== scope.slot) return;
      await sendTextPayload(offer, null, null, undefined, { raw: true }, scope);
      p2pMenuOpen = false;
      showToast("P2P-ключ отправлен собеседнику");
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      p2pBusy = false;
    }
  }

  async function sendP2pSealed(kind: "ink" | "capsule", delaySec = 0) {
    const source = draft;
    const raw = source.trim();
    if (!raw || p2pBusy || sending || dialog.kind !== "user") return;
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    const revision = draftRevision;
    const reply = replyTo;
    p2pBusy = true;
    try {
      const payload =
        kind === "ink"
          ? await encryptInvisibleInk(scope.slot, scope.peerId, raw)
          : await encryptTimeCapsule(scope.slot, scope.peerId, raw, Math.floor(Date.now() / 1000) + delaySec);
      if (!jobLive(job) || peerId !== scope.peerId || accountSlot !== scope.slot) return;
      await sendTextPayload(payload, reply, { source, revision }, undefined, { raw: true }, scope);
      p2pMenuOpen = false;
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      p2pBusy = false;
    }
  }

  async function send(sendOpts?: { silent?: boolean; scheduleDate?: number | null }) {
    const source = draft;
    const text = source.trim();
    if (!text || sending || p2pBusy || destroyed || forumTopic?.closed) return;
    if (!editing) {
      const scope = outgoingScope();
      const capturedReply = replyTo;
      const capturedRevision = draftRevision;
      let expandedText = cleanOutgoingText(expandMentionsForSend(text));
      if (pluginEngine.hasSendHooks) {
        sending = true;
        try {
          const pluginJob = startAccountJob(scope.slot);
          const pluginRes = await pluginEngine.runSendMessage({
            peerId: scope.peerId,
            chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
            text: expandedText,
            slot: scope.slot,
          });
          if (!jobLive(pluginJob) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return;
          if (pluginRes.toast) showToast(pluginRes.toast);
          if (pluginRes.action === "cancel") {
            if (draft === source && draftRevision === capturedRevision) draft = "";
            return;
          }
          if (pluginRes.action === "modify" && typeof pluginRes.text === "string") {
            expandedText = pluginRes.text;
          }
        } finally {
          sending = false;
        }
      }
      if (sendOpts?.silent || sendOpts?.scheduleDate != null) {
        await sendTextPayload(expandedText, capturedReply, { source, revision: capturedRevision }, undefined, sendOpts, scope);
        return;
      }
      if (dialog.kind === "group" && ALL_MENTION_TOKEN_RE.test(expandedText)) {
        const allJob = startAccountJob(scope.slot);
        sending = true;
        try {
          await sendWithAllMention(expandedText, capturedReply, { source, revision: capturedRevision }, scope);
        } finally {
          if (jobLive(allJob)) sending = false;
        }
        return;
      }
      if (prefs.undoSendEnabled) {
        const job = startAccountJob(accountSlot);
        const reply = replyTo;
        const revision = draftRevision;
        if (undoSendJob?.mode === "delayed") {
          await flushUndoSendNow();
          if (!jobLive(job)) return;
        } else if (undoSendJob?.mode === "revoke") {
          clearUndoSendTimer();
          undoSendJob = null;
        }
        if (prefs.undoSendMode === "delayed") {
          if (draft === source && draftRevision === revision) {
            draft = "";
            if (replyTo === reply) replyTo = null;
          }
          startUndoSendCountdown("delayed", {
            text: expandedText,
            reply,
            source,
            sentIds: [],
          });
          return;
        }
        const sent = await sendTextPayload(expandedText, reply, { source, revision });
        if (sent && sent.id > 0 && jobLive(job)) {
          startUndoSendCountdown("revoke", {
            text: expandedText,
            reply,
            source,
            sentIds: [sent.id],
          });
        }
        return;
      }
      await sendTextPayload(expandedText, replyTo, { source, revision: draftRevision });
      return;
    }

    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    sending = true;
    error = "";
    try {
      const target = editing;
      const editText = cleanOutgoingText(text);
      // The draft carries typing markers the stored plain text does not, so
      // compare against the same serialization startEdit put in the composer:
      // an untouched draft is a no-op, not an edit (N-23).
      if (editText !== toMarkup(target.text, target.entities).trim()) {
        const version = editVersions.get(target.id) ?? 0;
        // The edited event carries the canonical server row; if subscribe failed
        // or the event lags, apply the server-accepted parsed row from the reply.
        const updated = await api.editMessage(peerId, target.id, editText, accountSlot);
        if (!jobLive(job)) return;
        if (updated && (editVersions.get(target.id) ?? 0) === version) {
          messages = messages.map((m) =>
            m.id === target.id
              ? { ...m, text: updated.text, entities: updated.entities, edited: true }
              : m,
          );
        }
      }
      if (!jobLive(job)) return;
      cancelCompose();
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      if (jobLive(job)) {
        sending = false;
        input?.focus();
      }
    }
  }

  let linkModal = $state<{ start: number; end: number; text: string; url: string; error: string } | null>(null);
  // The URL field of the open link modal. Ctrl+K hands the keyboard here: the
  // first keystroke types the address, not into the hidden composer.
  let linkUrlInput = $state<HTMLInputElement>();
  let composerHasSelection = $state(false);
  let formatBarEl = $state<HTMLDivElement>();

  function syncComposerSelection() {
    if (!input || document.activeElement !== input) {
      composerHasSelection = false;
      return;
    }
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    composerHasSelection = start < end;
  }

  function handleComposerBlur(event: FocusEvent) {
    const next = event.relatedTarget as Node | null;
    if (next && formatBarEl?.contains(next)) return;
    composerHasSelection = false;
  }

  $effect(() => {
    const onSelectionChange = () => {
      if (document.activeElement === input) {
        syncComposerSelection();
      } else if (composerHasSelection && !formatBarEl?.contains(document.activeElement)) {
        composerHasSelection = false;
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  });

  async function insertAtRange(start: number, end: number, text: string) {
    draft = draft.slice(0, start) + text + draft.slice(end);
    await tick();
    input?.focus();
    const caret = start + text.length;
    input?.setSelectionRange(caret, caret);
    syncComposerSelection();
  }

  async function wrapSelection(marker: string, start?: number, end?: number) {
    const s = start ?? input?.selectionStart ?? draft.length;
    const e = end ?? input?.selectionEnd ?? draft.length;
    const selectedText = draft.slice(s, e);
    const mLen = marker.length;
    let nextDraft: string;
    let nextStart: number;
    let nextEnd: number;
    if (s < e && selectedText.startsWith(marker) && selectedText.endsWith(marker) && e - s >= 2 * mLen) {
      const inner = selectedText.slice(mLen, selectedText.length - mLen);
      nextDraft = draft.slice(0, s) + inner + draft.slice(e);
      nextStart = s;
      nextEnd = s + inner.length;
    } else if (s >= mLen && draft.slice(s - mLen, s) === marker && draft.slice(e, e + mLen) === marker) {
      nextDraft = draft.slice(0, s - mLen) + selectedText + draft.slice(e + mLen);
      nextStart = s - mLen;
      nextEnd = e - mLen;
    } else {
      nextDraft = draft.slice(0, s) + marker + selectedText + marker + draft.slice(e);
      nextStart = s + mLen;
      nextEnd = e + mLen;
    }
    draft = nextDraft;
    await tick();
    input?.focus();
    input?.setSelectionRange(nextStart, nextEnd);
    syncComposerSelection();
  }

  async function quoteSelection(start?: number, end?: number) {
    const s = start ?? input?.selectionStart ?? draft.length;
    const e = end ?? input?.selectionEnd ?? draft.length;
    const prevNl = draft.lastIndexOf("\n", Math.max(0, s - 1));
    const lineStart = s === 0 ? 0 : prevNl === -1 ? 0 : prevNl + 1;
    const nextNl = draft.indexOf("\n", e);
    const lineEnd = nextNl === -1 ? draft.length : nextNl;
    const block = draft.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    const allQuoted = lines.filter((line) => line.trim()).every((line) => line.startsWith("> "));
    const updated = lines
      .map((line) => {
        if (!line.trim()) return line;
        return allQuoted ? line.slice(2) : `> ${line}`;
      })
      .join("\n");
    draft = draft.slice(0, lineStart) + updated + draft.slice(lineEnd);
    await tick();
    input?.focus();
    input?.setSelectionRange(lineStart, lineStart + updated.length);
    syncComposerSelection();
  }

  function openLinkModal(start?: number, end?: number) {
    const s = start ?? input?.selectionStart ?? draft.length;
    const e = end ?? input?.selectionEnd ?? draft.length;
    linkModal = {
      start: s,
      end: e,
      text: draft.slice(s, e),
      url: "",
      error: "",
    };
    // The field exists only after the modal renders; focus it then. The
    // previously focused element is the composer textarea itself, so closing
    // (Escape/cancel/submit paths already call input?.focus()) restores it.
    void tick().then(() => linkUrlInput?.focus());
  }

  async function submitLinkModal() {
    if (!linkModal) return;
    const raw = linkModal.url.trim();
    if (!raw) {
      linkModal.error = "Введите корректную ссылку (https://…)";
      return;
    }
    const slash = raw.indexOf("/");
    const colon = raw.indexOf(":");
    const normalized = colon > 0 && (slash === -1 || colon < slash) ? raw : `https://${raw}`;
    if (!textUrlTargetOk(normalized)) {
      linkModal.error = "Введите корректную ссылку (https://…)";
      return;
    }
    const label = linkModal.text.trim() || normalized;
    const inserted = `[${escapeLinkLabel(label)}](${normalized})`;
    const { start, end } = linkModal;
    draft = draft.slice(0, start) + inserted + draft.slice(end);
    linkModal = null;
    await tick();
    input?.focus();
    const caret = start + inserted.length;
    input?.setSelectionRange(caret, caret);
    syncComposerSelection();
  }

  function composerMenu(event: MouseEvent) {
    const editor = input;
    const source = draft;
    const revision = draftRevision;
    const selStart = editor?.selectionStart ?? source.length;
    const selEnd = editor?.selectionEnd ?? source.length;
    const hasSel = selStart < selEnd;
    const hasText = source.length > 0;
    const selectionCurrent = () =>
      jobLive(draftJob) && dialog.id === peerId && input === editor &&
      draft === source && draftRevision === revision &&
      editor?.selectionStart === selStart && editor.selectionEnd === selEnd;
    const items: MenuItem[] = [
      {
        label: "Вырезать",
        icon: "cut",
        shortcut: "Ctrl+X",
        disabled: !hasSel,
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            const clipboard = navigator.clipboard;
            if (!clipboard?.writeText) return;
            await clipboard.writeText(source.slice(selStart, selEnd));
          } catch {
            return;
          }
          if (selectionCurrent()) await insertAtRange(selStart, selEnd, "");
        },
      },
      {
        label: "Копировать",
        icon: "copy",
        shortcut: "Ctrl+C",
        disabled: !hasSel,
        action: () => {
          if (selectionCurrent()) {
            void copyToClipboard(source.slice(selStart, selEnd), "Текст скопирован");
          }
        },
      },
      {
        label: "Вставить",
        icon: "paste",
        shortcut: "Ctrl+V",
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            const raw = await navigator.clipboard?.readText?.();
            if (!raw || !selectionCurrent()) return;
            const cleaner = getTrackingCleaner();
            const text = stripOnPaste && cleaner ? cleanTextUrls(raw, cleaner.clean) : raw;
            await insertAtRange(selStart, selEnd, text);
          } catch {
            // Clipboard read denied or unavailable.
          }
        },
      },
      {
        label: "Вставить как обычный текст",
        icon: "paste",
        shortcut: "Ctrl+Shift+V",
        action: async () => {
          if (!selectionCurrent()) return;
          try {
            const raw = await navigator.clipboard?.readText?.();
            if (!raw || !selectionCurrent()) return;
            await insertAtRange(selStart, selEnd, raw);
          } catch {
            // Clipboard read denied or unavailable.
          }
        },
      },
      {
        label: "Выделить всё",
        icon: "selectAll",
        shortcut: "Ctrl+A",
        disabled: !hasText,
        action: () => {
          input?.focus();
          input?.setSelectionRange(0, draft.length);
        },
      },
      {
        label: "Жирный",
        separator: true,
        icon: "bold",
        shortcut: "Ctrl+B",
        action: () => void wrapSelection("**", selStart, selEnd),
      },
      {
        label: "Курсив",
        icon: "italic",
        shortcut: "Ctrl+I",
        action: () => void wrapSelection("__", selStart, selEnd),
      },
      {
        label: "Подчёркнутый",
        icon: "underline",
        shortcut: "Ctrl+U",
        action: () => void wrapSelection("++", selStart, selEnd),
      },
      {
        label: "Зачёркнутый",
        icon: "strike",
        shortcut: "Ctrl+Shift+X",
        action: () => void wrapSelection("~~", selStart, selEnd),
      },
      {
        label: "Моноширинный",
        icon: "code",
        shortcut: "Ctrl+Shift+M",
        action: () => void wrapSelection("`", selStart, selEnd),
      },
      {
        label: "Скрытый",
        icon: "spoiler",
        shortcut: "Ctrl+Shift+P",
        action: () => void wrapSelection("||", selStart, selEnd),
      },
      {
        label: "Цитата",
        icon: "quote",
        action: () => void quoteSelection(selStart, selEnd),
      },
      {
        label: "Добавить ссылку",
        icon: "link",
        shortcut: "Ctrl+K",
        action: () => openLinkModal(selStart, selEnd),
      },
      {
        label: "Отразить текст",
        icon: "flip",
        disabled: !hasText,
        action: () => {
          if (!selectionCurrent()) return;
          const reverseGraphemes = (str: string) => {
            if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
              const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
              return [...seg.segment(str)].map((s) => s.segment).reverse().join("");
            }
            return [...str].reverse().join("");
          };
          if (hasSel) {
            void insertAtRange(selStart, selEnd, reverseGraphemes(source.slice(selStart, selEnd)));
          } else {
            void insertAtRange(0, source.length, reverseGraphemes(source));
          }
        },
      },
    ];
    openMenu(event, items, null, menuOwner);
  }

  function onkeydown(event: KeyboardEvent) {
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (mod && !event.shiftKey && event.code === "KeyB") {
      event.preventDefault();
      void wrapSelection("**");
    } else if (mod && !event.shiftKey && event.code === "KeyI") {
      event.preventDefault();
      void wrapSelection("__");
    } else if (mod && !event.shiftKey && event.code === "KeyU") {
      event.preventDefault();
      void wrapSelection("++");
    } else if (mod && event.shiftKey && event.code === "KeyX") {
      event.preventDefault();
      void wrapSelection("~~");
    } else if (mod && event.shiftKey && event.code === "KeyM") {
      event.preventDefault();
      void wrapSelection("`");
    } else if (mod && event.shiftKey && event.code === "KeyP") {
      event.preventDefault();
      void wrapSelection("||");
    } else if (mod && !event.shiftKey && event.code === "KeyK") {
      event.preventDefault();
      openLinkModal();
    } else if (showAllMentionSuggest && event.key === "Tab" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void completeAllMention();
    } else if (inlineMathHint && (event.key === " " || event.key === "Tab") && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      applyInlineMath(event.key === " " ? " " : "");
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    } else if (
      event.key === "ArrowUp" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      draft === "" &&
      !editing &&
      editLast()
    ) {
      event.preventDefault();
    }
  }

  async function copyPhotoToClipboard(msg: Message) {
    try {
      const url = msg.deleted && msg.mediaPath
        ? await deletedMediaUrl(msg.peerId, msg.id, accountSlot)
        : await messageFileUrl(msg.peerId, msg.id, undefined, accountSlot);
      if (!url) {
        showToast("Фото ещё не загружено");
        return;
      }
      await copyImage(url);
    } catch {
      showToast("Не удалось скопировать фото", "error");
    }
  }

  async function resolveSelfPeerId(): Promise<number | null> {
    const parsed = Number(accountSlot);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    try {
      const state = await api.getState();
      return state.stage === "ready" ? state.me.id : null;
    } catch {
      return null;
    }
  }

  function rowDblClick(event: MouseEvent, item: Item) {
    if (selecting || item.first.kind === "service") return;
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        "a, button, input, textarea, video, audio, .spoiler, .text, .rich, .round-player, .poll-answers, .spam-badge, .spam-collapse",
      )
    ) {
      return;
    }
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed) return;
    const first = item.first;
    const action = first.outgoing ? prefs.doubleTapOutgoing : prefs.doubleTapIncoming;
    if (action === "none") return;
    if (action === "reply") {
      startReply(first);
    } else if (action === "edit") {
      if (first.outgoing && !first.deleted && item.parts.length === 1 && (first.kind === "text" || Boolean(first.text))) {
        startEdit(first);
      }
    } else if (action === "copy") {
      if (item.text && !item.parts.some((p) => p.exportProtected)) {
        void copyToClipboard(item.text, "Текст скопирован");
      }
    } else if (action === "react") {
      const emoji = quickReactions()[0];
      if (emoji) void react(first, emoji);
    } else if (action === "save") {
      const targetPeer = peerId;
      const targetSlot = accountSlot;
      const targetIds = item.parts.map((p) => p.id);
      const job = startAccountJob(targetSlot);
      void (async () => {
        const selfId = await resolveSelfPeerId();
        if (!selfId || destroyed || !jobLive(job) || peerId !== targetPeer || accountSlot !== targetSlot) return;
        try {
          await api.forwardMessages(targetPeer, targetIds, selfId, false, targetSlot);
          if (!destroyed && jobLive(job)) showToast("Сохранено в «Избранное»");
        } catch (err) {
          if (!destroyed && jobLive(job)) showToast(describeError(err));
        }
      })();
    } else if (action === "repeat") {
      if (item.text) {
        const scope = outgoingScope();
        const job = startAccountJob(scope.slot);
        void (async () => {
          let nextText = item.text;
          if (pluginEngine.hasSendHooks) {
            const pluginRes = await pluginEngine.runSendMessage({
              peerId: scope.peerId,
              chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
              text: nextText,
              slot: scope.slot,
            });
            if (
              destroyed ||
              peerId !== scope.peerId ||
              (topicId ?? null) !== (scope.topicId ?? null) ||
              !jobLive(job)
            ) {
              return;
            }
            if (pluginRes.toast) showToast(pluginRes.toast);
            if (pluginRes.action === "cancel") return;
            if (pluginRes.action === "modify" && typeof pluginRes.text === "string") {
              nextText = pluginRes.text;
            }
          }
          if (
            destroyed ||
            peerId !== scope.peerId ||
            (topicId ?? null) !== (scope.topicId ?? null) ||
            !jobLive(job)
          ) {
            return;
          }
          await sendTextPayload(nextText, null, null, undefined, undefined, scope);
        })();
      }
    }
  }

  /** Sends the finished recording as a voice note. */
  async function sendVoice(blob: Blob) {
    const reply = replyTo;
    recording = false;
    await sendVoicePayload(blob, reply);
  }

  async function sendVoicePayload(blob: Blob, reply: Message | null, failedId?: number) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    error = "";
    let accepted = false;
    try {
      const receipt = await outboxApi.voice(outgoingScope(), reply?.deleted ? null : (reply?.id ?? null), blob);
      accepted = true;
      if (!jobLive(job)) return;
      if (replyTo === reply) replyTo = null;
      if (receipt.queued) void refreshOutgoingQueue();
      for (const sent of receipt.messages) { append(sent); onsent(sent); }
      if (failedId !== undefined) failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
    } catch (err) {
      if (!accepted && jobLive(job)) failOutgoing({ kind: "voice", blob, reply }, err, failedId);
    } finally {
      if (jobLive(job)) input?.focus();
    }
    if (accepted && jobLive(job)) await scrollToBottom(job);
  }

  async function retryOutgoing(failure: FailedOutgoing) {
    const id = failure.id;
    if (retrying[id]) return;
    retrying = { ...retrying, [id]: true };
    try {
      const payload = failure.payload;
      if (payload.kind === "text") await sendTextPayload(payload.text, payload.reply, null, id, payload.sendOpts);
      else if (payload.kind === "voice") await sendVoicePayload(payload.blob, payload.reply, id);
      else await sendFilePayload(payload, id);
    } finally {
      if (!destroyed) retrying = { ...retrying, [id]: false };
    }
  }

  void refreshOutgoingQueue();
  open();
</script>

{#snippet ticks(message: Message)}
  {#if message.outgoing && (dialog.kind === "user" || dialog.kind === "group")}
    {@const read = message.id <= Math.max(dialog.readOutbox, readBox)}
    <svg
      class="ticks"
      class:read
      viewBox="0 0 18 12"
      width="16"
      height="11"
      aria-label={read ? "Прочитано" : "Отправлено"}
    >
      <path d="M1.5 6.5 5 10l6.5-8" />
      {#if read}<path d="M8 10l6.5-8" />{/if}
    </svg>
  {/if}
{/snippet}

{#snippet metaStamp(
  message: Message,
  editedTarget: Message,
  itemDeleted: boolean,
  itemEphemeral: boolean,
  skipEdited = false,
)}
  {@const rAt =
    prefs.showReadTimeUnderMessage &&
    message.outgoing &&
    (dialog.kind === "user" || dialog.kind === "group") &&
    message.id <= Math.max(dialog.readOutbox, readBox)
      ? receiptReadAt(message.id)
      : null}
  {@const rc =
    prefs.roundClientBadge && message.kind === "round"
      ? detectRoundClientFromFilename(message.fileName)
      : null}
  <span class="meta-line"
    >{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><Icon name="delete" size={11} /></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{#if prefs.showForwardCount && (message.forwards ?? 0) > 0}<span class="fwd-count"><Icon name="forward" size={11} /> {formatCount(message.forwards!)}</span> · {/if}{#if rc}<span class="round-client-tag" title={rc.label}>{rc.badge}</span> · {/if}{#if !skipEdited}{@render editedMark(editedTarget)}{/if}{formatTime(message.date)}{@render ticks(message)}</span
  >{#if rAt !== null}
    {@const fullReadLabel = `Прочитано ${formatDay(rAt)} ${formatTime(rAt)}`}
    <span class="read-sub" title={fullReadLabel} aria-label={fullReadLabel}
      ><Icon name="eye" size={11} class="read-eye" />{dayKey(rAt) === dayKey(message.date)
        ? formatTime(rAt)
        : formatCompactDayTime(rAt)}</span
    >
  {/if}
{/snippet}

{#snippet editedMark(message: Message)}
  {#if message.edited}<button
      class="edited-btn"
      type="button"
      title="История правок"
      aria-label="История правок"
      onclick={(event) => {
        // The row toggles selection on the capture phase: keep the click here.
        event.stopPropagation();
        openRevisions(message);
      }}>{#if prefs.replaceEditedWithIcon}<Icon name="edit" size={11} />{:else}изменено{/if}</button
    > · {/if}
{/snippet}

{#snippet fwdHeader(message: Message)}
  {#if message.fwdName || message.fwdDate}
    {@const fwdToday = !!message.fwdDate && dayKey(message.fwdDate) === dayKey(now)}
    {@const fwdAuthor = message.fwdName ? sanitizeDisplayLabel(message.fwdName) : ""}
    <span class="fwd"
      >{fwdAuthor ? `Переслано от ${fwdAuthor}` : "Переслано"}{#if dateOfForwardedMsg && message.fwdDate} · {fwdToday
          ? formatTime(message.fwdDate)
          : `${formatDay(message.fwdDate)} ${formatTime(message.fwdDate)}`}{/if}</span
    >
  {/if}
{/snippet}

{#snippet renderRichContent(part: Message)}
  {#if part.richContent}
    {#key part.richContent}
    <RichMessageBlocks
      rich={part.richContent}
      busyKey={inlineBusyKey?.startsWith(`${part.id}:`) ? inlineBusyKey.slice(String(part.id).length + 1) : null}
      onbutton={(button, key) => void pressInlineButton(part, button, key)}
      ondocument={part.exportProtected ? undefined : (document) => void saveRichDocument(part, document)}
      onload={() => loadRichContent(part)}
      onlink={openLink}
      onmention={(username) => onopenchat({ username })}
      onmentionid={(id) => onopenchat({ id })}
    />
    {/key}
  {/if}
{/snippet}

{#snippet groupSender(message: Message)}
  <div class="sender-line">
    <span
      class="sender"
      style:--sender-dark={nameColor(message.senderId)}
      style:--sender-light={nameColorLight(message.senderId)}
    >{sanitizeDisplayLabel(message.senderName)}</span>
    <ClientBadges peerId={message.senderId} />
  </div>
{/snippet}

{#snippet reactionPills(reacts: Message["reactions"], targetByEmoji: Map<string, Message>, fallbackMsg: Message)}
  {#each reacts as reaction, at (`${at}:${reaction.emoji}`)}
    {@const reactTarget = targetByEmoji.get(reaction.emoji) ?? fallbackMsg}
    {@const recent = reaction.recent ?? []}
    {@const tip = recent.length > 0
      ? recent.map((r) => `${peerProfile(r.peerId).title} (${formatTime(r.date)})`).join(", ")
      : undefined}
    <button
      class="reaction"
      class:mine={reaction.mine}
      class:burst={reactionBurst?.msgId === reactTarget.id &&
        reactionBurst?.emoji === reaction.emoji}
      title={tip}
      disabled={reaction.emoji === "" || reaction.emoji === PAID}
      use:squish={{ dragPull: true, scale: 0.92, disabled: reaction.emoji === "" || reaction.emoji === PAID }}
      onclick={() => react(reactTarget, reaction.emoji)}
      ><span class="react-glyph"
        >{#if reaction.emoji.startsWith(CUSTOM)}<CustomEmoji
            id={reaction.emoji.slice(CUSTOM.length)}
            slot={accountSlot}
          />{:else if reaction.emoji === PAID}⭐{:else if reaction.emoji}{reaction.emoji}{:else}<Icon name="sparkle" size={13} />{/if}</span
      >{#if reactionBurst?.msgId === reactTarget.id && reactionBurst?.emoji === reaction.emoji && !reaction.emoji.startsWith(CUSTOM) && reaction.emoji !== PAID && reaction.emoji}<span
          class="react-float"
          aria-hidden="true">{reaction.emoji}</span
        >{/if}{#if recent.length > 0}<span
          class="react-avatars"
          >{#each recent.slice(0, 3) as r (r.peerId)}{@const prof = peerProfile(r.peerId)}<Avatar
              peerId={r.peerId}
              photoId={prof.photoId}
              title={prof.title}
              slot={accountSlot}
              size={18}
            />{/each}</span
        >{/if}{#if reaction.count > 1}<b>{formatCount(reaction.count)}</b>{/if}</button
    >
  {/each}
{/snippet}

{#snippet spamControls(item: SpamCollapsedItem<Item>)}
  {#if item.spamCount > 1}
    <button
      type="button"
      class="spam-badge"
      onclick={(e) => {
        e.stopPropagation();
        if (item.first.kind === "sticker" || item.spamCount >= 8) {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          const popW = 248;
          const popH = 112;
          const vw = window.innerWidth || 1024;
          const vh = window.innerHeight || 768;
          const x = Math.max(12, Math.min(vw - 264, rect.left + rect.width / 2 - popW / 2));
          const y =
            rect.top >= popH + 16
              ? Math.max(12, rect.top - 98)
              : Math.min(vh - 130, rect.bottom + 8);
          confirmSpamExpand = {
            key: item.key,
            count: item.spamCount,
            isSticker: item.first.kind === "sticker",
            x,
            y,
          };
        } else {
          toggleSpamExpand(item.key);
        }
      }}
      ondblclick={(e) => e.stopPropagation()}
      aria-label="Развернуть {item.spamCount} сообщений"
    >{item.floodCollapsed ? `+${item.spamCount}` : `×${item.spamCount}`}</button>
  {:else if (prefs.antiSpamCollapse || prefs.smartFloodCollapse) && expandedSpamKeys.has(item.key)}
    <button
      type="button"
      class="spam-collapse"
      onclick={(e) => {
        e.stopPropagation();
        toggleSpamExpand(item.key);
      }}
      ondblclick={(e) => e.stopPropagation()}
    >Свернуть серию</button>
  {/if}
{/snippet}

{#snippet transcriptBtn(target: Message, corner = false)}
  {#if isTranscribable(target) && !target.exportProtected}
    {@const tr = transcripts.get(target.id)}
    {@const busy = transcribingIds.has(target.id)}
    <button
      type="button"
      class="transcript-btn"
      class:corner
      class:on={!!tr?.open}
      disabled={busy}
      title={tr ? (tr.open ? "Скрыть расшифровку" : "Показать расшифровку") : "Расшифровать (Groq)"}
      aria-label="Расшифровать"
      onclick={(e) => {
        e.stopPropagation();
        void runTranscribe(target);
      }}
      ondblclick={(e) => e.stopPropagation()}
    >{busy ? "…" : "Aa"}</button>
  {/if}
{/snippet}

{#snippet transcriptCards(parts: Message[])}
  {#each parts as part (part.id)}
    {@const tr = transcripts.get(part.id)}
    {#if tr?.open}
      <div class="transcript-card">
        <span class="transcript-text">{tr.text}</span>
        {#if !part.exportProtected}
        <button
          type="button"
          class="transcript-copy"
          aria-label="Копировать расшифровку"
          title="Копировать расшифровку"
          onclick={(e) => {
            e.stopPropagation();
            void copyToClipboard(tr.text, "Расшифровка скопирована", { x: e.clientX, y: e.clientY });
          }}
          ondblclick={(e) => e.stopPropagation()}
        >Копировать</button>
        {/if}
      </div>
    {/if}
  {/each}
{/snippet}

{#snippet rowAvatar(item: Item, message: Message)}
  <div class="msg-avatar-col">
    {#if !item.joined}
      {#if dialog.kind === "user"}
        <button
          type="button"
          class="msg-avatar-btn"
          aria-label="Информация о чате"
          onclick={(e) => {
            e.stopPropagation();
            oninfo?.();
          }}
          ondblclick={(e) => e.stopPropagation()}
        >
          <Avatar
            peerId={dialog.id}
            photoId={dialog.photoId}
            title={dialogTitle(dialog)}
            slot={accountSlot}
            size={32}
          />
        </button>
      {:else}
        {@const prof = peerProfile(message.senderId ?? dialog.id)}
        {@const senderLabel = sanitizeDisplayLabel(message.senderName) || prof.title || "Участник"}
        {#if dialog.kind === "group" && message.senderId && message.senderId > 0 && message.senderId !== dialog.id && (cachedSelfId === null || message.senderId !== cachedSelfId) && !message.outgoing}
          <button
            type="button"
            class="msg-avatar-btn"
            aria-label={senderLabel}
            onclick={(e) => e.stopPropagation()}
            onpointerdown={(e) => startAvatarHold(e, message.senderId!, senderLabel)}
            onpointerup={cancelAvatarHold}
            onpointercancel={cancelAvatarHold}
            onpointerleave={cancelAvatarHold}
            oncontextmenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              cancelAvatarHold();
              openMemberAdminMenu(e, message.senderId!, senderLabel);
            }}
          >
            <Avatar
              peerId={message.senderId ?? dialog.id}
              photoId={prof.photoId}
              title={senderLabel}
              slot={accountSlot}
              size={32}
            />
          </button>
        {:else}
          <div class="msg-avatar-static" aria-hidden="true">
            <Avatar
              peerId={message.senderId ?? dialog.id}
              photoId={prof.photoId}
              title={senderLabel}
              slot={accountSlot}
              size={32}
            />
          </div>
        {/if}
      {/if}
    {/if}
  </div>
{/snippet}

<!-- Capture phase: runs before a menu or modal closes itself and leaves the DOM. -->
<svelte:window
  onpagehide={flushDraft}
  onkeydowncapture={(event) => {
    // Ctrl+F searches this chat, as in Telegram Desktop — but never under a
    // modal: the search bar would open behind it and steal the next Escape.
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyF" && !event.shiftKey) {
      event.preventDefault();
      if (modalOpen()) return;
      openSearch();
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    // Menus and confirmations sit above viewer/modals and own Escape first.
    if (document.querySelector(".menu[role=menu], .confirm") !== null) {
      return;
    }
    // One layer per Escape. Each consuming branch stops the key so no other
    // layer (Main's chat close, a panel behind) reacts to the same press.
    if (linkGuardModal) {
      event.preventDefault();
      event.stopImmediatePropagation();
      resolveLinkGuard(false);
    } else if (linkAuditModal) {
      event.preventDefault();
      event.stopImmediatePropagation();
      linkAuditModal = null;
      const ret = chatModalInvoker;
      chatModalInvoker = null;
      if (ret?.isConnected) void tick().then(() => ret.focus());
    } else if (viewer) {
      event.preventDefault();
      event.stopImmediatePropagation();
      viewer = null;
    } else if (revisionsOverlay) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeRevisions();
    } else if (roundReportModal) {
      event.preventDefault();
      event.stopImmediatePropagation();
      roundReportModal = null;
    } else if (messageInfo) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeMessageInfo();
      const ret = chatModalInvoker;
      chatModalInvoker = null;
      if (ret?.isConnected) void tick().then(() => ret.focus());
    } else if (linkModal) {
      event.preventDefault();
      event.stopImmediatePropagation();
      linkModal = null;
      input?.focus();
    } else if (scheduleOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      scheduleOpen = false;
      input?.focus();
    } else if (confirmSpamExpand) {
      event.preventDefault();
      event.stopImmediatePropagation();
      confirmSpamExpand = null;
    } else if (foreignLayerOpen()) {
      // A picker, recorder… closes itself with this key.
      return;
    } else if (dateJumpOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      dateJumpOpen = false;
    } else if (composerHasSelection && (document.activeElement === input || formatBarEl?.contains(document.activeElement))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      composerHasSelection = false;
    } else if (pinsDrawerOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      pinsDrawerOpen = false;
    } else if (searchOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeSearch(true);
    } else if (selecting) {
      event.preventDefault();
      event.stopImmediatePropagation();
      clearSelection();
    } else {
      event.stopImmediatePropagation();
      cancelCompose();
    }
  }}
/>

<div
  class="chat"
  role="region"
  aria-label="Чат"
  class:rowselect={selecting}
  class:dragselect={dragMoved}
  class:wide-channel={dialog.kind === "channel" && prefs.wideChannelPosts}
  class:peer-tinted={prefs.peerTintedGlass}
  style:--peer-tint={prefs.peerTintedGlass ? peerTint : undefined}
  style:--chat-top-inset={topInset > 0 ? `${topInset}px` : undefined}
  style:--chat-bottom-inset={bottomInset > 0 ? `${bottomInset}px` : undefined}
  {ondragover}
  ondragleave={(event) => {
    // Only leaving the chat itself counts, not moving between its children.
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node)) dragging = false;
  }}
  {ondrop}
>
  {#if visualTransition.prevChatBg}
    {#key visualTransition.seq}
      <div class="atm-crossfade" style:background={visualTransition.prevChatBg} aria-hidden="true"></div>
    {/key}
  {/if}
  {#if dragging}
    <div class="dropzone" aria-hidden="true"><span>Отпустите, чтобы отправить</span></div>
  {/if}
  <div class="chat-top-chrome" bind:this={topChromeEl}>
    <div class="chat-header-slot">
      {#if selecting}
        <div class="select-bar glass-surface" use:liquidGlass={{ radius: 22, tier: "bar", chromatic: true }}>
          <button class="sb-x" use:squish={{ dragPull: true, scale: 0.92 }} onclick={clearSelection} aria-label="Отменить выделение"><Icon name="close" size={14} /></button>
          <span class="sb-count">Выбрано: {selectedItems.length}</span>
          {#if selected.size >= 2}
            <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={selectBetween}><Icon name="selectAll" size={14} />Между</button>
          {/if}
          <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={copySelected}><Icon name="copy" size={14} />Копировать</button>
          <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={forwardSelected}><Icon name="forward" size={14} />Переслать</button>
          <button class="ghost sb-action danger-text" use:squish={{ dragPull: true, scale: 0.93 }} onclick={deleteSelected}><Icon name="delete" size={14} />Удалить</button>
        </div>
      {/if}
      <header
        class:glass-surface={prefs.chatHeaderStyle !== "capsule"}
        class:ios-capsule={prefs.chatHeaderStyle === "capsule"}
        class:header-scrolled={headerScrolled}
        class:header-collapsed={headerCollapsed}
        class:chat-enter={prefs.chatEnterAnim}
        class:hidden={selecting}
        use:liquidGlass={{ radius: 22, tier: "bar", disabled: prefs.chatHeaderStyle === "capsule" }}
      >
        {#if prefs.chatHeaderUnreadBadge && otherUnreadCount > 0}
          {#if prefs.chatHeaderStyle === "capsule"}
            <button
              type="button"
              class="header-unread-pill glass-surface"
              use:liquidGlass={{ radius: 20, tier: "capsule" }}
              use:squish={{ dragPull: true, scale: 0.92 }}
              onclick={() => onnextunread?.()}
              aria-label="Непрочитанные чаты"
              title="К следующему непрочитанному чату"
            >
              <Icon name="back" size={14} strokeWidth={2.2} />
              <span class="unread-badge-num">{otherUnreadCount > 99 ? "99+" : otherUnreadCount}</span>
            </button>
          {:else}
            <button
              type="button"
              class="header-unread-inline"
              use:squish={{ dragPull: true, scale: 0.92 }}
              onclick={() => onnextunread?.()}
              aria-label="Непрочитанные чаты"
              title="К следующему непрочитанному чату"
            >
              <Icon name="back" size={13} strokeWidth={2.2} />
              <span class="unread-badge-num">{otherUnreadCount > 99 ? "99+" : otherUnreadCount}</span>
            </button>
          {/if}
        {/if}
        <div
          class="header-peer-slot"
          class:glass-surface={prefs.chatHeaderStyle === "capsule"}
          use:liquidGlass={{ radius: 22, tier: "bar", disabled: prefs.chatHeaderStyle !== "capsule" }}
        >
          <div class="peer-heading">
            <button class="peer" use:squish={{ dragPull: true, scale: 0.93 }} onclick={oninfo} aria-label="Информация о чате">
              {#if !(dialog.kind === "user" && prefs.avatarInDm && prefs.hideDmHeaderAvatar)}
                <Avatar
                  peerId={dialog.id}
                  photoId={dialog.photoId}
                  title={dialogTitle(dialog)}
                  saved={dialog.kind === "saved"}
                  slot={accountSlot}
                  size={36}
                />
              {/if}
              <span class="names">
                <span class="title">{dialogTitle(dialog)}</span>
                {#if forumTopic}
                  <span class="status" class:online={typing !== null}>
                    {forumTopic.title || (topicId === GENERAL_TOPIC_ID ? "Общая" : `Тема ${topicId}`)}{typing ? ` · ${typingLine}` : ""}
                  </span>
                {:else if typing}
                  <span class="status online">{typingLine}</span>
                {:else if dialog.kind === "user" && dialog.presence}
                  {@const approxKind = isApproxPresenceKind(dialog.presence.kind)}
                  {@const approx =
                    approxKind && approxActivity && approxActivity.at > 0 ? approxActivity : null}
                  <span class="status" class:online={isOnline(dialog.presence, now)}
                    >{presenceText(dialog.presence, now)}{#if approx}
                      <span class="approx-time" title={approxActivityTitle(approx)}>
                        (~{dayKey(approx.at) === dayKey(now)
                          ? formatTime(approx.at)
                          : formatCompactDayTime(approx.at)})</span
                      >
                    {/if}</span
                  >
                {/if}
              </span>
            </button>
            {#if (dialog.kind === "user" && !dialog.bot) || dialog.kind === "saved"}
              <ClientBadges peerId={dialog.id} localKyus={dialog.kind === "saved"} />
            {/if}
          </div>
          {#if prefs.theLookerEnabled && dialog.kind === "user"}
            {@const lookerEntry = activeLookerEntry}
            {#if lookerEntry && lookerEntry.peerId !== dialog.id}
              <button
                type="button"
                class="looker-pill"
                title="Наблюдатель: перейти в общий чат"
                onclick={() => onopenchat({ id: lookerEntry.peerId })}
              >
                <Icon name="eye" size={12} strokeWidth={2} />
                <span class="looker-pill-text">{formatLookerStatus(lookerEntry, Math.max(now * 1000, lookerNowMs, lookerEntry.at))}</span>
              </button>
            {/if}
          {/if}
          {#if headerCollapsed}
            <button
              type="button"
              class="header-expand-btn"
              onclick={() => (headerCollapsed = false)}
              aria-label="Развернуть шапку"
              title="Развернуть шапку"
            >
              <Icon name="chevron-down" size={14} />
            </button>
          {/if}
        </div>
        <div
          class="header-actions-slot"
          class:glass-surface={prefs.chatHeaderStyle === "capsule"}
          use:liquidGlass={{ radius: 22, tier: "capsule", disabled: prefs.chatHeaderStyle !== "capsule" }}
        >
          {#if onforum}
            <button type="button" class="header-icon-btn" onclick={onforum} aria-label="Темы форума" title="Темы форума">
              <Icon name="chat" size={18} />
            </button>
          {/if}
          {#if onclean && topicId === null}
            <button
              type="button"
              class="header-icon-btn cleaner-icon-btn"
              use:squish={{ dragPull: true, scale: 0.9 }}
              onclick={() => onclean?.()}
              aria-label="Очистка сообщений"
              title="Очистка сообщений в этом чате"
            >
              <Icon name="trash-chat" size={18} />
            </button>
          {/if}
          <button
            type="button"
            class="header-icon-btn"
            class:active={autoTranslateEnabled}
            aria-pressed={autoTranslateEnabled}
            use:squish={{ dragPull: true, scale: 0.9 }}
            onclick={() => void toggleChatAutoTranslate()}
            aria-label="Автоперевод чата"
            title={autoTranslateEnabled ? "Выключить автоперевод чата" : "Включить автоперевод чата"}
          >
            <Icon name="sparkle" size={18} />
          </button>
          <button
            type="button"
            class="header-icon-btn"
            use:squish={{ dragPull: true, scale: 0.9 }}
            onclick={() => void revealMessage(topicId ?? 1)}
            aria-label={topicId === null ? "В начало чата" : "В начало темы"}
            title={topicId === null ? "В начало чата" : "В начало темы"}
          >
            <Icon name="chevron-up" size={18} />
          </button>
          <button class="header-icon-btn search-btn" bind:this={searchBtnEl} use:squish={{ dragPull: true, scale: 0.93 }} onclick={openSearch} aria-label={searchLabel}>
            <Icon name="search" size={20} strokeWidth={2} />
          </button>
        </div>
      </header>
    </div>

    {#if searchOpen}
      <div class="chat-search-wrap">
        <div class="chat-search glass-surface" use:liquidGlass={{ radius: 20, tier: "bar" }}>
          <span class="cs-lead" aria-hidden="true"><Icon name="search" size={15} /></span>
          <input
            bind:this={searchInput}
            bind:value={searchQuery}
            type="search"
            placeholder={searchLabel}
            aria-label={searchLabel}
            spellcheck="false"
            onfocus={() => {
              if (searchResults.length > 0) searchResultsHidden = false;
            }}
            onkeydown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeSearch(true);
              } else if (e.key === "Enter" && searchResults.length > 0) {
                e.preventDefault();
                jumpToSearchHit(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span class="cs-count">{searchBusy ? "…" : searchResults.length > 0 ? `${searchHitIndex + 1}/${searchResults.length}` : searchQuery.trim() ? "0" : ""}</span>
          <button
            type="button"
            class="cs-nav"
            use:squish={{ dragPull: true, scale: 0.92 }}
            onclick={() => jumpToSearchHit(-1)}
            disabled={searchResults.length === 0}
            aria-label="Предыдущее совпадение"
            title="Предыдущее совпадение"
          >
            <Icon name="chevron-up" size={14} />
          </button>
          <button
            type="button"
            class="cs-nav"
            use:squish={{ dragPull: true, scale: 0.92 }}
            onclick={() => jumpToSearchHit(1)}
            disabled={searchResults.length === 0}
            aria-label="Следующее совпадение"
            title="Следующее совпадение"
          >
            <Icon name="chevron-down" size={14} />
          </button>
          <button class="cs-x" onclick={() => closeSearch(true)} aria-label="Закрыть поиск"><Icon name="close" size={14} /></button>
        </div>
        {#if topicId !== null && onforumresult}
          <button type="button" class="cs-scope glass-surface" aria-pressed={searchEveryTopic} onclick={() => (searchEveryTopic = !searchEveryTopic)}>
            По всему форуму
          </button>
        {/if}
        {#if searchResults.length > 0 && !searchResultsHidden}
          <div class="cs-results glass-panel" use:liquidGlass={{ radius: 18, tier: "panel" }}>
            {#each searchResults as hit, idx (hit.message.id)}
              <button
                class="cs-hit"
                class:active={idx === searchHitIndex}
                onclick={() => {
                  searchHitIndex = idx;
                  searchResultsHidden = true;
                  revealSearchHit(hit);
                }}
              >
                <span class="cs-who">{hit.message.outgoing ? "Вы" : sanitizeDisplayLabel(hit.message.senderName) || dialogTitle(dialog)}</span>
                <span class="cs-text">{snippet(hit.message)}</span>
                <span class="cs-date">{formatDay(hit.message.date)}</span>
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    {#if (pinned || localPins.length > 0) && !pinnedHidden}
      <div class="pinned glass-surface" use:liquidGlass={{ radius: 18, tier: "bar" }}>
        <span class="pin-accent" aria-hidden="true"></span>
        <button
          class="pin-body"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => (pinned ? void revealMessage(pinned.id, true) : void togglePinsDrawer())}
        >
          <span class="pin-title">{pinned ? "Закреплённое сообщение" : "Закреплённые у себя"}</span>
          <span class="pin-text">{pinned ? snippet(pinned) : `Сообщений: ${localPins.length}`}</span>
        </button>
        <button
          type="button"
          class="pin-all"
          class:active={pinsDrawerOpen}
          aria-expanded={pinsDrawerOpen}
          aria-label="Все закреплённые сообщения"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => void togglePinsDrawer()}
        >
          Все{#if totalPinBadgeCount > 1}{` (${totalPinBadgeCount})`}{/if}
        </button>
        <button
          class="pin-x"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => {
            pinnedHidden = true;
            pinsDrawerOpen = false;
          }}
          aria-label="Скрыть"
        ><Icon name="close" size={14} /></button>
      </div>
      {#if pinsDrawerOpen}
        <div class="pins-drawer glass-panel-static" role="region" aria-label="Закреплённые сообщения">
          <div class="pins-drawer-head">
            <span class="pins-drawer-title">Закреплённые сообщения ({mergedPins.length})</span>
            {#if localPins.length > 0}
              <button
                type="button"
                class="pins-clear-btn"
                onclick={() => (confirmClearLocalPins = true)}
              >
                Очистить мои закрепы в этом чате
              </button>
            {/if}
          </div>
          {#if pinsDrawerLoading && mergedPins.length === 0}
            <p class="pins-drawer-empty">Загрузка…</p>
          {:else if mergedPins.length === 0}
            <p class="pins-drawer-empty">Нет закреплённых сообщений</p>
          {:else}
            <div class="pins-drawer-list">
              {#each mergedPins as entry (entry.messageId)}
                {@const localPin = localPinById.get(entry.messageId)}
                {@const serverMsg = serverPinById.get(entry.messageId)}
                {@const msg = serverMsg ?? localPin?.message ?? byId.get(entry.messageId) ?? null}
                <div class="pins-drawer-row">
                  <button
                    type="button"
                    class="pins-drawer-jump"
                    onclick={() => {
                      pinsDrawerOpen = false;
                      void revealMessage(entry.messageId, true);
                    }}
                  >
                    <span class="pins-drawer-badges">
                      {#if entry.local}<span class="pin-badge local">У себя</span>{/if}
                      {#if entry.server === true}<span class="pin-badge server">Сервер</span>{/if}
                    </span>
                    <span class="pins-drawer-text">
                      {msg ? snippet(msg) : "Сообщение недоступно"}
                    </span>
                  </button>
                  <div class="pins-drawer-actions">
                    {#if entry.local}
                      <button
                        type="button"
                        class="pins-row-btn"
                        onclick={() => void removeLocalPinById(entry.messageId)}
                      >
                        Открепить у себя
                      </button>
                    {/if}
                    {#if entry.server === true && serverMsg}
                      <button
                        type="button"
                        class="pins-row-btn"
                        onclick={() => void pinMessage(serverMsg, false)}
                      >
                        Открепить у всех
                      </button>
                    {/if}
                  </div>
                </div>
              {/each}
            </div>
            {#if !serverPinnedComplete}
              <button
                type="button"
                class="pins-more-btn"
                disabled={pinsDrawerLoadingMore}
                onclick={() => void loadPinsDrawer(false)}
              >
                {pinsDrawerLoadingMore ? "Загрузка…" : "Загрузить ещё"}
              </button>
            {/if}
          {/if}
        </div>
      {/if}
    {/if}

    {#if revealState}
      <div class="reveal-state glass-surface" role={revealState.error ? "alert" : "status"}>
        <span>{revealState.loading ? "Переход к сообщению…" : revealState.error}</span>
        {#if !revealState.loading}
          <button class="link" onclick={() => revealState && revealMessage(revealState.id, revealState.fromPin)}>Повторить</button>
        {/if}
        <button class="pin-x" use:squish={{ dragPull: true, scale: 0.93 }} onclick={() => (revealState = null)} aria-label="Закрыть"><Icon name="close" size={14} /></button>
      </div>
    {/if}

    {#if showAudioMiniPlayer && activeAudioMessage && activeAudioPlayer}
      {@const player = activeAudioPlayer}
      {@const msg = activeAudioMessage}
      {@const total = player.duration || msg.duration}
      {@const pct = total > 0 ? Math.min(100, Math.max(0, (player.position / total) * 100)) : 0}
      {@const trackTitle = msg.fileName || senderOf(msg) || (msg.kind === "voice" ? "Голосовое сообщение" : "Аудио")}
      <div class="audio-mini-player glass-surface" role="region" aria-label="Аудиоплеер" use:liquidGlass={{ radius: 22, tier: "capsule" }}>
        <div
          class="amp-wave-bg"
          class:playing={player.playing}
          style:width="{pct}%"
          aria-hidden="true"
        >
          <svg class="amp-wave-edge" viewBox="0 0 12 40" preserveAspectRatio="none">
            <path d="M0 0 H6 C10 10 2 20 6 30 C9 36 4 40 0 40 Z" fill="currentColor" />
          </svg>
        </div>
        {#if player.src && !activeAudioInWindow}
          <!-- svelte-ignore a11y_media_has_caption -->
          <audio
            bind:this={audioEl}
            src={player.src}
            autoplay={player.playing}
            use:trackAudioMount={msg.id}
            ontimeupdate={(e) => {
              const el = e.currentTarget;
              if (audioEl === el && activeAudioId === msg.id && audio[msg.id]) {
                audio[msg.id].position = el.currentTime;
              }
            }}
            onloadedmetadata={(e) => {
              const el = e.currentTarget;
              if (audioEl === el && activeAudioId === msg.id && audio[msg.id]) {
                audio[msg.id].duration = el.duration || msg.duration;
                el.playbackRate = playbackRate;
                if (el.currentTime === 0) el.currentTime = player.position;
              }
            }}
            onplay={(e) => {
              e.currentTarget.playbackRate = playbackRate;
              if (audio[msg.id]) audio[msg.id].playing = true;
            }}
            onpause={(e) => {
              const el = e.currentTarget;
              if (el.isConnected && audioEl === el && activeAudioId === msg.id && audio[msg.id]) {
                audio[msg.id].playing = false;
              }
            }}
            onended={() => {
              if (audio[msg.id]) {
                audio[msg.id].playing = false;
                audio[msg.id].position = 0;
              }
              if (audioEl) audioEl.currentTime = 0;
            }}
          ></audio>
        {/if}
        <button
          type="button"
          class="amp-play"
          aria-label={player.playing ? "Пауза" : "Воспроизвести"}
          disabled={player.loading}
          use:squish={{ dragPull: true, scale: 0.93, disabled: player.loading }}
          onclick={() => toggleSound(msg)}
        >
          <Icon name={player.playing ? "pause" : "play"} size={15} tone="solid" />
        </button>
        <button
          type="button"
          class="amp-label"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => void revealMessage(msg.id)}
          title="Перейти к сообщению"
        >
          <span class="amp-title">{trackTitle}</span>
          <span class="amp-time">{formatDuration(player.position)} / {formatDuration(total)}</span>
        </button>
        <div class="amp-track">
          <div class="amp-progress"><span style:width="{pct}%"></span></div>
          <input
            type="range"
            class="amp-seek"
            min="0"
            max={Math.max(1, total)}
            step="0.05"
            value={player.position}
            disabled={total <= 0}
            aria-label="Перемотка аудио"
            oninput={(e) => seekSound(msg, Number(e.currentTarget.value))}
          />
        </div>
        <button
          type="button"
          class="amp-speed"
          aria-label="Скорость воспроизведения"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={cyclePlaybackRate}
        >{playbackRate}×</button>
        <button
          type="button"
          class="amp-speed"
          aria-label="Полный аудиоплеер"
          title="Открыть полный аудиоплеер"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => (fullAudioOpen = true)}
        ><Icon name="expand" size={13} /></button>
        <button
          type="button"
          class="amp-close"
          aria-label="Закрыть плеер"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => {
            fullAudioOpen = false;
            stopAudio();
          }}
        ><Icon name="close" size={14} /></button>
      </div>
    {/if}
    {#if fullAudioOpen && activeAudioMessage && activeAudioPlayer && FullAudioPlayerModalLazy.current}
      {@const fMsg = activeAudioMessage}
      {@const fPlayer = activeAudioPlayer}
      {@const FullAudioPlayerModal = FullAudioPlayerModalLazy.current}
      <FullAudioPlayerModal
        title={fMsg.fileName || senderOf(fMsg) || (fMsg.kind === "voice" ? "Голосовое сообщение" : "Аудио")}
        artist=""
        playing={fPlayer.playing}
        position={fPlayer.position}
        duration={fPlayer.duration || fMsg.duration}
        {playbackRate}
        ontoggle={() => toggleSound(fMsg)}
        onseek={(s) => seekSound(fMsg, s)}
        onrate={cyclePlaybackRate}
        onclose={() => (fullAudioOpen = false)}
      />
    {/if}
  </div>

  <div class="scroll-area">
    {#if floatingDayInfo && (floatingDayVisible || floatingDayHovered || floatingDayFocused || dateJumpOpen)}
      <button
        type="button"
        class="floating-day glass-surface"
        data-day-key={floatingDayInfo.dayKey}
        aria-expanded={dateJumpOpen}
        use:liquidGlass={{ radius: 16, tier: "capsule", chromatic: true }}
        use:squish={{ dragPull: true, scale: 0.93 }}
        onclick={() => toggleDateJump()}
        onpointerenter={() => {
          floatingDayHovered = true;
          clearFloatingDayTimer();
        }}
        onpointerleave={() => {
          floatingDayHovered = false;
          scheduleFloatingDayHide();
        }}
        onfocus={() => {
          floatingDayFocused = true;
          clearFloatingDayTimer();
        }}
        onblur={() => {
          floatingDayFocused = false;
          scheduleFloatingDayHide();
        }}
      >
        {floatingDayInfo.label}
      </button>
    {/if}
    {#if dateJumpOpen}
      <div class="date-jump-popover glass-panel" role="dialog" aria-label="Перейти к дате" use:liquidGlass={{ radius: 18, tier: "panel" }}>
        <div class="dj-presets">
          <button type="button" class="dj-preset" onclick={() => jumpPresetDays(0)}>Сегодня</button>
          <button type="button" class="dj-preset" onclick={() => jumpPresetDays(1)}>Вчера</button>
          <button type="button" class="dj-preset" onclick={() => jumpPresetDays(7)}>Неделю назад</button>
          <button type="button" class="dj-preset" onclick={() => jumpPresetDays(0, 1)}>Месяц назад</button>
        </div>
        <div class="dj-custom">
          <input
            type="date"
            class="dj-date-input"
            aria-label="Выбрать дату"
            value={dateJumpCustom}
            onchange={(e) => jumpToIsoDate(e.currentTarget.value)}
          />
        </div>
        {#if loadedDayChips.length > 0}
          <div class="dj-chips">
            {#each loadedDayChips as chip (chip.key)}
              <button
                type="button"
                class="dj-chip"
                onclick={() => jumpToIsoDate(chip.iso)}
              >{chip.label}</button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
    <div
      class="messages"
      class:selecting={selecting}
      class:has-scrubber={prefs.chatTimelineScrubber}
      bind:this={scroller}
      onscroll={scheduleScroll}
      onclickcapture={altClick}
      onpointerdowncapture={dragStart}
    >
      <div class="content" bind:this={content} use:overscroll={{ scroller, allowTop: reachedStart || messages.length === 0 }}>
      {#if loadingOlder}
        <p class="note">Загрузка…</p>
      {:else if reachedStart && messages.length > 0}
        <p class="note">Начало переписки</p>
      {/if}

      <div style:height="{windowed.topPad}px" aria-hidden="true"></div>
      {#each windowed.list as item, i (item.key)}
        {@const index = windowed.start + i}
        {@const message = item.first}
        {@const itemDeleted = item.parts.some((part) => part.deleted)}
        {@const itemEphemeral = item.parts.some((part) => part.ephemeral)}
        {@const previous = items[index - 1]?.first}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="row"
          class:selected={selected.has(item.key)}
          class:fresh-in={freshMsgIds.has(item.key)}
          data-row-key={item.key}
          use:observeRow
          ondblclick={(event) => rowDblClick(event, item)}
        >
        {#if (selecting || selected.has(item.key)) && item.first.kind !== "service"}
          <button
            class="row-check"
            class:on={selected.has(item.key)}
            aria-pressed={selected.has(item.key)}
            aria-label={selected.has(item.key) ? "Снять выделение" : "Выбрать сообщение"}
            onclick={(event) => {
              event.stopPropagation();
              toggleSelect(item);
            }}
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7" /></svg>
          </button>
        {/if}
        {#if !previous || dayKey(previous.date) !== dayKey(message.date)}
          <p class="day"><button type="button" class="day-btn" aria-expanded={dateJumpOpen} onclick={() => toggleDateJump()}><span>{formatChatDay(formatDay(message.date), message.date, prefs.chatWeekdayMode)}</span></button></p>
        {/if}
        {#if unreadFrom !== null && item.parts.some((part) => part.id === unreadFrom)}
          <p class="unread-divider"><span>Непрочитанные сообщения</span></p>
        {/if}

        {#if message.kind === "service"}
          <p class="note service" class:deleted={itemDeleted}>
            <span>{message.text || kindLabel(message.kind)}{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><Icon name="delete" size={11} /></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}</span>
          </p>
        {:else}
          {@const adCheck = isAdMessage(message, dialog, prefs)}
          {@const adHidden = adCheck.isAd && !revealedAdIds.has(message.id)}
          {@const pluginDec =
            pluginEngine.hasRenderHooks && !isChatFilterExcluded(dialog.kind, prefs)
              ? pluginEngine.getRenderDecoration(message, dialog.kind === "saved" ? "user" : dialog.kind)
              : null}
          {@const pluginHidden = Boolean(pluginDec?.hidden) && !revealedPluginIds.has(message.id)}
          {#if adHidden}
            <button
              type="button"
              class="ad-hidden-pill glass-surface"
              title={adCheck.reason}
              onclick={(e) => {
                e.stopPropagation();
                const nextSet = new Set(revealedAdIds);
                nextSet.add(message.id);
                revealedAdIds = nextSet;
              }}
            >
              <Icon name="shield" size={13} /> Реклама скрыта
            </button>
          {:else if pluginHidden}
            <button
              type="button"
              class="ad-hidden-pill glass-surface"
              onclick={(e) => {
                e.stopPropagation();
                const nextSet = new Set(revealedPluginIds);
                nextSet.add(message.id);
                revealedPluginIds = nextSet;
              }}
            >
              <Icon name="command" size={13} /> {pluginDec?.hideReason || "Скрыто плагином"}
            </button>
          {:else}
          {#snippet bubbleBody()}
            <div class="msg-bubble-col" class:out={item.out}>
            {#if message.kind === "sticker" && hasImage(message)}
              {@const agg = aggregateReactions(item.parts)}
              {@const reacts = shownReactions(agg.list)}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div
                class="sticker"
                role="article"
                data-key={item.key}
                class:deleted={itemDeleted}
                onclickcapture={(event) => selectClick(event, item)}
                tabindex="0"
                oncontextmenu={(event) => handleMessageContextMenu(event, item)}
                class:out={item.out}
              >
                <MessageImage {message} slot={accountSlot} />
                <div class="sticker-foot">
                  {#if reacts.length > 0}
                    <div class="reactions sticker-reactions">
                      {@render reactionPills(reacts, agg.targetByEmoji, message)}
                    </div>
                  {/if}
                  <span class="meta sticker-meta">{@render metaStamp(message, message, itemDeleted, itemEphemeral, true)}</span>
                  {@render spamControls(item)}
                </div>
              </div>
            {:else if message.kind === "poll" && message.poll}
          {@const poll = message.poll}
          {@const agg = aggregateReactions(item.parts)}
          {@const reacts = shownReactions(agg.list)}
          {@const voted = poll.answers.some((answer) => answer.chosen)}
          <!-- Hidden-results (hide_results_until_close) polls: NO leak via `voted`.
               For such polls the server sends pollResults with min=true carrying
               ONLY the voter's own chosen option (chosen flag, voters=0) until the
               poll closes — others' counts are NOT sent to a non-creator. So once
               the user votes, `voted` reveals only their own choice marker and 0%
               bars; no other voter's count is present to draw. Verified against
               exteraless ChatMessagePoll.java (draw gate `pollVoted && (hasResults
               || !hideResults)`, the isVotedButResultsHiddenUntilClose state) and
               MessageObject.isVoteResultsIsNotEmpty (voters>0), plus ChatActivity's
               "PollResultsWillLater" hint shown exactly when voted-but-empty on a
               hidden poll. The pre-vote preview is already gated by
               pollPreviewVisible (!hideResultsUntilClose || creator). Full counts
               arrive only at close (poll.closed) or for the creator — both intended.
               Hence the gate below is correct as-is; do NOT add a creator check to
               the `voted` branch (it would hide the user's own choice for nothing). -->
          {@const showResults = voted || poll.closed || pollPreviewVisible(poll, showResultsBeforeVoting)}
          {@const selection = pollSelection[message.id] ?? []}
          {@const trPoll = pollTranslations[message.id]}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="message poll"
            role="article"
            data-key={item.key}
            class:deleted={itemDeleted}
            onclickcapture={(event) => selectClick(event, item)}
            tabindex="0"
            oncontextmenu={(event) => handleMessageContextMenu(event, item)}
            class:out={item.out}
            class:head={item.head}
            class:joined={item.joined}
            class:tail={item.tail}
          >
            {#if showSenders && !item.out && !item.joined && message.senderName}
              {@render groupSender(message)}
            {/if}
            {@render fwdHeader(message)}
            <span class="poll-question">{trPoll ? trPoll.question : poll.question}</span>
            <span class="poll-kind"
              >{poll.quiz ? "Викторина" : "Опрос"}{poll.multipleChoice ? " · несколько вариантов" : ""}{!poll.publicVoters ? " · анонимный" : ""}{poll.closed ? " · завершён" : ""}</span
            >
            <div class="poll-answers">
              {#each poll.answers as answer, ansIdx (answer.option)}
                {@const percent = answerPercent(poll, answer)}
                {@const picked = poll.multipleChoice ? selection.includes(answer.option) : false}
                {@const ansLabel = trPoll?.answers[ansIdx] ?? answer.text}
                <div class="poll-row">
                  {#if !voted && !poll.closed}
                    <button
                      class="poll-answer"
                      class:picked
                      disabled={voting[message.id]}
                      onclick={() =>
                        poll.multipleChoice
                          ? togglePollOption(message.id, answer.option)
                          : vote(message, [answer.option])}
                    >
                      {#if poll.multipleChoice}<span class="poll-check" class:on={picked}></span>{/if}
                      <span>{ansLabel}</span>
                    </button>
                  {:else}
                    <span class="poll-answer static" class:picked={answer.chosen} class:correct={poll.quiz && showResults && answer.correct}
                      >{ansLabel}{#if answer.chosen} · ваш ответ{/if}{#if poll.quiz && showResults && answer.correct} · верно{/if}</span
                    >
                  {/if}
                  {#if showResults}
                    <span class="poll-bar"><span class="poll-fill" class:correct={poll.quiz && answer.correct} style:width="{percent}%"></span></span>
                    <span class="poll-count">{percent}% · {formatCount(answer.voters)}</span>
                  {/if}
                </div>
              {/each}
            </div>
            {#if poll.multipleChoice && !voted && !poll.closed}
              <button
                class="poll-vote"
                disabled={selection.length === 0 || voting[message.id]}
                onclick={() => vote(message, selection)}
              >
                {voting[message.id] ? "Отправка…" : "Проголосовать"}
              </button>
            {/if}
            {#if poll.hideResultsUntilClose && !poll.creator && !poll.closed}
              <span class="poll-hint">Результаты скрыты до закрытия</span>
            {/if}
            {#if poll.quiz && showResults && poll.solution}
              <span class="poll-solution">{trPoll?.solution || poll.solution}</span>
            {/if}
            <button
              type="button"
              class="poll-tr-btn"
              disabled={Boolean(translatingPollIds[message.id])}
              onclick={() => void translateSinglePoll(message)}
            >
              {translatingPollIds[message.id] ? "Переводим..." : trPoll ? "Показать оригинал" : "Перевести опрос"}
            </button>
            {#if showResults}
              <span class="poll-total">Проголосовало: {formatCount(poll.totalVoters)}</span>
            {/if}
            {#if reacts.length > 0}
              <div class="foot">
                <div class="reactions">
                  {@render reactionPills(reacts, agg.targetByEmoji, message)}
                </div>
                <span class="meta">{@render metaStamp(message, message, itemDeleted, itemEphemeral)}</span>
              </div>
            {:else}
              <span class="meta">{@render metaStamp(message, message, itemDeleted, itemEphemeral)}</span>
            {/if}
          </div>
        {:else}
          {@const renderParts = item.spamCount > 1 ? [item.first] : item.parts}
          {@const richBody = renderParts.some((part) => part.richContent?.partial || part.richContent?.blocks.length)}
          {@const pictures = renderParts.filter(inlineMedia)}
          {@const files = renderParts.filter((part) => !inlineMedia(part) && part.kind !== "text")}
          {@const agg = aggregateReactions(item.parts)}
          {@const reacts = shownReactions(agg.list)}
          {@const invertText = !!message.invertMedia && (pictures.length > 0 || renderParts.some((p) => p.web))}
          {@const radarMatch = matchItemRadar(item)}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="message"
            role="article"
            data-key={item.key}
            class:deleted={itemDeleted}
            class:radar-hit={Boolean(radarMatch)}
            onclickcapture={(event) => selectClick(event, item)}
            tabindex="0"
            oncontextmenu={(event) => handleMessageContextMenu(event, item)}
            class:out={item.out}
            class:media={pictures.length > 0}
            class:media-only={pictures.length > 0 && !item.text && files.length === 0}
            class:round-bubble={pictures.length === 1 && pictures[0].kind === "round" && !item.text && files.length === 0 && message.replyToId == null && !message.fwdName}
            class:head={item.head}
            class:joined={item.joined}
            class:tail={item.tail}
          >
            {#if showSenders && !item.out && !item.joined && message.senderName}
              {@render groupSender(message)}
            {/if}

            {#if message.replyToId != null}
              {@const replyId = message.replyToId}
              {@const ref = byId.get(replyId) ?? quoteRows.get(replyId)}
              <button class="quote" onclick={() => revealMessage(replyId)}>
                {#if ref}<span class="q-name">{senderOf(ref)}</span>{/if}
                <span class="q-text">{ref ? snippet(ref) : "Сообщение"}</span>
              </button>
            {/if}

            {@render fwdHeader(message)}

            {#if invertText && (item.text || richBody)}
              <div class="body inverted-text">
                {#each renderParts.filter((part) => part.text || part.richContent?.partial || part.richContent?.blocks.length) as textPart, captionIndex (textPart.id)}
                  {#if textPart.richContent?.partial || textPart.richContent?.blocks.length}
                    {@render renderRichContent(textPart)}
                  {:else}<span class="text">{#if captionIndex > 0}{"\n"}{/if}{#if liveStreamIds.has(textPart.id) && textPart.entities.length === 0}<NeuralText
                        text={textPart.text}
                        config={prefs.neuralTyping}
                        onComplete={() => {
                          const nextSet = new Set(liveStreamIds);
                          nextSet.delete(textPart.id);
                          liveStreamIds = nextSet;
                        }}
                      />{:else}<RichText
                        text={textPart.text}
                        entities={textPart.entities}
                        onlink={openLink}
                        oncopyurl={copyLink}
                        onmention={(username) => onopenchat({ username })}
                        onmentionid={(id) => onopenchat({ id })}
                      />{/if}</span
                  >{/if}{/each}
                {#if itemTranslation(renderParts, item.first.id)}
                  {@const tr = itemTranslation(renderParts, item.first.id)!}
                  <div class="translation-box">
                    <span class="tr-meta">Перевод ({tr.provider} → {tr.targetLang})</span>
                    <RichText
                      text={tr.text}
                      entities={tr.entities}
                      onlink={openLink}
                      oncopyurl={copyLink}
                      onmention={(username) => onopenchat({ username })}
                      onmentionid={(id) => onopenchat({ id })}
                    />
                  </div>
                {/if}
              </div>
            {/if}

            {#if pictures.length === 1 && pictures[0].kind === "round"}
              <div class="round-stage">
                <RoundVideo
                  message={pictures[0]}
                  slot={accountSlot}
                  active={roundActive === pictures[0].id}
                  onstart={() => {
                    stopAudio();
                    roundActive = pictures[0].id;
                  }}
                  onopen={(m) => view(m, "")}
                />
                {@render transcriptBtn(pictures[0], true)}
              </div>
            {:else if pictures.length === 1}
              <div class="single">
                <MessageImage message={pictures[0]} slot={accountSlot} onopen={(src, time) => view(pictures[0], src, time)} />
                {@render transcriptBtn(pictures[0], true)}
              </div>
            {:else if pictures.length > 1}
              <div
                class="album"
                data-count={pictures.length}
                class:rem-1={pictures.length > 10 && pictures.length % 3 === 1}
                class:rem-2={pictures.length > 10 && pictures.length % 3 === 2}
              >
                {#each pictures as picture (picture.id)}
                  <div class="cell" data-cache-message-id={picture.id}>
                    <MessageImage message={picture} slot={accountSlot} cover onopen={(src, time) => view(picture, src, time)} />
                  </div>
                {/each}
              </div>
              {#if pictures.some(isTranscribable)}
                <div class="media-transcript-bar">
                  {#each pictures.filter(isTranscribable) as v (v.id)}
                    {@render transcriptBtn(v)}
                  {/each}
                </div>
              {/if}
            {/if}

            {#each files as file (file.id)}
              {@const preserved = file.deleted && !!file.mediaPath}
              {@const sound = (file.playable || preserved) && (file.kind === "voice" || file.kind === "audio")}
              <!-- A preserved copy opens locally regardless of dims/playable
                   (N-10); documents keep the working local-first export. -->
              {@const opensPreserved = preserved && !sound && file.kind !== "document"}
              {@const player = audio[file.id]}
              {@const saving = saves[file.id]}
              {@const savable = SAVABLE.has(file.kind) && !file.exportProtected}
              {#if SPECIAL_MEDIA.has(file.kind)}
                <div class="special-media">
                  <span class="special-badge">{kindLabel(file.kind)}</span>
                  {#if file.fileName}
                    <span class="special-text">{file.fileName}</span>
                  {/if}
                </div>
              {:else}
              <div class="file" data-cache-message-id={file.id}>
                {#if sound}
                  {@const total = player?.duration || file.duration}
                  {@const progress = total > 0 ? Math.min(1, (player?.position ?? 0) / total) : 0}
                  {#if player?.src && activeAudioId === file.id}
                    <!-- svelte-ignore a11y_media_has_caption -->
                    <audio
                      bind:this={audioEl}
                      src={player.src}
                      autoplay={player.playing}
                      use:trackAudioMount={file.id}
                      ontimeupdate={(e) => {
                        const el = e.currentTarget;
                        if (audioEl === el && activeAudioId === file.id && audio[file.id]) {
                          audio[file.id].position = el.currentTime;
                        }
                      }}
                      onloadedmetadata={(e) => {
                        const el = e.currentTarget;
                        if (audioEl === el && activeAudioId === file.id && audio[file.id]) {
                          audio[file.id].duration = el.duration || file.duration;
                          el.playbackRate = playbackRate;
                          // Restore the position lost when this player was
                          // unmounted by another message taking over.
                          if (el.currentTime === 0) el.currentTime = player.position;
                        }
                      }}
                      onplay={(e) => {
                        e.currentTarget.playbackRate = playbackRate;
                        if (audio[file.id]) audio[file.id].playing = true;
                      }}
                      onpause={(e) => {
                        const el = e.currentTarget;
                        if (el.isConnected && audioEl === el && activeAudioId === file.id && audio[file.id]) {
                          audio[file.id].playing = false;
                        }
                      }}
                      onended={() => {
                        if (audio[file.id]) { audio[file.id].playing = false; audio[file.id].position = 0; }
                        if (audioEl) audioEl.currentTime = 0;
                      }}
                    ></audio>
                  {/if}
                  <button
                    class="voice-play"
                    aria-label={player?.playing ? "Пауза" : "Воспроизвести"}
                    disabled={player?.loading}
                    onclick={() => toggleSound(file)}
                  >
                    {#if player?.loading}
                      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                        <circle class="spin" cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="30 60" />
                      </svg>
                    {:else if player?.playing}
                      <Icon name="pause" size={15} tone="solid" />
                    {:else}
                      <Icon name="play" size={15} tone="solid" />
                    {/if}
                  </button>
                  <div class="voice-main">
                    <div class="voice-track">
                      <span class="voice-fill" style:width="{progress * 100}%"></span>
                      <input
                        class="voice-seek"
                        type="range"
                        min="0"
                        max={Math.max(1, total)}
                        step="0.05"
                        value={player?.position ?? 0}
                        disabled={total <= 0}
                        aria-label="Перемотка"
                        oninput={(e) => seekSound(file, Number(e.currentTarget.value))}
                      />
                    </div>
                    <span class="voice-time">
                      {#if player?.error}{player.error}
                      {:else}{formatDuration(player?.position ?? 0)} / {formatDuration(total)}{/if}
                    </span>
                  </div>
                {:else}
                <button
                  class="file-icon"
                  disabled={(!file.playable && !savable && !preserved) || player?.loading || saving?.busy}
                  onclick={() =>
                    sound ? play(file) : opensPreserved || file.playable ? view(file, "") : save(file)}
                  aria-label={sound
                    ? "Воспроизвести"
                    : opensPreserved
                      ? "Открыть сохранённое медиа"
                      : file.playable
                        ? "Воспроизвести"
                        : saving?.path
                          ? "Показать в папке"
                          : savable
                            ? "Сохранить в «Загрузки»"
                            : "Файл"}
                >
                  {#if file.playable || (opensPreserved && (file.kind === "video" || file.kind === "gif" || file.kind === "round"))}
                    <Icon name="play" size={15} tone="solid" />
                  {:else if opensPreserved}
                    <Icon name="expand" size={15} tone="solid" />
                  {:else if saving?.path}
                    <Icon name="folder" size={15} tone="solid" />
                  {:else if saving?.busy}
                    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                      <circle class="spin" cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="30 60" />
                    </svg>
                  {:else}
                    <Icon name="save" size={15} tone="solid" />
                  {/if}
                </button>
                <span class="file-body">
                  <span class="file-name">{file.fileName || kindLabel(file.kind)}</span>
                  <span class="file-size">
                    {#if player?.loading}
                      Загрузка…
                    {:else if player?.error}
                      {player.error}
                    {:else if saving?.busy}
                      Сохранение…
                    {:else if saving?.error}
                      {saving.error}
                    {:else if saving?.path}
                      <button class="link small" onclick={() => reveal(saving.path)}>
                        Сохранено · показать в папке
                      </button>
                    {:else}
                      {file.duration > 0 ? `${formatDuration(file.duration)} · ` : ""}{file.fileName
                        ? `${kindLabel(file.kind)} · `
                        : ""}{file.fileSize > 0 ? formatFileSize(file.fileSize) : ""}
                    {/if}
                  </span>
                </span>
                {/if}
                {@render transcriptBtn(file)}
              </div>
              {#if prefs.inlineTextPreview && !file.deleted && isTextPreviewableFile(file.fileName, file.fileSize)}
                <TextFilePreview
                  peerId={peerId}
                  messageId={file.id}
                  slot={accountSlot}
                  fileName={file.fileName}
                />
              {/if}
              {/if}
            {/each}

            {@render transcriptCards(renderParts)}

            {#if ((item.text || richBody) && !invertText) || files.length > 0 || pictures.length === 0 || reacts.length > 0 || renderParts.some((p) => p.web)}
              <div class="body">
                {#if !invertText}
                  {#each renderParts.filter((part) => part.text || part.richContent?.partial || part.richContent?.blocks.length) as textPart, captionIndex (textPart.id)}
                    {#if textPart.richContent?.partial || textPart.richContent?.blocks.length}
                      {@render renderRichContent(textPart)}
                    {:else if !textPart.deleted && textPart.entities.length === 0 && textPart.text.startsWith("kyus-") && parseP2pEnvelope(textPart.text)}
                      {@const p2pEnv = parseP2pEnvelope(textPart.text)!}
                      <P2pSealedMessage
                        slot={accountSlot}
                        {peerId}
                        envelope={p2pEnv}
                        outgoing={textPart.outgoing}
                        onreplykey={(offer) => sendTextPayload(offer, null, null, undefined, { raw: true }).then(() => undefined)}
                      />
                    {:else}<span class="text">{#if captionIndex > 0}{"\n"}{/if}{#if liveStreamIds.has(textPart.id) && textPart.entities.length === 0}<NeuralText
                          text={textPart.text}
                          config={prefs.neuralTyping}
                          onComplete={() => {
                            const nextSet = new Set(liveStreamIds);
                            nextSet.delete(textPart.id);
                            liveStreamIds = nextSet;
                          }}
                        />{:else}<RichText
                          text={textPart.text}
                          entities={textPart.entities}
                          onlink={openLink}
                          oncopyurl={copyLink}
                          onmention={(username) => onopenchat({ username })}
                          onmentionid={(id) => onopenchat({ id })}
                        />{/if}</span
                    >{/if}{/each}
                  {#if itemTranslation(renderParts, item.first.id)}
                    {@const tr = itemTranslation(renderParts, item.first.id)!}
                    <div class="translation-box">
                      <span class="tr-meta">Перевод ({tr.provider} → {tr.targetLang})</span>
                      <RichText
                        text={tr.text}
                        entities={tr.entities}
                        onlink={openLink}
                        oncopyurl={copyLink}
                        onmention={(username) => onopenchat({ username })}
                        onmentionid={(id) => onopenchat({ id })}
                      />
                    </div>
                  {/if}
                {/if}{#if !item.text && !richBody && files.length === 0 && pictures.length === 0 && !renderParts.some((p) => p.web)}<span
                    class="text muted-kind">{kindLabel(message.kind) ?? "Сообщение без текста"}</span
                  >{/if}{#if renderParts.find((part) => part.web)?.web}{@const web = renderParts.find((part) => part.web)!.web!}<button
                    class="web"
                    onclick={() => void openLink({ href: web.url, label: web.title || web.site || web.url })}
                    >{#if web.site}<span class="web-site">{web.site}</span>{/if}{#if web.title}<span class="web-title"
                        >{web.title}</span
                      >{/if}{#if web.description}<span class="web-desc">{web.description}</span>{/if}</button
                  >{/if}{#if reacts.length > 0}
                  <div class="foot">
                    <div class="reactions">
                      {@render reactionPills(reacts, agg.targetByEmoji, message)}
                    </div>
                    <span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral)}</span>
                  </div>
                {:else}<span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral)}</span>{/if}
              </div>
            {:else}
              <span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral)}</span>
            {/if}

            {#if dialog.kind === "channel" && message.comments}
              <button
                type="button"
                class="comments-btn"
                use:squish={{ dragPull: true, scale: 0.93 }}
                onclick={(event) => {
                  event.stopPropagation();
                  commentsPost = message;
                }}
              >
                <span class="comments-main">
                  <Icon name="chat" size={14} class="comments-icon" />
                  <span>{commentsLabel(message.repliesCount)}</span>
                </span>
                <Icon name="chevron-right" size={14} class="comments-chevron" />
              </button>
            {/if}
            {#if radarMatch}
              <div class="radar-badges">
                <span class="radar-badge" title="Совпадение по пинг-слову">Пинг: {radarMatch}</span>
              </div>
            {/if}
            {#if pluginDec?.badges?.length}
              <div class="plugin-badges">
                {#each pluginDec.badges as pBadge, pbIdx (pbIdx)}
                  <span class="plugin-badge" data-tone={pBadge.tone ?? "muted"}>{pBadge.label}</span>
                {/each}
              </div>
            {/if}
            {@render spamControls(item)}
          </div>
        {/if}
        {#if item.first.inlineKeyboard?.length}
          <div class="inline-kb-wrap" class:out={item.out}>
            <InlineKeyboard
              rows={item.first.inlineKeyboard}
              busyKey={inlineBusyKey?.startsWith(`${item.first.id}:`)
                ? inlineBusyKey.slice(`${item.first.id}:`.length)
                : null}
              onpress={(btn, key) => void pressInlineButton(item.first, btn, key)}
            />
          </div>
        {/if}
            </div>
          {/snippet}
          {#if showAvatarColumn && !item.out}
            <div class="msg-in-wrap" class:joined={item.joined}>
              {@render rowAvatar(item, message)}
              {@render bubbleBody()}
            </div>
          {:else}
            {@render bubbleBody()}
          {/if}
          {/if}
        {/if}
        </div>
      {/each}
      <div style:height="{windowed.bottomPad}px" aria-hidden="true"></div>

      {#if messages.length === 0}
        <p class="note">{loading ? "Загрузка сообщений…" : "Сообщений нет"}</p>
      {/if}
      </div>
    </div>

    {#if (dialog?.unreadReactions ?? 0) > 0}
      <button
        type="button"
        class="to-reactions glass-surface"
        class:with-bottom={!atBottom || pinReturn !== null}
        use:liquidGlass={{ tier: "orb", radius: 22 }}
        use:squish={{ scale: 0.9 }}
        onclick={scrollToUnreadReaction}
        aria-label="Непрочитанные реакции"
      >
        <Icon name="heart" size={18} filled />
        {#key dialog.unreadReactions}
          <span class="badge">{formatCount(dialog.unreadReactions)}</span>
        {/key}
      </button>
    {/if}

    {#if !atBottom || pinReturn}
      <button
        class="to-bottom"
        onclick={navigateDown}
        aria-label={pinReturn ? "Вернуться к месту чтения" : "К последним сообщениям"}
        title={pinReturn ? "Вернуться к месту чтения" : undefined}
      >
        <span
          class="orb-surface glass-surface"
          use:liquidGlass={{ tier: "orb", radius: 24 }}
          use:squish={{ scale: 0.9, dragPull: true }}
        >
          <span class="orb-chevron" aria-hidden="true">
            <Icon name="arrow-down" size={20} strokeWidth={2} />
          </span>
        </span>
        {#if unseen > 0}
          {#key unseen}
            <span class="badge">{formatCount(unseen)}</span>
          {/key}
        {/if}
      </button>
    {/if}
  </div>

  {#if prefs.chatTimelineScrubber}
    <ChatTimelineScrubber
      {items}
      scrollRatio={timelineRatio}
      visible={timelineVisible}
      pinnedId={pinned?.id ?? null}
      localPinIds={localPinnedIds}
      onscrub={scrubToItemIndex}
      onbottom={() => void scrollToBottom()}
    />
  {/if}

  <div class="chat-bottom-chrome" bind:this={bottomChromeEl}>
    <EphemeralChatOverlay slot={accountSlot} {peerId} {topicId} hideBlocked={appSettings?.hideBlockedMessages ?? false} />
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}

    {#if editing || replyTo}
      {@const target = (editing ?? replyTo)!}
      <div class="compose-bar glass-surface">
        <span class="cb-accent" aria-hidden="true"></span>
        <div class="cb-body">
          <span class="cb-title">{editing ? "Редактирование" : `Ответ: ${senderOf(target)}`}</span>
          <span class="cb-text">{snippet(target)}</span>
        </div>
        <button class="cb-x" onclick={cancelCompose} aria-label="Отменить"><Icon name="close" size={14} /></button>
      </div>
    {/if}

    {#if outgoingQueue.length > 0}
      <section class="outgoing-queue" aria-label="Очередь отправки">
        {#each outgoingQueue as entry (entry.id)}
          {@const status = entry.sending ? "Отправляется" : entry.error
            ? describeError({ code: entry.error, message: entry.error }) : "Ожидает отправки"}
          <div class="failed-job glass-surface" class:queue-error={entry.error !== null}>
            <span class="failed-name" title={entry.label}>{entry.label}</span>
            <span class="failed-error" role="status" title={status}>{status}</span>
            <span class="outgoing-actions">
              {#if entry.error}
                <button class="ghost" disabled={queueAction !== null || entry.sending}
                  onclick={() => void changeOutgoingQueue(entry, false)}>Повторить</button>
              {/if}
              <button class="ghost" aria-label="Отменить отправку" title="Отменить отправку"
                disabled={queueAction !== null || entry.sending}
                onclick={() => void changeOutgoingQueue(entry, true)}><Icon name="close" size={14} /></button>
            </span>
          </div>
        {/each}
      </section>
    {/if}

    {#each failedOutgoing as failure (failure.id)}
      <div class="failed-job glass-surface" role="alert">
        <span class="failed-name">Не отправлено: {outgoingLabel(failure.payload)}</span>
        <span class="failed-error">{failure.error}</span>
        <button class="ghost" disabled={retrying[failure.id]} onclick={() => retryOutgoing(failure)}>
          {retrying[failure.id] ? "Повтор…" : "Повторить"}
        </button>
      </div>
    {/each}

    {#each uploads as upload (upload.token)}
      <div class="upload glass-surface">
        <span class="up-name">Отправка: {upload.name}</span>
        <span class="up-bar"><span style:transform="scaleX({upload.size > 0 ? Math.min(1, upload.done / upload.size) : 0})"></span></span>
        <span class="up-pct">{upload.size > 0 ? Math.min(100, Math.floor((upload.done / upload.size) * 100)) : 0}%</span>
      </div>
    {/each}

    {#if undoSendJob}
      <UndoSendBar
        mode={undoSendJob.mode}
        remainingMs={undoSendJob.remainingMs}
        totalMs={undoSendJob.totalMs}
        previewText={undoSendJob.text}
        onsendnow={() => void flushUndoSendNow()}
        oncancel={() => void cancelUndoSend()}
      />
    {/if}

    {#if dialog.kind === "channel" && channelStatus && !channelStatus.joined && channelStatus.isPublic && prefs.localChannelsJoinButton}
      <div class="local-channel-bar glass-surface">
        <button
          type="button"
          class="lc-join"
          disabled={channelJoinBusy}
          onclick={async () => {
            channelJoinBusy = true;
            try {
              channelStatus = await api.joinChannel(peerId, accountSlot);
              showToast("Вы подписались на канал");
            } catch (err) {
              error = describeError(err);
            } finally {
              channelJoinBusy = false;
            }
          }}
        >{channelJoinBusy ? "Подписка…" : "Подписаться"}</button>
        <span class="lc-sep" aria-hidden="true"></span>
        <button
          type="button"
          class="lc-local"
          class:active={channelStatus.isLocal}
          disabled={localChannelBusy || !channelStatus.username}
          onclick={async () => {
            if (!channelStatus?.username) return;
            localChannelBusy = true;
            try {
              if (channelStatus.isLocal) {
                await api.removeLocalChannel(peerId, accountSlot);
                channelStatus = { ...channelStatus, isLocal: false };
                showToast("Удалено из локальных каналов");
              } else {
                await api.addLocalChannel(channelStatus.username, accountSlot);
                channelStatus = { ...channelStatus, isLocal: true };
                showToast("Добавлено в локальные каналы");
              }
            } catch (err) {
              error = describeError(err);
            } finally {
              localChannelBusy = false;
            }
          }}
        >{#if channelStatus.isLocal}<Icon name="check-circle" size={14} /> {/if}Локально</button>
      </div>
    {/if}

    {#if showAllMentionSuggest && !forumTopic?.closed}
      <button
        type="button"
        class="mention-suggest glass-surface"
        onclick={() => void completeAllMention()}
      >
        <span class="ms-tag">@all</span>
        <span class="ms-desc">Упомянуть всех участников</span>
      </button>
    {/if}

    {#if forumTopic?.closed}
      <p class="error">Тема закрыта</p>
    {:else if recording}
      {#if VoiceRecorderLazy.current}
        {@const VoiceRecorder = VoiceRecorderLazy.current}
        <VoiceRecorder
          noiseSuppression={appSettings?.voiceNoiseSuppression ?? true}
          echoCancellation={appSettings?.voiceEchoCancellation ?? true}
          autoGainControl={appSettings?.voiceAutoGain ?? true}
          onsend={sendVoice}
          oncancel={() => (recording = false)}
        />
      {/if}
    {:else}
    {#if composerHasSelection}
      <div
        class="format-bar glass-surface"
        role="toolbar"
        aria-label="Форматирование текста"
        bind:this={formatBarEl}
        use:liquidGlass={{ radius: 16, tier: "capsule", chromatic: true }}
      >
        <button
          type="button"
          class="fb-btn"
          aria-label="Жирный"
          title="Жирный (Ctrl+B)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("**")}
        ><Icon name="bold" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Курсив"
          title="Курсив (Ctrl+I)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("__")}
        ><Icon name="italic" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Подчёркнутый"
          title="Подчёркнутый (Ctrl+U)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("++")}
        ><Icon name="underline" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Зачёркнутый"
          title="Зачёркнутый (Ctrl+Shift+X)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("~~")}
        ><Icon name="strike" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Моноширинный"
          title="Моноширинный (Ctrl+Shift+M)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("`")}
        ><Icon name="code" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Скрытый"
          title="Скрытый (Ctrl+Shift+P)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void wrapSelection("||")}
        ><Icon name="spoiler" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Цитата"
          title="Цитата"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => void quoteSelection()}
        ><Icon name="quote" size={14} /></button>
        <button
          type="button"
          class="fb-btn"
          aria-label="Добавить ссылку"
          title="Добавить ссылку (Ctrl+K)"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onmousedown={(e) => e.preventDefault()}
          onclick={() => openLinkModal()}
        ><Icon name="link" size={14} /></button>
      </div>
    {/if}
    {#if inlineMathHint}
      <button
        type="button"
        class="mention-suggest glass-surface inline-math-pill"
        onmousedown={(e) => e.preventDefault()}
        onclick={() => applyInlineMath("")}
      >
        <span class="ms-tag">= {inlineMathHint.value}</span>
        <span class="ms-desc">{inlineMathHint.expr} (Tab или пробел)</span>
      </button>
    {/if}
    <footer class:has-bar={editing || replyTo}>
      {#if p2pMenuOpen && dialog.kind === "user" && !editing}
        {@const paired = hasPeerKey(accountSlot, peerId)}
        <div class="p2p-popover glass-surface" role="region" aria-label="P2P шифрование">
          <div class="p2p-pop-row">
            <span class="p2p-pop-status">{paired ? "P2P-ключ активен" : "Ключ не обменян"}</span>
            <button type="button" class="p2p-pop-btn" disabled={p2pBusy} onclick={() => void sendP2pKeyOffer()}>
              Отправить ключ
            </button>
          </div>
          <div class="p2p-pop-actions">
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !paired || !draft.trim()}
              onclick={() => void sendP2pSealed("ink")}
            >Невидимые чернила</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !paired || !draft.trim()}
              onclick={() => void sendP2pSealed("capsule", 60)}
            >Капсула 1м</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !paired || !draft.trim()}
              onclick={() => void sendP2pSealed("capsule", 3600)}
            >1ч</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !paired || !draft.trim()}
              onclick={() => void sendP2pSealed("capsule", 86400)}
            >24ч</button>
          </div>
        </div>
      {/if}
      <div class="composer-pill glass-surface" use:liquidGlass={{ radius: 24, tier: "bar" }}>
        <button
          class="attach"
          use:squish={{ dragPull: true, scale: 0.93, disabled: !!editing }}
          onclick={(e) => {
            if (!e.shiftKey && prefs.photoPickerPlus && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
              photoPickerOpen = true;
            } else {
              fileInput?.click();
            }
          }}
          oncontextmenu={(e) => {
            if (editing) {
              e.preventDefault();
              return;
            }
            openMenu(
              e,
              [
                { label: "Прикрепить файл", action: () => fileInput?.click() },
                { label: "Создать опрос", action: () => (pollModalOpen = true) },
              ],
              null,
              menuOwner,
            );
          }}
          aria-label="Прикрепить файл"
          disabled={!!editing}
        >
          <Icon name="attach" size={22} strokeWidth={1.8} />
        </button>
        <input
          bind:this={fileInput}
          class="file-input"
          type="file"
          multiple
          onchange={(event) => {
            const target = event.currentTarget as HTMLInputElement;
            pick(target.files);
            target.value = "";
          }}
        />
        <button
          class="attach"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onpointerenter={() => void EmojiPickerLazy.load()}
          onclick={() => {
            p2pMenuOpen = false;
            emojiOpen = !emojiOpen;
          }}
          aria-label="Эмодзи"
        >
          <Icon name="smile" size={22} strokeWidth={1.8} />
        </button>
        {#if dialog.kind === "user" && !editing}
          <button
            type="button"
            class="attach"
            use:squish={{ dragPull: true, scale: 0.93 }}
            onclick={() => {
              emojiOpen = false;
              p2pMenuOpen = !p2pMenuOpen;
            }}
            aria-label="P2P чернила и капсула времени"
            aria-expanded={p2pMenuOpen}
            title="P2P чернила и капсула времени"
          >
            <Icon name="shield" size={20} strokeWidth={1.8} />
          </button>
        {/if}
        <textarea
          oninput={() => {
            announceTyping();
            syncComposerSelection();
          }}
          onselect={syncComposerSelection}
          onmouseup={syncComposerSelection}
          onkeyup={syncComposerSelection}
          onfocus={syncComposerSelection}
          onblur={handleComposerBlur}
          {onpaste}
          oncontextmenu={composerMenu}
          bind:this={input}
          bind:value={draft}
          {onkeydown}
          rows="1"
          placeholder="Сообщение"
          maxlength="4096"
        ></textarea>
        {#if draft.length > 0}
          <span
            class="composer-counter"
            class:near={draft.length >= 3500}
            class:danger={draft.length >= 3950}
            aria-hidden="true"
          >{draft.length}/4096</span>
        {/if}
      </div>
      <button
        class="send glass-surface"
        class:send-active={sendMode}
        use:liquidGlass={{ radius: 24, tier: "orb", chromatic: true }}
        use:squish={{ dragPull: true }}
        disabled={sendMode && (sending || p2pBusy || draft.trim().length === 0)}
        onclick={() => {
          if (sendMode) void send();
          else recording = true;
        }}
        oncontextmenu={(event) => {
          if (!sendMode || editing || p2pBusy || draft.trim().length === 0) return;
          const sendItems: MenuItem[] = [
            { label: "Форматированное сообщение…", icon: "edit", action: () => { richEditorOpen = true; } },
            { label: "Отправить без звука", action: () => void send({ silent: true }) },
            {
              label: "Отложить отправку…",
              action: () => {
                scheduleInput = toLocalDateTimeInput(Date.now() + 15 * 60_000);
                scheduleOpen = true;
              },
            },
          ];
          if (dialog.kind === "channel") {
            sendItems.push({
              label: "Отложить на макс. срок (1 год)",
              action: () => void send({ scheduleDate: Math.floor(Date.now() / 1000) + 364 * 86400 }),
            });
          }
          openMenu(event, sendItems, null, menuOwner);
        }}
        aria-label={sendMode ? "Отправить" : "Записать голосовое"}
      >
        <span class="send-ico mic" class:hidden={sendMode} aria-hidden="true">
          <Icon name="mic" size={20} strokeWidth={1.9} filled />
        </span>
        <span class="send-ico plane" class:hidden={!sendMode} aria-hidden="true">
          <Icon name="send" size={20} strokeWidth={1.9} filled tone="solid" />
        </span>
      </button>
    </footer>
    {/if}
  </div>

  {#if emojiOpen && EmojiPickerLazy.current}
    {@const EmojiPicker = EmojiPickerLazy.current}
    <EmojiPicker
      slot={accountSlot}
      onpick={insertEmoji}
      onpicksticker={(docId) => void sendPickerDocument(docId, "стикер")}
      onpickgif={(docId) => void sendPickerDocument(docId, "GIF")}
      onclose={() => (emojiOpen = false)}
    />
  {/if}
</div>

{#if photoPickerOpen && PhotoPickerModalLazy.current}
  {@const PhotoPickerModal = PhotoPickerModalLazy.current}
  <PhotoPickerModal
    onpick={(selected) => {
      photoPickerOpen = false;
      picked = [...(picked ?? []), ...selected];
    }}
    onbrowse={() => {
      photoPickerOpen = false;
      fileInput?.click();
    }}
    onclose={() => (photoPickerOpen = false)}
  />
{/if}

{#if picked && SendFilesLazy.current}
  {@const SendFiles = SendFilesLazy.current}
  <SendFiles
    files={picked}
    initialCaption={pickedCaption}
    onsend={sendFiles}
    onadd={() => fileInput?.click()}
    onpick={pick}
    onremove={(index) => {
      const rest = (picked ?? []).filter((_, at) => at !== index);
      picked = rest.length > 0 ? rest : null;
      if (!picked) pickedCaption = "";
    }}
    onclose={() => {
      picked = null;
      pickedCaption = "";
    }}
  />
{/if}

{#if confirmDel}
  <Confirm
    title={confirmDel.ids.length > 1 ? `Удалить ${confirmDel.ids.length} сообщ.?` : "Удалить сообщение?"}
    checkbox={confirmDel.checkbox}
    secondCheckbox={confirmDel.secondCheckbox}
    secondChecked={confirmDel.secondChecked}
    confirmLabel="Удалить"
    onconfirm={doDelete}
    oncancel={() => (confirmDel = null)}
  />
{/if}

{#if confirmSpamExpand}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="spam-confirm-backdrop"
    role="presentation"
    onclick={() => (confirmSpamExpand = null)}
  ></div>
  <div
    class="spam-confirm-pop glass-surface"
    role="dialog"
    aria-modal="false"
    aria-label={confirmSpamExpand.isSticker
      ? `Раскрыть ${confirmSpamExpand.count} стикеров?`
      : `Раскрыть ${confirmSpamExpand.count} сообщений?`}
    style:left="{confirmSpamExpand.x}px"
    style:top="{confirmSpamExpand.y}px"
    tabindex="-1"
    onkeydown={(e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        confirmSpamExpand = null;
      }
    }}
  >
    <p class="spam-pop-title">
      {confirmSpamExpand.isSticker
        ? `Раскрыть ${confirmSpamExpand.count} стикеров?`
        : `Раскрыть ${confirmSpamExpand.count} сообщений?`}
    </p>
    <div class="spam-pop-actions">
      <button type="button" class="spam-pop-cancel" onclick={() => (confirmSpamExpand = null)}>
        Отмена
      </button>
      <button
        type="button"
        class="spam-pop-confirm"
        onclick={() => {
          toggleSpamExpand(confirmSpamExpand!.key);
          confirmSpamExpand = null;
        }}
      >
        Раскрыть
      </button>
    </div>
  </div>
{/if}

{#if confirmBurn}
  <Confirm
    title={confirmBurn.ids.length > 1 ? `Сжечь ${confirmBurn.ids.length} сообщ.?` : "Сжечь сообщение?"}
    text={(saveTtl ? "Медиа сохранится локально перед уничтожением." : "Медиа будет уничтожено безвозвратно.") +
      (burnSendsReceipt ? " Будет отправлено прочтение — оно запускает таймер уничтожения." : "")}
    checkbox=""
    confirmLabel="Сжечь"
    onconfirm={doBurn}
    oncancel={() => (confirmBurn = null)}
  />
{/if}

{#if confirmEdit}
  <Confirm
    title="Изменить сообщение?"
    text={editLossText}
    confirmLabel="Изменить"
    onconfirm={() => {
      const target = confirmEdit;
      confirmEdit = null;
      if (target) beginEdit(target);
    }}
    oncancel={() => (confirmEdit = null)}
  />
{/if}

{#if pendingMediaConfirm}
  <Confirm
    title={pendingMediaConfirm.kind === "sticker" ? "Отправить стикер?" : "Отправить GIF?"}
    text="Подтвердите отправку выбранного медиафайла в чат."
    confirmLabel="Отправить"
    tone="primary"
    onconfirm={() => {
      const job = pendingMediaConfirm;
      pendingMediaConfirm = null;
      if (job) void sendFiles(job.files, job.caption, job.asPhoto, true);
    }}
    oncancel={() => {
      const job = pendingMediaConfirm;
      pendingMediaConfirm = null;
      if (job) {
        picked = job.files;
        pickedCaption = job.caption;
      }
    }}
  />
{/if}

{#if adminConfirm}
  <Confirm
    title={adminConfirm.kind === "ban" ? `Забанить ${adminConfirm.label}?` : `Удалить все сообщения ${adminConfirm.label}?`}
    text={adminConfirm.kind === "ban"
      ? "Участник будет навсегда исключён и заблокирован в группе."
      : "Все сообщения этого участника в супергруппе будут удалены без возможности отмены."}
    confirmLabel={adminConfirm.kind === "ban" ? "Забанить" : "Удалить"}
    tone="danger"
    onconfirm={() => {
      const job = adminConfirm;
      adminConfirm = null;
      if (job) void runMemberAdminAction(job.kind, job.userId, job.label);
    }}
    oncancel={() => (adminConfirm = null)}
  />
{/if}

{#if revisionsOverlay}
  <div
    class="revisions"
    role="dialog"
    aria-modal="true"
    aria-label="История правок"
    tabindex="-1"
    onkeydown={(e) => trapChatModalTab(e, revisionsBoxEl)}
  >
    <button class="revisions-backdrop" tabindex="-1" aria-label="Закрыть" onclick={closeRevisions}></button>
    <div
      class="revisions-box glass-panel-static"
      tabindex="-1"
      bind:this={revisionsBoxEl}
      use:floatingWindow={{ key: "revisions", minWidth: 340, minHeight: 240 }}
    >
      <header class="revisions-head" data-window-drag>
        <h2>История правок</h2>
        <button type="button" class="sheet-close-btn" onclick={closeRevisions} aria-label="Закрыть">
          <Icon name="close" size={16} />
        </button>
      </header>
      {#if revisionsOverlay.loading}
        <p class="revisions-note">Загрузка…</p>
      {:else if revisionsOverlay.error}
        <p class="revisions-note error">{revisionsOverlay.error}</p>
      {:else if revisionsOverlay.items.length === 0}
        <p class="revisions-note">Сохранённых версий нет. Правки, сделанные до того, как сообщение попало в локальный кэш, не сохраняются — новые правки появятся здесь.</p>
      {:else}
        <div class="revisions-list">
          {#each revisionsOverlay.items as revision, index (index)}
            <div class="revision">
              <span class="revision-date">{formatDay(revision.savedAt)} · {formatTime(revision.savedAt)}</span>
              <span class="revision-text"
                ><RichText
                  text={revision.text}
                  entities={revision.entities}
                  onlink={openLink}
                  onmention={(username) => onopenchat({ username })}
                  onmentionid={(id) => onopenchat({ id })}
                /></span
              >
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>
{/if}

{#if messageInfo}
  {@const infoMsg = messageInfo.message}
  <div
    class="revisions"
    role="dialog"
    aria-modal="true"
    aria-label="Информация о сообщении"
    tabindex="-1"
    onkeydown={(e) => trapChatModalTab(e, messageInfoBoxEl)}
  >
    <button
      class="revisions-backdrop"
      tabindex="-1"
      aria-label="Закрыть"
      onclick={() => {
        closeMessageInfo();
        const ret = chatModalInvoker;
        chatModalInvoker = null;
        if (ret?.isConnected) void tick().then(() => ret.focus());
      }}
    ></button>
    <div
      class="revisions-box glass-panel-static"
      tabindex="-1"
      bind:this={messageInfoBoxEl}
      use:floatingWindow={{ key: "message-info", minWidth: 340, minHeight: 280 }}
    >
      <header class="revisions-head" data-window-drag>
        <h2>Информация</h2>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={() => {
            closeMessageInfo();
            const ret = chatModalInvoker;
            chatModalInvoker = null;
            if (ret?.isConnected) void tick().then(() => ret.focus());
          }}
        >
          <Icon name="close" size={16} />
        </button>
      </header>
      <div class="msg-info">
        <div class="msg-info-row">
          <span>Отправитель</span>
          <button
            type="button"
            class="msg-info-copy"
            title="Нажмите, чтобы скопировать"
            onclick={(e) => void copyToClipboard(infoMsg.senderName || (infoMsg.outgoing ? "Вы" : "—"), "Отправитель скопирован", { x: e.clientX, y: e.clientY })}
          ><b>{sanitizeDisplayLabel(infoMsg.senderName) || (infoMsg.outgoing ? "Вы" : "—")}</b></button>
        </div>
        <div class="msg-info-row"><span>Отправлено</span><b>{formatDay(infoMsg.date)} · {formatTime(infoMsg.date)}</b></div>
        <div class="msg-info-row"><span>Изменено</span><b>{infoMsg.edited ? "да" : "нет"}</b></div>
        <div class="msg-info-row">
          <span>ID</span>
          <button
            type="button"
            class="msg-info-copy"
            title="Нажмите, чтобы скопировать ID"
            onclick={(e) => void copyToClipboard(String(infoMsg.id), "ID скопирован", { x: e.clientX, y: e.clientY })}
          ><b>{infoMsg.id}</b></button>
        </div>
        <div class="msg-info-row"><span>Тип</span><b>{kindLabel(infoMsg.kind) ?? "Текст"}</b></div>
        {#if infoMsg.fwdName}
          <div class="msg-info-row"><span>Переслано от</span><b>{sanitizeDisplayLabel(infoMsg.fwdName)}</b></div>
        {/if}
        {#if infoMsg.fwdDate && infoMsg.fwdDate > 0}
          <div class="msg-info-row"><span>Дата оригинала</span><b>{formatDay(infoMsg.fwdDate)} · {formatTime(infoMsg.fwdDate)}</b></div>
        {/if}
        {#if infoMsg.forwards && infoMsg.forwards > 0}
          <div class="msg-info-row"><span>Пересылки</span><b>{formatCount(infoMsg.forwards)}</b></div>
        {/if}
        {#if infoMsg.deletedAt && infoMsg.deletedAt > 0}
          <div class="msg-info-row"><span>{DELETED_AT_LABEL}</span><b>{formatDay(infoMsg.deletedAt)} · {formatTime(infoMsg.deletedAt)}</b></div>
        {/if}
        {#if infoMsg.poll}
          <div class="msg-info-row">
            <span>Опрос</span>
            <b>{infoMsg.poll.quiz ? "Викторина" : "Опрос"}{infoMsg.poll.closed ? " · завершён" : ""} · вариантов: {infoMsg.poll.answers.length} · голосов: {formatCount(infoMsg.poll.totalVoters)}</b>
          </div>
        {/if}
        {#if infoMsg.outgoing && dialog.kind === "user"}
          <div class="msg-info-row">
            <span>Статус прочтения</span>
            <b>
              {#if messageInfo.readAt != null}
                Прочитано {formatDay(messageInfo.readAt)} · {formatTime(messageInfo.readAt)}
              {:else if infoMsg.id <= Math.max(dialog.readOutbox, readBox)}
                Прочитано
              {:else if messageInfo.lastSeen?.kind === "online"}
                Не прочитано (сейчас в сети)
              {:else if messageInfo.lastSeen && messageInfo.lastSeen.at > infoMsg.date}
                Не прочитано (хотя был(а) в сети в {formatTime(messageInfo.lastSeen.at)})
              {:else}
                Не прочитано
              {/if}
            </b>
          </div>
        {/if}
        {#if messageInfo.loadingExtra}
          <div class="msg-info-loading">Загрузка сведений…</div>
        {/if}
        {#if infoMsg.fileName || infoMsg.imageW > 0 || infoMsg.fileSize > 0 || infoMsg.duration > 0 || infoMsg.mediaPath}
          <div class="msg-info-section">
            <div class="msg-info-title">Медиа</div>
            {#if infoMsg.fileName}
              <div class="msg-info-row">
                <span>Файл</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Нажмите, чтобы скопировать имя файла"
                  onclick={(e) => void copyToClipboard(infoMsg.fileName, "Имя файла скопировано", { x: e.clientX, y: e.clientY })}
                ><b>{infoMsg.fileName}</b></button>
              </div>
            {/if}
            {#if infoMsg.imageW > 0 && infoMsg.imageH > 0}
              <div class="msg-info-row"><span>Разрешение</span><b>{infoMsg.imageW} × {infoMsg.imageH}</b></div>
            {/if}
            {#if infoMsg.fileSize > 0}
              <div class="msg-info-row"><span>Размер</span><b>{formatFileSize(infoMsg.fileSize)}</b></div>
            {/if}
            {#if infoMsg.duration > 0}
              <div class="msg-info-row"><span>Длительность</span><b>{formatDuration(infoMsg.duration)}</b></div>
            {/if}
            {#if infoMsg.mediaPath}
              <div class="msg-info-row">
                <span>Сохранено локально</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Нажмите, чтобы скопировать путь"
                  onclick={(e) => {
                    if (infoMsg.mediaPath) {
                      void copyToClipboard(infoMsg.mediaPath, "Путь скопирован", { x: e.clientX, y: e.clientY });
                    }
                  }}
                ><b>{infoMsg.mediaPath}</b></button>
              </div>
            {/if}
          </div>
        {/if}
        {#if infoMsg.outgoing && dialog.kind === "group" && messageInfo.participants.length > 0}
          <div class="msg-info-section">
            <div class="msg-info-title">Прочитали ({messageInfo.participants.length})</div>
            {#each messageInfo.participants as p (p.userId)}
              <div class="msg-info-item">
                <span class="msg-info-item-main">
                  <Avatar peerId={p.userId} photoId={p.photoId} title={p.name} size={20} />
                  <span>{p.name}</span>
                </span>
                <span class="msg-info-item-time">{formatDay(p.date)} · {formatTime(p.date)}</span>
              </div>
            {/each}
          </div>
        {/if}
        {#if messageInfo.reactions.length > 0}
          <div class="msg-info-section">
            <div class="msg-info-title">Реакции ({messageInfo.reactions.length})</div>
            {#each messageInfo.reactions as r (`${r.peerId}:${r.emoji}:${r.date}`)}
              <div class="msg-info-item">
                <span class="msg-info-item-main">
                  <span>{#if r.emoji}{r.emoji}{:else}<Icon name="sparkle" size={14} />{/if}</span>
                  <span>{r.name || peerProfile(r.peerId).title}</span>
                </span>
                <span class="msg-info-item-time">{formatTime(r.date)}</span>
              </div>
            {/each}
          </div>
        {/if}
        <div class="msg-info-section">
          <div class="msg-info-actions">
            <button
              type="button"
              class="ghost"
              aria-expanded={messageInfo.techOpen}
              onclick={() => void toggleTechDetails()}
            >
              Технические данные
            </button>
            <button
              type="button"
              class="ghost"
              disabled={messageInfo.exportBusy}
              onclick={(e) => void copyMessageInfoJson(e)}
            >
              {messageInfo.exportBusy ? "Экспорт…" : "Скопировать JSON"}
            </button>
          </div>
          {#if messageInfo.techOpen}
            <div class="tech-details-box">
              {#if messageInfo.techLoading}
                <p class="revisions-note">Загрузка…</p>
              {:else if messageInfo.techError}
                <p class="revisions-note">{messageInfo.techError}</p>
              {:else if messageInfo.techDetails}
                {@const techRows = formatTechnicalDetailRows(messageInfo.techDetails)}
                {#if techRows.length === 0}
                  <p class="revisions-note">Нет дополнительных технических данных</p>
                {:else}
                  {#each techRows as row (row.label)}
                    <div class="msg-info-row"><span>{row.label}</span><b>{row.value}</b></div>
                  {/each}
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

{#if linkModal}
  <div
    class="link-modal modal"
    role="dialog"
    aria-modal="true"
    aria-label="Добавить ссылку"
    tabindex="-1"
    bind:this={linkModalEl}
    onkeydown={(e) => trapChatModalTab(e, linkModalEl)}
  >
    <button
      class="revisions-backdrop"
      tabindex="-1"
      aria-label="Закрыть"
      onclick={() => {
        linkModal = null;
        input?.focus();
      }}
    ></button>
    <div class="link-modal-box glass-panel">
      <div class="revisions-head">
        <h2>Добавить ссылку</h2>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={() => {
            linkModal = null;
            input?.focus();
          }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
      <form
        class="link-modal-form"
        onsubmit={(event) => {
          event.preventDefault();
          void submitLinkModal();
        }}
      >
        <label class="link-modal-field">
          <span>Текст</span>
          <input
            type="text"
            value={linkModal.text}
            oninput={(event) => {
              if (linkModal) linkModal.text = event.currentTarget.value;
            }}
            placeholder="Текст ссылки"
          />
        </label>
        <label class="link-modal-field">
          <span>URL</span>
          <input
            bind:this={linkUrlInput}
            type="text"
            value={linkModal.url}
            oninput={(event) => {
              if (linkModal) {
                linkModal.url = event.currentTarget.value;
                linkModal.error = "";
              }
            }}
            placeholder="https://example.com"
          />
        </label>
        {#if linkModal.error}
          <p class="link-modal-error">{linkModal.error}</p>
        {/if}
        <div class="link-modal-actions">
          <button
            type="button"
            class="ghost"
            onclick={() => {
              linkModal = null;
              input?.focus();
            }}
          >Отмена</button>
          <button type="submit" class="link-modal-submit">Добавить</button>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if richEditorOpen && RichEditorModalLazy.current}
  {@const RichEditorModal = RichEditorModalLazy.current}
  <RichEditorModal
    initial={draft}
    onsend={sendRichDraft}
    onclose={(markdown) => {
      draft = markdown;
      richEditorOpen = false;
      input?.focus();
    }}
  />
{/if}

{#if scheduleOpen && ScheduleSendModalLazy.current}
  {@const ScheduleSendModal = ScheduleSendModalLazy.current}
  <ScheduleSendModal
    initialValue={scheduleInput}
    onschedule={(ts) => {
      scheduleOpen = false;
      void send({ scheduleDate: ts });
    }}
    oninvalid={(msg) => showToast(msg, "error")}
    onclose={() => {
      scheduleOpen = false;
      input?.focus();
    }}
  />
{/if}

{#if pollModalOpen && CreatePollModalLazy.current}
  {@const CreatePollModal = CreatePollModalLazy.current}
  <CreatePollModal
    busy={pollBusy}
    onsubmit={submitPoll}
    onclose={() => (pollModalOpen = false)}
  />
{/if}

{#if viewer && MediaViewerLazy.current}
  {@const MediaViewer = MediaViewerLazy.current}
  <MediaViewer
    {viewer}
    bytes={viewerBytes}
    index={viewerIndex >= 0 ? viewerIndex : undefined}
    total={viewerMedia.length > 0 ? viewerMedia.length : undefined}
    saveState={viewer.message ? saves[viewer.message.id] : undefined}
    canSave={!!viewer.message && SAVABLE.has(viewer.message.kind) && !viewer.message.exportProtected}
    hasPrev={viewerIndex > 0}
    hasNext={viewerIndex >= 0 && viewerIndex < viewerMedia.length - 1}
    onclose={() => (viewer = null)}
    onsave={() => viewer && save(viewer.message)}
    onprev={() => viewerIndex > 0 && view(viewerMedia[viewerIndex - 1], "")}
    onnext={() => viewerIndex >= 0 && viewerIndex < viewerMedia.length - 1 && view(viewerMedia[viewerIndex + 1], "")}
    oncontextmenu={viewerMenu}
  />
{/if}

{#if commentsPost && CommentsPanelLazy.current}
  {@const post = commentsPost}
  {@const threadSlot = accountSlot}
  {@const threadPeer = peerId}
  {@const CommentsPanel = CommentsPanelLazy.current}
  <CommentsPanel
    {post}
    loadThread={async () => {
      const info = await api.getDiscussionMessage(threadPeer, post.id, threadSlot);
      if (destroyed || accountSlot !== threadSlot || peerId !== threadPeer) {
        throw new Error("Чат переключён");
      }
      const replies = await api.getReplies(info.discussionPeerId, info.topMsgId, null, 30, threadSlot);
      return {
        discussionPeerId: info.discussionPeerId,
        topMsgId: info.topMsgId,
        replies,
        hasMore: replies.length >= 30,
      };
    }}
    loadMore={(discussionPeerId, topMsgId, beforeId) =>
      api.getReplies(discussionPeerId, topMsgId, beforeId, 30, threadSlot)}
    sendComment={async (discussionPeerId, topMsgId, text, replyToId) => {
      const cleaned = cleanOutgoingText(text);
      const sent = await api.sendMessage(discussionPeerId, cleaned, replyToId ?? topMsgId, threadSlot);
      if (!destroyed && dialog.id === threadPeer && accountSlot === threadSlot) {
        messages = messages.map((m) =>
          m.id === post.id ? { ...m, repliesCount: (m.repliesCount ?? 0) + 1 } : m,
        );
        if (commentsPost?.id === post.id) {
          commentsPost = { ...commentsPost, repliesCount: (commentsPost.repliesCount ?? 0) + 1 };
        }
      }
      return sent;
    }}
    onclose={() => (commentsPost = null)}
    onlink={openLink}
    onmention={(username) => onopenchat({ username })}
    onmentionid={(id) => onopenchat({ id })}
  />
{/if}

{#if roundReportModal}
  <div class="round-report-backdrop" role="presentation" onclick={() => (roundReportModal = null)}>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="round-report-modal glass-panel-static"
      role="dialog"
      aria-modal="true"
      aria-label={roundReportModal.title}
      tabindex="-1"
      use:floatingWindow={{ key: "round-report", minWidth: 320, minHeight: 200 }}
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          roundReportModal = null;
        }
      }}
    >
      <header class="revisions-head" data-window-drag>
        <h3>{roundReportModal.title}</h3>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={() => (roundReportModal = null)}
        >
          <Icon name="close" size={16} />
        </button>
      </header>
      <pre class="round-report-body">{roundReportModal.body}</pre>
    </div>
  </div>
{/if}

{#if confirmClearLocalPins}
  <Confirm
    title="Очистить мои закрепы в этом чате?"
    text="Локальные закрепы будут удалены только на этом устройстве. Серверные закрепы останутся без изменений."
    confirmLabel="Очистить"
    onconfirm={doClearLocalPins}
    oncancel={() => (confirmClearLocalPins = false)}
  />
{/if}

{#if linkGuardModal}
  {@const decision = linkGuardModal.decision}
  {@const canAllowlist =
    !decision.reasons.includes("label-host-mismatch") &&
    !decision.reasons.includes("userinfo")}
  <div class="revisions link-guard-modal link-guard-layer">
    <button
      type="button"
      class="revisions-backdrop"
      tabindex="-1"
      aria-hidden="true"
      onclick={() => resolveLinkGuard(false)}
    ></button>
    <div
      class="revisions-box glass-panel-static"
      role="alertdialog"
      aria-modal="true"
      aria-label="Перейти по ссылке?"
      tabindex="-1"
      bind:this={linkGuardBoxEl}
      onkeydown={(e) => trapChatModalTab(e, linkGuardBoxEl)}
    >
      <div class="revisions-head">
        <h2>Перейти по ссылке?</h2>
      </div>
      <p class="link-guard-host">Домен: <strong>{decision.host}</strong></p>
      <ul class="link-guard-reasons">
        {#each describeLinkReasons(decision.reasons) as reason}
          <li>{reason}</li>
        {/each}
      </ul>
      <p class="link-guard-href">{decision.href}</p>
      <div class="link-guard-actions">
        <button
          type="button"
          class="ghost"
          bind:this={linkGuardCancelBtn}
          onclick={() => resolveLinkGuard(false)}
        >
          Отмена
        </button>
        {#if canAllowlist}
          <button
            type="button"
            class="ghost"
            onclick={() => allowlistAndOpenLink(decision.host)}
          >
            Всегда разрешать {decision.host}
          </button>
        {/if}
        <button
          type="button"
          class="danger"
          onclick={() => resolveLinkGuard(true)}
        >
          Открыть
        </button>
      </div>
    </div>
  </div>
{/if}

{#if linkAuditModal}
  <div
    class="revisions"
    role="dialog"
    aria-modal="true"
    aria-label="Проверка ссылок"
    tabindex="-1"
    onkeydown={(e) => trapChatModalTab(e, linkAuditBoxEl)}
  >
    <button
      type="button"
      class="revisions-backdrop"
      tabindex="-1"
      aria-label="Закрыть"
      onclick={() => {
        linkAuditModal = null;
        const ret = chatModalInvoker;
        chatModalInvoker = null;
        if (ret?.isConnected) void tick().then(() => ret.focus());
      }}
    ></button>
    <div
      class="revisions-box glass-panel-static"
      tabindex="-1"
      bind:this={linkAuditBoxEl}
      use:floatingWindow={{ key: "link-audit", minWidth: 340, minHeight: 240 }}
    >
      <header class="revisions-head" data-window-drag>
        <h2>Проверка ссылок</h2>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={() => {
            linkAuditModal = null;
            const ret = chatModalInvoker;
            chatModalInvoker = null;
            if (ret?.isConnected) void tick().then(() => ret.focus());
          }}
        >
          <Icon name="close" size={16} />
        </button>
      </header>
      <div class="revisions-list">
        {#each linkAuditModal as entry, idx (idx)}
          <div class="revision link-audit-row">
            <div class="link-audit-head">
              <span
                class="link-audit-status"
                class:warn={entry.decision.kind === "confirm"}
                class:reject={entry.decision.kind === "reject"}
              >
                {entry.decision.kind === "allow"
                  ? "Безопасно"
                  : entry.decision.kind === "confirm"
                    ? "Требует проверки"
                    : "Отклонено"}
              </span>
              {#if entry.decision.kind !== "reject"}
                <button
                  type="button"
                  class="ghost"
                  onclick={() => void openLink(entry.request)}
                >Открыть</button>
              {/if}
            </div>
            {#if entry.request.label && entry.request.label !== entry.request.href}
              <span class="revision-date">Текст: {entry.request.label}</span>
            {/if}
            <span class="revision-text">{entry.cleanedHref}</span>
            {#if entry.decision.kind === "confirm"}
              <ul class="link-guard-reasons">
                {#each describeLinkReasons(entry.decision.reasons) as reason}
                  <li>{reason}</li>
                {/each}
              </ul>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  </div>
{/if}

<style>
  .chat {
    /* Painted once on the window-sized box: the pinned bar and the search
       bar shrink the scroll area, and a background on it would re-anchor the
       pattern and re-scale the gradients on every show/hide. */
    --chat-top-inset: 68px;
    --chat-bottom-inset: 68px;
    position: relative;
    isolation: isolate;
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--chat-bg);
  }

  .msg-bubble-col {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
    max-width: 100%;
  }

  .msg-bubble-col.out {
    align-items: flex-end;
  }

  .inline-kb-wrap {
    display: flex;
    justify-content: flex-start;
    width: 100%;
    max-width: min(74%, 520px);
  }

  .inline-kb-wrap.out {
    justify-content: flex-end;
  }

  .chat.wide-channel .inline-kb-wrap {
    max-width: min(86%, 760px);
  }

  .msg-bubble-col:has(> .message.media) .inline-kb-wrap {
    max-width: min(440px, 78%);
  }

  .chat.wide-channel .msg-bubble-col:has(> .message.media) .inline-kb-wrap {
    max-width: min(86%, 760px);
  }

  .chat :global(.emoji-panel) {
    bottom: calc(var(--chat-bottom-inset, 68px) + 8px);
    left: max(12px, calc((100% - 820px) / 2 + 16px));
  }

  .chat-top-chrome {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 8;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 10px 12px 0;
    gap: 6px;
  }

  .chat-top-chrome::before {
    content: "";
    position: absolute;
    inset: 0 0 -32px 0;
    z-index: -1;
    pointer-events: none;
    background: linear-gradient(
      to bottom,
      color-mix(in srgb, var(--bg) 52%, transparent) 0%,
      color-mix(in srgb, var(--bg) 16%, transparent) 62%,
      transparent 100%
    );
  }

  :global(:root[data-theme="light"]) .chat-top-chrome::before {
    background: linear-gradient(
      to bottom,
      color-mix(in srgb, var(--bg) 62%, transparent) 0%,
      color-mix(in srgb, var(--bg) 20%, transparent) 62%,
      transparent 100%
    );
  }

  .chat-top-chrome > .chat-header-slot,
  .chat-top-chrome > .pinned,
  .chat-top-chrome > .pins-drawer,
  .chat-top-chrome > .reveal-state,
  .chat-top-chrome > .audio-mini-player,
  .chat-search-wrap {
    pointer-events: auto;
    width: 100%;
    max-width: 820px;
  }

  .chat-header-slot {
    position: relative;
  }

  .audio-mini-player {
    position: relative;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: 999px;
    background: var(--glass-bg-elevated);
    color: var(--text);
  }

  .audio-mini-player > :not(.amp-wave-bg) {
    position: relative;
    z-index: 1;
  }

  .amp-wave-bg {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    pointer-events: none;
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: color-mix(in srgb, var(--accent) 22%, transparent);
    transition: width 120ms linear;
  }

  .amp-wave-edge {
    position: absolute;
    right: -11px;
    top: 0;
    width: 12px;
    height: 100%;
    display: block;
  }

  .amp-wave-bg.playing .amp-wave-edge {
    animation: amp-wave-flow 1.4s ease-in-out infinite alternate;
  }

  @keyframes amp-wave-flow {
    from {
      transform: translateX(-1px) scaleY(1);
    }
    to {
      transform: translateX(1px) scaleY(1.06);
    }
  }

  :global(:root[data-eco="true"]) .amp-wave-bg.playing .amp-wave-edge {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .amp-wave-bg.playing .amp-wave-edge {
      animation: none;
    }
  }

  .amp-play,
  .amp-close {
    flex: none;
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    border: none;
    background: transparent;
    color: var(--text);
    cursor: pointer;
  }

  .amp-play {
    background: var(--accent);
    color: var(--accent-text);
  }

  .amp-play:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .amp-close:hover {
    background: var(--bg-hover);
  }

  .amp-label {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 2px 4px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }

  .amp-label:hover {
    background: var(--bg-hover);
  }

  .amp-title {
    max-width: 100%;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    unicode-bidi: isolate;
  }

  .amp-time {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .amp-track {
    position: relative;
    flex: 1.2;
    min-width: 72px;
    max-width: 220px;
    height: 18px;
    display: flex;
    align-items: center;
  }

  .amp-progress {
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 28%, transparent);
    overflow: hidden;
  }

  .amp-progress > span {
    display: block;
    height: 100%;
    background: var(--accent);
    border-radius: inherit;
  }

  .amp-seek {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }

  .amp-speed {
    flex: none;
    padding: 2px 7px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }

  .amp-speed:hover {
    background: var(--bg-hover);
  }

  header {
    transition:
      opacity 200ms ease,
      transform 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      visibility 200ms ease,
      filter 150ms ease;
  }

  header.hidden {
    animation: none;
    opacity: 0;
    transform: translateY(-4px) scale(0.985);
    pointer-events: none;
    visibility: hidden;
  }

  .select-bar {
    position: absolute;
    inset: 0;
    z-index: 3;
    flex: none;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-height: 52px;
    padding: 4px 10px;
    border-radius: 22px;
    animation: select-bar-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes select-bar-in {
    from {
      opacity: 0;
      transform: translateY(-10px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .sb-x {
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .sb-x:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .sb-x:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .sb-count {
    flex: 1;
    min-width: 72px;
    font-weight: 600;
    white-space: nowrap;
  }

  .sb-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 6px 11px;
    border-radius: 999px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .danger-text {
    color: var(--danger);
  }

  .message.deleted,
  .sticker.deleted,
  .service.deleted {
    opacity: 0.5;
  }

  .deleted-chip {
    display: inline-flex;
    align-items: center;
    margin-right: 5px;
    color: var(--text-dim);
    vertical-align: -2px;
  }

  /* TTL chip: tinted accent so it reads differently from the grey "удалено". */
  .ephemeral-chip {
    margin-right: 5px;
    padding: 1px 4px;
    border-radius: 4px;
    font-size: calc(10px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    background: var(--accent);
    color: var(--accent-text);
  }

  header {
    position: relative;
    z-index: 2;
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 52px;
    padding: 4px 10px;
    border-radius: 22px;
  }

  header.ios-capsule {
    background: transparent;
    border: none;
    box-shadow: none;
    padding: 0;
    gap: 8px;
    display: flex;
    align-items: center;
  }

  header.chat-enter {
    animation: chat-header-enter 190ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  header.header-collapsed {
    width: fit-content;
    max-width: 72%;
  }

  header.header-collapsed .header-actions-slot,
  header.header-collapsed .header-unread-pill,
  header.header-collapsed .header-unread-inline {
    display: none;
  }

  .header-expand-btn {
    width: 26px;
    height: 26px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: rgb(255 255 255 / 10%);
    color: var(--text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
  }

  .header-expand-btn:hover {
    background: var(--bg-hover);
  }

  :global(:root[data-theme="light"]) .header-expand-btn {
    background: rgb(15 23 42 / 7%);
  }

  :global(:root[data-theme="light"]) .header-expand-btn:hover {
    background: rgb(15 23 42 / 12%);
  }

  .chat.peer-tinted .composer-pill.glass-surface,
  .chat.peer-tinted .header-peer-slot.glass-surface,
  .chat.peer-tinted header:not(.ios-capsule).glass-surface,
  .chat.peer-tinted .pinned.glass-surface,
  .chat.peer-tinted .audio-mini-player.glass-surface {
    background-color: color-mix(
      in srgb,
      var(--peer-tint) 11%,
      rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.30))
    );
  }

  :global(:root[data-theme="light"]) .chat.peer-tinted .composer-pill.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .header-peer-slot.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted header:not(.ios-capsule).glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .pinned.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .audio-mini-player.glass-surface {
    background-color: color-mix(
      in srgb,
      var(--peer-tint) 14%,
      rgb(var(--glass-rgb, 255 255 255) / var(--glass-surface-alpha, 0.62))
    );
  }

  @keyframes chat-header-enter {
    from {
      opacity: 0;
      transform: translateY(-5px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) header.chat-enter {
    animation: none;
  }

  .header-peer-slot {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 10px 3px 6px;
    border-radius: 22px;
    transition: filter 150ms ease, box-shadow 180ms ease;
  }

  header:not(.ios-capsule) .header-peer-slot {
    padding: 0;
  }

  header:not(.ios-capsule).glass-surface,
  header.ios-capsule .header-peer-slot.glass-surface {
    background-color: rgb(
      var(--glass-rgb, 16 22 34) /
        clamp(0.56, calc(var(--glass-surface-alpha, 0.30) + 0.24), 0.84)
    );
    backdrop-filter: blur(18px) saturate(1.45) brightness(1.02);
    -webkit-backdrop-filter: blur(18px) saturate(1.45) brightness(1.02);
  }

  :global(:root[data-theme="light"]) header:not(.ios-capsule).glass-surface,
  :global(:root[data-theme="light"]) header.ios-capsule .header-peer-slot.glass-surface {
    background-color: rgb(
      var(--glass-rgb, 255 255 255) /
        clamp(0.72, calc(var(--glass-surface-alpha, 0.56) + 0.16), 0.90)
    );
  }

  header.ios-capsule .header-peer-slot:has(.peer:hover),
  header.ios-capsule .header-peer-slot:has(.peer:focus-visible),
  header:not(.ios-capsule).glass-surface:has(.peer:hover),
  header:not(.ios-capsule).glass-surface:has(.peer:focus-visible) {
    filter: brightness(1.06);
  }

  .header-actions-slot {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 4px;
    border-radius: 22px;
  }

  header:not(.ios-capsule) .header-actions-slot {
    padding: 0;
  }

  .header-unread-pill {
    flex: none;
    height: 44px;
    padding: 0 12px;
    border-radius: 22px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-weight: 700;
    color: var(--accent);
    cursor: pointer;
  }

  .header-unread-inline {
    flex: none;
    height: 30px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-weight: 700;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--accent);
    cursor: pointer;
  }

  .header-unread-inline:hover {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
  }

  .unread-badge-num {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  header:not(.ios-capsule).header-scrolled,
  header.ios-capsule.header-scrolled .header-peer-slot,
  header.ios-capsule.header-scrolled .header-actions-slot,
  header.ios-capsule.header-scrolled .header-unread-pill {
    box-shadow:
      0 8px 20px -10px rgb(0 0 0 / 28%),
      inset 0 1px 0 rgb(255 255 255 / 16%);
  }

  :global(:root[data-theme="light"]) header:not(.ios-capsule).header-scrolled,
  :global(:root[data-theme="light"]) header.ios-capsule.header-scrolled .header-peer-slot,
  :global(:root[data-theme="light"]) header.ios-capsule.header-scrolled .header-actions-slot,
  :global(:root[data-theme="light"]) header.ios-capsule.header-scrolled .header-unread-pill {
    box-shadow:
      0 6px 18px -10px rgb(15 23 42 / 14%),
      inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .peer-heading {
    min-width: 0;
    margin-right: auto;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .peer {
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 2px 6px 2px 2px;
    border-radius: 16px;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
  }

  .peer:hover,
  :global(:root[data-theme="light"]) .peer:hover {
    background: transparent;
    box-shadow: none;
  }

  .peer:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .approx-time {
    opacity: 0.78;
    font-variant-numeric: tabular-nums;
  }

  .title {
    max-width: 100%;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .scroll-area {
    /* The background lives on .chat (window-sized): this box stays stable
       and holds .to-bottom without creating a backdrop-root mask. */
    position: relative;
    flex: 1;
    min-height: 0;
  }

  .messages {
    height: 100%;
    overflow-y: auto;
    overflow-x: hidden;
    /* The windowing ResizeObserver compensates scrollTop itself when a row
       above the viewport is measured. Disable Chromium's native scroll
       anchoring so the two do not both shift the view (double compensation). */
    overflow-anchor: none;
    overscroll-behavior-y: contain;
    scroll-padding-top: calc(12px + var(--chat-top-inset, 0px));
    scroll-padding-bottom: calc(12px + var(--chat-bottom-inset, 0px));
  }

  .messages.has-scrubber {
    scrollbar-width: none;
  }

  .messages.has-scrubber::-webkit-scrollbar {
    display: none;
  }

  .messages.has-scrubber .content {
    padding-right: 34px;
  }

  /* On a wide window the conversation stays a readable column in the
     middle, as in Telegram Desktop, instead of spreading to the edges. */
  .content {
    width: 100%;
    max-width: 820px;
    margin: 0 auto;
    min-height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    padding: calc(10px + var(--chat-top-inset, 0px)) 16px calc(12px + var(--chat-bottom-inset, 0px));
  }

  .note,
  .day {
    margin: 8px 0;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .floating-day {
    position: absolute;
    top: calc(8px + var(--chat-top-inset, 0px));
    left: 50%;
    transform: translateX(-50%);
    z-index: var(--z-chrome);
    max-width: min(80%, 320px);
    padding: 4px 12px;
    border-radius: 13px;
    color: #e3eaf1;
    font-family: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
    animation: floating-day-in 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global(:root[data-theme="light"]) .floating-day {
    color: var(--text);
  }

  @keyframes floating-day-in {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(-4px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
  }

  /* Date separators and service lines share one pill. */
  .day-btn {
    display: inline-flex;
    justify-content: center;
    max-width: 80%;
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }

  .day-btn span {
    max-width: 100%;
  }

  .day span,
  .service span {
    display: inline-block;
    max-width: 80%;
    padding: 3px 12px;
    border-radius: 13px;
    background: var(--pill-bg);
    color: #e3eaf1;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    font-weight: 500;
  }

  :global(:root[data-theme="light"]) .day span,
  :global(:root[data-theme="light"]) .service span {
    color: var(--text);
    background: rgb(255 255 255 / 64%);
  }

  .date-jump-popover {
    position: absolute;
    top: calc(40px + var(--chat-top-inset, 0px));
    left: 50%;
    transform: translateX(-50%);
    z-index: var(--z-popover, 20);
    width: min(320px, calc(100% - 24px));
    max-height: calc(100% - var(--chat-top-inset, 0px) - 52px);
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    padding: 10px;
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    color: var(--text);
    animation: date-pop-in 145ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes date-pop-in {
    from {
      opacity: 1;
      transform: translateX(-50%) translateY(-4px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: translateX(-50%);
    }
  }

  .dj-presets {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }

  .dj-preset,
  .dj-chip {
    padding: 5px 9px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    text-align: center;
    line-height: 1.25;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .dj-preset:hover,
  .dj-chip:hover {
    background: var(--bg-hover);
  }

  .dj-custom {
    display: flex;
  }

  .dj-date-input {
    width: 100%;
    padding: 5px 8px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--glass-bg);
    color: var(--text);
    font: inherit;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .dj-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    max-height: min(140px, 8.5em);
    overflow-y: auto;
  }

  /* Measured row wrapper: day pill + unread divider + bubble. The windowing
     ResizeObserver measures this (border-box) so the height model includes the
     pills and margins the bubble alone misses. */
  .row {
    position: relative;
    display: flex;
    flex-direction: column;
  }

  .row {
    transition:
      padding-left 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      background-color 200ms ease;
  }

  .messages.selecting .row {
    padding-left: 36px;
  }

  /* Selection highlight lives on the whole row (gutter included), not the
     bubble: the drag-select range then reads as one contiguous block. */
  .row.selected {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    border-radius: 14px;
  }

  .row .message {
    transition:
      box-shadow 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      transform 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .row.fresh-in .message {
    animation: msg-silk-in 260ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes msg-silk-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.975, 1.02);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global([data-eco="true"]) .row.fresh-in .message {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .row.fresh-in .message {
      animation: none;
    }
  }

  .row.selected .message {
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 52%, transparent);
  }

  :global(:root[data-glass-selection="on"]) .row.selected .message {
    box-shadow:
      inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 62%, transparent),
      0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 22%);
    animation: msg-select-pop calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes msg-select-pop {
    from {
      transform: scale(0.985);
    }
    to {
      transform: scale(1);
    }
  }

  :global([data-eco="true"]) .row.selected .message {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .row.selected .message {
      animation: none;
    }
  }

  .row.selected .message.out:not(.round-bubble) {
    box-shadow:
      inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 52%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 18%);
  }

  /* Row-level select checkbox: floats in the gutter so it is reachable both
     in select mode and while a row is already selected. */
  .row-check {
    position: absolute;
    left: 8px;
    top: 50%;
    translate: 0 -50%;
    z-index: 1;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 1.5px solid var(--border);
    border-radius: 50%;
    background: var(--bg-raised);
    color: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
    animation: row-check-in 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    transition:
      background-color 180ms ease,
      border-color 180ms ease,
      color 180ms ease,
      transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .row-check:hover {
    transform: scale(1.08);
    border-color: color-mix(in srgb, var(--accent) 60%, var(--border));
  }

  .row-check::before {
    content: "";
    position: absolute;
    inset: -6px;
  }

  .row-check.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    animation: check-pop 240ms cubic-bezier(0.34, 1.56, 0.64, 1) both;
  }

  .row-check svg path {
    stroke-dasharray: 28;
    stroke-dashoffset: 28;
    transition: stroke-dashoffset 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .row-check.on svg path {
    stroke-dashoffset: 0;
  }

  @keyframes row-check-in {
    from {
      opacity: 0;
      transform: translateX(-10px) scale(0.6);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes check-pop {
    0% {
      transform: scale(0.84);
    }
    60% {
      transform: scale(1.12);
    }
    100% {
      transform: scale(1);
    }
  }

  /* Text selection fights a drag-select: while selecting (or dragging) the
     rows must not start a native selection. */
  .chat.rowselect .row,
  .chat.dragselect .row {
    user-select: none;
  }

  .message {
    position: relative;
    align-self: flex-start;
    max-width: min(74%, 520px);
    min-width: 0;
    overflow: hidden;
    overflow-wrap: anywhere;
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 8px;
    padding: 6px 10px;
    border-radius: var(--bubble-radius, 18px);
    background: var(--bubble-in);
  }

  .chat.wide-channel .message,
  .chat.wide-channel .message.media.media-only,
  .chat.wide-channel .message.media:not(.media-only) {
    max-width: min(86%, 760px);
  }

  .chat.wide-channel .album,
  .chat.wide-channel .album[data-count="2"],
  .chat.wide-channel .album[data-count="4"] {
    width: min(680px, 100%);
  }

  .chat.wide-channel .single :global(.image) {
    max-width: 100%;
  }

  .message:focus-visible,
  .sticker:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }

  .message.head {
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  .message.joined {
    margin-top: 2px;
    border-top-left-radius: var(--bubble-inner-radius, 6px);
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  .message.tail {
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  .message.out {
    align-self: flex-end;
    background: var(--bubble-out);
  }

  .message.out:not(.round-bubble) {
    background-image: linear-gradient(180deg, rgb(255 255 255 / 12%) 0%, rgb(255 255 255 / 0%) 52%, rgb(0 0 0 / 8%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
  }

  :global(:root[data-theme="light"]) .message.out:not(.round-bubble) {
    background-image: linear-gradient(180deg, rgb(255 255 255 / 4%) 0%, rgb(0 0 0 / 4%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
  }

  .message.out.head {
    border-bottom-left-radius: var(--bubble-radius, 18px);
    border-bottom-right-radius: var(--bubble-inner-radius, 6px);
  }

  .message.out.joined {
    border-top-left-radius: var(--bubble-radius, 18px);
    border-bottom-left-radius: var(--bubble-radius, 18px);
    border-top-right-radius: var(--bubble-inner-radius, 6px);
    border-bottom-right-radius: var(--bubble-inner-radius, 6px);
  }

  .message.out.tail {
    border-bottom-left-radius: var(--bubble-radius, 18px);
    border-bottom-right-radius: var(--bubble-inner-radius, 6px);
  }

  :global(:root[data-hide-bubble-tails="true"]) .message.head,
  :global(:root[data-hide-bubble-tails="true"]) .message.joined,
  :global(:root[data-hide-bubble-tails="true"]) .message.tail,
  :global(:root[data-hide-bubble-tails="true"]) .message.out.head,
  :global(:root[data-hide-bubble-tails="true"]) .message.out.joined,
  :global(:root[data-hide-bubble-tails="true"]) .message.out.tail {
    border-radius: var(--bubble-radius, 18px);
  }

  .message.media {
    padding: 4px 4px 6px;
  }

  .message.media > .sender-line,
  .message.media > .body,
  .message.media > .file {
    margin-inline: 7px;
  }

  .message.media-only {
    padding: 3px;
  }

  /* A lone video note is a bare circle, not a square bubble (beats .out.tail). */
  .message.round-bubble.round-bubble {
    background: transparent;
    padding: 0;
    border-radius: 0;
    width: min-content;
    max-width: 100%;
  }

  .message.round-bubble > .body {
    margin-inline: 0;
  }

  .round-stage {
    position: relative;
    width: min-content;
    max-width: 100%;
  }

  .round-stage .transcript-btn.corner {
    left: auto;
    right: 44px;
    top: 8px;
    bottom: auto;
  }

  .message.round-bubble .foot {
    justify-content: center;
    flex-wrap: wrap;
    max-width: min(var(--round-size, 240px), 74vw);
    gap: 4px;
  }

  .message.round-bubble .reaction,
  .message.round-bubble .foot .meta {
    background: var(--glass-bg-elevated);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
  }

  .message.round-bubble .foot .meta {
    padding: 2px 7px;
    border-radius: 10px;
  }

  .msg-in-wrap {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    max-width: 100%;
  }

  .msg-in-wrap > .msg-bubble-col {
    flex: 1;
  }

  .msg-avatar-col {
    width: 32px;
    flex: none;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    margin-top: 8px;
  }

  .msg-in-wrap.joined .msg-avatar-col {
    margin-top: 2px;
  }

  .msg-avatar-btn,
  .msg-avatar-static {
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    display: inline-flex;
  }

  .msg-avatar-btn {
    cursor: pointer;
  }

  .message:has(> .spam-badge) {
    overflow: visible;
    margin-bottom: 10px;
  }

  .sticker:has(.spam-badge) {
    margin-bottom: 0;
  }

  .spam-badge {
    position: absolute;
    right: -4px;
    bottom: -8px;
    z-index: 2;
    padding: 2px 7px;
    border: 1px solid rgb(255 255 255 / 22%);
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.25;
    box-shadow: 0 2px 6px rgb(0 0 0 / 28%);
    cursor: pointer;
  }

  .spam-collapse {
    align-self: flex-end;
    margin-top: 2px;
    padding: 2px 8px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  :global(:root[data-theme="light"]) .spam-collapse {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  .spam-collapse:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .transcript-btn {
    flex: none;
    height: calc(24px * var(--text-scale, var(--scale, 1)));
    padding: 0 7px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
  }

  :global(:root[data-theme="light"]) .transcript-btn:not(.corner) {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  .transcript-btn.on {
    border-color: var(--accent);
    color: var(--accent);
  }

  .transcript-btn.corner {
    position: absolute;
    left: 8px;
    bottom: 8px;
    z-index: 2;
    background: rgb(0 0 0 / 52%);
    border-color: rgb(255 255 255 / 22%);
    color: #fff;
  }

  .media-transcript-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 4px 7px 0;
  }

  .transcript-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    margin-top: 4px;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: rgb(255 255 255 / 7%);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.38;
  }

  :global(:root[data-theme="light"]) .message:not(.round-bubble) .transcript-card {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }

  .message.round-bubble .transcript-card {
    background: var(--bubble-in);
  }

  .message.out.round-bubble .transcript-card {
    background: var(--bubble-out);
  }

  .transcript-text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }

  .transcript-copy {
    min-height: 26px;
    padding: 3px 9px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .transcript-copy:hover {
    color: var(--text);
    background: var(--bg-hover);
  }

  .sender-line {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .sender {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--sender-dark, var(--accent));
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .sender {
    color: var(--sender-light, var(--accent));
  }

  /* Forward header: who the message came from, and (when the toggle is on)
     the original date — today shows the time only, like the dialog list. */
  .fwd {
    display: block;
    max-width: 100%;
    min-width: 0;
    color: var(--link);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  /* Polls: question, answer buttons before the vote, result bars after
     (or as a preview when showResultsBeforeVoting allows it). */
  .poll {
    min-width: min(240px, 100%);
    max-width: 100%;
    gap: 6px;
  }

  .poll-question {
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .poll-kind {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .poll-answers {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .poll-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .poll-answer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: 10px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 66%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-weight: 500;
    text-align: left;
    overflow-wrap: anywhere;
    transition: background 140ms ease, border-color 140ms ease;
  }

  :global(:root[data-theme="light"]) .poll-answer:not(.static) {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .poll-answer.picked {
    outline: 2px solid var(--accent);
  }

  .poll-answer.static {
    padding: 0;
    border-color: transparent;
    background: transparent;
    box-shadow: none;
    font-weight: 400;
  }

  .poll-answer.static.picked {
    padding: 5px 9px;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 44%, transparent);
    font-weight: 600;
  }

  .poll-answer.static.correct {
    color: var(--ok);
  }

  .poll-check {
    flex: none;
    width: 16px;
    height: 16px;
    border-radius: 4px;
    border: 2px solid var(--text-dim);
  }

  .poll-check.on {
    border-color: var(--accent);
    background: var(--accent);
  }

  .poll-bar {
    height: 4px;
    border-radius: 2px;
    background: var(--pill-bg);
    overflow: hidden;
  }

  .poll-fill {
    display: block;
    height: 100%;
    border-radius: 2px;
    background: var(--accent);
  }

  .poll-fill.correct {
    background: var(--ok);
  }

  .poll-count {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .poll-vote {
    align-self: flex-start;
    padding: 5px 14px;
    border-radius: 12px;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .poll-hint,
  .poll-total {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .poll-solution {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  /* Text and time share a line box: the time floats at the end of the last
     line when it fits, otherwise it drops below. */
  .body {
    display: flow-root;
    min-width: 0;
    overflow-wrap: anywhere;
    font-size: calc(15.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  .single {
    position: relative;
    max-width: 100%;
    border-radius: 12px;
    overflow: hidden;
  }

  .single :global(.image) {
    border-radius: 12px;
  }

  /* Media-only bubbles wrap tightly to the image; captioned media bubbles expand
     naturally up to bubble max-width so portrait media doesn't crush long text. */
  .message.media.media-only {
    width: fit-content;
    max-width: min(440px, 78%);
  }

  .message.media:not(.media-only) {
    width: fit-content;
    min-width: min(260px, 100%);
    max-width: min(440px, 78%);
  }

  .message.media .body {
    overflow-wrap: break-word;
    word-break: normal;
  }

  .album {
    width: 420px;
    max-width: 100%;
    display: grid;
    grid-template-columns: repeat(6, 1fr);
    gap: 2px;
    border-radius: 12px;
    overflow: hidden;
  }

  .album[data-count="2"],
  .album[data-count="4"] {
    width: 380px;
  }

  .cell {
    grid-column: span 2;
    aspect-ratio: 1;
    min-width: 0;
  }

  .album[data-count="2"] .cell,
  .album[data-count="4"] .cell {
    grid-column: span 3;
  }

  .album[data-count="3"] .cell:first-child {
    grid-column: span 6;
    aspect-ratio: 16 / 10;
  }

  .album[data-count="3"] .cell:nth-child(n + 2) {
    grid-column: span 3;
  }

  .album[data-count="5"] .cell:nth-child(-n + 2),
  .album[data-count="8"] .cell:nth-child(-n + 2) {
    grid-column: span 3;
  }

  .album[data-count="7"] .cell:first-child {
    grid-column: span 6;
    aspect-ratio: 16 / 9;
  }

  .album[data-count="10"] .cell:nth-child(-n + 2),
  .album[data-count="10"] .cell:nth-child(n + 9) {
    grid-column: span 3;
  }

  .album.rem-1 .cell:nth-child(-n + 4) {
    grid-column: span 3;
  }

  .album.rem-2 .cell:nth-child(-n + 2) {
    grid-column: span 3;
  }

  .sticker {
    position: relative;
    align-self: flex-start;
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 8px;
    max-width: calc(var(--sticker-size, 168px) + 52px);
  }

  .sticker.out {
    align-self: flex-end;
  }

  .sticker :global(.image) {
    width: var(--sticker-size, 168px) !important;
    max-height: var(--sticker-size, 168px);
    align-self: flex-start;
    background: transparent;
    cursor: default;
  }

  .sticker.out :global(.image) {
    align-self: flex-end;
  }

  .sticker-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    margin-top: 3px;
  }

  .sticker .reaction {
    background: var(--glass-bg-elevated);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text);
  }

  .sticker-meta {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgb(14 20 30 / 84%);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    box-shadow:
      inset 0 0 0 1px rgb(255 255 255 / 16%),
      0 1px 3px rgb(0 0 0 / 24%);
    color: #fff;
  }

  :global(:root[data-theme="light"]) .sticker-meta {
    background: rgb(255 255 255 / 92%);
    box-shadow:
      inset 0 0 0 1px rgb(15 23 42 / 14%),
      0 1px 3px rgb(15 23 42 / 10%);
    color: #0f172a;
  }

  :global(:root[data-theme="light"]) .sticker-meta .ticks.read {
    color: #071c30;
  }

  .sticker .spam-badge {
    position: static;
    margin: 0;
  }

  .sticker :global(img),
  .sticker :global(video) {
    object-fit: contain;
  }

  .file {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: min(180px, 100%);
    max-width: 100%;
    overflow: hidden;
    padding: 2px 0;
  }

  .file-icon {
    flex: none;
    width: 42px;
    height: 42px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 24%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 14%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 36%),
      0 1px 2px rgb(0 0 0 / 12%);
    color: var(--accent-text);
  }

  .file-icon:disabled {
    opacity: 1;
  }

  /* The shared <audio> is hidden; the custom voice player drives it. */
  audio {
    position: absolute;
    width: 0;
    height: 0;
    opacity: 0;
    pointer-events: none;
  }

  .voice-play {
    flex: none;
    width: 42px;
    height: 42px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 24%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 14%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 36%),
      0 1px 2px rgb(0 0 0 / 12%);
    color: var(--accent-text);
  }
  .voice-play:disabled {
    opacity: 0.7;
  }

  .voice-main {
    flex: 1;
    min-width: min(96px, 100%);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .voice-track {
    position: relative;
    height: 4px;
    border-radius: 2px;
    background: rgb(127 127 127 / 0.35);
  }
  .voice-fill {
    position: absolute;
    inset: 0 auto 0 0;
    border-radius: 2px;
    background: var(--accent);
  }
  .voice-seek {
    position: absolute;
    inset: -8px 0;
    width: 100%;
    height: calc(100% + 16px);
    margin: 0;
    opacity: 0;
    cursor: pointer;
  }
  .voice-time {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  :global(:root[data-theme="light"]) .message.out .voice-time,
  :global(:root[data-theme="light"]) .message.out .muted-kind {
    color: #092540;
  }

  .file-body {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .file-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .file-size {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    user-select: text;
    -webkit-user-select: text;
  }

  .web {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    margin: 6px 0 2px;
    padding: 6px 10px;
    border: 1px solid color-mix(in srgb, var(--link) 32%, var(--border));
    border-radius: 10px;
    background: color-mix(in srgb, var(--link) 7%, transparent);
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .web-site {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    color: var(--link);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .web-title {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    font-weight: 600;
  }

  .web-desc {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    white-space: pre-wrap;
  }

  .message.out {
    --link: #deedff;
  }

  /* The pale link above only clears AA on the dark bubble; the light bubble
     is mid-blue, so links there turn deep navy (white would sit at 3.4). */
  :global(:root[data-theme="light"]) .message.out {
    --link: #071c30;
  }

  /* Same story for the own-reaction pill (white background, bubble-colored
     text) and the read ticks: the light bubble needs deep-navy ink. The
     media-only ticks stay white — they sit on the photo, not the bubble. */
  :global(:root[data-theme="light"]) .message.out .reaction.mine {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out:not(.media-only) .ticks.read {
    color: #071c30;
  }

  /* The timestamp, file size and reply preview on an outgoing bubble were
     semi-transparent white — unreadable on the mid-blue light bubble (2.2–3.4).
     Deep-navy ink clears AA there; the media-only timestamp stays white because
     it sits on the photo, not the bubble (final-accept MED-3). */
  :global(:root[data-theme="light"]) .message.out:not(.media-only) .meta {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out.media-only:not(.round-bubble) .foot .meta {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out.media-only:not(.round-bubble) .foot .ticks.read {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out .file-size {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out .q-name {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out .q-text {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out .poll-count,
  :global(:root[data-theme="light"]) .message.out .poll-hint,
  :global(:root[data-theme="light"]) .message.out .poll-total {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out .poll-bar {
    background: rgb(7 28 48 / 18%);
  }

  :global(:root[data-theme="light"]) .message.out .poll-fill {
    background: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out .poll-check {
    border-color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out .transcript-btn:not(.corner) {
    color: #071c30;
    background: rgb(7 28 48 / 10%);
    border-color: rgb(7 28 48 / 26%);
  }

  .foot {
    clear: both;
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 10px;
    margin-top: 5px;
  }

  .message.media:not(.media-only) .foot,
  .message.media-only .foot {
    padding: 0 6px 3px;
  }

  .foot .meta {
    margin-left: auto;
  }

  .reactions {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .reaction {
    position: relative;
    border: none;
    color: inherit;
    font-family: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: calc(26px * var(--text-scale, var(--scale, 1)));
    padding: 0 9px;
    border-radius: 999px;
    background: rgb(255 255 255 / 9%);
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    user-select: none;
    transition: transform 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)), background-color 150ms ease;
  }

  .reaction:not(:disabled):hover {
    transform: scale(1.06);
  }

  .reaction:not(:disabled):active {
    transform: scale(0.94);
  }

  .react-glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transform-origin: center;
  }

  .message:has(.reaction.burst) {
    overflow: visible;
  }

  .reaction.burst {
    animation: react-pill-burst 420ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .reaction.burst .react-glyph {
    animation: react-glyph-burst 440ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .reaction.burst::before {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 1.5px solid var(--accent);
    pointer-events: none;
    animation: react-ring-burst 460ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  .reaction.burst::after {
    content: "";
    position: absolute;
    inset: -10px;
    border-radius: 50%;
    pointer-events: none;
    background-image:
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px);
    background-size: 4px 4px;
    background-repeat: no-repeat;
    background-position:
      50% 6%,
      88% 28%,
      88% 72%,
      50% 94%,
      12% 72%,
      12% 28%;
    animation: react-sparks-burst 480ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  @keyframes react-pill-burst {
    0% {
      transform: scale(0.78);
    }
    45% {
      transform: scale(1.16);
    }
    75% {
      transform: scale(0.96);
    }
    100% {
      transform: scale(1);
    }
  }

  @keyframes react-glyph-burst {
    0% {
      transform: scale(0.5) rotate(-14deg);
    }
    50% {
      transform: scale(1.42) translateY(-3px) rotate(8deg);
    }
    100% {
      transform: scale(1) rotate(0deg);
    }
  }

  @keyframes react-ring-burst {
    0% {
      transform: scale(0.85);
      opacity: 0.85;
    }
    100% {
      transform: scale(1.5);
      opacity: 0;
    }
  }

  @keyframes react-sparks-burst {
    0% {
      transform: scale(0.45);
      opacity: 1;
    }
    100% {
      transform: scale(1.75);
      opacity: 0;
    }
  }

  .react-float {
    position: absolute;
    left: 50%;
    top: 50%;
    pointer-events: none;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    animation: react-float-up 480ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  @keyframes react-float-up {
    0% {
      opacity: 0.85;
      transform: translate(-50%, -50%) scale(0.78);
    }
    45% {
      opacity: 0.9;
      transform: translate(-50%, calc(-50% - 11px)) scale(1.12);
    }
    100% {
      opacity: 0;
      transform: translate(-50%, calc(-50% - 20px)) scale(0.88);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .reaction {
      transition: none;
    }
    .reaction.burst,
    .reaction.burst .react-glyph,
    .reaction.burst::before,
    .reaction.burst::after,
    .react-float {
      animation: none;
    }
    .reaction.burst::before,
    .reaction.burst::after,
    .react-float {
      display: none;
    }
  }

  .reaction:disabled {
    cursor: default;
    opacity: 1;
  }

  .reaction b {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .react-avatars {
    display: inline-flex;
    align-items: center;
  }

  .react-avatars :global(.avatar) {
    margin-left: -4px;
    border: 1.5px solid var(--bg-raised);
  }

  .react-avatars :global(.avatar:first-child) {
    margin-left: 0;
  }

  .reaction.mine {
    background: var(--accent);
    color: var(--accent-text);
  }

  .message.out .reaction {
    background: rgb(255 255 255 / 14%);
  }

  .message.out .reaction.mine {
    background: #fff;
    color: var(--bubble-out, #2b5278);
  }

  .ticks {
    margin: -2px -2px -2px 3px;
    vertical-align: middle;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .ticks.read {
    color: #7fd0ff;
  }

  .message.media-only .ticks.read {
    color: #fff;
  }

  .names {
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    line-height: 1.25;
  }

  .status {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim-glass, var(--text-dim));
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 400;
  }

  .status.online {
    color: var(--accent);
  }

  .looker-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 240px;
    min-width: 0;
    flex-shrink: 1;
    margin-top: 0;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 34%, var(--contour-edge));
    background: color-mix(in srgb, var(--accent) 12%, rgb(var(--glass-rgb, 16 22 34) / 42%));
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    line-height: 1.25;
    cursor: pointer;
    overflow: hidden;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .looker-pill-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .looker-pill:hover {
    background: color-mix(in srgb, var(--accent) 20%, rgb(var(--glass-rgb, 16 22 34) / 56%));
    border-color: color-mix(in srgb, var(--accent) 56%, var(--contour-edge));
  }

  :global(:root[data-theme="light"]) .looker-pill {
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 78%));
    color: var(--accent);
  }

  .meta {
    align-self: flex-end;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    white-space: nowrap;
    user-select: none;
  }

  .meta:has(.read-sub) {
    display: inline-flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    line-height: 1.05;
  }

  .meta-line {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .read-sub {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: calc(9.5px * var(--text-scale, var(--scale, 1)));
    opacity: 0.82;
    color: inherit;
  }

  .read-sub :global(.read-eye) {
    flex: none;
    opacity: 0.9;
  }

  .fwd-count,
  .round-client-tag {
    opacity: 0.9;
    font-variant-numeric: tabular-nums;
  }

  .fwd-count {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .body > .meta {
    float: right;
    margin: 7px 0 -3px 10px;
  }

  /* The badge is the second way into the revisions panel (the context menu
     stays): "изменено" used to be dead text. The global button chrome is
     reset so the badge reads as text and the meta line does not shift. */
  .meta .edited-btn {
    padding: 2px 3px;
    margin: -2px -3px;
    border: none;
    border-radius: 4px;
    background: none;
    color: inherit;
    font: inherit;
    font-weight: inherit;
    line-height: inherit;
    text-decoration: underline dotted;
    cursor: pointer;
  }

  .meta .edited-btn:hover {
    /* No color swap: --text on the light outgoing bubble fails AA. */
    text-decoration-style: solid;
  }

  /* A picture without text: the time is a small pill over its corner. */
  .message.media-only > .meta {
    position: absolute;
    right: 8px;
    bottom: 8px;
    max-width: calc(100% - 16px);
    overflow: hidden;
    justify-content: flex-end;
    padding: 3px 7px;
    border-radius: 10px;
    background: rgb(10 14 22 / 72%);
    color: #fff;
    box-shadow:
      inset 0 0 0 0.5px rgb(255 255 255 / 22%),
      0 1px 4px rgb(0 0 0 / 28%);
    text-shadow: 0 1px 2px rgb(0 0 0 / 45%);
  }

  :global(:root[data-theme="light"]) .message.media-only > .meta {
    background: rgb(15 23 42 / 76%);
    color: #fff;
  }

  .message.round-bubble > .meta {
    right: 4px;
    bottom: 4px;
  }

  .message.out .meta {
    color: #e1ebf5;
  }

  .message.out.media-only > .meta {
    color: #fff;
  }

  .message.out .file-size {
    color: #e1ebf5;
  }

  .to-reactions {
    position: absolute;
    right: 20px;
    bottom: calc(14px + var(--chat-bottom-inset, 0px));
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--glass-bg-elevated);
    color: var(--text);
    overflow: visible;
    z-index: 6;
    cursor: pointer;
    animation: orb-pop-in 240ms cubic-bezier(0.22, 1.38, 0.36, 1) both;
  }

  .to-reactions.with-bottom {
    bottom: calc(72px + var(--chat-bottom-inset, 0px));
  }

  .to-bottom {
    position: absolute;
    right: 18px;
    bottom: calc(14px + var(--chat-bottom-inset, 0px));
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text);
    overflow: visible;
    z-index: 6;
    animation: orb-pop-in 240ms cubic-bezier(0.22, 1.38, 0.36, 1) both;
  }

  @keyframes orb-pop-in {
    from {
      transform: translateY(14px) scale(0.72);
    }
    to {
      transform: translateY(0) scale(1);
    }
  }

  .orb-surface {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--glass-bg-elevated);
    background-image: radial-gradient(
      90% 80% at 50% 12%,
      color-mix(in srgb, var(--contour-top) 48%, transparent) 0%,
      transparent 62%
    );
  }

  .orb-chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: transform 200ms cubic-bezier(0.22, 1.4, 0.36, 1);
  }

  .to-bottom:hover .orb-chevron {
    transform: translateY(2.5px);
  }

  .badge {
    position: absolute;
    top: -6px;
    right: -4px;
    z-index: 4;
    min-width: 18px;
    padding: 1px 5px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    box-shadow:
      0 0 0 2px var(--glass-panel-solid),
      0 1px 2px rgb(0 0 0 / 12%);
    animation: badge-pop 240ms cubic-bezier(0.22, 1.5, 0.36, 1) both;
  }

  @keyframes badge-pop {
    from {
      transform: scale(0.6);
    }
    to {
      transform: scale(1);
    }
  }

  .error {
    flex: none;
    margin: 0;
    padding: 6px 14px;
    border-radius: 14px;
    background: var(--glass-bg-elevated);
  }

  .quote {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    padding: 5px 10px;
    border: 1px solid rgb(255 255 255 / 10%);
    border-radius: 10px;
    background: rgb(255 255 255 / 6%);
    color: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 400;
    line-height: 1.3;
    text-align: left;
  }

  .message.out .quote {
    border-color: rgb(255 255 255 / 18%);
    background: rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) .quote {
    border-color: rgb(0 0 0 / 8%);
    background: rgb(0 0 0 / 4%);
  }

  :global(:root[data-theme="light"]) .message.out .quote {
    border-color: rgb(255 255 255 / 26%);
    background: rgb(255 255 255 / 16%);
  }

  .q-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--accent);
    font-weight: 600;
  }

  .message.out .q-name {
    color: #fff;
  }

  .q-text {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text-dim);
  }

  .message.out .q-text {
    color: rgb(255 255 255 / 75%);
  }

  .message.media > .quote {
    margin-inline: 7px;
    contain: inline-size;
  }

  :global(.message.flash) {
    overflow: visible;
  }

  :global(.message.flash)::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 2.5px solid var(--accent);
    pointer-events: none;
    animation: flash-ring 1.3s ease-out forwards;
  }

  :global(.message.round-bubble.flash)::after {
    border-radius: 50%;
  }

  @keyframes flash-ring {
    0%,
    35% {
      opacity: 1;
    }
    100% {
      opacity: 0;
    }
  }

  .chat-bottom-chrome {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: 8;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0 12px 10px;
    gap: 6px;
  }

  .chat-bottom-chrome::before {
    content: "";
    position: absolute;
    inset: -32px 0 0 0;
    z-index: -1;
    pointer-events: none;
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--bg) 52%, transparent) 0%,
      color-mix(in srgb, var(--bg) 16%, transparent) 62%,
      transparent 100%
    );
  }

  :global(:root[data-theme="light"]) .chat-bottom-chrome::before {
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--bg) 62%, transparent) 0%,
      color-mix(in srgb, var(--bg) 20%, transparent) 62%,
      transparent 100%
    );
  }

  .chat-bottom-chrome > .error,
  .chat-bottom-chrome > .compose-bar,
  .chat-bottom-chrome > .failed-job,
  .chat-bottom-chrome > .outgoing-queue,
  .chat-bottom-chrome > .upload,
  .chat-bottom-chrome > .mention-suggest,
  .chat-bottom-chrome > .local-channel-bar,
  .chat-bottom-chrome > :global(.private-overlays),
  .chat-bottom-chrome > :global(.undo-bar),
  .chat-bottom-chrome > footer,
  .chat-bottom-chrome > :global(.recorder) {
    pointer-events: auto;
    width: 100%;
    max-width: 820px;
  }

  .chat-bottom-chrome > .format-bar {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 4px 6px;
    border-radius: 14px;
    background: var(--glass-bg-elevated);
    max-width: min(820px, calc(100% - 8px));
    overflow-x: auto;
    scrollbar-width: none;
    animation: bar-slide-up 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .chat-bottom-chrome > .format-bar::-webkit-scrollbar {
    display: none;
  }

  .fb-btn {
    width: 30px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .fb-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .fb-btn:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .mention-suggest {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    border-radius: 14px;
    border: 1px solid var(--contour-edge);
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }

  .mention-suggest:hover {
    background: var(--bg-hover);
  }

  .ms-tag {
    color: var(--accent);
    font-weight: 600;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .ms-desc {
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .compose-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px 8px 12px;
    border-radius: 18px;
    animation: bar-slide-up 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes bar-slide-up {
    from {
      opacity: 0;
      transform: translateY(8px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .cb-accent {
    width: 3px;
    align-self: stretch;
    min-height: 28px;
    border-radius: 999px;
    background: var(--accent);
    flex: none;
  }

  .cb-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 1px 0;
    border: none;
    border-radius: 0;
    background: transparent;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
  }

  .cb-title {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--accent);
    font-weight: 600;
  }

  .cb-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text-dim);
  }

  .cb-x {
    flex: none;
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .cb-x:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .cb-x:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  footer.has-bar {
    border-top: none;
  }

  .unread-divider {
    display: flex;
    justify-content: center;
    margin: 10px 0 6px;
    text-align: center;
  }

  .unread-divider span {
    min-width: 0;
    max-width: 100%;
    padding: 4px 12px;
    border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-raised) 90%, var(--accent));
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .header-icon-btn,
  .cleaner-icon-btn,
  .search-btn {
    flex: none;
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition:
      background 150ms ease,
      border-color 150ms ease,
      color 150ms ease,
      box-shadow 150ms ease;
  }

  .header-icon-btn:hover,
  .cleaner-icon-btn:hover,
  .search-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .header-icon-btn:hover,
  :global(:root[data-theme="light"]) .cleaner-icon-btn:hover,
  :global(:root[data-theme="light"]) .search-btn:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .chat-search-wrap {
    position: relative;
    animation: search-drop-in 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes search-drop-in {
    from {
      opacity: 0;
      transform: translateY(-8px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .chat-search {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 20px;
  }

  .chat-search input,
  :global(:root[data-theme="light"]) .chat-search input {
    flex: 1;
    min-width: 0;
    height: 34px;
    border-radius: 17px;
    background: transparent;
    border: none;
    box-shadow: none;
  }

  .chat-search input:focus {
    border: none;
    box-shadow: none;
  }

  .chat-search:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .cs-lead {
    flex: none;
    display: inline-flex;
    align-items: center;
    color: var(--text-dim);
    margin-left: 2px;
  }

  .cs-scope {
    align-self: flex-start;
    padding: 5px 10px;
    border-radius: var(--radius-control, 12px);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .cs-scope[aria-pressed="true"] {
    color: var(--accent);
  }

  .cs-count {
    min-width: 24px;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    text-align: right;
  }

  .cs-nav,
  .cs-x {
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .cs-nav:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .cs-nav:not(:disabled):hover,
  .cs-x:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .cs-nav:not(:disabled):hover,
  :global(:root[data-theme="light"]) .cs-x:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .cs-results {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    right: 0;
    z-index: var(--z-popover, 20);
    max-height: 40dvh;
    overflow-y: auto;
    border-radius: 16px;
    container-type: inline-size;
    animation: cs-pop-in 145ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes cs-pop-in {
    from {
      opacity: 1;
      transform: translateY(-4px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .date-jump-popover,
  :global(:root[data-eco="true"]) .cs-results {
    animation: none;
  }

  .cs-hit {
    width: 100%;
    display: grid;
    grid-template-columns: auto 1fr auto;
    gap: 10px;
    padding: 8px 14px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .cs-hit:hover,
  .cs-hit.active {
    background: var(--bg-hover);
  }

  .cs-who {
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--accent);
    font-weight: 600;
  }

  .cs-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .cs-date {
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  @container (max-width: 560px) {
    .cs-hit {
      grid-template-columns: 1fr auto;
      gap: 2px 8px;
      padding: 7px 10px;
    }

    .cs-who {
      grid-column: 1;
      max-width: 100%;
    }

    .cs-date {
      grid-column: 2;
      grid-row: 1;
      white-space: nowrap;
    }

    .cs-text {
      grid-column: 1 / -1;
      grid-row: 2;
    }
  }

  .reveal-state {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 38px;
    padding: 6px 10px 6px 16px;
    border-radius: 18px;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .reveal-state span {
    flex: 1;
  }

  .pinned {
    position: relative;
    z-index: 1;
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 16px;
    background: rgb(var(--glass-elevated-rgb, 18 24 36) / var(--glass-panel-alpha, 0.72));
    animation: pin-emerge 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global(:root[data-theme="light"]) .pinned {
    background: rgb(var(--glass-elevated-rgb, 255 255 255) / var(--glass-panel-alpha, 0.86));
  }

  @keyframes pin-emerge {
    from {
      opacity: 0;
      transform: translateY(-10px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .pin-accent {
    width: 3px;
    height: 28px;
    flex: none;
    border-radius: 999px;
    background: var(--accent);
  }

  .pin-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .pin-all {
    flex: none;
    white-space: nowrap;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 66%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .pin-all.active,
  .pin-all:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 20%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 50%, rgb(255 255 255 / 24%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 20%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .pin-all {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .pin-all.active,
  :global(:root[data-theme="light"]) .pin-all:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--accent);
  }

  .pins-drawer {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: min(320px, calc(100dvh - 190px));
    overflow-y: auto;
    padding: 10px 12px;
    border-radius: 16px;
    animation: modal-sheet-in 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .pins-drawer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .pins-drawer-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .pins-clear-btn {
    padding: 3px 9px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    color: var(--danger, #e5484d);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .pins-drawer-empty {
    margin: 4px 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .pins-drawer-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .pins-drawer-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid rgb(255 255 255 / 10%);
    border-radius: 10px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 76%, rgb(12 16 24 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .pins-drawer-row {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .pins-drawer-jump {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 0;
    background: transparent;
    color: var(--text);
    text-align: left;
  }

  .pins-drawer-badges {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .pin-badge {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .pin-badge.local {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--accent);
  }

  .pin-badge.server {
    background: color-mix(in srgb, currentColor 10%, transparent);
    color: var(--text-dim);
  }

  .pins-drawer-text {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .pins-drawer-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }

  .pins-row-btn,
  .pins-more-btn {
    padding: 4px 9px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .pins-row-btn:hover,
  .pins-more-btn:hover:not(:disabled) {
    color: var(--text);
    border-color: rgb(255 255 255 / 20%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
  }

  :global(:root[data-theme="light"]) .pins-row-btn,
  :global(:root[data-theme="light"]) .pins-more-btn {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .pins-row-btn:hover,
  :global(:root[data-theme="light"]) .pins-more-btn:hover:not(:disabled) {
    color: var(--text);
    background: rgb(255 255 255 / 94%);
    border-color: rgb(15 23 42 / 18%);
  }

  .spam-confirm-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 55);
    background: transparent;
  }

  .spam-confirm-pop {
    position: fixed;
    z-index: calc(var(--z-confirm, 55) + 1);
    width: 248px;
    padding: 12px 14px;
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    box-shadow: var(--glass-shadow);
    outline: none;
  }

  .spam-pop-title {
    margin: 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .spam-pop-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }

  .spam-pop-cancel,
  .spam-pop-confirm {
    padding: 6px 12px;
    border-radius: 999px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    border: 1px solid var(--contour-edge);
  }

  .spam-pop-cancel {
    background: transparent;
    color: var(--text-dim);
  }

  .spam-pop-cancel:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .spam-pop-confirm {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .pin-title {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--accent);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .pin-text {
    max-width: 100%;
    overflow: hidden;
    color: var(--text-dim-glass, var(--text-dim));
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .pin-x {
    width: 32px;
    height: 32px;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .pin-x:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .pin-x:hover {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .dropzone {
    position: absolute;
    inset: 8px;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 2px dashed var(--accent);
    border-radius: 14px;
    background: var(--scrim);
    pointer-events: none;
  }

  .dropzone span {
    padding: 10px 18px;
    border-radius: 20px;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .failed-job {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 16px;
    color: var(--danger);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .failed-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text);
  }

  .failed-error {
    flex: 1;
    min-width: 0;
  }

  .failed-job .ghost {
    flex: none;
    color: var(--text);
  }

  .outgoing-queue {
    container-type: inline-size;
    display: grid;
    gap: 4px;
    max-height: min(172px, 30vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .outgoing-queue .failed-job {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) auto;
    gap: 8px;
    color: var(--muted);
  }

  .outgoing-queue .failed-error {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .outgoing-queue .queue-error .failed-error {
    color: var(--danger);
  }

  .outgoing-actions {
    display: flex;
    gap: 4px;
  }

  @container (max-width: 390px) {
    .outgoing-queue .failed-job {
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-areas: "label actions" "status actions";
      gap: 2px 8px;
    }

    .outgoing-queue .failed-name { grid-area: label; }
    .outgoing-queue .failed-error { grid-area: status; }
    .outgoing-actions { grid-area: actions; align-self: center; }
  }

  .upload {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: 16px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .up-name {
    min-width: 0;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .up-bar {
    flex: 1;
    height: 4px;
    border-radius: 2px;
    background: var(--bg-input);
    overflow: hidden;
  }

  .up-bar span {
    display: block;
    width: 100%;
    height: 100%;
    transform-origin: left;
    background: var(--accent);
    transition: transform 0.2s ease-out;
  }

  .up-pct {
    width: 38px;
    color: var(--text-dim);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  .attach {
    flex: none;
    width: 40px;
    height: 40px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .attach:hover:not(:disabled) {
    color: var(--accent);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 36%, rgb(255 255 255 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  :global(:root[data-theme="light"]) .attach:hover:not(:disabled) {
    background: rgb(255 255 255 / 86%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--accent);
  }

  .file-input {
    display: none;
  }

  footer {
    position: relative;
    flex: none;
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 0;
    background: transparent;
    animation: footer-in 210ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes footer-in {
    from {
      opacity: 0;
      transform: translateY(8px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .composer-pill {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: flex-end;
    gap: 4px;
    padding: 4px 10px 4px 6px;
    border-radius: 24px;
  }

  .composer-pill:focus-within {
    box-shadow: var(--glass-shadow), 0 0 0 1.5px var(--accent);
  }

  textarea {
    flex: 1;
    min-width: 0;
    min-height: 40px;
    max-height: 140px;
    padding: 9px 6px;
    resize: none;
    field-sizing: content;
    background: transparent;
    border: none;
    border-radius: 18px;
    color: var(--text);
    font: inherit;
    outline: none;
    scrollbar-width: thin;
    scrollbar-color: var(--contour-edge) transparent;
  }

  .send {
    position: relative;
    flex: none;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    color: var(--text);
    animation: send-orb-in 190ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    transition: color 180ms ease;
  }

  .send.send-active {
    color: var(--accent);
  }

  .send-ico {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    transition:
      opacity 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      transform 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .send-ico.hidden {
    opacity: 0;
    transform: scale(0.55) rotate(-28deg);
  }

  .send-ico.plane.hidden {
    transform: scale(0.55) rotate(24deg);
  }

  @keyframes send-orb-in {
    from {
      opacity: 0;
      transform: scale(0.84);
    }
    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  .send:disabled {
    opacity: 0.45;
  }

  .spin {
    transform-origin: center;
    animation: spin 0.9s linear infinite;
  }

  :global(:root[data-eco="true"]) .spin {
    animation: none;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .small {
    font-size: inherit;
  }

  /* Edit-history overlay: the Confirm modal pattern (backdrop + glass panel). */
  .revisions {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .revisions.link-guard-layer {
    z-index: var(--z-confirm, 55);
  }

  .revisions-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    animation: modal-backdrop-in 200ms ease both;
  }

  .revisions-box {
    position: relative;
    width: min(480px, calc(100% - 32px));
    max-height: min(560px, calc(100% - 64px));
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 22px;
    border-radius: var(--radius-card);
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
    user-select: text;
    animation: modal-sheet-in 260ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .revisions-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    user-select: none;
  }

  .revisions-head h2 {
    margin: 0;
    font-size: calc(17px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .revisions-note {
    margin: 0;
    color: var(--text-dim);
  }

  .revisions-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    user-select: text;
  }

  .msg-info {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    user-select: text;
  }
  .msg-info-row {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 16px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }
  .msg-info-row span {
    color: var(--text-dim);
    flex: none;
  }
  .msg-info-row b {
    font-weight: 600;
    text-align: right;
    word-break: break-word;
    user-select: text;
  }
  .msg-info-copy {
    padding: 1px 6px;
    margin: -1px -6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: right;
    cursor: pointer;
    user-select: text;
    transition: background-color 140ms ease, color 140ms ease;
  }
  .msg-info-copy:hover {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
  }
  .msg-info-loading {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    opacity: 0.85;
  }
  .msg-info-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .msg-info-title {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }
  .msg-info-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }
  .msg-info-item-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .msg-info-item-time {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }

  .msg-info-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .tech-details-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border: 1px solid rgb(255 255 255 / 11%);
    border-radius: 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    animation: modal-sheet-in 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global(:root[data-theme="light"]) .tech-details-box {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 8px rgb(15 23 42 / 6%);
  }

  @keyframes modal-backdrop-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  @keyframes modal-sheet-in {
    from {
      opacity: 0;
      transform: translateY(14px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  .link-guard-host {
    margin: 0;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }
  .link-guard-reasons {
    margin: 0;
    padding-left: 18px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .link-guard-href {
    margin: 0;
    padding: 8px 10px;
    border: 1px solid rgb(255 255 255 / 11%);
    border-radius: 10px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  :global(:root[data-theme="light"]) .link-guard-href {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }
  .link-guard-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }
  .link-guard-actions button {
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  .link-guard-actions .danger {
    background: var(--danger);
    color: var(--danger-text);
  }
  .link-audit-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .link-audit-status {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--ok, #4caf50);
  }
  .link-audit-status.warn {
    color: var(--warning-fg, #b26a00);
  }
  .link-audit-status.reject {
    color: var(--danger);
  }

  .special-media {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 4px 0;
    padding: 8px 10px;
    border-radius: 10px;
    background: rgb(255 255 255 / 7%);
    border: 1px solid var(--border);
  }

  :global(:root[data-theme="light"]) .special-media {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }
  .special-badge {
    align-self: flex-start;
    padding: 2px 8px;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }
  .special-text {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    white-space: pre-line;
    word-break: break-word;
  }
  .muted-kind {
    color: var(--text-dim);
    font-style: italic;
  }
  .inverted-text {
    padding-bottom: 4px;
  }
  .comments-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    margin-top: 6px;
    padding: 8px 10px 6px;
    border: none;
    border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent);
    border-radius: 0 0 12px 12px;
    background: transparent;
    color: var(--accent);
    font-family: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: background-color 150ms ease;
  }
  .comments-btn:hover {
    background: color-mix(in srgb, currentColor 7%, transparent);
  }
  .comments-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .comments-main :global(.comments-icon) {
    flex: none;
    opacity: 0.9;
  }
  .comments-btn :global(.comments-chevron) {
    opacity: 0.75;
    transition:
      transform 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      opacity 160ms ease;
  }
  .comments-btn:hover :global(.comments-chevron) {
    transform: translateX(3px);
    opacity: 1;
  }

  .revision {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid rgb(255 255 255 / 11%);
    border-radius: 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .revision {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 8px rgb(15 23 42 / 6%);
  }

  .revision-date {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .revision-text {
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }

  .link-modal {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: grid;
    place-items: center;
    padding: 16px;
  }

  .link-modal-box {
    position: relative;
    width: min(400px, 100%);
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 18px 20px;
    border-radius: var(--radius-card);
    color: var(--text);
  }

  .link-modal-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .link-modal-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .link-modal-field span {
    color: var(--text-dim);
  }

  .link-modal-field input {
    padding: 8px 10px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
  }

  :global(:root[data-theme="light"]) .link-modal-field input {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .link-modal-field input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .link-modal-error {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--danger);
  }

  .link-modal-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .link-modal-submit {
    padding: 7px 14px;
    border: none;
    border-radius: var(--radius-control, 12px);
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
  }

  .ad-hidden-pill {
    align-self: center;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 4px 0;
    padding: 6px 12px;
    border-radius: 999px;
    border: none;
    background: var(--glass-bg-elevated);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: color 140ms ease, transform 140ms ease;
  }

  .ad-hidden-pill:hover {
    color: var(--text);
    transform: translateY(-1px);
  }

  .plugin-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }

  .plugin-badge {
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    padding: 1px 7px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text-dim);
  }

  .plugin-badge[data-tone="accent"] {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent);
  }

  .plugin-badge[data-tone="warn"] {
    background: color-mix(in srgb, #f59e0b 20%, transparent);
    color: #fbbf24;
  }

  :global(:root[data-theme="light"]) .plugin-badge[data-tone="warn"] {
    color: #b45309;
  }

  .local-channel-bar {
    display: flex;
    align-items: center;
    margin: 0 0 6px;
    padding: 4px;
    border-radius: 16px;
    background: var(--glass-bg-elevated);
  }

  @media (max-width: 520px) {
    header {
      flex-wrap: wrap;
      row-gap: 6px;
    }

    .header-peer-slot {
      flex: 1 1 200px;
      min-width: min(200px, 100%);
    }

    .header-actions-slot {
      margin-left: auto;
    }

    .composer-pill {
      flex-wrap: wrap;
      row-gap: 4px;
    }

    .composer-pill textarea {
      flex: 1 1 140px;
      min-width: min(140px, 100%);
    }

    .composer-pill .composer-counter {
      margin-left: auto;
      font-size: calc(11px * min(var(--text-scale, var(--scale, 1)), 1.35));
    }

    .select-bar {
      padding: 4px 8px;
      gap: 4px;
    }

    .select-bar .ghost {
      padding: 4px 8px;
      font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    }
  }

  .local-channel-bar button {
    flex: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border: none;
    border-radius: 12px;
    padding: 8px 12px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    background: transparent;
    color: var(--text);
    transition: background-color 140ms ease, color 140ms ease;
  }

  .local-channel-bar .lc-join {
    color: var(--accent);
  }

  .local-channel-bar .lc-join:hover:not(:disabled),
  .local-channel-bar .lc-local:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .local-channel-bar .lc-local.active {
    color: var(--accent);
  }

  .local-channel-bar .lc-sep {
    width: 1px;
    height: 18px;
    background: var(--contour-edge);
  }

  .round-report-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: var(--scrim);
  }

  .round-report-modal {
    width: min(400px, 100%);
    padding: 18px;
    border-radius: var(--radius-sheet, 22px);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .round-report-modal h3 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .round-report-body {
    margin: 0;
    white-space: pre-wrap;
    font-family: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
    color: var(--text-dim);
  }

  .message.radar-hit {
    box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--accent) 70%, transparent);
  }

  .radar-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 4px;
  }

  .radar-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent);
  }

  .composer-counter {
    flex: none;
    align-self: center;
    padding: 0 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .composer-counter.near {
    color: #f59e0b;
  }

  :global(:root[data-theme="light"]) .composer-counter.near {
    color: #b45309;
  }

  .composer-counter.danger {
    color: var(--danger);
    font-weight: 600;
  }

  @media (prefers-reduced-motion: reduce) {
    .spin {
      animation: none;
    }

    .to-bottom,
    .to-reactions,
    .floating-day,
    .badge,
    .orb-chevron,
    .ad-hidden-pill,
    .pinned,
    .select-bar,
    .row,
    .row-check,
    .row-check.on,
    .row .message,
    .pins-drawer,
    .revisions-backdrop,
    .revisions-box,
    .tech-details-box,
    .date-jump-popover,
    .chat-search-wrap,
    .cs-results,
    .compose-bar,
    .format-bar,
    footer,
    .send,
    header {
      animation: none !important;
      transition-duration: 0.01ms !important;
    }

    .comments-btn,
    .comments-btn :global(.comments-chevron) {
      transition: none;
    }

    :global(.message.flash)::after {
      animation-duration: 0.01s;
    }

    .up-bar span {
      transition: none;
    }
  }

  .translation-box {
    margin-top: 6px;
    padding: 6px 9px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .tr-meta {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--accent);
    font-weight: 600;
  }

  .poll-tr-btn {
    align-self: flex-start;
    margin-top: 4px;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 32%, transparent);
    background: transparent;
    color: var(--accent);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease;
  }

  .poll-tr-btn:hover {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border-color: var(--accent);
  }

  .message.out .translation-box {
    border-color: rgb(255 255 255 / 22%);
    background: rgb(255 255 255 / 10%);
  }

  .message.out .tr-meta {
    color: color-mix(in srgb, var(--bubble-out-text, #fff) 86%, transparent);
  }

  .message.out .poll-tr-btn {
    color: var(--bubble-out-text, #fff);
    border-color: rgb(255 255 255 / 26%);
  }

  .message.out .poll-tr-btn:hover {
    background: rgb(255 255 255 / 14%);
  }

  :global(:root[data-theme="light"]) .message.out .translation-box {
    border-color: rgb(7 28 48 / 22%);
    background: rgb(255 255 255 / 24%);
  }

  :global(:root[data-theme="light"]) .message.out .tr-meta,
  :global(:root[data-theme="light"]) .message.out .poll-tr-btn {
    color: #071c30;
    border-color: rgb(7 28 48 / 28%);
  }

  :global(:root[data-theme="light"]) .message.out .poll-tr-btn:hover {
    background: rgb(7 28 48 / 12%);
  }

  .header-icon-btn.active {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  }

  .p2p-popover {
    position: absolute;
    left: 12px;
    bottom: calc(100% + 8px);
    z-index: var(--z-popover, 20);
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 16px;
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
    max-width: min(360px, calc(100% - 24px));
  }

  .p2p-pop-row,
  .p2p-pop-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .p2p-pop-status {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .p2p-pop-btn {
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--text) 16%, transparent);
    background: rgb(255 255 255 / 6%);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .p2p-pop-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 14%);
  }

  :global(:root[data-theme="light"]) .p2p-pop-btn {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .p2p-pop-btn:hover:not(:disabled) {
    background: rgb(15 23 42 / 10%);
  }

  .p2p-pop-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  :global(:root[data-eco="true"]) .select-bar,
  :global(:root[data-eco="true"]) .row-check,
  :global(:root[data-eco="true"]) .to-bottom,
  :global(:root[data-eco="true"]) .to-reactions,
  :global(:root[data-eco="true"]) .badge,
  :global(:root[data-eco="true"]) .pinned,
  :global(:root[data-eco="true"]) .pins-drawer,
  :global(:root[data-eco="true"]) .compose-bar,
  :global(:root[data-eco="true"]) .format-bar,
  :global(:root[data-eco="true"]) footer,
  :global(:root[data-eco="true"]) .send,
  :global(:root[data-eco="true"]) .floating-day,
  :global(:root[data-eco="true"]) .revisions-backdrop,
  :global(:root[data-eco="true"]) .revisions-box,
  :global(:root[data-eco="true"]) .tech-details-box,
  :global(:root[data-eco="true"]) .chat-search-wrap,
  :global(:root[data-eco="true"]) .reaction.burst,
  :global(:root[data-eco="true"]) .reaction.burst .react-glyph {
    animation: none !important;
  }

  :global(:root[data-eco="true"]) .reaction.burst::before,
  :global(:root[data-eco="true"]) .reaction.burst::after,
  :global(:root[data-eco="true"]) .react-float {
    display: none;
  }

  :global(:root[data-eco="true"]) .up-bar span {
    transition: none;
  }
</style>
