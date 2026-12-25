<script module lang="ts">
  import type { Message as CachedPinnedMessage } from "../lib/ipc";
  import { mergeChatSearchHits } from "./chat/chatSearch";

  let nextComposerLookupTabsId = 0;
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

  /** Holds slow async continuations behind revocable wrappers at module scope
   * so clearing them on unmount severs pending IPC promises from the Chat
   * instance closure. */
  function createRevocableScope() {
    const revokers = new Set<() => void>();
    let active = true;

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
      for (const revoke of revokers) {
        revoke();
      }
      revokers.clear();
    }

    return { revocablePromise, revokeAll };
  }
</script>

<script lang="ts">
  import { hiddenByBlockList } from "../lib/moderation";
  import { blockedPeersFor, blockedPeersReady } from "../lib/moderation.svelte";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import { replacement, wholeCharacters } from "../lib/composerEdits";
  import { createComposerEditing } from "./chat/composerEditing.svelte";
  import { createChatTranslations } from "./chat/chatTranslations.svelte";
  import EphemeralChatOverlay from "../lib/EphemeralChatOverlay.svelte";
  import ChatPinsDrawer from "../lib/ChatPinsDrawer.svelte";
  import ChatComposerBanner from "../lib/ChatComposerBanner.svelte";
  import ComposerSelectionMenu from "../lib/ComposerSelectionMenu.svelte";
  import ChatComposer from "./chat/ChatComposer.svelte";
  import AlbumMosaic from "./chat/AlbumMosaic.svelte";
  import ReactionBar from "./chat/ReactionBar.svelte";
  import MessageBubble from "./chat/MessageBubble.svelte";
  import MessageReplyQuote from "./chat/MessageReplyQuote.svelte";
  import MessageBubbleChrome from "./chat/MessageBubbleChrome.svelte";
  import { ChatRenderCache } from "./chat/ChatRenderCache";
  import LinkPreviewBar from "../lib/LinkPreviewBar.svelte";
  import MessageSummary from "../lib/MessageSummary.svelte";
  import AiTextTools from "../lib/AiTextTools.svelte";
  import { firstPreviewUrl, previewDefaults, previewForText } from "../lib/linkPreview";
  import type { LinkPreviewOptions } from "../lib/ipc";
  import MessageInfoModal, { type MessageInfoViewState } from "../lib/MessageInfoModal.svelte";
  import ServiceMediaCard from "./chat/ServiceMediaCard.svelte";
  import { createMessageSeenQueries } from "../lib/messageSeen";
  import { forumApi, forumDraftKey, GENERAL_TOPIC_ID, type ForumTopic } from "../lib/forum";
  import { tick, flushSync, onDestroy, untrack } from "svelte";
  import type { MessageJump } from "../lib/messageJump";
  import { runHistoryPageFlight } from "../lib/historyFlight";
  import { chatHistoryChanged } from "../lib/chatActivityUpdates";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { allowedLinkHref } from "../lib/richText";
  import { EST_ROW_H, OVERSCAN_PX } from "../lib/windowing";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import { progressMotion } from "../lib/progressMotion";
  import { isUiMotionAllowed, uiMotionDuration } from "../lib/uiMotion";
  import { notifySmoothScrollShift, smoothWheel, stopSmoothScroll } from "../lib/smoothScroll";
  import { startTimelineJump } from "../lib/timelineJumpMotion";
  import { isMotionRestricted } from "../lib/liquidGlass/motionPolicy";
  import { pageVisible } from "../lib/viewport.svelte";
  import { DialogMediaPreloader, mediaPreloadEligible } from "../lib/dialogMediaPreloader";
  import { canReadUnderGhost } from "../lib/ghostReadExceptions.svelte";
  import { updater } from "../lib/updater.svelte";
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
    preloadMessageImageUrl,
    escapeLinkLabel,
    type AccountJob,
    type AppSettings,
    type ApproxActivity,
    type ChannelStatus,
    type LocalChannelRow,
    type ChatUiEvent,
    type Dialog,
    type DraftUpdate,
    type InlineButton,
    type LastSeen,
    type LocalMessagePin,
    type Message,
    type MessageReactionEntry,
    type MessageTechnicalDetails,
    type AiTextResult,
    type PinnedSummary,
    type QuotePreview,
    type ReadParticipant,
    type Revision,
    type GithubLookupResult,
    type TypingAction,
    type WikiLookupResult,
    typingText,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import ClientBadges from "../lib/ClientBadges.svelte";
  import CustomEmoji from "../lib/CustomEmoji.svelte";
  import { settings as prefs, saveSettings, visualTransition } from "../lib/settings.svelte";
  import MessageImage, { evictIdlePhotos } from "../lib/MessageImage.svelte";
  import { canReplaceMessageMedia } from "../lib/mediaEditing";
  import { allowMessageCacheLoad, beginMessageCacheEviction, messageCacheState } from "../lib/messageMediaCache.svelte";
  import type { ViewerState } from "../lib/MediaViewer.svelte";
  import { portalToOverlays } from "../lib/portal";
  import { lazyComponent } from "../lib/lazy.svelte";
  import { downloadRegistry } from "../lib/downloadRegistry.svelte";
  import { isValidPrivacySlot } from "../lib/ghostModeState";
  import { findActiveLyricIndex, lyricsTrackKey, syncedLyricsStore } from "../lib/syncedLyrics";
  import {
    beginMessageSwipe,
    cancelMessageSwipe,
    endMessageSwipe,
    isMessageSwipeTargetInteractive,
    moveMessageSwipe,
    type MessageSwipeSession,
  } from "../lib/gestures/messageSwipe";
  import RoundVideo from "../lib/RoundVideo.svelte";
  import RichText, { type MentionAvatarInfo } from "../lib/RichText.svelte";
  import WebPreviewCard from "../lib/WebPreviewCard.svelte";
  import { rewriteBetterPreviewLinks } from "../lib/betterPreviews";
  import { startAudioFadeIn } from "../lib/audioCrossfade";
  import {
    extractGithubTargetHint,
    extractWikiQueryHint,
    formatGithubInsertText,
    formatWikiInsertText,
    parseComposerLookupCommand,
    type ComposerLookupCommand,
  } from "../lib/quickLookup";
  import RichMessageBlocks from "../lib/RichMessageBlocks.svelte";
  import { outboxApi, OutboxConfirmations, type QueueEntry } from "../lib/outbox";
  import {
    beginOutgoingRetry,
    endOutgoingRetry,
    failedOutgoingForScope,
    findFailedOutgoing,
    recordFailedOutgoing,
    removeFailedOutgoing,
    sameOutgoingScope,
    type FailedOutgoingRecord,
    type OutgoingScope,
  } from "../lib/failedOutgoing.svelte";
  import type { RichDocument } from "../lib/richMessage";
  import NeuralText from "../lib/NeuralText.svelte";
  import UndoSendBar from "../lib/UndoSendBar.svelte";
  import InlineKeyboard from "../lib/InlineKeyboard.svelte";
  import { localIsoDate, toLocalDateTimeInput } from "../lib/chatSchedule";
  import { chatDayWindow } from "../lib/chatDayWindow";
  import Confirm from "../lib/Confirm.svelte";
  import Icon from "../lib/Icon.svelte";
  import InlineBotOverlay from "../lib/InlineBotOverlay.svelte";
  import { formatLookerStatus, getLookerEntry } from "../lib/theLooker.svelte";
  import { extractCurrencyMatches } from "../lib/currencyLens";
  import { openCurrencyPopover } from "../lib/currencyPopoverState.svelte";

  const MediaViewerLazy = lazyComponent(() => import("../lib/MediaViewer.svelte"));
  const CommentsPanelLazy = lazyComponent(() => import("../lib/CommentsPanel.svelte"));
  const FullAudioPlayerModalLazy = lazyComponent(() => import("../lib/FullAudioPlayerModal.svelte"));
  const LocalPdfViewerModalLazy = lazyComponent(() => import("../lib/LocalPdfViewerModal.svelte"));
  const SavedSourcesPanelLazy = lazyComponent(() => import("../lib/SavedSourcesPanel.svelte"));
  const ScheduledQueueModalLazy = lazyComponent(() => import("../lib/ScheduledQueueModal.svelte"));
  const SendFilesLazy = lazyComponent(() => import("../lib/SendFiles.svelte"));
  const PhotoPickerModalLazy = lazyComponent(() => import("../lib/PhotoPickerModal.svelte"));
  const RichEditorModalLazy = lazyComponent(() => import("../lib/RichEditorModal.svelte"));
  const EmojiPickerLazy = lazyComponent(() => import("../lib/EmojiPicker.svelte"));
  const CreatePollModalLazy = lazyComponent(() => import("../lib/CreatePollModal.svelte"));
  const ScheduleSendModalLazy = lazyComponent(() => import("../lib/ScheduleSendModal.svelte"));
  const VoiceRecorderLazy = lazyComponent(() => import("../lib/VoiceRecorder.svelte"));
  import { getRecentToastAnchor, showToast, type ToastAnchor } from "../lib/notify.svelte";
  import { createChatPreferences } from "../lib/chatPreferences";
  import { screenMask } from "../lib/streamer";
  import { buildMenuQuickActions, closeMenu, closeMenuForOwner, contextMenu, openMenu, type MenuItem } from "../lib/menu.svelte";
  import { offWindowStrippedIds } from "../lib/ramLighten";
  import { ariaModalOpen, foreignLayerOpen, modalOpen, notifyOverlayMutationSubscribers, subscribeOverlayMutations, trapFocusInContainer } from "../lib/overlay";
  import {
    cleanTextUrls,
    cleanUrlForOpen,
    cleanTrackingUrl,
    getUrlCleanerForOpen,
  } from "../lib/urlCleanerLazy";
  import { setTrackingSettings } from "../lib/trackingSettings";
  import { answerPercent, pollPreviewVisible } from "../lib/poll";
  import { liquidGlass, overscroll, squish } from "../lib/liquidGlass";
  import { floatingWindow } from "../lib/floatingWindow";
  import { collapseSpamItems, type SpamCollapsedItem } from "../lib/antiSpam";
  import { type ChatItem as Item } from "../lib/chatTimeline";
  import { createIdleTimer } from "../lib/idleTimer";
  import { applyDeletedReplyQuote } from "../lib/deletedReplyQuote";
  import TextFilePreview from "../lib/TextFilePreview.svelte";
  import { isTextPreviewableFile } from "../lib/textPreview";
  import { extractTrailingInlineMath } from "../lib/inlineMath";
  import { getCompiledKeywordRadar, matchKeywordRadar } from "../lib/keywordRadar";
  import { maskMessageSpoilers as maskTextSpoilers, safeSpoilerPreview } from "../lib/spoilerPreview";
  import {
    commitGroupMentionCooldown,
    expandGroupMentions,
    findCooldownTriggerWait,
    groupMentionPending,
    reserveGroupMentionIds,
    hasUnprotectedAllMention,
    loadGroupMentions,
    replaceUnprotectedAllMentions,
  } from "../lib/groupMentions";
  import { detectRoundClientFromFilename, formatRoundReport, roundClientFromReport, type RoundClientTag } from "../lib/roundDetector";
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
    getPeerKeyFingerprint,
    hasP2pEnvelopePrefix,
    hasPeerKey,
    hasQueuedKeyOffer,
    isPeerKeyVerified,
    markKeyOfferQueued,
    markOwnKeyOfferSent,
    parseP2pEnvelope,
    reconcileDeliveredP2pMessages,
    syncQueuedKeyOfferWithOutbox,
    verifyPeerKey,
  } from "../lib/p2pCrypto";
  import { formatChatDay } from "../lib/chatDay";
  import { mergeMessagePins } from "../lib/messagePins";
  import {
    DELETED_AT_LABEL,
    formatMessageDetailsJson,
    sanitizeDetailsExport,
  } from "../lib/messageDetails";
  import {
    assessLinkForOpen,
    assessWebLink,
    openCheckedLink,
    describeLinkReasons,
    extractUrlsFromTextAndEntities,
    isWebPreviewConcealed,
    type LinkDecision,
    type LinkOpenRequest,
  } from "../lib/linkGuard";
  import { roundPlayback } from "../lib/roundPlayback.svelte";
  import { claimChatPlayback, releaseChatPlayback } from "../lib/chatPlayback";
  import { saveSettings as savePrefs } from "../lib/settings.svelte";
  import { resolveKey, type Overrides } from "../lib/commandsCatalog";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  const InstantViewModalLazy = lazyComponent(() => import("../lib/InstantViewModal.svelte"));

  let {
    dialog,
    slot,
    onread,
    readBlocked = false,
    suspended = false,
    localChannel = false,
    savedLocalChannel = undefined,
    getLocalListRevision,
    onlocalchannelchange = undefined,
    paneKey = null,
    onlocalview = undefined,
    onsent,
    oninfo,
    onforward,
    onopenchat,
    onopenprofile,
    now,
    typing = null,
    otherUnreadCount = 0,
    onnextunread,
    initialDraft = "",
    ondraft,
    onacceptdraft,
    jumpTo = null,
    onjumped,
    appSettings = null,
    commandOverrides = {},
    chatPreferences = createChatPreferences(
      () => !destroyed,
      (saved) => { localTranslationEnabled = Boolean(saved.autoTranslateChatsBySlot?.[accountSlot]?.includes(peerId)); },
      () => !masked,
    ),
    onclean,
    forumTopic = null,
    onforum,
    onforumresult,
    onforumread,
    selfName = "",
    selfUsername = null,
    onopensettings = undefined,
    mentionLookup = null,
  }: {
    /** Live app settings from Main; null keeps the open() snapshot. */
    appSettings?: AppSettings | null;
    commandOverrides?: Overrides;
    chatPreferences?: ReturnType<typeof createChatPreferences>;
    onopensettings?: (tab: SettingsTab) => void;
    mentionLookup?: ReadonlyMap<string, MentionAvatarInfo> | null;
    selfName?: string;
    selfUsername?: string | null;
    /** Scroll to this message once the history is loaded. */
    jumpTo?: MessageJump | null;
    onjumped: (request: MessageJump) => void;
    /** Unsent text left in this chat earlier. */
    initialDraft?: string;
    /** Legacy text first while Main migrates; the second argument is the immutable captured draft payload. */
    ondraft: (text: string, update?: DraftUpdate) => void;
    onacceptdraft?: (update: DraftUpdate) => void;
    /** Open another chat: by @username (mentions, t.me links) or by ID. */
    onopenchat: (target: { username?: string; id?: number }) => void;
    onopenprofile?: (id: number) => void;
    /** The user wants to forward these messages of this chat. */
    onforward: (ids: number[], dropAuthor?: boolean, requireConfirmation?: boolean) => void;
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
    /** Main can cover the chat before the overlay exists in the DOM. */
    readBlocked?: boolean;
    /** A parked primary pane stays mounted but must not read or load media. */
    suspended?: boolean;
    /** A device-local preview must never send a Telegram read receipt. */
    localChannel?: boolean;
    /** The local list can change while its channel is still open in this pane. */
    savedLocalChannel?: LocalChannelRow | null;
    getLocalListRevision?: () => number;
    onlocalchannelchange?: (
      dialog: Dialog, slot: string, action: "joined" | "added" | "removed" | "refresh" | "read", snapshot?: LocalChannelRow,
    ) => void;
    paneKey?: string | null;
    /** Reports the highest message ID actually visible at the bottom of the viewport in Ghost Mode. */
    onlocalview?: (peerId: number, maxId: number) => void;
    onsent: (message: Message) => void;
    oninfo: () => void;
    onclean?: () => void;
    forumTopic?: ForumTopic | null;
    onforum?: () => void;
    onforumresult?: (topicId: number, messageId: number) => void;
    onforumread?: (topicId: number, maxId: number) => void;
  } = $props();

  // The selected chat can change before Svelte replaces the bound instance.
  // svelte-ignore state_referenced_locally
  export const mountedPaneKey = paneKey;

  // Main keys the mounted chat by account, peer and topic.
  // svelte-ignore state_referenced_locally
  const topicId = forumTopic?.id ?? null;
  const scopeUnread = $derived(forumTopic?.unread ?? dialog.unread);
  // Live deliveries and retained messages can sit outside the contiguous
  // server page. Only the server cursor tells us where to resume paging.
  let historyBeforeId: number | null = null;
  let historyHeadId: number | null = null;
  let topicReadSent = 0;

  const PAGE = 50;
  // Props can outlive an async continuation by one microtask; this immutable
  // copy is the account every send from this mounted chat must keep using.
  // svelte-ignore state_referenced_locally
  const accountSlot = slot;
  // svelte-ignore state_referenced_locally
  const peerId = dialog.id;
  const menuOwner = Symbol("chat");
  const { revocablePromise, revokeAll } = createRevocableScope();

  /** How the backend names a custom emoji reaction: this, then its document ID. */
  const CUSTOM = "custom:";
  /** A paid (Telegram Stars) reaction: shown, but never set from here. */
  const PAID = "paid";

  /**
   * The reactions to draw. Unless custom emoji are switched on, they are not
   * fetched at all and are counted together as one sparkle.
   */
  function shownReactions(list: Message["reactions"]): Message["reactions"] {
    if (!list.length || prefs.customEmoji) return list;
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

  const renderCache = new ChatRenderCache();
  const aggregateReactions = (parts: Message[]) => renderCache.aggregateReactions(parts);
  /** Start fetching older messages this close to the top, in pixels. */
  const LOAD_MARGIN = 300;
  /** Closer than this to the end counts as "at the bottom". Small: a wide margin
   *  re-pins the view on every content resize while the user scrolls near the
   *  end, trapping them at the bottom. */
  const BOTTOM_MARGIN = 8;
  const URL_PATTERN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

  // Oldest first, the order they are drawn in.
  let messages = $state.raw<Message[]>([]);
  // Consumed once on row mount. A backfill, a virtual remount or a delayed
  // outbox acknowledgement must never replay a bubble's entrance.
  const arrivals = new Map<number, { at: number; typing: boolean; finish?: () => void }>();
  const MAX_ARRIVALS = 4;
  function queueArrival(message: Message, typeText = false) {
    if (
      destroyed || !atBottom || message.id <= (messages.at(-1)?.id ?? 0) ||
      Math.abs(Date.now() / 1000 - message.date) > 15 || !isUiMotionAllowed()
    ) return;
    if (arrivals.size >= MAX_ARRIVALS) {
      const oldest = arrivals.keys().next().value;
      if (oldest !== undefined) {
        arrivals.get(oldest)?.finish?.();
        arrivals.delete(oldest);
      }
    }
    const typing = typeText && !message.edited && !message.entities.length && shouldAnimateTyping(message);
    arrivals.set(message.id, { at: performance.now(), typing });
  }
  let saveDeleted = $state(false);
  let saveTtl = $state(false);
  /** Ghost read: burning an INCOMING ephemeral still sends a read receipt
   * (the deliberate exception that starts the server's destroy timer), so
   * the burn Confirm must warn about it when this is on. */
  let ghostProfile = $state(false);
  const ghostRead = $derived(ghostProfile && !canReadUnderGhost(accountSlot, peerId));
  let ghostReadOnVoice = $state(false);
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
      ghostProfile = eff.ghostRead;
    }
    ghostReadOnVoice = appSettings.ghostReadOnVoice;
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
  const chatTranslations = createChatTranslations({
    peerId: () => peerId,
    slot: () => accountSlot,
    mountJob: () => mountJob,
    destroyed: () => destroyed,
    isCurrent: (job) => jobLive(job),
    messageById: (id) => messageById(id),
    revocablePromise,
  });
  const {
    translations,
    translatingIds,
    pollTranslations,
    translatingPollIds,
    autoTranslateTried,
    translateReqVersions,
    pollTranslateReqVersions,
    autoTranslationRequests,
  } = chatTranslations;
  const summaryRequested = new SvelteSet<number>();
  const messageSummaryCache = {
    generation: 0,
    values: new Map<string, AiTextResult>(),
    pending: new Map<string, Promise<AiTextResult>>(),
  };
  let aiToolsOpen = $state(false);
  let localTranslationEnabled = $state<boolean>();
  const autoTranslateEnabled = $derived(
    chatPreferences.pending("translate", accountSlot, peerId) ?? localTranslationEnabled ??
    Boolean(appSettings?.autoTranslateChatsBySlot?.[accountSlot]?.includes(peerId)),
  );
  let pendingMediaConfirm = $state<{
    files: File[];
    caption: string;
    asPhoto: boolean;
    itemSpoilers: boolean[];
    kind: "sticker" | "gif";
  } | null>(null);
  let adminConfirm = $state<{ kind: "kick" | "ban" | "purge"; userId: number; label: string } | null>(null);
  type GroupAdminRightsState =
    | { status: "idle" }
    | { status: "loading" }
    | { status: "error" }
    | { status: "ready"; canMute: boolean; canKick: boolean; canBan: boolean; canPurge: boolean };
  let groupAdminRights = $state<GroupAdminRightsState>({ status: "idle" });
  let groupAdminRightsGen = 0;
  let pendingMemberMenu: { items: MenuItem[]; userId: number; label: string } | null = null;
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
    if (!recording) return;
    const release = updater.holdVoiceRecording();
    let active = true;
    void VoiceRecorderLazy.load().then((component) => {
      if (!active || component) return;
      recording = false;
      showToast("Не удалось открыть диктофон. Попробуйте записать ещё раз.", "error");
    });
    return () => {
      active = false;
      release();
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
    if (emojiOpen) void EmojiPickerLazy.load();
    if (photoPickerOpen) void PhotoPickerModalLazy.load();
    if (picked || mediaReplacement) void SendFilesLazy.load();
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
    avatarHoldOpened = false;
    cancelAvatarHold();
    const synth = new MouseEvent("contextmenu", { clientX: event.clientX, clientY: event.clientY, cancelable: true });
    avatarHoldTimer = setTimeout(() => {
      avatarHoldTimer = null;
      avatarHoldOpened = true;
      openMemberAdminMenu(synth, userId, label);
    }, 500);
  }

  let avatarHoldOpened = false;
  function openSenderProfile(event: MouseEvent, id: number | null) {
    event.stopPropagation();
    if (avatarHoldOpened) {
      avatarHoldOpened = false;
      return;
    }
    if (id === null || !Number.isSafeInteger(id) || id === 0) return;
    if (onopenprofile) onopenprofile(id);
    else onopenchat({ id });
  }

  /** A profile's primary action lands in the editor, or in the read-only timeline. */
  export function focusConversation() {
    if (masked || suspended || updater.editingPausedForInstall) return;
    const writable = !forumTopic?.closed && (dialog.kind !== "channel" || channelStatus?.canPost);
    const target = writable && input?.isConnected && !input.disabled && !input.readOnly ? input : scroller;
    if (target && !target.closest("[inert], [aria-hidden=true]")) target.focus({ preventScroll: true });
  }

  export function focusComposer() {
    if (!masked && !updater.editingPausedForInstall) input?.focus({ preventScroll: true });
  }

  $effect(() => {
    const job = startAccountJob(accountSlot);
    cachedSelfId = null;
    void resolveSelfPeerId().then((id) => {
      if (jobLive(job)) cachedSelfId = id;
    });
  });

  const translationScope = $derived(JSON.stringify([
    accountSlot, dialog.id, topicId, appSettings?.translationProvider, appSettings?.translationTargetLang,
    appSettings?.translationKeepMarkdown,
    appSettings?.translationProvider === "llm" && [appSettings.llmProvider, appSettings.llmModel,
      appSettings.llmBaseUrl, appSettings.llmSystemPrompt, appSettings.llmTemperatureTenths],
  ]));
  const clearTranslationState = chatTranslations.clear;
  const forgetTextTranslation = chatTranslations.forgetText;
  const forgetPollTranslation = chatTranslations.forgetPoll;
  const itemTranslation = chatTranslations.itemTranslation;
  const translateSingleMessage = chatTranslations.translateMessage;
  const translateSinglePoll = chatTranslations.translatePoll;
  let lastResetKey = "";
  $effect(() => {
    const resetKey = [slot, dialog.id, forumTopic?.id ?? "all"].join(":");
    if (resetKey === lastResetKey) return;
    clearMediaReplacement();
    if (lastResetKey) {
      deletedDuringLoadIds.clear();
      pageChanges.clear();
      outboxMutations.clear();
    }
    lastResetKey = resetKey;
    cancelAvatarHold();
    pendingMediaConfirm = null;
    adminConfirm = null;
    groupAdminRights = { status: "idle" };
    groupAdminRightsGen += 1;
    pendingMemberMenu = null;
    pickedCaption = "";
  });

  $effect(() => {
    void translationScope;
    clearTranslationState();
  });

  function refreshDerivedSource(before: Message, after: Message | undefined) {
    if (!after) forgetRegex(before.id);
    else if ((before.text !== after.text || before.outgoing !== after.outgoing) && regexBatches.has(before.id)) {
      // Invalidate the old request, but don't briefly reveal a hidden row during a recheck.
      regexBatches.set(before.id, null);
      if (after.outgoing || !after.text.trim()) regexHiddenReasons.delete(before.id);
      else hasRegexEdits = true;
    }
    if (!after || (!before.deleted && after.deleted)) {
      previewRevisions.delete(before.id);
      forgetTextTranslation(before.id);
      forgetPollTranslation(before.id);
      return;
    }
    // The server page can replace a cached edit without emitting an edit event.
    // A vote or a view counter, on the other hand, does not change the source.
    if (before.text !== after.text || before.entities.length !== after.entities.length ||
        before.entities.some((e, i) => {
          const next = after.entities[i];
          return next.kind !== e.kind || next.offset !== e.offset || next.length !== e.length || next.target !== e.target;
        })) forgetTextTranslation(before.id);
    const a = before.poll, b = after.poll;
    if (a && (a.pollId !== b?.pollId || a.question !== b.question || a.solution !== b.solution ||
        a.answers.length !== b.answers.length || a.answers.some((entry, i) => entry.text !== b.answers[i].text))) {
      forgetPollTranslation(before.id);
    }
  }

  function prepareDerivedHead(next: Message[]) {
    if (!regexBatches.size && !previewRevisions.size && !translateReqVersions.size && !pollTranslateReqVersions.size &&
        !autoTranslateTried.size && !translations.size && !pollTranslations.size) return;
    let j = 0;
    for (const row of messages) {
      while (j < next.length && next[j].id < row.id) j++;
      const updated = next[j]?.id === row.id ? next[j] : undefined;
      if (updated !== row) refreshDerivedSource(row, updated);
    }
  }


  function toggleChatAutoTranslate() {
    if (masked || !jobLive(mountJob)) return;
    return chatPreferences.set("translate", accountSlot, peerId, !autoTranslateEnabled);
  }

  $effect(() => {
    void translationScope;
    chatTranslations.queueLatest(grouped, autoTranslateEnabled, mountJob);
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
        chatHistoryChanged(reqSlot, reqPeer, "removed");
        if (!destroyed && jobLive(job)) showToast(`${label}: сообщения удалены`);
      }
    } catch (err) {
      if (!destroyed && jobLive(job)) showToast(describeError(err));
    }
  }

  function buildMemberAdminMenuItems(
    userId: number,
    label: string,
    rights: GroupAdminRightsState,
  ): MenuItem[] {
    const items: MenuItem[] = [
      {
        label: `Профиль ${label}`,
        icon: "user",
        action: () => {
          if (onopenprofile) onopenprofile(userId);
          else onopenchat({ id: userId });
        },
      },
    ];
    if (rights.status === "ready") {
      const modItems: MenuItem[] = [];
      if (rights.canMute) {
        modItems.push(
          {
            label: `Замутить ${label} (1 ч)`,
            icon: "chat-muted",
            action: () => void runMemberAdminAction("mute1h", userId, label),
          },
          {
            label: "Замутить (24 ч)",
            icon: "chat-muted",
            action: () => void runMemberAdminAction("mute24h", userId, label),
          },
        );
      }
      if (rights.canKick) {
        modItems.push({
          label: "Исключить (кик)",
          icon: "leave",
          danger: true,
          action: () => {
            adminConfirm = { kind: "kick", userId, label };
          },
        });
      }
      if (rights.canBan) {
        modItems.push({
          label: "Забанить",
          icon: "ban",
          danger: true,
          action: () => {
            adminConfirm = { kind: "ban", userId, label };
          },
        });
      }
      if (rights.canPurge) {
        modItems.push({
          label: "Удалить все сообщения участника",
          icon: "clear",
          danger: true,
          action: () => {
            adminConfirm = { kind: "purge", userId, label };
          },
        });
      }
      if (modItems.length > 0) {
        modItems[0] = { ...modItems[0], separator: true };
        items.push(...modItems);
      } else {
        items.push({
          label: "Нет прав модерации",
          icon: "shield",
          disabled: true,
          separator: true,
          action: () => {},
        });
      }
    } else if (rights.status === "error") {
      items.push({
        label: "Права модерации недоступны",
        icon: "alert-circle",
        disabled: true,
        separator: true,
        action: () => {},
      });
    } else {
      items.push({
        label: "Проверка прав…",
        icon: "clock",
        disabled: true,
        separator: true,
        action: () => {},
      });
    }
    return items;
  }

  function refreshPendingMemberMenu(rights: GroupAdminRightsState) {
    const pending = pendingMemberMenu;
    pendingMemberMenu = null;
    if (!pending || contextMenu.items !== pending.items) return;
    const updated = buildMemberAdminMenuItems(pending.userId, pending.label, rights);
    const synth = new MouseEvent("contextmenu", {
      clientX: contextMenu.x,
      clientY: contextMenu.y,
      cancelable: true,
    });
    openMenu(synth, updated, null, menuOwner);
  }

  function ensureGroupAdminRights() {
    if (dialog.kind !== "group" || groupAdminRights.status === "loading" || groupAdminRights.status === "ready") {
      return;
    }
    const reqPeer = peerId;
    const reqSlot = accountSlot;
    const job = startAccountJob(reqSlot);
    const gen = ++groupAdminRightsGen;
    groupAdminRights = { status: "loading" };
    void api
      .peerInfo(reqPeer, reqSlot)
      .then((info) => {
        if (destroyed || !jobLive(job) || peerId !== reqPeer || accountSlot !== reqSlot || groupAdminRightsGen !== gen) {
          return;
        }
        const flags = info.technical?.flags ?? [];
        const isSupergroup = info.technical?.peerType === "channel";
        const isCreator = flags.includes("creator");
        const canRestrict = isCreator || flags.includes("restrictMembers");
        const next: GroupAdminRightsState = {
          status: "ready",
          canMute: isSupergroup && canRestrict,
          canKick: isCreator || (isSupergroup && canRestrict),
          canBan: isSupergroup && canRestrict,
          canPurge: isSupergroup && canRestrict,
        };
        groupAdminRights = next;
        refreshPendingMemberMenu(next);
      })
      .catch(() => {
        if (destroyed || !jobLive(job) || peerId !== reqPeer || accountSlot !== reqSlot || groupAdminRightsGen !== gen) {
          return;
        }
        const next: GroupAdminRightsState = { status: "error" };
        groupAdminRights = next;
        refreshPendingMemberMenu(next);
      });
  }

  function openMemberAdminMenu(event: MouseEvent, userId: number, label: string) {
    if (destroyed || dialog.kind !== "group" || !Number.isSafeInteger(userId) || userId <= 0) return;
    if (userId === dialog.id || (cachedSelfId !== null && userId === cachedSelfId)) return;
    const shouldFetch = groupAdminRights.status === "idle" || groupAdminRights.status === "error";
    const displayState: GroupAdminRightsState = shouldFetch ? { status: "loading" } : groupAdminRights;
    const items = buildMemberAdminMenuItems(userId, label, displayState);
    openMenu(event, items, null, menuOwner);
    if (shouldFetch || groupAdminRights.status === "loading") {
      pendingMemberMenu = { items: contextMenu.items, userId, label };
      if (shouldFetch) ensureGroupAdminRights();
    }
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
  let receiptLoadStart: number | null = null;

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
  // A live update can arrive even before the cache returns. Keep only the
  // latest value per field until the current head request settles. Edits have
  // no topic id, so only apply them to rows confirmed by this chat's page.
  type HeadChange = {
    edit?: Message;
    reactions?: Message["reactions"];
    forwards?: number;
    mediaPath?: string | null;
    deletedAt?: number;
    delivered?: boolean;
  };
  let headChanges: Map<number, HeadChange> | null = null;

  function noteHeadChange(id: number, change: HeadChange) {
    if (headChanges) headChanges.set(id, { ...headChanges.get(id), ...change });
    // A delivery already lives in messages. Other events may target rows not
    // mounted yet by an older, around or gap page still in flight.
    if (!pendingPages || change.delivered) return;
    const previous = pageChanges.get(id);
    if (!previous && pageChanges.size >= 2048) {
      // Bound memory if a request stalls. Refetch invalidated snapshots.
      pageChanges.clear();
      pageGeneration++;
    }
    pageChanges.set(id, { ...previous, ...change, deletedAt: previous?.deletedAt ?? change.deletedAt });
  }

  function applyHistoryChange(row: Message, change?: HeadChange): Message {
    if (!change) return row;
    const updated = change.edit ? mergeEditedMessage(row, change.edit) : row;
    return {
      ...updated,
      reactions: change.reactions ?? updated.reactions,
      forwards: change.forwards ?? updated.forwards,
      mediaPath: change.mediaPath === undefined ? updated.mediaPath : change.mediaPath,
      deleted: updated.deleted || change.deletedAt !== undefined,
      deletedAt: updated.deletedAt ?? change.deletedAt ?? null,
    };
  }

  function mergeHead(page: Message[], keepOlder = false): Message[] {
    // An already retained row can be absent from memory when a deletion
    // is replayed on startup. Preserve its local chip from the cache.
    const visiblePage = deletedDuringLoadIds.size
      ? page.filter((row) => row.deleted || !deletedDuringLoadIds.has(row.id))
      : page;
    const rows = mergeHistoryPage(messages, visiblePage);
    const first = page[0]?.id;
    if (first !== undefined && (keepOlder || headChanges?.size || burning.size)) {
      const present = new Set(rows.map((m) => m.id));
      for (const m of messages) {
        if (!present.has(m.id) && (burning.has(m.id) || (keepOlder && m.id < first) || headChanges?.get(m.id)?.delivered)) {
          rows.push(m);
        }
      }
      if (rows.length > present.size) rows.sort((a, b) => a.id - b.id);
    }
    if (!headChanges?.size) return rows;
    return rows.map((row) => applyHistoryChange(row, headChanges?.get(row.id)));
  }

  let headScroll: { top: number; moved: boolean } | null = null;
  let error = $state("");
  // svelte-ignore state_referenced_locally
  let draft = $state(initialDraft);
  let previewChoice = $state.raw<LinkPreviewOptions | null>(null);
  let savedPreviewChoice: LinkPreviewOptions | null = null;
  let editPreviewChanged = $state(false);
  const previewUrl = $derived(appSettings?.disableLinkPreviews ? null : firstPreviewUrl(draft));
  const draftPreview = $derived(previewUrl ? (previewChoice?.url === previewUrl ? previewChoice : previewDefaults(previewUrl)) : null);
  function changeDraftPreview(choice: LinkPreviewOptions) {
    previewChoice = choice;
    if (editing) { editPreviewChanged = true; editRevision++; }
  }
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
  /** Keep long checklist cards compact until the person asks to expand them. */
  const collapsedTodoIds = new SvelteSet<number>();
  // Legacy flattened checklists have no entity ranges. Explicitly reveal only
  // this revision, in this mounted account/peer/topic, and re-cover on mask.
  const legacyTodoReveals = new SvelteMap<number, string>();
  $effect(() => { if (masked) legacyTodoReveals.clear(); });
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
  let activeAudioKind = $state<string>("voice");
  let fullAudioOpen = $state(false);
  let audioEl = $state<HTMLAudioElement>();
  let cancelAudioFade: (() => void) | null = null;
  let skipBetterPreviewDraft = $state<string | null>(null);
  type LookupCardState = {
    kind: "wiki" | "github";
    query: string;
    lang: string;
    loading: boolean;
    source: "Wikipedia" | "GitHub";
    error: string;
    wiki: WikiLookupResult | null;
    github: GithubLookupResult | null;
  };
  let lookupCard = $state<LookupCardState | null>(null);
  let lookupTabsId = $state(++nextComposerLookupTabsId);
  let lookupInputEl = $state<HTMLInputElement | null>(null);
  let lookupSeq = 0;
  let lookupDraft = "";

  // An old card must never replace or send a newer draft.
  $effect(() => {
    if (lookupCard && draft !== lookupDraft) {
      lookupSeq += 1;
      lookupCard = null;
    }
  });

  function changeLookupFields(fields: Partial<Pick<LookupCardState, "lang" | "query">>) {
    if (!lookupCard) return;
    lookupSeq += 1;
    lookupCard = { ...lookupCard, ...fields, loading: false, error: "", wiki: null, github: null };
  }

  const betterPreviewMatch = $derived.by(() => {
    if (!prefs.betterPreviews || !draft || skipBetterPreviewDraft === draft) return null;
    const res = rewriteBetterPreviewLinks(draft);
    return res.rewrites.length > 0 ? res : null;
  });

  function openLookupPrompt(kind: "wiki" | "github", prefill = "", autoRun = false, focusInput = true) {
    lookupDraft = draft;
    const query = prefill.trim();
    const lang = lookupCard?.lang || "ru";
    lookupSeq += 1;
    lookupCard = {
      kind,
      query,
      lang,
      loading: false,
      source: kind === "wiki" ? "Wikipedia" : "GitHub",
      error: "",
      wiki: null,
      github: null,
    };
    if (autoRun && query) {
      void runComposerLookup(
        kind === "wiki" ? { kind: "wiki", query, lang } : { kind: "github", target: query },
      );
      return;
    }
    if (!focusInput) return;
    void tick().then(() => {
      lookupInputEl?.focus();
      lookupInputEl?.select();
    });
  }

  function handleLookupTabKeydown(event: KeyboardEvent, current: "wiki" | "github") {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home" ? "wiki" : event.key === "End" ? "github" : current === "wiki" ? "github" : "wiki";
    if (lookupCard && next !== lookupCard.kind) openLookupPrompt(next, lookupCard.query, false, false);
    void tick().then(() => document.getElementById(`lookup-tab-${lookupTabsId}-${next}`)?.focus());
  }

  function submitLookupPrompt(event?: Event) {
    event?.preventDefault();
    if (!lookupCard || lookupCard.loading) return;
    const query = lookupCard.query.trim();
    if (!query) {
      lookupCard = {
        ...lookupCard,
        error:
          lookupCard.kind === "wiki"
            ? "Введите запрос для поиска в Wikipedia"
            : "Введите логин GitHub или owner/repo",
      };
      lookupInputEl?.focus();
      return;
    }
    void runComposerLookup(
      lookupCard.kind === "wiki"
        ? { kind: "wiki", query, lang: lookupCard.lang }
        : { kind: "github", target: query },
    );
  }

  async function runComposerLookup(cmd: ComposerLookupCommand) {
    lookupDraft = draft;
    const seq = ++lookupSeq;
    const source = cmd.kind === "wiki" ? "Wikipedia" : "GitHub";
    const query = cmd.kind === "wiki" ? cmd.query : cmd.target;
    const lang = cmd.kind === "wiki" ? (cmd.lang ?? lookupCard?.lang ?? "ru") : (lookupCard?.lang ?? "ru");
    lookupCard = {
      kind: cmd.kind,
      query,
      lang,
      loading: true,
      source,
      error: "",
      wiki: null,
      github: null,
    };
    try {
      if (cmd.kind === "wiki") {
        const wiki = await api.lookupWikiSummary(cmd.query, cmd.lang ?? lang);
        if (destroyed || seq !== lookupSeq) return;
        lookupCard = {
          kind: "wiki",
          query,
          lang: wiki.lang || lang,
          loading: false,
          source,
          error: "",
          wiki,
          github: null,
        };
      } else {
        const github = await api.lookupGithubInfo(cmd.target);
        if (destroyed || seq !== lookupSeq) return;
        lookupCard = {
          kind: "github",
          query,
          lang,
          loading: false,
          source,
          error: "",
          wiki: null,
          github,
        };
      }
    } catch (err) {
      if (destroyed || seq !== lookupSeq) return;
      lookupCard = {
        kind: cmd.kind,
        query,
        lang,
        loading: false,
        source,
        error: describeError(err),
        wiki: null,
        github: null,
      };
    }
  }

  function applyLookupCard(sendImmediately: boolean) {
    if (!lookupCard || lookupCard.loading) return;
    const formatted = lookupCard.wiki
      ? formatWikiInsertText(lookupCard.wiki)
      : lookupCard.github
        ? formatGithubInsertText(lookupCard.github)
        : "";
    lookupCard = null;
    if (!formatted) return;
    draft = formatted;
    if (sendImmediately) {
      // Capture the same revision the editor publishes after inserting the card.
      flushSync();
      void send();
    } else {
      void tick().then(() => input?.focus());
    }
  }
  const isVoicePlayerKind = $derived(activeAudioKind === "voice" || activeAudioKind === "round");
  const VALID_PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
  function normalizePlaybackRate(rate: number): number {
    return (VALID_PLAYBACK_RATES as readonly number[]).includes(rate) ? rate : 1;
  }
  let playbackRate = $state<number>(normalizePlaybackRate(prefs.voicePlaybackRate));
  /** The round video note currently playing (only one at a time). */
  let roundActive = $state<number | null>(null);
  let instantViewUrl = $state<string | null>(null);
  const markedVoiceReadIds = new Set<number>();
  const failedStreamKeys = new Set<string>();
  const regexHiddenReasons = new SvelteMap<number, string>();
  // A null token marks an edited message that was already checked or queued.
  const regexBatches = new Map<number, { pending: boolean } | null>();
  let hasRegexEdits = false;
  let lastRegexRuleKey = "";

  function forgetRegex(id: number) {
    if (regexBatches.delete(id)) regexHiddenReasons.delete(id);
  }

  function evictMessageMetadataById(id: number, msgPeerId = peerId) {
    rowHeights.delete(id);
    previewRevisions.delete(id);
    forgetRegex(id);
    forgetTextTranslation(id);
    forgetPollTranslation(id);
    autoTranslateTried.delete(id);
    autoTranslationRequests.delete(id);
    markedVoiceReadIds.delete(id);
    const key = `${accountSlot}:${msgPeerId}:${id}`;
    failedStreamKeys.delete(key);
    if (roundDeviceTags.has(key)) {
      const nextTags = new Map(roundDeviceTags);
      nextTags.delete(key);
      roundDeviceTags = nextTags;
    }
    if (transcripts.has(id)) {
      const nextTranscripts = new Map(transcripts);
      nextTranscripts.delete(id);
      transcripts = nextTranscripts;
    }
    if (transcribingIds.has(id)) {
      const nextBusy = new Set(transcribingIds);
      nextBusy.delete(id);
      transcribingIds = nextBusy;
    }
    if (revealedAdIds.has(id)) {
      const next = new Set(revealedAdIds);
      next.delete(id);
      revealedAdIds = next;
    }
    if (revealedPluginIds.has(id)) {
      const next = new Set(revealedPluginIds);
      next.delete(id);
      revealedPluginIds = next;
    }
    if (liveStreamIds.has(id)) {
      const next = new Set(liveStreamIds);
      next.delete(id);
      liveStreamIds = next;
    }
    if (id !== activeAudioId && id in audio) delete audio[id];
    if (id in saves && !saves[id]?.busy) delete saves[id];
  }

  function pruneMetadataToLiveMessages(liveMessages: readonly Message[]) {
    if (
      !markedVoiceReadIds.size && !failedStreamKeys.size && !roundDeviceTags.size &&
      !transcripts.size && !transcribingIds.size && !revealedAdIds.size &&
      !revealedPluginIds.size && !liveStreamIds.size && !autoTranslateTried.size &&
      !autoTranslationRequests.size && !previewRevisions.size && !regexBatches.size &&
      !translations.size && !pollTranslations.size
    ) return;
    const liveIds = new Set<number>();
    for (let i = 0; i < liveMessages.length; i++) liveIds.add(liveMessages[i].id);
    for (const id of markedVoiceReadIds) if (!liveIds.has(id)) markedVoiceReadIds.delete(id);
    for (const k of failedStreamKeys) {
      const id = Number(k.slice(k.lastIndexOf(":") + 1));
      if (!liveIds.has(id)) failedStreamKeys.delete(k);
    }
    if (roundDeviceTags.size) {
      let nextTags: Map<string, RoundClientTag> | null = null;
      for (const k of roundDeviceTags.keys()) {
        const id = Number(k.slice(k.lastIndexOf(":") + 1));
        if (!liveIds.has(id)) {
          nextTags ??= new Map(roundDeviceTags);
          nextTags.delete(k);
        }
      }
      if (nextTags) roundDeviceTags = nextTags;
    }
    if (transcripts.size) {
      let nextTr: Map<number, { text: string; open: boolean }> | null = null;
      for (const id of transcripts.keys()) {
        if (!liveIds.has(id)) {
          nextTr ??= new Map(transcripts);
          nextTr.delete(id);
        }
      }
      if (nextTr) transcripts = nextTr;
    }
    if (transcribingIds.size) {
      let nextBusy: Set<number> | null = null;
      for (const id of transcribingIds) {
        if (!liveIds.has(id)) {
          nextBusy ??= new Set(transcribingIds);
          nextBusy.delete(id);
        }
      }
      if (nextBusy) transcribingIds = nextBusy;
    }
    if (revealedAdIds.size) {
      let next: Set<number> | null = null;
      for (const id of revealedAdIds) {
        if (!liveIds.has(id)) {
          next ??= new Set(revealedAdIds);
          next.delete(id);
        }
      }
      if (next) revealedAdIds = next;
    }
    if (revealedPluginIds.size) {
      let next: Set<number> | null = null;
      for (const id of revealedPluginIds) {
        if (!liveIds.has(id)) {
          next ??= new Set(revealedPluginIds);
          next.delete(id);
        }
      }
      if (next) revealedPluginIds = next;
    }
    if (liveStreamIds.size) {
      let next: Set<number> | null = null;
      for (const id of liveStreamIds) {
        if (!liveIds.has(id)) {
          next ??= new Set(liveStreamIds);
          next.delete(id);
        }
      }
      if (next) liveStreamIds = next;
    }
    for (const id of autoTranslateTried) if (!liveIds.has(id)) autoTranslateTried.delete(id);
    for (const id of autoTranslationRequests.keys()) if (!liveIds.has(id)) autoTranslationRequests.delete(id);
    for (const id of previewRevisions.keys()) if (!liveIds.has(id)) previewRevisions.delete(id);
    for (const id of regexBatches.keys()) if (!liveIds.has(id)) forgetRegex(id);
    for (const id of translations.keys()) if (!liveIds.has(id)) forgetTextTranslation(id);
    for (const id of pollTranslations.keys()) if (!liveIds.has(id)) forgetPollTranslation(id);
  }

  $effect(() => {
    const target = isVoicePlayerKind ? prefs.voicePlaybackRate : prefs.audioPlaybackRate;
    const normalized = normalizePlaybackRate(target);
    if (playbackRate !== normalized) playbackRate = normalized;
  });

  $effect(() => {
    if (audioEl) audioEl.playbackRate = playbackRate;
  });

  // Evaluate only the last 200 eligible messages, oldest first. A batch token
  // is enough to reject stale replies after edits, rule changes or eviction.
  // Neither the cache nor the response callback retains message bodies.
  $effect(() => checkRegexMessages(mountJob));
  function checkRegexMessages(job: AccountJob, retryPending = false) {
    const presetIds = prefs.adRegexPresets ?? [];
    const customRules = prefs.adRegexCustom ?? [];
    const enabled = (presetIds.length || customRules.length) &&
      !isChatFilterExcluded(dialog.kind, prefs) && typeof window !== "undefined" &&
      "__TAURI_INTERNALS__" in window;
    const ruleKey = enabled ? JSON.stringify([presetIds, customRules]) : "";
    if (ruleKey !== lastRegexRuleKey) {
      lastRegexRuleKey = ruleKey;
      regexBatches.clear();
      regexHiddenReasons.clear();
    }
    if (!enabled || !messages.length || !jobLive(job)) return;

    let ids: number[] = [];
    let texts: string[] = [];
    // Older rows only need work after an edit or an interrupted request.
    const includeOlder = hasRegexEdits || retryPending;
    hasRegexEdits = false;
    for (let i = messages.length - 1, left = 200; i >= 0 && (left > 0 || includeOlder); i--) {
      const m = messages[i];
      if (m.outgoing || !m.text.trim()) continue;
      const recent = left-- > 0;
      const previous = regexBatches.get(m.id);
      const shouldCheck = previous === undefined ? recent : previous === null || (retryPending && previous.pending);
      if (!shouldCheck) continue;
      if (ids.length === 200) {
        matchRegexBatch(job, presetIds, customRules, ids, texts);
        ids = [];
        texts = [];
      }
      ids.push(m.id);
      texts.push(m.text);
    }
    if (ids.length) matchRegexBatch(job, presetIds, customRules, ids, texts);
  }

  function matchRegexBatch(job: AccountJob, presetIds: string[], customRules: string[], ids: number[], texts: string[]) {
    const batch = { pending: true };
    for (const id of ids) regexBatches.set(id, batch);
    ids.reverse();
    revocablePromise(api.filterMatchBatch(presetIds, customRules, texts.reverse())).then(
      ({ matches }) => {
        if (!jobLive(job)) return;
        batch.pending = false;
        if (regexHiddenReasons.size) {
          for (const id of ids) if (regexBatches.get(id) === batch) regexHiddenReasons.delete(id);
        }
        for (const hit of matches) {
          const id = ids[hit.index];
          if (!hit.matched || regexBatches.get(id) !== batch) continue;
          regexHiddenReasons.set(id, hit.packId
            ? `Фильтр (${hit.packId}): ${hit.rule ?? ""}`
            : `Фильтр: ${hit.rule ?? ""}`);
        }
      },
      () => {
        if (!jobLive(job)) return;
        for (const id of ids) if (regexBatches.get(id) === batch) forgetRegex(id);
      },
    );
  }

  // A pending download can outlive the element that should have been paused.
  // Withdraw the request too. Reopening the chat requires a fresh play gesture.
  $effect(() => {
    const covered = masked;
    if (!covered && pageVisible()) return;
    untrack(() => {
      pauseAudio();
      if (covered) {
        fullAudioOpen = false;
        roundActive = null;
        viewer = null;
        releaseViewerFlight();
      }
    });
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
  let savedDraft = $state("");
  // Re-opening the same row starts a new editing session even if the text matches.
  let editRevision = 0;
  let confirmDel = $state<{
    job: AccountJob;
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
  let roundDeviceTags = $state.raw<Map<string, RoundClientTag>>(new Map());
  let channelStatus = $state<ChannelStatus | null>(null);
  let channelJoinBusy = $state(false);
  let localChannelBusy = $state(false);
  const channelBusy = $derived(channelJoinBusy || localChannelBusy);
  const isSavedLocally = $derived(savedLocalChannel === undefined ? !!channelStatus?.isLocal : savedLocalChannel !== null);

  async function changeChannelSubscription(join: boolean) {
    const status = channelStatus;
    if (!status || status.joined || !status.isPublic || channelBusy || masked || !jobLive(mountJob)) return;
    const saved = savedLocalChannel;
    if (!join && (isSavedLocally ? !saved : !status.username)) return;
    const target = dialog;
    const job = mountJob;
    const notify = onlocalchannelchange;
    const current = () => jobLive(job) && peerId === target.id;
    channelJoinBusy = join;
    localChannelBusy = !join;
    try {
      if (join) {
        const next = await api.joinChannel(target.id, job.slot);
        if (!accountJobIsCurrent(job)) return;
        if (next.joined) notify?.(target, job.slot, "joined", next.isLocal ? undefined : saved ?? undefined);
        if (!current()) return;
        channelStatus = next;
        if (next.joined) showToast("Вы подписались на канал");
      } else if (saved) {
        const removed = await api.removeLocalChannel(target.id, saved.subscriptionId, job.slot);
        if (!accountJobIsCurrent(job)) return;
        const stillShown = savedLocalChannel?.subscriptionId === saved.subscriptionId;
        notify?.(target, job.slot, removed ? "removed" : "refresh", saved);
        if (!removed || !stillShown || !current()) return;
        channelStatus = { ...(channelStatus ?? status), isLocal: false };
        showToast("Удалено из локальных каналов");
      } else if (status.username) {
        const revision = getLocalListRevision?.();
        const { channel } = await api.addLocalChannel(status.username, job.slot, target.id);
        if (!accountJobIsCurrent(job)) return;
        if (channel.peerId !== target.id) {
          notify?.(target, job.slot, "refresh");
          return;
        }
        // A newer list can already reflect a refresh, removal or re-add. Main
        // still needs to retire the preview stub and reconcile with the store.
        const fresh = revision === getLocalListRevision?.();
        notify?.(target, job.slot, "added", fresh ? channel : undefined);
        if (!fresh || !current()) return;
        channelStatus = { ...(channelStatus ?? status), isLocal: true };
        showToast("Добавлено в локальные каналы");
      }
    } catch (err) {
      if (current() && !masked) error = describeError(err);
    } finally {
      if (current()) channelJoinBusy = localChannelBusy = false;
    }
  }
  let undoSendJob = $state<{
    mode: "delayed" | "revoke";
    text: string;
    reply: Message | null;
    source: string;
    sentIds: number[];
    linkPreview?: LinkPreviewOptions;
    mentionIds?: readonly string[];
    releaseMentions?: () => void;
    remainingMs: number;
    totalMs: number;
  } | null>(null);
  const pendingUndoDraft = $derived(undoSendJob?.mode === "delayed" ? undoSendJob.source : "");
  let undoSendTimer: ReturnType<typeof setInterval> | null = null;
  /** Burn confirmation for self-destructing messages (irreversible). */
  let confirmBurn = $state<{ job: AccountJob; ids: number[] } | null>(null);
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
    return job.ids.some((id) => messageById(id)?.outgoing === false);
  });
  /** AyuMode edit history overlay. Raw so a late fetch result can be dropped
   * by identity when the user closed the overlay meanwhile (as the viewer). */
  let revisionsOverlay = $state.raw<{
    messageId: number;
    items: Revision[];
    loading: boolean;
    error: string;
  } | null>(null);
  /** Local message-info card opened from the context menu (Screen 1 + #044). */
  type MessageInfoState = MessageInfoViewState;
  let messageInfo = $state.raw<MessageInfoState | null>(null);
  let infoSeq = 0;
  function closeMessageInfo() {
    infoSeq += 1;
    messageInfo = null;
  }
  /** Active channel post comments panel. */
  let commentsPost = $state.raw<Message | null>(null);
  let discussionGeneration = 0;

  function openDiscussion(post: Message | null) {
    discussionGeneration++;
    commentsPost = post;
  }

  function currentThread(job: AccountJob, generation: number, postId: number) {
    return jobLive(job) && generation === discussionGeneration && commentsPost?.id === postId &&
      dialog.id === peerId && slot === accountSlot;
  }

  let scroller = $state<HTMLDivElement>();
  let content = $state<HTMLDivElement>();
  let input = $state<HTMLTextAreaElement>();
  let inlineBotOverlay = $state<InlineBotOverlay>();
  let searchBtnEl = $state<HTMLButtonElement>();
  const sendMode = $derived(draft.trim() !== "" || Boolean(editing));
  let topChromeEl = $state<HTMLDivElement>();
  let bottomChromeEl = $state<HTMLDivElement>();
  let topInset = $state(0);
  let bottomInset = $state(0);

  // This component is re-created per chat (`{#key}` in Main), so the props
  // read here never change during its lifetime.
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
    revocablePromise(api.userApproxActivity(peerId, accountSlot)).then(
      (res) => {
        if (jobLive(job) && res && res.at > 0 && (!approxActivity || res.at >= approxActivity.at)) {
          approxActivity = res;
        }
      },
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


  // Same reasoning as above: constant for the lifetime of the component.
  // svelte-ignore state_referenced_locally
  const saved = dialog.kind === "saved";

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

  // Keep only this pane's current rows. Messages are replaced on edits and
  // reactions. Off-screen thumbnail release never changes the grouping.
  const grouped = $derived.by(() => {
    const hideFrom = appSettings?.hideBlockedMessages ? blockedPeersFor(accountSlot) : null;
    const hideReplies = appSettings?.hideBlockedReplies ?? false;
    const visible = hideFrom?.size
      ? messages.filter((message) => !hiddenByBlockList(
          message,
          hideFrom,
          hideReplies,
          hideReplies && message.replyToId !== null
            ? quoteForBlockList(message.replyToId, messageById(message.replyToId))
            : undefined,
        ))
      : messages;
    return renderCache.groups(visible, saved, showSenders);
  });

  const viewerMedia = $derived(
    viewer
      ? grouped
          .flatMap((item) => item.parts)
          .filter(
            (m) => m.kind === "photo" || m.kind === "video" || m.kind === "gif" || m.kind === "round",
          )
      : [],
  );
  const viewerIndex = $derived(
    viewer?.message ? viewerMedia.findIndex((m) => m.id === viewer!.message.id) : -1,
  );

  const chatFilterExcluded = $derived(isChatFilterExcluded(dialog.kind, prefs));
  let previousExactRows: Item[] | undefined;
  const items = $derived.by(() => {
    const previousExact = previousExactRows;
    previousExactRows = undefined;
    if (chatFilterExcluded) return grouped;
    const smartFlood = prefs.smartFloodCollapse;
    const isGroup = dialog.kind === "group" || dialog.kind === "channel";
    if (!prefs.antiSpamCollapse && !(smartFlood && isGroup)) return grouped;
    const rows = collapseSpamItems(grouped, prefs.antiSpamCollapse, expandedSpamKeys, { smartFlood, isGroup, previousExact });
    if (!(smartFlood && isGroup) && !expandedSpamKeys.size) previousExactRows = rows;
    return rows;
  });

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
      const safeText = maskTextSpoilers(part, " ");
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
    insertAtRange(match.start, match.end, match.value + suffix);
  }

  // Wave 3C: live onComposerChange plugin hook (strictly idle when no active plugin declares it).
  let lastPluginComposerDraft: string | null = null;
  $effect(() => {
    if (richEditorOpen || !pluginEngine.hasComposerHooks) {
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
  // Rebuild the prefix only when row structure (item count/keys/part counts)
  // or measured row heights change; edits, reactions and read-receipts that
  // preserve layout geometry reuse the existing prefix-height array.
  let prevLayoutKeys: number[] = [];
  let prevLayoutPartCounts: number[] = [];
  let prevLayoutHeightRev = -1;
  let prevLayout: { cum: Float64Array; total: number } | null = null;
  const layout = $derived.by(() => {
    const rev = rowHeightsRevision;
    if (
      prevLayout !== null &&
      rev === prevLayoutHeightRev &&
      items.length === prevLayoutKeys.length
    ) {
      let same = true;
      for (let i = 0; i < items.length; i++) {
        if (items[i].key !== prevLayoutKeys[i] || items[i].parts.length !== prevLayoutPartCounts[i]) {
          same = false;
          break;
        }
      }
      if (same) return prevLayout;
    }
    const cum = new Float64Array(items.length + 1);
    const keys = new Array<number>(items.length);
    const partCounts = new Array<number>(items.length);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      keys[i] = item.key;
      partCounts[i] = item.parts.length;
      cum[i + 1] = cum[i] + rowH(item.key);
    }
    prevLayoutKeys = keys;
    prevLayoutPartCounts = partCounts;
    prevLayoutHeightRev = rev;
    prevLayout = { cum, total: cum[items.length] };
    return prevLayout;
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
  // During a live append, mount the new tail on the first flush. Leave winTop
  // at the actual position for the read and upward-scroll guards until tick().
  let renderTail = $state(false);
  const tailTop = $derived(Math.max(0, layout.total + topInset + bottomInset - winHeight));
  const renderTop = $derived(renderTail ? tailTop : Math.min(winTop, tailTop));
  // Primitive window edges: Svelte 5 skips the windowed/#each recompute while
  // these numbers are unchanged, so a scroll inside the window stays cheap.
  const winStart = $derived(
    Math.min(items.length, Math.max(0, lowerBound(layout.cum, Math.max(0, renderTop - OVERSCAN_PX)) - 1)),
  );
  const winEnd = $derived(
    Math.min(items.length, Math.max(winStart, lowerBound(layout.cum, renderTop + winHeight + OVERSCAN_PX))),
  );
  // Reserve plugin work for the viewport first. Avoid extra searches when no hooks run.
  const visibleStart = $derived(pluginEngine.hasRenderHooks ? Math.max(0, lowerBound(layout.cum, renderTop) - 1) : 0);
  const visibleEnd = $derived(pluginEngine.hasRenderHooks ? lowerBound(layout.cum, renderTop + winHeight) : 0);
  const visibleRows = $derived(items.slice(winStart, winEnd));
  const mediaPreloader = new DialogMediaPreloader((target, signal) =>
    preloadMessageImageUrl(target.peerId, target.messageId, signal, target.slot));
  let preloadOnline = $state(typeof navigator === "undefined" || navigator.onLine);
  $effect(() => {
    const update = () => { preloadOnline = navigator.onLine; };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  });
  $effect(() => {
    const privacy = effectivePrivacy(appSettings, accountSlot);
    const enabled = !suspended && !timelineJourneyActive && appSettings !== null && prefs.autoloadImages && pageVisible() && preloadOnline && Boolean(accountSlot)
      && !privacy?.ghostRead && !privacy?.ghostTyping && !privacy?.ghostOnline;
    const before = items.slice(Math.max(0, winStart - 6), winStart).flatMap(row => row.parts).slice(-6).reverse();
    const after = items.slice(winEnd, winEnd + 12).flatMap(row => row.parts).slice(0, 12);
    const targets = [...after, ...before].filter(row => mediaPreloadEligible(row)
      && messageCacheState(accountSlot, peerId, row.id) === null)
      .map(row => ({ slot: accountSlot, peerId, messageId: row.id }));
    mediaPreloader.update(targets, enabled);
  });
  onDestroy(() => mediaPreloader.dispose());
  const topPad = $derived(layout.cum[winStart]);
  const bottomPad = $derived(Math.max(0, layout.total - layout.cum[winEnd]));

  let floatingDayVisible = $state(false);
  let floatingDayHovered = $state(false);
  let floatingDayFocused = $state(false);
  const floatingDayTimer = createIdleTimer(1500, () => {
    if (!floatingDayHovered && !floatingDayFocused) floatingDayVisible = false;
  });

  function showFloatingDay() {
    if (items.length === 0) {
      floatingDayVisible = false;
      floatingDayTimer.cancel();
      return;
    }
    floatingDayVisible = true;
    floatingDayTimer.schedule();
  }

  // Keep date formatting and the popover stable while a row slides past.
  const floatingTimestamp = $derived.by(() => {
    if (items.length === 0) return null;
    const topInsetPx = topInset > 0 ? topInset : (topChromeEl?.offsetHeight ?? 0);
    const probe = Math.max(0, winTop + topInsetPx);
    const lb = lowerBound(layout.cum, probe);
    const idx = Math.min(
      items.length - 1,
      Math.max(0, lb > 0 && (lb >= layout.cum.length || layout.cum[lb] > probe) ? lb - 1 : lb),
    );
    return items[idx].first.date;
  });
  const floatingDayInfo = $derived.by(() => {
    const date = floatingTimestamp;
    if (date === null) return null;
    return { label: formatChatDay(formatDay(date), date, prefs.chatWeekdayMode), dayKey: dayKey(date), date };
  });

  let dateJumpOpen = $state(false);
  let dateJumpCustom = $state("");
  let scheduleOpen = $state(false);
  let richEditorOpen = $state(false);
  let p2pMenuOpen = $state(false);
  let p2pFingerprint = $state<string | null>(null);
  let p2pStateTick = $state(0);

  $effect(() => {
    void p2pStateTick;
    if (!p2pMenuOpen || dialog.kind !== "user") {
      p2pFingerprint = null;
      return;
    }
    const slot = accountSlot;
    const pid = peerId;
    if (!hasPeerKey(slot, pid)) {
      p2pFingerprint = null;
      return;
    }
    let cancelled = false;
    void getPeerKeyFingerprint(slot, pid)
      .then((fp) => {
        if (!cancelled) p2pFingerprint = fp;
      })
      .catch(() => {
        if (!cancelled) p2pFingerprint = null;
      });
    return () => {
      cancelled = true;
    };
  });

  async function confirmP2pPeerKey() {
    if (p2pBusy || dialog.kind !== "user") return;
    const job = startAccountJob(accountSlot);
    p2pBusy = true;
    try {
      await verifyPeerKey(accountSlot, peerId, p2pFingerprint ?? undefined);
      if (destroyed || !jobLive(job)) return;
      p2pStateTick += 1;
      showToast("Отпечаток P2P-ключа подтверждён");
    } catch (err) {
      if (!destroyed && jobLive(job)) error = describeError(err);
    } finally {
      if (!destroyed && jobLive(job)) p2pBusy = false;
    }
  }
  let p2pBusy = $state(false);
  let scheduleInput = $state("");

  const loadedDayChips = $derived.by(() => {
    if (!dateJumpOpen) return [];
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
    if (!jobLive(mountJob) || masked) return;
    const start = new Date(target.getFullYear(), target.getMonth(), target.getDate());
    const key = start.toDateString();
    const index = items.findIndex((item) => dayKey(item.first.date) === key);
    const loaded = items[index]?.first;
    const previous = items[index - 1]?.parts.at(-1);
    // The first loaded row may be the tail of a busy day, including after a jump.
    const hasBoundary = loaded && (loaded.id <= 1 || (previous
      ? ![...gapBeforeIds].some(([cursor, stop]) => cursor > previous.id && stop < loaded.id)
      : reachedStart));
    void revealMessage(hasBoundary ? loaded.id : start);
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
    if (monthsAgo > 0) {
      const day = d.getDate();
      d.setMonth(d.getMonth() - monthsAgo, 1);
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    }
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
    const start = winStart;
    const end = winEnd;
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
    const list = visibleRows;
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
    if (rowHeights.size > 1600) untrack(pruneRowHeights);
  });

  function pruneRowHeights() {
    const liveKeys = new Set<number>();
    for (const item of items) liveKeys.add(item.key);
    for (const key of rowHeights.keys()) {
      if (!liveKeys.has(key)) rowHeights.delete(key);
    }
  }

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
  const observedRowSizes = new WeakMap<HTMLElement, number>();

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
    const wasAtBottom = pinnedToBottom;
    const heightDeltas = new Map<HTMLElement, number>();
    let changed = false;
    for (const [el, size] of pendingRowSizes) {
      const previous = observedRowSizes.get(el);
      if (el.isConnected) observedRowSizes.set(el, size);
      if (el.isConnected && recordRowHeight(el, size)) {
        changed = true;
        // A newly mounted row replaces an estimate, but has not physically
        // grown since its first paint. Only compensate subsequent resizes.
        heightDeltas.set(el, previous === undefined ? 0 : size - previous);
      }
      else pendingRowSizes.delete(el);
    }
    if (!changed) return;
    let anchor: HTMLElement | null = null;
    let anchorTop = 0;
    let changedAboveAnchor = false;
    if (!wasAtBottom && content && scroller) {
      const viewportTop = scroller.getBoundingClientRect().top + topInset;
      let earlierShift = 0;
      for (const el of content.querySelectorAll<HTMLElement>("[data-row-key]")) {
        const rect = el.getBoundingClientRect();
        const ownShift = heightDeltas.get(el) ?? 0;
        // Reconstruct visibility before these resizes. A large image can grow
        // across the viewport edge, so its new position cannot select the anchor.
        if (rect.bottom - earlierShift - ownShift > viewportTop) {
          anchor = el;
          anchorTop = rect.top - earlierShift;
          break;
        }
        if (heightDeltas.has(el)) changedAboveAnchor = true;
        earlierShift += ownShift;
      }
    }
    pendingRowSizes.clear();
    if (rowHeights.size > items.length + 200) pruneRowHeights();
    rowHeightsRevision += 1;
    // Only force synchronous layout + scrollTop compensation when strictly pinned to bottom
    // or a row strictly above the visible anchor changed height; rows mounting inside
    // or below the viewport during active scroll update asynchronously without jank.
    if (!wasAtBottom && !changedAboveAnchor) return;
    flushSync();
    if (wasAtBottom && pinnedToBottom && scroller && scroller.scrollHeight > scroller.clientHeight) {
      setScrollTop(scroller, scroller.scrollHeight);
      winTop = scroller.scrollTop;
      atBottom = true;
      pinnedToBottom = true;
    } else if (anchor?.isConnected && scroller) {
      // ResizeObserver runs after the browser has already laid out the new
      // row heights. Include that earlier movement as well as spacer changes
      // from the window flush; otherwise an image above the viewport jumps it.
      const delta = anchor.getBoundingClientRect().top - anchorTop;
      if (Math.abs(delta) >= 1) {
        const before = scroller.scrollTop;
        setScrollTop(scroller, Math.max(0, before + delta));
        const appliedDelta = scroller.scrollTop - before;
        if (appliedDelta !== 0) {
          notifySmoothScrollShift(scroller, appliedDelta);
          timelineMotion?.shift(appliedDelta);
        }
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
    bottomPinTimer.cancel();
    floatingDayTimer.cancel();
    rowObserver?.disconnect();
    rowObserver = null;
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    evictIdlePhotos();
  });
  // use:observeRow on every row replaces the querySelectorAll observe/unobserve
  // effect: the action observes the row when it mounts and unobserves it on
  // destroy, so the observer never retains a detached DOM subtree.
  function observeRow(el: HTMLElement) {
    const obs = ensureRowObserver();
    obs.observe(el);
    const key = Number(el.dataset.rowKey);
    const arrival = arrivals.get(key);
    if (arrival && !arrival.finish) {
      const bubble = el.querySelector<HTMLElement>(".msg-bubble-col");
      if (bubble && performance.now() - arrival.at < 500 && isUiMotionAllowed()) {
        const finish = (event?: AnimationEvent) => {
          if (event && event.target !== bubble) return;
          bubble.removeEventListener("animationend", finish);
          bubble.removeEventListener("animationcancel", finish);
          delete bubble.dataset.arrival;
          arrival.finish = undefined;
          arrivals.delete(key);
        };
        arrival.finish = finish;
        bubble.dataset.arrival = "true";
        bubble.addEventListener("animationend", finish);
        bubble.addEventListener("animationcancel", finish);
        if (arrival.typing) enqueueTypingAnimation(key);
      } else {
        arrivals.delete(key);
      }
    }
    return {
      destroy() {
        arrival?.finish?.();
        if (arrival?.typing && liveStreamIds.has(key)) {
          const remaining = new Set(liveStreamIds);
          remaining.delete(key);
          liveStreamIds = remaining;
        }
        pendingRowSizes.delete(el);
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

  function cleanOutgoingText(text: string): string | Promise<string> {
    return prefs.cleanUrlsOnSend ? cleanTextUrls(text) : text;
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
    notifyOverlayMutationSubscribers();
  });

  $effect(() => {
    void dialog.id;
    void slot;
    return () => {
      openLinkSeq += 1;
      resolveLinkGuard(false);
      linkAuditModal = null;
      pinsDrawerOpen = false;
      pinsDrawerError = null;
      serverPinnedTotal = 0;
      clearRevealShowTimer();
      clearFloodRetryTimer();
      dateJumpOpen = false;
      dateJumpCustom = "";
      composerEditing.composerHasSelection = false;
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
    const job = startAccountJob(accountSlot);
    const seq = ++openLinkSeq;
    const targetPeer = peerId;
    const targetSlot = accountSlot;
    if (pluginEngine.hasLinkHooks) {
      const hookRes = await pluginEngine.runLinkClick({
        href: req.href,
        label: req.label,
        peerId: targetPeer,
      });
      if (
        destroyed ||
        peerId !== targetPeer ||
        accountSlot !== targetSlot ||
        !accountJobIsCurrent(job) ||
        openLinkSeq !== seq
      ) {
        return;
      }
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
    let clean = getUrlCleanerForOpen(req.href);
    try {
      if (typeof clean !== "function") clean = await clean;
    } catch {
      if (jobLive(job) && openLinkSeq === seq) showToast("Не удалось очистить ссылку", "error");
      return;
    }
    if (!jobLive(job) || peerId !== targetPeer || accountSlot !== targetSlot || openLinkSeq !== seq) return;
    const decision = assessLinkForOpen(req, linkOpts, clean);
    if (decision.kind === "reject") return;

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
    const topHeight = topEl?.getBoundingClientRect().height ?? 0;
    const bottomHeight = bottomEl?.getBoundingClientRect().height ?? 0;
    if (topHeight > 0) topInset = Math.round(topHeight);
    if (bottomHeight > 0) bottomInset = Math.round(bottomHeight);

    let chromeRaf = 0;
    let pendingTop = untrack(() => topInset);
    let pendingBottom = untrack(() => bottomInset);
    const applyChromeInsets = () => {
      chromeRaf = 0;
      const deltaTop = pendingTop - topInset;
      const bottomChanged = pendingBottom !== bottomInset;
      if (Math.abs(deltaTop) <= 0.5 && !bottomChanged) return;
      const wasAtBottom = pinnedToBottom && !bottomPinSuppressed;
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
          const before = scroller.scrollTop;
          setScrollTop(scroller, Math.max(0, before + deltaTop));
          const appliedDelta = scroller.scrollTop - before;
          if (appliedDelta !== 0) {
            notifySmoothScrollShift(scroller, appliedDelta);
            timelineMotion?.shift(appliedDelta);
          }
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
        if (bottomPinSuppressed || !pinnedToBottom || scroller.scrollHeight <= scroller.clientHeight) {
          pendingBottomPin = false;
          return;
        }
        // A window shift / row measurement also resizes the content. Only re-pin
        // when the previous geometry said we were at the end; otherwise this is
        // not "stuck to the bottom" and pinning would trap the user there.
        if (prevHeight - scroller.scrollTop - scroller.clientHeight > BOTTOM_MARGIN) {
          atBottom = false;
          pendingBottomPin = false;
          return;
        }
        if (bottomPinTimer.pending) {
          pendingBottomPin = true;
          return;
        }
        pendingBottomPin = false;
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

  function mergeReactionEntries(
    existing: MessageReactionEntry[],
    incoming: MessageReactionEntry[],
  ): MessageReactionEntry[] {
    const map = new Map<string, MessageReactionEntry>();
    for (const r of existing) map.set(`${r.peerId}\0${r.emoji}`, r);
    for (const r of incoming) map.set(`${r.peerId}\0${r.emoji}`, r);
    return [...map.values()];
  }

  const messageSeenQueries = createMessageSeenQueries();

  /** Opens the extended message-info card and lazily fetches read/reaction details (Screen 1 + #044). */
  async function openMessageInfo(msg: Message) {
    const job = startAccountJob(accountSlot);
    const capturedSlot = accountSlot;
    const capturedPeer = peerId;
    const capturedTopic = topicId;
    const seq = ++infoSeq;
    const stillCurrent = () =>
      jobLive(job) &&
      infoSeq === seq &&
      accountSlot === capturedSlot &&
      peerId === capturedPeer &&
      topicId === capturedTopic &&
      messageInfo?.message.id === msg.id;

    messageInfo = {
      message: msg,
      readAt: null,
      lastSeen: null,
      participants: [],
      reactions: [],
      reactionsTotal: msg.reactions.reduce((sum, r) => sum + (r.count ?? 0), 0),
      reactionsNextOffset: null,
      reactionsLoadingMore: false,
      reactionsError: "",
      reactionsPartial: false,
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
    let reactionsTotal = msg.reactions.reduce((sum, r) => sum + (r.count ?? 0), 0);
    let reactionsNextOffset: string | null = null;
    let reactionsPartial = false;

    if (msg.outgoing && dialog.kind === "user") {
      if (msg.id <= Math.max(dialog.readOutbox, readBox)) {
        tasks.push(
          api
            .messageReadAt(capturedPeer, msg.id, capturedSlot)
            .then((at) => {
              readAt = at;
            })
            .catch(() => {}),
        );
      } else if (isOnline(dialog.presence, Math.floor(Date.now() / 1000))) {
        lastSeen = { kind: "online", at: dialog.presence!.at };
      } else if (
        dialog.presence &&
        dialog.presence.at > 0 &&
        dialog.presence.kind !== "hidden" &&
        dialog.presence.kind !== "online"
      ) {
        lastSeen = { kind: dialog.presence.kind, at: dialog.presence.at };
      } else {
        tasks.push(
          api
            .contactLastSeen(capturedPeer, capturedSlot)
            .then((seen) => {
              const nowSecs = Math.floor(Date.now() / 1000);
              lastSeen =
                seen && seen.kind === "online" && seen.at <= nowSecs
                  ? { ...seen, kind: "offline" }
                  : seen;
            })
            .catch(() => {}),
        );
      }
    } else if (msg.outgoing && dialog.kind === "group") {
      tasks.push(
        messageSeenQueries
          .read(capturedSlot, capturedPeer, msg.id)
          .then((list) => {
            participants = list;
          })
          .catch(() => {}),
      );
    }

    if (msg.reactions.length > 0) {
      tasks.push(
        api
          .messageReactionsList(capturedPeer, msg.id, capturedSlot, null)
          .then((page) => {
            reactions = mergeReactionEntries([], page.entries);
            reactionsTotal = Math.max(page.total, reactions.length);
            reactionsNextOffset = page.nextOffset;
            reactionsPartial = false;
          })
          .catch(() => {
            reactions = mergeReactionEntries(
              [],
              msg.reactions.flatMap((r) =>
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
              ),
            );
            reactionsPartial = true;
          }),
      );
    }

    await Promise.all(tasks);
    if (!stillCurrent() || !messageInfo) return;
    messageInfo = {
      ...messageInfo,
      readAt,
      lastSeen,
      participants,
      reactions,
      reactionsTotal,
      reactionsNextOffset,
      reactionsPartial,
      loadingExtra: false,
    };
  }

  async function loadMoreMessageReactions() {
    const info = messageInfo;
    if (!info || info.reactionsLoadingMore || !info.reactionsNextOffset) return;
    const job = startAccountJob(accountSlot);
    const capturedSlot = accountSlot;
    const capturedPeer = peerId;
    const capturedTopic = topicId;
    const msgId = info.message.id;
    const offset = info.reactionsNextOffset;
    const seq = infoSeq;
    const stillCurrent = () =>
      jobLive(job) &&
      infoSeq === seq &&
      accountSlot === capturedSlot &&
      peerId === capturedPeer &&
      topicId === capturedTopic &&
      messageInfo?.message.id === msgId;

    messageInfo = { ...info, reactionsLoadingMore: true, reactionsError: "" };
    try {
      const page = await api.messageReactionsList(capturedPeer, msgId, capturedSlot, offset);
      if (!stillCurrent() || !messageInfo) return;
      const merged = mergeReactionEntries(messageInfo.reactions, page.entries);
      const next = page.nextOffset && page.nextOffset !== offset ? page.nextOffset : null;
      messageInfo = {
        ...messageInfo,
        reactions: merged,
        reactionsTotal: Math.max(page.total, merged.length),
        reactionsNextOffset: next,
        reactionsLoadingMore: false,
      };
    } catch (err) {
      if (!stillCurrent() || !messageInfo) return;
      messageInfo = {
        ...messageInfo,
        reactionsLoadingMore: false,
        reactionsError: describeError(err),
      };
    }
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
    if (suspended || masked) return;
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
    // Large uncached non-ephemeral videos stream instantly via range-cached `oximedia://`.
    const STREAM_THRESHOLD_BYTES = 8 * 1024 * 1024;
    const streamKey = `${accountSlot}:${message.peerId}:${message.id}`;
    if (
      video &&
      message.kind === "video" &&
      message.playable &&
      !message.ephemeral &&
      !failedStreamKeys.has(streamKey) &&
      message.fileSize > STREAM_THRESHOLD_BYTES &&
      !message.mediaPath &&
      typeof window !== "undefined" &&
      "__TAURI_INTERNALS__" in window
    ) {
      try {
        const streamSrc = await api.mediaStreamUrl(message.peerId, message.id, accountSlot);
        if (viewer === opened && streamSrc) {
          releaseViewerFlight();
          viewer = { ...opened, src: streamSrc, loading: false };
          return;
        }
      } catch {
        failedStreamKeys.add(streamKey);
        // Fallback smoothly to full cached download below.
      }
    }
    if (viewer !== opened) return;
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

  const AUDIO_FILE_LOAD_TIMEOUT_MS = 60_000;
  let audioFlight: { promise: Promise<string>; release: () => void } | null = null;
  function withAudioLoadTimeout<T>(promise: Promise<T>, onTimeout?: () => void): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<T>((_, reject) => {
      timeout = setTimeout(() => {
        onTimeout?.();
        reject(new Error("Превышено время ожидания загрузки"));
      }, AUDIO_FILE_LOAD_TIMEOUT_MS);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timeout !== undefined) clearTimeout(timeout);
    });
  }

  function releaseAudioFlight() {
    audioFlight?.release();
    audioFlight = null;
  }

  // A click, a pending fetch and even a play event can all precede a failed
  // decode. Only the media element's playing event confirms consumption.
  function markVoicePlaying(message: Message) {
    const job = mountJob;
    if (masked || (message.kind === "voice" && !pageVisible()) ||
        !jobLive(job) || message.peerId !== peerId || message.outgoing || message.deleted ||
        (ghostRead && !ghostReadOnVoice) ||
        (message.kind !== "voice" && message.kind !== "round") || markedVoiceReadIds.has(message.id) ||
        !("__TAURI_INTERNALS__" in window)) return;
    markedVoiceReadIds.add(message.id);
    void api.markVoiceRead(message.peerId, message.id, accountSlot).catch(() => {
      if (jobLive(job)) markedVoiceReadIds.delete(message.id);
    });
  }

  function stopAudioLoad() {
    releaseAudioFlight();
    if (activeAudioId !== null && audio[activeAudioId]?.loading) delete audio[activeAudioId];
  }

  async function play(message: Message, startAt?: number) {
    if (suspended || masked || !pageVisible() || !jobLive(mountJob) || message.peerId !== peerId) return;
    const preserved = message.deleted && !!message.mediaPath;
    if (!preserved && !allowMessageCacheLoad(accountSlot, message.peerId, message.id)) return;
    const current = audio[message.id];
    if (current?.loading) return;
    claimChatPlayback(stopPanePlayback);
    pauseAudio();
    roundActive = null;
    roundPlayback.stopForExternalAudio();
    if (current?.src) {
      // Re-activate the cached player: its element unmounted when another
      // message took over the single shared player.
      activeAudioKind = message.kind;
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
    activeAudioKind = message.kind;
    activeAudioId = message.id;
    const job = startAccountJob(accountSlot);
    try {
      let src: string;
      if (preserved) {
        src = await withAudioLoadTimeout(deletedMediaUrl(message.peerId, message.id, accountSlot));
      } else {
        const flight = acquireMessageFileUrl(message.peerId, message.id, undefined, accountSlot);
        audioFlight = flight;
        src = await withAudioLoadTimeout(flight.promise, () => {
          flight.release();
          if (audioFlight === flight) audioFlight = null;
        });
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
    if (masked || !pageVisible() || !jobLive(mountJob) || file.peerId !== peerId) return;
    const player = audio[file.id];
    if (activeAudioId === file.id && audioEl && player?.src) {
      if (audioEl.paused) {
        claimChatPlayback(stopPanePlayback);
        roundActive = null;
        roundPlayback.stopForExternalAudio();
        const el = audioEl;
        player.playing = true;
        el.play().catch(() => {
          if (el === audioEl && el.paused) player.playing = false;
        });
      } else {
        pauseAudio();
      }
    } else {
      void play(file);
    }
  }

  function handleAudioError(el: HTMLAudioElement, file: Message) {
    if (destroyed || audioEl !== el || activeAudioId !== file.id || !audio[file.id]) return;
    const player = audio[file.id];
    stopAudio();
    invalidateMessageMedia(file.peerId, file.id, accountSlot);
    audio[file.id] = { ...player, src: "", loading: false, playing: false, error: "Не удалось воспроизвести" };
  }

  function handleAudioEnd(el: HTMLAudioElement, id: number) {
    if (destroyed || audioEl !== el || activeAudioId !== id || !audio[id]) return;
    audio[id].playing = false;
    audio[id].position = 0;
    el.currentTime = 0;
  }

  function trackAudioMount(el: HTMLAudioElement, id: number) {
    return {
      destroy() {
        // DOM removal alone does not stop a detached media element or release its buffer.
        el.pause();
        el.removeAttribute("src");
        el.load();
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
    if (masked || !pageVisible() || !Number.isFinite(seconds)) return;
    const player = audio[file.id];
    if (player) player.position = seconds;
    if (activeAudioId === file.id && audioEl && player?.src) {
      audioEl.currentTime = seconds;
    } else {
      void play(file, seconds);
    }
  }

  function cyclePlaybackRate() {
    const next: number =
      playbackRate < 1 ? 1 : playbackRate < 1.5 ? 1.5 : playbackRate < 2 ? 2 : 1;
    playbackRate = next;
    if (isVoicePlayerKind) {
      prefs.voicePlaybackRate = next;
    } else {
      prefs.audioPlaybackRate = next;
    }
    savePrefs();
    if (audioEl) audioEl.playbackRate = playbackRate;
  }

  async function repeatItemAsCopy(ids: number[]) {
    if (ids.length === 0) return;
    const job = startAccountJob(accountSlot);
    const startPeer = peerId;
    const startTopic = topicId;
    try {
      const result = await api.repeatAsCopy(startPeer, ids, accountSlot, startTopic ?? undefined);
      if (destroyed || !jobLive(job) || peerId !== startPeer || topicId !== startTopic) return;
      for (const row of result.rows) {
        append(row);
        onsent(row);
      }
      const skipNote = result.skipped > 0 ? ` (пропущено: ${result.skipped})` : "";
      showToast(
        result.rows.length > 1
          ? `Копий отправлено: ${result.rows.length}${skipNote}`
          : result.rows.length === 1
            ? `Копия отправлена${skipNote}`
            : `Ничего не отправлено${skipNote}`,
      );
    } catch (err) {
      if (!destroyed && jobLive(job)) showToast(describeError(err), "error");
    }
  }

  const MAX_DICTATION_BYTES = 24 * 1024 * 1024;
  async function dictateVoice(blob: Blob) {
    recording = false;
    const apiKey = (prefs.groqApiKey ?? "").trim();
    if (!apiKey) {
      showToast("Укажите Groq API key в Настройках для голосовой диктовки", "error");
      return false;
    }
    if (blob.size === 0) return false;
    if (blob.size > MAX_DICTATION_BYTES) {
      showToast("Запись превышает лимит диктовки 24 МБ", "error");
      return false;
    }
    const job = startAccountJob(accountSlot);
    const startEditingId = editing?.id ?? null;
    const current = () => !destroyed && jobLive(job) && slot === accountSlot && dialog.id === peerId &&
      (forumTopic?.id ?? null) === topicId && (editing?.id ?? null) === startEditingId;
    showToast("Распознаю речь (Groq)…");
    try {
      const buf = new Uint8Array(await blob.arrayBuffer());
      if (!current()) return false;
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < buf.length; i += chunk) {
        bin += String.fromCharCode(...buf.subarray(i, i + chunk));
      }
      const b64 = btoa(bin);
      const transcript = await api.transcribeAudioBytes(
        b64,
        blob.type || "audio/webm",
        apiKey,
        prefs.groqModel || "whisper-large-v3-turbo",
        prefs.groqLanguage && prefs.groqLanguage !== "auto" ? prefs.groqLanguage : null,
      );
      if (!current()) return false;
      const clean = transcript.trim();
      if (!clean) {
        showToast("Речь не распознана");
        return false;
      }
      draft = draft.trim() ? `${draft.trimEnd()} ${clean}` : clean;
      draftRevision += 1;
      await tick();
      if (current()) input?.focus();
      return true;
    } catch (err) {
      if (current()) showToast(describeError(err), "error");
      return false;
    }
  }

  function pauseAudio() {
    stopAudioLoad();
    cancelAudioFade?.();
    cancelAudioFade = null;
    const player = activeAudioId !== null ? audio[activeAudioId] : undefined;
    if (player) {
      player.playing = false;
      if (audioEl && audioEl.currentTime > 0) player.position = audioEl.currentTime;
    }
    audioEl?.pause();
  }

  function stopPanePlayback() {
    stopAudio();
    roundActive = null;
  }

  $effect(() => {
    if (!suspended) return;
    untrack(() => {
      stopPanePlayback();
      cancelLocalPdfOpen();
      if (viewer) {
        releaseViewerFlight();
        viewer = null;
        viewerBytes = 0;
      }
      pdfViewer = null;
      pdfLoadingId = null;
      savedSourcesOpen = false;
      scheduledQueueOpen = false;
    });
  });

  /** Silence the voice player when a round video starts (one sound at a time). */
  function stopAudio() {
    releaseChatPlayback(stopPanePlayback);
    pauseAudio();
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
    const slot = accountSlot;
    const job = startAccountJob(slot);
    const cancelToken = `save:${slot}:${message.peerId}:${message.id}:${Date.now()}:${++saveCancelSeq}`;
    const runSave = () => api.saveFile(message.peerId, message.id, slot, cancelToken);
    try {
      let path: string;
      if (isValidPrivacySlot(slot)) {
        let runnerCalled = false;
        path = await new Promise<string>((resolve, reject) => {
          const entry = downloadRegistry.startDownload({
            slot,
            fileKey: `${message.peerId}:${message.id}`,
            fileName: message.fileName || kindLabel(message.kind) || "Файл",
            totalBytes: message.fileSize > 0 ? message.fileSize : null,
            consumerId: `chat:${message.peerId}:${message.id}`,
            onCancel: () => {
              void api.cancelSaveFile(cancelToken).catch(() => {});
            },
            runner: async ({ reportProgress, signal }) => {
              runnerCalled = true;
              try {
                const savedPath = await runSave();
                if (signal.aborted) throw new Error("Загрузка отменена.");
                if (message.fileSize > 0) reportProgress(message.fileSize, message.fileSize);
                resolve(savedPath);
                return savedPath;
              } catch (err) {
                reject(err);
                throw err;
              }
            },
          });
          if (!runnerCalled) {
            if (entry.status === "completed" && entry.localPath) {
              resolve(entry.localPath);
            } else {
              void downloadRegistry.awaitDownload(slot, entry.id).then(resolve, reject);
            }
          }
        });
      } else {
        path = await runSave();
      }
      if (!jobLive(job) || destroyed) return;
      saves[message.id] = { path, busy: false, error: "" };
      showToast(`Файл сохранён: ${path}`, "ok");
    } catch (err) {
      if (!jobLive(job) || destroyed) return;
      saves[message.id] = { path: "", busy: false, error: describeError(err) };
    }
  }

  let pdfViewer = $state<{ bytes: Uint8Array; fileName: string; message: Message } | null>(null);
  let pdfLoadingId = $state<number | null>(null);
  let pdfSeq = 0;
  let pdfCancelToken: string | null = null;
  let saveCancelSeq = 0;
  let savedSourcesOpen = $state(false);
  let scheduledQueueOpen = $state(false);
  let activeMessageSwipe = $state.raw<MessageSwipeSession | null>(null);
  const blockEReadBlocked = $derived(pdfViewer !== null || savedSourcesOpen || scheduledQueueOpen);

  function cancelPdfRead() {
    const token = pdfCancelToken;
    pdfCancelToken = null;
    if (token) void api.cancelSaveFile(token).catch(() => {});
  }

  function cancelLocalPdfOpen() {
    if (pdfLoadingId === null) return;
    cancelPdfRead();
    pdfSeq += 1;
    pdfLoadingId = null;
  }

  function cancelActiveMessageSwipe(reason: Parameters<typeof cancelMessageSwipe>[1] = "context-change") {
    if (!activeMessageSwipe) return;
    cancelMessageSwipe(activeMessageSwipe, reason);
    activeMessageSwipe = null;
  }

  function handleMessageSwipeDown(event: PointerEvent, message: Message) {
    if (message.kind === "service" || masked || selecting || blockEReadBlocked || modalOpen()) return;
    const selectionText = typeof window !== "undefined" ? window.getSelection?.()?.toString().trim() ?? "" : "";
    const rowEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    const rect = rowEl?.getBoundingClientRect();
    // Leave the left mouse drag-select gutter to dragStart (onpointerdowncapture).
    if (event.pointerType === "mouse" && rect && event.clientX - rect.left <= 44) return;
    const protectedContent = Boolean(
      message.exportProtected ||
      (message as { noforwards?: boolean }).noforwards ||
      (dialog as { noforwards?: boolean }).noforwards,
    );
    const session = beginMessageSwipe({
      pointerId: event.pointerId,
      button: event.button,
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp || Date.now(),
      width: rect?.width || 360,
      slot: accountSlot,
      peerId,
      messageId: message.id,
      canReply: !forumTopic?.closed && message.id > 0,
      canForward: message.id > 0 && !protectedContent,
      protectedContent,
      hasTextSelection: selectionText.length > 0,
      selecting,
      modalOpen: modalOpen(),
      blocked: masked || blockEReadBlocked,
      isInteractiveTarget: isMessageSwipeTargetInteractive(event.target),
    });
    if (!session) return;
    activeMessageSwipe = session;
    try {
      rowEl?.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic test events or browsers may reject pointer capture.
    }
  }

  function handleMessageSwipeMove(event: PointerEvent) {
    const session = activeMessageSwipe;
    if (!session || session.pointerId !== event.pointerId) return;
    const res = moveMessageSwipe(session, {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp || Date.now(),
    });
    if (res.preventDefault) event.preventDefault();
    activeMessageSwipe = res.state.status === "cancelled" ? null : res.state;
  }

  function handleMessageSwipeUp(event: PointerEvent, message: Message) {
    const session = activeMessageSwipe;
    if (!session || session.pointerId !== event.pointerId) return;
    activeMessageSwipe = null;
    const res = endMessageSwipe(session, {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp || Date.now(),
    });
    if (!res.action) return;
    if (res.action.type === "reply") {
      replyTo = message;
      void tick().then(() => input?.focus());
    } else if (res.action.type === "forward") {
      onforward([message.id], false, true);
    } else if (res.action.type === "blocked-forward") {
      showToast("Пересылка запрещена в этом чате", "error");
    }
  }

  function isPdfFile(file: Message): boolean {
    return (file.kind === "document" || file.kind === "file") && /\.pdf$/i.test(file.fileName?.trim() ?? "");
  }

  async function openLocalPdf(message: Message) {
    if (message.exportProtected) return;
    cancelPdfRead();
    const seq = ++pdfSeq;
    const slot = accountSlot;
    const capturedPeer = peerId;
    const job = startAccountJob(slot);
    const cancelToken = `pdf:${slot}:${message.peerId}:${message.id}:${Date.now()}:${++saveCancelSeq}`;
    pdfCancelToken = cancelToken;
    pdfLoadingId = message.id;
    void LocalPdfViewerModalLazy.load();
    try {
      const raw = await api.readLocalPdfBytes(message.peerId, message.id, slot, cancelToken);
      if (seq !== pdfSeq || destroyed || !jobLive(job) || dialog.id !== capturedPeer) return;
      const bytes = Array.isArray(raw) ? Uint8Array.from(raw) : null;
      if (!bytes || bytes.byteLength === 0) {
        showToast("Локальные данные PDF недоступны", "error");
        return;
      }
      await LocalPdfViewerModalLazy.load();
      if (seq !== pdfSeq || destroyed || !jobLive(job) || dialog.id !== capturedPeer) return;
      pdfViewer = { bytes, fileName: message.fileName || "document.pdf", message };
    } catch (err) {
      if (seq !== pdfSeq || destroyed || !jobLive(job) || dialog.id !== capturedPeer) return;
      showToast(describeError(err), "error");
    } finally {
      if (seq === pdfSeq) {
        pdfLoadingId = null;
        if (pdfCancelToken === cancelToken) pdfCancelToken = null;
      }
    }
  }

  let lyricsCacheRev = $state(0);
  $effect(() => syncedLyricsStore.subscribe(() => { lyricsCacheRev += 1; }));

  function miniPlayerLyricsKey(rawTitle: string): string {
    const clean = rawTitle.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
    const dash = clean.split(/\s+[-–—]\s+/);
    if (dash.length >= 2) {
      return lyricsTrackKey(dash[0].trim(), dash.slice(1).join(" - ").trim());
    }
    return clean ? lyricsTrackKey("", clean) : "";
  }

  const activeMiniLyric = $derived.by(() => {
    void lyricsCacheRev;
    const msg = activeAudioMessage;
    const player = activeAudioPlayer;
    if (!msg || !player || msg.kind !== "audio" || !msg.fileName?.trim()) return "";
    const key = miniPlayerLyricsKey(msg.fileName);
    if (!key) return "";
    const entry = syncedLyricsStore.get(key);
    if (!entry || entry.status !== "loaded" || entry.synced.length === 0) return "";
    const idx = findActiveLyricIndex(entry.synced, player.position);
    return idx >= 0 ? entry.synced[idx].text : "";
  });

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
    if (src && !opened.video && message && canCopyPart(message)) {
      items.push({ label: "Копировать картинку", icon: "copy", action: () => copyImage(src) });
    }
    if (message && SAVABLE.has(message.kind) && !message.exportProtected) {
      items.push({
        label: saves[message.id]?.path ? "Показать в папке" : "Сохранить файл",
        icon: saves[message.id]?.path ? "folder-open" : "download",
        action: () => save(message),
      });
    }
    if (message && canForwardPart(message)) {
      items.push({
        label: "Переслать",
        icon: "forward",
        action: () => {
          viewer = null;
          onforward([message.id]);
        },
      });
      if (message.text && canCopyPart(message)) {
        items.push({
          label: "Копировать подпись",
          icon: "copy",
          action: () => void copyToClipboard(maskMessageSpoilers(message), "Текст скопирован"),
        });
      }
    }
    openMenu(event, items, null, menuOwner);
  }

  function animateCompletedSave(
    button: HTMLButtonElement,
    previous: "ready" | "saving" | "saved" | undefined,
  ) {
    return {
      update(next: typeof previous) {
        button.toggleAttribute("data-save-complete", next === "saved" && previous !== "saved");
        previous = next;
      },
    };
  }

  function reveal(path: string) {
    revealItemInDir(path).catch((err) => (error = describeError(err)));
  }

  function messageById(id: number): Message | undefined {
    const index = historyIndex(messages, id);
    return index < 0 ? undefined : messages[index];
  }

  function patchMessage(id: number, patch: Pick<Message, "reactions"> | Pick<Message, "repliesCount">) {
    const index = historyIndex(messages, id);
    if (index < 0) return;
    const next = messages.slice();
    next[index] = { ...next[index], ...patch };
    messages = next;
  }

  // Only the pins drawer consumes a complete index. Inline quotes look up
  // the sorted history directly, without building a map on each delivery.
  function pinMessageIndex() {
    const index = new Map<number, Message>();
    for (const message of messages) index.set(message.id, message);
    return index;
  }
  const activeAudioMessage = $derived(
    activeAudioId !== null ? (messageById(activeAudioId) ?? null) : null,
  );
  const activeAudioPlayer = $derived(
    activeAudioId !== null ? (audio[activeAudioId] ?? null) : null,
  );
  const activeAudioItemIndex = $derived(activeAudioId === null ? -1 : rowIndexOf(activeAudioId));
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
    for (const item of visibleRows) {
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

    revocablePromise(api.quotePreviews(capturedPeerId, batchIds, capturedSlot)).then(
      (rows) => {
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
        // Misses are inserted in response order. Retire expired entries even
        // when the corresponding reply has already left the history window.
        for (const [id, at] of quoteMisses) {
          if (missTime - at < QUOTE_MISS_TTL_MS) break;
          quoteMisses.delete(id);
        }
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
      },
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
    for (const item of visibleRows) {
      for (const message of item.parts) {
        const id = message.replyToId;
        if (
          id == null ||
          messageById(id) ||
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

  /** One line describing a message, for quotes, pins, search hits, and the reply bar. */
  function snippet(
    message: Pick<QuotePreview, "text" | "kind"> & {
      id?: number;
      entities?: readonly { kind: string; offset: number; length: number }[];
      todo?: Message["todo"];
    },
  ): string {
    const fallback = typeof message.id === "number" ? messageById(message.id) : undefined;
    const entities = message.entities
      ? message.entities
      : fallback && fallback.text === message.text
        ? fallback.entities
        : undefined;
    const todo = message.kind === "todo" ? (message.todo ?? fallback?.todo) : null;
    const rawLine = message.text
      ? safeSpoilerPreview({ text: message.text, entities })
      : todo?.title.trim()
        ? safeSpoilerPreview({ text: todo.title, entities: todo.titleEntities })
        : kindLabel(message.kind) || "Сообщение";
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
    aiToolsOpen = false;
    clearMediaReplacement();
    editRevision++;
    if (!editing) { savedDraft = draft; savedPreviewChoice = previewChoice; }
    replyTo = null;
    editing = message;
    draft = toMarkup(message.text, message.entities);
    const url = firstPreviewUrl(draft);
    previewChoice = url ? { ...previewDefaults(url), disabled: !message.web, aboveText: message.invertMedia ?? false } : null;
    editPreviewChanged = false;
    input?.focus();
  }

  function cancelCompose() {
    aiToolsOpen = false;
    clearMediaReplacement();
    if (editing) { draft = savedDraft; previewChoice = savedPreviewChoice; }
    editPreviewChanged = false;
    editing = null;
    replyTo = null;
  }

  type RevealState = { target: number | Date; fromPin: boolean; loading: boolean; error: string; timeline?: boolean };
  let revealState = $state.raw<RevealState | null>(null);
  // The initial viewport can briefly show the tail before a requested jump.
  // Wait for the destination or for the user to dismiss a failed jump.
  let timelineJourneyActive = $state(false);
  const navigatingHistory = $derived(jumpTo !== null || revealState !== null || timelineJourneyActive);
  let timelineJumpCovered = $state(false);
  let timelineRevealSeq: number | null = null;
  let timelineMotion: ReturnType<typeof startTimelineJump> | null = null;
  let timelineMotionEl: HTMLElement | null = null;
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

  function clearMessageFlash() {
    if (flashTimer !== null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    flashEl?.classList.remove("flash", "timeline-target-flash", "timeline-target-land");
    flashEl = null;
  }

  function scrollLoadedMessage(id: number): boolean {
    const target = items[rowIndexOf(id)];
    const element = target && content?.querySelector<HTMLElement>(`[data-key="${target.key}"]`);
    if (!element) return false;
    clearMessageFlash();
    flashEl = element;
    element.classList.add("flash");
    element.scrollIntoView({ block: "center", behavior: "auto" });
    flashTimer = setTimeout(() => {
      flashTimer = null;
      flashEl = null;
      element.classList.remove("flash");
    }, 320);
    return true;
  }

  function cancelTimelineJourney() {
    if (timelineRevealSeq === null) return;
    const owned = timelineRevealSeq === revealSeq;
    timelineRevealSeq = null;
    const old = timelineMotion;
    timelineMotion = null;
    timelineJourneyActive = false;
    timelineJumpCovered = false;
    old?.cancel();
    clearMessageFlash();
    clearTimelineTargetMotion();
    if (owned) {
      revealSeq++;
      clearRevealShowTimer();
      revealState = null;
    }
  }

  function clearTimelineTargetMotion() {
    timelineMotionEl?.classList.remove("timeline-target-travel");
    timelineMotionEl = null;
  }

  // A grouped row has one key, but the marker's exact Telegram message may be
  // a later photo or document in that album. Center and flash that cell.
  function timelineTargetElement(id: number): HTMLElement | null {
    const target = items[rowIndexOf(id)];
    if (!target || !content) return null;
    const row = content.querySelector<HTMLElement>(`[data-row-key="${target.key}"]`);
    if (!row) return null;
    return (target.parts.length > 1
      ? row.querySelector<HTMLElement>(`[data-cache-message-id="${id}"]`)
      : null) ?? row.querySelector<HTMLElement>(`[data-key="${target.key}"]`) ?? row;
  }

  function timelineTargetTop(id: number, scroll: HTMLElement): number | null {
    const index = rowIndexOf(id);
    if (index < 0) return null;
    const viewportHeight = scroll.clientHeight || winHeight;
    const center = topInset + Math.max(0, viewportHeight - topInset - bottomInset) / 2;
    const target = timelineTargetElement(id)?.getBoundingClientRect();
    const top = target && target.height > 0
      ? scroll.scrollTop + target.top - scroll.getBoundingClientRect().top + target.height / 2 - center
      : layout.cum[index] + topInset + 10 + rowH(items[index].key) / 2 - center;
    return Math.max(0, Math.min(top, Math.max(0, scroll.scrollHeight - scroll.clientHeight)));
  }

  function moveTimelineViewport(scroll: HTMLElement, top: number) {
    setScrollTop(scroll, top);
    syncScrollWindow(scroll);
    // Keep the live append and read-to-bottom machinery from stealing the
    // animation or acknowledging messages flown over during a marker jump.
    pinnedToBottom = false;
    const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
    timelineRatio = max > 0 ? Math.min(1, Math.max(0, scroll.scrollTop / max)) : 1;
  }

  function landTimelineTarget(id: number, scroll: HTMLElement, current: () => boolean): boolean {
    const index = rowIndexOf(id);
    if (index < 0 || !current()) return false;
    if (!timelineTargetElement(id)) {
      // Only a bounded destination window is mounted, even with no motion.
      winTop = Math.max(0, layout.cum[index]);
      flushSync();
    }
    if (!current()) return false;
    // Replace estimates for the newly mounted destination before precise
    // positioning, so leading spacers cannot undo the landing.
    let changed = false;
    for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
      if (recordRowHeight(row, row.getBoundingClientRect().height || row.offsetHeight)) changed = true;
    }
    if (changed) {
      rowHeightsRevision++;
      flushSync();
    }
    if (!current()) return false;
    const element = timelineTargetElement(id);
    if (!element) return false;
    const top = timelineTargetTop(id, scroll);
    if (top !== null) moveTimelineViewport(scroll, top);
    if (!current()) return false;
    clearMessageFlash();
    flashEl = element;
    element.classList.add("timeline-target-flash");
    if (!isMotionRestricted()) element.classList.add("timeline-target-land");
    flashTimer = setTimeout(() => {
      flashTimer = null;
      flashEl = null;
      element.classList.remove("timeline-target-flash", "timeline-target-land");
    }, 780);
    return true;
  }

  function beginTimelineJourney(id: number, seq: number, current: () => boolean, notFound: () => void) {
    const scroll = scroller;
    if (!scroll) {
      cancelTimelineJourney();
      notFound();
      return;
    }
    resetBottomPin();
    if (scrollRaf) cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
    stopSmoothScroll(scroll);
    const owns = () => timelineRevealSeq === seq && current() &&
      scroll === scroller && scroll.isConnected && !masked && !suspended;
    const motion = startTimelineJump({
      top: () => scroll.scrollTop,
      viewport: () => Math.max(1, scroll.clientHeight || winHeight),
      target: () => timelineTargetTop(id, scroll),
      move: top => moveTimelineViewport(scroll, top),
      current: owns,
      restricted: isMotionRestricted,
      veil: covered => { if (timelineRevealSeq === seq) timelineJumpCovered = covered; },
      approach: () => {
        if (!owns() || isMotionRestricted()) return;
        const element = timelineTargetElement(id);
        if (!element || timelineMotionEl === element) return;
        clearTimelineTargetMotion();
        timelineMotionEl = element;
        element.classList.add("timeline-target-travel");
      },
      finish: arrived => {
        if (timelineRevealSeq !== seq) return;
        clearTimelineTargetMotion();
        const live = owns();
        const landed = arrived && live && landTimelineTarget(id, scroll, owns);
        // A new navigation may have been started during a synchronous window flush.
        if (timelineRevealSeq !== seq) return;
        timelineRevealSeq = null;
        timelineMotion = null;
        timelineJourneyActive = false;
        timelineJumpCovered = false;
        if (!live || !arrived) {
          if (current()) {
            revealSeq++;
            clearRevealShowTimer();
            revealState = null;
            if (live && rowIndexOf(id) < 0) notFound();
          }
          if (scroll === scroller && scroll.isConnected) syncScrollWindow(scroll);
          return;
        }
        if (!landed) notFound();
        else {
          revealState = null;
          onscroll();
        }
      },
    });
    if (timelineRevealSeq === seq) timelineMotion = motion;
  }

  $effect(() => {
    if (masked || suspended || paneKey !== mountedPaneKey || slot !== accountSlot ||
        dialog.id !== peerId || (forumTopic?.id ?? null) !== topicId || !prefs.chatTimelineScrubber) {
      untrack(cancelTimelineJourney);
    }
  });

  function capturePinReturn(): ViewportAnchor | null {
    const scroll = scroller;
    if (!scroll || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < BOTTOM_MARGIN) return null;
    const row = firstVisibleRow();
    if (!row) return null;
    const viewport = scroll.getBoundingClientRect();
    const top = messageTop(row, row.getBoundingClientRect());
    if (top >= viewport.top + scroll.clientHeight - bottomInset) return null;
    const item = visibleRows.find((item) => item.key === Number(row.dataset.rowKey));
    if (!item || item.first.id <= 0) return null;
    return { id: item.first.id, offset: top - viewport.top - topInset };
  }

  async function loadDayWindow(start: number, isCurrent: () => boolean) {
    const inScope = (row: Message) => row.peerId === peerId &&
      (topicId === null || (row.topicId ?? GENERAL_TOPIC_ID) === topicId);
    try {
      // Telegram returns a window straddling local midnight, newest first.
      const rows = await revocablePromise(topicId === null
        ? api.messagesAround(peerId, 0, PAGE, accountSlot, start)
        : forumApi.history(accountSlot, peerId, topicId, PAGE, null, null, start).then((page) => page.messages));
      return rows.filter(inScope);
    } catch (err) {
      if (!isCurrent()) return [];
      const upper = messages.find((m) => m.id > 0 && m.date >= start)?.id;
      if (upper === undefined) throw err;
      // An offline cache can be sparse. Only reveal the exact hit so scrolling
      // can still fill both sides without assuming the interval was fetched.
      const cached = await chatDayWindow(start, upper, async (before) => {
        // A hidden row cannot establish the day's boundary. Preserve the raw
        // cursor even if every result on this page has disappeared.
        for (;;) {
          const rows = await revocablePromise(api.cachedHistory(peerId, before, PAGE, accountSlot, topicId));
          const messages = rows.filter((row) => inScope(row) && (row.deleted || !deletedDuringLoadIds.has(row.id)));
          const nextBeforeId = rows.length === PAGE ? rows[PAGE - 1].id : null;
          if (messages.length || nextBeforeId === null || nextBeforeId >= before || !isCurrent()) {
            return { messages, nextBeforeId };
          }
          before = nextBeforeId;
        }
      }, isCurrent);
      const hit = visibleHistoryPage(cached).find((m) => dayKey(m.date) === dayKey(start));
      if (!hit) throw err;
      return [hit];
    }
  }

  // A sparse cache is not a continuous history page. Read only the requested
  // row. Topic history already has its own scoped fallback in forum.rs.
  async function cachedJump(id: number, isCurrent: () => boolean): Promise<Message | null> {
    const allowed = () => isCurrent() && !masked && !appSettings?.streamerMode &&
      (!pluginEngine.hasMessageFilters || chatFilterExcluded) &&
      (!channelStatus || channelStatus.joined || channelStatus.isPublic);
    if (!allowed() || topicId !== null || !Number.isInteger(id) || id < 1 || id > 0x7fffffff) return null;
    const before = id < 0x7fffffff ? id + 1 : null;
    const [row] = await revocablePromise(api.cachedHistory(peerId, before, 1, accountSlot));
    if (!isCurrent() || !row || row.id !== id || row.peerId !== peerId || row.topicId != null ||
        row.deleted || row.deletedAt != null || row.ephemeral || deletedDuringLoadIds.has(id)) return null;

    const settings = appSettings ?? await revocablePromise(api.getSettings());
    if (!isCurrent() || !settings || settings.streamerMode || masked) return null;
    const reply = row.replyToId;
    let quote = reply == null ? undefined : quoteForBlockList(reply, messageById(reply));
    if (settings.hideBlockedMessages && settings.hideBlockedReplies && !row.outgoing &&
        blockedPeersFor(accountSlot).size && reply != null && !quote) {
      quote = (await revocablePromise(api.quotePreviews(peerId, [reply], accountSlot))).find((q) => q.id === reply);
      if (!isCurrent() || !quote) return null;
    }
    const rules = () => !chatFilterExcluded && !row.outgoing && row.text.trim() &&
      (prefs.adRegexPresets.length || prefs.adRegexCustom.length)
      ? JSON.stringify([prefs.adRegexPresets, prefs.adRegexCustom]) : "";
    const checked = rules();
    if (checked) {
      const { matches } = await revocablePromise(api.filterMatchBatch(prefs.adRegexPresets, prefs.adRegexCustom, [row.text]));
      if (!matches.some((m) => m.index === 0 && !m.matched)) return null;
    }
    // A filter or block list can change while the local lookups are pending.
    const current = appSettings ?? settings;
    if (!allowed() || current.streamerMode || rules() !== checked || isAdMessage(row, dialog, prefs).isAd) return null;
    if (current.hideBlockedMessages && !row.outgoing) {
      const peers = blockedPeersFor(accountSlot);
      if (!blockedPeersReady(accountSlot) || (peers.size && current.hideBlockedReplies && reply != null && !quote) ||
          hiddenByBlockList(row, peers, current.hideBlockedReplies, quote)) return null;
    }
    return row;
  }

  /** Reveals a loaded message or jumps/pages back to it, with an honest Retry state. */
  async function revealMessage(target: number | Date, fromPin = false, timeline = false) {
    cancelTimelineJourney();
    const offsetDate = typeof target === "number" ? undefined : Math.floor(target.getTime() / 1000);
    let id = typeof target === "number" ? target : 0;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    if (!fromPin || (pinReturn && !jobLive(pinReturn.job))) pinReturn = null;
    const origin = fromPin ? pinReturn?.anchor ?? capturePinReturn() : null;
    const seq = ++revealSeq;
    clearRevealShowTimer();
    if (timeline) {
      clearMessageFlash();
      revealState = null;
      timelineRevealSeq = seq;
      timelineJourneyActive = true;
    }
    if (offsetDate !== undefined) {
      clearMessageFlash();
      revealState = null;
    }
    const state: RevealState = { target, fromPin, loading: true, error: "", timeline };
    let bannerShown = false;
    const isCurrent = () => jobLive(job) && seq === revealSeq && (!bannerShown || revealState === state) &&
      paneKey === mountedPaneKey && slot === accountSlot && dialog.id === peerId && (forumTopic?.id ?? null) === topicId;

    const scrollToTarget = () => {
      // The target can be the 2nd+ photo of an album: the row key is the first
      // part's id, so match any part, not only the key (T3.2).
      const targetIndex = rowIndexOf(id);
      const notFound = () => {
        if (timelineRevealSeq === seq) {
          timelineRevealSeq = null;
          timelineJourneyActive = false;
          timelineJumpCovered = false;
        }
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
      };
      if (targetIndex < 0) {
        notFound();
        return;
      }
      if (timeline) {
        bannerShown = false;
        revealState = null;
        beginTimelineJourney(id, seq, isCurrent, notFound);
        return;
      }
      // Re-window around the target's model offset so its row mounts without
      // rendering the whole history; scrollLoadedMessage centres the real
      // element and onscroll() re-windows around the live scrollTop.
      resetBottomPin();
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
          pinReturn = origin ? { anchor: origin, job } : null;
        }
      } else {
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
      }
    };

    if (offsetDate === undefined && messageById(id)) {
      revealState = null;
      scrollToTarget();
      return;
    }

    revealShowTimer = setTimeout(() => {
      revealShowTimer = null;
      if (isCurrent()) {
        bannerShown = true;
        revealState = state;
      }
    }, 250);

    try {
      let aroundLoaded = false;
      let dateError: unknown;
      let offlineError: unknown;
      pendingPages++;
      try {
        let generation: number;
        let aroundRaw: Message[];
        do {
          generation = pageGeneration;
          if (offsetDate !== undefined) {
            aroundRaw = await loadDayWindow(offsetDate, isCurrent);
          } else if (topicId !== null) {
            const page = await revocablePromise(forumApi.history(accountSlot, peerId, topicId, PAGE, null, id));
            aroundRaw = page.messages.filter((row) => row.peerId === peerId && (row.topicId ?? GENERAL_TOPIC_ID) === topicId);
          } else {
            try {
              aroundRaw = await revocablePromise(api.messagesAround(peerId, id, PAGE, accountSlot));
            } catch (err) {
              // Never substitute local history for a refused or empty RPC.
              if (errorCode(err) !== "NETWORK") throw err;
              offlineError = err;
              const row = await cachedJump(id, isCurrent);
              if (!row || generation !== pageGeneration) throw err;
              aroundRaw = [row];
            }
          }
          if (!isCurrent()) return;
        } while (generation !== pageGeneration);
        if (Array.isArray(aroundRaw) && aroundRaw.length > 0) {
          const around = visibleHistoryPage(aroundRaw);
          // A retained delete or edit can arrive during the cache/filter reads.
          if (offlineError && (!around.length || around[0].deleted ||
              pageChanges.get(id)?.edit || headChanges?.get(id)?.edit)) throw offlineError;
          if (around.length === 0) {
            aroundLoaded = false;
          } else {
            if (offsetDate !== undefined) {
              const key = dayKey(offsetDate);
              id = around.find((m) => m.id > 0 && dayKey(m.date) === key)?.id ?? 0;
            }
            // #059: Only skip older-history fallback when the target ID is actually present!
            aroundLoaded = id > 0 && around.some((m) => m.id === id);
            if (aroundLoaded) {
              const cursor = historyBeforeId ?? messages[0]?.id;
              const aroundMaxId = around[around.length - 1].id;
              if (cursor !== undefined) rememberHistoryGap(cursor, aroundMaxId);
              if (historyBeforeId !== null && around[0].id < historyBeforeId) historyBeforeId = around[0].id;
              messages = mergeOlderRows(around);
            }
          }
        }
      } catch (err) {
        if (offlineError) throw offlineError;
        if (offsetDate === undefined && ["CHANNEL_PRIVATE", "CHAT_FORBIDDEN", "USER_BANNED_IN_CHANNEL",
          "PEER_UNKNOWN", "MESSAGE_ID_INVALID", "AUTH_KEY_UNREGISTERED", "FLOOD_WAIT", "NETWORK"].includes(errorCode(err) ?? "")) throw err;
        if (offsetDate !== undefined) dateError = err;
        // Fall back to paging older history when messages_around is unavailable or fails.
      } finally {
        finishHistoryPage(job);
      }

      if (!aroundLoaded && offsetDate !== undefined) {
        if (!isCurrent()) return;
        // An incomplete day is still usable if neither source could fill it.
        const key = dayKey(offsetDate);
        const loaded = items.find((item) => dayKey(item.first.date) === key);
        if (!loaded) {
          if (dateError) throw dateError;
          revealState = { ...state, loading: false, error: "Сообщений за выбранный день не найдено." };
          return;
        }
        id = loaded.first.id;
        aroundLoaded = true;
      }
      if (!aroundLoaded) {
        while (isCurrent() && !messageById(id)) {
          // A jump or resync can leave a gap even when the oldest section
          // starts at the beginning of the chat. Search the right range.
          const gap = [...gapBeforeIds].find(([cursor, stopAt]) => id < cursor && id > stopAt);
          if (gap) {
            await fillHistoryGap(gap[0]);
            if (gapBeforeIds.has(gap[0])) break;
            continue;
          }
          if (reachedStart || (historyBeforeId !== null && id >= historyBeforeId)) break;
          const previousCursor: number | null = historyBeforeId;
          await revocablePromise(loadOlder());
          if (historyBeforeId === previousCursor) break;
        }
      }
      if (!isCurrent()) return;
      clearRevealShowTimer();
      scrollToTarget();
    } catch (err) {
      if (seq === revealSeq) clearRevealShowTimer();
      if (isCurrent()) {
        if (timelineRevealSeq === seq) {
          timelineRevealSeq = null;
          timelineJourneyActive = false;
          timelineJumpCovered = false;
        }
        revealState = { ...state, loading: false, error: describeError(err) };
      }
    } finally {
      if (timelineRevealSeq === seq && !isCurrent()) cancelTimelineJourney();
      if (seq === revealSeq) clearRevealShowTimer();
    }
  }

  // Only a pending local command can race a server update. Never retain an
  // ID merely because another member edited or reacted to an old message.
  const pendingReactions = new Map<number, symbol>();
  let pendingEditId: number | null = null;
  // File bytes can change without changing the displayed name or size.
  const previewRevisions = new SvelteMap<number, number>();
  let nextPreviewRevision = 0;
  let reactionBurst = $state<{ msgId: number; emoji: string; seq: number } | null>(null);
  let reactionBurstSeq = 0;
  let reactionBurstTimer: ReturnType<typeof setTimeout> | null = null;

  /** Sets (or, if already chosen, removes) the own reaction; shown at once. */
  function react(snapshot: Message, emoji: string) {
    // A menu can outlive an edit, a removal or a reaction from another device.
    const target = messageById(snapshot.id);
    if (!target || target.deleted || target.id <= 0 || target.peerId !== peerId) return;
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    const old = target.reactions;
    // Both sides carry the server's own emoticon form (pills via chats::reactions,
    // picker via allowed_reactions), so character-wise equality is exact —
    // U+FE0F never differs between them (the FE0F spelling does not occur in
    // the server's reaction dictionaries today; `react` strips it on send
    // anyway, see actions.rs).
    const next = old.some((r) => r.mine && r.emoji === emoji) ? "" : emoji;
    const token = Symbol();
    pendingReactions.set(target.id, token);
    const finish = () => pendingReactions.get(target.id) === token && pendingReactions.delete(target.id);
    let reactions = old
      .map((r) => (r.mine ? { ...r, count: r.count - 1, mine: false } : r))
      .filter((r) => r.count > 0);
    if (next) {
      reactions = reactions.some((r) => r.emoji === next)
        ? reactions.map((r) => (r.emoji === next ? { ...r, count: r.count + 1, mine: true } : r))
        : [...reactions, { emoji: next, count: 1, mine: true }];
    }
    if (next && isUiMotionAllowed()) {
      const seq = ++reactionBurstSeq;
      reactionBurst = { msgId: target.id, emoji: next, seq };
      if (reactionBurstTimer !== null) clearTimeout(reactionBurstTimer);
      reactionBurstTimer = setTimeout(() => {
        if (reactionBurst?.seq === seq) reactionBurst = null;
        reactionBurstTimer = null;
      }, uiMotionDuration(480) + 40);
    }
    const set = (value: Message["reactions"]) => patchMessage(target.id, { reactions: value });
    set(reactions);
    revocablePromise(api.react(peerId, target.id, next, accountSlot, topicId)).then(finish, (err) => {
      if (!finish() || !jobLive(job) || messageById(target.id)?.reactions !== reactions) return;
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
      if (jobLive(job) && inlineBusyKey === reqKey) inlineBusyKey = null;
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
    if (pollBusy || masked || forumTopic?.closed) return;
    const job = mountJob;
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
      if (jobLive(job)) throw new Error(describeError(err));
    } finally {
      if (jobLive(job)) pollBusy = false;
    }
  }

  let emojiOpen = $state(false);

  /** Puts an emoji where the cursor is in the input. */
  async function insertEmoji(emoji: string) {
    const field = input;
    if (!field) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const keepFocus = prefs.emojiKeepOpen && active?.closest(".emoji-panel");
    if (!insertAtRange(field.selectionStart, field.selectionEnd, emoji)) return;
    if (keepFocus) active?.focus({ preventScroll: true });
    await tick();
    if (masked || !jobLive(mountJob) || input !== field) return;
    if (keepFocus && emojiOpen) {
      if (active?.isConnected) active.focus({ preventScroll: true });
      else keepFocus.querySelector<HTMLElement>("button[data-emoji]")?.focus({ preventScroll: true });
    } else if (!emojiOpen) field.focus({ preventScroll: true });
  }

  async function sendInlineBotResult(queryId: string, result: import("../lib/ipc").InlineBotResult) {
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job) || sending || p2pBusy || forumTopic?.closed || masked || editing || updater.editingPausedForInstall) return;
    const source = draft, revision = draftRevision, reply = replyTo;
    sending = true;
    try {
      const sent = await api.sendInlineBotResult(scope.slot, scope.peerId, queryId, result.id, reply?.id ?? null, scope.topicId);
      if (!jobLive(job)) return;
      consumeDraft({ source, revision });
      if (replyTo === reply) replyTo = null;
      append(sent);
      onsent(sent);
      await scrollToBottom(job);
    } catch (cause) {
      if (jobLive(job)) throw new Error(describeError(cause));
    } finally {
      if (jobLive(job)) sending = false;
    }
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
  const searchFilters = {
    all: "Все",
    photo: "Фото",
    document: "Файлы",
    link: "Ссылки",
    voice: "Голосовые",
  } as const;
  type SearchFilter = keyof typeof searchFilters;
  let searchFilter = $state<SearchFilter>("all");
  type ChatSearchHit = { message: Message; topicId: number | null };
  let searchRawResults = $state.raw<ChatSearchHit[]>([]);
  let searchTotal = $state(0);
  let searchNextBeforeId = $state<number | null>(null);
  let searchNextCursor = $state<string | null>(null);
  let searchHasMore = $state(false);
  let searchLoadingMore = $state(false);
  let searchLoadError = $state("");
  let searchCursorExpired = $state(false);
  let searchGen = 0;
  let searchHitIndex = $state(0);
  let searchResultsHidden = $state(false);
  let searchBusy = $state(false);
  let searchRestart = $state(0);
  let searchEveryTopic = $state(false);
  // Filter both ordinary and paged forum matches through the active account's block list.
  const searchResults = $derived.by(() => {
    const blocked = appSettings?.hideBlockedMessages ? blockedPeersFor(accountSlot) : null;
    return searchRawResults.filter(({ message }) => {
      if (blocked && hiddenByBlockList(message, blocked, false)) return false;
      if (searchFilter === "all") return true;
      if (searchFilter === "link") {
        return Boolean(message.web) || extractUrlsFromTextAndEntities(message.text, message.entities).length > 0;
      }
      return message.kind === searchFilter;
    });
  });
  const searchCount = $derived.by(() => {
    if (searchBusy) return "…";
    if (searchFilter !== "all") {
      const count = searchResults.length;
      const more = searchNextBeforeId !== null || searchHasMore ? "+" : "";
      return count ? `${searchHitIndex + 1}/${count}${more}` : searchQuery.trim() ? `0${more}` : "";
    }
    if (searchResults.length > 0) {
      const more = searchNextBeforeId !== null || searchHasMore ? "+" : "";
      return `${searchHitIndex + 1}/${searchResults.length}${searchTotal > searchResults.length ? ` (${searchTotal})` : more}`;
    }
    if (searchNextBeforeId !== null || searchHasMore) return `0/${searchTotal}`;
    return searchQuery.trim() ? "0" : "";
  });
  const searchLabel = $derived(topicId !== null && !searchEveryTopic ? "Поиск в теме" :
    topicId !== null || onforumresult ? "Поиск по форуму" : "Поиск в чате");
  let searchInput = $state<HTMLInputElement>();

  $effect(() => {
    void searchRestart;
    void searchFilter;
    const needle = searchQuery.trim();
    const forumSearch = topicId !== null || onforumresult !== undefined;
    const inTopic = searchEveryTopic ? null : topicId;
    const capturedPeer = peerId;
    const capturedSlot = accountSlot;
    const capturedTopic = topicId;
    const gen = ++searchGen;
    searchRawResults = [];
    searchTotal = 0;
    searchNextBeforeId = null;
    searchNextCursor = null;
    searchHasMore = false;
    searchLoadingMore = false;
    searchLoadError = "";
    searchCursorExpired = false;
    searchHitIndex = 0;
    searchResultsHidden = false;
    if (!searchOpen || needle.length < 1) return;
    searchBusy = true;
    const job = startAccountJob(capturedSlot);
    let live = true;
    const current = () =>
      live &&
      searchGen === gen &&
      jobLive(job) &&
      dialog.id === capturedPeer &&
      (forumTopic?.id ?? null) === capturedTopic;
    const timer = setTimeout(() => {
      if (!current()) return;
      const request = async () => {
        if (forumSearch) {
          const page = await api.searchForum(capturedSlot, capturedPeer, inTopic, needle, null);
          return { hits: mergeChatSearchHits([], page.hits, capturedPeer), total: page.total, nextBeforeId: page.nextBeforeId, nextCursor: null, hasMore: page.nextBeforeId !== null };
        }
        const page = await api.searchChat(capturedPeer, needle, capturedSlot, null);
        const hits = mergeChatSearchHits([], page.messages.map((message) => ({ message, topicId: null as number | null })), capturedPeer);
        return { hits, total: hits.length, nextBeforeId: null, nextCursor: page.nextCursor, hasMore: page.hasMore && page.nextCursor !== null };
      };
      void request().then(
        (page) => {
          if (!current()) {
            api.releaseSearchCursor(page.nextCursor, capturedSlot, needle, capturedPeer);
            return;
          }
          searchLoadError = "";
          searchRawResults = page.hits;
          searchTotal = Math.max(page.total, page.hits.length);
          searchNextBeforeId = page.nextBeforeId;
          searchNextCursor = page.nextCursor;
          searchHasMore = page.hasMore;
          searchHitIndex = 0;
        },
        (err) => { if (current()) searchLoadError = describeError(err); },
      ).finally(() => { if (current()) searchBusy = false; });
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
      api.releaseSearchCursor(searchNextCursor, capturedSlot, needle, capturedPeer);
      searchBusy = false;
    };
  });

  async function loadMoreSearchResults() {
    const forumSearch = topicId !== null || onforumresult !== undefined;
    if (searchLoadingMore || (forumSearch ? searchNextBeforeId === null : !searchHasMore || searchNextCursor === null)) return;
    const needle = searchQuery.trim();
    if (!needle) return;
    const inTopic = searchEveryTopic ? null : topicId;
    const beforeId = searchNextBeforeId;
    const cursor = searchNextCursor;
    const gen = searchGen;
    const job = startAccountJob(accountSlot);
    const capturedPeer = peerId;
    const capturedTopic = topicId;
    const current = () =>
      searchGen === gen &&
      jobLive(job) &&
      dialog.id === capturedPeer &&
      (forumTopic?.id ?? null) === capturedTopic;
    searchLoadingMore = true;
    searchLoadError = "";
    try {
      if (forumSearch) {
        const page = await api.searchForum(accountSlot, capturedPeer, inTopic, needle, beforeId);
        if (!current()) return;
        searchRawResults = mergeChatSearchHits(searchRawResults, page.hits, capturedPeer);
        searchTotal = Math.max(page.total, searchRawResults.length);
        searchNextBeforeId = page.nextBeforeId !== null && beforeId !== null && page.nextBeforeId < beforeId ? page.nextBeforeId : null;
        searchHasMore = searchNextBeforeId !== null;
      } else {
        const page = await api.searchChat(capturedPeer, needle, job.slot, cursor);
        if (!current()) {
          api.releaseSearchCursor(page.nextCursor, job.slot, needle, capturedPeer);
          return;
        }
        const incoming = page.messages.map((message) => ({ message, topicId: null as number | null }));
        searchRawResults = mergeChatSearchHits(searchRawResults, incoming, capturedPeer);
        searchTotal = searchRawResults.length;
        searchNextCursor = page.nextCursor;
        searchHasMore = page.hasMore && page.nextCursor !== null;
      }
    } catch (err) {
      if (current()) {
        searchCursorExpired = errorCode(err) === "SEARCH_CURSOR_INVALID";
        searchLoadError = searchCursorExpired ? "Срок действия поиска истёк." : describeError(err);
      }
    } finally {
      if (current()) searchLoadingMore = false;
    }
  }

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
    if (masked) return;
    if (selecting) clearSelection();
    searchOpen = true;
    searchResultsHidden = false;
    await tick();
    searchInput?.focus();
  }

  /** Bind the action to the visit that opened the menu, including a forum topic. */
  function chatPluginItems(item?: Item): MenuItem[] {
    if (item && !canCopyItem(item)) return [];
    const location = item ? "message" : "chat_header";
    const chatKind = dialog.kind === "saved" ? "user" : dialog.kind;
    const first = item?.first;
    const scope = first ? { kind: first.kind, outgoing: first.outgoing } : undefined;
    const actions = pluginEngine.getMenuItems(location, {
      chatKind, ...scope, ...(item && { hasText: Boolean(item.text.trim()) }),
    });
    if (!actions.length) return [];
    const job = startAccountJob(accountSlot);
    const peer = peerId;
    const topic = topicId;
    const current = () => jobLive(job) && accountSlot === job.slot && peerId === peer && topicId === topic;
    return actions.map((pm) => ({
      label: pm.label,
      icon: pm.icon || "puzzle",
      danger: pm.danger,
      action: async () => {
        if (!current()) return;
        const source = draft;
        const revision = draftRevision;
        const allowDraft = !editing;
        try {
          const result = await pluginEngine.invokeMenuItem(pm.pluginId, pm.id, {
            location, peerId: peer, chatKind, slot: job.slot, ...scope,
            ...(item && first && { messageId: first.id, text: maskItemSpoilers(item), senderName: first.senderName }),
          });
          if (!result || !current()) return;
          if (result.copyText) {
            await copyToClipboard(result.copyText, result.toast || "Скопировано");
            if (!current()) return;
          }
          if (typeof result.insertDraft === "string" && allowDraft && !editing &&
              draft === source && draftRevision === revision && result.insertDraft !== draft) {
            lastPluginComposerDraft = result.insertDraft;
            draft = result.insertDraft;
            await tick();
            if (!current()) return;
            if (!editing && draft === result.insertDraft) input?.focus();
          }
          if (result.toast && !result.copyText) showToast(result.toast);
        } catch (err) {
          if (current()) showToast(describeError(err));
        }
      },
    }));
  }

  function openHeaderMenu(event: MouseEvent) {
    const items: MenuItem[] = [
      ...(onforum ? [{ label: "Темы форума", icon: "chat", action: () => onforum?.() }] : []),
      {
        label: autoTranslateEnabled ? "Выключить автоперевод чата" : "Включить автоперевод чата",
        icon: "sparkle",
        action: () => void toggleChatAutoTranslate(),
      },
      {
        label: topicId === null ? "В начало чата" : "В начало темы",
        icon: "chevron-up",
        action: () => void revealMessage(topicId ?? 1),
      },
      ...(dialog.kind === "saved"
        ? [{
            label: "Источники Избранного",
            icon: "layers",
            action: () => {
              void SavedSourcesPanelLazy.load();
              savedSourcesOpen = true;
            },
          }]
        : []),
      {
        label: "Отложенные сообщения",
        icon: "calendar-clock",
        action: () => {
          void ScheduledQueueModalLazy.load();
          scheduledQueueOpen = true;
        },
      },
      ...(onclean && topicId === null
        ? [{ label: "Очистка сообщений", icon: "trash-chat", action: () => onclean?.() }]
        : []),
      { label: "Информация о чате", icon: "info", action: () => oninfo() },
    ];
    const extensions = chatPluginItems();
    if (extensions.length) {
      extensions[0].separator = true;
      items.push(...extensions);
    }
    openMenu(event, items, null, menuOwner);
  }

  function closeSearch(restoreFocus = false) {
    searchOpen = false;
    searchQuery = "";
    searchFilter = "all";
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
  let selectionRevision = 0;
  const selecting = $derived(selected.size > 0);
  const selectedItems = $derived(
    selected.size === 0 ? [] : items.filter((item) => selected.has(item.key)),
  );

  function setSelected(next: Set<number>) {
    selectionRevision += 1;
    selected = next;
  }

  function toggleSelect(item: Item) {
    const next = new Set(selected);
    if (next.has(item.key)) next.delete(item.key);
    else next.add(item.key);
    setSelected(next);
  }

  function clearSelection() {
    setSelected(new Set());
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
        ".edited-btn, .spam-badge, .spam-collapse, .todo-toggle, .todo-legacy-reveal, .transcript-btn, .transcript-copy, .msg-avatar-btn, .client-badge",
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
    const index = rowIndexOf(Number(row.dataset.rowKey));
    if (index < 0) return;
    const lo = Math.min(dragAnchor, index);
    const hi = Math.max(dragAnchor, index);
    if (dragRange && dragRange[0] === lo && dragRange[1] === hi) return;
    dragRange = [lo, hi];
    // Service rows have no message id the server would forward or delete, so
    // they never join the range.
    setSelected(new Set(
      items
        .slice(lo, hi + 1)
        .filter((it) => it.first.kind !== "service")
        .map((it) => it.key),
    ));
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
    if ((event.target as Element | null)?.closest(".row-check, a, button, input, textarea, select, video, audio, [data-mention-id], [data-mention-username], [data-link]")) return;
    const row = (event.target as Element | null)?.closest("[data-row-key]") as HTMLElement | null;
    if (!row) return;
    const rect = row.getBoundingClientRect();
    // In select mode the whole row is a handle; otherwise only the narrow
    // gutter at its left edge starts a selection drag.
    const inGutter = event.clientX - rect.left <= 44;
    if (!selecting && !inGutter) return;
    dragAnchor = rowIndexOf(Number(row.dataset.rowKey));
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
    const msgEl = anchor?.closest<HTMLElement>("[data-key], [data-mid]");
    if (msgEl) {
      const key = msgEl.dataset.key;
      const mid = msgEl.dataset.mid ? Number(msgEl.dataset.mid) : NaN;
      const owningItem = key ? visibleRows.find((it) => String(it.key) === key) : undefined;
      const owningMsg = Number.isFinite(mid) ? messageById(mid) : undefined;
      if (owningItem?.parts.some((p) => p.exportProtected) || owningMsg?.exportProtected) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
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

  async function copyToClipboard(text: string | Promise<string>, toastMsg = "Текст скопирован", anchor?: ToastAnchor | null) {
    const resolvedAnchor = anchor ?? getRecentToastAnchor();
    const duration = resolvedAnchor ? 1450 : 2400;
    const seq = ++copySeq;
    const job = startAccountJob(accountSlot);
    const current = () => jobLive(job) && seq === copySeq;
    if (!current()) return false;
    try {
      let finalText = typeof text === "string" ? text : await text;
      if (!current()) return false;
      if (pluginEngine.hasCopyHooks) {
        const hookRes = await pluginEngine.runCopyText({ text: finalText, peerId });
        if (!current()) return false;
        if (hookRes.toast) showToast(hookRes.toast, "info", duration, resolvedAnchor);
        if (hookRes.action === "block") return false;
        if (hookRes.action === "modify" && typeof hookRes.text === "string") {
          finalText = hookRes.text;
        }
      }
      await navigator.clipboard.writeText(finalText);
      if (!current()) return false;
      showToast(toastMsg, "ok", duration, resolvedAnchor);
      return true;
    } catch {
      if (current()) showToast("Не удалось скопировать", "error", duration, resolvedAnchor);
      return false;
    }
  }

  async function copySelected(event?: MouseEvent) {
    const copySelectionRevision = selectionRevision;
    const anchor =
      event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : null;
    const text = selectedItems
      .flatMap((item) => item.parts)
      .filter((part) => canCopyPart(part) && Boolean(part.text))
      .map((part) => maskMessageSpoilers(part))
      .join("\n\n");
    if (text) {
      // Keep the selected rows available when the clipboard or a plugin hook
      // rejects the copy, so the user can retry without rebuilding the range.
      if (await copyToClipboard(text, "Текст скопирован", anchor) && selectionRevision === copySelectionRevision) {
        clearSelection();
      }
    } else {
      showToast("В выделенных сообщениях нет текста", "info", anchor ? 1450 : 2400, anchor);
    }
  }

  function maskMessageSpoilers(part: { text: string; entities: readonly { kind: string; offset: number; length: number }[] }): string {
    return maskTextSpoilers(part);
  }

  function maskItemSpoilers(item: Item): string {
    const textPart = item.parts.find((p) => Boolean(p.text));
    return textPart ? maskMessageSpoilers(textPart) : item.text;
  }

  export function clearChatSelection() {
    clearSelection();
  }

  /** Keep only selected rows that still contain messages awaiting a forward. */
  export function retainChatSelectionForIds(messageIds: readonly number[]) {
    const remaining = new Set(messageIds);
    setSelected(new Set([...selected].filter((key) => {
      const item = items.find((candidate) => candidate.key === key);
      return item?.parts.some((part) => remaining.has(part.id)) ?? false;
    })));
  }

  function forwardSelected() {
    const ids = selectedItems
      .flatMap((item) => item.parts.filter(canForwardPart).map((part) => part.id))
      .sort((a, b) => a - b);
    if (ids.length > 0) onforward(ids);
    else showToast("В выделенных сообщениях нет доступных для пересылки", "info");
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
    setSelected(next);
  }

  // One pending action per message. A second request could carry a different
  // keep-local choice while the first is still waiting for Telegram.
  let deletingIds = new Set<number>();

  function deletionPending(id: number) {
    return deletingIds.has(id) || burning.has(id);
  }

  function canStartDelete(ids: number[]): boolean {
    if (!ids.length) return false;
    if (!ids.some(deletionPending)) return true;
    showToast("Сообщения уже удаляются");
    return false;
  }

  function trackDelete(ids: number[]) {
    const pending = deletingIds;
    ids.forEach(id => pending.add(id));
    return () => ids.forEach(id => pending.delete(id));
  }

  function deleteSelected() {
    const ids = selectedIds();
    if (!canStartDelete(ids)) return;
    confirmDelete(ids, selectedItems.every(item => item.parts.every(part => part.outgoing)));
  }

  function askDelete(item: Item) {
    const ids = item.parts.map(part => part.id);
    if (canStartDelete(ids)) confirmDelete(ids, item.parts.every(part => part.outgoing));
  }

  function confirmDelete(ids: number[], own: boolean) {
    const checkbox =
      !hasOwnMessageIds(peerId) && own && !saved
        ? dialog.kind === "user"
          ? "Удалить также у собеседника"
          : "Удалить также у всех"
        : "";
    confirmDel = {
      job: startAccountJob(accountSlot),
      ids,
      checkbox,
      secondCheckbox: "Оставить у себя локально",
      secondChecked: saveDeleted || prefs.keepLocallyPeers.includes(peerId),
    };
  }

  async function doDelete(checked: boolean, keepLocallyChecked = false) {
    const confirmation = confirmDel;
    confirmDel = null;
    if (!confirmation || !jobLive(confirmation.job) || !canStartDelete(confirmation.ids)) return;
    const { job } = confirmation;
    const forEveryone = hasOwnMessageIds(peerId) || (confirmation.checkbox !== "" && checked);
    const keepLocally = confirmation.secondCheckbox ? keepLocallyChecked : saveDeleted;
    // The backend settings can lag behind the checkbox shown in this confirmation.
    const keepLocallyParam = confirmation.secondCheckbox ? keepLocallyChecked : undefined;
    const finish = trackDelete(confirmation.ids);
    try {
      // The captured slot binds the RPC to this chat's account even if the
      // window switches while the delete is in flight (N-02/N-11).
      await api.deleteMessages(peerId, confirmation.ids, forEveryone, accountSlot, keepLocallyParam);
      chatHistoryChanged(accountSlot, peerId, "removed");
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
        if (mediaReplacement && gone.has(mediaReplacement.target.id)) clearMediaReplacement();
        if (replyTo && gone.has(replyTo.id)) replyTo = null;
        if (editing && gone.has(editing.id)) cancelCompose();
      }
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      finish();
    }
  }

  /** Burns the confirmed self-destructing messages; the server then removes
   * them (the deletion event mirrors the local state, as with any delete). */
  async function doBurn() {
    const confirmation = confirmBurn;
    confirmBurn = null;
    if (!confirmation || !jobLive(confirmation.job) || !canStartDelete(confirmation.ids)) return;
    const { job } = confirmation;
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
    // The backend reads settings independently for each RPC. Reuse the live
    // event path so history, selections and quotes observe the same decision.
    const events: ChatUiEvent[] = [];
    const kept: number[] = [];
    const removed: number[] = [];
    for (const { id, path } of burned) {
      if (path === null) removed.push(id);
      else {
        events.push({ type: "mediaPreserved", peerId, id, path });
        kept.push(id);
      }
    }
    if (kept.length) events.push({ type: "deleted", peerId, ids: kept, keepLocally: true });
    if (removed.length) events.push({ type: "deleted", peerId, ids: removed, keepLocally: false });
    // Retain the pending marker until the explicit removal has superseded
    // any provisional chip from an early server update.
    if (events.length) receiveBatch(events);
    confirmation.ids.forEach((id) => burning.delete(id));
  }

  let chatModalInvoker: HTMLElement | null = null;
  let revisionsBoxEl = $state<HTMLDivElement>();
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
    if (!revisionsOverlay && !linkAuditModal) return;
    if (!chatModalInvoker && document.activeElement instanceof HTMLElement) {
      chatModalInvoker = document.activeElement;
    }
    const targetEl = revisionsOverlay ? revisionsBoxEl : linkAuditBoxEl;
    if (targetEl && !targetEl.contains(document.activeElement)) {
      void tick().then(() => (revisionsOverlay ? revisionsBoxEl : linkAuditBoxEl)?.focus());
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
  let pinsDrawerError = $state<string | null>(null);
  let pinsDrawerFailedReset = $state(true);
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
  // #053: Never inflate "Все (N)" when unloaded server pages might overlap local pins.
  const totalPinBadgeCount = $derived.by((): number | null => {
    if (serverPinnedComplete) {
      return mergedPins.length;
    }
    // Every local pin is already confirmed to be on the loaded server page (or there are none):
    // serverPinnedTotal is exact!
    if (localOnlyPinCount === 0) {
      return serverPinnedTotal;
    }
    // Unloaded server pins may overlap some local pins — omit ambiguous number ("Все").
    return null;
  });

  function pickNewestPinned(
    serverPin: Message | null,
    locals: readonly LocalMessagePin[],
  ): Message | null {
    let bestLocal: Message | null = null;
    let bestLocalAt = -1;
    for (const lp of locals) {
      const msg = lp.message ?? messageById(lp.messageId) ?? null;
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

  async function fetchServerPinnedSummary(isCurrent: () => boolean): Promise<PinnedSummary> {
    if (topicId !== null) {
      const { total, rows } = await revocablePromise(api.forumTopicPins(accountSlot, peerId, topicId, null, 1));
      return { total, latest: rows[0] ?? null };
    }
    try {
      const summary = await revocablePromise(api.pinnedSummary(peerId, accountSlot));
      if (summary && typeof summary === "object" && typeof summary.total === "number") {
        return summary;
      }
    } catch {
      // Older backends or unit test mocks without pinned_summary fall back to sharedMedia.
    }
    if (!isCurrent()) return { total: 0, latest: null };
    const list = await revocablePromise(api.sharedMedia(peerId, "pinned", null, 1, accountSlot));
    return { total: list.length, latest: list[0] ?? null };
  }

  function loadPinned(job = startAccountJob(accountSlot)) {
    if (!pinScopeLive(job)) return;
    const generation = ++pinSummaryGeneration;
    const isCurrent = () => pinScopeLive(job) && generation === pinSummaryGeneration;
    revocablePromise(Promise.allSettled([
      fetchServerPinnedSummary(isCurrent),
      topicId === null ? api.listLocalMessagePins(peerId, accountSlot) : Promise.resolve([]),
    ])).then(
      ([serverRes, localRes]) => {
        if (!isCurrent()) return;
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
      },
    );
  }

  function pinScopeLive(job: AccountJob) {
    return jobLive(job) && dialog.id === peerId && (forumTopic?.id ?? null) === topicId;
  }

  async function loadPinsDrawer(reset: boolean) {
    const job = startAccountJob(accountSlot);
    if (!pinScopeLive(job)) return;
    const capturedPeerId = peerId;
    const capturedTopicId = topicId;
    const capturedCacheKey = pinCacheKey;
    if (reset) {
      // #052: Always invalidate in-flight loadPinned() for EVERY chat scope on drawer reset.
      pinSummaryGeneration++;
      pinsDrawerLoading = true;
      pinsDrawerError = null;
    } else {
      if (pinsDrawerLoadingMore || serverPinnedComplete) return;
      pinsDrawerLoadingMore = true;
      pinsDrawerError = null;
    }
    const generation = ++pinDrawerGeneration;
    const current = () =>
      pinScopeLive(job) &&
      peerId === capturedPeerId &&
      topicId === capturedTopicId &&
      pinDrawerGeneration === generation;
    try {
      const beforeId = reset ? null : capturedTopicId === null ? serverPins.at(-1)?.id ?? null : topicPinNextBeforeId;
      const [page, summary, localList] = await revocablePromise(
        Promise.all([
          capturedTopicId === null
            ? api
                .sharedMedia(capturedPeerId, "pinned", beforeId, 20, accountSlot)
                .then((rows) => ({ rows, total: null as number | null, nextBeforeId: null as number | null }))
            : api.forumTopicPins(accountSlot, capturedPeerId, capturedTopicId, beforeId, 20),
          reset && capturedTopicId === null ? fetchServerPinnedSummary(current) : Promise.resolve(null),
          reset && capturedTopicId === null
            ? api.listLocalMessagePins(capturedPeerId, accountSlot)
            : Promise.resolve(localPins),
        ]),
      );
      if (!current()) return;
      const seenPage = new Set<number>();
      const serverPage = page.rows.filter((m) => {
        if (seenPage.has(m.id)) return false;
        seenPage.add(m.id);
        return true;
      });
      if (reset) {
        localPins = localList;
        serverPins = serverPage;
      } else {
        const existing = new Set(serverPins.map((m) => m.id));
        serverPins = [...serverPins, ...serverPage.filter((m) => !existing.has(m.id))];
      }
      topicPinNextBeforeId = page.nextBeforeId;
      const resolvedTotal =
        page.total ??
        (summary !== null ? Math.max(0, summary.total ?? 0) : null);
      if (capturedTopicId === null) {
        serverPinnedTotal =
          resolvedTotal !== null
            ? Math.max(resolvedTotal, serverPins.length)
            : Math.max(serverPinnedTotal, serverPins.length);
        serverPinnedComplete =
          page.rows.length < 20 || (resolvedTotal !== null && serverPins.length >= resolvedTotal);
      } else {
        serverPinnedComplete = page.nextBeforeId === null;
        serverPinnedTotal =
          resolvedTotal ?? (serverPinnedComplete ? serverPins.length : Math.max(serverPinnedTotal, serverPins.length));
      }
      const nextPinned = pickNewestPinned(serverPins[0] ?? summary?.latest ?? null, localPins);
      pinned = nextPinned;
      setPinnedCache(capturedCacheKey, nextPinned);
      pinsDrawerError = null;
    } catch (err) {
      if (current()) {
        pinsDrawerError = describeError(err);
        pinsDrawerFailedReset = reset;
      }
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
      if (pinsDrawerOpen) void loadPinsDrawer(true);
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
        if (messageById(id)?.mediaPath) continue;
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

  function canCopyPart(part: Message) {
    return !part.exportProtected && !part.deleted && !part.ephemeral;
  }

  function canForwardPart(part: Message) {
    return canCopyPart(part) && part.id > 0;
  }

  function forwardableIds(item: Item): number[] {
    return item.parts.filter(canForwardPart).map((part) => part.id);
  }

  function canForwardItem(item: Item) {
    return forwardableIds(item).length > 0;
  }

  function canCopyItem(item: Item) {
    return item.parts.every(canCopyPart);
  }

  function canRepeatHere() {
    return !dialog.archived && !forumTopic?.closed && (dialog.kind !== "channel" || Boolean(channelStatus?.canPost));
  }

  function canRepeatItemAsCopy(item: Item) {
    return canCopyItem(item) && canRepeatHere() && !item.parts.some((part) => part.kind === "todo");
  }

  function messageMenu(event: MouseEvent, item: Item) {
    const first = item.first;
    // #043: Resolve the specific album item under cursor via data-cache-message-id
    // for per-message actions (info, copy photo, pin, revisions, round report).
    const targetEl =
      event.target instanceof Element
        ? event.target
        : event.target instanceof Node
          ? event.target.parentElement
          : null;
    const rawCellId = targetEl?.closest<HTMLElement>("[data-cache-message-id]")?.dataset.cacheMessageId;
    const cellId = rawCellId === undefined ? NaN : Number(rawCellId);
    const targetPart = (Number.isInteger(cellId) ? item.parts.find((p) => p.id === cellId) : undefined) ?? first;
    if (targetPart.kind === "service") return;
    const items: MenuItem[] = [];
    const pushGroup = (group: MenuItem[]) => {
      if (group.length === 0) return;
      if (items.length > 0) {
        group[0] = { ...group[0], separator: true };
      }
      items.push(...group);
    };

    // Group 1: Core message actions
    const coreGroup: MenuItem[] = [{ quickId: "reply", label: "Ответить", icon: "reply", action: () => startReply(first) }];
    const forwardIds = forwardableIds(item);
    if (forwardIds.length > 0) {
      coreGroup.push({
        quickId: "forward",
        label: "Переслать",
        icon: "forward",
        action: () => onforward(forwardIds, false),
        holdVariant: {
          label: "Переслать без автора",
          icon: "forward",
          action: () => onforward(forwardIds, true),
          delayMs: 450,
        },
      });
    }
    const canExportItem = canCopyItem(item);
    if (canRepeatItemAsCopy(item)) {
      coreGroup.push({
        label: "Отправить копию",
        icon: "copy",
        action: () => void repeatItemAsCopy(item.parts.map((part) => part.id)),
      });
    }
    const visibleHttpLinks = extractUrlsFromTextAndEntities(first.text, first.entities, true)
      .filter((u) => /^https?:\/\//i.test(u.href));
    // A delivered webpage can contain the concealed target even if the
    // message text only contains a label. With spoilers present, require a
    // corresponding visible link instead of guessing the preview's origin.
    const previewUrl = first.web?.url;
    const visiblePreviewUrl = previewUrl && /^https?:\/\//i.test(previewUrl) &&
      !isWebPreviewConcealed(first.text, first.entities, previewUrl, visibleHttpLinks)
      ? previewUrl : undefined;
    const firstHttpUrl = visiblePreviewUrl ?? visibleHttpLinks[0]?.href;
    if (firstHttpUrl && /^https?:\/\//i.test(firstHttpUrl)) {
      coreGroup.push({
        label: "Instant View",
        icon: "zap",
        action: () => {
          instantViewUrl = firstHttpUrl;
          void InstantViewModalLazy.load().then((mod) => {
            if (!mod && instantViewUrl === firstHttpUrl) {
              instantViewUrl = null;
              showToast("Не удалось загрузить Instant View", "error");
            }
          });
        },
      });
    }
    const selObj = window.getSelection();
    const selection = selObj?.toString() ?? "";
    const rowEl =
      targetEl?.closest<HTMLElement>("[data-mid]") ??
      (event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
    const selectionInsideRow = Boolean(
      rowEl &&
        selObj &&
        selObj.rangeCount > 0 &&
        selObj.anchorNode &&
        selObj.focusNode &&
        rowEl.contains(selObj.anchorNode) &&
        rowEl.contains(selObj.focusNode),
    );
    if (selection && canExportItem && selectionInsideRow) {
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
          quickId: "copy",
          label: "Копировать текст",
          icon: "copy",
          action: () => void copyToClipboard(maskItemSpoilers(item), "Текст скопирован"),
        });
      }
      coreGroup.push({
        label: translations.has(textMsg.id) ? "Скрыть перевод" : "Перевести",
        icon: "languages",
        action: () => {
          if (!translations.delete(textMsg.id)) {
            void translateSingleMessage(textMsg);
          }
        },
      });
      if (canExportItem && !masked) coreGroup.push({
        label: summaryRequested.has(textMsg.id) ? "Скрыть пересказ" : "Пересказать кратко",
        icon: "filter-lines",
        action: () => { if (!summaryRequested.delete(textMsg.id)) summaryRequested.add(textMsg.id); },
      });
    }
    if (targetPart.kind === "photo" && !targetPart.deleted && !targetPart.exportProtected) {
      coreGroup.push({
        label: "Копировать фото",
        icon: "image",
        action: () => void copyPhotoToClipboard(targetPart),
      });
    }
    if (first.outgoing && !first.deleted && item.parts.length === 1 && (first.kind === "text" || Boolean(first.text))) {
      coreGroup.push({ quickId: "edit", label: "Изменить", icon: "edit", action: () => startEdit(first) });
    }
    const targetPinned = pinned?.id === targetPart.id || serverPinById.has(targetPart.id);
    const canLocalPin = topicId === null && !targetPart.deleted && !targetPart.ephemeral;
    const isLocallyPinned = localPinnedIds.has(targetPart.id);
    const localPin = canLocalPin
      ? {
          label: isLocallyPinned ? "Открепить у себя" : "Закрепить у себя",
          icon: isLocallyPinned ? "unpin" : "pin-personal",
          action: () => void toggleLocalPin(targetPart, !isLocallyPinned),
        }
      : undefined;
    coreGroup.push({
      quickId: "pin",
      label: targetPinned ? "Открепить" : "Закрепить",
      icon: targetPinned ? "unpin" : "pin-shared",
      action: () => pinMessage(targetPart, !targetPinned),
      holdVariant: localPin ? { ...localPin, pressOnly: true } : undefined,
    });
    if (localPin) coreGroup.push(localPin);
    pushGroup(coreGroup);

    // Group 2: Media, links, and voice tools
    const toolsGroup: MenuItem[] = [];
    const mediaParts = item.parts.filter((m) => SAVABLE.has(m.kind));
    const savableParts = mediaParts.filter((m) => !m.exportProtected);
    if (savableParts.length > 0) {
      const unsaved = savableParts.filter((m) => !saves[m.id]?.path);
      if (unsaved.length === 0) {
        const done = saves[savableParts[0].id]?.path;
        if (done) toolsGroup.push({ label: "Показать в папке", icon: "folder-open", action: () => reveal(done) });
      } else {
        toolsGroup.push({
          icon: "download",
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
          icon: "clear",
          action: () => void evictMessageCache(cacheTarget, false),
        });
        if (cacheTarget.groupedId) {
          toolsGroup.push({
            label: "Очистить кэш альбома",
            icon: "layers",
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
        icon: "open",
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
        icon: "transcript",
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
      for (const req of extractUrlsFromTextAndEntities(part.text, part.entities, true)) {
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
        icon: "shield",
        action: async () => {
          const job = startAccountJob(accountSlot);
          const linkOpts = { mode: prefs.linkGuardMode, allowlist: prefs.linkGuardAllowlist };
          try {
            const entries = await Promise.all(messageLinks.map(async (req) => ({
              request: req,
              decision: assessWebLink(req, linkOpts),
              cleanedHref: await cleanTrackingUrl(req.href),
            })));
            if (jobLive(job)) linkAuditModal = entries;
          } catch {
            if (jobLive(job)) showToast("Не удалось очистить ссылки", "error");
          }
        },
      });
      if (!item.parts.some((p) => p.exportProtected)) {
        toolsGroup.push({
          label: "Копировать очищенные ссылки",
          icon: "copy",
          action: () => {
            const cleaned = Promise.all(messageLinks.map((req) => cleanTrackingUrl(req.href)));
            void copyToClipboard(
              cleaned.then((links) => links.join("\n")),
              messageLinks.length === 1 ? "Ссылка скопирована" : "Очищенные ссылки скопированы",
            );
          },
        });
      }
    }
    pushGroup(toolsGroup);

    // Group 3: Selection and inspection (Screen 1 + #043)
    const inspectGroup: MenuItem[] = [
      { quickId: "select", label: "Выделить", icon: "select", action: () => toggleSelect(item) },
    ];
    if (targetPart.edited || item.parts.some((part) => part.edited)) {
      const editedPart = targetPart.edited ? targetPart : (item.parts.find((part) => part.edited) ?? targetPart);
      inspectGroup.push({ label: "История правок", icon: "clock", action: () => openRevisions(editedPart) });
    }
    inspectGroup.push({
      label: "Информация о сообщении",
      icon: "info",
      action: () => void openMessageInfo(targetPart),
    });
    const roundPart = targetPart.kind === "round" ? targetPart : null;
    if (roundPart && prefs.roundClientDetails) {
      inspectGroup.push({
        label: "Откуда записан кружок",
        icon: "video",
        action: async () => {
          const targetPeer = peerId;
          const slot = accountSlot;
          const job = startAccountJob(slot);
          try {
            const report = await api.inspectRoundVideo(targetPeer, roundPart.id, slot);
            if (!jobLive(job) || peerId !== targetPeer || accountSlot !== slot) return;
            const tag = roundClientFromReport(report);
            if (tag) roundDeviceTags = new Map(roundDeviceTags).set(`${slot}:${targetPeer}:${roundPart.id}`, tag);
            roundReportModal = {
              title: "Источник кружка",
              body: formatRoundReport(report),
            };
          } catch (err) {
            if (jobLive(job) && peerId === targetPeer && accountSlot === slot) showToast(describeError(err));
          }
        },
      });
    }
    const videoPart = item.parts.find((p) => p.kind === "video" && !p.deleted);
    if (videoPart && !forumTopic?.closed) {
      const targetPeer = peerId;
      const targetSlot = accountSlot;
      const sourceMsgId = videoPart.id;
      const targetTopic = topicId;
      const roundJob = startAccountJob(targetSlot);
      const isRoundTarget = () => jobLive(roundJob) && accountSlot === targetSlot &&
        peerId === targetPeer && topicId === targetTopic;
      inspectGroup.push({
        label: "Отправить как кружок (ffmpeg)",
        icon: "video",
        action: async () => {
          if (!isRoundTarget()) return;
          showToast("Конвертация видео в кружок…");
          try {
            const sent = await api.sendVideoAsRound(
              targetPeer,
              targetPeer,
              sourceMsgId,
              null,
              false,
              targetSlot,
              targetTopic ?? undefined,
            );
            if (isRoundTarget()) {
              append(sent);
              onsent(sent);
              showToast("Кружок отправлен", "ok");
            }
          } catch (err) {
            if (isRoundTarget()) showToast(describeError(err));
          }
        },
      });
    }
    pushGroup(inspectGroup);

    // Group 4: Destructive actions
    const dangerGroup: MenuItem[] = [
      { quickId: "delete", label: "Удалить", icon: "delete", danger: true, action: () => askDelete(item) },
    ];
    const burnable = item.parts.filter(
      (part) => part.ephemeral && !part.deleted && (part.outgoing || dialog.kind !== "channel"),
    );
    if (burnable.length > 0 && !burnable.some(part => deletionPending(part.id))) {
      dangerGroup.push({
        label: "Сжечь сейчас",
        icon: "delete",
        danger: true,
        action: () => (confirmBurn = {
          job: startAccountJob(accountSlot), ids: burnable.map((part) => part.id),
        }),
      });
    }
    pushGroup(chatPluginItems(item));

    if (item.text && !item.parts.some((p) => p.exportProtected)) {
      const selectedStr = selectionInsideRow ? (window.getSelection?.()?.toString() ?? "").trim() : "";
      const candidateText = selectedStr || maskItemSpoilers(item);
      const wikiHint = extractWikiQueryHint(candidateText);
      const ghHint = extractGithubTargetHint(candidateText);
      pushGroup([
        {
          label: "Команды (Wiki / GitHub)",
          icon: "command",
          action: () => {},
          submenu: [
            {
              label: wikiHint ? "Найти в Wikipedia" : "Поиск в Wikipedia…",
              icon: "search",
              action: () => openLookupPrompt("wiki", wikiHint, Boolean(wikiHint)),
            },
            {
              label: ghHint ? `GitHub: ${ghHint}` : "Проверить на GitHub…",
              icon: "code",
              action: () => openLookupPrompt("github", ghHint ?? "", Boolean(ghHint)),
            },
          ],
        },
      ]);
    }

    pushGroup(dangerGroup);

    const target = item.parts.find((part) => part.reactions.length > 0) ?? first;
    const quick = target.deleted ? [] : quickReactions();
    const quickActions = buildMenuQuickActions(items, prefs.contextQuickActions);

    const seenSlot = accountSlot;
    const seenPeer = peerId;
    const seenJob = startAccountJob(seenSlot);
    const seenRow = targetPart.outgoing && dialog.kind === "group" && targetPart.id > 0 &&
      !targetPart.deleted && !targetPart.ephemeral
      ? {
          slot: seenSlot,
          load: (signal: AbortSignal) => messageSeenQueries.preview(seenSlot, seenPeer, targetPart.id, signal),
          action: () => {
            if (jobLive(seenJob) && accountSlot === seenSlot && peerId === seenPeer) void openMessageInfo(targetPart);
          },
        }
      : null;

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
      seenRow,
    );
  }

  let lastRmbMsgId = 0;
  let lastRmbAt = 0;

  function activeDoubleRmbAction(): string {
    for (const action of ["reply", "copy", "forward", "pin", "delete", "select"] as const) {
      const configured = commandOverrides[`message.${action}`];
      if (configured !== null && configured !== undefined && configured.length > 0) return action;
    }
    return "none";
  }

  function executeDoubleRmbAction(item: Item) {
    const rmbAction = activeDoubleRmbAction();
    if (rmbAction === "reply") startReply(item.first);
    else if (rmbAction === "copy" && item.text && canCopyItem(item)) {
      void copyToClipboard(maskItemSpoilers(item), "Текст скопирован");
    }
    else if (rmbAction === "forward") {
      const ids = forwardableIds(item);
      if (ids.length > 0) onforward(ids, false);
    }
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
    const rmbAction = activeDoubleRmbAction();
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

  let pinnedToBottom = false;
  let bottomPinSuppressed = false;
  let windowFocused = $state(typeof document === "undefined" ? true : document.hasFocus());

  let overlayRevision = $state(0);
  let stopOverlaySubscription: (() => void) | null = null;

  function stopWatchingOverlay() {
    stopOverlaySubscription?.();
    stopOverlaySubscription = null;
  }

  function coveredByOverlay(): boolean {
    return !!scroller?.closest('[hidden], [inert], [aria-hidden="true"]') ||
      modalOpen() || ariaModalOpen();
  }

  // Only observe while an otherwise visible receipt is blocked. A menu can
  // close without any focus, visibility or scroll event reaching the pane.
  function watchOverlay() {
    if (stopOverlaySubscription || typeof MutationObserver === "undefined") return;
    stopOverlaySubscription = subscribeOverlayMutations(() => {
      if (coveredByOverlay()) return;
      stopWatchingOverlay();
      overlayRevision += 1;
    }, [scroller]) ?? null;
  }

  // The window subscribes only to the changes that cross the bottom margin.
  // The exact DOM position is still checked when a live message arrives.
  export function notificationPane(id = peerId, topic: number | null = topicId): HTMLElement | undefined {
    if (id !== peerId || topic !== topicId || readBlocked || blockEReadBlocked || navigatingHistory || paneKey !== mountedPaneKey || loading || !atBottom ||
      pinReturn || !jobLive(mountJob) || !scroller?.isConnected || !windowFocused || !pageVisible()) return;
    return scroller;
  }

  function visibleTail(watch = false): boolean {
    if (!notificationPane() || !scroller || !document.hasFocus() || document.visibilityState !== "visible" ||
      (scroller.scrollTop < winTop && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= BOTTOM_MARGIN)) return false;
    if (!coveredByOverlay()) return true;
    if (watch) watchOverlay();
    return false;
  }

  // Main also asks the split pane before updating badges and notifications.
  // A forum event without a topic belongs to General. An unfiltered pane sees all topics.
  export function isViewingLatest(eventPeerId = peerId, eventTopicId: number | null = topicId): boolean {
    return eventPeerId === peerId && (topicId === null || (eventTopicId ?? GENERAL_TOPIC_ID) === topicId) &&
      visibleTail();
  }

  $effect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      windowFocused = true;
    };
    const onBlur = () => {
      windowFocused = false;
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  });

  $effect(() => {
    void overlayRevision;
    if (ghostRead) {
      if (readPending || reading) deferredForException = true;
      readPending = false;
    } else if (deferredForException) {
      // A confirmed peer exception can arrive after history. Simply disabling
      // ghost mode must not replay private views from an earlier preference.
      deferredForException = false;
      if (ghostProfile) readPending = true;
    }
    if (readBlocked || blockEReadBlocked || navigatingHistory || !windowFocused || !pageVisible() || loading || !atBottom || pinReturn) {
      stopWatchingOverlay();
      return;
    }
    if (!ghostRead) untrack(() => void flushPendingRead());
  });

  $effect(() => {
    void winTop;
    void overlayRevision;
    if (localChannel || !onlocalview || !ghostRead || readBlocked || blockEReadBlocked || navigatingHistory || loading || !atBottom || pinReturn || !scroller) return;
    if (!pageVisible() || !windowFocused) return;
    const lastItem = items[items.length - 1];
    if (!lastItem) return;
    const latestId = lastItem.parts.reduce((max, p) => (p.id > max ? p.id : max), lastItem.first.id);
    if (latestId <= 0) return;
    const rowKey = String(lastItem.key);
    const frame = requestAnimationFrame(() => {
      if (!ghostRead || !scroller || !visibleTail(true)) return;
      const target = content?.querySelector<HTMLElement>(`[data-row-key="${rowKey}"]`);
      if (!target) return;
      const sr = scroller.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      if (tr.height > 0 && tr.top < sr.bottom && tr.bottom > sr.top) {
        onlocalview(peerId, latestId);
      }
    });
    return () => cancelAnimationFrame(frame);
  });

  function syncScrollWindow({ scrollTop, clientHeight, scrollHeight }: HTMLElement) {
    applyScrollWindow(scrollTop, clientHeight, scrollHeight);
  }

  function applyScrollWindow(scrollTop: number, clientHeight: number, scrollHeight: number) {
    winTop = scrollTop;
    winHeight = clientHeight || winHeight;
    lastScrollHeight = scrollHeight;
    const gap = scrollHeight - scrollTop - clientHeight;
    if (gap > BOTTOM_MARGIN) bottomPinSuppressed = false;
    pinnedToBottom = !bottomPinSuppressed && !pendingUnreadScroll && gap <= 2;
    atBottom = gap < BOTTOM_MARGIN;
    if (atBottom) unseen = 0;
  }

  let bottomPinToken = 0;
  let bottomPinRaf = 0;
  let pendingUnreadScroll = false;

  function resetBottomPin(live = false) {
    if (bottomPinRaf) cancelAnimationFrame(bottomPinRaf);
    bottomPinRaf = 0;
    renderTail = live;
    pinnedToBottom = false;
    pendingBottomPin = false;
    pendingUnreadScroll = false;
    bottomPinTimer.cancel();
    return ++bottomPinToken;
  }

  async function scrollToBottom(job?: AccountJob, live = false) {
    if (destroyed || (job && !jobLive(job))) return;
    cancelTimelineJourney();
    bottomPinSuppressed = false;
    const token = resetBottomPin(live);
    unreadFrom = null;
    revealState = null;
    await tick();
    if (token !== bottomPinToken) return;
    renderTail = false;
    if (destroyed || (job && !jobLive(job))) return;
    if (scroller) {
      winHeight = scroller.clientHeight || winHeight;
      winTop = tailTop;
      flushSync();
      if (destroyed || token !== bottomPinToken || (job && !jobLive(job)) || !scroller) return;

      for (let pass = 0; pass < 2; pass++) {
        let changed = false;
        for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
          const h = row.getBoundingClientRect().height || row.offsetHeight;
          if (recordRowHeight(row, h)) changed = true;
        }
        pendingRowSizes.clear();
        // The note and padding sit outside layout.total. Settle the actual
        // window before scrolling so removing leading rows can't clamp scrollTop.
        const bottom = Math.max(0, scroller.scrollHeight - (scroller.clientHeight || winHeight));
        if (!changed && winTop === bottom) break;
        if (changed) rowHeightsRevision += 1;
        winTop = bottom;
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
      });
    }
  }

  /** First index of the row that carries `id` (albums: any part, as in
   *  revealMessage), or -1 when it is not in the loaded page. */
  function rowIndexOf(id: number): number {
    let low = 0;
    let high = items.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const item = items[mid];
      if (id < item.key) high = mid - 1;
      else if (id > item.parts[item.parts.length - 1].id) low = mid + 1;
      else return item.key === id || historyIndex(item.parts, id) >= 0 ? mid : -1;
    }
    return -1;
  }

  type ViewportAnchor = { id: number; offset: number };

  // A day or unread divider can move to a different row on prepend. Anchor
  // the message itself when it has a box, falling back to the row for services.
  function messageTop(row: HTMLElement, rect: DOMRect): number {
    const box = row.querySelector<HTMLElement>("[data-key]")?.getBoundingClientRect();
    return box?.height ? box.top : rect.top;
  }

  function captureHeadAnchor(scroll: HTMLElement, merged: Message[], preferFrom?: number | null): ViewportAnchor | null {
    const viewport = scroll.getBoundingClientRect();
    const top = viewport.top + topInset;
    const bottom = viewport.top + scroll.clientHeight - bottomInset;
    let fallback: ViewportAnchor | null = null;
    for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      if (rect.top >= bottom) break;
      const item = items[rowIndexOf(Number(row.dataset.rowKey))];
      const part = item?.parts.find((part) => historyIndex(merged, part.id) >= 0);
      if (!part) continue;
      const anchor = { id: part.id, offset: messageTop(row, rect) - top };
      // A late row inside the incoming page may now be the first visible
      // item. Keep the original page steady if it is still on screen.
      if (preferFrom == null || part.id >= preferFrom) return anchor;
      fallback ??= anchor;
    }
    return fallback;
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
      // Short rows bring more unmeasured rows above the anchor into view.
      // Publish their heights and the matching window position together until
      // the top spacer settles. Bound the work even for pathological layouts.
      for (let pass = 0; pass < 6; pass++) {
        const start = winStart;
        let changed = false;
        for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
          const rect = row.getBoundingClientRect();
          if (recordRowHeight(row, rect.height)) changed = true;
          if (row.dataset.rowKey === key) top = scroll.scrollTop + messageTop(row, rect) - viewportTop - anchor.offset;
        }
        if (changed) rowHeightsRevision += 1;
        if (top !== null) winTop = Math.max(0, top);
        flushSync();
        if (!jobLive(job) || scroll !== scroller) return false;
        if (winStart === start) break;
      }
    }
    setScrollTop(scroll, Math.max(0, top ?? previousTop));
    if (top !== null) {
      notifySmoothScrollShift(scroll, scroll.scrollTop - previousTop);
      timelineMotion?.shift(scroll.scrollTop - previousTop);
    }
    syncScrollWindow(scroll);
    return top !== null;
  }

  async function navigateDown() {
    cancelTimelineJourney();
    const origin = pinReturn;
    pinReturn = null;
    const job = origin?.job ?? startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    revealSeq += 1;
    clearRevealShowTimer();
    revealState = null;
    if (origin) {
      resetBottomPin();
      if (scroller && restoreViewport(scroller, origin.anchor, scroller.scrollTop, job)) return;
      if (jobLive(job)) await scrollToBottom(job);
      return;
    }
    if (unseen > 0 && !reading && !readPending && !ghostRead) readPending = true;
    await scrollToBottom(job);
    if (jobLive(job)) void flushPendingRead();
  }

  /** The id of the first unread incoming row of `rows` (oldest first): the
   *  last `unread` incoming rows are the unread ones, so the anchor is their
   *  oldest — the message the divider is drawn before. */
  function unreadAnchorId(rows: Message[], unread: number): number | null {
    if (unread <= 0) return null;
    let first: number | null = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].outgoing) continue;
      first = rows[i].id;
      if (--unread === 0) break;
    }
    return first;
  }

  /** Re-bases the render window on the unread divider and scrolls there
   *  WITHOUT requiring the row to be mounted: the divider usually sits far
   *  above the current window, where querySelector finds nothing. The model
   *  offset mounts it first, then the real element position refines it. */
  async function scrollToUnread(job: AccountJob) {
    if (destroyed || !jobLive(job)) return;
    const seq = openSeq;
    const token = resetBottomPin();
    pendingUnreadScroll = true;
    try {
      await tick();
      if (destroyed || token !== bottomPinToken || seq !== openSeq || !jobLive(job) || !scroller) return;
      noteHeadScroll();
      if (headScroll?.moved) return;
      const index = unreadFrom === null ? -1 : rowIndexOf(unreadFrom);
      if (index < 0) return; // Not in the loaded page: keep the current position.
      const offset = Math.max(0, layout.cum[index] - 12);
      winTop = offset;
      flushSync();
      if (destroyed || token !== bottomPinToken || seq !== openSeq || !jobLive(job) || !scroller) return;
      // The divider's row may be positioned. Measure against the scroller
      // viewport so the offset includes earlier rows and the day pill above it.
      const divider = content?.querySelector(".unread-divider")?.getBoundingClientRect();
      const top = divider && divider.height > 0
        ? scroller.scrollTop + divider.top - scroller.getBoundingClientRect().top - scroller.clientTop - topInset - 12
        : offset;
      setScrollTop(scroller, Math.max(0, top));
      pendingUnreadScroll = false;
      syncScrollWindow(scroller);
    } finally {
      if (token === bottomPinToken) pendingUnreadScroll = false;
    }
  }

  // An account switch unmounts this chat; in-flight async work must not keep
  // calling the API under the NEW active account (a cross-account read/send).
  let destroyed = false;
  onDestroy(() => {
    // A same-account chat close flushes synchronously. Logout/account switch
    // invalidates mountJob first, so an unmount cannot resurrect a purged draft.
    flushDraft();
    destroyed = true;
    cancelPdfRead();
    pdfSeq += 1;
    pdfViewer = null;
    pdfLoadingId = null;
    savedSourcesOpen = false;
    scheduledQueueOpen = false;
    cancelActiveMessageSwipe("context-change");
    messageSummaryCache.generation += 1;
    messageSummaryCache.values.clear();
    messageSummaryCache.pending.clear();
    releaseChatPlayback(stopPanePlayback);
    stopWatchingOverlay();
    clearTranslationState();
    cancelAudioFade?.();
    cancelAudioFade = null;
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
    cancelTimelineJourney();
    timelineHideTimer.cancel();
    scrollPauseTimer.cancel();
    scroller?.removeAttribute("data-scrolling");
    if (reactionBurstTimer !== null) {
      clearTimeout(reactionBurstTimer);
      reactionBurstTimer = null;
    }
    arrivals.clear();
    clearMessageFlash();
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    suppressClick = false;
    resetBottomPin();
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
    renderCache.clear();
    previousExactRows = undefined;
    regexBatches.clear();
    regexHiddenReasons.clear();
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
    searchRawResults = [];
    searchTotal = 0;
    searchNextBeforeId = null;
    // The search effect releases the previous cursor using its original slot and peer.
    searchHasMore = false;
    searchLoadError = "";
    saves = {};
    richDocumentSaves.clear();
    cancelPdfRead();
    pdfSeq += 1;
    pdfViewer = null;
    pdfLoadingId = null;
    savedSourcesOpen = false;
    scheduledQueueOpen = false;
    cancelActiveMessageSwipe("context-change");
    outgoingQueue = [];
    outboxLoad += 1;
    outboxMutations.clear();
    uploads = [];
    pendingReactions.clear();
    pendingEditId = null;
    markedVoiceReadIds.clear();
    failedStreamKeys.clear();
    roundDeviceTags = new Map();
    translations.clear();
    summaryRequested.clear();
    messageSummaryCache.generation += 1;
    messageSummaryCache.values.clear();
    messageSummaryCache.pending.clear();
    aiToolsOpen = false;
    previewChoice = null;
    savedPreviewChoice = null;
    editPreviewChanged = false;
    translatingIds.clear();
    translateReqVersions.clear();
    pollTranslations.clear();
    translatingPollIds.clear();
    pollTranslateReqVersions.clear();
    autoTranslateTried.clear();
    autoTranslationRequests.clear();
    deletedDuringLoadIds.clear();
    previewRevisions.clear();
    burning.clear();
    pageChanges.clear();
    headChanges = null;
    receiptsAsc = [];
    if (undoSendTimer !== null) {
      clearInterval(undoSendTimer);
      undoSendTimer = null;
    }
    undoSendJob?.releaseMentions?.();
    undoSendJob = null;
    openLinkSeq += 1;
    resolveLinkGuard(false);
  });

  /** A switch invalidates the account epoch; unmount invalidates local work. */
  function jobLive(job: AccountJob): boolean {
    return !destroyed && accountJobIsCurrent(job);
  }

  let mountJob = startAccountJob(accountSlot);

  // Invalidation cancels older async work even when the backend rejects
  // logout. Rebind the two panes in place so editor state survives the error.
  export function resumeAfterFailedLogout() {
    const next = startAccountJob(accountSlot);
    if (!jobLive(next) || jobLive(mountJob)) return;
    mountJob = next;
    cancelTimelineJourney();
    clearMediaReplacement();
    quoteInFlight.clear();
    quoteRefreshTick++;
    untrack(() => checkRegexMessages(next, true));
    chatTranslations.invalidatePending();
    // Abandoned continuations cannot publish into this epoch or release IDs
    // claimed by newer operations. Resync reads the committed state instead.
    deletingIds = new Set();
    burning.clear();
    pendingReactions.clear();
    pendingEditId = null;
    sending = false;
    p2pBusy = false;
    pollBusy = false;
    voting = {};
    inlineBusyKey = null;
    queueAction = null;
    uploads = [];
    stopAudioLoad();
    markedVoiceReadIds.clear();
    for (const [id, save] of Object.entries(saves)) {
      if (save.busy) delete saves[Number(id)];
    }
    topicReadSent = 0;
    deferredForException = false;
    reading = false;
    stopWatchingOverlay();
    olderRequest = null;
    loadingOlder = false;
    gapFillInFlight.clear();
    pendingPages = 0;
    pageChanges.clear();
    headChanges = null;
    pinReturn = null;
    revealState = null;
    clearRevealShowTimer();
    pinsDrawerLoading = false;
    pinsDrawerLoadingMore = false;
    if (searchOpen && (searchBusy || searchLoadingMore)) searchRestart++;
    flushDraft();
    open();
    if (pinsDrawerOpen) void loadPinsDrawer(true);
    void refreshOutgoingQueue(true);
  }
  const composerDraft = $derived(editing ? savedDraft : draft);
  type DraftSnapshot = { source: string; revision: number };

  // The composer can switch to editing a message while a send is pending.
  // Only consume the original draft, even if the edit has identical text.
  function consumeDraft(snapshot: DraftSnapshot | null): boolean {
    if (!snapshot || draftRevision !== snapshot.revision || composerDraft !== snapshot.source) return false;
    if (editing) { savedDraft = ""; savedPreviewChoice = null; }
    else { draft = ""; previewChoice = null; }
    return true;
  }

  let draftRevision = 0;
  // Sending an unchanged restored draft takes ownership of its publication.
  // Simply reopening a chat while another send is pending must not do so.
  let submittedDraftRevision = -1;
  // A send can finish after the keyed pane closes. Keep the identity of its
  // final publication so Main can distinguish an equally worded newer draft.
  let lastPublishedDraft: DraftUpdate | null = null;
  function acceptClosedDraft(snapshot: DraftSnapshot | null) {
    if (destroyed && snapshot && snapshot.revision === draftRevision &&
        lastPublishedDraft?.text === snapshot.source && accountJobIsCurrent(mountJob)) {
      onacceptdraft?.(lastPublishedDraft);
    }
  }

  // Called if a pending send completes after this chat has already reopened.
  export function clearRestoredDraft(update: DraftUpdate): boolean {
    if (update.peerId !== peerId || update.slot !== accountSlot || (update.topicId ?? null) !== topicId) return true;
    if (!jobLive(mountJob) || draftRevision > 1 || composerDraft !== update.text || pendingUndoDraft || sending) return false;
    if (editing) { savedDraft = ""; savedPreviewChoice = null; }
    else { draft = ""; previewChoice = null; }
    return true;
  }

  let draftPublishRevision = 0;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;

  function publishDraft(text: string, revision: number) {
    if (destroyed || !accountJobIsCurrent(mountJob)) return;
    const update = { slot: accountSlot, peerId, text, revision, ...(topicId === null ? {} : { topicId }),
      untouched: draftRevision <= 1 && text === initialDraft && submittedDraftRevision !== draftRevision };
    lastPublishedDraft = update;
    // Main saves under update.slot/update.peerId: on a fast chat switch the
    // unmount flush lands after open() already moved its mutable fallbacks.
    ondraft(text, update);
  }

  export function flushDraft() {
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    const text = mergeDrafts(pendingUndoDraft, composerDraft);
    if (!text && draftRevision <= 1) return;
    publishDraft(text, ++draftPublishRevision);
  }

  $effect(() => {
    // Track editor changes independently so a countdown cannot invalidate a send.
    void composerDraft;
    draftRevision += 1;
  });

  // The local editor may mount before the cloud snapshot. Only hydrate an
  // untouched, initially empty editor. A deliberate clear is an edit too.
  $effect(() => {
    const incoming = initialDraft;
    if (!incoming) return;
    untrack(() => {
      if (draftRevision <= 1 && !draft && !editing && !undoSendJob && jobLive(mountJob)) {
        draft = incoming;
      }
    });
  });

  let draftEffectSeeded = false;
  $effect(() => {
    const text = mergeDrafts(pendingUndoDraft, composerDraft);
    const revision = ++draftPublishRevision;
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    if (destroyed || !accountJobIsCurrent(mountJob)) return;
    if (!draftEffectSeeded) {
      draftEffectSeeded = true;
      // Avoid overwriting a freshly hydrating cloud draft with an untouched empty mount state.
      if (!text.trim()) return;
    }
    draftTimer = setTimeout(() => {
      draftTimer = null;
      publishDraft(text, revision);
    }, 400);
  });

  // Ids with a burn in flight: the server's deletion event can arrive BEFORE
  // the burn response returns the preserved path, so applyDeletion must not
  // drop the row out from under the pending chip.
  let burning = new Set<number>();

  let reading = false;
  let readPending = false;
  let deferredForException = false;
  let readGeneration = 0;
  let privacyGeneration = 0;
  $effect(() => {
    if (ghostRead) {
      privacyGeneration += 1;
      if (reading) topicReadSent = 0;
    }
  });

  // Capture the visible tail before starting IPC. A later delivery must stay unread.
  let localReadSent: { subscriptionId: string; latest: number } | null = null;
  $effect(() => {
    const subscriptionId = dialog.localSubscriptionId;
    // Migrated subscriptions have an empty ID; unsaved previews have none.
    if (!localChannel || subscriptionId === undefined || scopeUnread <= 0 || loading || readBlocked || blockEReadBlocked || masked || !atBottom || pinReturn || !scroller) return;
    void winTop;
    void overlayRevision;
    const latest = messages.at(-1)?.id ?? 0;
    if (latest <= 0 || latest < dialog.lastId || !visibleTail(true)) return;
    if (localReadSent?.subscriptionId === subscriptionId && latest <= localReadSent.latest) return;
    const job = mountJob;
    const current = dialog;
    const slot = accountSlot;
    const notify = onlocalchannelchange;
    const request = { subscriptionId, latest };
    localReadSent = request;
    void api.markLocalChannelRead(current.id, subscriptionId, latest, slot).then((marked) => {
      if (marked && accountJobIsCurrent(job)) notify?.(current, slot, "read");
    }, () => {
      if (jobLive(job) && localReadSent === request) localReadSent = null;
    });
  });

  function markRead() {
    if (localChannel) return;
    readGeneration += 1;
    if (!jobLive(mountJob)) return;
    if (ghostRead) {
      deferredForException = true;
      return;
    }
    deferredForException = false;
    readPending = true;
    void flushPendingRead();
  }

  // mark_read clears the entire peer. Waiting for the tail prevents a jump
  // to the first unread divider from acknowledging newer, offscreen pages.
  async function flushPendingRead() {
    if (!readPending || localChannel || reading || ghostRead || !visibleTail(true)) return;
    stopWatchingOverlay();
    const job = mountJob;
    const generation = readGeneration;
    const permission = privacyGeneration;
    const stillAllowed = () => jobLive(job) && !ghostRead && permission === privacyGeneration;
    const maxId = messages.at(-1)?.id ?? 0;
    readPending = false;
    if (topicId !== null && maxId <= Math.max(topicReadSent, forumTopic?.readInboxMaxId ?? 0)) return;
    reading = true;
    try {
      if (topicId !== null) {
        topicReadSent = maxId;
        await forumApi.markRead(accountSlot, peerId, topicId, maxId);
        if (stillAllowed()) onforumread?.(topicId, maxId);
      } else {
        await api.markRead(peerId, accountSlot);
        // A late completion cannot clear a newer incoming or server count.
        if (stillAllowed() && generation === readGeneration) onread(peerId);
      }
    } catch {
      if (topicId !== null && jobLive(job)) topicReadSent = 0;
      // No immediate retry while offline. Another incoming or open can retry.
    } finally {
      if (jobLive(job)) {
        reading = false;
        if (readPending) void flushPendingRead();
      }
    }
  }

  async function loadHistoryPage(beforeId: number | null, isCurrent: () => boolean, stopAt = 0, forceFresh = false) {
    // An entire page can disappear while in flight. An empty viewport cannot
    // generate another scroll, so follow advancing cursors past hidden rows.
    let serverHeadId: number | null = null;
    for (;;) {
      const page = await revocablePromise(topicId === null
        ? runHistoryPageFlight(
            {
              slot: accountSlot,
              generation: startAccountJob(accountSlot).epoch,
              peerId,
              beforeId,
              limit: PAGE,
              topicId: null,
              forceFresh,
            },
            () => api.historyPage(peerId, beforeId, PAGE, accountSlot),
          )
        : forumApi.history(accountSlot, peerId, topicId, PAGE, beforeId));
      forceFresh = false;
      if (page.messages.length && isCurrent()) chatHistoryChanged(accountSlot, peerId);
      // Keep the first server boundary, even if only a later page has visible
      // messages. Older builds and topic pages expose only the displayed rows.
      const head = "serverHeadId" in page ? page.serverHeadId : page.messages[0]?.id;
      if (typeof head === "number") serverHeadId ??= head;
      const next = page.nextBeforeId;
      const done = next === null || next <= 0 || (beforeId !== null && next >= beforeId);
      // The gap can widen during this request. Return the advancing cursor
      // even when it crossed the original boundary, so the caller can recheck.
      if (done || next <= stopAt || !isCurrent() || page.messages.some((row) => row.deleted || !deletedDuringLoadIds.has(row.id))) {
        return { messages: page.messages, nextBeforeId: done ? null : next, serverHeadId };
      }
      beforeId = next;
    }
  }

  function applyOpenSettings(prefs: AppSettings) {
    const eff = effectivePrivacy(prefs, accountSlot);
    if (eff) {
      saveDeleted = eff.saveDeleted;
      saveTtl = eff.saveTtl;
      ghostProfile = eff.ghostRead;
    }
    ghostReadOnVoice = prefs.ghostReadOnVoice;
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

  let openSeq = 0;

  function open() {
    const seq = ++openSeq;
    closeMenuForOwner(menuOwner);
    const job = startAccountJob(accountSlot);
    const isCurrent = () => seq === openSeq && jobLive(job);
    if (!isCurrent()) return;
    const resync = !loading && messages.length > 0;
    headChanges ??= new Map();
    floodRetryUsed = false;
    clearFloodRetryTimer();
    loadPinned(job);
    if (!isCurrent()) return;
    revocablePromise(api.allowedReactions(peerId, accountSlot)).then(
      (list) => {
        if (isCurrent()) allowed = list;
      },
      () => {},
    );
    // Ticks are drawn in user and group chats; chat_receipts is a local
    // mirror of the readOutbox events, so a stub dialog (opened from search)
    // can seed the watermark without waiting for a live event.
    approxActivity = null;
    approxFetchKey = "";
    if (!resync) channelJoinBusy = localChannelBusy = false;
    if (topicId === null && (dialog.kind === "user" || dialog.kind === "group") && isCurrent()) {
      // Live receipts advance past the largest known ID. Preserve this tail
      // across overlapping reads without keeping a second copy of the index.
      const start = receiptLoadStart ??= receiptsAsc.length;
      revocablePromise(api.chatReceipts(peerId, 500, accountSlot)).then(
        (list) => {
          if (!isCurrent()) return;
          receiptLoadStart = null;
          if (!Array.isArray(list) || list.length === 0) return;
          readAt ??= list[0]?.at ?? null;
          if (receiptsAsc.length > start) {
            list = list.concat(receiptsAsc.slice(start).map(({ maxId, minAt }) => ({ maxId, at: minAt })));
          }
          receiptsAsc = buildReceiptsAsc(list);
          readBox = Math.max(readBox, receiptsAsc.at(-1)?.maxId ?? 0);
        },
        () => { if (isCurrent()) receiptLoadStart = null; },
      );
    }
    if (dialog.kind === "channel" && isCurrent() && !channelBusy) {
      const before = channelStatus;
      revocablePromise(api.channelStatus(peerId, accountSlot)).then(
        (status) => {
          if (isCurrent() && status && channelStatus === before && !channelBusy) channelStatus = status;
        },
        () => {},
      );
    }

    const loadFresh = () => {
      if (!isCurrent()) return;
      clearFloodRetryTimer();
      headChanges ??= new Map();
      if (scroller && messages.length > 0) headScroll = { top: scroller.scrollTop, moved: resync && !atBottom };
      revocablePromise(loadHistoryPage(null, isCurrent, 0, resync || seq > 1)).then(
        (page) => {
          if (!isCurrent()) return;
          try {
            const fresh = page.messages.reverse();
            noteHeadScroll();
            const scroll = headScroll?.moved ? scroller : undefined;
            // A cache correction due next frame must not overwrite the fresh
            // unread divider or a position the reader chose in the meantime.
            resetBottomPin();
            headScroll = null;
            if (scroll) {
              // The network can resolve before the scroll event's animation frame.
              // Mount the rows at the live position before choosing the anchor.
              syncScrollWindow(scroll);
              flushSync();
              if (!isCurrent()) return;
            }
            const previousTop = scroll?.scrollTop ?? 0;
            const cursor = page.nextBeforeId;
            const keepCursor = resync && messages.length > 0 && (fresh.length === 0 ||
              (historyHeadId !== null && cursor !== null &&
                (reachedStart || (historyBeforeId !== null && historyBeforeId < cursor))));
            // An isolated delivery, even one from before resync, does not
            // certify the range between it and the last contiguous head.
            if (keepCursor && cursor !== null && historyHeadId !== null) {
              rememberHistoryGap(cursor, historyHeadId);
            }
            // A full page of retained copies can displace every server row.
            // Its raw head is still below the cursor and has yet to be paged in.
            if (cursor === null || page.serverHeadId === null || cursor <= page.serverHeadId) {
              historyHeadId = page.serverHeadId;
            }
            const merged = mergeHead(fresh, resync);
            prepareDerivedHead(merged);
            const anchor = scroll ? captureHeadAnchor(scroll, merged) : null;
            messages = merged;
            headChanges = null;
            pruneMetadataToLiveMessages(merged);
            if (!keepCursor) {
              historyBeforeId = page.nextBeforeId;
              reachedStart = page.nextBeforeId === null;
            }
            if (!resync) unreadFrom = unreadAnchorId(messages, scopeUnread);
            const finishFresh = () => {
              if (!isCurrent()) return;
              headScroll = null;
              loading = false;
              if (!resync && scopeUnread > 0) markRead();
              void fillShortViewport(isCurrent);
            };
            if (scroll) {
              restoreViewport(scroll, anchor, previousTop, job);
              finishFresh();
            } else {
              const scrolled = !resync && unreadFrom !== null ? scrollToUnread(job) : scrollToBottom(job);
              revocablePromise(scrolled).then(finishFresh, finishFresh);
            }
          } catch (err) {
            if (isCurrent()) {
              headChanges = null;
              error = describeError(err);
              headScroll = null;
              loading = false;
            }
          }
        },
        (err) => {
          if (!isCurrent()) return;
          headScroll = null;
          const waitSec = floodWaitSecondsFromError(err);
          if (!floodRetryUsed && waitSec > 0 && (messages.length > 0 || waitSec <= 30)) {
            floodRetryUsed = true;
            headChanges = null;
            if (messages.length > 0) loading = false;
            floodRetryTimer = setTimeout(() => {
              floodRetryTimer = null;
              if (isCurrent()) loadFresh();
            }, (waitSec + 1) * 1000);
            return;
          }
          error = describeError(err);
          headChanges = null;
          loading = false;
        },
      );
    };

    const loadCached = () => {
      if (!isCurrent()) return;
      revocablePromise(api.cachedHistory(peerId, null, PAGE, accountSlot, topicId)).then(
        (cached) => {
          if (!isCurrent()) return;
          try {
            const cachedRows = cached.reverse();
            if (cachedRows.length > 0) {
              const merged = mergeHead(cachedRows);
              prepareDerivedHead(merged);
              messages = merged;
              // With unread messages the first painted frame must already sit on the
              // divider: jumping to the bottom here made the view hop once the fresh
              // page landed (and left the divider row outside the render window).
              unreadFrom = unreadAnchorId(messages, scopeUnread);
              const positioned = unreadFrom !== null ? scrollToUnread(job) : scrollToBottom(job);
              revocablePromise(positioned).then(() => {
                if (isCurrent() && headScroll && !headScroll.moved && scroller) {
                  headScroll.top = scroller.scrollTop;
                }
              });
            }
          } catch {
            // The cache is best-effort; the network load reports errors.
          }
          loadFresh();
        },
        () => {
          // The cache is only a head start; the network load reports errors.
          loadFresh();
        },
      );
    };

    const startInitialLoad = () => {
      if (!isCurrent()) return;
      if (resync) loadFresh();
      else loadCached();
    };

    // Live settings arrive as a prop; the null snapshot (tests, Main still
    // loading) pays one IPC round-trip for the same fields.
    if (appSettings) {
      applyOpenSettings(appSettings);
      startInitialLoad();
      return;
    }
    revocablePromise(api.getSettings()).then(
      (prefs) => {
        if (!isCurrent()) return;
        applyOpenSettings(appSettings ?? prefs);
        startInitialLoad();
      },
      () => {
        // Off is the safe fallback: a deleted row disappears as in plain Telegram.
        startInitialLoad();
      },
    );
  }

  // Tracking the reveal's own layout or message reads would restart it on scroll.
  $effect(() => {
    const request = jumpTo;
    if (!request || loading) return;
    let live = true;
    untrack(() => revealMessage(request.messageId))
      .catch((err) => {
        if (live && !destroyed && jumpTo === request) showToast(describeError(err));
      })
      .finally(() => {
        if (live && !destroyed && jumpTo === request) onjumped(request);
      });
    return () => { live = false; };
  });

  let olderRequest: Promise<void> | null = null;
  // Server cursor -> highest confirmed id on the older side of each gap.
  const gapBeforeIds = new Map<number, number>();
  const gapFillInFlight = new Map<number, Promise<void>>();
  const deletedDuringLoadIds = new Set<number>();
  // Non-head requests can overlap and outlive the head refresh.
  const pageChanges = new Map<number, HeadChange>();
  let pendingPages = 0;
  let pageGeneration = 0;

  function finishHistoryPage(job: AccountJob) {
    if (jobLive(job) && --pendingPages === 0) pageChanges.clear();
  }

  function visibleHistoryPage(rows: Message[]): Message[] {
    const visible: Message[] = [];
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (!row.deleted && deletedDuringLoadIds.has(row.id)) continue;
      const pending = pageChanges.get(row.id);
      const head = headChanges?.get(row.id);
      const change = head && pending ? { ...head, ...pending, deletedAt: pending.deletedAt ?? head.deletedAt } : pending ?? head;
      visible.push(applyHistoryChange(row, change));
    }
    return visible;
  }

  function mergeOlderRows(page: Message[]): Message[] {
    // A delayed live row or a concurrent around request may already occupy a
    // position inside this page. Never replace newer live data with a snapshot.
    const seen = new Set<number>();
    const extra = page.filter((m) => {
      if (seen.has(m.id) || historyIndex(messages, m.id) >= 0) return false;
      seen.add(m.id);
      return true;
    });
    if (!extra.length) return messages;
    const merged = extra.concat(messages);
    if (messages.length && extra[extra.length - 1].id > messages[0].id) merged.sort((a, b) => a.id - b.id);
    return merged;
  }

  function insertHistoryRows(page: Message[], job: AccountJob, prependBefore?: number | null) {
    const scroll = scroller;
    if (!scroll || !page.length) return;
    syncScrollWindow(scroll);
    flushSync();
    if (!jobLive(job) || scroll !== scroller) return;
    const merged = mergeOlderRows(page);
    if (merged === messages) return;
    const before = scroll.scrollHeight - scroll.scrollTop;
    const anchor = captureHeadAnchor(scroll, merged, prependBefore);
    messages = merged;
    if (anchor) {
      restoreViewport(scroll, anchor, scroll.scrollTop, job);
    } else if (prependBefore !== undefined) {
      cancelPendingRowFlush();
      flushSync();
      if (!jobLive(job) || scroll !== scroller) return;
      setScrollTop(scroll, Math.max(0, scroll.scrollHeight - before));
      syncScrollWindow(scroll);
    }
  }

  function rememberHistoryGap(cursor: number, stopAt: number) {
    // Repeated heads and independent gaps can converge on the same cursor.
    // Keep the entire outstanding range, including the older part.
    if (cursor > stopAt) gapBeforeIds.set(cursor, Math.min(stopAt, gapBeforeIds.get(cursor) ?? stopAt));
  }

  function fillHistoryGap(gapId: number): Promise<void> {
    const pending = gapFillInFlight.get(gapId);
    if (pending) return pending;
    const stopAt = gapBeforeIds.get(gapId);
    const job = startAccountJob(accountSlot);
    if (stopAt === undefined || !jobLive(job)) return Promise.resolve();
    const request = requestHistoryGap(gapId, stopAt, job);
    gapFillInFlight.set(gapId, request);
    return request;
  }

  async function requestHistoryGap(gapId: number, stopAt: number, job: AccountJob) {
    pendingPages++;
    try {
      let generation: number;
      let result: Awaited<ReturnType<typeof loadHistoryPage>>;
      do {
        generation = pageGeneration;
        result = await loadHistoryPage(gapId, () => jobLive(job), stopAt);
        if (!jobLive(job)) return;
      } while (generation !== pageGeneration);
      const page = visibleHistoryPage(result.messages);
      const currentStop = gapBeforeIds.get(gapId) ?? stopAt;
      gapBeforeIds.delete(gapId);
      if (result.nextBeforeId !== null) rememberHistoryGap(result.nextBeforeId, currentStop);
      insertHistoryRows(page, job);
    } catch {
      // Leave gapId tracked so a later scroll can retry.
    } finally {
      finishHistoryPage(job);
      if (jobLive(job)) gapFillInFlight.delete(gapId);
    }
  }

  async function fillShortViewport(isCurrent: () => boolean) {
    // A filtered page can fit the viewport without triggering a scroll event.
    // Fetch only until it overflows, the cursor stops, or the chat changes.
    try {
      await tick();
      while (isCurrent() && scroller && scroller.clientHeight > 0 && scroller.scrollHeight <= scroller.clientHeight) {
        const gap = gapBeforeIds.keys().next().value;
        if (gap !== undefined) {
          await fillHistoryGap(gap);
          if (gapBeforeIds.has(gap)) break;
        } else {
          const previousCursor: number | null = historyBeforeId;
          if (reachedStart || previousCursor === null) break;
          await loadOlder();
          if (historyBeforeId === previousCursor) break;
        }
        await tick();
      }
    } catch (err) {
      if (isCurrent()) error = describeError(err);
    }
  }

  function loadOlder(): Promise<void> {
    if (olderRequest) return olderRequest;
    const job = startAccountJob(accountSlot);
    if (loading || loadingOlder || reachedStart || (messages.length === 0 && historyBeforeId === null) || !scroller || !jobLive(job)) {
      return Promise.resolve();
    }
    loadingOlder = true;
    error = "";
    olderRequest = (async () => {
      pendingPages++;
      try {
        const beforeId = historyBeforeId ?? messages[0]?.id ?? null;
        let generation: number;
        let page: Awaited<ReturnType<typeof loadHistoryPage>>;
        do {
          generation = pageGeneration;
          page = await loadHistoryPage(beforeId, () => jobLive(job));
          if (!jobLive(job)) return;
        } while (generation !== pageGeneration);
        const older = visibleHistoryPage(page.messages);
        if (historyBeforeId === beforeId || (historyBeforeId === null && !reachedStart)) {
          historyBeforeId = page.nextBeforeId;
          reachedStart = page.nextBeforeId === null;
        }
        insertHistoryRows(older, job, beforeId);
      } finally {
        finishHistoryPage(job);
        if (jobLive(job)) {
          olderRequest = null;
          loadingOlder = false;
        }
      }
    })();
    return olderRequest;
  }

  let headerScrolled = $state(false);
  let headerCollapsed = $state(false);
  let timelineVisible = $state(false);
  let timelineRatio = $state(1);
  let timelineScrollable = $state(false);
  const timelineHideTimer = createIdleTimer(1400, () => { timelineVisible = false; });

  const timelineScopeKey = $derived(`${dialog.id}:${topicId ?? ""}`);
  $effect(() => {
    void timelineScopeKey;
    headerScrolled = false;
    headerCollapsed = false;
    timelineVisible = false;
    timelineRatio = 1;
    timelineScrollable = false;
    timelineHideTimer.cancel();
  });

  $effect(() => {
    void layout.total;
    if (scroller) {
      timelineScrollable = scroller.scrollHeight > scroller.clientHeight + 4;
    }
  });

  $effect(() => {
    if (!prefs.collapseHeaderOnScroll || selecting || searchOpen) {
      headerCollapsed = false;
    }
  });

  let timelineViewportRatio = $state(0.2);

  function scrubToRatio(ratio: number) {
    cancelTimelineJourney();
    if (!scroller || items.length === 0) return;
    const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 1));
    if (clamped < 0.998) {
      resetBottomPin();
    } else {
      bottomPinSuppressed = false;
    }
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    setScrollTop(scroller, clamped * maxScrollTop);
    syncScrollWindow(scroller);
    showFloatingDay();
    timelineRatio = maxScrollTop > 0 ? clamped : 1;
    timelineViewportRatio = scroller.scrollHeight > 0
      ? Math.min(1, Math.max(0.05, scroller.clientHeight / scroller.scrollHeight))
      : 1;
    if (prefs.chatTimelineScrubber && (items.length >= 25 || maxScrollTop > 40)) {
      timelineVisible = true;
      timelineHideTimer.schedule();
    }
  }

  function scrubToItemIndex(idx: number) {
    cancelTimelineJourney();
    if (!scroller || items.length === 0) return;
    resetBottomPin();
    const clamped = Math.max(0, Math.min(items.length - 1, idx));
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const ratio =
      clamped === items.length - 1
        ? 1
        : layout.total > 0
          ? (layout.cum[clamped] ?? 0) / layout.total
          : 0;
    setScrollTop(scroller, ratio * maxScrollTop);
    syncScrollWindow(scroller);
    showFloatingDay();
    timelineRatio = maxScrollTop > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScrollTop)) : 1;
    timelineViewportRatio = scroller.scrollHeight > 0
      ? Math.min(1, Math.max(0.05, scroller.clientHeight / scroller.scrollHeight))
      : 1;
    if (prefs.chatTimelineScrubber && (items.length >= 25 || maxScrollTop > 40)) {
      timelineVisible = true;
      timelineHideTimer.schedule();
    }
  }

  let lastGapScrollTop = 0;
  let pendingBottomPin = false;
  const bottomPinTimer = createIdleTimer(140, () => {
    if (pendingBottomPin && pinnedToBottom && !bottomPinSuppressed && scroller && scroller.scrollHeight > scroller.clientHeight) {
      pendingBottomPin = false;
      setScrollTop(scroller, scroller.scrollHeight);
      winTop = scroller.scrollTop;
    }
  });
  function onscroll() {
    if (!scroller) return;
    bottomPinTimer.schedule();
    const { scrollTop: curScrollTop, scrollHeight, clientHeight } = scroller;
    const prevGapScrollTop = lastGapScrollTop;
    const scrolledDown = curScrollTop > prevGapScrollTop && curScrollTop > 0;
    const scrolledUp = prevGapScrollTop > 0 && curScrollTop < prevGapScrollTop;
    const distFromBottom = Math.max(0, scrollHeight - clientHeight - curScrollTop);
    if (scrolledUp) {
      bottomPinSuppressed = true;
      pendingBottomPin = false;
      pinnedToBottom = false;
    }
    lastGapScrollTop = curScrollTop;
    headerScrolled = scrollHeight > clientHeight + 24 && (distFromBottom > 36 || curScrollTop > 24);
    if (prefs.collapseHeaderOnScroll && !selecting && !searchOpen) {
      if (scrolledUp && distFromBottom > 260 && curScrollTop > 120) {
        headerCollapsed = true;
      } else if (scrolledDown || distFromBottom < 120) {
        headerCollapsed = false;
      }
    }
    if (prefs.chatTimelineScrubber && (items.length >= 25 || scrollHeight - clientHeight > 40)) {
      const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
      const nextRatio = maxScrollTop > 0 ? Math.min(1, Math.max(0, curScrollTop / maxScrollTop)) : 1;
      if (Math.abs(nextRatio - timelineRatio) >= 0.0008) {
        timelineRatio = nextRatio;
      }
      const nextVp = scrollHeight > 0 ? Math.min(1, Math.max(0.05, clientHeight / scrollHeight)) : 1;
      if (Math.abs(nextVp - timelineViewportRatio) >= 0.01) {
        timelineViewportRatio = nextVp;
      }
      if (!timelineVisible) timelineVisible = true;
      timelineHideTimer.schedule();
    } else if (timelineVisible) {
      timelineVisible = false;
      timelineHideTimer.cancel();
    }
    applyScrollWindow(curScrollTop, clientHeight, scrollHeight);
    showFloatingDay();
    if (curScrollTop < LOAD_MARGIN) {
      const job = mountJob;
      loadOlder().catch((err) => {
        if (jobLive(job)) error = describeError(err);
      });
    }
    if ((scrolledDown || scrolledUp) && gapBeforeIds.size > 0 && visibleRows.length > 0) {
      // The cursor can itself be hidden. Include the interval between the
      // first mounted row and its predecessor when deciding to fill a gap.
      const previous = items[winStart - 1];
      const firstId = previous ? (previous.parts.at(-1)?.id ?? previous.first.id) + 1 : 0;
      const lastItem = visibleRows[visibleRows.length - 1];
      const lastId = lastItem.parts[lastItem.parts.length - 1]?.id ?? lastItem.first.id;
      for (const gapId of gapBeforeIds.keys()) {
        if (gapId >= firstId && gapId <= lastId) {
          void fillHistoryGap(gapId);
          break;
        }
      }
    }
  }

  let scrollRaf = 0;
  const scrollPauseTimer = createIdleTimer(160, () => scroller?.removeAttribute("data-scrolling"));
  function releaseBottomPinOnScroll() {
    // Immediately drop bottom pin if the user moved upward before any queued
    // ResizeObserver flush runs, so measurement flushing never drags them back down.
    if (scroller && scroller.scrollTop < winTop) {
      // A queued second pass must yield to a real scroll before the next frame.
      resetBottomPin();
      if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= BOTTOM_MARGIN) atBottom = false;
    }
  }

  function scheduleScroll() {
    noteHeadScroll();
    // The animation updates its virtual window directly. Do not schedule
    // history gap fetches, bottom pinning or header flips on each travel frame.
    if (timelineJourneyActive && timelineMotion) return;
    releaseBottomPinOnScroll();
    if (pendingUnreadScroll && scroller && scroller.scrollTop !== winTop) {
      resetBottomPin();
    }
    // A scrollbar jump can leave the entire mounted range behind. Publish the
    // new window before the next frame, even when a scroll callback is queued.
    // Keep ordinary scrolling, read receipts and pagination batched in rAF.
    if (scroller && Math.abs(scroller.scrollTop - winTop) > OVERSCAN_PX) {
      winTop = scroller.scrollTop;
    }
    if (prefs.pauseAnimationsOnScroll && scroller) {
      if (!scroller.hasAttribute("data-scrolling")) {
        scroller.setAttribute("data-scrolling", "1");
      }
      scrollPauseTimer.schedule();
    } else if (scrollPauseTimer.pending) {
      scrollPauseTimer.cancel();
      scroller?.removeAttribute("data-scrolling");
    }
    // Keep timeline thumb locked to real scroll position without waiting for rAF.
    if (prefs.chatTimelineScrubber && scroller) {
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const isScrollable = maxScrollTop > 4;
      if (isScrollable !== timelineScrollable) timelineScrollable = isScrollable;
      if (isScrollable) {
        const nextRatio = Math.min(1, Math.max(0, scroller.scrollTop / maxScrollTop));
        if (Math.abs(nextRatio - timelineRatio) >= 0.0004) {
          timelineRatio = nextRatio;
        }
      }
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

  function historyIndex(rows: Message[], id: number): number {
    let low = 0;
    let high = rows.length - 1;
    if (high < 0 || id > rows[high].id || id < rows[0].id) return -1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].id === id) return mid;
      if (rows[mid].id < id) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }

  function append(message: Message, typeText = false) {
    if (deletedDuringLoadIds.has(message.id) || historyIndex(messages, message.id) >= 0) return false;
    const outOfOrder = message.id < (messages.at(-1)?.id ?? 0);
    queueArrival(message, typeText);
    const updated = [...messages, message];
    messages = outOfOrder ? updated.sort((a, b) => a.id - b.id) : updated;
    noteHeadChange(message.id, { delivered: true });
    return true;
  }

  /** Local command replies and live updates can arrive in either order. */
  function applyDeletion(ids: number[], keepLocally?: boolean) {
    receive({ type: "deleted", peerId, ids, keepLocally });
  }

  /** Live events from Telegram, routed here by Main while this chat is open. */
  // Sending files: chosen with the clip button, pasted, or dropped.
  let picked = $state<File[] | null>(null);
  let pickedCaption = $state("");
  let pickedSpoilers = $state<boolean[]>([]);
  type MediaReplacementSession = { target: Message; files: File[]; scope: OutgoingScope; job: AccountJob };
  let mediaReplacement = $state.raw<MediaReplacementSession | null>(null);
  let replacementOperation: MediaReplacementSession | null = null;
  let replacingMedia = $state(false);
  function clearMediaReplacement() {
    mediaReplacement = null;
    replacementOperation = null;
    replacingMedia = false;
  }
  function mediaReplacementIsCurrent(session: MediaReplacementSession): boolean {
    return mediaReplacement === session && jobLive(session.job) && scopeMatchesCurrent(session.scope);
  }
  let photoPickerOpen = $state(false);
  /** Formats Telegram accepts as a compressed photo (WebP stickers stay raw). */
  const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/bmp"]);
  /** Telegram's limit of items in one album. */
  const ALBUM_MAX = 10;
  let dragging = $state(false);
  $effect(() => {
    if (!masked) return;
    // Drop transient menus and destructive prompts. Editors and file captions
    // remain mounted in an inert portal so that their drafts survive the mask.
    untrack(() => {
      emojiOpen = false;
      p2pMenuOpen = false;
      dragging = false;
      confirmDel = null;
      adminConfirm = null;
      confirmClearLocalPins = false;
      confirmSpamExpand = null;
      confirmBurn = null;
      confirmEdit = null;
      resolveLinkGuard(false);
    });
  });
  let fileInput = $state<HTMLInputElement>();
  /** Files being uploaded right now, shown as a strip above the input. */
  let uploads = $state<{ token: string; name: string; size: number; done: number }[]>([]);

  type FileEntry = { file: File; token: string; asPhoto: boolean; video: string; spoiler?: boolean };
  type MentionSendPlan = {
    mentionIds?: readonly string[];
    // Only the not-yet-attempted tail of one explicit @all, never accepted parts.
    remainingBatches?: readonly string[];
    batchIndex?: number;
    batchTotal?: number;
    targetCount?: number;
    // An interrupted (not failed) tail may be explicitly resumed only in
    // the same active account generation; never silently send after a switch.
    resumeEpoch?: number;
  };
  type MentionBatchOutcome = { accepted: boolean; queued: boolean; failed: boolean };
  type OutgoingPayload =
    | { kind: "text"; text: string; reply: Message | null; sendOpts?: { silent?: boolean; scheduleDate?: number | null; raw?: boolean; linkPreview?: LinkPreviewOptions }; plan?: MentionSendPlan }
    | { kind: "voice"; blob: Blob; reply: Message | null }
    | {
        kind: "files";
        files: File[];
        caption: string;
        asPhoto: boolean;
        reply: Message | null;
        /** Null until metadata probing. A local staging failure keeps all groups. */
        groups: FileEntry[][] | null;
        itemSpoilers?: boolean[];
        mentionIds?: readonly string[];
      };
  type FailedOutgoing = FailedOutgoingRecord<OutgoingPayload>;
  // Keep editor ownership local to this mount. The durable retry record may
  // outlive it, and the next editor can have the same text and revision.
  const failedTextDrafts = new WeakMap<Extract<OutgoingPayload, { kind: "text" }>, DraftSnapshot>();
  const visibleFailedOutgoing = $derived(
    failedOutgoingForScope<OutgoingPayload>({ slot: accountSlot, peerId, topicId: topicId ?? null })
      .filter(failure => outgoingResumeCurrent(failure)),
  );
  let outgoingQueue = $state.raw<QueueEntry[]>([]);
  let outboxLoad = 0;
  const outboxMutations = new OutboxConfirmations();

  function appendOutboxReceipt(row: Message, animate = false) {
    const current = outboxMutations.current(accountSlot, peerId, row, (message) => {
      if (jobLive(mountJob)) appendOutboxReceipt(message, animate);
    });
    if (!current || !append(current, animate)) return;
    onsent(current);
  }
  let queueAction = $state<number | null>(null);
  const retrying = $derived(Object.fromEntries(visibleFailedOutgoing.map((row) => [row.id, !!row.retrying])));

  function outgoingScope() {
    return { slot: accountSlot, peerId, topicId };
  }

  async function refreshOutgoingQueue(forceReconcile = false) {
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    const serial = ++outboxLoad;
    if (!jobLive(job)) return;
    try {
      const rows = await outboxApi.list(scope);
      if (jobLive(job) && serial === outboxLoad && peerId === scope.peerId && topicId === scope.topicId) {
        outgoingQueue = rows ?? [];
        syncQueuedKeyOfferWithOutbox(scope.slot, scope.peerId, outgoingQueue, forceReconcile);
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
    let cancelled = false;
    try {
      await outboxApi.change(slot, entry.id, cancel);
      cancelled = cancel;
    } catch (err) {
      if (jobLive(job)) showToast(describeError(err), "error");
    } finally {
      if (jobLive(job)) {
        queueAction = null;
        void refreshOutgoingQueue(cancelled);
      }
    }
  }

  function scopeMatchesCurrent(scope: OutgoingScope): boolean {
    return sameOutgoingScope(scope, { slot: accountSlot, peerId, topicId: topicId ?? null });
  }

  function failOutgoing(payload: OutgoingPayload, err: unknown, scope: OutgoingScope, id?: number) {
    // A wipe may have discarded the original record while this retry was pending.
    if (id !== undefined) {
      const current = findFailedOutgoing(id);
      if (!current?.retrying || !sameOutgoingScope(current.scope, scope)) return;
    }
    const failure = recordFailedOutgoing(payload, describeError(err), scope, id);
    if (!destroyed && scopeMatchesCurrent(scope)) {
      error = failure.error;
    }
  }

  function outgoingResumeCurrent(failure: FailedOutgoing): boolean {
    const epoch = failure.payload.kind === "text" ? failure.payload.plan?.resumeEpoch : undefined;
    return epoch === undefined || accountJobIsCurrent({ slot: failure.scope.slot, epoch });
  }

  function outgoingLabel(payload: OutgoingPayload): string {
    if (payload.kind === "text") {
      const plan = payload.plan;
      return plan && plan.batchTotal && plan.batchTotal > 1
        ? `@all: часть ${plan.batchIndex ?? 1} из ${plan.batchTotal} — ${payload.text}`
        : payload.text;
    }
    if (payload.kind === "voice") return "Голосовое сообщение";
    const count = payload.groups?.flat().length ?? payload.files.length;
    return count === 1 ? (payload.files[0]?.name || "Файл") : `Файлы: ${count}`;
  }

  function pick(files: FileList | File[] | null | undefined) {
    if (masked || !jobLive(mountJob) || forumTopic?.closed || updater.editingPausedForInstall) return;
    const list = [...(files ?? [])].filter((file) => file.size > 0);
    if (!list.length) return;
    if (editing) {
      if (!mediaReplacement) beginMediaReplacement();
      pickMediaReplacement(list);
      return;
    }
    // More files while the send box is open join the ones already there.
    picked = picked ? [...picked, ...list] : list;
  }

  function expandMentionsForSend(raw: string): { text: string; mentionIds: readonly string[]; release: () => void } {
    const config = loadGroupMentions();
    const nowMs = Date.now();
    const eligible = { ...config, groups: config.groups.filter(g => g.cooldownSec <= 0 || !groupMentionPending(g.id)) };
    const res = expandGroupMentions(raw, dialog.kind, eligible, nowMs);
    if (!res.expanded) {
      const maxWait = findCooldownTriggerWait(raw, dialog.kind, config, nowMs);
      if (maxWait > 0) showToast(`Кулдаун упоминания: подождите ${maxWait} сек.`);
    }
    const job = startAccountJob(accountSlot);
    if (eligible.groups.length !== config.groups.length &&
        expandGroupMentions(raw, dialog.kind, config, nowMs).triggeredIds.some(groupMentionPending)) {
      showToast("Предыдущее упоминание ещё отправляется");
    }
    return { text: res.text, mentionIds: res.triggeredIds, release: reserveGroupMentionIds(res.triggeredIds, () => accountJobIsCurrent(job)) };
  }

  function acceptMentionIds(job: AccountJob, ids?: readonly string[], failedId?: number) {
    // Durable acceptance is independent of mounting a Chat or displaying a toast.
    // The account epoch and a still-existing retry record fence wipe/relogin.
    if (ids?.length && accountJobIsCurrent(job) && (failedId === undefined || findFailedOutgoing(failedId))) {
      commitGroupMentionCooldown(ids, Date.now());
    }
  }

  async function handleSendFiles(
    files: File[],
    caption: string,
    asPhoto: boolean,
    spoiler = false,
    itemSpoilers?: boolean[],
  ) {
    const resolvedSpoilers = files.map((_, idx) => itemSpoilers?.[idx] ?? Boolean(spoiler));
    await sendFiles(files, caption, asPhoto, false, resolvedSpoilers);
  }

  async function sendFiles(
    files: File[],
    caption: string,
    asPhoto: boolean,
    bypassConfirm = false,
    itemSpoilers?: boolean[],
  ) {
    if (!bypassConfirm && files.length > 0) {
      const isSticker = files.some((f) => f.type === "image/webp" || /\.webp$|\.tgs$/i.test(f.name));
      const isGif = files.some((f) => f.type === "image/gif" || /\.gif$/i.test(f.name));
      if (appSettings?.askBeforeSendingSticker && isSticker) {
        picked = null;
        pickedCaption = caption;
        pendingMediaConfirm = { files: [...files], caption, asPhoto, itemSpoilers: files.map((_, index) => Boolean(itemSpoilers?.[index])), kind: "sticker" };
        return;
      }
      if (appSettings?.askBeforeSendingGif && isGif) {
        picked = null;
        pickedCaption = caption;
        pendingMediaConfirm = { files: [...files], caption, asPhoto, itemSpoilers: files.map((_, index) => Boolean(itemSpoilers?.[index])), kind: "gif" };
        return;
      }
    }
    const reply = replyTo;
    picked = null;
    pickedCaption = "";
    pickedSpoilers = [];
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    const mentionExpansion = expandMentionsForSend(caption);
    try {
      let expandedCaption = cleanOutgoingText(mentionExpansion.text);
      if (typeof expandedCaption !== "string") expandedCaption = await expandedCaption;
      if (!jobLive(job) || !scopeMatchesCurrent(scope)) return;
      await sendFilePayload(
        { kind: "files", files, caption: expandedCaption, asPhoto, reply, groups: null, itemSpoilers, mentionIds: mentionExpansion.mentionIds },
        undefined,
        scope,
      );
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      mentionExpansion.release();
    }
  }

  function beginMediaReplacement() {
    const target = editing;
    if (!target || masked || !jobLive(mountJob) || updater.editingPausedForInstall || !canReplaceMessageMedia(target)) return;
    clearMediaReplacement();
    const scope = outgoingScope();
    mediaReplacement = { target, files: [], scope, job: startAccountJob(scope.slot) };
    void SendFilesLazy.load();
  }

  function pickMediaReplacement(files: FileList | File[] | null | undefined) {
    const session = mediaReplacement;
    if (!session || masked) return;
    if (!mediaReplacementIsCurrent(session)) {
      clearMediaReplacement();
      return;
    }
    const selected = [...(files ?? [])].filter((file) => file.size > 0);
    if (selected.length > 0) mediaReplacement = { ...session, files: selected.slice(0, 1) };
  }

  async function replaceMessageMedia(files: File[], caption: string, asPhoto: boolean, spoiler = false) {
    const session = mediaReplacement;
    const file = files[0];
    if (!session || replacingMedia || files.length !== 1 || !file || session.files.length !== 1) return;
    if (!mediaReplacementIsCurrent(session)) {
      clearMediaReplacement();
      return;
    }
    const target = session.target;
    const scope = session.scope;
    if (target.peerId !== scope.peerId || !canReplaceMessageMedia(target)) {
      clearMediaReplacement();
      return;
    }

    const token = `${Date.now()}-edit-${Math.random().toString(36).slice(2)}`;
    replacementOperation = session;
    replacingMedia = true;
    uploads = [...uploads, { token, name: file.name || "Файл", size: file.size, done: 0 }];
    try {
      const video = asPhoto ? "" : await videoInfo(file);
      if (!mediaReplacementIsCurrent(session)) return;
      if (target.groupedId && (target.kind === "document" ? asPhoto || !!video : !asPhoto && !video)) {
        showToast(target.kind === "document"
          ? "Для замены файла в альбоме выберите другой файл."
          : "Для замены элемента альбома выберите фото или видео.", "error");
        return;
      }
      const finalCaption = cleanOutgoingText(caption);
      const text = typeof finalCaption === "string" ? finalCaption : await finalCaption;
      if (!mediaReplacementIsCurrent(session)) return;
      const updated = await api.editMessageMedia(scope.peerId, target.id, file, {
        token,
        asFile: !asPhoto,
        spoiler,
        caption: text,
        video,
        ...(previewChoice ? { linkPreview: previewForText(text, previewChoice) } : {}),
      }, scope.slot);
      invalidateMessageMedia(scope.peerId, target.id, scope.slot);
      if (mediaReplacementIsCurrent(session) && updated) {
        const at = historyIndex(messages, target.id);
        const before = at >= 0 ? messages[at] : target;
        const row = { ...mergeEditedMessage(before, updated), mediaPath: null };
        refreshDerivedSource(before, row);
        noteHeadChange(target.id, { edit: row, mediaPath: null });
        const next = [...messages];
        if (at >= 0) next[at] = row;
        messages = next;
        if (editing?.id === target.id) {
          editing = row;
          draft = toMarkup(row.text, row.entities);
          const url = firstPreviewUrl(draft);
          previewChoice = url ? { ...previewDefaults(url), disabled: !row.web, aboveText: row.invertMedia ?? false } : null;
          editPreviewChanged = false;
          editRevision++;
        }
      }
      if (mediaReplacementIsCurrent(session)) {
        clearMediaReplacement();
        showToast("Медиа заменено");
      }
    } catch (err) {
      if (mediaReplacementIsCurrent(session)) showToast(describeError(err), "error");
    } finally {
      uploads = uploads.filter((upload) => upload.token !== token);
      if (replacementOperation === session) {
        replacementOperation = null;
        replacingMedia = false;
      }
    }
  }

  async function sendFilePayload(
    payload: Extract<OutgoingPayload, { kind: "files" }>,
    failedId?: number,
    scopeOverride?: OutgoingScope,
  ) {
    const scope = scopeOverride ?? outgoingScope();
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
              spoiler: payload.itemSpoilers?.[index] ?? false,
            };
          }),
        );
        if (!accountJobIsCurrent(job)) return;
        if (destroyed || !scopeMatchesCurrent(scope)) {
          failOutgoing(payload, new Error("Чат был переключён во время подготовки файла"), scope, failedId);
          return;
        }
        groups = [];
        for (const entry of entries) {
          const entryIsVisual = Boolean(entry.asPhoto || entry.video);
          const lastGroup = groups[groups.length - 1];
          const lastIsVisual =
            lastGroup && lastGroup.length > 0
              ? Boolean(lastGroup[0].asPhoto || lastGroup[0].video)
              : null;
          if (lastGroup && lastGroup.length < ALBUM_MAX && lastIsVisual === entryIsVisual) {
            lastGroup.push(entry);
          } else {
            groups.push([entry]);
          }
        }
      }
    } catch (err) {
      if (failedId !== undefined || accountJobIsCurrent(job)) failOutgoing(payload, err, scope, failedId);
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
      acceptMentionIds(job, payload.mentionIds, failedId);
      if (failedId !== undefined) removeFailedOutgoing(failedId);
      if (!jobLive(job)) return;
      if (scopeMatchesCurrent(scope)) {
        if (receipt.queued) void refreshOutgoingQueue();
        for (const message of receipt.messages) {
          appendOutboxReceipt(message);
        }
        if (replyTo === reply) replyTo = null;
      }
    } catch (err) {
      if (!accepted && (failedId !== undefined || accountJobIsCurrent(job))) failOutgoing({ ...payload, groups }, err, scope, failedId);
    } finally {
      if (jobLive(job)) {
        const done = new Set(groups.flat().map((entry) => entry.token));
        uploads = uploads.filter((upload) => !done.has(upload.token));
      }
    }
    if (accepted && jobLive(job) && scopeMatchesCurrent(scope)) await scrollToBottom(job);
  }

  function onpaste(event: ClipboardEvent) {
    const field = input;
    if (!field || !jobLive(mountJob) || masked || field.disabled || forumTopic?.closed) {
      event.preventDefault();
      return;
    }
    // Files take priority when an image and its source URL share the clipboard.
    const files = event.clipboardData?.files;
    if (files && files.length > 0) {
      event.preventDefault();
      pick(files);
      return;
    }
    const raw = event.clipboardData?.getData("text/plain");
    if (!raw) return;
    const text = stripOnPaste ? cleanTextUrls(raw) : raw;
    if (typeof text !== "string") {
      event.preventDefault();
      const selection = composerSelection();
      void text.then((cleaned) => {
        if (selection?.isCurrent() && !forumTopic?.closed) {
          applyEdit(replacement(selection, cleaned));
        }
      }).catch(() => {
        if (selection?.isCurrent()) showToast("Не удалось очистить ссылку", "error");
      });
      return;
    }
    const { selectionStart: start, selectionEnd: end } = field;
    const range = wholeCharacters(draft, start, end);
    // Preserve native paste for plain text. WebView2 may otherwise truncate a
    // replacement or split a joined emoji when only part of it was selected.
    if (text !== raw || range.start !== start || range.end !== end ||
        draft.length - (end - start) + text.length > field.maxLength) {
      event.preventDefault();
      applyEdit(replacement(range, text));
    }
  }

  function ondragover(event: DragEvent) {
    if (masked) { event.preventDefault(); return; }
    const hasFiles = Boolean(event.dataTransfer?.types.includes("Files"));
    if (!hasFiles) {
      const t = event.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      event.preventDefault();
      return;
    }
    event.preventDefault();
    dragging = jobLive(mountJob) && !forumTopic?.closed && (!editing || canReplaceMessageMedia(editing)) && !updater.editingPausedForInstall;
  }

  function ondrop(event: DragEvent) {
    dragging = false;
    if (masked) { event.preventDefault(); return; }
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
    if (!jobLive(mountJob)) return;
    let next: Message[] | null = null;
    let selectionBeforeDelete: number[] | null = null;
    const deletedSelectionIds = new Set<number>();
    const ensureNext = () => (next ??= [...messages]);
    let nextReceipts: typeof receiptsAsc | null = null;
    // The published history is sorted. Ordinary appends never need a full
    // index. Build it only for an out-of-order batch until the final sort.
    let needsSort = false;
    let indices: Map<number, number> | null = null;
    const indexOfId = (id: number) => {
      const source = next ?? messages;
      if (!needsSort) return historyIndex(source, id);
      if (!indices) {
        indices = new Map();
        for (let i = 0; i < source.length; i++) indices.set(source[i].id, i);
      }
      return indices.get(id) ?? -1;
    };
    const insert = (message: Message) => {
      if (deletedDuringLoadIds.has(message.id) || indexOfId(message.id) >= 0) return false;
      // A delivery can race the browser’s scroll event in the same frame.
      if (!scroll && atBottom) releaseBottomPinOnScroll();
      const copy = ensureNext();
      if (message.id < (copy.at(-1)?.id ?? 0)) needsSort = true;
      indices?.set(message.id, copy.length);
      copy.push(message);
      noteHeadChange(message.id, { delivered: true });
      return true;
    };
    let changed = false;
    let scroll = false;
    let read = false;
    let refreshQueue = false;
    for (const event of events) {
      if (event.type === "outgoingQueue" && event.peerId === peerId &&
        (topicId === null || (event.topicId ?? GENERAL_TOPIC_ID) === topicId)) {
        if (event.messages.length > 0) {
          reconcileDeliveredP2pMessages(accountSlot, event.messages);
        }
        refreshQueue = true;
        for (const row of event.messages) {
          const message = outboxMutations.current(accountSlot, peerId, row, (current) => {
            if (jobLive(mountJob)) receive({ type: "outgoingQueue", peerId, topicId, messages: [current] });
          });
          if (!message || !insert(message)) continue;
          changed = true;
          queueArrival(message);
          onsent(message);
          if (atBottom && !navigatingHistory) scroll = true;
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
          const current: typeof receiptsAsc = nextReceipts ?? receiptsAsc;
          const last = current.at(-1);
          // A later watermark with a later timestamp preserves every suffix
          // minimum. Only an out-of-order update or clock rollback needs a rebuild.
          if (!last || (event.maxId > last.maxId && nowSec >= last.minAt)) {
            (nextReceipts ??= current.slice()).push({ maxId: event.maxId, minAt: nowSec });
          } else {
            nextReceipts = buildReceiptsAsc([
              ...current.map((r) => ({ maxId: r.maxId, at: r.minAt })),
              { maxId: event.maxId, at: nowSec },
            ]);
          }
        }
        // A non-advancing read watermark can be replayed or duplicated and is
        // not evidence of a new observation. Only a real advance is useful.
        if (event.source === "live" && event.maxId > previous && dialog.kind === "user") {
          const nowSec = Math.floor(Date.now() / 1000);
          if (!approxActivity || nowSec >= approxActivity.at) {
            approxActivity = { at: nowSec, source: "read", chatTitle: null };
          }
        }
      } else if (event.type === "forwards" && event.peerId === peerId) {
        noteHeadChange(event.id, { forwards: event.forwards });
        const at = indexOfId(event.id);
        if (at >= 0 && (next ?? messages)[at].forwards !== event.forwards) {
          const copy = ensureNext();
          copy[at] = { ...copy[at], forwards: event.forwards };
          changed = true;
        }
      } else if (event.type === "resyncRequired") {
        // open() captures the boundary between stored and live receipts.
        if (nextReceipts) {
          receiptsAsc = nextReceipts;
          nextReceipts = null;
        }
        open();
      } else if (topicId === null && event.type === "readInbox" && event.peerId === peerId) {
        unseen = event.stillUnread;
        readGeneration += 1;
        if (event.stillUnread === 0) {
          read = false;
          readPending = deferredForException = false;
          stopWatchingOverlay();
        }
      } else if (event.type === "upload") {
        uploads = uploads.map((upload) =>
          upload.token === event.token ? { ...upload, done: event.bytes } : upload,
        );
      } else if (event.type === "mediaPreserved") {
        if (event.peerId === peerId) {
          noteHeadChange(event.id, { mediaPath: event.path });
          const at = indexOfId(event.id);
          if (at >= 0 && (next ?? messages)[at].mediaPath !== event.path) {
            const copy = ensureNext();
            copy[at] = { ...copy[at], mediaPath: event.path };
            changed = true;
          }
          invalidateMessageMedia(peerId, event.id, accountSlot);
        }
      } else if (event.type === "pinned") {
        if (event.peerId === peerId) {
          // #052: Refresh open pins drawer for ALL chat types, not just forum topics.
          if (pinsDrawerOpen) void loadPinsDrawer(true);
          else loadPinned();
        }
      } else if (event.type === "message" && event.message.peerId === peerId &&
        (topicId === null || (event.topicId ?? GENERAL_TOPIC_ID) === topicId)) {
        const source = next ?? messages;
        if (insert(event.message)) {
          changed = true;
          forgetQuoteRows([event.message.id]);
          if (dialog.kind === "user" && !event.message.outgoing) {
            const actAt = event.message.date || Math.floor(Date.now() / 1000);
            if (!approxActivity || actAt >= approxActivity.at) {
              approxActivity = { at: actAt, source: "dm", chatTitle: null };
            }
          }
          if (!event.message.outgoing) read = true;
          if (
            event.hiddenByBlockList ||
            (appSettings?.hideBlockedMessages &&
              hiddenByBlockList(
                event.message,
                blockedPeersFor(accountSlot),
                appSettings.hideBlockedReplies,
                event.message.replyToId !== null
                  ? quoteForBlockList(
                      event.message.replyToId,
                      source[indexOfId(event.message.replyToId)],
                    )
                  : undefined,
              ))
          ) {
            continue;
          }
          if (atBottom && !navigatingHistory) scroll = true;
          else if (!event.message.outgoing) unseen += 1;
          const msg = event.message;
          queueArrival(msg, true);
          if (pluginEngine.hasIncomingHooks) {
            const incomingJob = mountJob;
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
                if (jobLive(incomingJob) && res.toast) showToast(res.toast);
              });
          }
        }
      } else if (event.type === "edited" && event.message.peerId === peerId) {
        outboxMutations.remember(event);
        const edited = event.message;
        if (pendingEditId === edited.id) pendingEditId = null;
        noteHeadChange(edited.id, { edit: edited });
        forgetQuoteRows([edited.id]);
        const at = indexOfId(edited.id);
        if (at >= 0) {
          const copy = ensureNext();
          const before = copy[at];
          const after = mergeEditedMessage(before, edited);
          if (!after.deleted && after.fileName && isTextPreviewableFile(after.fileName, after.fileSize)) {
            previewRevisions.set(after.id, ++nextPreviewRevision);
          } else previewRevisions.delete(after.id);
          refreshDerivedSource(before, after);
          copy[at] = after;
          changed = true;
        }
      } else if (event.type === "reactions" && event.peerId === peerId) {
        pendingReactions.delete(event.id);
        noteHeadChange(event.id, { reactions: event.reactions });
        const at = indexOfId(event.id);
        if (at >= 0) {
          const copy = ensureNext();
          copy[at] = { ...copy[at], reactions: event.reactions };
          changed = true;
        }
      } else if (event.type === "deleted") {
        const here = event.peerId === peerId || (event.peerId === null && !hasOwnMessageIds(peerId));
        if (!here) continue;
        if (!event.ids.length) continue;
        outboxMutations.remember(event);
        const gone = new Set(event.ids);
        const deletedAt = Math.floor(Date.now() / 1000);
        const keep = event.keepLocally ?? saveDeleted;
        const source = next ?? messages;
        const removed = new Set(gone);
        let write = 0;
        // Compact in one pass. A replay must preserve existing local rows and
        // cannot undo an explicit removal while a history snapshot is pending.
        for (let i = 0; i < source.length; i++) {
          const row = source[i];
          if (!gone.has(row.id)) {
            if (i !== write) ensureNext()[write] = row;
            write++;
            continue;
          }
          const waitingForBurn = burning.has(row.id);
          if (keep || row.mediaPath || (row.deleted && !waitingForBurn) ||
              (waitingForBurn && event.keepLocally === undefined)) {
            removed.delete(row.id);
            const retained = row.deleted ? row : { ...row, deleted: true, deletedAt: row.deletedAt ?? deletedAt };
            if (retained !== row || i !== write) {
              ensureNext()[write] = retained;
              changed = true;
            }
            write++;
          }
        }
        if (write !== source.length) {
          ensureNext().length = write;
          indices = null;
          changed = true;
        }
        for (const id of removed) {
          evictMessageMetadataById(id, event.peerId ?? peerId);
        }
        for (const id of gone) {
          if (pendingEditId === id) pendingEditId = null;
          pendingReactions.delete(id);
          previewRevisions.delete(id);
          forgetTextTranslation(id);
          forgetPollTranslation(id);
          const discardBurn = burning.has(id) && event.keepLocally === false && removed.has(id);
          if (discardBurn) {
            headChanges?.delete(id);
            pageChanges.delete(id);
            deletedDuringLoadIds.add(id);
          } else if (!removed.has(id) || keep || headChanges?.get(id)?.deletedAt !== undefined || pageChanges.get(id)?.deletedAt !== undefined) {
            if (!deletedDuringLoadIds.has(id)) {
              noteHeadChange(id, { deletedAt });
            }
          } else {
            deletedDuringLoadIds.add(id);
          }
        }
        if (removed.size) {
          forgetQuoteRows(removed);
          for (const id of removed) forgetRegex(id);
          // A viewer and the shared audio element outlive their message bubble.
          // Release only this pane's removed messages, including pending requests.
          if (!keep) {
            if (viewer?.message?.peerId === peerId && removed.has(viewer.message.id) && !viewer.message.mediaPath) {
              releaseViewerFlight();
              viewer = null;
            }
            if (activeAudioId !== null && removed.has(activeAudioId)) stopAudio();
            if (roundActive !== null && removed.has(roundActive)) {
              roundActive = null;
              releaseChatPlayback(stopPanePlayback);
            }
            for (const id of removed) if (audio[id]) delete audio[id];
          }
        }
        if (editing && gone.has(editing.id)) cancelCompose();
        if (mediaReplacement && gone.has(mediaReplacement.target.id)) clearMediaReplacement();
        if (replyTo && gone.has(replyTo.id)) {
          replyTo = (next ?? messages).find((m) => m.id === replyTo!.id) ?? null;
        }
        if (selected.size) {
          // Selection stores each row's first message ID. When that message is
          // deleted from a partially retained album, the row key changes; keep
          // the selected surviving messages and bind them to their new row.
          selectionBeforeDelete ??= selectedItems.flatMap((item) => item.parts.map((part) => part.id));
          for (const id of gone) deletedSelectionIds.add(id);
        }
      }
    }
    if (nextReceipts) receiptsAsc = nextReceipts;
    if (changed && next) {
      const updated = next as Message[];
      if (needsSort) updated.sort((a, b) => a.id - b.id);
      if (scroll && updated.length > MAX_LIVE_MESSAGES) {
        const dropCount = updated.length - MAX_LIVE_MESSAGES;
        // Account for arrivals even when the capped list keeps the same length.
        lightenLen -= dropCount;
        for (let i = 0; i < dropCount; i++) {
          evictMessageMetadataById(updated[i].id, updated[i].peerId);
        }
        messages = updated.slice(dropCount);
        historyBeforeId = messages[0].id;
        reachedStart = false;
      } else if (needsSort && !scroll && scroller) {
        // A delayed delivery can land above the reader before the older page
        // arrives. Ordered appends stay on the cheap path below.
        const element = scroller;
        const job = mountJob;
        syncScrollWindow(element);
        flushSync();
        if (!jobLive(job) || element !== scroller) return;
        const anchor = captureHeadAnchor(element, updated);
        const previousTop = element.scrollTop;
        messages = updated;
        if (anchor) restoreViewport(element, anchor, previousTop, job);
      } else {
        messages = updated;
      }
    }
    if (selectionBeforeDelete !== null) {
      const remainingSelectedIds = new Set(selectionBeforeDelete.filter((id) => !deletedSelectionIds.has(id)));
      setSelected(new Set(
        items
          .filter((item) => item.parts.some((part) => remainingSelectedIds.has(part.id)))
          .map((item) => item.key),
      ));
    }
    if (refreshQueue) void refreshOutgoingQueue();
    if (scroll) void scrollToBottom(mountJob, true);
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
    try {
      await sendTextPayload(job.text, job.reply, null, undefined, { linkPreview: job.linkPreview }, undefined, undefined, { mentionIds: job.mentionIds });
    } finally {
      job.releaseMentions?.();
    }
  }

  async function cancelUndoSend() {
    const job = undoSendJob;
    if (!job) return;
    clearUndoSendTimer();
    undoSendJob = null;
    job.releaseMentions?.();
    if (job.mode === "delayed") {
      if (editing) {
        savedDraft = mergeDrafts(job.source, savedDraft);
      } else {
        if (!draft && !replyTo) replyTo = job.reply;
        if (!draft) previewChoice = job.linkPreview ?? null;
        draft = mergeDrafts(job.source, draft);
      }
      await tick();
      input?.focus();
      return;
    }

    const accountJob = startAccountJob(accountSlot);
    if (!jobLive(accountJob) || !canStartDelete(job.sentIds)) return;
    const finish = trackDelete(job.sentIds);
    try {
      await api.deleteMessages(peerId, job.sentIds, true, accountSlot);
      chatHistoryChanged(accountSlot, peerId, "removed");
      if (!jobLive(accountJob)) return;
      applyDeletion(job.sentIds);
      showToast("Отправка отменена");
    } catch (err) {
      if (jobLive(accountJob)) error = describeError(err);
    } finally {
      finish();
    }
  }

  function startUndoSendCountdown(
    mode: "delayed" | "revoke",
    payload: { text: string; reply: Message | null; source: string; sentIds: number[]; linkPreview?: LinkPreviewOptions; mentionIds?: readonly string[]; releaseMentions?: () => void },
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

  function shouldAnimateTyping(msg: Message): boolean {
    if (!prefs.neuralTyping.enabled) return false;
    if (prefs.neuralTyping.onlyPrivate && dialog.kind !== "user") return false;
    const allowedDir = msg.outgoing
      ? prefs.neuralTyping.animateOutgoing
      : prefs.neuralTyping.animateIncoming;
    return allowedDir && msg.text.trim().length > 0;
  }

  function enqueueTypingAnimation(id: number) {
    const cap = Math.min(6, Math.max(1, prefs.neuralTyping.maxActive || 6));
    const nextLive = new Set(liveStreamIds);
    while (nextLive.size >= cap) {
      const oldest = nextLive.values().next().value;
      if (oldest === undefined) break;
      nextLive.delete(oldest);
    }
    nextLive.add(id);
    liveStreamIds = nextLive;
  }

  function isFocusInComposer(): boolean {
    const active = document.activeElement;
    return Boolean(input && active && (active === input || bottomChromeEl?.contains(active)));
  }

  function restoreComposerFocusIfOwned(startedInComposer: boolean) {
    if (!input || masked || updater.editingPausedForInstall || input.disabled) return;
    if (searchOpen || modalOpen() || foreignLayerOpen()) return;
    const active = document.activeElement;
    if (active === input) return;
    if (bottomChromeEl?.contains(active)) {
      input.focus();
      return;
    }
    if (startedInComposer && (!active || active === document.body)) {
      input.focus();
    }
  }

  async function sendTextPayload(
    text: string,
    reply: Message | null,
    clearDraft: DraftSnapshot | null,
    failedId?: number,
    sendOpts?: { silent?: boolean; scheduleDate?: number | null; raw?: boolean; linkPreview?: LinkPreviewOptions },
    scopeOverride?: ReturnType<typeof outgoingScope>,
    startedInComposerOverride?: boolean,
    plan?: MentionSendPlan,
    batchOutcome?: MentionBatchOutcome,
  ): Promise<Message | "queued" | null> {
    const scope = scopeOverride ?? outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job) || forumTopic?.closed) return null;
    if (sendOpts?.linkPreview) sendOpts = { ...sendOpts, linkPreview: previewForText(text, sendOpts.linkPreview) };
    const startedInComposer = startedInComposerOverride ?? isFocusInComposer();
    if (failedId === undefined) sending = true;
    error = "";
    let outgoingText = text;
    let effectiveReplyToId: number | null = reply?.id ?? null;
    const isScheduled = sendOpts?.scheduleDate != null;
    let accepted = false;
    let queued = false;
    let sent: Message | null = null;
    try {
      const pending = sendOpts?.raw ? text : cleanOutgoingText(text);
      outgoingText = typeof pending === "string" ? pending : await pending;
      if (typeof pending !== "string" && (!jobLive(job) || !scopeMatchesCurrent(scope) || forumTopic?.closed ||
          (clearDraft && (draft !== clearDraft.source || draftRevision !== clearDraft.revision)))) return null;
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
      if (clearDraft) submittedDraftRevision = clearDraft.revision;
      const receipt = isScheduled ? null : await outboxApi.submit(scope, effectiveReplyToId, {
        kind: "text", body: outgoingText, silent: sendOpts?.silent ?? false,
        ...(sendOpts?.linkPreview ? { linkPreview: previewForText(outgoingText, sendOpts.linkPreview) } : {}),
      });
      queued = Boolean(receipt?.queued);
      sent = receipt ? receipt.messages[0] ?? null : scope.topicId == null
        ? await api.sendMessage(scope.peerId, outgoingText, effectiveReplyToId, scope.slot, sendOpts)
        : await forumApi.send(scope.slot, scope.peerId, scope.topicId, outgoingText, effectiveReplyToId, sendOpts);
      accepted = true;
      if (batchOutcome) {
        batchOutcome.accepted = true;
        batchOutcome.queued = queued;
      }
      acceptMentionIds(job, plan?.mentionIds, failedId);
      // IDs are unique across slots. Retire the accepted retry even if its Chat is gone.
      if (failedId !== undefined) removeFailedOutgoing(failedId);
      if (!jobLive(job)) {
        if (accountJobIsCurrent(job)) acceptClosedDraft(clearDraft);
        return null;
      }
      const ownsDraft = consumeDraft(clearDraft);
      if ((ownsDraft || (failedId !== undefined && !clearDraft)) && replyTo === reply) replyTo = null;
      if (isScheduled) {
        showToast("Сообщение запланировано", "ok");
      } else {
        if (receipt?.queued) void refreshOutgoingQueue();
        if (sent) appendOutboxReceipt(sent, failedId === undefined);
        if (sendOpts?.silent && sent) showToast("Отправлено без звука");
      }
    } catch (err) {
      if (!accepted && !isScheduled && (failedId !== undefined || accountJobIsCurrent(job))) {
        const payload = { kind: "text" as const, text: outgoingText, reply: effectiveReplyToId === null ? null : reply, sendOpts, plan };
        if (clearDraft) failedTextDrafts.set(payload, clearDraft);
        failOutgoing(payload, err, scope, failedId);
        if (batchOutcome) batchOutcome.failed = true;
      } else if (jobLive(job) && isScheduled) {
        showToast(describeError(err), "error");
      }
      return null;
    } finally {
      if (jobLive(job)) {
        if (failedId === undefined) sending = false;
        restoreComposerFocusIfOwned(startedInComposer);
      }
    }
    if (accepted && !isScheduled && jobLive(job)) {
      await scrollToBottom(job);
    }
    return queued ? "queued" : sent;
  }

  async function sendRichDraft(markdown: string) {
    const job = mountJob;
    if (!jobLive(job) || masked || sending || forumTopic?.closed || updater.editingPausedForInstall) return;
    if (markdown !== draft) throw new Error("Черновик изменился. Откройте редактор заново.");
    const reply = replyTo;
    const original = draft;
    const revision = draftRevision;
    sending = true;
    try {
      let payload = cleanOutgoingText(markdown);
      if (typeof payload !== "string") payload = await payload;
      if (!jobLive(job) || draftRevision !== revision || draft !== original) return;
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
      submittedDraftRevision = revision;
      const receipt = await outboxApi.submit(outgoingScope(), reply?.deleted ? null : (reply?.id ?? null), {
        kind: "rich", markdown: payload,
      });
      if (!jobLive(job)) {
        if (accountJobIsCurrent(job)) acceptClosedDraft({ source: original, revision });
        return;
      }
      consumeDraft({ source: original, revision });
      if (replyTo === reply) replyTo = null;
      richEditorOpen = false;
      if (receipt.queued) void refreshOutgoingQueue();
      for (const sent of receipt.messages) appendOutboxReceipt(sent);
      await scrollToBottom(job);
      restoreComposerFocusIfOwned(true);
    } finally {
      if (jobLive(job)) sending = false;
    }
  }

  const showAllMentionSuggest = $derived(
    dialog.kind === "group" && !editing && /(?:^|\s)@al{1,2}$/i.test(draft),
  );

  function completeAllMention() {
    if (!showAllMentionSuggest) return;
    insertAtRange(draft.lastIndexOf("@"), draft.length, "@all ");
  }

  async function sendWithAllMention(
    rawText: string,
    reply: Message | null,
    clearDraft: DraftSnapshot | null,
    scopeOverride?: ReturnType<typeof outgoingScope>,
    sendOpts?: { silent?: boolean; scheduleDate?: number | null; linkPreview?: LinkPreviewOptions },
    mentionIds?: readonly string[],
  ): Promise<Message | "queued" | null> {
    const scope = scopeOverride ?? outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job)) return null;
    let members = [] as Awaited<ReturnType<typeof api.groupMembers>>;
    try {
      members = await api.groupMembers(scope.peerId, 500, scope.slot, true);
    } catch {
      if (!jobLive(job) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return null;
      error = "Не удалось получить список участников для @all. Сообщение не отправлено.";
      return null;
    }
    if (!jobLive(job) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return null;
    const targets = members.filter((m) => !m.isSelf && !m.isBot);
    if (targets.length === 0) {
      error = "Нет доступных участников для @all. Сообщение не отправлено.";
      return null;
    }
    const mentions = targets.map((m) => {
      if (m.username) return `@${m.username}`;
      const name = sanitizeDisplayLabel(`${m.firstName} ${m.lastName}`).trim() || "Участник";
      return `[${escapeLinkLabel(name)}](tg://user?id=${m.id})`;
    });
    const batches: string[][] = [];
    for (let i = 0; i < mentions.length; i += 35) {
      batches.push(mentions.slice(i, i + 35));
    }
    const firstBatch = batches[0].join(" ");
    const firstText = replaceUnprotectedAllMentions(rawText, firstBatch);
    const plan: MentionSendPlan = {
      mentionIds, remainingBatches: batches.slice(1).map(batch => batch.join(" ")),
      batchIndex: 1, batchTotal: batches.length, targetCount: targets.length,
    };
    const firstOutcome: MentionBatchOutcome = { accepted: false, queued: false, failed: false };
    const firstSent = await sendTextPayload(firstText, reply, clearDraft, undefined, sendOpts, scope, undefined, plan, firstOutcome);
    if (firstOutcome.accepted) await continueAllMention(plan, scope, job, sendOpts, firstOutcome.queued);
    return firstSent;
  }

  // Reuse the bounded and wiped-on-logout failed-outgoing store. This is only
  // an offer to send a known untouched tail; it does not queue or transmit it.
  // Scheduled @all keeps its existing behavior: a later explicit retry must
  // not reuse a possibly expired schedule time.
  function offerAllMentionResume(
    nextText: string,
    nextPlan: MentionSendPlan,
    scope: OutgoingScope,
    job: AccountJob,
    sendOpts?: { silent?: boolean; scheduleDate?: number | null; linkPreview?: LinkPreviewOptions },
  ) {
    if (!accountJobIsCurrent(job) || sendOpts?.scheduleDate != null) return;
    failOutgoing({ kind: "text", text: nextText, reply: null, sendOpts,
      plan: { ...nextPlan, resumeEpoch: job.epoch },
    }, `Отправка @all приостановлена: принято частей ${(nextPlan.batchIndex ?? 1) - 1} из ${nextPlan.batchTotal ?? 1}.`, scope);
  }

  async function continueAllMention(
    plan: MentionSendPlan,
    scope: OutgoingScope,
    job: AccountJob,
    sendOpts?: { silent?: boolean; scheduleDate?: number | null; linkPreview?: LinkPreviewOptions },
    queued = false,
  ) {
    const tail = plan.remainingBatches ?? [];
    let accepted = plan.batchIndex ?? 1;
    const total = plan.batchTotal ?? accepted;
    for (let i = 0; i < tail.length; i++) {
      const nextPlan: MentionSendPlan = {
        remainingBatches: tail.slice(i + 1), batchIndex: accepted + 1, batchTotal: total, targetCount: plan.targetCount,
      };
      if (!jobLive(job) || !scopeMatchesCurrent(scope)) {
        offerAllMentionResume(tail[i], nextPlan, scope, job, sendOpts);
        return;
      }
      sending = true;
      await new Promise(resolve => setTimeout(resolve, 350));
      if (!jobLive(job) || !scopeMatchesCurrent(scope)) {
        offerAllMentionResume(tail[i], nextPlan, scope, job, sendOpts);
        return;
      }
      const outcome: MentionBatchOutcome = { accepted: false, queued: false, failed: false };
      await sendTextPayload(tail[i], null, null, undefined, sendOpts, scope, undefined, nextPlan, outcome);
      if (!outcome.accepted) {
        if (!outcome.failed && (!jobLive(job) || !scopeMatchesCurrent(scope))) {
          offerAllMentionResume(tail[i], nextPlan, scope, job, sendOpts);
        }
        if (jobLive(job)) showToast(`Принято частей @all: ${accepted} из ${total}`, "error");
        return;
      }
      accepted++;
      queued ||= outcome.queued;
    }
    if (jobLive(job)) {
      showToast(sendOpts?.scheduleDate != null ? `Запланировано упоминаний: ${plan.targetCount}`
        : queued ? "Упоминания добавлены в очередь" : `Упомянуто участников: ${plan.targetCount}`);
    }
  }

  async function sendP2pKeyOffer() {
    if (p2pBusy || sending || dialog.kind !== "user") return;
    const scope = outgoingScope();
    const job = startAccountJob(scope.slot);
    p2pBusy = true;
    try {
      // The persisted outbox may already hold this key from the previous window.
      await initialQueueSync;
      if (!jobLive(job) || !scopeMatchesCurrent(scope)) return;
      if (hasQueuedKeyOffer(scope.slot, scope.peerId)) {
        p2pMenuOpen = false;
        showToast("P2P-ключ уже в очереди на отправку");
        return;
      }
      const offer = await createKeyOffer(scope.slot, scope.peerId, false, false);
      const ownEnv = parseP2pEnvelope(offer);
      const ownPubSpki = ownEnv?.kind === "key" ? ownEnv.pubKey : undefined;
      if (!jobLive(job) || peerId !== scope.peerId || accountSlot !== scope.slot) return;
      const sent = await sendTextPayload(offer, null, null, undefined, { raw: true }, scope);
      if (!sent || !jobLive(job) || peerId !== scope.peerId || accountSlot !== scope.slot) return;
      p2pMenuOpen = false;
      if (sent === "queued") {
        if (ownPubSpki) markKeyOfferQueued(scope.slot, scope.peerId, ownPubSpki);
        showToast("P2P-ключ добавлен в очередь");
        return;
      }
      markOwnKeyOfferSent(scope.slot, scope.peerId, ownPubSpki);
      showToast("P2P-ключ отправлен собеседнику");
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      if (jobLive(job)) p2pBusy = false;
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
      const sent = await sendTextPayload(payload, reply, { source, revision }, undefined, { raw: true }, scope);
      if (sent && jobLive(job) && peerId === scope.peerId && accountSlot === scope.slot) p2pMenuOpen = false;
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      if (jobLive(job)) p2pBusy = false;
    }
  }

  async function send(sendOpts?: { silent?: boolean; scheduleDate?: number | null; linkPreview?: LinkPreviewOptions }) {
    const source = draft;
    const text = source.trim();
    if (masked || !text || sending || p2pBusy || destroyed || forumTopic?.closed) return;
    const capturedPreview = previewForText(text, draftPreview);
    sendOpts = { ...sendOpts, ...(capturedPreview ? { linkPreview: capturedPreview } : {}) };
    if (!editing && !sendOpts?.silent && sendOpts?.scheduleDate == null) {
      const lookupCmd = parseComposerLookupCommand(text);
      if (lookupCmd) {
        if (draft !== text) {
          draft = text;
          draftRevision += 1;
        }
        void runComposerLookup(lookupCmd);
        return;
      }
    }
    const startedInComposer = isFocusInComposer();
    if (!editing) {
      const scope = outgoingScope();
      const capturedReply = replyTo;
      const capturedRevision = draftRevision;
      if (undoSendJob?.mode === "delayed") {
        const job = startAccountJob(scope.slot);
        await flushUndoSendNow();
        if (!jobLive(job) || !scopeMatchesCurrent(scope) || draftRevision !== capturedRevision || draft !== source || editing || masked || forumTopic?.closed) return;
      }
      const mentionExpansion = expandMentionsForSend(text);
      let keepMentionReservation = false;
      try {
        let baseText = cleanOutgoingText(mentionExpansion.text);
        if (typeof baseText !== "string") {
          const cleanJob = startAccountJob(scope.slot);
          sending = true;
          try {
            baseText = await baseText;
            if (!jobLive(cleanJob) || !scopeMatchesCurrent(scope) || draftRevision !== capturedRevision || draft !== source || editing || masked || forumTopic?.closed) return;
          } catch (err) {
            if (jobLive(cleanJob)) error = describeError(err);
            return;
          } finally {
            if (jobLive(cleanJob)) sending = false;
          }
        }
        let expandedText =
          prefs.betterPreviews && skipBetterPreviewDraft !== source
            ? rewriteBetterPreviewLinks(baseText).text
            : baseText;
        if (skipBetterPreviewDraft === source) {
          skipBetterPreviewDraft = null;
        }
        if (pluginEngine.hasSendHooks) {
          const pluginJob = startAccountJob(scope.slot);
          if (!jobLive(pluginJob)) return;
          sending = true;
          try {
            const pluginRes = await pluginEngine.runSendMessage({
              peerId: scope.peerId,
              chatKind: dialog.kind === "saved" ? "user" : dialog.kind,
              text: expandedText,
              slot: scope.slot,
            });
            if (!jobLive(pluginJob) || peerId !== scope.peerId || (topicId ?? null) !== (scope.topicId ?? null)) return;
            if (pluginRes.toast) showToast(pluginRes.toast);
            if (pluginRes.action === "cancel") {
              consumeDraft({ source, revision: capturedRevision });
              return;
            }
            if (pluginRes.action === "modify" && typeof pluginRes.text === "string") {
              expandedText = pluginRes.text;
            }
          } finally {
            if (jobLive(pluginJob)) sending = false;
          }
        }
        if (dialog.kind === "group" && hasUnprotectedAllMention(expandedText)) {
          const allJob = startAccountJob(scope.slot);
          sending = true;
          try {
            await sendWithAllMention(expandedText, capturedReply, { source, revision: capturedRevision }, scope, sendOpts, mentionExpansion.mentionIds);
          } finally {
            if (jobLive(allJob)) sending = false;
          }
          return;
        }
        if (sendOpts?.silent || sendOpts?.scheduleDate != null) {
          await sendTextPayload(expandedText, capturedReply, { source, revision: capturedRevision }, undefined, sendOpts, scope, startedInComposer, { mentionIds: mentionExpansion.mentionIds });
          return;
        }
        if (prefs.undoSendEnabled) {
          const job = startAccountJob(scope.slot);
          const reply = capturedReply;
          const revision = capturedRevision;
          if (undoSendJob?.mode === "revoke") {
            clearUndoSendTimer();
            undoSendJob = null;
          }
          if (prefs.undoSendMode === "delayed") {
            if (consumeDraft({ source, revision }) && replyTo === reply) replyTo = null;
            startUndoSendCountdown("delayed", {
              text: expandedText,
              reply,
              source,
              sentIds: [],
              linkPreview: previewForText(expandedText, capturedPreview ?? null),
              mentionIds: mentionExpansion.mentionIds,
              releaseMentions: mentionExpansion.release,
            });
            keepMentionReservation = true;
            return;
          }
          const sent = await sendTextPayload(expandedText, reply, { source, revision }, undefined, sendOpts, scope, startedInComposer, { mentionIds: mentionExpansion.mentionIds });
          if (sent && sent !== "queued" && sent.id > 0 && jobLive(job)) {
            startUndoSendCountdown("revoke", {
              text: expandedText,
              reply,
              source,
              sentIds: [sent.id],
            });
          }
          return;
        }
        await sendTextPayload(expandedText, capturedReply, { source, revision: capturedRevision }, undefined, sendOpts, scope, startedInComposer, { mentionIds: mentionExpansion.mentionIds });
        return;
      } finally {
        if (!keepMentionReservation) mentionExpansion.release();
      }
    }

    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    sending = true;
    error = "";
    try {
      const target = editing;
      const revision = editRevision;
      let editText = cleanOutgoingText(text);
      if (typeof editText !== "string") editText = await editText;
      if (!jobLive(job) || editing !== target || editRevision !== revision || draft !== source || forumTopic?.closed) return;
      // The draft carries typing markers the stored plain text does not, so
      // compare against the same serialization startEdit put in the composer:
      // an untouched draft is a no-op, not an edit (N-23).
      if (editPreviewChanged || editText !== toMarkup(target.text, target.entities).trim()) {
        pendingEditId = target.id;
        // The edited event carries the canonical server row; if subscribe failed
        // or the event lags, apply the server-accepted parsed row from the reply.
        const preview = previewForText(editText, capturedPreview ?? null);
        const updated = await revocablePromise(api.editMessage(peerId, target.id, editText, accountSlot, preview));
        if (!jobLive(job)) return;
        if (updated && pendingEditId === target.id) {
          const current = messageById(target.id);
          if (current) {
            // Keep a concurrent history snapshot, quote preview or translation
            // from overwriting an acknowledged edit when no push arrived.
            receive({ type: "edited", message: { ...current, text: updated.text, entities: updated.entities, edited: true,
              ...(preview ? { web: preview.disabled ? null : current.web, invertMedia: preview.aboveText } : {}) } });
          }
        }
      }
      if (!jobLive(job) || editing?.id !== target.id) return;
      if (editRevision === revision && draft === source) cancelCompose();
      else editing = messageById(target.id) ?? editing;
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      if (jobLive(job)) {
        pendingEditId = null;
        sending = false;
        restoreComposerFocusIfOwned(startedInComposer);
      }
    }
  }

  const composerEditing = createComposerEditing({
    get field() { return input; }, get draft() { return draft; }, get draftRevision() { return draftRevision; },
    get editing() { return editing; }, get editRevision() { return editRevision; }, get masked() { return masked; },
    get stripOnPaste() { return stripOnPaste; }, current: () => jobLive(mountJob) && dialog.id === peerId,
    menuOwner, pick, copy: copyToClipboard, lookup: openLookupPrompt,
  });
  const { syncComposerSelection, formatComposerSelection, handleComposerBlur, applyEdit, insertAtRange, wrapSelection, quoteSelection, composerSelection, openLinkModal, submitLinkModal, composerMenu } = composerEditing;

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key === "Process" || composerEditing.composerComposing) return;
    if (inlineBotOverlay?.handleKey(event)) return;
    const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
    const submit = event.key === "Enter" && !event.shiftKey && !event.altKey && (!prefs.sendWithCtrlEnter || mod);
    if (masked || event.repeat) {
      if (submit) event.preventDefault();
      return;
    }
    const atEnd = input?.selectionStart === draft.length && input.selectionEnd === draft.length;
    const formatCommand = resolveKey(
      event,
      {
        context: "composer",
        capabilities: {
          "format.bold": true,
          "format.italic": true,
          "format.underline": true,
          "format.link": true,
          "format.strike": true,
          "format.code": true,
          "format.spoiler": true,
        },
      },
      commandOverrides,
    )?.id;
    if (formatCommand === "format.bold") {
      event.preventDefault();
      void wrapSelection("**");
    } else if (formatCommand === "format.italic") {
      event.preventDefault();
      void wrapSelection("__");
    } else if (formatCommand === "format.underline") {
      event.preventDefault();
      void wrapSelection("++");
    } else if (formatCommand === "format.strike") {
      event.preventDefault();
      void wrapSelection("~~");
    } else if (formatCommand === "format.code") {
      event.preventDefault();
      void wrapSelection("`");
    } else if (formatCommand === "format.spoiler") {
      event.preventDefault();
      void wrapSelection("||");
    } else if (formatCommand === "format.link") {
      event.preventDefault();
      openLinkModal();
    } else if (showAllMentionSuggest && atEnd && event.key === "Tab" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      void completeAllMention();
    } else if (inlineMathHint && atEnd && (event.key === " " || event.key === "Tab") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      applyInlineMath(event.key === " " ? " " : "");
    } else if (submit) {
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
    const job = startAccountJob(accountSlot);
    const targetSlot = accountSlot;
    try {
      const url = msg.deleted && msg.mediaPath
        ? await deletedMediaUrl(msg.peerId, msg.id, targetSlot)
        : await messageFileUrl(msg.peerId, msg.id, undefined, targetSlot);
      if (destroyed || !jobLive(job)) return;
      if (!url) {
        showToast("Фото ещё не загружено");
        return;
      }
      await copyImage(url);
    } catch {
      if (!destroyed && jobLive(job)) {
        showToast("Не удалось скопировать фото", "error");
      }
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
      if (item.text && canCopyItem(item)) {
        void copyToClipboard(maskItemSpoilers(item), "Текст скопирован");
      }
    } else if (action === "react") {
      const emoji = quickReactions()[0];
      if (emoji) void react(first, emoji);
    } else if (action === "save") {
      // Forwarding policy for protected chats belongs to Rust. Retained or
      // ephemeral items cannot be saved through this shortcut.
      if (!canForwardItem(item)) return;
      const targetPeer = peerId;
      const targetSlot = accountSlot;
      const targetIds = forwardableIds(item);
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
      if (item.text && canRepeatItemAsCopy(item)) {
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
    return updater.withVoiceTask(() => sendVoicePayload(blob, reply));
  }

  async function sendVoicePayload(
    blob: Blob,
    reply: Message | null,
    failedId?: number,
    scopeOverride?: OutgoingScope,
  ) {
    const scope = scopeOverride ?? outgoingScope();
    const job = startAccountJob(scope.slot);
    if (!jobLive(job)) return false;
    const startedInComposer = isFocusInComposer();
    error = "";
    let accepted = false;
    try {
      const receipt = await outboxApi.voice(scope, reply?.deleted ? null : (reply?.id ?? null), blob);
      accepted = true;
      if (failedId !== undefined) removeFailedOutgoing(failedId);
      if (!jobLive(job)) return;
      if (scopeMatchesCurrent(scope)) {
        if (replyTo === reply) replyTo = null;
        if (receipt.queued) void refreshOutgoingQueue();
        for (const sent of receipt.messages) appendOutboxReceipt(sent);
      }
    } catch (err) {
      if (!accepted && (failedId !== undefined || accountJobIsCurrent(job))) failOutgoing({ kind: "voice", blob, reply }, err, scope, failedId);
    } finally {
      if (jobLive(job)) restoreComposerFocusIfOwned(startedInComposer);
    }
    if (accepted && jobLive(job) && scopeMatchesCurrent(scope)) await scrollToBottom(job);
    return accepted;
  }

  async function retryOutgoing(failure: FailedOutgoing) {
    const id = failure.id;
    if (destroyed) return;
    if (!outgoingResumeCurrent(failure)) {
      removeFailedOutgoing(id);
      return;
    }
    if (!beginOutgoingRetry(id, outgoingScope())) return;
    const payload = failure.payload;
    const job = startAccountJob(failure.scope.slot);
    const release = reserveGroupMentionIds(payload.kind === "text" ? payload.plan?.mentionIds ?? [] : payload.kind === "files" ? payload.mentionIds ?? [] : [], () => accountJobIsCurrent(job));
    try {
      if (payload.kind === "text") {
        const outcome: MentionBatchOutcome = { accepted: false, queued: false, failed: false };
        if (payload.plan?.batchTotal) sending = true;
        await sendTextPayload(payload.text, payload.reply, failedTextDrafts.get(payload) ?? null, id, payload.sendOpts, failure.scope, undefined, payload.plan, outcome);
        if (outcome.accepted && payload.plan?.batchTotal) {
          await continueAllMention(payload.plan, failure.scope, job, payload.sendOpts, outcome.queued);
        }
      } else if (payload.kind === "voice") {
        if (updater.editingPausedForInstall) return;
        await updater.withVoiceTask(() => sendVoicePayload(payload.blob, payload.reply, id, failure.scope));
      } else await sendFilePayload(payload, id, failure.scope);
    } finally {
      release();
      if (jobLive(job) && payload.kind === "text" && payload.plan?.batchTotal) sending = false;
      endOutgoingRetry(id);
    }
  }

  const initialQueueSync = refreshOutgoingQueue();
  open();
</script>

{#snippet metaStamp(
  message: Message,
  editedTarget: Message,
  itemDeleted: boolean,
  itemEphemeral: boolean,
  skipEdited = false,
  reactionEntries: Message["reactions"] = message.reactions,
)}
  {@const rAt =
    prefs.showReadTimeUnderMessage &&
    message.outgoing &&
    (dialog.kind === "user" || dialog.kind === "group") &&
    message.id <= Math.max(dialog.readOutbox, readBox)
      ? receiptReadAt(message.id)
      : null}
  {@const showRoundDevice = prefs.roundClientBadge && message.kind === "round"}
  {@const inspectedDevice = showRoundDevice ? roundDeviceTags.get(`${accountSlot}:${message.peerId}:${message.id}`) : undefined}
  {@const rc = showRoundDevice ? inspectedDevice ?? detectRoundClientFromFilename(message.fileName) : null}
  <MessageBubbleChrome {message} {editedTarget} deleted={itemDeleted} ephemeral={itemEphemeral} {skipEdited} {reactionEntries}
    preferences={prefs} receiptAvailable={dialog.kind === "user" || dialog.kind === "group"}
    read={message.id <= Math.max(dialog.readOutbox, readBox)} {rAt} {rc} inspectedDevice={!!inspectedDevice}
    onrevisions={openRevisions} {formatCompactDayTime} />
{/snippet}

{#snippet fwdHeader(message: Message)}
  {#if message.fwdName || message.fwdDate}
    {@const fwdToday = !!message.fwdDate && dayKey(message.fwdDate) === dayKey(now)}
    {@const fwdAuthor = message.fwdName ? sanitizeDisplayLabel(message.fwdName) : ""}
    {@const fullFwdTitle = message.fwdDate ? `Оригинал: ${formatDay(message.fwdDate)} ${formatTime(message.fwdDate)}` : undefined}
    <span class="fwd" title={fullFwdTitle}
      ><span class="fwd-label">{fwdAuthor ? `Переслано от ${fwdAuthor}` : "Переслано"}{#if prefs.showForwardDate && dateOfForwardedMsg && message.fwdDate} · {fwdToday
          ? formatTime(message.fwdDate)
          : `${formatDay(message.fwdDate)} ${formatTime(message.fwdDate)}`}{/if}</span
      >{#if fwdAuthor}<button
          type="button"
          class="fwd-copy-btn"
          aria-label="Скопировать имя источника"
          title="Скопировать имя источника"
          onclick={(event) => {
            event.stopPropagation();
            const anchor =
              event.clientX > 0 || event.clientY > 0 ? { x: event.clientX, y: event.clientY } : null;
            void copyToClipboard(fwdAuthor, `Имя скопировано: ${fwdAuthor}`, anchor);
          }}
        ><Icon name="copy" size={11} tone="solid" /></button>{/if}</span
    >
  {/if}
{/snippet}

{#snippet messageCaptions(parts: Message[], fallbackId: number, inverted: boolean)}
  {@const captions = parts.length === 1 && parts[0].text ? parts : parts.filter((part) => part.text || part.richContent?.partial || part.richContent?.blocks.length)}
  {#each captions as textPart, captionIndex (textPart.id)}
    {@const rich = textPart.richContent?.partial || textPart.richContent?.blocks.length}
    {@const p2pEnv = !inverted && !rich && !textPart.deleted && textPart.entities.length === 0 && hasP2pEnvelopePrefix(textPart.text)
      ? parseP2pEnvelope(textPart.text) : null}
    {#if rich}
      {@render renderRichContent(textPart)}
    {:else if p2pEnv}
      <P2pSealedMessage
        slot={accountSlot}
        {peerId}
        envelope={p2pEnv}
        outgoing={textPart.outgoing}
        onreplykey={async (offer) => {
          const scope = outgoingScope();
          const job = startAccountJob(scope.slot);
          await initialQueueSync;
          if (!jobLive(job) || !scopeMatchesCurrent(scope)) throw new Error("Чат уже закрыт");
          if (hasQueuedKeyOffer(scope.slot, scope.peerId)) return "queued";
          const sent = await sendTextPayload(offer, null, null, undefined, { raw: true }, scope);
          if (!sent) throw new Error("Не удалось отправить ответный ключ");
          if (sent === "queued") return "queued";
          return "sent";
        }}
      />
    {:else}<span class="text" dir="auto">{#if captionIndex > 0}{"\n"}{/if}{#if liveStreamIds.has(textPart.id) && textPart.entities.length === 0}<NeuralText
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
          {mentionLookup}
          slot={accountSlot}
        />{/if}</span
    >{/if}
    {#if !masked && !textPart.exportProtected && !textPart.deleted && !textPart.ephemeral && !p2pEnv && (summaryRequested.has(textPart.id) || (dialog.kind === "channel" && textPart.text.length >= 400))}
      <MessageSummary slot={accountSlot} {peerId} messageId={textPart.id} revision={textPart.text + JSON.stringify(textPart.entities)}
        cache={messageSummaryCache} requested={summaryRequested.has(textPart.id)}
        onrequest={() => summaryRequested.add(textPart.id)} onhide={() => summaryRequested.delete(textPart.id)}
        oncopy={(text) => void copyToClipboard(text, "Пересказ скопирован")} onlink={openLink}
        onmention={(username) => onopenchat({ username })} onmentionid={(id) => onopenchat({ id })} />
    {/if}
    {/each}
  {@const tr = itemTranslation(parts, fallbackId)}
  {#if tr}
    <div class="translation-box">
      <span class="tr-meta" dir="ltr">Перевод ({tr.provider} → {tr.targetLang})</span>
      <div class="tr-body" dir="auto">
        <RichText
          text={tr.text}
          entities={tr.entities}
          onlink={openLink}
          oncopyurl={copyLink}
          onmention={(username) => onopenchat({ username })}
          onmentionid={(id) => onopenchat({ id })}
        />
      </div>
    </div>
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
    <button
      type="button"
      class="sender"
      disabled={!message.senderId}
      onclick={(e) => openSenderProfile(e, message.senderId)}
      ondblclick={(e) => e.stopPropagation()}
      style:--sender-dark={nameColor(message.senderId)}
      style:--sender-light={nameColorLight(message.senderId)}
    >{sanitizeDisplayLabel(message.senderName)}</button>
    <ClientBadges peerId={message.senderId} />
  </div>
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
    {@const label = busy ? "Получаем расшифровку…" : tr?.open
      ? "Скрыть расшифровку" : tr ? "Показать расшифровку" : "Расшифровать (Groq)"}
    <button
      type="button"
      class="transcript-btn"
      class:corner
      class:on={!!tr?.open}
      disabled={busy}
      title={label}
      aria-label={label}
      aria-expanded={tr?.open ?? false}
      aria-busy={busy}
      onclick={(e) => {
        e.stopPropagation();
        void runTranscribe(target);
      }}
      ondblclick={(e) => e.stopPropagation()}
    ><Icon name={busy ? "clock" : "transcript"} size={18} tone="solid" /></button>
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
            onclick={(e) => openSenderProfile(e, message.senderId)}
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
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key === "Process" || (composerEditing.composerComposing && event.target === input)) return;
    if (masked) return;
    const find = (event.ctrlKey || event.metaKey) && event.code === "KeyF" && !event.shiftKey;
    if (!find && (event.key !== "Escape" || event.repeat || document.fullscreenElement)) return;
    // Both chat panes listen on window. Only the pane containing the keyboard
    // target may open search or dismiss the active reply, edit or selection.
    const pane = (event.target instanceof Element ? event.target.closest(".chat") : null) ??
      document.activeElement?.closest(".chat") ??
      Array.from(document.querySelectorAll<HTMLElement>(".chat-search, .select-bar, .compose-bar, .pins-drawer, .date-jump-popover"))
        .find((layer) => !layer.closest("[inert], [hidden], [aria-hidden=\"true\"]"))
        ?.closest(".chat");
    if (!scroller?.isConnected || (pane?.isConnected && !pane.contains(scroller))) return;
    if (find) {
      event.preventDefault();
      if (modalOpen()) return;
      openSearch();
      return;
    }
    // Menus and confirmations sit above viewer/modals and own Escape first.
    if (document.querySelector(".menu[role=menu], .confirm, .security-curtain, .lock-overlay, .hidden-pin-backdrop") !== null) {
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
      // A mounted viewer checks the overlay stack and pauses playback before
      // its outro. Handle Escape here only while its lazy chunk is pending.
      if (MediaViewerLazy.current && document.querySelector(".viewer:not(.closing)")) return;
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
      // MessageInfoModal owns Escape and checks for overlays above it.
      return;
    } else if (composerEditing.linkModal) {
      event.preventDefault();
      event.stopImmediatePropagation();
      composerEditing.linkModal = null;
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
    } else if (foreignLayerOpen() && !Array.from(document.querySelectorAll<HTMLElement>(
      ".chat-search, .select-bar, .pins-drawer, .date-jump-popover",
    )).some((layer) => layer.closest(".chat") === scroller?.closest(".chat") &&
      !layer.closest("[inert], [hidden], [aria-hidden=\"true\"]"))) {
      // A picker, recorder… closes itself with this key.
      return;
    } else if (dateJumpOpen) {
      event.preventDefault();
      event.stopImmediatePropagation();
      dateJumpOpen = false;
    } else if (composerEditing.composerHasSelection && (document.activeElement === input || composerEditing.formatBarEl?.contains(document.activeElement))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (input) {
        const caret = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
        input.focus();
        input.setSelectionRange(caret, caret);
      }
      composerEditing.composerHasSelection = false;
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
  class:masked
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
  <!-- Keep the decoder alive when virtualization removes the row. Main keys
       each Chat by account, pane, peer and topic, so only track changes replace it. -->
  {#if activeAudioMessage && activeAudioPlayer?.src}
    {#key activeAudioMessage.id}
      {@const msg = activeAudioMessage}
      {@const player = activeAudioPlayer}
      <!-- svelte-ignore a11y_media_has_caption -->
      <audio
        bind:this={audioEl}
        data-audio-id={msg.id}
        aria-hidden="true"
        src={player.src}
        autoplay={player.playing && !masked && pageVisible()}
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
            audio[msg.id].duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : msg.duration;
            el.playbackRate = playbackRate;
            if (el.currentTime === 0) el.currentTime = player.position;
          }
        }}
        onplay={(e) => {
          if (audioEl !== e.currentTarget || activeAudioId !== msg.id || destroyed) return;
          if (masked || !pageVisible() || !audio[msg.id]?.playing) return e.currentTarget.pause();
          e.currentTarget.playbackRate = playbackRate;
          if (msg.kind === "audio" && prefs.audioCrossfadeMs > 0) {
            cancelAudioFade?.();
            cancelAudioFade = startAudioFadeIn(e.currentTarget, prefs.audioCrossfadeMs);
          }
        }}
        onpause={(e) => {
          const el = e.currentTarget;
          // A pause event queued before a rapid resume no longer describes this player.
          if (el.paused && el.isConnected && audioEl === el && activeAudioId === msg.id && audio[msg.id]) {
            audio[msg.id].playing = false;
          }
        }}
        onplaying={(e) => {
          if (audioEl === e.currentTarget && activeAudioId === msg.id && audio[msg.id]?.playing && !e.currentTarget.paused) markVoicePlaying(msg);
        }}
        onerror={(e) => {
          if (e.currentTarget instanceof HTMLAudioElement) handleAudioError(e.currentTarget, msg);
        }}
        onended={(e) => handleAudioEnd(e.currentTarget, msg.id)}
      ></audio>
    {/key}
  {/if}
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
      {#if !masked && selecting}
        <div class="select-bar glass-surface" use:liquidGlass={{ radius: 22, tier: "bar", chromatic: false }}>
          <button class="sb-x" use:squish={{ dragPull: true, scale: 0.92 }} onclick={clearSelection} aria-label="Отменить выделение" title="Отменить выделение"><Icon name="close" size={17} /></button>
          <span class="sb-count" role="status" aria-label={`Выбрано: ${selectedItems.length}`}><span class="sb-label">Выбрано:</span> {selectedItems.length}</span>
          {#if selected.size >= 2}
            <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={selectBetween} aria-label="Выделить сообщения между выбранными" title="Выделить сообщения между выбранными">
              <Icon name="selectAll" size={17} /><span class="sb-label">Между</span>
            </button>
          {/if}
          <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={copySelected} aria-label="Копировать" title="Копировать">
              <Icon name="copy" size={17} /><span class="sb-label">Копировать</span>
            </button>
          <button class="ghost sb-action" use:squish={{ dragPull: true, scale: 0.93 }} onclick={forwardSelected} aria-label="Переслать" title="Переслать">
              <Icon name="forward" size={17} /><span class="sb-label">Переслать</span>
            </button>
          <button class="ghost sb-action danger-text" use:squish={{ dragPull: true, scale: 0.93 }} onclick={deleteSelected} aria-label="Удалить" title="Удалить">
              <Icon name="delete" size={17} /><span class="sb-label">Удалить</span>
            </button>
        </div>
      {/if}
      {#if !masked && searchOpen && !selecting}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="chat-search-wrap"
          onkeydown={(e) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeSearch(true);
            }
          }}
        >
          <div class="chat-search glass-surface" use:liquidGlass={{ radius: 20, tier: "bar" }}>
            <span class="cs-lead" aria-hidden="true"><Icon name="search" size={15} /></span>
            <input
              bind:this={searchInput}
              bind:value={searchQuery}
              type="search"
              placeholder={searchLabel}
              aria-label={searchLabel}
              spellcheck="false"
              onfocus={() => (searchResultsHidden = false)}
              onclick={() => (searchResultsHidden = false)}
              onkeydown={(e) => {
                if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch(true);
                } else if (e.key === "Enter" && searchResults.length > 0) {
                  e.preventDefault();
                  // Enter accepts the highlighted row while the list is open.
                  jumpToSearchHit(e.shiftKey ? -1 : searchResultsHidden ? 1 : 0);
                }
              }}
            />
            <label class="cs-filter" class:active={searchFilter !== "all"} title={`Тип совпадений: ${searchFilters[searchFilter]}`}>
              <Icon name={searchFilter === "all" ? "filter" : "filter-active"} size={16} tone="solid" />
              {#if searchFilter !== "all"}
                <span class="cs-filter-label" aria-hidden="true">{searchFilters[searchFilter]}</span>
              {/if}
              <select
                aria-label="Тип совпадений"
                value={searchFilter}
                onchange={(event) => {
                  searchFilter = event.currentTarget.value as SearchFilter;
                  searchHitIndex = 0;
                  searchResultsHidden = false;
                }}
              >
                {#each Object.entries(searchFilters) as [value, label] (value)}
                  <option {value}>{label}</option>
                {/each}
              </select>
            </label>
            <span class="cs-count">{searchCount}</span>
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
            <button class="cs-x ui-hit-target" onclick={() => closeSearch(true)} aria-label="Закрыть поиск"><Icon name="close" size={14} /></button>
          </div>
          {#if topicId !== null && onforumresult}
            <button type="button" class="cs-scope glass-surface" aria-pressed={searchEveryTopic} onclick={() => (searchEveryTopic = !searchEveryTopic)}>
              По всему форуму
            </button>
          {/if}
          {#if (searchResults.length > 0 || searchNextBeforeId !== null || searchHasMore || searchLoadError) && !searchResultsHidden}
            <div class="cs-results glass-panel" use:liquidGlass={{ radius: 18, tier: "panel" }}>
              {#each searchResults as hit, idx (`${hit.message.peerId}:${hit.message.id}`)}
                <button
                  class="cs-hit"
                  class:active={idx === searchHitIndex}
                  onclick={() => {
                    searchHitIndex = idx;
                    searchInput?.focus();
                    searchResultsHidden = true;
                    revealSearchHit(hit);
                  }}
                >
                  <span class="cs-who">{hit.message.outgoing ? "Вы" : sanitizeDisplayLabel(hit.message.senderName) || dialogTitle(dialog)}</span>
                  <span class="cs-text">{snippet(hit.message)}</span>
                  <span class="cs-date">{formatDay(hit.message.date)}</span>
                </button>
              {/each}
              {#if searchLoadError}
                <div class="cs-load-error" role="alert">
                  <span>{searchLoadError}</span>
                  <button
                    type="button"
                    class="cs-load-retry"
                    disabled={searchLoadingMore}
                    onclick={() => {
                      if (searchCursorExpired || !searchHasMore) searchRestart++;
                      else void loadMoreSearchResults();
                    }}
                  >
                    {searchCursorExpired ? "Начать поиск заново" : "Повторить"}
                  </button>
                </div>
              {:else if searchNextBeforeId !== null || searchHasMore}
                <button
                  type="button"
                  class="cs-hit cs-load-more"
                  disabled={searchLoadingMore}
                  onclick={() => void loadMoreSearchResults()}
                >
                  {searchLoadingMore ? "Загрузка…" : "Загрузить ещё"}
                </button>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
      <header
        class:glass-surface={prefs.chatHeaderStyle !== "capsule"}
        class:ios-capsule={prefs.chatHeaderStyle === "capsule"}
        class:header-scrolled={headerScrolled}
        class:header-collapsed={headerCollapsed}
        class:chat-enter={prefs.chatEnterAnim}
        class:hidden={!masked && (selecting || searchOpen)}
        class:search-replacing={!masked && (searchOpen || selecting)}
        inert={!masked && (selecting || searchOpen)}
        use:liquidGlass={{ radius: 22, tier: "bar", chromatic: false, disabled: prefs.chatHeaderStyle === "capsule" }}
      >
        {#if prefs.chatHeaderUnreadBadge && otherUnreadCount > 0}
          {#if prefs.chatHeaderStyle === "capsule"}
            <button
              type="button"
              class="header-unread-pill glass-surface"
              use:liquidGlass={{ radius: 20, tier: "capsule", chromatic: true }}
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
          use:liquidGlass={{ radius: 22, tier: "bar", chromatic: false, disabled: prefs.chatHeaderStyle !== "capsule" }}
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
                <span class="title" title={masked ? undefined : dialogTitle(dialog)}>{masked ? mask.label(dialog.id) : dialogTitle(dialog)}</span>
                {#if masked}
                  <span class="status">Скрыто</span>
                {:else if forumTopic}
                  <span class="status" class:online={typing !== null}>
                    {forumTopic.title || (topicId === GENERAL_TOPIC_ID ? "Общая" : `Тема ${topicId}`)}{typing ? ` · ${typingLine}` : ""}
                  </span>
                {:else if typing}
                  <span class="status online">{typingLine}</span>
                {:else if dialog.kind === "user" && dialog.presence}
                  {@const approxKind = isApproxPresenceKind(dialog.presence.kind)}
                  {@const approx =
                    approxKind && approxActivity && approxActivity.at > 0 &&
                    (!activeLookerEntry?.direct || approxActivity.at > Math.floor(activeLookerEntry.at / 1000))
                      ? approxActivity : null}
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
            {#if !masked && ((dialog.kind === "user" && !dialog.bot) || dialog.kind === "saved")}
              <ClientBadges peerId={dialog.id} localProjectAlpha={dialog.kind === "saved"} />
            {/if}
          </div>
          {#if !masked && prefs.theLookerEnabled && dialog.kind === "user"}
            {@const lookerEntry = activeLookerEntry}
            {#if lookerEntry?.direct && lookerEntry.peerId === dialog.id}
              <span class="looker-pill" title={lookerEntry.source ? "Время последнего посещения по данным Telegram" : "Время получения сигнала клиентом"}>
                <Icon name="eye" size={12} strokeWidth={2} animate={false} />
                <span class="looker-pill-text">{lookerEntry.source
                    ? formatLookerStatus(lookerEntry, now * 1000)
                    : "Действие в этом чате · "}{!lookerEntry.source ? (dayKey(Math.floor(lookerEntry.at / 1000)) === dayKey(now)
                    ? formatTime(lookerEntry.at / 1000)
                    : formatCompactDayTime(lookerEntry.at / 1000)) : ""}</span>
              </span>
            {:else if lookerEntry && lookerEntry.peerId !== dialog.id}
              <button
                type="button"
                class="looker-pill"
                title="Наблюдатель: перейти в общий чат"
                onclick={() => onopenchat({ id: lookerEntry.peerId })}
              >
                <Icon name="eye" size={12} strokeWidth={2} animate={false} />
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
          inert={masked}
          class:glass-surface={prefs.chatHeaderStyle === "capsule"}
          use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: false, disabled: prefs.chatHeaderStyle !== "capsule" }}
        >
          {#if onforum}
            <button type="button" class="header-icon-btn header-secondary-action" onclick={onforum} aria-label="Темы форума" title="Темы форума">
              <Icon name="topic" size={18} />
            </button>
          {/if}
          {#if onclean && topicId === null}
            <button
              type="button"
              class="header-icon-btn cleaner-icon-btn header-secondary-action"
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
            class:header-secondary-action={!autoTranslateEnabled}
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
            class="header-icon-btn header-secondary-action"
            use:squish={{ dragPull: true, scale: 0.9 }}
            onclick={() => void revealMessage(topicId ?? 1)}
            aria-label={topicId === null ? "В начало чата" : "В начало темы"}
            title={topicId === null ? "В начало чата" : "В начало темы"}
          >
            <Icon name="chevron-up" size={18} />
          </button>
          {#if dialog.kind === "saved"}
            <button
              type="button"
              class="header-icon-btn header-secondary-action"
              use:squish={{ dragPull: true, scale: 0.9 }}
              onclick={() => {
                void SavedSourcesPanelLazy.load();
                savedSourcesOpen = true;
              }}
              aria-label="Источники Избранного"
              title="Источники Избранного"
            >
              <Icon name="layers" size={18} />
            </button>
          {/if}
          <button
            type="button"
            class="header-icon-btn header-secondary-action"
            use:squish={{ dragPull: true, scale: 0.9 }}
            onclick={() => {
              void ScheduledQueueModalLazy.load();
              scheduledQueueOpen = true;
            }}
            aria-label="Очередь отложенных сообщений"
            title="Отложенные сообщения"
          >
            <Icon name="calendar-clock" size={18} />
          </button>
          <button class="header-icon-btn search-btn" bind:this={searchBtnEl} use:squish={{ dragPull: true, scale: 0.93 }} onclick={openSearch} aria-label={searchLabel}>
            <Icon name="search" size={20} strokeWidth={2} />
          </button>
          <button
            type="button"
            class="header-more-btn"
            use:squish={{ dragPull: true, scale: 0.93 }}
            onclick={openHeaderMenu}
            aria-haspopup="menu"
            aria-label="Действия чата"
            title="Действия чата"
          >
            <Icon name="more" size={19} strokeWidth={2.8} tone="solid" />
          </button>
        </div>
      </header>
    </div>

    {#if (pinned || localPins.length > 0) && !pinnedHidden}
      <div inert={masked} class="pinned glass-surface" use:liquidGlass={{ radius: 16, tier: "bar" }}>
        <span class="pin-accent" aria-hidden="true"></span>
        <button
          class="pin-body"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => (pinned ? void revealMessage(pinned.id, true) : void togglePinsDrawer())}
        >
          <span class="pin-title">{pinned ? "Закреплённое сообщение" : "Закреплённые у себя"}</span>
          <span class="pin-text">{masked ? "Сообщение скрыто" : pinned ? snippet(pinned) : `Сообщений: ${localPins.length}`}</span>
        </button>
        <button
          type="button"
          class="pin-all"
          class:active={pinsDrawerOpen}
          aria-expanded={pinsDrawerOpen}
          aria-label={totalPinBadgeCount
            ? `Все закреплённые сообщения (${totalPinBadgeCount})` : "Все закреплённые сообщения"}
          title="Все закреплённые сообщения"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => void togglePinsDrawer()}
        >
          <Icon name="pin-list" size={16} tone="solid" />
          {#if totalPinBadgeCount}
            <span aria-hidden="true">{totalPinBadgeCount}</span>
          {/if}
        </button>
        <button
          class="pin-x ui-hit-target"
          use:squish={{ dragPull: true, scale: 0.93 }}
          onclick={() => {
            pinnedHidden = true;
            pinsDrawerOpen = false;
          }}
          aria-label="Скрыть"
        ><Icon name="close" size={14} /></button>
      </div>
      {#if pinsDrawerOpen && !masked}
        {#if pinsDrawerError && mergedPins.length === 0 && !pinsDrawerLoading}
          <div class="pins-drawer pins-drawer-error-card glass-panel-static" role="region" aria-label="Закреплённые сообщения">
            <div class="pins-drawer-error-row" role="alert">
              <span class="pins-drawer-error-text">Не удалось загрузить закреплённые сообщения: {pinsDrawerError}</span>
              <button
                type="button"
                class="pins-retry-btn ui-hit-target"
                onclick={() => void loadPinsDrawer(true)}
              >Повторить</button>
            </div>
          </div>
        {:else}
          {@const byId = pinMessageIndex()}
          <ChatPinsDrawer
            {mergedPins}
            localPinsCount={localPins.length}
            {localPinById}
            {serverPinById}
            {byId}
            loading={pinsDrawerLoading}
            loadingMore={pinsDrawerLoadingMore}
            {serverPinnedComplete}
            snippetOf={snippet}
            onclearlocal={() => (confirmClearLocalPins = true)}
            onjump={(messageId) => {
              pinsDrawerOpen = false;
              void revealMessage(messageId, true);
            }}
            onunpinlocal={(messageId) => void removeLocalPinById(messageId)}
            onunpinserver={(serverMsg) => void pinMessage(serverMsg, false)}
            onloadmore={() => void loadPinsDrawer(false)}
          />
          {#if pinsDrawerError && !pinsDrawerLoading && !pinsDrawerLoadingMore}
            <div class="pins-drawer-alert glass-surface" role="alert">
              <span class="pins-drawer-error-text">Не удалось обновить закреплённые сообщения: {pinsDrawerError}</span>
              <button
                type="button"
                class="pins-retry-btn ui-hit-target"
                onclick={() => void loadPinsDrawer(pinsDrawerFailedReset)}
              >Повторить</button>
            </div>
          {/if}
        {/if}
      {/if}
    {/if}

    {#if revealState}
      <div class="reveal-state glass-surface" role={revealState.error ? "alert" : "status"}>
        <span>{revealState.loading ? "Переход к сообщению…" : revealState.error}</span>
        {#if !revealState.loading}
          <button class="link" onclick={() => revealState && revealMessage(revealState.target, revealState.fromPin, revealState.timeline)}>Повторить</button>
        {/if}
        <button class="pin-x ui-hit-target" use:squish={{ dragPull: true, scale: 0.93 }} onclick={() => { cancelTimelineJourney(); revealState = null; }} aria-label="Закрыть"><Icon name="close" size={14} /></button>
      </div>
    {/if}

    {#if !masked && showAudioMiniPlayer && activeAudioMessage && activeAudioPlayer}
      {@const player = activeAudioPlayer}
      {@const msg = activeAudioMessage}
      {@const total = player.duration || msg.duration}
      {@const pct = total > 0 ? Math.min(100, Math.max(0, (player.position / total) * 100)) : 0}
      {@const trackTitle = msg.fileName || senderOf(msg) || (msg.kind === "voice" ? "Голосовое сообщение" : "Аудио")}
      <div class="audio-mini-player glass-surface" role="region" aria-label="Аудиоплеер" use:liquidGlass={{ radius: 22, tier: "capsule" }}>
        <div
          class="amp-wave-bg"
          class:playing={player.playing}
          style:transform="scaleX({pct / 100})"
          aria-hidden="true"
        ></div>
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
        <div class="amp-main">
          <button
            type="button"
            class="amp-label"
            use:squish={{ dragPull: true, scale: 0.93 }}
            onclick={() => void revealMessage(msg.id)}
            title={`Перейти к сообщению • ${trackTitle}`}
          >
            <span class="amp-title">{trackTitle}</span>
            <span class="amp-time">{formatDuration(player.position)} / {formatDuration(total)}</span>
            {#if activeMiniLyric}
              <span class="amp-lyric">{activeMiniLyric}</span>
            {/if}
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
              aria-valuetext="{formatDuration(player.position)} из {formatDuration(total)}"
              oninput={(e) => seekSound(msg, Number(e.currentTarget.value))}
            />
          </div>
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
    {#if !masked && fullAudioOpen && activeAudioMessage && activeAudioPlayer && FullAudioPlayerModalLazy.current}
      {@const fMsg = activeAudioMessage}
      {@const fPlayer = activeAudioPlayer}
      {@const FullAudioPlayerModal = FullAudioPlayerModalLazy.current}
      <FullAudioPlayerModal
        title={fMsg.fileName || senderOf(fMsg) || (fMsg.kind === "voice" ? "Голосовое сообщение" : "Аудио")}
        allowLyrics={fMsg.kind === "audio" && !!fMsg.fileName?.trim()}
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

  {#if masked}
    <div class="masked-notice">
      <Icon name="eye-off" size={25} animate={false} />
      <span>Переписка скрыта</span>
    </div>
  {/if}
  <div class="scroll-area" inert={masked}>
    {#if floatingDayInfo && (floatingDayVisible || floatingDayHovered || floatingDayFocused || dateJumpOpen)}
      <button
        type="button"
        class="floating-day glass-surface"
        data-day-key={floatingDayInfo.dayKey}
        aria-expanded={dateJumpOpen}
        use:liquidGlass={{ radius: 13, tier: "capsule" }}
        use:squish={{ dragPull: true, scale: 0.93 }}
        onclick={() => toggleDateJump()}
        onpointerenter={() => {
          floatingDayHovered = true;
          floatingDayTimer.cancel();
        }}
        onpointerleave={() => {
          floatingDayHovered = false;
          floatingDayTimer.schedule();
        }}
        onfocus={() => {
          floatingDayFocused = true;
          floatingDayTimer.cancel();
        }}
        onblur={() => {
          floatingDayFocused = false;
          floatingDayTimer.schedule();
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
      tabindex="-1"
      class:selecting={selecting}
      class:has-scrubber={prefs.chatTimelineScrubber && (timelineScrollable || items.length >= 25)}
      bind:this={scroller}
      onscroll={scheduleScroll}
      onwheelcapture={(e) => {
        cancelTimelineJourney();
        if (e.deltaY < 0) {
          bottomPinSuppressed = true;
          resetBottomPin();
        } else if (e.deltaY > 0) {
          bottomPinSuppressed = false;
        }
      }}
      use:smoothWheel={{ enabled: prefs.smoothWheelScroll, speed: prefs.smoothWheelSpeed }}
      onclickcapture={altClick}
      onpointerdowncapture={(event) => {
        cancelTimelineJourney();
        dragStart(event);
      }}
      ontouchstartcapture={cancelTimelineJourney}
      onkeydowncapture={(event) => {
        if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) {
          cancelTimelineJourney();
        }
      }}
    >
      <div class="content" bind:this={content} use:overscroll={{ scroller, allowTop: reachedStart || messages.length === 0 }}>
      {#if messages.length > 0 || loadingOlder}
        <!-- Keep the first message still when the loading indicator toggles. -->
        <p class="note" aria-hidden={!loadingOlder && !reachedStart}>{loadingOlder ? "Загрузка…" : reachedStart ? "Начало переписки" : "\u00a0"}</p>
      {/if}

      <div style:height="{topPad}px" aria-hidden="true"></div>
      {#each visibleRows as item, i (item.key)}
        {@const index = winStart + i}
        {@const message = item.first}
        {@const itemDeleted = item.parts.some((part) => part.deleted)}
        {@const itemEphemeral = item.parts.some((part) => part.ephemeral)}
        {@const previous = items[index - 1]?.first}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="row"
          class:selected={selected.has(item.key)}
          data-row-key={item.key}
          style:transform={activeMessageSwipe?.messageId === message.id && activeMessageSwipe.offsetX !== 0
            ? `translateX(${activeMessageSwipe.offsetX}px)`
            : undefined}
          use:observeRow
          onpointerdown={(event) => handleMessageSwipeDown(event, message)}
          onpointermove={handleMessageSwipeMove}
          onpointerup={(event) => handleMessageSwipeUp(event, message)}
          onpointercancel={() => cancelActiveMessageSwipe("pointer-cancel")}
          onlostpointercapture={() => cancelActiveMessageSwipe("lost-pointer-capture")}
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
            <Icon name="sent" size={13} strokeWidth={2.4} tone="solid" animate={false} />
          </button>
        {/if}
        {#if !previous || dayKey(previous.date) !== dayKey(message.date)}
          <p class="day"><button type="button" class="day-btn" aria-expanded={dateJumpOpen} onclick={() => toggleDateJump()}><span>{formatChatDay(formatDay(message.date), message.date, prefs.chatWeekdayMode)}</span></button></p>
        {/if}
        {#if unreadFrom !== null && item.parts.some((part) => part.id === unreadFrom)}
          <p class="unread-divider"><span>Непрочитанные сообщения</span></p>
        {/if}

        {#if message.kind === "service"}
          <ServiceMediaCard {message} slot={accountSlot} deleted={itemDeleted} ephemeral={itemEphemeral}
            onopen={(src) => view(message, src)} onjump={(id) => void revealMessage(id)} />
        {:else}
          {@const adCheck = renderCache.ad(message, dialog, prefs)}
          {@const regexReason = regexHiddenReasons.get(message.id)}
          {@const adHidden = (adCheck.isAd || Boolean(regexReason)) && !revealedAdIds.has(message.id)}
          {@const inViewport = index >= visibleStart && index < visibleEnd}
          {@const pluginDec =
            pluginEngine.hasRenderHooks && !isChatFilterExcluded(dialog.kind, prefs)
              ? pluginEngine.getRenderDecoration(message, dialog.kind === "saved" ? "user" : dialog.kind, inViewport)
              : null}
          {@const pluginHidden = Boolean(pluginDec?.hidden) && !revealedPluginIds.has(message.id)}
          {#if adHidden}
            <button
              type="button"
              class="ad-hidden-pill"
              title={regexReason || adCheck.reason}
              onclick={(e) => {
                e.stopPropagation();
                const nextSet = new Set(revealedAdIds);
                nextSet.add(message.id);
                revealedAdIds = nextSet;
              }}
            >
              <Icon name="shield" size={13} /> {regexReason ? "Скрыто фильтром" : "Реклама скрыта"}
            </button>
          {:else if pluginHidden}
            <button
              type="button"
              class="ad-hidden-pill"
              onclick={(e) => {
                e.stopPropagation();
                const nextSet = new Set(revealedPluginIds);
                nextSet.add(message.id);
                revealedPluginIds = nextSet;
              }}
            >
              <Icon name="puzzle" size={13} /> {pluginDec?.hideReason || "Скрыто плагином"}
            </button>
          {:else}
          {#snippet bubbleBody()}
            <MessageBubble out={item.out}>
            {#if (adCheck.isAd || Boolean(regexReason)) && revealedAdIds.has(message.id)}
              <button
                type="button"
                class="ad-hidden-pill"
                onclick={(e) => {
                  e.stopPropagation();
                  const nextSet = new Set(revealedAdIds);
                  nextSet.delete(message.id);
                  revealedAdIds = nextSet;
                }}
              >
                <Icon name="eye-off" size={12} /> Скрыть
              </button>
            {/if}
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
                      <ReactionBar {reacts} targetByEmoji={agg.targetByEmoji} fallbackMsg={message} slot={accountSlot} burst={reactionBurst} {peerProfile} onreact={react} />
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
          {@const trPoll = pollTranslations.get(message.id)}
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
            <span class="poll-kind"><Icon name="poll" size={14} tone="muted" />
              {poll.quiz ? "Викторина" : "Опрос"}{poll.multipleChoice ? " · несколько вариантов" : ""}{!poll.publicVoters ? " · анонимный" : ""}{poll.closed ? " · завершён" : ""}
            </span>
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
              disabled={translatingPollIds.has(message.id)}
              onclick={() => void translateSinglePoll(message)}
            >
              {translatingPollIds.has(message.id) ? "Переводим..." : trPoll ? "Показать оригинал" : "Перевести опрос"}
            </button>
            {#if showResults}
              <span class="poll-total">Проголосовало: {formatCount(poll.totalVoters)}</span>
            {/if}
            {#if reacts.length > 0}
              <div class="foot">
                <div class="reactions">
                  <ReactionBar {reacts} targetByEmoji={agg.targetByEmoji} fallbackMsg={message} slot={accountSlot} burst={reactionBurst} {peerProfile} onreact={react} />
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
          {@const webPart = renderParts.find((part) => part.web)}
          {@const web = webPart?.web}
          {@const invertText = !!message.invertMedia && (pictures.length > 0 || !!web)}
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
            class:media-only={pictures.length > 0 && !item.text && files.length === 0 && !renderParts.some((part) => transcripts.get(part.id)?.open)}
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
              {@const ref = messageById(replyId) ?? quoteRows.get(replyId)}
              <MessageReplyQuote
                {replyId}
                referenced={ref}
                outgoing={item.out}
                media={pictures.length > 0}
                {senderOf}
                snippetOf={snippet}
                onopen={revealMessage}
              />
            {/if}

            {@render fwdHeader(message)}

            {#if invertText && (item.text || richBody)}
              <div class="body inverted-text">
                {@render messageCaptions(renderParts, item.first.id, true)}
              </div>
            {/if}

            {#if pictures.length === 1 && pictures[0].kind === "round"}
              <div class="round-stage">
                <RoundVideo
                  message={pictures[0]}
                  slot={accountSlot}
                  active={!masked && roundActive === pictures[0].id}
                  onstart={() => {
                    stopAudio();
                    claimChatPlayback(stopPanePlayback);
                    roundActive = pictures[0].id;
                  }}
                  onplaying={() => {
                    if (roundActive === pictures[0].id) markVoicePlaying(pictures[0]);
                  }}
                  onopen={(m, time) => view(m, "", time)}
                />
                {@render transcriptBtn(pictures[0], true)}
              </div>
            {:else if pictures.length === 1}
              <div class="single">
                <MessageImage message={pictures[0]} slot={accountSlot} onopen={(src, time) => view(pictures[0], src, time)} />
                {@render transcriptBtn(pictures[0], true)}
              </div>
            {:else if pictures.length > 1}
              <AlbumMosaic {pictures} slot={accountSlot} onopen={(picture, src, time) => view(picture, src, time)} />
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
                <div class="special-media" class:todo-special={file.kind === "todo"} class:todo-collapsed={file.kind === "todo" && collapsedTodoIds.has(message.id)}>
                  {#if file.kind === "todo"}
                    {@const structuredTodo = file.todo}
                    {@const legacyRevealed = !structuredTodo && !masked && legacyTodoReveals.get(message.id) === file.fileName}
                    {@const legacyLines = legacyRevealed ? (file.fileName ?? "").split("\n") : []}
                    {@const explicitTitle = !structuredTodo && Boolean(legacyLines[0]?.startsWith("\u2060"))}
                    {@const rawLegacyTitle = legacyLines[0]?.replace(/^\u2060/, "") ?? ""}
                    {@const hasLegacyTitle = Boolean(rawLegacyTitle.trim()) && (explicitTitle || !/^[☑☐]\s*/.test(legacyLines[0]))}
                    {@const todoTitleText = structuredTodo
                      ? (structuredTodo.title.trim() ? structuredTodo.title : (kindLabel(file.kind) ?? "Список дел"))
                      : (hasLegacyTitle ? rawLegacyTitle : (kindLabel(file.kind) ?? "Список дел"))}
                    {@const todoTitleEntities = structuredTodo && structuredTodo.title.trim() ? structuredTodo.titleEntities : []}
                    {@const todoItems = structuredTodo
                      ? structuredTodo.items.filter((it) => it.text.trim().length > 0)
                      : (explicitTitle || hasLegacyTitle ? legacyLines.slice(1) : legacyLines)
                          .map((line, index) => ({
                            id: index,
                            completed: line.startsWith("☑"),
                            text: line.replace(/^[☑☐]\s*/, ""),
                            entities: [] as Message["entities"],
                          }))
                          .filter((entry) => entry.text.trim().length > 0)}
                    <div class="todo-heading">
                      <span class="todo-title"><Icon name="check-circle" size={16} tone="solid" />{#if todoTitleEntities.length}<RichText text={todoTitleText} entities={todoTitleEntities} onlink={openLink} oncopyurl={copyLink} onmention={(username) => onopenchat({ username })} onmentionid={(id) => onopenchat({ id })} />{:else}{todoTitleText}{/if}</span>
                      {#if todoItems.length}
                      <button
                        type="button"
                        class="todo-toggle"
                        aria-expanded={!collapsedTodoIds.has(message.id)}
                        aria-label={collapsedTodoIds.has(message.id) ? "Развернуть список дел" : "Свернуть список дел"}
                        title={collapsedTodoIds.has(message.id) ? "Развернуть список дел" : "Свернуть список дел"}
                        onclick={(event) => {
                          event.stopPropagation();
                          if (collapsedTodoIds.has(message.id)) collapsedTodoIds.delete(message.id);
                          else {
                            // Return focus before making the animated body inert.
                            const body = event.currentTarget.closest(".todo-special")?.querySelector(".todo-body");
                            if (body?.contains(document.activeElement)) event.currentTarget.focus({ preventScroll: true });
                            collapsedTodoIds.add(message.id);
                          }
                        }}
                      >
                        <Icon name={collapsedTodoIds.has(message.id) ? "chevron-down" : "chevron-up"} size={15} tone="solid" />
                      </button>
                      {/if}
                    </div>
                    {#if !structuredTodo && file.fileName}
                      <div class="todo-legacy-notice">
                        <span>В старой копии скрытая разметка неизвестна.</span>
                        <button type="button" class="todo-legacy-reveal" disabled={masked} aria-pressed={legacyRevealed}
                          onclick={(event) => {
                            event.stopPropagation();
                            if (masked) return;
                            if (legacyRevealed) legacyTodoReveals.delete(message.id);
                            else legacyTodoReveals.set(message.id, file.fileName);
                          }}>{legacyRevealed ? "Скрыть старую копию" : "Показать старую копию"}</button>
                      </div>
                    {/if}
                    {#if todoItems.length}
                    <div class="todo-body" aria-hidden={collapsedTodoIds.has(message.id)} inert={collapsedTodoIds.has(message.id)}>
                      <div class="todo-items">
                        {#each todoItems as entry, index (`${entry.id}:${index}`)}
                          <div class="todo-item"><span class:todo-done={entry.completed} aria-hidden="true">{entry.completed ? "✓" : "·"}</span><span class="todo-sr-status">{entry.completed ? "Выполнено: " : "Не выполнено: "}</span><span class="todo-item-text">{#if entry.entities.length}<RichText text={entry.text} entities={entry.entities} onlink={openLink} oncopyurl={copyLink} onmention={(username) => onopenchat({ username })} onmentionid={(id) => onopenchat({ id })} />{:else}{entry.text}{/if}</span></div>
                        {/each}
                      </div>
                    </div>
                    {/if}
                  {:else}
                    <span class="special-badge">{kindLabel(file.kind)}</span>
                    {#if file.fileName}<span class="special-text">{file.fileName}</span>{/if}
                  {/if}
                </div>
              {:else}
              <div class="file" data-cache-message-id={file.id}>
                {#if sound}
                  {@const total = player?.duration || file.duration}
                  {@const progress = total > 0 ? Math.min(1, (player?.position ?? 0) / total) : 0}
                  <button
                    class="voice-play"
                    aria-label={player?.playing ? "Пауза" : "Воспроизвести"}
                    disabled={player?.loading}
                    onclick={() => toggleSound(file)}
                  >
                    {#if player?.loading}
                      <Icon name="loading-ring" size={20} strokeWidth={2.2} tone="solid" />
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
                        aria-valuetext="{formatDuration(player?.position ?? 0)} из {formatDuration(total)}"
                        oninput={(e) => seekSound(file, Number(e.currentTarget.value))}
                      />
                    </div>
                    <span class="voice-stamp">
                      {#if file.kind === "voice"}
                        <span class="voice-wave" data-playing={Boolean(player?.playing && activeAudioId === file.id)} aria-hidden="true">
                          <span></span><span></span><span></span><span></span><span></span>
                        </span>
                      {/if}
                      <span class="voice-time">
                        {#if player?.error}{player.error}
                        {:else}{formatDuration(player?.position ?? 0)} / {formatDuration(total)}{/if}
                      </span>
                    </span>
                  </div>
                {:else}
                {@const saveState = !opensPreserved && !file.playable && savable
                  ? saving?.path ? "saved" : saving?.busy ? "saving" : "ready"
                  : undefined}
                <button
                  type="button"
                  class="file-icon"
                  data-save-state={saveState}
                  use:animateCompletedSave={saveState}
                  aria-busy={saveState === "saving" ? true : undefined}
                  disabled={(!file.playable && !savable && !preserved) || player?.loading || saving?.busy}
                  onclick={() =>
                    opensPreserved || file.playable ? view(file, "") : save(file)}
                  aria-label={opensPreserved ? "Открыть сохранённое медиа"
                    : file.playable ? "Воспроизвести"
                    : saveState === "saved" ? "Показать в папке"
                    : saveState === "saving" ? "Сохранение файла"
                    : saveState === "ready" ? "Сохранить в «Загрузки»" : "Файл"}
                >
                  {#if file.playable || (opensPreserved && (file.kind === "video" || file.kind === "gif" || file.kind === "round"))}
                    <Icon name="play" size={15} tone="solid" />
                  {:else if opensPreserved}
                    <Icon name="expand" size={15} tone="solid" />
                  {:else if saveState === "saved"}
                    <Icon name="folder-open" size={18} class="file-saved-mark" tone="solid" animate={false} />
                  {:else if saveState === "saving"}
                    <Icon name="loading-ring" size={20} strokeWidth={2.2} tone="solid" />
                  {:else}
                    <Icon name={saveState === "ready" ? "download" : "file"} size={18} tone="solid" />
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
                  {#if isPdfFile(file) && !file.exportProtected}
                    <button
                      type="button"
                      class="link small pdf-open-btn"
                      onclick={(event) => {
                        event.stopPropagation();
                        if (pdfLoadingId === file.id) cancelLocalPdfOpen();
                        else void openLocalPdf(file);
                      }}
                    >
                      {pdfLoadingId === file.id ? "Отменить открытие PDF" : "Открыть PDF"}
                    </button>
                  {/if}
                  {#if saveState === "saving" || saveState === "saved"}
                    <span
                      class="file-save-progress glass-progress-track"
                      style:--progress={saveState === "saved" ? 1 : 0}
                      use:progressMotion={{
                        transferId: `file-save-${file.id}`,
                        state: saveState === "saved" ? "complete" : "indeterminate",
                      }}
                    >
                      <span class="glass-progress-fill" aria-hidden="true"></span>
                      <span class="glass-progress-sheen" aria-hidden="true"></span>
                    </span>
                  {/if}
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
                  fileSize={file.fileSize}
                  edited={file.edited}
                  revision={previewRevisions.get(file.id) ?? 0}
                  mediaPath={file.mediaPath}
                />
              {/if}
              {/if}
            {/each}

            {@render transcriptCards(renderParts)}

            {#if ((item.text || richBody) && !invertText) || files.length > 0 || pictures.length === 0 || reacts.length > 0 || web}
              <div class="body">
                {#if !invertText}
                  {@render messageCaptions(renderParts, item.first.id, false)}
                {/if}{#if !item.text && !richBody && files.length === 0 && pictures.length === 0 && !web}<span
                    class="text muted-kind">{kindLabel(message.kind) ?? "Сообщение без текста"}</span
                  >{/if}{#if web && webPart}<WebPreviewCard
                    preview={web} message={webPart} outgoing={item.out} {masked}
                    scope={JSON.stringify([accountSlot, dialog.id, topicId])} onlink={openLink}
                  />{/if}{#if reacts.length > 0}
                  <div class="foot">
                    <div class="reactions">
                      <ReactionBar {reacts} targetByEmoji={agg.targetByEmoji} fallbackMsg={message} slot={accountSlot} burst={reactionBurst} {peerProfile} onreact={react} />
                    </div>
                    <span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral, false, agg.list)}</span>
                  </div>
                {:else}<span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral, false, agg.list)}</span>{/if}
              </div>
            {:else}
              <span class="meta">{@render metaStamp(message, item.parts.find((p) => p.edited) ?? message, itemDeleted, itemEphemeral, false, agg.list)}</span>
            {/if}

            {#if dialog.kind === "channel" && message.comments}
              <button
                type="button"
                class="comments-btn"
                use:squish={{ dragPull: true, scale: 0.93 }}
                onclick={(event) => {
                  event.stopPropagation();
                  openDiscussion(message);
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
            </MessageBubble>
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
      <div style:height="{bottomPad}px" aria-hidden="true"></div>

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
        use:liquidGlass={{ tier: "orb", radius: 22, chromatic: true }}
        use:squish={{ scale: 0.9 }}
        onclick={scrollToUnreadReaction}
        title="Перейти к реакциям"
        aria-label={`Непрочитанные реакции: ${dialog.unreadReactions}`}
      >
        <Icon name="reaction-unread" size={22} strokeWidth={2.05} tone="solid" />
        {#key dialog.unreadReactions}
          <span class="badge" aria-hidden="true">{formatCount(dialog.unreadReactions)}</span>
        {/key}
      </button>
    {/if}

    {#if timelineJourneyActive}
      <div class="timeline-jump-veil" class:covered={timelineJumpCovered} aria-hidden="true"></div>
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
          use:liquidGlass={{ tier: "orb", radius: 22, chromatic: true }}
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

  {#if !masked && prefs.chatTimelineScrubber}
    <ChatTimelineScrubber
      {items}
      scrollRatio={timelineRatio}
      viewportRatio={timelineViewportRatio}
      scrollable={timelineScrollable || items.length >= 25}
      visible={timelineVisible}
      pinnedId={pinned?.id ?? null}
      localPinIds={localPinnedIds}
      cumHeights={layout.cum}
      totalHeight={layout.total}
      onscrub={scrubToItemIndex}
      onscrubratio={scrubToRatio}
      onjump={(messageId, animated) => void revealMessage(messageId, false, animated)}
    />
  {/if}

  <div class="chat-bottom-chrome" bind:this={bottomChromeEl}>
    <EphemeralChatOverlay slot={accountSlot} {peerId} {topicId} hideBlocked={appSettings?.hideBlockedMessages ?? false} />
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}

    <ChatComposerBanner
      {editing}
      {replyTo}
      slot={accountSlot}
      {senderOf}
      snippetOf={snippet}
      oncancelcompose={cancelCompose}
      {outgoingQueue}
      {queueAction}
      onqueueaction={(entry, cancel) => void changeOutgoingQueue(entry, cancel)}
      failedOutgoing={visibleFailedOutgoing}
      {retrying}
      {outgoingLabel}
      outgoingRetryLabel={(payload: OutgoingPayload) => payload.kind === "text" && payload.plan?.resumeEpoch !== undefined ? "Продолжить" : "Повторить"}
      onretryoutgoing={(entry) => {
        const match = findFailedOutgoing<OutgoingPayload>(entry.id);
        if (match) void retryOutgoing(match);
      }}
      ondismissoutgoing={(entry) => {
        if (!retrying[entry.id]) removeFailedOutgoing(entry.id);
      }}
      {uploads}
      onreplacemedia={beginMediaReplacement}
      {replacingMedia}
    />

    {#if undoSendJob}
      <UndoSendBar
        mode={undoSendJob.mode}
        remainingMs={undoSendJob.remainingMs}
        totalMs={undoSendJob.totalMs}
        previewText={masked ? "" : undoSendJob.text}
        onsendnow={() => void flushUndoSendNow()}
        oncancel={() => void cancelUndoSend()}
      />
    {/if}

    {#if !masked && dialog.kind === "channel" && channelStatus && !channelStatus.joined && channelStatus.isPublic && prefs.localChannelsJoinButton}
      <div class="local-channel-bar glass-surface" use:liquidGlass={{ radius: 18, tier: "bar" }}>
        <button
          type="button"
          class="lc-join"
          disabled={channelBusy}
          onclick={() => void changeChannelSubscription(true)}
        >{channelJoinBusy ? "Подписка…" : "Подписаться"}</button>
        <span class="lc-sep" aria-hidden="true"></span>
        <button
          type="button"
          class="lc-local"
          class:active={isSavedLocally}
          disabled={channelBusy || (isSavedLocally ? !savedLocalChannel : !channelStatus.username)}
          aria-pressed={isSavedLocally}
          aria-busy={localChannelBusy}
          title={isSavedLocally ? "Удалить из локальных каналов" : "Добавить в локальные каналы"}
          onclick={() => void changeChannelSubscription(false)}
        >{#if isSavedLocally}<Icon name="check-circle" size={14} /> {/if}Локально</button>
      </div>
    {/if}

    {#if showAllMentionSuggest && !forumTopic?.closed}
      <button
        type="button"
        class="mention-suggest glass-surface"
        onclick={() => void completeAllMention()}
      >
        <span class="ms-tag">@all</span>
        <span class="ms-desc">Упомянуть доступных участников (до 500)</span>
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
          ondictate={(blob) => updater.withVoiceTask(() => dictateVoice(blob))}
          oncancel={() => (recording = false)}
        />
      {/if}
    {:else}
    {#if !editing && !masked}
      <InlineBotOverlay bind:this={inlineBotOverlay} text={draft} slot={accountSlot} {peerId}
        disabled={sending || p2pBusy || updater.editingPausedForInstall}
        onreplace={(value) => { draft = value; draftRevision++; input?.focus(); }}
        onselect={sendInlineBotResult} onopenchat={(id) => onopenchat({ id })}
        onopenwebview={(url) => void openLink(url)} />
    {/if}
    {#if composerEditing.composerHasSelection && composerEditing.composerSnapshot && !masked}
      <ComposerSelectionMenu selection={composerEditing.composerSnapshot} bind:root={composerEditing.formatBarEl} onformat={formatComposerSelection} onclose={() => (composerEditing.composerHasSelection = false)} />
    {/if}
    {#if lookupCard}
      <div class="lookup-card glass-surface" role="region" aria-label="Быстрый поиск Wikipedia и GitHub">
        <div class="lookup-tabs" role="tablist" aria-label="Источник поиска">
          <button
            type="button"
            role="tab"
            id={`lookup-tab-${lookupTabsId}-wiki`}
            aria-controls={`lookup-panel-${lookupTabsId}`}
            aria-selected={lookupCard.kind === "wiki"}
            tabindex={lookupCard.kind === "wiki" ? 0 : -1}
            class="lookup-tab"
            class:active={lookupCard.kind === "wiki"}
            onclick={() => {
              if (!lookupCard || lookupCard.kind === "wiki") return;
              openLookupPrompt("wiki", lookupCard.query);
            }}
            onkeydown={(event) => handleLookupTabKeydown(event, "wiki")}
          >Wikipedia</button>
          <button
            type="button"
            role="tab"
            id={`lookup-tab-${lookupTabsId}-github`}
            aria-controls={`lookup-panel-${lookupTabsId}`}
            aria-selected={lookupCard.kind === "github"}
            tabindex={lookupCard.kind === "github" ? 0 : -1}
            class="lookup-tab"
            class:active={lookupCard.kind === "github"}
            onclick={() => {
              if (!lookupCard || lookupCard.kind === "github") return;
              openLookupPrompt("github", lookupCard.query);
            }}
            onkeydown={(event) => handleLookupTabKeydown(event, "github")}
          >GitHub</button>
        </div>
        <div
          class="lookup-panel"
          role="tabpanel"
          id={`lookup-panel-${lookupTabsId}`}
          aria-labelledby={`lookup-tab-${lookupTabsId}-${lookupCard.kind}`}
        >
          <form class="lookup-prompt" onsubmit={submitLookupPrompt}>
            {#if lookupCard.kind === "wiki"}
              <select
                class="lookup-lang"
                aria-label="Язык Wikipedia"
                value={lookupCard.lang}
                onchange={(e) => {
                  if (!lookupCard) return;
                  changeLookupFields({ lang: e.currentTarget.value });
                }}
              >
                <option value="ru">RU</option>
                <option value="en">EN</option>
                <option value="el">EL</option>
                <option value="uk">UK</option>
                <option value="de">DE</option>
              </select>
            {/if}
            <input
              bind:this={lookupInputEl}
              type="text"
              class="lookup-input"
              value={lookupCard.query}
              disabled={lookupCard.loading}
              placeholder={lookupCard.kind === "wiki" ? "Запрос в Wikipedia…" : "Логин или owner/repo…"}
              oninput={(e) => {
                if (!lookupCard) return;
                changeLookupFields({ query: e.currentTarget.value });
              }}
              onkeydown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  lookupSeq += 1;
                  lookupCard = null;
                  void tick().then(() => input?.focus());
                }
              }}
            />
            <button type="submit" class="lookup-btn primary" disabled={lookupCard.loading}>
              {lookupCard.loading ? "…" : "Найти"}
            </button>
            <button
              type="button"
              class="lookup-close"
              aria-label="Закрыть карточку поиска"
              onclick={() => {
                lookupSeq += 1;
                lookupCard = null;
                void tick().then(() => input?.focus());
              }}
            ><Icon name="close" size={14} /></button>
          </form>
          {#if lookupCard.loading}
            <div class="lookup-sub">Поиск через {lookupCard.source}…</div>
          {:else if lookupCard.error}
            <div class="lookup-err" role="alert">{lookupCard.error}</div>
          {:else if lookupCard.wiki || lookupCard.github}
            <div class="lookup-head">
              <span class="lookup-badge">{lookupCard.source}</span>
              <span class="lookup-title">{lookupCard.wiki ? lookupCard.wiki.title : lookupCard.github!.title}</span>
            </div>
            {#if lookupCard.wiki}
              {#if lookupCard.wiki.description}
                <div class="lookup-sub">{lookupCard.wiki.description}</div>
              {/if}
              {#if lookupCard.wiki.extract}
                <p class="lookup-body">{lookupCard.wiki.extract}</p>
              {/if}
            {:else if lookupCard.github}
              {#if lookupCard.github.subtitle}
                <div class="lookup-sub">{lookupCard.github.subtitle}</div>
              {/if}
              {#if lookupCard.github.bio}
                <p class="lookup-body">{lookupCard.github.bio}</p>
              {/if}
              <div class="lookup-metrics">
                <span>{lookupCard.github.primaryMetricLabel}: <b>{formatCount(lookupCard.github.primaryMetricValue)}</b></span>
                <span>{lookupCard.github.secondaryMetricLabel}: <b>{formatCount(lookupCard.github.secondaryMetricValue)}</b></span>
                <span>{lookupCard.github.tertiaryMetricLabel}: <b>{formatCount(lookupCard.github.tertiaryMetricValue)}</b></span>
              </div>
            {/if}
            <div class="lookup-actions">
              <button type="button" class="lookup-btn" onclick={() => applyLookupCard(false)}>Вставить</button>
              <button type="button" class="lookup-btn primary" onclick={() => applyLookupCard(true)}>Отправить</button>
            </div>
          {/if}
        </div>
      </div>
    {/if}
    {#if betterPreviewMatch}
      {@const firstRewrite = betterPreviewMatch.rewrites[0]}
      <div class="mention-suggest glass-surface better-preview-pill">
        <span class="ms-tag">Предпросмотр</span>
        <span class="ms-desc"
          >{firstRewrite.fromHost} → {firstRewrite.toHost}{#if betterPreviewMatch.rewrites.length > 1} (+{betterPreviewMatch.rewrites.length - 1}){/if}</span
        >
        <button
          type="button"
          class="bp-skip-btn"
          onclick={() => (skipBetterPreviewDraft = draft)}
        >Как есть</button>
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
    <footer inert={masked} class:has-bar={editing || replyTo} class:has-link-preview={draftPreview && !masked}>
      {#if draftPreview && !masked}
        <LinkPreviewBar slot={accountSlot} options={draftPreview} onchange={changeDraftPreview} />
      {/if}
      {#if p2pMenuOpen && dialog.kind === "user" && !editing}
        {@const _p2pTick = p2pStateTick}
        {@const paired = (_p2pTick >= 0) && hasPeerKey(accountSlot, peerId)}
        {@const verified = paired && isPeerKeyVerified(accountSlot, peerId)}
        <div class="p2p-popover glass-surface" use:liquidGlass={{ radius: 16, tier: "panel" }} role="region" aria-label="P2P шифрование">
          <div class="p2p-pop-row">
            <span class="p2p-pop-status">
              {verified ? "P2P-ключ подтверждён" : paired ? "Сверьте отпечаток ключа" : "Ключ не обменян"}
            </span>
            <button type="button" class="p2p-pop-btn" disabled={p2pBusy} onclick={() => void sendP2pKeyOffer()}>
              Отправить ключ
            </button>
          </div>
          {#if paired && p2pFingerprint}
            <div class="p2p-pop-row">
              <code class="p2p-pop-fp" title="Сверьте код с собеседником по другому каналу">{p2pFingerprint}</code>
              {#if !verified}
                <button type="button" class="p2p-pop-btn" disabled={p2pBusy} onclick={() => void confirmP2pPeerKey()}>
                  Подтвердить
                </button>
              {/if}
            </div>
          {/if}
          <div class="p2p-pop-actions">
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !verified || !draft.trim()}
              onclick={() => void sendP2pSealed("ink")}
            >Невидимые чернила</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !verified || !draft.trim()}
              onclick={() => void sendP2pSealed("capsule", 60)}
            >Капсула 1м</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !verified || !draft.trim()}
              onclick={() => void sendP2pSealed("capsule", 3600)}
            >1ч</button>
            <button
              type="button"
              class="p2p-pop-btn"
              disabled={p2pBusy || !verified || !draft.trim()}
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
                { label: "Создать опрос", icon: "poll", action: () => (pollModalOpen = true) },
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
          multiple={!mediaReplacement}
          onchange={(event) => {
            const target = event.currentTarget as HTMLInputElement;
            if (mediaReplacement) pickMediaReplacement(target.files);
            else pick(target.files);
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
        <button type="button" class="attach composer-ai" aria-label="AI-редактура" title="AI-редактура"
          disabled={updater.editingPausedForInstall || !draft.trim()}
          onclick={() => { aiToolsOpen = true; }}><Icon name="sparkle" size={20} /></button>
        <ChatComposer bind:field={input} bind:value={draft} bind:composing={composerEditing.composerComposing}
          highlight={prefs.composerMarkdownHighlight} disabled={updater.editingPausedForInstall}
          oninput={() => { if (editing) editRevision++; announceTyping(); composerEditing.composerHasSelection = false; }}
          onselection={syncComposerSelection} onblur={handleComposerBlur} {onpaste} {onkeydown} oncontextmenu={composerMenu} />
      <button
        class="send"
        class:send-active={sendMode}
        use:squish={{ dragPull: true }}
        disabled={updater.editingPausedForInstall || (sendMode && (sending || p2pBusy || draft.trim().length === 0))}
        onclick={() => {
          if (updater.editingPausedForInstall) return;
          if (sendMode) void send();
          else if (updater.canStartVoiceRecording()) recording = true;
        }}
        oncontextmenu={(event) => {
          if (updater.editingPausedForInstall || !sendMode || editing || p2pBusy || draft.trim().length === 0) return;
          const sendItems: MenuItem[] = [
            { label: "AI-редактура…", icon: "edit", action: () => { aiToolsOpen = true; } },
            { label: "Форматированное сообщение…", icon: "edit", action: () => { richEditorOpen = true; } },
            { label: "Отправить без звука", icon: "bell-off", action: () => void send({ silent: true }) },
            {
              label: "Отложить отправку…",
              icon: "calendar-clock",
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
          sendItems.push({
            label: "Команды (Wiki / GitHub)",
            separator: true,
            icon: "search",
            action: () => {},
            submenu: [
              {
                label: "Поиск в Wikipedia…",
                icon: "search",
                action: () => {
                  const hint = extractWikiQueryHint(draft);
                  openLookupPrompt("wiki", hint, Boolean(hint));
                },
              },
              {
                label: "Проверить на GitHub…",
                icon: "code",
                action: () => {
                  const hint = extractGithubTargetHint(draft) ?? "";
                  openLookupPrompt("github", hint, Boolean(hint));
                },
              },
            ],
          });
          openMenu(event, sendItems, null, menuOwner);
        }}
        aria-label={sendMode ? "Отправить" : "Записать голосовое"}
        aria-keyshortcuts={sendMode ? (prefs.sendWithCtrlEnter ? "Control+Enter Meta+Enter" : "Enter") : undefined}
      >
        <span class="send-ico mic" class:hidden={sendMode} aria-hidden="true">
          <Icon name="mic" size={20} strokeWidth={1.9} filled />
        </span>
        <span class="send-ico plane" class:hidden={!sendMode} aria-hidden="true">
          <Icon name="send" size={20} strokeWidth={1.9} filled tone="solid" />
        </span>
      </button>
      </div>
    </footer>
    {/if}
  </div>

  {#if !masked && emojiOpen && EmojiPickerLazy.current}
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

<div class="chat-overlays-anchor"><div class="chat-overlays-portal" inert={masked} use:portalToOverlays {@attach masked ? mask.coverPortal : undefined}>
{#if photoPickerOpen && PhotoPickerModalLazy.current}
  {@const PhotoPickerModal = PhotoPickerModalLazy.current}
  <PhotoPickerModal
    onpick={(selected) => {
      photoPickerOpen = false;
      pick(selected);
    }}
    onbrowse={() => {
      photoPickerOpen = false;
      fileInput?.click();
    }}
    onclose={() => (photoPickerOpen = false)}
  />
{/if}

{#if mediaReplacement && SendFilesLazy.current}
  {@const SendFiles = SendFilesLazy.current}
  <SendFiles
    files={mediaReplacement.files}
    initialCaption={draft}
    initialSpoiler={mediaReplacement.target.mediaSpoiler ?? false}
    mode="replace"
    onsend={replaceMessageMedia}
    onadd={() => fileInput?.click()}
    onpick={pickMediaReplacement}
    onremove={(index) => {
      const rest = mediaReplacement?.files.filter((_, at) => at !== index) ?? [];
      if (mediaReplacement) mediaReplacement = { ...mediaReplacement, files: rest };
    }}
        onclose={() => { if (!replacingMedia) clearMediaReplacement(); }}
  />
{:else if picked && SendFilesLazy.current}
  {@const SendFiles = SendFilesLazy.current}
  <SendFiles
    files={picked}
    initialCaption={pickedCaption}
    initialItemSpoilers={pickedSpoilers}
    onsend={handleSendFiles}
    onadd={() => fileInput?.click()}
    onpick={pick}
    onremove={(index) => {
      const rest = (picked ?? []).filter((_, at) => at !== index);
      picked = rest.length > 0 ? rest : null;
      pickedSpoilers = pickedSpoilers.filter((_, at) => at !== index);
      if (!picked) pickedCaption = "";
    }}
    onclose={() => {
      picked = null;
      pickedCaption = "";
      pickedSpoilers = [];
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
      if (job) void sendFiles(job.files, job.caption, job.asPhoto, true, job.itemSpoilers);
    }}
    oncancel={() => {
      const job = pendingMediaConfirm;
      pendingMediaConfirm = null;
      if (job) {
        picked = job.files;
        pickedCaption = job.caption;
        pickedSpoilers = job.itemSpoilers;
      }
    }}
  />
{/if}

{#if adminConfirm}
  <Confirm
    title={adminConfirm.kind === "kick"
      ? `Исключить ${adminConfirm.label}?`
      : adminConfirm.kind === "ban"
        ? `Забанить ${adminConfirm.label}?`
        : `Удалить все сообщения ${adminConfirm.label}?`}
    text={adminConfirm.kind === "kick"
      ? "Участник будет удалён из группы, но сможет присоединиться снова по приглашению."
      : adminConfirm.kind === "ban"
        ? "Участник будет навсегда исключён и заблокирован в группе."
        : "Все сообщения этого участника в супергруппе будут удалены без возможности отмены."}
    confirmLabel={adminConfirm.kind === "kick" ? "Исключить" : adminConfirm.kind === "ban" ? "Забанить" : "Удалить"}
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
  <MessageInfoModal
    info={messageInfo}
    slot={accountSlot}
    {peerId}
    dialogKind={dialog.kind}
    presence={dialog.kind === "user" ? dialog.presence : undefined}
    {now}
    readOutboxMax={Math.max(dialog.readOutbox, readBox)}
    deletedAtLabel={DELETED_AT_LABEL}
    resolvePeerTitle={(id) => peerProfile(id).title}
    onclose={closeMessageInfo}
    oncopy={(text, toast, event) => {
      const anchor = event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : undefined;
      void copyToClipboard(text, toast, anchor);
    }}
    onloadmorereactions={() => void loadMoreMessageReactions()}
    ontoggletech={() => void toggleTechDetails()}
    oncopyjson={(e) => void copyMessageInfoJson(e)}
  />
{/if}

{#if composerEditing.linkModal}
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
        composerEditing.linkModal = null;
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
            composerEditing.linkModal = null;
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
            value={composerEditing.linkModal.text}
            oninput={(event) => {
              if (composerEditing.linkModal) composerEditing.linkModal.text = event.currentTarget.value;
            }}
            placeholder="Текст ссылки"
          />
        </label>
        <label class="link-modal-field">
          <span>URL</span>
          <input
            bind:this={composerEditing.linkUrlInput}
            type="text"
            value={composerEditing.linkModal.url}
            oninput={(event) => {
              if (composerEditing.linkModal) {
                composerEditing.linkModal.url = event.currentTarget.value;
                composerEditing.linkModal.error = "";
              }
            }}
            placeholder="https://example.com"
          />
        </label>
        {#if composerEditing.linkModal.error}
          <p class="link-modal-error" role="alert">{composerEditing.linkModal.error}</p>
        {/if}
        <div class="link-modal-actions">
          <button
            type="button"
            class="ghost"
            onclick={() => {
              composerEditing.linkModal = null;
              input?.focus();
            }}
          >Отмена</button>
          <button type="submit" class="link-modal-submit">Добавить</button>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if aiToolsOpen && !masked}
  {#key `${accountSlot}:${peerId}:${editing?.id ?? 0}`}
  <AiTextTools slot={accountSlot} text={draft} enabled={appSettings?.aiComposeEnabled ?? false} provider={appSettings?.llmProvider ?? ""}
    onclose={() => { aiToolsOpen = false; }}
    onapply={(result, original) => {
      if (!jobLive(mountJob) || masked || draft !== original) return;
      const changed = toMarkup(result.text, result.entities);
      if (changed.length > 4096) { showToast("Вариант длиннее 4096 символов", "error"); return; }
      if (!applyEdit(replacement({ start: 0, end: draft.length }, changed))) return;
      aiToolsOpen = false;
      input?.focus();
    }} />
  {/key}
{/if}

{#if richEditorOpen && RichEditorModalLazy.current}
  {@const RichEditorModal = RichEditorModalLazy.current}
  <RichEditorModal
    initial={draft}
    onchange={(value) => { if (jobLive(mountJob)) draft = value; }}
    onsend={sendRichDraft}
    onclose={() => {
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

{#if !masked && savedSourcesOpen && SavedSourcesPanelLazy.current}
  {@const SavedSourcesPanel = SavedSourcesPanelLazy.current}
  <SavedSourcesPanel
    slot={accountSlot}
    loadPage={(cursor, tag) => api.savedSourcesPage(cursor, tag, accountSlot)}
    onselectsource={(item) => {
      savedSourcesOpen = false;
      void revealMessage(item.topMessageId);
    }}
    onclose={() => { savedSourcesOpen = false; }}
  />
{/if}

{#if !masked && scheduledQueueOpen && ScheduledQueueModalLazy.current}
  {@const ScheduledQueueModal = ScheduledQueueModalLazy.current}
  <ScheduledQueueModal
    slot={accountSlot}
    {peerId}
    loadQueue={() => api.listScheduledMessages(peerId, accountSlot)}
    onsendnow={async (id) => {
      await api.sendScheduledNow(peerId, [id], accountSlot);
    }}
    onreschedule={(id, scheduleDate) => api.rescheduleMessage(peerId, id, scheduleDate, accountSlot)}
    ondelete={async (id) => {
      await api.deleteScheduledMessages(peerId, [id], accountSlot);
    }}
    onclose={() => { scheduledQueueOpen = false; }}
  />
{/if}

{#if !masked && pdfViewer && LocalPdfViewerModalLazy.current}
  {@const PdfModal = LocalPdfViewerModalLazy.current}
  {@const activePdf = pdfViewer}
  <PdfModal
    bytes={activePdf.bytes}
    fileName={activePdf.fileName}
    onsavecopy={activePdf.message.exportProtected ? undefined : () => void save(activePdf.message)}
    onclose={() => { pdfViewer = null; }}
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
    onclose={() => {
      releaseViewerFlight();
      viewer = null;
    }}
    onsave={() => viewer && save(viewer.message)}
    onprev={() => viewerIndex > 0 && view(viewerMedia[viewerIndex - 1], "")}
    onnext={() => viewerIndex >= 0 && viewerIndex < viewerMedia.length - 1 && view(viewerMedia[viewerIndex + 1], "")}
    oncontextmenu={viewerMenu}
    onroundplaying={(message) => {
      if (viewer?.message === message) markVoicePlaying(message);
    }}
    onvideofallback={() => {
      const cur = viewer;
      if (!cur || !cur.video) return;
      if (!cur.src.startsWith("http://oximedia.localhost/") && !cur.src.startsWith("oximedia://")) return;
      const targetMsg = cur.message;
      failedStreamKeys.add(`${accountSlot}:${targetMsg.peerId}:${targetMsg.id}`);
      const loadingState: Viewer = { ...cur, src: "", loading: true, error: "" };
      viewer = loadingState;
      const prevFlight = viewerFlight;
      const flight = acquireMessageFileUrl(
        targetMsg.peerId,
        targetMsg.id,
        (bytes) => {
          if (viewer === loadingState) viewerBytes = bytes;
        },
        accountSlot,
      );
      viewerFlight = { peer: targetMsg.peerId, id: targetMsg.id, release: flight.release };
      prevFlight?.release();
      flight.promise.then(
        (src) => {
          if (viewer === loadingState) viewer = { ...loadingState, src, loading: false };
        },
        (err) => {
          if (viewer === loadingState) {
            viewer = { ...loadingState, loading: false, error: describeError(err) };
          }
        },
      );
    }}
  />
{/if}

{#if instantViewUrl && InstantViewModalLazy.current}
  {@const InstantViewModal = InstantViewModalLazy.current}
  <InstantViewModal
    url={instantViewUrl}
    slot={accountSlot}
    onclose={() => (instantViewUrl = null)}
    onlink={openLink}
    onmention={(username) => {
      instantViewUrl = null;
      onopenchat({ username });
    }}
    onmentionid={(id) => {
      instantViewUrl = null;
      onopenchat({ id });
    }}
  />
{/if}

{#if commentsPost && CommentsPanelLazy.current}
  {@const post = commentsPost}
  {@const threadSlot = accountSlot}
  {@const threadPeer = peerId}
  {@const CommentsPanel = CommentsPanelLazy.current}
  <CommentsPanel
    {post}
    hideBlockedMessages={Boolean(appSettings?.hideBlockedMessages)}
    hideBlockedReplies={Boolean(appSettings?.hideBlockedReplies)}
    blockedPeers={blockedPeersFor(threadSlot)}
    loadThread={async () => {
      const job = mountJob;
      const generation = discussionGeneration;
      const postId = post.id;
      const current = () => currentThread(job, generation, postId);
      if (!current()) throw new Error("Чат переключён");
      const info = await api.getDiscussionMessage(threadPeer, postId, threadSlot);
      if (!current()) throw new Error("Чат переключён");
      const page = await api.getReplies(info.discussionPeerId, info.topMsgId, null, 30, threadSlot);
      if (!current()) throw new Error("Чат переключён");
      return {
        discussionPeerId: info.discussionPeerId,
        topMsgId: info.topMsgId,
        rows: page.rows,
        total: page.total,
        nextOffsetId: page.nextOffsetId,
        hasMore: page.hasMore,
      };
    }}
    loadMore={async (discussionPeerId, topMsgId, beforeId) => {
      const job = mountJob;
      const generation = discussionGeneration;
      const postId = post.id;
      if (!currentThread(job, generation, postId)) throw new Error("Чат переключён");
      const page = await api.getReplies(discussionPeerId, topMsgId, beforeId, 30, threadSlot);
      if (!currentThread(job, generation, postId)) throw new Error("Чат переключён");
      return page;
    }}
    sendComment={async (discussionPeerId, topMsgId, text, replyToId) => {
      const job = mountJob;
      const generation = discussionGeneration;
      const postId = post.id;
      if (!currentThread(job, generation, postId)) throw new Error("Чат переключён");
      const previousCount = messageById(postId)?.repliesCount ?? post.repliesCount ?? 0;
      let cleaned = cleanOutgoingText(text);
      if (typeof cleaned !== "string") cleaned = await cleaned;
      if (!currentThread(job, generation, postId)) throw new Error("Чат переключён");
      if (!cleaned.trim()) throw new Error("Введите текст комментария");
      const sent = await api.sendMessage(discussionPeerId, cleaned, replyToId ?? topMsgId, threadSlot);
      if (!jobLive(job) || dialog.id !== threadPeer || slot !== threadSlot) throw new Error("Чат переключён");
      // A live counter update can precede the acknowledgement. Only raise
      // the known floor, never increment an already refreshed counter twice.
      const liveCount = messageById(postId)?.repliesCount ?? 0;
      const count = Math.max(previousCount + 1, liveCount);
      if (count > liveCount) patchMessage(postId, { repliesCount: count });
      if (commentsPost?.id === postId && generation === discussionGeneration) {
        commentsPost = { ...commentsPost, repliesCount: count };
      }
      return sent;
    }}
    onclose={() => openDiscussion(null)}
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
        {#each describeLinkReasons(decision.reasons) as reason, i (i)}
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
                {#each describeLinkReasons(entry.decision.reasons) as reason, i (i)}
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
</div></div>

<style>
  .chat-overlays-anchor,
  .chat-overlays-portal {
    display: contents;
  }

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

  .inline-kb-wrap {
    display: flex;
    justify-content: flex-start;
    width: 100%;
    max-width: var(--bubble-limit);
  }

  .inline-kb-wrap.out {
    justify-content: flex-end;
  }

  .chat.wide-channel .inline-kb-wrap {
    max-width: var(--channel-limit);
  }

  :global(.msg-bubble-col):has(> .message.media) .inline-kb-wrap {
    max-width: var(--media-limit);
  }

  .chat.wide-channel :global(.msg-bubble-col):has(> .message.media) .inline-kb-wrap {
    max-width: var(--channel-limit);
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

  /* Whisper-soft edge scrim on realistic HQ glass so scrolling messages & wallpaper refract clearly. */
  @media (prefers-reduced-transparency: no-preference) and (forced-colors: none) {
    :global(:root[data-hq="true"][data-glass="realistic"]:not([data-eco="true"])) .chat {
      --chat-fade-strength: calc(0.32 * (1 - var(--glass-transparency, 0.65)));
      --chat-bar-blur: var(--glass-blur);
      --chat-bar-tint: clamp(0.24, calc(var(--glass-surface-alpha, 0.34) * 0.78), 0.60);
    }

    :global(:root[data-theme="light"][data-hq="true"][data-glass="realistic"]:not([data-eco="true"])) .chat {
      --chat-bar-tint: clamp(0.42, calc(var(--glass-surface-alpha, 0.50) * 0.84), 0.78);
    }
  }

  .chat-top-chrome::before,
  .chat-bottom-chrome::before {
    opacity: var(--chat-fade-strength, 1);
  }

  .chat-top-chrome::before {
    content: "";
    position: absolute;
    inset: 0 0 -40px 0;
    z-index: -1;
    pointer-events: none;
    background: linear-gradient(
      to bottom,
      color-mix(in srgb, var(--bg) 90%, transparent) 0%,
      color-mix(in srgb, var(--bg) 60%, transparent) 60%,
      transparent 100%
    );
  }

  :global(:root[data-theme="light"]) .chat-top-chrome::before {
    background: linear-gradient(
      to bottom,
      color-mix(in srgb, var(--bg) 94%, transparent) 0%,
      color-mix(in srgb, var(--bg) 66%, transparent) 60%,
      transparent 100%
    );
  }

  .chat-top-chrome > .chat-header-slot,
  .chat-top-chrome > .pinned,
  .chat-top-chrome > :global(.pins-drawer),
  .chat-top-chrome > .pins-drawer-alert,
  .chat-top-chrome > .reveal-state,
  .chat-top-chrome > .audio-mini-player {
    pointer-events: auto;
    width: 100%;
    max-width: 820px;
  }

  .pins-drawer-error-card,
  .pins-drawer-alert {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    padding: 10px var(--space-3, 12px);
    border-radius: var(--radius-md, 14px);
    border: 1px solid color-mix(in srgb, var(--danger) 30%, var(--hairline));
    font-size: var(--fs-sm);
  }

  .pins-drawer-error-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    width: 100%;
  }

  .pins-drawer-error-text {
    flex: 1 1 180px;
    min-width: 0;
    color: var(--danger);
    overflow-wrap: anywhere;
  }

  .pins-retry-btn {
    flex: none;
    padding: 4px 10px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-control, 10px);
    background: var(--field-bg);
    color: var(--text);
    font-size: var(--fs-xs);
    font-weight: 500;
    cursor: pointer;
  }

  .pins-retry-btn:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--field-border));
  }

  .pins-retry-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .chat-header-slot {
    position: relative;
    container: chat-header / inline-size;
  }

  .chat-header-slot > .chat-search-wrap {
    position: relative;
    pointer-events: auto;
    width: 100%;
    max-width: 820px;
    margin-inline: auto;
  }


  .audio-mini-player {
    container: audio-mini / inline-size;
    position: relative;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-radius: 999px;
    background-color: var(--glass-bg);
    animation: chat-surface-in var(--dur-reveal, 180ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    color: var(--text);
  }

  .audio-mini-player > :not(.amp-wave-bg) {
    position: relative;
    z-index: 1;
  }

  .amp-wave-bg {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(
      90deg,
      color-mix(in srgb, var(--accent) 22%, transparent) 0%,
      color-mix(in srgb, var(--accent) 26%, transparent) 96%,
      transparent 100%
    );
    transform-origin: left center;
    transition: transform 120ms linear;
  }

  :global(:root[data-eco="true"]) .amp-wave-bg,
  :global(:root[data-reduced-motion="true"]) .amp-wave-bg,
  :global(:root[data-bg-idle="true"]) .amp-wave-bg {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .amp-wave-bg {
      transition: none;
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

  .amp-main {
    flex: 1;
    min-width: 0;
    display: flex;
    gap: 8px;
    align-items: center;
    container: audio-main / inline-size;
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
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .amp-lyric {
    max-width: 100%;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--accent);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .pdf-open-btn {
    align-self: flex-start;
    margin-top: 2px;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .amp-track {
    position: relative;
    flex: 1.2;
    min-width: 72px;
    max-width: 220px;
    height: 24px;
    display: flex;
    align-items: center;
  }

  .amp-progress {
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 38%, transparent);
  }

  .amp-progress > span {
    position: relative;
    display: block;
    height: 100%;
    background: var(--accent);
    border-radius: inherit;
  }

  .amp-seek,
  .voice-seek {
    position: absolute;
    inset: 0;
    width: 100%;
    min-width: 0;
    height: 100%;
    margin: 0;
    padding: 0;
    appearance: none;
    touch-action: pan-y;
    opacity: 0;
    cursor: pointer;
  }

  /* Match the painted progress endpoint, including both ends on short tracks. */
  :is(.amp-seek, .voice-seek)::-webkit-slider-thumb {
    appearance: none;
    width: 2px;
    height: 24px;
  }
  :is(.amp-seek, .voice-seek)::-moz-range-thumb {
    width: 2px;
    height: 24px;
    border: 0;
  }
  :is(.amp-seek, .voice-seek):disabled {
    cursor: not-allowed;
  }
  .amp-track:has(:focus-visible) .amp-progress,
  .voice-track:has(:focus-visible)::before {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 4px;
  }
  .amp-track:has(.amp-seek:enabled:is(:hover, :active, :focus-visible)) .amp-progress > span::after,
  .voice-track:has(.voice-seek:enabled:is(:hover, :active, :focus-visible)) .voice-fill::after {
    content: "";
    position: absolute;
    right: -4px;
    top: 50%;
    transform: translateY(-50%);
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 1px var(--bg);
    pointer-events: none;
  }
  @media (forced-colors: active) {
    :is(.amp-seek, .voice-seek) {
      appearance: auto;
      opacity: 1;
    }
    :is(.amp-seek, .voice-seek)::-webkit-slider-thumb {
      appearance: auto;
      width: auto;
      height: auto;
    }
  }

  .amp-speed {
    flex: none;
    min-width: 28px;
    min-height: 28px;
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

  /* Keep a real seek target and a single time line beside the buttons. */
  @container audio-mini (width < 480px) {
    .amp-main {
      flex-direction: column;
      gap: 0;
    }
    .amp-label {
      width: 100%;
      padding-block: 0;
    }
    .amp-track {
      flex: none;
      width: calc(100% - 8px);
      min-width: 0;
      max-width: none;
    }
    .amp-speed {
      font-size: min(calc(11.5px * var(--text-scale, var(--scale, 1))), 5.8cqi);
      padding-inline: 5px;
    }
  }

  @container audio-main (width < 220px) {
    .amp-time {
      font-size: min(calc(11px * var(--text-scale, var(--scale, 1))), max(11px, 11cqi));
    }
    .amp-title {
      font-size: min(calc(12.5px * var(--text-scale, var(--scale, 1))), max(13px, 14cqi));
    }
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

  header.hidden.search-replacing {
    display: none;
  }

  .select-bar {
    position: relative;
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
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
  }

  .sb-count {
    flex: 1;
    min-width: max-content;
    font-variant-numeric: tabular-nums;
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

  .message.deleted {
    box-shadow: inset 3px 0 0 color-mix(in srgb, var(--danger) 70%, transparent);
  }

  .sticker.deleted {
    opacity: 0.72;
  }

  :global(.deleted-chip) {
    display: inline-flex;
    align-items: center;
    margin-right: 5px;
    color: var(--danger);
    vertical-align: -2px;
  }

  /* TTL chip: tinted accent so it reads differently from the grey "удалено". */
  :global(.ephemeral-chip) {
    white-space: normal;
    overflow-wrap: anywhere;
    padding: 1px 5px;
    border-radius: 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.1;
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
    animation: chat-header-enter var(--dur-reveal) var(--ease-out-expo) backwards;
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
      var(--peer-tint, var(--accent)) 11%,
      rgb(var(--glass-rgb, 16 22 34) / var(--chat-header-surface-alpha, var(--glass-surface-alpha, 0.36)))
    );
  }

  :global(:root[data-theme="light"]) .chat.peer-tinted .composer-pill.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .header-peer-slot.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted header:not(.ios-capsule).glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .pinned.glass-surface,
  :global(:root[data-theme="light"]) .chat.peer-tinted .audio-mini-player.glass-surface {
    background-color: color-mix(
      in srgb,
      var(--peer-tint, var(--accent)) 14%,
      rgb(var(--glass-rgb, 255 255 255) / var(--chat-header-surface-alpha, var(--glass-surface-alpha, 0.62)))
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
    animation-duration: 0s;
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
  header.ios-capsule .header-peer-slot.glass-surface,
  header.ios-capsule .header-actions-slot.glass-surface,
  header.ios-capsule .header-unread-pill.glass-surface,
  .select-bar.glass-surface,
  .chat-search.glass-surface,
  .pinned.glass-surface,
  .audio-mini-player.glass-surface,
  .composer-pill.glass-surface {
    --chat-header-surface-alpha: var(--chat-bar-tint, clamp(0.54, calc(var(--glass-surface-alpha, 0.38) * 0.62 + 0.40), 0.98));
    background-color: rgb(
      var(--glass-rgb, 18 23 33) / var(--chat-header-surface-alpha)
    );
    -webkit-backdrop-filter: var(--lg-filter, var(--chat-bar-blur, var(--glass-panel-blur, var(--glass-blur))));
    backdrop-filter: var(--lg-filter, var(--chat-bar-blur, var(--glass-panel-blur, var(--glass-blur))));
  }

  :global(:root[data-theme="light"]) header:not(.ios-capsule).glass-surface,
  :global(:root[data-theme="light"]) header.ios-capsule .header-peer-slot.glass-surface,
  :global(:root[data-theme="light"]) header.ios-capsule .header-actions-slot.glass-surface,
  :global(:root[data-theme="light"]) header.ios-capsule .header-unread-pill.glass-surface,
  :global(:root[data-theme="light"]) .select-bar.glass-surface,
  :global(:root[data-theme="light"]) .chat-search.glass-surface,
  :global(:root[data-theme="light"]) .pinned.glass-surface,
  :global(:root[data-theme="light"]) .audio-mini-player.glass-surface,
  :global(:root[data-theme="light"]) .composer-pill.glass-surface {
    --chat-header-surface-alpha: var(--chat-bar-tint, clamp(0.66, calc(var(--glass-surface-alpha, 0.56) * 0.56 + 0.46), 0.99));
    background-color: rgb(
      var(--glass-rgb, 250 252 255) / var(--chat-header-surface-alpha)
    );
  }

  /* Subtle dark-mode legibility anchor when bright media scrolls under translucent chrome. */
  :global(:root:not([data-theme="light"])[data-glass="realistic"][data-hq="true"]:not([data-eco="true"])) :is(header, .pinned) :is(.title, .status, .pin-title, .pin-text) {
    text-shadow: 0 0.5px 1px rgb(0 0 0 / 22%);
  }

  header.ios-capsule .header-peer-slot:has(.peer:hover),
  header.ios-capsule .header-peer-slot:has(.peer:focus-visible),
  header:not(.ios-capsule).glass-surface:has(.peer:hover),
  header:not(.ios-capsule).glass-surface:has(.peer:focus-visible) {
    box-shadow:
      0 0 0 0.5px color-mix(in srgb, var(--accent) 32%, var(--glass-outer-stroke, rgb(0 0 0 / 46%))),
      0 2px 6px rgb(0 0 0 / 22%),
      0 10px 26px -8px rgb(0 0 0 / 38%),
      inset 0 1px 0 rgb(255 255 255 / 16%);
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
    border-color: color-mix(in srgb, var(--text) 12%, transparent);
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

  /* Keep the virtual rows and composer mounted so their heights, position
     and draft survive a screen-share toggle. No transition on private data. */
  .masked-notice {
    position: absolute;
    inset: var(--chat-top-inset) 8px var(--chat-bottom-inset);
    display: grid;
    gap: 9px;
    place-items: center;
    place-content: center;
    overflow: hidden;
    text-align: center;
    color: var(--text);
    pointer-events: none;
    font-weight: 600;
  }
  .masked .header-actions-slot { display: none; }
  .masked .pinned,
  .masked .scroll-area,
  .masked .chat-bottom-chrome > :global(:not(.undo-bar, .recorder)),
  .chat-overlays-portal[inert] {
    visibility: hidden !important;
    pointer-events: none !important;
  }
  .masked .scroll-area :global(*),
  .masked .pinned :global(*),
  .masked .chat-bottom-chrome > :global(:not(.undo-bar, .recorder) *),
  .chat-overlays-portal[inert] :global(*) {
    visibility: hidden !important;
    transition: none !important;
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
    /* The 28px slider sits 6px from the edge, outside the message column. */
    padding-right: 44px;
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
    color: var(--text);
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

  .day .day-btn > span {
    max-width: 100%;
  }

  .day span {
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

  :global(:root[data-theme="light"]) .day span {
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
      opacity: 0;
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
    contain: layout style;
    transition: background-color 200ms ease;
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

  :global(.msg-bubble-col[data-arrival]) {
    transform-origin: bottom left;
    animation: msg-silk-in calc(230ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  :global(.msg-bubble-col.out[data-arrival]) {
    transform-origin: bottom right;
    --arrival-rise: 10px;
  }

  /* The bottom pin also emits scroll events. Don't freeze a bubble halfway
     through its only entrance when the scroll pause preference is on. */
  .messages:global([data-scrolling="1"]) :global(.msg-bubble-col[data-arrival]) {
    animation-play-state: running !important;
  }

  @keyframes msg-silk-in {
    from { opacity: 0.52; transform: translateY(var(--arrival-rise, 6px)) scale(0.986); }
    to { opacity: 1; transform: none; }
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) :global(.msg-bubble-col[data-arrival]),
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"]) .message.flash)::after {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.msg-bubble-col[data-arrival]),
    :global(.message.flash)::after {
      animation: none !important;
    }
  }

  .row.selected .message {
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 52%, transparent);
  }

  .row.selected .message.out:not(.round-bubble) {
    box-shadow:
      inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 52%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 18%);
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
    animation: row-check-fade-in calc(120ms * var(--anim-speed-scale, 1)) ease-out both;
    transition:
      background-color calc(150ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease-out),
      border-color calc(150ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease-out),
      color calc(150ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease-out);
  }

  .row-check:hover {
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
  }

  .row-check :global(.ox-icon) {
    opacity: 0;
    transition: opacity calc(120ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .row-check.on :global(.ox-icon) {
    opacity: 1;
  }

  @keyframes row-check-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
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
    max-width: var(--bubble-limit);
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
    max-width: var(--channel-limit);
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

  .message.round-bubble :global(.reaction),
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

  .msg-in-wrap > :global(.msg-bubble-col) {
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

  .message:has(.spam-badge) {
    overflow: visible;
    margin-bottom: 16px;
  }

  .sticker:has(.spam-badge) {
    margin-bottom: 0;
  }

  .spam-badge {
    position: absolute;
    right: -4px;
    bottom: -11px;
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    min-height: 28px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--hover-quiet);
    color: var(--text);
    box-shadow: inset 0 1px rgb(255 255 255 / 10%);
    cursor: pointer;
  }

  :global(:root[data-theme="light"]) .transcript-btn:not(.corner) {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  .transcript-btn:not(:disabled):hover,
  .transcript-btn.on {
    border-color: color-mix(in srgb, currentColor 45%, transparent);
  }

  .transcript-btn:focus-visible,
  .cs-filter:has(select:focus-visible),
  .pin-all:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .transcript-btn:disabled {
    cursor: wait;
  }

  .file .transcript-btn:focus-visible {
    outline-offset: -2px;
  }

  .transcript-btn.corner {
    position: absolute;
    left: 8px;
    bottom: 8px;
    z-index: 2;
    background: rgb(12 17 26 / 72%);
    border-color: rgb(255 255 255 / 22%);
    color: #fff;
  }

  .transcript-btn.corner.on,
  .transcript-btn.corner:not(:disabled):hover {
    background: rgb(12 17 26 / 90%);
    border-color: rgb(255 255 255 / 55%);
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
    padding: 0;
    border: 0;
    background: transparent;
    text-align: start;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--sender-dark, var(--accent));
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  @media (hover: hover) {
    .sender:hover:not(:disabled) { text-decoration: underline; }
  }

  :global(:root[data-theme="light"]) .sender {
    color: var(--sender-light, var(--accent));
  }

  /* Forward header: who the message came from, and (when the toggle is on)
     the original date — today shows the time only, like the dialog list. */
  .fwd {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 100%;
    min-width: 0;
    color: var(--link);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .fwd-label {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .fwd-copy-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: currentColor;
    opacity: 0.6;
    cursor: pointer;
    transition: opacity 140ms ease, background-color 140ms ease;
  }

  .fwd-copy-btn:hover,
  .fwd-copy-btn:focus-visible {
    opacity: 1;
    background: color-mix(in srgb, currentColor 14%, transparent);
  }

  .fwd-copy-btn:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 1px;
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
    display: inline-flex;
    align-items: center;
    gap: 5px;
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
    border: none;
    border-left: 3px solid color-mix(in srgb, var(--accent) 45%, transparent);
    border-radius: 6px 10px 10px 6px;
    background: color-mix(in srgb, var(--text) 7%, transparent);
    box-shadow: none;
    color: var(--text);
    font-weight: 500;
    text-align: left;
    overflow-wrap: anywhere;
    transition: background-color 140ms ease, border-left-color 140ms ease;
  }

  .poll-answer:not(.static):hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    border-left-color: color-mix(in srgb, var(--accent) 65%, transparent);
  }

  :global(:root[data-theme="light"]) .poll-answer:not(.static) {
    background: color-mix(in srgb, var(--text) 6%, transparent);
    border-left-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }

  :global(:root[data-theme="light"]) .poll-answer:not(.static):hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    border-left-color: color-mix(in srgb, var(--accent) 72%, transparent);
  }

  .message.out .poll-answer:not(.static) {
    border-left-color: color-mix(in srgb, var(--text) 55%, transparent);
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }

  .message.out .poll-answer:not(.static):hover {
    background: color-mix(in srgb, var(--text) 16%, transparent);
    border-left-color: var(--text);
  }

  :global(:root[data-theme="light"]) .message.out .poll-answer:not(.static) {
    border-left-color: rgb(7 28 48 / 65%);
    background: rgb(255 255 255 / 22%);
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out .poll-answer:not(.static):hover {
    background: rgb(255 255 255 / 32%);
    border-left-color: #071c30;
  }

  .poll-answer.picked {
    outline: 2px solid var(--accent);
    border-left-color: var(--accent);
  }

  .message.out .poll-answer.picked {
    outline-color: var(--text);
    border-left-color: var(--text);
  }

  :global(:root[data-theme="light"]) .message.out .poll-answer.picked {
    outline-color: #071c30;
    border-left-color: #071c30;
  }

  .poll-answer.static {
    padding: 0;
    border: none;
    background: transparent;
    box-shadow: none;
    font-weight: 400;
  }

  .poll-answer.static.picked {
    padding: 5px 9px 5px 7px;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-left: 3px solid color-mix(in srgb, var(--accent) 55%, transparent);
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
    max-width: var(--media-limit);
  }

  .message.media:not(.media-only) {
    width: fit-content;
    min-width: min(260px, 100%);
    max-width: var(--media-limit);
  }

  .message.media .body {
    overflow-wrap: break-word;
    word-break: normal;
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

  .sticker :global(.reaction) {
    background: var(--glass-bg-elevated);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text);
  }

  .sticker-meta {
    padding: 2px 6px;
    border-radius: 999px;
    background: rgb(14 20 30 / 84%);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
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

  :global(:root[data-theme="light"]) .sticker-meta :global(.ticks.read) {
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

  .file-icon:is([data-save-state="saving"], [data-save-state="saved"]) {
    background: color-mix(in srgb, var(--text) 10%, var(--glass-panel-solid));
    box-shadow: inset 0 1px var(--contour-top);
    border: 1px solid var(--contour-edge);
    color: var(--text);
  }

  .file-icon[data-save-state="saved"]:hover {
    border-color: color-mix(in srgb, var(--text) 40%, var(--contour-edge));
  }

  .file-save-progress {
    display: block;
    width: 100%;
    max-width: 168px;
    height: 3px;
    margin-top: 4px;
  }

  .file-icon:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .file-icon:global([data-save-complete]) :global(.file-saved-mark) {
    transform-origin: var(--glyph-origin, center);
    animation: icon-state-in calc(var(--glyph-duration, 240ms) * var(--anim-speed-scale, 1)) ease-out both;
  }

  @keyframes icon-state-in {
    from { opacity: var(--glyph-opacity, .72); transform: var(--glyph-enter, translateY(2px) scale(.84)); }
    43% { opacity: 1; transform: var(--glyph-accent, translateY(-.35px) scale(1.06)); }
    76% { opacity: 1; transform: var(--glyph-settle, scale(.99)); }
    to { opacity: 1; transform: none; }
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
    flex: 1 1 8em;
    width: 8em;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .voice-track {
    position: relative;
    height: 24px;
  }
  .voice-track::before,
  .voice-fill {
    position: absolute;
    inset: 10px 0;
    border-radius: 2px;
    background: var(--accent);
  }
  .voice-track::before {
    content: "";
    background: color-mix(in srgb, var(--text-dim) 38%, transparent);
  }
  .voice-time {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }

  .voice-stamp {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }

  @container chat-row (max-width: calc(126px + 4.5em)) {
    .file:has(> .voice-main) {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 4px 8px;
    }
    .voice-main { display: contents; }
    .voice-stamp { grid-column: 1 / -1; grid-row: 2; }
    .file:has(> .voice-main):not(:has(> .transcript-btn)) .voice-track { grid-column: 2 / -1; }
    .file:not(:has(> .voice-main)) { gap: 6px; }
    .file-icon { width: 34px; height: 34px; }
  }

  .voice-wave {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 1.25px;
    width: 15px;
    height: 14px;
    flex: none;
    color: var(--text-dim);
  }

  .voice-wave > span {
    width: 1.4px;
    height: 4px;
    border-radius: 2px;
    background: currentColor;
  }

  .voice-wave > span:nth-child(2),
  .voice-wave > span:nth-child(4) { height: 6px; }
  .voice-wave > span:nth-child(3) { height: 9px; }
  .voice-wave[data-playing="true"] { color: var(--accent); }
  .voice-wave[data-playing="true"] > span {
    animation: voice-wave-pulse 720ms ease-in-out var(--voice-delay, 0ms) infinite alternate;
  }
  .voice-wave > span:nth-child(2) { --voice-delay: -240ms; }
  .voice-wave > span:nth-child(3) { --voice-delay: -470ms; }
  .voice-wave > span:nth-child(4) { --voice-delay: -90ms; }
  .voice-wave > span:nth-child(5) { --voice-delay: -350ms; }

  @keyframes voice-wave-pulse {
    from { transform: scaleY(.65); }
    to { transform: scaleY(1.38); }
  }

  :global(:root[data-eco="true"]) .voice-wave[data-playing="true"] > span,
  :global(:root[data-hq="false"]) .voice-wave[data-playing="true"] > span,
  :global(:root[data-reduced-motion="true"]) .voice-wave[data-playing="true"] > span,
  :global(:root[data-bg-idle="true"]) .voice-wave[data-playing="true"] > span {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .voice-wave[data-playing="true"] > span { animation: none; }
  }

  :global(:root[data-theme="light"]) .message.out .voice-time,
  :global(:root[data-theme="light"]) .message.out .muted-kind {
    color: #092540;
  }

  .file-body {
    flex: 1;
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
  :global(:root[data-theme="light"]) .message.out :global(.reaction.mine) {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out:not(.media-only) :global(.ticks.read) {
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

  :global(:root[data-theme="light"]) .message.out.media-only:not(.round-bubble) .foot :global(.ticks.read) {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.round-bubble .foot :global(.ticks.read) {
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .message.out .file-size {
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
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 5px 10px;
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
    min-width: 0;
    max-width: 100%;
    flex-wrap: wrap;
    gap: 4px;
  }

  .message:has(:global(.reaction.burst)) { overflow: visible; }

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
    gap: 4px;
    max-width: 210px;
    min-width: 0;
    flex-shrink: 1;
    margin-top: 0;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 24%, var(--contour-edge));
    background: color-mix(in srgb, var(--accent) 9%, rgb(var(--glass-rgb, 16 22 34) / 36%));
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 520;
    line-height: 1.25;
    cursor: pointer;
    overflow: hidden;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  span.looker-pill {
    cursor: default;
  }

  .looker-pill-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  button.looker-pill:hover {
    background: color-mix(in srgb, var(--accent) 18%, rgb(var(--glass-rgb, 16 22 34) / 52%));
    border-color: color-mix(in srgb, var(--accent) 48%, var(--contour-edge));
  }

  :global(:root[data-theme="light"]) .looker-pill {
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 78%));
    color: var(--accent);
  }

  .meta {
    align-self: flex-end;
    min-width: 0;
    max-width: 100%;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    white-space: nowrap;
    user-select: none;
  }

  .meta:has(:global(.read-sub)) {
    display: inline-flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 2px;
    line-height: 1.05;
  }

  .body > .meta {
    float: right;
    max-width: calc(100% - 10px);
    margin: 7px 0 -3px 10px;
  }

  /* The badge is the second way into the revisions panel (the context menu
     stays): "изменено" used to be dead text. The global button chrome is
     reset so the badge reads as text and the meta line does not shift. */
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
    right: 18px;
    bottom: calc(14px + var(--chat-bottom-inset, 0px));
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    color: var(--text);
    overflow: visible;
    z-index: 9;
    cursor: pointer;
    animation: orb-pop-in 160ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
  }

  .to-reactions.with-bottom {
    bottom: calc(66px + var(--chat-bottom-inset, 0px));
  }

  .to-reactions:hover {
    background-color: color-mix(in srgb, var(--accent) 14%, rgb(var(--glass-rgb, 18 23 33) / var(--glass-effective-alpha, 0.5)));
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--accent) 36%, var(--contour-edge)),
      0 6px 18px -6px rgb(0 0 0 / 34%);
  }

  .to-reactions:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .to-reactions .badge {
    font-variant-numeric: tabular-nums;
    line-height: 1.4;
  }

  .to-bottom {
    position: absolute;
    right: 18px;
    bottom: calc(14px + var(--chat-bottom-inset, 0px));
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text);
    overflow: visible;
    z-index: 9;
    animation: orb-pop-in 160ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
  }

  @keyframes orb-pop-in {
    from { opacity: 0; transform: translateY(5px) scale(0.95); }
    to { opacity: 1; transform: none; }
  }

  .orb-surface {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
  }

  .orb-chevron {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: transform 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .to-bottom:hover .orb-chevron {
    transform: translateY(2.5px);
  }

  .badge {
    position: absolute;
    top: -6px;
    right: -4px;
    z-index: 4;
    display: grid;
    place-items: center;
    min-height: 18px;
    font-variant-numeric: tabular-nums;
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
    animation: badge-pop 120ms ease-out both;
  }

  @keyframes badge-pop {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .error {
    flex: none;
    margin: 0;
    padding: 6px 14px;
    border-radius: 14px;
    background: var(--glass-bg-elevated);
  }



  /* Only the bounded viewport is covered during a long virtual seek. The
     moving content never gets a costly full-chat blur or persistent layer. */
  .timeline-jump-veil {
    position: absolute;
    inset: var(--chat-top-inset, 0px) 0 var(--chat-bottom-inset, 0px);
    z-index: 4;
    pointer-events: none;
    background: var(--chat-bg);
    opacity: 0;
    transition: opacity 150ms ease-out;
  }

  .timeline-jump-veil.covered {
    opacity: 0.94;
    transition-duration: 80ms;
    transition-timing-function: ease-in;
    animation: timeline-veil-in 80ms ease-in both;
  }

  @keyframes timeline-veil-in {
    from { opacity: 0; }
    to { opacity: 0.94; }
  }

  :global(.timeline-target-travel) {
    filter: blur(1.25px);
  }

  :global(.timeline-target-flash) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  :global(.timeline-target-land) {
    animation: timeline-target-motion 120ms ease-out both,
      timeline-target-ring 740ms ease-out both;
  }

  @keyframes timeline-target-motion {
    from { filter: blur(1.25px); }
    to { filter: none; }
  }

  @keyframes timeline-target-ring {
    0%, 42% { outline-color: var(--accent); }
    100% { outline-color: transparent; }
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"]) .timeline-target-land) {
    animation: none !important;
  }
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"]) .timeline-target-travel) {
    filter: none !important;
  }
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .timeline-jump-veil {
    display: none;
  }

  @media (prefers-reduced-motion: reduce) {
    :global(.timeline-target-land) { animation: none !important; }
    :global(.timeline-target-travel) { filter: none !important; }
    .timeline-jump-veil { display: none; }
  }

  :global(.message.flash) {
    overflow: visible;
  }

  :global(.message.flash)::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 2px solid color-mix(in srgb, var(--accent) 70%, transparent);
    pointer-events: none;
    animation: flash-ring 300ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  :global(.message.round-bubble.flash)::after {
    border-radius: 50%;
  }

  @keyframes flash-ring {
    0% { opacity: 0.72; transform: scale(0.985); }
    45% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.025); }
  }

  .chat-bottom-chrome {
    container: chat-composer / inline-size;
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
    inset: -40px 0 0 0;
    z-index: -1;
    pointer-events: none;
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--bg) 90%, transparent) 0%,
      color-mix(in srgb, var(--bg) 60%, transparent) 60%,
      transparent 100%
    );
  }

  :global(:root[data-theme="light"]) .chat-bottom-chrome::before {
    background: linear-gradient(
      to top,
      color-mix(in srgb, var(--bg) 94%, transparent) 0%,
      color-mix(in srgb, var(--bg) 66%, transparent) 60%,
      transparent 100%
    );
  }

  .chat-bottom-chrome > .error,
  .chat-bottom-chrome > :global(.compose-bar),
  .chat-bottom-chrome > :global(.failed-list),
  .chat-bottom-chrome > :global(.failed-job),
  .chat-bottom-chrome > :global(.outgoing-queue),
  .chat-bottom-chrome > :global(.upload-queue),
  .chat-bottom-chrome > :global(.upload),
  .chat-bottom-chrome > .mention-suggest,
  .chat-bottom-chrome > .lookup-card,
  .chat-bottom-chrome > .local-channel-bar,
  .chat-bottom-chrome > :global(.private-overlays),
  .chat-bottom-chrome > :global(.undo-bar),
  .chat-bottom-chrome > footer,
  .chat-bottom-chrome > :global(.recorder) {
    pointer-events: auto;
    width: 100%;
    max-width: 820px;
  }

  .mention-suggest {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    border-radius: 14px;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease, transform 110ms ease;
    animation: chat-surface-in var(--dur-reveal, 160ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .mention-suggest:hover {
    background-color: color-mix(in srgb, var(--glass-bg) 82%, var(--accent) 18%);
  }

  .mention-suggest:active {
    transform: scale(0.99);
  }

  .chat-bottom-chrome > .mention-suggest.inline-math-pill {
    width: fit-content;
    max-width: min(820px, calc(100% - 8px));
    align-self: flex-start;
    border-radius: 999px;
  }

  .chat-bottom-chrome > .better-preview-pill {
    width: fit-content;
    max-width: min(820px, calc(100% - 8px));
    align-self: flex-start;
    border-radius: 999px;
    cursor: default;
  }

  .bp-skip-btn {
    margin-left: 4px;
    padding: 2px 8px;
    border: 1px solid var(--contour-edge);
    border-radius: 999px;
    background: var(--field-bg);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .bp-skip-btn:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 45%, var(--contour-edge));
  }

  .lookup-card {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 10px 12px;
    border-radius: 18px;
    color: var(--text);
    max-width: min(820px, 100%);
    animation: chat-surface-in var(--dur-reveal, 160ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .lookup-panel {
    display: flex;
    flex-direction: column;
    gap: 7px;
    min-width: 0;
  }

  .lookup-prompt {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex-wrap: wrap;
  }

  .lookup-tabs {
    display: inline-flex;
    padding: 2px;
    border-radius: 999px;
    background: var(--field-bg);
    border: 1px solid var(--contour-edge);
    flex: none;
  }

  .lookup-tab {
    padding: 3px 9px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .lookup-tab.active {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--accent);
  }

  .lookup-lang {
    padding: 4px 6px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    flex: none;
  }

  .lookup-lang option {
    background: var(--bg-raised);
    color: var(--text);
  }

  .lookup-input {
    flex: 1 1 160px;
    min-width: 0;
    padding: 5px 10px;
    border-radius: 11px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    color: var(--text);
    font: inherit;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .lookup-input:focus {
    outline: none;
    border-color: var(--accent);
  }

  .lookup-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .lookup-badge {
    flex: none;
    padding: 2px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 42%, transparent);
    color: var(--accent);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
  }

  .lookup-title {
    flex: 1;
    min-width: 0;
    font-weight: 600;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lookup-err {
    flex: 1;
    color: var(--danger);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .lookup-close {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .lookup-close:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .lookup-sub {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .lookup-body {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.42;
    color: var(--text);
    display: -webkit-box;
    line-clamp: 3;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .lookup-metrics {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .lookup-metrics b {
    color: var(--text);
    font-weight: 600;
  }

  .lookup-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }

  .lookup-btn {
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease, transform 110ms ease;
  }

  .lookup-btn:hover {
    background: var(--bg-hover);
  }

  .lookup-btn:active {
    transform: scale(0.97);
  }

  .lookup-btn.primary {
    background: var(--accent);
    border-color: transparent;
    color: var(--accent-text);
    font-weight: 600;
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

  footer.has-bar {
    border-top: none;
  }

  footer.has-link-preview,
  footer:has(> :global(.link-preview-bar)) {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }

  footer.has-link-preview > :global(.link-preview-bar),
  footer:has(> :global(.link-preview-bar)) > :global(.link-preview-bar) {
    width: 100%;
    box-sizing: border-box;
    margin: 0;
  }

  footer.has-link-preview > .composer-pill,
  footer:has(> :global(.link-preview-bar)) > .composer-pill {
    flex: 0 0 auto;
    width: 100%;
    box-sizing: border-box;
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
  .search-btn,
  .header-more-btn {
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

  @media (pointer: coarse) {
    .header-icon-btn,
    .cleaner-icon-btn,
    .search-btn,
    .header-more-btn {
      min-width: var(--hit-touch);
      min-height: var(--hit-touch);
    }
  }

  .header-icon-btn:hover,
  .cleaner-icon-btn:hover,
  .search-btn:hover,
  .header-more-btn:hover {
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
  }

  .sb-x:focus-visible,
  .header-icon-btn:focus-visible,
  .cleaner-icon-btn:focus-visible,
  .search-btn:focus-visible,
  .header-more-btn:focus-visible,
  .cs-nav:focus-visible,
  .cs-x:focus-visible,
  .pin-x:focus-visible,
  .attach:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .chat-search-wrap {
    position: relative;
    container: chat-search / inline-size;
    animation: search-drop-in var(--dur-reveal) var(--ease-out-expo) backwards;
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
    align-self: center;
    padding: 5px 10px;
    border-radius: var(--radius-control, 10px);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .cs-scope[aria-pressed="true"] {
    color: var(--accent);
  }

  .cs-filter {
    position: relative;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 32px;
    min-height: 32px;
    padding-inline: 5px;
    border: 1px solid transparent;
    border-radius: 999px;
    color: var(--text);
    font-size: var(--fs-xs);
    white-space: nowrap;
  }

  .cs-filter.active,
  .cs-filter:hover {
    background: var(--hover-quiet);
    border-color: var(--border);
    box-shadow: inset 0 1px rgb(255 255 255 / 12%);
  }

  .cs-filter select {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    cursor: pointer;
  }

  @container chat-search (max-width: 450px) {
    .chat-search { gap: 4px; padding-inline: 7px; }
    .chat-search input { padding-inline: 8px; }
    .cs-filter-label { display: none; }
  }

  @container chat-search (max-width: 280px) {
    .cs-lead { display: none; }
    .cs-count { min-width: 0; }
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

  .cs-nav:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .cs-nav:not(:disabled):hover,
  .cs-x:hover {
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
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
    animation: cs-pop-in var(--dur-ui) var(--ease-out-expo) backwards;
  }

  @keyframes cs-pop-in {
    from {
      opacity: 0;
      transform: translateY(-4px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .date-jump-popover,
  :global(:root[data-eco="true"]) .cs-results {
    animation-duration: 0s;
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

  .cs-hit.cs-load-more {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 10px 14px;
    border-top: 1px solid var(--hairline);
    color: var(--accent);
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    transition: background-color 140ms ease, opacity 140ms ease;
  }

  .cs-hit.cs-load-more:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .cs-load-error {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 14px;
    border-top: 1px solid var(--hairline);
    color: var(--text-dim);
    font-size: 12px;
  }

  .cs-load-retry {
    flex: none;
    padding: 4px 10px;
    border: 1px solid var(--hairline);
    border-radius: 10px;
    background: transparent;
    color: var(--accent);
    font-weight: 600;
    cursor: pointer;
  }

  .cs-load-retry:hover:not(:disabled) {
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
    background-color: rgb(var(--glass-elevated-rgb, 22 28 39) / var(--glass-panel-alpha, 0.72));
    animation: pin-emerge var(--dur-modal) var(--ease-out-expo) backwards;
  }

  :global(:root[data-theme="light"]) .pinned {
    background-color: rgb(var(--glass-elevated-rgb, 252 253 255) / var(--glass-panel-alpha, 0.86));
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 33px;
    min-height: 30px;
    white-space: nowrap;
    padding: 4px 8px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 66%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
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

  .spam-confirm-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 79);
    background: transparent;
  }

  .spam-confirm-pop {
    position: fixed;
    z-index: calc(var(--z-confirm, 79) + 1);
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
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
  }

  .dropzone {
    position: absolute;
    inset: 8px;
    z-index: calc(var(--z-popover, 20) + 2);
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

  .attach {
    flex: none;
    width: 42px;
    height: 42px;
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
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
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
    animation: footer-in var(--dur-reveal) var(--ease-out-expo) backwards;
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
    outline: 1.5px solid transparent;
    outline-offset: 0;
    transition: outline-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }

  .composer-pill:focus-within {
    outline-color: color-mix(in srgb, var(--accent) 72%, transparent);
  }

  .send {
    position: relative;
    flex: none;
    margin-inline-start: auto;
    width: 42px;
    height: 42px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    border: 1px solid transparent;
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
    color: var(--text-dim);
    transition:
      color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui),
      background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui),
      opacity calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }

  .send.send-active {
    background: var(--accent);
    color: var(--accent-text);
  }

  .send-ico {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    transition:
      opacity calc(175ms * var(--anim-speed-scale, 1)) var(--ease-out-expo),
      transform calc(175ms * var(--anim-speed-scale, 1)) var(--ease-out-expo);
  }

  .send-ico.hidden {
    opacity: 0;
    transform: scale(0.55) rotate(-26deg);
  }

  .send-ico.plane.hidden {
    transform: scale(0.55) rotate(24deg);
  }

  .send:disabled {
    opacity: 0.45;
  }

  /* Typing changes the action frequently: a quiet cross-fade, never layout. */
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) :is(.composer-pill, .send, .send-ico) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .composer-pill,
    .send,
    .send-ico {
      transition: none;
    }
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .file-icon:global([data-save-complete]) :global(.file-saved-mark),
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) :global(.round-client-tag.inspected-device) {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .file-icon:global([data-save-complete]) :global(.file-saved-mark),
    :global(.round-client-tag.inspected-device) { animation: none; }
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
    z-index: var(--z-confirm, 79);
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
    min-height: 0;
    padding: 0;
    border-radius: 0;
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
  .todo-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .todo-title {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }
  .todo-title :global(svg) { flex: none; color: var(--accent); }
  .todo-toggle {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 8px;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 11%, transparent);
    transition: background-color 140ms ease, transform 160ms var(--ease-out-expo, ease-out);
  }
  .todo-toggle:hover { background: color-mix(in srgb, var(--accent) 19%, transparent); }
  .todo-toggle:active { transform: scale(.96); }
  .todo-legacy-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 8px;
    font-size: 0.9em;
  }
  .todo-legacy-reveal {
    color: var(--accent-text);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .todo-body {
    display: grid;
    grid-template-rows: 1fr;
    overflow: hidden;
    transition: grid-template-rows 220ms var(--ease-out-expo, ease-out), opacity 180ms ease, margin-top 180ms ease;
    margin-top: 1px;
  }
  .todo-items { min-height: 0; display: grid; gap: 4px; }
  .todo-special.todo-collapsed .todo-body {
    grid-template-rows: 0fr;
    opacity: 0;
    margin-top: -6px;
  }
  .todo-item {
    position: relative;
    display: grid;
    grid-template-columns: 14px minmax(0, 1fr);
    gap: 5px;
    align-items: start;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .todo-sr-status {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  .todo-item > span:first-child { color: var(--text-dim); font-weight: 700; text-align: center; }
  .todo-item > span.todo-done { color: var(--ok, #4caf50); }
  .todo-special.todo-collapsed .todo-heading { min-height: 32px; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .todo-toggle,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .todo-body {
    transition: none;
  }

  :global(:root[data-theme="light"]) .special-media {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }
  :global(:root[data-theme="light"]) .special-media.todo-special {
    background: color-mix(in srgb, var(--bg-raised) 92%, var(--accent) 8%);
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
  .message.out .comments-btn {
    color: var(--text);
  }
  :global(:root[data-theme="light"]) .message.out .comments-btn {
    color: #071c30;
  }
  .comments-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .comments-main > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    border: 1px solid var(--contour-edge);
    background: var(--glass-bg-elevated);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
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

  .message.out .plugin-badge {
    background: rgb(255 255 255 / 16%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .message.out .plugin-badge {
    background: rgb(7 28 48 / 12%);
    color: #071c30;
  }

  .local-channel-bar {
    display: flex;
    container: local-channel / inline-size;
    flex-wrap: wrap;
    align-items: center;
    margin: 0 0 6px;
    padding: 4px;
    border-radius: 16px;
    background-color: var(--glass-bg);
  }

  /* Split and docked panes can be much narrower than the WebView. Secondary
     actions are always available from the chat menu. */
  @container chat-header (max-width: 600px) {
    .header-actions-slot > .header-secondary-action {
      display: none;
    }
  }

  @container chat-header (max-width: 400px) {
    header.ios-capsule { gap: 5px; }
    header:not(.ios-capsule) { padding-inline: 5px; }
    .header-unread-pill,
    .header-unread-inline { padding-inline: 7px; gap: 3px; }
    .header-actions-slot { padding: 3px; gap: 0; }
    .header-icon-btn,
    .header-more-btn { width: 32px; }
    .header-peer-slot { padding-inline: 4px; gap: 4px; }
    .peer { gap: 6px; padding-inline: 0; }
    .looker-pill { max-width: 30%; }
  }

  @container chat-composer (max-width: 500px) {
    footer { gap: 6px; }
    .composer-pill { padding-inline: 5px; gap: 1px; }
    .attach { width: 36px; height: 38px; }
    .composer-pill :global(.composer-counter) {
      margin-left: auto;
      font-size: calc(11px * min(var(--text-scale, var(--scale, 1)), 1.35));
    }
  }

  /* Keep the counter on the controls row even for a long draft at 200%. */
  @container chat-composer (max-width: calc(182px + 7em)) {
    .composer-pill { flex-wrap: wrap; }
    .composer-pill :global(.composer-field) {
      order: -1;
      flex: 1 1 100%;

    }
  }
  @container chat-composer (max-width: calc(282px + 7em)) {
    .composer-pill:has(:global(.composer-counter)) { flex-wrap: wrap; }
    .composer-pill:has(:global(.composer-counter)) :global(.composer-field) {
      order: -1;
      flex: 1 1 100%;

    }
  }

  /* Four actions must fit even when a second chat narrows this pane. */
  @container chat-header (max-width: calc(270px + 26em)) {
    .select-bar {
      padding: 4px 8px;
      gap: 4px;
    }
    .select-bar .sb-action {
      justify-content: center;
      padding: 0;
      height: 36px;
      width: 36px;
    }
    .sb-action .sb-label { display: none; }
  }

  @container chat-header (max-width: calc(220px + 7em)) {
    .sb-count .sb-label { display: none; }
  }

  .local-channel-bar button {
    flex: 1;
    min-width: 0;
    min-height: 36px;
    white-space: normal;
    overflow-wrap: anywhere;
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

  @container local-channel (max-width: 15em) {
    .local-channel-bar button { flex-basis: 100%; }
    .local-channel-bar .lc-sep { display: none; }
  }

  .local-channel-bar .lc-join {
    color: var(--accent);
  }

  .local-channel-bar .lc-join:hover:not(:disabled),
  .local-channel-bar .lc-local:hover:not(:disabled) {
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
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
    z-index: var(--z-confirm, 79);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: var(--scrim);
    animation: modal-backdrop-in calc(200ms * var(--anim-speed-scale, 1)) ease both;
  }

  .round-report-modal {
    width: min(400px, 100%);
    padding: 18px;
    border-radius: var(--radius-sheet, 22px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    animation: modal-sheet-in calc(240ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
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

  .message.out .radar-badge {
    background: rgb(255 255 255 / 16%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .message.out .radar-badge {
    background: rgb(7 28 48 / 12%);
    color: #071c30;
  }

  @media (prefers-reduced-motion: reduce) {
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
    .revisions-backdrop,
    .revisions-box,
    .date-jump-popover,
    .chat-search-wrap,
    .cs-results,
    footer,
    .send,
    header {
      animation-duration: 0s !important;
      animation-delay: 0s !important;
      transition-duration: 0.01ms !important;
    }

    .comments-btn,
    .comments-btn :global(.comments-chevron) {
      transition: none;
    }

    :global(.message.flash)::after {
      animation-duration: 0.01s;
    }

    .to-bottom,
    .to-reactions,
    .badge {
      animation: motion-fade-in 110ms ease-out both !important;
    }
  }

  @keyframes motion-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .translation-box {
    margin-top: 6px;
    padding: 6px 9px;
    border: none;
    border-left: 3px solid var(--accent);
    border-radius: 6px 10px 10px 6px;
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
    border-left-color: rgb(255 255 255 / 65%);
    background: rgb(255 255 255 / 10%);
  }

  .message.out .tr-meta {
    color: color-mix(in srgb, var(--text) 86%, transparent);
  }

  .message.out .poll-tr-btn {
    color: var(--text);
    border-color: rgb(255 255 255 / 26%);
  }

  .message.out .poll-tr-btn:hover {
    background: rgb(255 255 255 / 14%);
  }

  :global(:root[data-theme="light"]) .message.out .translation-box {
    border-left-color: rgb(7 28 48 / 72%);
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
    transform-origin: bottom left;
    animation: chat-surface-in var(--dur-reveal, 180ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 16px;
    max-width: min(380px, calc(100% - 24px));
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

  .p2p-pop-fp {
    flex: 1 1 auto;
    min-width: 0;
    padding: 4px 8px;
    border-radius: var(--radius-xs, 8px);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text);
    font-family: var(--font-mono, "Cascadia Mono", Consolas, monospace);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    letter-spacing: 0.04em;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }

  .p2p-pop-btn {
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--text) 16%, transparent);
    background: rgb(255 255 255 / 6%);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  .p2p-pop-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 14%);
  }

  .p2p-pop-btn:active:not(:disabled) {
    transform: scale(0.96);
  }

  .p2p-pop-btn:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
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

  @keyframes chat-surface-in {
    from {
      opacity: 0;
      transform: translate3d(0, 6px, 0) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  :global(:root[data-eco="true"]) .select-bar,
  :global(:root[data-eco="true"]) .row-check,
  :global(:root[data-eco="true"]) .to-bottom,
  :global(:root[data-eco="true"]) .to-reactions,
  :global(:root[data-eco="true"]) .badge,
  :global(:root[data-eco="true"]) .pinned,
  :global(:root[data-eco="true"]) footer,
  :global(:root[data-eco="true"]) .send,
  :global(:root[data-eco="true"]) .floating-day,
  :global(:root[data-eco="true"]) .revisions-backdrop,
  :global(:root[data-eco="true"]) .revisions-box,
  :global(:root[data-eco="true"]) .chat-search-wrap,
  :global(:root[data-eco="true"]) .audio-mini-player,
  :global(:root[data-eco="true"]) .mention-suggest,
  :global(:root[data-eco="true"]) .lookup-card,
  :global(:root[data-eco="true"]) .p2p-popover,
  :global(:root[data-eco="true"]) :global(.reaction.burst),
  :global(:root[data-eco="true"]) :global(.reaction.burst) :global(.react-glyph),
  :global(:root[data-reduced-motion="true"]) .to-bottom,
  :global(:root[data-reduced-motion="true"]) .to-reactions,
  :global(:root[data-reduced-motion="true"]) .floating-day,
  :global(:root[data-reduced-motion="true"]) .badge,
  :global(:root[data-reduced-motion="true"]) .orb-chevron,
  :global(:root[data-reduced-motion="true"]) .ad-hidden-pill,
  :global(:root[data-reduced-motion="true"]) .pinned,
  :global(:root[data-reduced-motion="true"]) .select-bar,
  :global(:root[data-reduced-motion="true"]) .row,
  :global(:root[data-reduced-motion="true"]) .row-check,
  :global(:root[data-reduced-motion="true"]) .row-check.on,
  :global(:root[data-reduced-motion="true"]) .row .message,
  :global(:root[data-reduced-motion="true"]) .revisions-backdrop,
  :global(:root[data-reduced-motion="true"]) .revisions-box,
  :global(:root[data-reduced-motion="true"]) .date-jump-popover,
  :global(:root[data-reduced-motion="true"]) .chat-search-wrap,
  :global(:root[data-reduced-motion="true"]) .cs-results,
  :global(:root[data-reduced-motion="true"]) footer,
  :global(:root[data-reduced-motion="true"]) .send,
  :global(:root[data-reduced-motion="true"]) header,
  :global(:root[data-reduced-motion="true"]) .amp-wave-bg,
  :global(:root[data-reduced-motion="true"]) .audio-mini-player,
  :global(:root[data-reduced-motion="true"]) .mention-suggest,
  :global(:root[data-reduced-motion="true"]) .lookup-card,
  :global(:root[data-reduced-motion="true"]) .fwd-copy-btn,
  :global(:root[data-reduced-motion="true"]) .lookup-btn,
  :global(:root[data-reduced-motion="true"]) .p2p-popover,
  :global(:root[data-reduced-motion="true"]) :global(.reaction.burst),
  :global(:root[data-reduced-motion="true"]) :global(.reaction.burst) :global(.react-glyph),
  :global(:root[data-bg-idle="true"]) :is(header, .pinned, footer, .send) {
    /* Keep entry animations completed when the app wakes or motion is enabled. */
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0.01ms !important;
  }

  :global(:root[data-reduced-motion="true"]) .comments-btn,
  :global(:root[data-reduced-motion="true"]) .comments-btn :global(.comments-chevron),
  :global(:root[data-reduced-motion="true"]) :global(.reaction),
  :global(:root:is([data-eco="true"], [data-bg-idle="true"])) .send-ico,
  :global(:root[data-reduced-motion="true"]) .send-ico,
  :global(:root[data-reduced-motion="true"]) .amp-wave-bg {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .voice-wave[data-playing="true"] > span {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) :global(.reaction.burst)::before,
  :global(:root[data-reduced-motion="true"]) :global(.reaction.burst)::after,
  :global(:root[data-reduced-motion="true"]) :global(.react-float) {
    display: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .audio-mini-player,
    .mention-suggest,
    .lookup-card,
    .p2p-popover {
      animation-duration: 0s !important;
    }

    .send-ico,
    .amp-wave-bg {
      transition: none;
    }
  }

  :global(:root[data-eco="true"]) :global(.reaction.burst)::before,
  :global(:root[data-eco="true"]) :global(.reaction.burst)::after,
  :global(:root[data-eco="true"]) :global(.react-float) {
    display: none;
  }
</style>
