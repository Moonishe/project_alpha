<script lang="ts">
  import InfoPanel from "./InfoPanel.svelte";
  import { onDestroy, tick, untrack } from "svelte";
  import { getUrlCleanerForOpen } from "../lib/urlCleanerLazy";
  import {
    accountJobIsCurrent,
    acquireMessageFileUrl,
    api,
    deletedMediaUrl,
    describeError,
    dayKey,
    formatShortDate,
    formatDay,
    formatCount,
    formatFileSize,
    forgetFailedViewerSource,
    formatTime,
    messageImageUrl,
    presenceText,
    startAccountJob,
    type AccountJob,
    type GroupMemberRow,
    type LastSeen,
    type ApproxActivity,
    type Message,
    type PeerInfo,
    type Presence,
    type SharedKind,
  } from "../lib/ipc";
  import type { ScamRegistryMatch, TelegramPeerWarnings } from "../lib/generated-types";
  import {
    assessLinkForOpen,
    describeLinkReasons,
    extractUrlsFromTextAndEntities,
    openCheckedLink,
    type LinkDecision,
    type LinkOpenRequest,
  } from "../lib/linkGuard";
  import { INFO_MIN_W, INFO_MAX_W } from "../lib/paneLayout";
  import { settings } from "../lib/settings.svelte";
  import { showToast } from "../lib/notify.svelte";
  import { formatMaskedPhone } from "../lib/phoneMask";
  import { resolvePhoneRegion } from "../lib/phoneRegion";
  import { profilePeerKindIsConsistent } from "../lib/profilePeerKind";
  import { sanitizeDisplayLabel, stripZalgo } from "../lib/textSanitize";
  import { maskMessageSpoilers } from "../lib/spoilerPreview";
  import { allowedLinkHref } from "../lib/richText";
  import { fallbackPeerTint } from "../lib/peerTint";
  import { formatLookerReactionLabel, getLookerHistory, subscribePeerActivitySignal, type LookerAction } from "../lib/theLooker.svelte";
  import { estimateAccountRegistration, extractPeerIdPair } from "../lib/accountAge";
  import Avatar from "../lib/Avatar.svelte";
  import CustomEmoji from "../lib/CustomEmoji.svelte";
  import ProfileMusic from "../lib/ProfileMusic.svelte";
  import { importProfileGiftModal } from "../lib/profileGiftModal";
  import ProfileGifts from "../lib/ProfileGifts.svelte";
  import ProfileActivity from "../lib/ProfileActivity.svelte";
  import ProfileNavigation from "../lib/ProfileNavigation.svelte";
  import { isUiMotionAllowed, uiMotionDuration } from "../lib/uiMotion";
  import { SWIPE_AXIS_RATIO } from "../lib/gestures/recognizer";
  import { profileBackdropTransition, profileSheetTransition, startSheetIntro, startSheetOutro, watchSheetMotion } from "./profileMotion";
  import ViewerCaptionText from "../lib/ViewerCaptionText.svelte";
  import { allowMessageCacheLoad, messageCacheState } from "../lib/messageMediaCache.svelte";
  import SharedAudio from "../lib/SharedAudio.svelte";
  import ProfileCommonGroups from "../lib/ProfileCommonGroups.svelte";
  import { screenMask } from "../lib/streamer";
  import { stopVideo } from "../lib/mediaOverlay";
  import { stopChatPlayback } from "../lib/chatPlayback";
  import { pageVisible } from "../lib/viewport.svelte";

  import ClientBadges from "../lib/ClientBadges.svelte";
  import { lazyComponent } from "../lib/lazy.svelte";
  import Icon, { type IconName } from "../lib/Icon.svelte";
  import Progress from "../lib/Progress.svelte";
  import MessageImage from "../lib/MessageImage.svelte";
  import { squish } from "../lib/liquidGlass";
  import { notifyOverlayMutationSubscribers, overlayAboveDrawerOpen, trapFocusInContainer } from "../lib/overlay";
  import {
    portalToOverlays,
    viewerBackdropTransition,
    viewerChromeTransition,
    viewerMediaTransition,
  } from "../lib/portal";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import { isChatFilterExcluded } from "../lib/adBlock";
  import type { ProfileRenderRow } from "../lib/plugins/types";
  import type WelcomeTemplatesPanelComponent from "../lib/WelcomeTemplatesPanel.svelte";
  import QrProfileModal from "../lib/QrProfileModal.svelte";
  import { hasProfileQr, type GiftQr } from "../lib/giftQr";

  const ProfilePhotoViewerLazy = lazyComponent(() => import("../lib/ProfilePhotoViewer.svelte"));
  const RestrictionsPanelLazy = lazyComponent(() => import("../lib/RestrictionsPanel.svelte"));
  const WelcomeTemplatesPanelLazy = lazyComponent(() => import("../lib/WelcomeTemplatesPanel.svelte"));
  const SignedGiftModalLazy = lazyComponent(importProfileGiftModal);
  const AdminAndAuditModalLazy = lazyComponent(() => import("../lib/AdminAndAuditModal.svelte"));
  import { filterSharedContent, type QuoteAuthor, type SharedPrivacy } from "../lib/sharedMediaPrivacy";
  import { blockedPeersFor, blockedPeersReady, refreshBlockedPeers, setPeerBlocked } from "../lib/moderation.svelte";

  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let profileQr = $state.raw<GiftQr | "plain" | null>(null);
  let giftsPanel = $state<ReturnType<typeof ProfileGifts>>();
  let welcomePanel = $state<ReturnType<typeof WelcomeTemplatesPanelComponent>>();

  function openSignedGift() {
    if (!home || sender !== undefined || !showcaseCurrent() || !accountSlot || profile || info?.kind !== "user" ||
        info.technical?.flags.includes("bot") || (signedGiftOpen && SignedGiftModalLazy.loading)) return;
    signedGiftOpen = true;
    void SignedGiftModalLazy.load();
  }
  $effect(() => {
    if (adminAuditOpen && accountSlot && info?.id === peerId && isGroupLike) {
      void AdminAndAuditModalLazy.load();
    }
  });
  $effect(() => {
    if (avatarViewerOpen && displayed?.photoId) {
      void ProfilePhotoViewerLazy.load();
    }
  });

  $effect(() => {
    if (info?.technical?.peerType === "channel" && info.technical.flags.some((flag) => flag === "creator" || flag === "restrictMembers")) {
      void RestrictionsPanelLazy.load();
    }
  });
  $effect(() => {
    if (isGroupLike && info?.technical?.flags.includes("manageWelcomeMessages")) {
      void WelcomeTemplatesPanelLazy.load();
    }
  });

  type BioSegment = { kind: "text"; text: string } | { kind: "link"; label: string; href: string };

  // A curly apostrophe inside a word is URL data (e.g. /O’Brien), not a closing quote.
  const BIO_LINK_RE =
    /(?<=^|[\s(\[{"'«‹“„‘])(?:(?:[Hh][Tt][Tt][Pp][Ss]?:\/\/|[Tt]\.[Mm][Ee]\/|[Ww]{3}\.)(?:[^\s<>"'«»‹›“”„‘’]|(?<=[\p{L}\p{M}\p{N}])’(?=[\p{L}\p{M}\p{N}]))+|(@[a-zA-Z0-9_]{3,32})\b)/gu;

  function trimBioToken(raw: string): { core: string; trailing: string } {
    let end = raw.length;
    let opens = 0;
    let closes = 0;
    let openBr = 0;
    let closeBr = 0;
    let openBrace = 0;
    let closeBrace = 0;
    for (let i = 0; i < end; i++) {
      const ch = raw.charCodeAt(i);
      if (ch === 40) opens += 1;
      else if (ch === 41) closes += 1;
      else if (ch === 91) openBr += 1;
      else if (ch === 93) closeBr += 1;
      else if (ch === 123) openBrace += 1;
      else if (ch === 125) closeBrace += 1;
    }
    while (end > 0) {
      const ch = raw.charCodeAt(end - 1);
      if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63) {
        end -= 1;
        continue;
      }
      if (ch === 41 && closes > opens) {
        closes -= 1;
        end -= 1;
        continue;
      }
      if (ch === 93 && closeBr > openBr) {
        closeBr -= 1;
        end -= 1;
        continue;
      }
      if (ch === 125 && closeBrace > openBrace) {
        closeBrace -= 1;
        end -= 1;
        continue;
      }
      break;
    }
    return { core: raw.slice(0, end), trailing: raw.slice(end) };
  }

  function parseBioSegments(raw: string): BioSegment[] {
    const clean = stripZalgo(raw);
    if (!clean) return [];
    const out: BioSegment[] = [];
    let cursor = 0;
    BIO_LINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = BIO_LINK_RE.exec(clean)) !== null) {
      const mention = match[1];
      const fullMatch = match[0];
      const tokenStart = mention ? match.index + (fullMatch.length - mention.length) : match.index;
      if (tokenStart > cursor) {
        out.push({ kind: "text", text: clean.slice(cursor, tokenStart) });
      }
      if (mention) {
        const href = allowedLinkHref(`https://t.me/${mention.slice(1)}`);
        if (href) {
          out.push({ kind: "link", label: mention, href });
        } else {
          out.push({ kind: "text", text: mention });
        }
        cursor = tokenStart + mention.length;
      } else {
        const { core, trailing } = trimBioToken(fullMatch);
        const href = core ? allowedLinkHref(core) : null;
        if (href) {
          out.push({ kind: "link", label: core, href });
          if (trailing) out.push({ kind: "text", text: trailing });
        } else {
          out.push({ kind: "text", text: fullMatch });
        }
        cursor = match.index + fullMatch.length;
      }
    }
    if (cursor < clean.length) {
      out.push({ kind: "text", text: clean.slice(cursor) });
    }
    return out;
  }

  let {
    peerId,
    summary,
    slot,
    privacy,
    profile = false,
    docked = false,
    horizontal = false,
    panelWidth,
    now = Math.floor(Date.now() / 1000),
    onclose,
    canpin = false,
    onpinchange,
    ontogglehorizontal,
    onresizewidth,
    onmuted,
    onopenchat,
    ondeletechat,
    onopensender,
    onback,
    onpeermuted,
    getMuted,
    beginProfileMuteRead,
    setMuted,
    onmessagechat,
    oncreatepoll,
  }: {
    peerId: number;
    /** The active dialog can render immediately while peerInfo loads. */
    summary?: Pick<PeerInfo, "id" | "kind" | "title" | "photoId"> & { presence?: Presence | null };
    /** Account captured by Main when this panel was mounted. */
    slot: string;
    /** Main passes null while the first privacy snapshot is pending. */
    privacy?: SharedPrivacy | null;
    /** Show the own account as a profile rather than as "Saved Messages". */
    profile?: boolean;
    /** A fixed column beside the chat (wide windows) instead of an overlay. */
    docked?: boolean;
    /** Wide horizontal 2-column layout mode. */
    horizontal?: boolean;
    /** User-chosen panel width in pixels (used for overlay sizing). */
    panelWidth?: number;
    /** Whether this profile can move between the right dock and centered sheet. */
    canpin?: boolean;
    onpinchange?: (pinned: boolean) => void;
    /** Main's ticking clock, so "last seen" does not freeze while open. */
    now?: number;
    onclose: () => void;
    ontogglehorizontal?: () => void;
    onresizewidth?: (nextWidth: number) => void;
    /** Notifications for the chat were switched on or off here. */
    onmuted?: (muted: boolean) => void;
    onopenchat?: (target: { id: number; kind?: PeerInfo["kind"]; messageId?: number; topicId?: number; title?: string; photoId?: string | null; resolveKind?: boolean }) => void;
    onmessagechat?: (target: { id: number; kind?: PeerInfo["kind"]; title?: string; photoId?: string | null }) => void;
    getMuted?: (id: number) => boolean | undefined;
    beginProfileMuteRead?: (id: number) => (muted?: boolean) => boolean | undefined;
    setMuted?: (id: number, value: boolean) => Promise<boolean | undefined>;
    ondeletechat?: (verified: Pick<PeerInfo, "id" | "kind" | "title">) => void;
    /** Nested senders share the original panel's navigation, limiting live profiles to two. */
    onopensender?: (id: number) => void;
    onback?: () => void;
    onpeermuted?: (peer: number, muted: boolean) => void;
    oncreatepoll?: () => void;
  } = $props();

  let overlayResizing = $state(false);
  let overlayMaxW = $state(INFO_MAX_W);
  let overlayDragStartX = 0;
  let overlayDragStartW = 360;
  const requestedW = $derived(Math.max(INFO_MIN_W, Math.min(INFO_MAX_W, Math.round(panelWidth ?? (horizontal ? 600 : 360)))));
  const currentW = $derived(Math.min(requestedW, overlayMaxW));
  const overlayMinW = $derived(Math.min(INFO_MIN_W, overlayMaxW));

  // Match the actual containing pane, including side bars and split views.
  $effect(() => {
    const host = panelEl?.parentElement;
    if (docked || !host || !onresizewidth) return;
    function measure() {
      const available = (host?.clientWidth || window.innerWidth) - 32;
      overlayMaxW = Math.max(0, Math.min(INFO_MAX_W, available));
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  });

  function resizeOverlay(width: number) {
    const next = Math.max(overlayMinW, Math.min(overlayMaxW, Math.round(width)));
    if (next !== currentW) onresizewidth?.(next);
  }

  function overlayResizeKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const width = event.key === "Home" ? overlayMinW : event.key === "End" ? overlayMaxW :
      event.key === "ArrowLeft" ? currentW + 24 : event.key === "ArrowRight" ? currentW - 24 : null;
    if (width === null) return;
    event.preventDefault();
    resizeOverlay(width);
  }

  function overlayResizeStart(event: PointerEvent) {
    if (docked || event.button !== 0 || !onresizewidth) return;
    event.preventDefault();
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    overlayResizing = true;
    overlayDragStartX = event.clientX;
    overlayDragStartW = currentW;
  }

  function overlayResizeMove(event: PointerEvent) {
    if (!overlayResizing || !onresizewidth) return;
    // A centered window grows equally on both sides, so its leading edge
    // moves by half of the width change.
    resizeOverlay(overlayDragStartW + (overlayDragStartX - event.clientX) * 2);
  }

  function overlayResizeEnd(event: PointerEvent) {
    if (!overlayResizing) return;
    overlayResizing = false;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
  }

  // Props can outlive an async continuation by one microtask; this immutable
  // copy is the account every RPC from this mounted panel must keep using.
  // svelte-ignore state_referenced_locally
  const accountSlot = slot;

  type Page = { items: Message[]; done: boolean; loading: boolean; error: string };
  const EMPTY: Page = { items: [], done: false, loading: false, error: "" };
  const TAB_LABELS: Record<SharedKind, string> = {
    media: "Медиа",
    file: "Файлы",
    link: "Ссылки",
    voice: "Голосовые и кружки",
    gif: "GIF",
    audio: "Музыка",
  };
  const TAB_ORDER: SharedKind[] = ["media", "gif", "file", "link", "voice", "audio"];
  const TAB_ICONS = {
    media: "image", gif: "play", file: "file", link: "link", voice: "voice-wave", audio: "music",
  } as const satisfies Record<SharedKind, IconName>;
  const MONTHS = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
  ];

  let info = $state<PeerInfo | null>(null);
  // Keep one hero/avatar mounted across the cache → network handoff. Only
  // the calendar and photo viewer can use the partial dialog snapshot.
  const displayed = $derived(masked || slot !== accountSlot ? null :
    info?.id === peerId ? info : !profile && summary?.id === peerId ? summary : null);
  /** AyuMode last-seen: the last recorded online status of this peer. */
  let seen = $state<LastSeen | null>(null);
  // A loaded dialog row can leave the resident pages while this profile
  // remains open. Retain only its last restriction on precision, never an
  // online expiry or an exact timestamp. It belongs to this profile visit.
  type PresenceFence = Exclude<Presence["kind"], "online" | "offline"> | "unavailable";
  let presenceFence = $state<PresenceFence | null>(null);
  let presenceFenceOwner: { peerId: number; slot: string; epoch: number } | null = null;
  let observedActivity = $state<ApproxActivity | null>(null);
  let error = $state("");
  let active = $state<SharedKind | null>(null);
  let activityOpen = $state(false);
  const home = $derived(!active && !activityOpen);
  let pages = $state.raw<Partial<Record<SharedKind, Page>>>({});
  let saved = $state.raw<Record<number, string>>({});
  let panelEl = $state<HTMLElement>();
  let phoneRevealed = $state(false);
  $effect(() => {
    if (masked) {
      phoneRevealed = false;
    }
  });
  let membersOpen = $state(false);
  let membersToggle = $state<HTMLButtonElement>();
  let members = $state.raw<GroupMemberRow[]>([]);
  let membersLoaded = $state(false);
  let membersLoading = $state(false);
  let membersError = $state("");
  let technicalOpen = $state(false);
  let signedGiftOpen = $state(false);
  let adminAuditOpen = $state(false);
  let profileJob: AccountJob;
  let profileJobPeer: number;
  let pluginProfileRows = $state.raw<ProfileRenderRow[]>([]);
  let blockBusy = $state(false);
  let blockError = $state("");
  let checkedPrivacy = $state.raw<SharedPrivacy | null>(null);
  let checkingPrivacy = $state(false);
  let privacyError = $state(false);
  let quoteAuthors = $state.raw(new Map<number, QuoteAuthor | null>());
  let quoteError = $state(false);
  const sharedPrivacy = $derived(privacy === null ? checkedPrivacy : privacy);
  const canBlock = $derived(!profile && info?.kind === "user");
  const blockReady = $derived(blockedPeersReady(accountSlot));
  const blocked = $derived(Boolean(info && blockedPeersFor(accountSlot).has(info.id)));

  const sharedReady = $derived(sharedPrivacy !== null && (!sharedPrivacy?.hideBlockedMessages || blockReady));

  async function retryPrivacy() {
    if (checkingPrivacy || !profileIsCurrent()) return;
    const gen = generation;
    checkingPrivacy = true;
    privacyError = false;
    try {
      const { hideBlockedMessages, hideBlockedReplies } = await api.getSettings();
      if (profileIsCurrent(gen)) checkedPrivacy = { hideBlockedMessages, hideBlockedReplies };
    } catch {
      if (profileIsCurrent(gen)) privacyError = true;
    } finally {
      if (profileIsCurrent(gen)) checkingPrivacy = false;
    }
  }

  async function checkBlockedStatus() {
    const job = startAccountJob(accountSlot);
    const id = peerId;
    const gen = generation;
    if (!profileIsCurrent()) return;
    blockError = "";
    const ready = await refreshBlockedPeers(accountSlot);
    if (gen === generation && peerId === id && accountJobIsCurrent(job)) {
      blockError = ready ? "" : "Не удалось загрузить список блокировок.";
    }
  }

  $effect(() => {
    if ((canBlock || (!home && sharedPrivacy?.hideBlockedMessages)) && !blockReady) void checkBlockedStatus();
  });

  async function toggleBlocked() {
    if (!canBlock || blockBusy || !profileIsCurrent()) return;
    if (!blockReady) {
      await checkBlockedStatus();
      return;
    }
    const job = startAccountJob(accountSlot);
    const id = peerId;
    const gen = generation;
    const current = () => gen === generation && peerId === id && accountJobIsCurrent(job);
    if (!current()) return;
    blockError = "";
    blockBusy = true;
    try {
      await setPeerBlocked(accountSlot, id, !blocked);
    } catch (error) {
      if (current()) blockError = describeError(error);
    } finally {
      if (current()) blockBusy = false;
    }
  }

  function videoLifecycle(node: HTMLVideoElement, startAt: number) {
    // When the grid hands off a playing GIF, do not flash frame zero.
    let pending = startAt > 0;
    const seek = (event?: Event) => {
      if (!pending || node.readyState < 1 || !viewer || masked || !showcaseCurrent()) return;
      const duration = node.duration;
      const time = Number.isFinite(duration) ? Math.min(startAt, Math.max(0, duration - 0.001)) : startAt;
      try { node.currentTime = time; }
      catch { if (event?.type !== "canplay") return; }
      pending = false;
      if (viewerAutoplay && pageVisible() && viewerEl?.contains(node)) void node.play().catch(() => {});
    };
    if (pending) {
      node.addEventListener("loadedmetadata", seek);
      node.addEventListener("durationchange", seek);
      node.addEventListener("canplay", seek);
      seek();
    }
    return {
      destroy() {
        pending = false;
        node.removeEventListener("loadedmetadata", seek);
        node.removeEventListener("durationchange", seek);
        node.removeEventListener("canplay", seek);
        stopVideo(node);
        node.removeAttribute("src");
        node.load();
      },
    };
  }

  $effect(() => {
    if (docked || !panelEl) return;
    const panel = panelEl;
    // A resize can expose the overlay under an already open photo or sender.
    // Keep the current focus in that layer, including when docking again.
    const invoker = document.activeElement;
    const restore = invoker instanceof HTMLElement && !panel.contains(invoker) ? invoker : null;
    void tick().then(() => {
      if (!docked && panel.isConnected && !panel.contains(document.activeElement) &&
          !overlayAboveDrawerOpen(panel) && !document.querySelector(".drawer, .settings-hub, .fm-modal")) {
        panel.focus({ preventScroll: true });
      }
    });
    return () => {
      if (restore) void tick().then(() => {
        if (!panel.isConnected && restore.isConnected && !overlayAboveDrawerOpen() &&
            (document.activeElement === document.body || !document.activeElement)) {
          restore.focus({ preventScroll: true });
        }
      });
    };
  });
  let muteError = $state("");
  let muteBusy = $state(false);
  let infoRetry = $state(0);
  let visibilityVersion = $state(0);
  let viewer = $state<Message | null>(null);
  let gridGifTime = $state(0);
  const viewerStartAt = $derived(viewer?.kind === "gif" ? gridGifTime : 0);

  function openGridViewer(message: Message, time?: number) {
    if (!showcaseCurrent() || !isSharedVisible(message)) return;
    gridGifTime = message.kind === "gif" && time !== undefined && Number.isFinite(time) && time > 0 ? time : 0;
    viewer = message;
  }
  let senderHistory = $state.raw<number[]>([]);
  const sender = $derived(senderHistory.at(-1));
  let senderReturn: HTMLElement | null = null;
  let senderBackEl = $state<HTMLButtonElement>();

  function visitSender(id: number) {
    if (masked || !profileIsCurrent() || !Number.isSafeInteger(id) || !id) return;
    // A pending lazy import belongs to this visit, not to the sender reached
    // through a received gift. Returning here must not revive the checkout.
    signedGiftOpen = false;
    if (onopensender) return onopensender(id);
    if (id === peerId) return leaveSender(true);
    if (sender === id) return;
    failedLink = null;
    linkOpenSeq++;
    if (sender === undefined) senderReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const index = senderHistory.indexOf(id);
    senderHistory = index >= 0 ? senderHistory.slice(0, index + 1) : [...senderHistory.slice(-19), id];
  }

  function leaveSender(all = false) {
    senderHistory = all ? [] : senderHistory.slice(0, -1);
    if (!senderHistory.length) {
      const previous = senderReturn;
      senderReturn = null;
      void tick().then(() => {
        if (!masked && profileIsCurrent() && previous?.isConnected && !overlayAboveDrawerOpen(panelEl)) {
          previous.focus({ preventScroll: true });
        }
      });
    }
  }

  $effect(() => {
    if (onback && senderBackEl && !masked) senderBackEl.focus({ preventScroll: true });
  });
  let avatarViewerOpen = $state(false);
  let scamMatch = $state<ScamRegistryMatch | null>(null);
  type PendingLinkConfirm = {
    decision: Extract<LinkDecision, { kind: "confirm" }>;
    source?: Message;
    resolve: (allow: boolean) => void;
  };
  let pendingLinkConfirm = $state.raw<PendingLinkConfirm | null>(null);
  let activeLinkConfirm: PendingLinkConfirm | null = null;
  let linkConfirmBoxEl = $state<HTMLDivElement>();
  let linkConfirmCancelBtn = $state<HTMLButtonElement>();
  let linkConfirmOpened = false;
  let linkConfirmReturn: HTMLElement | null = null;
  let linkOpenSeq = 0;
  let failedLink = $state.raw<{ href: string; current: () => boolean; source?: Message } | null>(null);
  let sentinel = $state<HTMLElement>();
  let navigation = $state<ReturnType<typeof ProfileNavigation>>();
  let musicPanel = $state<ReturnType<typeof ProfileMusic>>();
  let commonGroupsPanel = $state<ReturnType<typeof ProfileCommonGroups>>();
  let contentEl = $state<HTMLElement>();
  type HeaderPointer = { id: number; x: number; y: number; header: HTMLElement };
  let headerPointer: HeaderPointer | null = null;
  let headerDragging = $state(false);
  let modeAnimationSequence = 0;
  const tabId = $props.id();
  // A passive, automatically opened column may disappear on small screens.
  // Keep an in-progress profile interaction alive across the breakpoint.
  export function hasOpenContent() {
    return !home || sender !== undefined || avatarViewerOpen || !!viewer || (!!profileQr && !masked) || !!pendingLinkConfirm ||
      signedGiftOpen || adminAuditOpen || !!panelEl?.contains(document.activeElement) || !!panelEl?.querySelector(".profile-gifts[data-detail]");
  }

  let scrollPositions: Partial<Record<SharedKind, number>> = {};

  function restoreSharedFocus(invoker: HTMLElement | null) {
    if (overlayAboveDrawerOpen(panelEl)) return;
    if (invoker?.isConnected) invoker.focus();
    else navigation?.focusSelection();
  }

  function canMoveProfile() {
    // Moving an existing surface is local: its verified visit, not a network
    // response, owns this action (also while loading or showing Retry).
    return Boolean(canpin && onpinchange && !profile && !onback && !masked &&
      infoAlive && profileJobPeer === peerId && slot === accountSlot && profileJob && accountJobIsCurrent(profileJob));
  }

  async function changePinnedMode(pinned: boolean) {
    if (!canMoveProfile() || pinned === docked || !panelEl) return;
    const panel = panelEl;
    const before = panel.getBoundingClientRect();
    const scroller = contentEl;
    const scrollTop = scroller?.scrollTop ?? 0;
    const sequence = ++modeAnimationSequence;
    onpinchange?.(pinned);
    await tick();
    if (sequence !== modeAnimationSequence || !panel.isConnected || !canMoveProfile()) return;
    if (scroller?.isConnected) scroller.scrollTop = scrollTop;
    if (!isUiMotionAllowed() || typeof panel.animate !== "function") return;
    const after = panel.getBoundingClientRect();
    const x = before.left - after.left;
    const y = before.top - after.top;
    if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
    const animation = panel.animate([
      { transform: `translate(${x}px, ${y}px)` },
      { transform: "translate(0, 0)" },
    ], { duration: uiMotionDuration(200), easing: "cubic-bezier(.2,.8,.2,1)" });
    animation.onfinish = () => { animation.cancel(); };
  }

  function headerPointerDown(event: PointerEvent) {
    if (!canMoveProfile() || event.button !== 0 || event.isPrimary === false || headerPointer) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest("button, a, input, select, textarea, [role=button], [contenteditable=true], [data-no-profile-drag]")) return;
    const header = event.currentTarget;
    if (!(header instanceof HTMLElement)) return;
    headerPointer = { id: event.pointerId, x: event.clientX, y: event.clientY, header };
    try { header.setPointerCapture(event.pointerId); } catch { /* Detached test surfaces and old WebViews may not support capture. */ }
  }

  function headerPointerMove(event: PointerEvent) {
    if (!headerPointer || event.pointerId !== headerPointer.id) return;
    const dx = event.clientX - headerPointer.x;
    const dy = event.clientY - headerPointer.y;
    if (!headerDragging) {
      if (Math.abs(dy) >= 7 && Math.abs(dy) >= SWIPE_AXIS_RATIO * Math.abs(dx)) {
        clearHeaderPointer();
        return;
      }
      if (Math.abs(dx) >= 7 && Math.abs(dx) >= SWIPE_AXIS_RATIO * Math.abs(dy)) {
        headerDragging = true;
      }
    }
    if (headerDragging) event.preventDefault();
  }

  function clearHeaderPointer() {
    const pointer = headerPointer;
    headerPointer = null;
    headerDragging = false;
    if (pointer) {
      try { if (pointer.header.hasPointerCapture(pointer.id)) pointer.header.releasePointerCapture(pointer.id); } catch { /* Capture may already be lost. */ }
    }
  }

  function headerPointerUp(event: PointerEvent) {
    const pointer = headerPointer;
    if (!pointer || event.pointerId !== pointer.id) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    const threshold = Math.max(56, Math.min(96, (panelEl?.clientWidth || 360) * .16));
    const dragged = Math.abs(dx) >= threshold && Math.abs(dx) >= SWIPE_AXIS_RATIO * Math.abs(dy);
    clearHeaderPointer();
    if (!dragged || !canMoveProfile()) return;
    event.preventDefault();
    event.stopPropagation();
    if (docked) {
      if (dx < 0) void changePinnedMode(false);
      else onclose();
    } else if (dx > 0) {
      void changePinnedMode(true);
    }
  }

  function togglePinnedFromHeader(event: MouseEvent) {
    const target = event.target;
    if (!canMoveProfile() || !(target instanceof Element) || target.closest("button, a, input, select, textarea, [role=button], [contenteditable=true], [data-no-profile-drag]")) return;
    void changePinnedMode(!docked);
  }

  /** Bumped when the peer changes or unmounts so stale responses are ignored. */
  let generation = 0;

  function resolvePendingLinkConfirm(allow: boolean) {
    const currentConfirm = activeLinkConfirm;
    if (!currentConfirm) return;
    activeLinkConfirm = null;
    pendingLinkConfirm = null;
    currentConfirm.resolve(allow);
  }

  // A visible panel belongs to the visit that loaded the profile. Starting a
  // new job on a stale panel would accept a switch away and back to this slot.
  function profileIsCurrent(gen = generation): boolean {
    return infoAlive && gen === generation && slot === accountSlot &&
      info?.id === peerId && accountJobIsCurrent(profileJob);
  }

  function displayedIsCurrent() {
    return infoAlive && displayed?.id === peerId && !!profileJob && accountJobIsCurrent(profileJob);
  }

  /** Only accepted, full peer_info data from this exact account visit may
   * constrain a dialog-list destructive action. A partial summary is not a
   * verified peer and must not override a fresher row. */
  export function verifiedDeletionPeer(id: number, targetSlot: string): Pick<PeerInfo, "id" | "kind" | "title"> | null {
    if (masked || !info || info.id !== id || targetSlot !== accountSlot || !profileIsCurrent()) return null;
    return { id: info.id, kind: info.kind, title: info.title };
  }

  function groupProfileCurrent() {
    return profileIsCurrent() && info?.kind === "group";
  }

  function memberTitle(member: GroupMemberRow) {
    const name = sanitizeDisplayLabel(`${member.firstName} ${member.lastName}`).trim();
    return name || (member.username && `@${sanitizeDisplayLabel(member.username)}`) || `ID ${member.id}`;
  }

  function openMember(member: GroupMemberRow) {
    if (membersOpen && groupProfileCurrent() && members.includes(member)) {
      onopenchat?.({ id: member.id, title: memberTitle(member) });
    }
  }

  function toggleGroupMembers() {
    if (!groupProfileCurrent()) return;
    if (membersOpen) {
      membersOpen = false;
      return;
    }
    membersOpen = true;
    if (!membersLoaded || membersError) void loadGroupMembers();
  }

  async function loadGroupMembers() {
    if (membersLoading || !membersOpen || !groupProfileCurrent()) return;
    const gen = generation;
    const job = profileJob;
    membersLoading = true;
    membersError = "";
    try {
      const result = await api.groupMembers(peerId, 200, accountSlot);
      if (gen !== generation || !accountJobIsCurrent(job)) return;
      members = result ?? [];
      membersLoaded = true;
    } catch (err) {
      if (gen === generation && accountJobIsCurrent(job)) {
        membersError = describeError(err);
      }
    } finally {
      if (gen === generation) membersLoading = false;
    }
  }

  $effect(() => {
    const id = peerId;
    void slot;
    void infoRetry;
    const gen = ++generation;
    const request = startAccountJob(accountSlot);
    // A mask/retry restarts the profile read but is not a new account/peer.
    // Keep the coarse restriction in that case: clearing it could expose
    // an older exact cache entry on unmask. A real account/peer visit is new.
    if (!presenceFenceOwner || presenceFenceOwner.peerId !== id ||
        presenceFenceOwner.slot !== slot || presenceFenceOwner.epoch !== request.epoch) {
      presenceFence = null;
      presenceFenceOwner = { peerId: id, slot, epoch: request.epoch };
    }
    profileJob = request;
    profileJobPeer = id;
    let current = true;
    const profileCurrent = () => current && gen === generation &&
      slot === accountSlot && accountJobIsCurrent(request);
    info = null;
    countsBusy = false;
    countsError = "";
    seen = null;
    observedActivity = null;
    clearActivityPress();
    suppressLongPressClick = false;
    suppressDragClickUntil = 0;
    activityExpanded = false;
    scamMatch = null;
    error = "";
    active = null;
    activityOpen = false;
    pageLimits = {};
    pages = {};
    saved = {};
    viewer = null;
    senderHistory = [];
    senderReturn = null;
    scrollPositions = {};
    avatarViewerOpen = false;
    muteError = "";
    muteBusy = false;
    blockBusy = false;
    blockError = "";
    checkedPrivacy = null;
    checkingPrivacy = false;
    privacyError = false;
    quoteAuthors = new Map();
    quoteError = false;
    phoneRevealed = false;
    membersOpen = false;
    members = [];
    membersLoaded = false;
    membersLoading = false;
    membersError = "";
    technicalOpen = false;
    signedGiftOpen = false;
    failedLink = null;
    adminAuditOpen = false;
    profileQr = null;
    copiedField = null;
    if (copiedFieldTimer) {
      clearTimeout(copiedFieldTimer);
      copiedFieldTimer = null;
    }
    linkOpenSeq += 1;
    linkConfirmReturn = null;
    resolvePendingLinkConfirm(false);
    if (masked || !profileCurrent()) return;
    const finishMuteRead = beginProfileMuteRead?.(id);
    api.peerInfo(id, accountSlot).then(
      (result) => {
        if (!profileCurrent()) return;
        if (!result || result.id !== id) {
          finishMuteRead?.();
          error = "Не удалось получить данные профиля.";
          return;
        }
        if (!profilePeerKindIsConsistent(result, summary?.id === id ? summary.kind : undefined)) {
          finishMuteRead?.();
          error = "Не удалось подтвердить тип профиля.";
          return;
        }
        const observedMuted = finishMuteRead?.(result.kind === "saved" ? undefined : result.muted);
        // Retain the winning observation as the profile's fallback too, so a
        // subsequent removal of the resident row cannot revive a stale result.
        info = observedMuted === undefined ? result : { ...result, muted: observedMuted };
        if (result.kind === "user") {
          scheduleSeen();
          document.addEventListener("visibilitychange", onVisibility);
        }
      },
      (err) => {
        finishMuteRead?.();
        if (profileCurrent()) error = describeError(err);
      },
    );

    // Last-seen is supplementary: do not add it to the dock's critical path.
    // The request starts only while visible, at browser idle when available.
    let requested = false;
    let idleHandle: number | null = null;
    let fallbackHandle: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let activityInFlight = false;
    let dirtyActivity = true;
    const visible = () => document.visibilityState === "visible";
    const activityCurrent = () => profileCurrent() && !masked && info?.id === id && info.kind === "user";
    const refresh = () => {
      refreshTimer = null;
      if (!activityCurrent() || !visible() || activityInFlight || !dirtyActivity) return;
      dirtyActivity = false;
      activityInFlight = true;
      // Preserve the newest completed snapshot while a subsequent request is
      // queued; serializing requests prevents stale responses from overtaking.
      api.userApproxActivity(id, accountSlot, true).then(
        result => { if (activityCurrent()) observedActivity = result; },
        () => {},
      ).finally(() => {
        activityInFlight = false;
        scheduleRefresh();
      });
    };
    const scheduleRefresh = () => {
      if (!requested || !activityCurrent() || !visible() || activityInFlight || !dirtyActivity || refreshTimer !== null) return;
      // Coalesce for a fixed interval; continuous signals cannot reset it.
      refreshTimer = setTimeout(refresh, 150);
    };
    const unsubscribe = subscribePeerActivitySignal(accountSlot, id, () => {
      dirtyActivity = true;
      scheduleRefresh();
    });
    const loadSeen = () => {
      idleHandle = null;
      fallbackHandle = null;
      if (!activityCurrent() || requested || !visible()) return;
      requested = true;
      refresh();
      api.contactLastSeen(id, accountSlot).then(
        result => { if (activityCurrent()) seen = result; },
        () => {},
      );
    };
    const scheduleSeen = () => {
      if (!activityCurrent() || requested || !visible()) return;
      if (idleHandle !== null || fallbackHandle !== null) return;
      if (typeof window.requestIdleCallback === "function") {
        idleHandle = window.requestIdleCallback(loadSeen, { timeout: 1000 });
      } else {
        fallbackHandle = setTimeout(loadSeen, 0);
      }
    };
    const onVisibility = () => {
      scheduleSeen();
      scheduleRefresh();
    };
    return () => {
      current = false;
      finishMuteRead?.();
      unsubscribe();
      if (generation === gen) generation++;
      linkOpenSeq += 1;
      linkConfirmReturn = null;
      resolvePendingLinkConfirm(false);
      document.removeEventListener("visibilitychange", onVisibility);
      if (idleHandle !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleHandle);
      }
      if (fallbackHandle !== null) clearTimeout(fallbackHandle);
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
  });

  $effect(() => {
    const id = peerId;
    const currentSlot = slot;
    void infoRetry;
    const enabled = settings.scamRegistryEnabled;
    scamMatch = null;
    if (masked || !enabled) return;
    let current = true;
    const gen = generation;
    const job = startAccountJob(currentSlot);
    api.scamRegistryLookup(String(id)).then(
      (match) => {
        if (
          !current ||
          gen !== generation ||
          id !== peerId ||
          currentSlot !== slot ||
          !accountJobIsCurrent(job)
        ) {
          return;
        }
        scamMatch = match ?? null;
      },
      () => {
        if (
          current &&
          gen === generation &&
          id === peerId &&
          currentSlot === slot &&
          accountJobIsCurrent(job)
        ) {
          scamMatch = null;
        }
      },
    );
    return () => {
      current = false;
    };
  });

  const title = $derived(
    !displayed
      ? ""
      : displayed.kind === "saved" && !profile
        ? "Избранное"
        : sanitizeDisplayLabel(displayed.title) || "Без названия",
  );
  const person = $derived(displayed?.kind === "user" || (profile && displayed?.kind === "saved"));
  const showcase = $derived(person ? info?.showcase : undefined);
  // Server expiry timestamps need one wake, not a second polling clock.
  // Refresh after standby and remove the visibility listener at expiry, too.
  function watchExpiry(until: number | undefined, expired: () => void) {
    if (until === undefined || !Number.isSafeInteger(until) || until * 1000 <= Date.now()) return;
    const expiresAt = until * 1000;
    let timer: ReturnType<typeof setTimeout>;
    function stop() {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    }
    function schedule() {
      clearTimeout(timer);
      const delay = expiresAt - Date.now();
      if (delay <= 0) { stop(); expired(); }
      else timer = setTimeout(schedule, Math.min(delay, 2_147_483_647));
    }
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return stop;
  }
  let emojiExpiryTick = $state(0);
  $effect(() => watchExpiry(!masked && info?.id === peerId ? info.emojiStatus?.until : undefined,
    () => { emojiExpiryTick++; }));
  const activeEmojiStatus = $derived.by(() => {
    void emojiExpiryTick;
    if (masked || !info || info.id !== peerId) return null;
    if (info.kind === "saved" && !profile) return null;
    const status = info.emojiStatus;
    if (!status || !status.documentId) return null;
    if (status.until !== undefined && status.until <= Math.max(now, Math.floor(Date.now() / 1000))) return null;
    return status;
  });
  const profileTint = $derived(info ? (showcase?.accent ?? fallbackPeerTint(info.id)) : undefined);
  const showcaseCurrent = () => !masked && profileIsCurrent();
  const livePresence = $derived(summary?.id === peerId && slot === accountSlot ? summary.presence : null);
  const showPresence = $derived(!masked && !profile && info?.id === peerId && info.kind === "user" &&
    !info.technical?.flags.includes("bot") && profileIsCurrent());
  let presenceExpiryTick = $state(0);
  $effect(() => watchExpiry(showPresence && livePresence?.kind === "online" ? livePresence.at : undefined,
    () => { presenceExpiryTick++; }));
  const presenceNow = $derived.by(() => {
    void presenceExpiryTick;
    return livePresence?.kind === "online" ? Math.max(now, Math.floor(Date.now() / 1000)) : now;
  });
  const online = $derived(showPresence && livePresence?.kind === "online" && livePresence.at > presenceNow);
  // Only a valid offline status contains an exact visit instant. A coarse
  // cached status may carry an old positive timestamp (the SQLite upsert
  // preserves it when Telegram omits the time), and an online timestamp is an
  // expiry. Neither identifies when this person was last active.
  function validVisit(at: number): boolean {
    return Number.isSafeInteger(at) && at > 0 && at <= Math.floor(Date.now() / 1000);
  }
  $effect(() => {
    // The account-scoped summary can arrive before full peer_info. Learn
    // its restriction already then: the row may be evicted during loading.
    void presenceNow;
    if (masked || profile || slot !== accountSlot || summary?.id !== peerId ||
        summary.kind !== "user" || profileJobPeer !== peerId || !profileJob ||
        !accountJobIsCurrent(profileJob)) return;
    const p = livePresence;
    if (!p) return;
    if (p.kind === "offline") {
      // Only a new valid exact status can remove a previous coarse fence.
      presenceFence = validVisit(p.at) ? null : "unavailable";
    } else {
      presenceFence = p.kind === "online" ? "recently" : p.kind;
    }
  });
  const exactVisit = $derived.by(() => {
    void presenceNow;
    if (!showPresence) return null;
    if (livePresence) {
      return livePresence.kind === "offline" && validVisit(livePresence.at)
        ? { at: livePresence.at, live: true } : null;
    }
    // A prior cached timestamp cannot reveal a visit after Telegram returned
    // a coarse/hidden status, even if the authoritative dialog was evicted.
    if (presenceFence) return null;
    return seen?.kind === "offline" && validVisit(seen.at) ? { at: seen.at, live: false } : null;
  });
  const heroUsername = $derived(info?.username ? "@" + sanitizeDisplayLabel(info.username).replace(/^@/, "") : "");
  const actionNames: Record<LookerAction, string> = {
    status: "Посещение", typing: "Набор текста", voice: "Запись голосового", round: "Запись кружка",
    video: "Отправка видео", photo: "Отправка фото", file: "Отправка файла", sticker: "Выбор стикера",
    message: "Сообщение", read: "Прочтение", reaction: "Реакция",
  };
  let activityExpanded = $state(false);
  let activityPressing = $state(false);
  let activityPeekEl = $state<HTMLButtonElement>();
  let activityPressTimer: ReturnType<typeof setTimeout> | null = null;
  let activityPressOrigin: { x: number; y: number } | null = null;
  let suppressLongPressClick = false;
  let suppressDragClickUntil = 0;
  function clearActivityPress() {
    if (activityPressTimer) clearTimeout(activityPressTimer);
    activityPressTimer = null;
    activityPressing = false;
  }
  function beginActivityPress(event: PointerEvent) {
    if (event.button !== 0) return;
    clearActivityPress();
    suppressLongPressClick = false;
    suppressDragClickUntil = 0;
    activityPressing = true;
    activityPressOrigin = { x: event.clientX, y: event.clientY };
    activityPressTimer = setTimeout(() => {
      activityPressOrigin = null;
      activityPressing = false;
      suppressLongPressClick = true;
      activityExpanded = !activityExpanded;
      activityPressTimer = null;
    }, 320);
  }
  function finishActivityPress(event?: PointerEvent) {
    if (event?.type === "pointermove") {
      if (activityPressOrigin && Math.hypot(event.clientX - activityPressOrigin.x, event.clientY - activityPressOrigin.y) > 10) {
        clearActivityPress();
        suppressDragClickUntil = performance.now() + 350;
        activityPressOrigin = null;
      }
      return;
    }
    if (event?.type === "pointercancel") {
      suppressLongPressClick = false;
    }
    clearActivityPress();
    activityPressOrigin = null;
  }
  onDestroy(() => {
    clearActivityPress();
    activityPressOrigin = null;
  });
  type ActivityEvidenceRow = {
    at: number;
    action: LookerAction;
    source: string;
    sourceKind: "telegram" | "saved-telegram" | "looker" | "local";
    peerId?: number;
    chatTitle?: string;
    peerKind?: PeerInfo["kind"];
    messageId?: number;
    topicId?: number;
    emoji?: string;
    slot?: string;
    key: string;
  };
  function activityActionText(row: ActivityEvidenceRow): string {
    return row.action === "reaction" ? formatLookerReactionLabel(row.emoji) : actionNames[row.action];
  }
  function openActivitySource(row: ActivityEvidenceRow) {
    if (masked || !profileIsCurrent() || row.slot !== accountSlot || !row.peerId || !onopenchat) return;
    if (!Number.isSafeInteger(row.peerId)) return;
    const target: Parameters<NonNullable<typeof onopenchat>>[0] = { id: row.peerId };
    if (row.peerKind) target.kind = row.peerKind;
    else target.resolveKind = true;
    if (row.messageId && Number.isSafeInteger(row.messageId) && row.messageId > 0) target.messageId = row.messageId;
    if (row.topicId && Number.isSafeInteger(row.topicId) && row.topicId > 0) target.topicId = row.topicId;
    if (row.chatTitle) target.title = row.chatTitle;
    onopenchat(target);
  }
  const activityRows = $derived.by(() => {
    const rows: ActivityEvidenceRow[] = [];
    const keys = new Set<string>();
    if (!showPresence || !profileIsCurrent()) return rows;
    // `now` is a coarse display clock, not a proof of an activity instant.
    // Always reject future evidence against wall time, even if an old parent
    // tick is ahead after a backwards system-clock adjustment.
    void now;
    const observedNow = Math.floor(Date.now() / 1000);
    function add(row: Omit<ActivityEvidenceRow, "key">, origin: string) {
      if (!Number.isSafeInteger(row.at) || row.at <= 0 || row.at > observedNow) return;
      const key = [accountSlot, peerId, origin, row.action, row.peerId ?? "", row.topicId ?? "", row.messageId ?? "", row.at].join(":");
      if (keys.has(key)) return;
      keys.add(key);
      rows.push({ ...row, key });
    }
    // Never unhide an old precise visit via a historical status event after
    // the current Telegram status becomes coarse/hidden. Ordinary observed
    // actions in the already accessible chats stay distinct from presence.
    if (exactVisit) add({
      at: exactVisit.at, action: "status",
      source: exactVisit.live ? "Точный статус Telegram" : "Сохранённый статус Telegram",
      sourceKind: exactVisit.live ? "telegram" : "saved-telegram",
    }, "status");
    if (settings.theLookerEnabled) {
      for (const item of getLookerHistory(accountSlot, peerId)) {
        if (item.action === "status") continue;
        const cleanTitle = sanitizeDisplayLabel(item.chatTitle);
        const chat = item.direct ? "Личная переписка" : `«${cleanTitle}»`;
        add({
          at: Math.floor(item.at / 1000),
          action: item.action,
          source: `TheLooker · ${chat}`, sourceKind: "looker",
          peerId: item.peerId,
          chatTitle: cleanTitle,
          messageId: item.messageId,
          topicId: item.topicId,
          emoji: item.emoji,
          slot: accountSlot,
        }, "live");
      }
    }
    const event = observedActivity;
    if (event?.source === "group" || event?.source === "dm") {
      const chatTitle = sanitizeDisplayLabel(event.chatTitle || "");
      const chat = event.source === "dm" ? "Личная переписка" : chatTitle ? `«${chatTitle}»` : "Общая группа";
      const sourcePeer = event.peerId ?? undefined;
      const sourceMessage = event.messageId ?? undefined;
      const sameLive = rows.find(r => r.action === "message" && (
        sourcePeer && sourceMessage
          ? r.peerId === sourcePeer && r.messageId === sourceMessage
          : r.at === event.at && r.source.endsWith(`· ${chat}`)
      ));
      const peerKind = event.peerKind === "user" || event.peerKind === "saved" ||
        event.peerKind === "group" || event.peerKind === "channel" ? event.peerKind : undefined;
      if (sameLive) {
        sameLive.peerKind ??= peerKind;
        sameLive.topicId ??= event.topicId ?? undefined;
      } else add({
        at: event.at, action: "message", source: chat, sourceKind: "local", peerId: sourcePeer, peerKind,
        messageId: sourceMessage, topicId: event.topicId ?? undefined,
        chatTitle, slot: accountSlot,
      }, "cache");
    } else if (event?.source === "read") add({
      at: event.at, action: "read", source: "Отметка о прочтении в личном чате", sourceKind: "local",
      peerId: event.peerId ?? undefined, peerKind: "user", slot: accountSlot,
    }, "cache");
    rows.sort((a, b) => b.at - a.at);
    return rows;
  });

  function activityPeekText(row: ActivityEvidenceRow): string {
    const clock = Math.floor(Date.now() / 1000);
    const dateTime = (dayKey(row.at) === dayKey(clock) ? "" : formatShortDate(row.at) + " ") + formatTime(row.at);
    // Keep an exact Telegram visit visibly separate from approximate activity
    // based on an actual local observation: neither changes the server status.
    switch (row.sourceKind) {
      case "telegram":
      case "saved-telegram":
        return `(${dateTime})`;
      case "looker":
      case "local":
        return `(~${dateTime})`;
    }
  }

  function activityPeekSourceSuffix(row: ActivityEvidenceRow): string {
    switch (row.sourceKind) {
      case "telegram": return " · Telegram";
      case "saved-telegram": return " · ранее";
      case "looker": return " · TheLooker";
      case "local": return " · по чату";
    }
  }

  function activityPeekDescription(row: ActivityEvidenceRow): string {
    const source = row.sourceKind === "looker" ? "Наблюдение TheLooker" :
      row.sourceKind === "local" ? "Приблизительная активность по данным чата" : row.source;
    return `${activityActionText(row)}, ${formatDay(row.at)} ${formatTime(row.at)} · ${source}. Нажмите, чтобы показать или скрыть подробности`;
  }

  $effect(() => {
    const cur = info;
    pluginProfileRows = [];
    if (!cur || !pluginEngine.hasProfileHooks) {
      return;
    }
    let alive = true;
    const gen = generation;
    void pluginEngine
      .runProfileRender({
        peerId: cur.id,
        kind: cur.kind,
        title: cur.title || "",
        username: cur.username ?? null,
      })
      .then((rows) => {
        if (alive && profileIsCurrent(gen)) {
          pluginProfileRows = rows;
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  });

  function plural(n: number, one: string, few: string, many: string): string {
    const tens = n % 100;
    const ones = n % 10;
    if (tens >= 11 && tens <= 14) return many;
    if (ones === 1) return one;
    if (ones >= 2 && ones <= 4) return few;
    return many;
  }

  const subtitle = $derived.by(() => {
    if (!info) return "";
    if (profile) return "Мой профиль";
    if (info.kind === "user") {
      if (info.technical?.flags.includes("bot")) return "Бот";
      if (online) return "Сейчас в сети";
      if (!showPresence) return "Статус недоступен";
      if (livePresence) {
        // Invalid exact timestamps must not look like “только что”.
        if (livePresence.kind !== "offline" || exactVisit) return presenceText(livePresence, presenceNow);
        return "Статус недоступен";
      }
      if (presenceFence) {
        return presenceFence === "unavailable" ? "Статус недоступен" : presenceText({ kind: presenceFence, at: 0 }, now);
      }
      if (seen) {
        if (exactVisit) return presenceText({ kind: "offline", at: exactVisit.at }, now);
        if (seen.kind === "recently" || seen.kind === "week" || seen.kind === "month" || seen.kind === "hidden") {
          return presenceText({ kind: seen.kind, at: seen.at }, now);
        }
      }
      return "Статус недоступен";
    }
    if (info.kind === "saved") return "Избранное";
    if (info.members == null) return info.kind === "channel" ? "Канал" : "Группа";
    const n = info.members;
    const fmt = formatCount(n);
    if (info.kind === "channel") return `${fmt} ${plural(n, "подписчик", "подписчика", "подписчиков")}`;
    const text = `${fmt} ${plural(n, "участник", "участника", "участников")}`;
    return info.online ? `${text}, ${formatCount(info.online)} в сети` : text;
  });

  // Changing the title or loading details must not restart a calendar query.
  const displayedKind = $derived(displayed?.kind ?? "user");
  const isGroupLike = $derived(displayedKind === "group" || displayedKind === "channel");
  const peerGenitive = $derived(displayedKind === "group" ? "группы" : displayedKind === "channel" ? "канала" : "профиля");
  const peerAccusative = $derived(displayedKind === "group" ? "группу" : displayedKind === "channel" ? "канал" : "профиль");
  const peerOverview = $derived(displayedKind === "group" ? "О группе" : displayedKind === "channel" ? "О канале" :
    profile ? "Мой профиль" : person || onback ? "Профиль" : "Информация");
  const backToOverview = $derived(isGroupLike ? `Вернуться к информации ${displayedKind === "group" ? "о группе" : "о канале"}` : "Вернуться в профиль");
  const pinPanelLabel = $derived(isGroupLike ? `сведения ${displayedKind === "group" ? "о группе" : "о канале"}` : "профиль");
  const deletionTypeConflict = $derived(Boolean(info && summary?.id === info.id && summary.kind !== info.kind));
  function deleteVerifiedChat() {
    if (!info || !ondeletechat || masked || profile || info.kind === "saved" || deletionTypeConflict || !profileIsCurrent()) return;
    ondeletechat({ id: info.id, kind: info.kind, title: info.title });
  }

  const activityFiltered = $derived(pluginEngine.hasMessageFilters && !isChatFilterExcluded(displayedKind, settings));
  const canMute = $derived(!!info && !profile && info.kind !== "saved");
  const shareLink = $derived(
    info?.username ? `https://t.me/${info.username}` : (info?.inviteLink ?? null),
  );
  const telegramWarnings = $derived(info?.telegramWarnings ?? null);

  function birthdayText(value: string): string {
    const [day, month, year] = value.split(".");
    const d = Number(day);
    const name = MONTHS[Number(month) - 1];
    if (!name || !Number.isFinite(d) || d <= 0) return value;
    return year ? `${d} ${name} ${year}` : `${d} ${name}`;
  }

  let countsBusy = $state(false);
  let countsError = $state("");

  async function retryCounts(event: MouseEvent) {
    if (!info?.mediaUnavailable || countsBusy || !showcaseCurrent()) return;
    const gen = generation;
    const button = event.currentTarget;
    countsBusy = true;
    countsError = "";
    try {
      const media = await api.peerMediaCounts(peerId, accountSlot);
      if (!profileIsCurrent(gen) || masked || !info) return;
      const restore = document.activeElement === button;
      info = { ...info, media, mediaUnavailable: false };
      if (restore) {
        await tick();
        if (profileIsCurrent(gen) && !masked && home && document.activeElement === document.body) {
          (panelEl?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]') ??
            panelEl?.querySelector<HTMLElement>(".profile-home"))?.focus();
        }
      }
    } catch (err) {
      if (profileIsCurrent(gen) && !masked) countsError = describeError(err);
    } finally {
      if (profileIsCurrent(gen)) countsBusy = false;
    }
  }

  const tabs = $derived.by(() => {
    if (!info) return [];
    const counts: Record<SharedKind, number> = { media: 0, gif: 0, file: 0, link: 0, voice: 0, audio: 0 };
    for (const { kind, count } of info.media) {
      counts[kind] += count;
    }
    return TAB_ORDER.filter((kind) => counts[kind] > 0).map((kind) => ({
      kind,
      label: TAB_LABELS[kind],
      icon: TAB_ICONS[kind],
      count: counts[kind],
    }));
  });

  // Each section owns a scroll offset. Mount only the visible media grid, even
  // after the user has visited all five categories in a long conversation.
  function select(kind: SharedKind | null, activity = false) {
    if (active === kind && activityOpen === activity) {
      const target = panelEl?.querySelector<HTMLElement>(home ? ".profile-scroll" : ".content.showing");
      if (target?.scrollTop) {
        if (isUiMotionAllowed()) target.scrollTo({ top: 0, behavior: "smooth" });
        else target.scrollTop = 0;
      }
      return;
    }
    failedLink = null;
    linkOpenSeq++;
    signedGiftOpen = false;
    const previous = active;
    if (previous && contentEl) scrollPositions[previous] = contentEl.scrollTop;
    active = kind;
    activityOpen = activity;
    quoteError = false;
    void tick().then(() => {
      if (active !== kind || activityOpen !== activity || !displayedIsCurrent()) return;
      if (kind && contentEl) contentEl.scrollTop = scrollPositions[kind] ?? 0;
      if (home) panelEl?.querySelector<HTMLElement>(".profile-home")?.focus();
    });
  }

  function openActivity(event: MouseEvent) {
    if (!displayedIsCurrent()) return;
    const entering = !activityOpen;
    select(null, true);
    if (entering && event.detail === 0) void tick().then(() => {
      if (activityOpen && displayedIsCurrent()) {
        panelEl?.querySelector<HTMLElement>('.content.activity-scroll .activity .sources button[aria-pressed="true"]')?.focus();
      }
    });
  }

  function jumpToMessage(messageId: number, topicId?: number) {
    if (!displayed || !displayedIsCurrent() || !Number.isSafeInteger(messageId) || messageId <= 0) return;
    const topic = displayed.kind === "group" && topicId != null && Number.isSafeInteger(topicId) && topicId > 0 ? { topicId } : {};
    onopenchat?.({ id: displayed.id, kind: displayed.kind, title, photoId: displayed.photoId, messageId, ...topic });
  }

  $effect(() => {
    const kind = active;
    void visibilityVersion;
    if (kind && sharedReady && !pages[kind]) untrack(() => void loadMore(kind));
  });

  // Limit automatic paging per category. Audio players and rich links cost
  // more per item than a thumbnail. Keep older messages one action away.
  const batchCaps: Record<SharedKind, number> = { media: 240, gif: 240, audio: 60, voice: 60, file: 120, link: 120 };
  let pageLimits = $state.raw<Partial<Record<SharedKind, number>>>({});
  function pageLimit(kind: SharedKind) {
    return pageLimits[kind] ?? batchCaps[kind];
  }
  function showMore() {
    if (!active || !showcaseCurrent() || current.loading || current.done) return;
    if (current.items.length >= pageLimit(active)) {
      pageLimits = { ...pageLimits, [active]: pageLimit(active) + batchCaps[active] };
    }
    void loadMore(active);
  }

  async function loadMore(kind: SharedKind) {
    if (document.visibilityState !== "visible" || active !== kind || !sharedReady) return;
    const job = profileJob;
    if (slot !== accountSlot || !accountJobIsCurrent(job)) return;
    const page = pages[kind] ?? EMPTY;
    if (page.loading || page.done) return;
    if (page.items.length >= pageLimit(kind)) return;
    const gen = generation;
    const id = peerId;
    pages = { ...pages, [kind]: { ...page, loading: true, error: "" } };
    const last = page.items.length ? page.items[page.items.length - 1].id : null;
    try {
      const batch = await api.sharedMedia(id, kind, last, 60, accountSlot);
      if (gen !== generation || id !== peerId || !accountJobIsCurrent(job)) return;
      const old = pages[kind] ?? EMPTY;
      // Telegram search pages run from newer to older. Keep the cursor
      // exclusive even if a boundary message is repeated. De-duplicate only
      // this batch so long histories never need a second full-size index.
      const unique = new Map<number, Message>();
      for (const message of batch) {
        if (message.peerId !== id || (last !== null && message.id >= last)) continue;
        unique.set(message.id, message);
      }
      const added = [...unique.values()].sort((a, b) => b.id - a.id);
      pages = {
        ...pages,
        [kind]: { items: added.length ? [...old.items, ...added] : old.items, done: !added.length, loading: false, error: "" },
      };
    } catch (err) {
      if (gen !== generation || id !== peerId || !accountJobIsCurrent(job)) return;
      const old = pages[kind] ?? EMPTY;
      pages = { ...pages, [kind]: { ...old, loading: false, done: false, error: describeError(err) } };
    }
  }

  function retryPage(kind: SharedKind) {
    const page = pages[kind] ?? EMPTY;
    if (page.loading) return;
    pages = { ...pages, [kind]: { ...page, done: false, error: "" } };
    void loadMore(kind);
  }

  const current = $derived(active ? (pages[active] ?? EMPTY) : EMPTY);

  // Keep the unfiltered cursor and page cache. Changing a block or a setting
  // must never re-download earlier pages, skip a page or flash a hidden row.
  const shared = $derived.by(() => {
    if (!sharedReady) return { visible: [], missing: [] };
    const peers = sharedPrivacy?.hideBlockedMessages ? blockedPeersFor(accountSlot) : null;
    if (!peers?.size) return { visible: current.items, missing: [] };
    const loaded = new Map<number, QuoteAuthor>();
    if (sharedPrivacy?.hideBlockedReplies) {
      for (const page of Object.values(pages)) {
        for (const item of page.items) loaded.set(item.id, item);
      }
    }
    return filterSharedContent(current.items, peers, !!sharedPrivacy?.hideBlockedReplies, loaded, quoteAuthors);
  });

  function isSharedVisible(message: Message) {
    return shared.visible.some((row) => row.id === message.id && row.peerId === message.peerId);
  }

  $effect(() => {
    if (viewer && (!isSharedVisible(viewer) || messageCacheState(accountSlot, viewer.peerId, viewer.id))) closeViewer();
    if (pendingLinkConfirm?.source && !isSharedVisible(pendingLinkConfirm.source)) resolvePendingLinkConfirm(false);
  });

  $effect(() => {
    void visibilityVersion;
    if (quoteError || !shared.missing.length || document.visibilityState !== "visible") return;
    const gen = generation;
    if (!profileIsCurrent(gen)) return;
    // The local quote cache accepts at most 64 ids per call. No network fetch.
    const ids = shared.missing.slice(0, 64);
    let live = true;
    void api.quotePreviews(peerId, ids, accountSlot).then((rows) => {
      if (!live || !profileIsCurrent(gen)) return;
      const next = new Map(quoteAuthors);
      for (const id of ids) next.set(id, null);
      for (const { id, senderId, outgoing } of rows) next.set(id, { senderId, outgoing });
      quoteAuthors = next;
    }, () => {
      if (live && profileIsCurrent(gen)) quoteError = true;
    });
    return () => { live = false; };
  });

  // Infinite scroll: re-armed after every page so a still-visible sentinel loads on.
  $effect(() => {
    const kind = active;
    void visibilityVersion;
    if (!sentinel || !kind || !sharedReady || shared.missing.length || document.visibilityState !== "visible" || current.loading || current.done || current.error) return;
    const observer = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && void loadMore(kind),
      { root: contentEl, rootMargin: "300px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  function onvisibilitychange() {
    if (document.visibilityState !== "visible") return;
    visibilityVersion += 1;
  }

  const currentMuted = $derived(getMuted?.(peerId) ?? info?.muted ?? false);
  async function toggleMute() {
    if (!info || !canMute || muteBusy || !profileIsCurrent()) return;
    const id = peerId;
    const gen = generation;
    const next = !currentMuted;
    muteBusy = true;
    muteError = "";
    info = { ...info, muted: next };
    try {
      if (setMuted) {
        const accepted = await setMuted(id, next);
        if (!profileIsCurrent(gen) || !info) return;
        // A newer live event or local write wins over an older ACK.
        info = { ...info, muted: accepted ?? !next };
        return;
      }
      await api.setMuted(id, next, accountSlot);
      if (!profileIsCurrent(gen)) return;
      onmuted?.(next);
      onpeermuted?.(peerId, next);
    } catch (err) {
      if (!profileIsCurrent(gen)) return;
      if (info) info = { ...info, muted: !next };
      muteError = describeError(err);
    } finally {
      if (gen === generation && id === peerId) muteBusy = false;
    }
  }

  let copiedField = $state<string | null>(null);
  let copiedFieldTimer: ReturnType<typeof setTimeout> | null = null;

  let infoAlive = true;
  // A cleared timer must not fire after the panel closes (or the peer changes).
  $effect(() => () => {
    infoAlive = false;
    if (copiedFieldTimer) clearTimeout(copiedFieldTimer);
  });

  const heroRawId = $derived.by(() => {
    if (!info) return "";
    const techRaw = info.technical?.rawId?.trim();
    if (techRaw && /^[1-9]\d{0,19}$/.test(techRaw)) return techRaw;
    if (!Number.isSafeInteger(info.id) || info.id === 0) return "";
    return extractPeerIdPair(info.id, info.kind).rawId;
  });

  async function copyInfoValue(value: string, label: string) {
    if (!profileIsCurrent()) return;
    const gen = generation;
    if (!navigator.clipboard?.writeText) {
      showToast("Буфер обмена недоступен", "error");
      return;
    }
    try {
      await navigator.clipboard.writeText(value);
      if (!profileIsCurrent(gen)) return;
      copiedField = label;
      if (copiedFieldTimer) clearTimeout(copiedFieldTimer);
      copiedFieldTimer = setTimeout(() => {
        copiedField = null;
        copiedFieldTimer = null;
      }, 1400);
    } catch {
      if (!profileIsCurrent(gen)) return;
      showToast("Не удалось скопировать", "error");
    }
  }

  function openDiscussion() {
    if (!profileIsCurrent() || info?.kind !== "channel") return;
    const discussion = info.linkedDiscussion;
    if (discussion) onopenchat?.({ ...discussion, kind: "group" });
  }

  function technicalJson(profile: PeerInfo, technical: NonNullable<PeerInfo["technical"]>): string {
    const flags = [...technical.flags];
    if (profile.muted) flags.push("muted");
    if (profile.telegramWarnings?.scam) flags.push("scam");
    if (profile.telegramWarnings?.fake) flags.push("fake");
    const discussion = profile.linkedDiscussion;
    // List each field explicitly because profile responses also contain private data.
    return JSON.stringify({
      id: { raw: heroRawId || null, botApi: String(profile.id), type: technical.peerType },
      kind: profile.kind,
      title: profile.title,
      username: profile.username,
      members: profile.members,
      online: profile.online,
      commonChats: profile.commonChats,
      flags,
      linkedDiscussion: discussion ? { id: String(discussion.id), title: discussion.title } : null,
    }, null, 2);
  }

  const shortDate = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
  function attachmentDate(seconds: number) {
    return Number.isFinite(seconds) ? shortDate.format(seconds * 1000) : "";
  }

  // The link itself and the unmodified target are rendered above the excerpt.
  function linkExcerpt(text: string, links: readonly LinkOpenRequest[]) {
    if (links.length !== 1) return text;
    const { href, label } = links[0];
    return text.replace(label || href, "").trim();
  }

  function canSave(message: Message) {
    return !(message.exportProtected || message.ephemeral || message.deleted);
  }

  async function save(message: Message) {
    if (!profileIsCurrent() || message.peerId !== peerId || !isSharedVisible(message) || !canSave(message) ||
        saved[message.id] === "Сохранение…") return;
    const gen = generation;
    saved = { ...saved, [message.id]: "Сохранение…" };
    try {
      const path = await api.saveFile(message.peerId, message.id, accountSlot);
      if (!profileIsCurrent(gen)) return;
      saved = { ...saved, [message.id]: `Сохранено: ${path}` };
    } catch (err) {
      if (!profileIsCurrent(gen)) return;
      saved = { ...saved, [message.id]: describeError(err) };
    }
  }

  $effect(() => {
    if (pendingLinkConfirm && linkConfirmCancelBtn && !linkConfirmOpened) {
      linkConfirmOpened = true;
      if (!linkConfirmReturn) {
        linkConfirmReturn =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      linkConfirmCancelBtn.focus();
    } else if (!pendingLinkConfirm && linkConfirmOpened) {
      linkConfirmOpened = false;
      restoreSharedFocus(linkConfirmReturn);
      linkConfirmReturn = null;
    }
    notifyOverlayMutationSubscribers();
  });

  function trapLinkConfirmTab(event: KeyboardEvent) {
    trapFocusInContainer(event, linkConfirmBoxEl);
  }

  function confirmLinkNavigation(
    decision: Extract<LinkDecision, { kind: "confirm" }>,
    source?: Message,
  ): Promise<boolean> {
    resolvePendingLinkConfirm(false);
    linkConfirmReturn =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return new Promise<boolean>((resolve) => {
      const entry = { decision, resolve, source };
      activeLinkConfirm = entry;
      pendingLinkConfirm = entry;
    });
  }

  function canCopyFailedLink(source?: Message) {
    if (!source) return true;
    const visible = shared.visible.find(row => row.id === source.id && row.peerId === source.peerId);
    return Boolean(visible && canSave(source) && canSave(visible));
  }

  async function openExternalLink(request: LinkOpenRequest, source?: Message) {
    if (!profileIsCurrent() || (source && !isSharedVisible(source))) return;
    const linkOpts = {
      mode: settings.linkGuardMode,
      allowlist: settings.linkGuardAllowlist,
    };
    const gen = generation;
    const id = peerId;
    const currentSlot = slot;
    const job = startAccountJob(currentSlot);
    failedLink = null;
    const seq = ++linkOpenSeq;
    const isCurrent = () =>
      !masked && sender === undefined && profileIsCurrent(gen) &&
      id === peerId &&
      currentSlot === slot &&
      accountJobIsCurrent(job) &&
      seq === linkOpenSeq && (!source || isSharedVisible(source));

    let clean = getUrlCleanerForOpen(request.href);
    try {
      if (typeof clean !== "function") clean = await clean;
    } catch {
      return;
    }
    if (!isCurrent()) return;
    const decision = assessLinkForOpen(request, linkOpts, clean);
    if (decision.kind === "reject") return;

    await openCheckedLink(decision, (next) => confirmLinkNavigation(next, source), isCurrent, async (href) => {
      try {
        await api.openCheckedExternalUrl(href);
      } catch {
        if (isCurrent()) failedLink = { href, current: isCurrent, source };
      }
    });
  }

  function fileTitle(message: Message): string {
    if (message.kind === "round") return "Видеокружок";
    if (message.kind === "voice") return [attachmentDate(message.date), formatTime(message.date)].filter(Boolean).join(" · ") || "Голосовое сообщение";
    return sanitizeDisplayLabel(message.fileName) || (message.kind === "audio" ? "Аудиозапись" : "Файл");
  }

  // Full-screen viewer for media.
  let thumb = $state<string | null>(null);
  let full = $state<string | null>(null);
  let viewerError = $state("");
  let viewerBytes = $state(0);
  let viewerAttempt = $state(0);
  let forgetDecodedSource: (() => void) | null = null;
  function viewerDecodeFailed(event: Event) {
    if (showcaseCurrent() && viewerEl?.contains(event.currentTarget as Node)) {
      forgetDecodedSource?.();
      viewerError = "Не удалось открыть медиафайл.";
      if (document.activeElement === event.currentTarget) viewerEl?.focus();
    }
  }
  function retryViewer() {
    if (!viewer || !viewerError || !showcaseCurrent() || !isSharedVisible(viewer) ||
        !allowMessageCacheLoad(accountSlot, viewer.peerId, viewer.id)) return;
    viewerEl?.focus();
    viewerAttempt++;
  }
  const viewerVideo = $derived(
    viewer?.kind === "video" || viewer?.kind === "gif" || viewer?.kind === "round",
  );

  /** The viewer is a modal: focus it on open, trap Tab, restore on close. */
  let viewerEl = $state<HTMLDivElement>();
  let viewerOpened = false;
  let viewerReturn: HTMLElement | null = null;
  let viewerAutoplay = $state(false);
  $effect(() => {
    const message = viewer;
    // A page restore alone must never re-arm a pending or paused video.
    viewerAutoplay = !!message && untrack(pageVisible);
  });
  $effect(() => {
    if (masked) {
      untrack(() => {
        senderHistory = [];
        senderReturn = null;
        closeAvatarViewer();
        closeViewer();
      });
    } else if (!pageVisible()) {
      viewerAutoplay = false;
      const node = viewerEl?.querySelector("video");
      if (node && document.pictureInPictureElement !== node) node.pause();
    }
  });

  $effect(() => {
    if (viewer && viewerEl && !viewerOpened) {
      viewerOpened = true;
      viewerReturn =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      viewerEl.focus();
    } else if (!viewer && viewerOpened) {
      viewerOpened = false;
      restoreSharedFocus(viewerReturn);
      viewerReturn = null;
    }
  });

  function trapViewerTab(event: KeyboardEvent) {
    trapFocusInContainer(event, viewerEl);
  }

  function closeViewer() {
    stopVideo(viewerEl?.querySelector("video"));
    viewer = null;
  }

  $effect(() => {
    const message = viewer;
    void viewerAttempt;
    forgetDecodedSource = null;
    thumb = null;
    full = null;
    viewerError = "";
    viewerBytes = 0;
    if (!message) return;
    let live = true;
    const owner = accountSlot;
    const { peerId: peer, id } = message;
    function rememberSource(kind: "image" | "file" | "preserved", source: Promise<string>) {
      forgetDecodedSource = () => forgetFailedViewerSource(peer, id, owner, kind, source);
      return source;
    }
    if (message.mediaPath) {
      rememberSource("preserved", deletedMediaUrl(message.peerId, message.id, owner)).then(
        (url) => {
          if (live) {
            full = url;
            if (!url) viewerError = "Медиафайл недоступен.";
          }
        },
        (err) => {
          if (live) viewerError = describeError(err);
        },
      );
      return () => {
        live = false;
      };
    }
    if (message.playable) {
      const flight = acquireMessageFileUrl(
        message.peerId,
        message.id,
        (bytes) => live && (viewerBytes = bytes),
        accountSlot,
      );
      rememberSource("file", flight.promise).then(
        (url) => {
          if (live) {
            full = url;
            if (!url) viewerError = "Медиафайл недоступен.";
          }
        },
        (err) => {
          if (live) viewerError = describeError(err);
        },
      );
      return () => {
        live = false;
        flight.release();
      };
    }
    rememberSource("image", messageImageUrl(message.peerId, message.id, owner)).then(
      (url) => {
        if (live) {
          thumb = url;
          if (!url) viewerError = "Изображение недоступно.";
        }
      },
      (err) => {
        if (live) viewerError = describeError(err);
      },
    );
    return () => {
      live = false;
    };
  });

  function closeAvatarViewer() { avatarViewerOpen = false; }

  function openHeroAvatar() {
    if (!displayed?.photoId || !displayedIsCurrent() || (displayed.kind === "saved" && !profile)) return;
    avatarViewerOpen = true;
  }

  function peelDockDisclosure(): boolean {
    if (navigation?.closeChooser()) return true;
    if (giftsPanel?.closeDetail()) return true;
    if (giftsPanel?.collapseGallery()) return true;
    if (musicPanel?.closePlaylist()) return true;
    if (commonGroupsPanel?.close()) return true;
    if (membersOpen && groupProfileCurrent()) {
      membersOpen = false;
      void tick().then(() => { if (groupProfileCurrent()) membersToggle?.focus({ preventScroll: true }); });
      return true;
    }
    if (welcomePanel?.cancelAction()) return true;
    if (onback) {
      onback();
      return true;
    }
    return false;
  }

  // Main owns the first window-capture handler in the passive dock. Give an
  // actually focused disclosure its local Escape before Main can leave the
  // chat. Other surfaces (including a higher dialog) keep their own keys.
  export function handleDockFocusedEscape(explicitInfo = false): boolean {
    const focused = document.activeElement;
    if (!docked || !home || !showcaseCurrent() || !panelEl ||
        panelEl.inert || panelEl.hasAttribute("data-sheet-exiting") || avatarViewerOpen ||
        sender !== undefined || viewer || pendingLinkConfirm || !focused ||
        !panelEl.contains(focused) || overlayAboveDrawerOpen(panelEl)) return false;
    const inMusic = Boolean(musicPanel && focused.closest(".profile-music"));
    const inCommonGroups = Boolean(commonGroupsPanel && focused.closest(".common-groups"));
    if (!inMusic && !inCommonGroups) return false;
    if (inMusic && musicPanel!.closePlaylist()) return true;
    if (inCommonGroups && commonGroupsPanel!.close()) return true;
    if (peelDockDisclosure()) return true;
    if (explicitInfo) return false;
    onclose();
    return true;
  }

  function onkeydown(event: KeyboardEvent) {
    if (panelEl?.inert || panelEl?.hasAttribute("data-sheet-exiting")) return;
    if (avatarViewerOpen || sender !== undefined || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Tab") {
      if (!docked && !viewer && !pendingLinkConfirm && !overlayAboveDrawerOpen()) {
        trapFocusInContainer(event, panelEl);
      }
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    if (headerPointer) {
      event.preventDefault();
      event.stopImmediatePropagation();
      clearHeaderPointer();
      return;
    }
    // Capture + stopImmediate: a VoiceRecorder underneath also listens on the
    // window bubble phase; closing the panel must peel ONE layer, not also
    // cancel the recording (review finding 9). The docked panel owns no layer
    // and must let the key through.
    const owner = pendingLinkConfirm
      ? linkConfirmCancelBtn?.closest<HTMLElement>(".confirm")
      : viewer ? viewerEl : panelEl;
    if (overlayAboveDrawerOpen(owner)) return;
    if (pendingLinkConfirm) {
      event.preventDefault();
      event.stopImmediatePropagation();
      resolvePendingLinkConfirm(false);
    } else if (viewer) {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeViewer();
    } else if ((!docked || panelEl?.contains(document.activeElement)) && navigation?.closeChooser()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (!home && (!docked || panelEl?.contains(document.activeElement))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      select(null);
    } else if ((!docked || panelEl?.contains(document.activeElement)) && giftsPanel?.closeDetail()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if ((!docked || panelEl?.contains(document.activeElement)) && giftsPanel?.collapseGallery()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if ((!docked || panelEl?.contains(document.activeElement)) && musicPanel?.closePlaylist()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if ((!docked || panelEl?.contains(document.activeElement)) && commonGroupsPanel?.close()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if ((!docked || panelEl?.contains(document.activeElement)) && membersOpen && groupProfileCurrent()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      membersOpen = false;
      void tick().then(() => { if (groupProfileCurrent()) membersToggle?.focus({ preventScroll: true }); });
    } else if ((!docked || panelEl?.contains(document.activeElement)) && welcomePanel?.cancelAction()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (onback && (!docked || panelEl?.contains(document.activeElement))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      onback();
    } else if (!docked) {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    }
  }

</script>

<svelte:window onkeydowncapture={onkeydown} {onvisibilitychange} />

{#if !docked && sender === undefined}
  <div class="backdrop" onclick={onclose} role="presentation"
    transition:profileBackdropTransition|global use:watchSheetMotion></div>
{/if}
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<aside
  class="panel"
  hidden={sender !== undefined}
  inert={sender !== undefined}
  data-has-back={!home || onback ? "" : undefined}
  class:docked
  class:horizontal
  class:profile-dragging={headerDragging}
  class:profile-accent-bg={settings.profileAccentBackground && Boolean(profileTint)}
  style:--profile-tint={settings.profileAccentBackground ? profileTint : undefined}
  style:--info-panel-w={!docked ? `${requestedW}px` : undefined}
  class:glass-panel-static={!docked}
  class:glass-sheet={!docked}
  role={docked ? undefined : "dialog"}
  aria-modal={docked ? undefined : "true"}
  aria-label={isGroupLike || profile ? peerOverview : "Информация о чате"}
  tabindex={docked ? undefined : -1}
  bind:this={panelEl}
  transition:profileSheetTransition|global={{ enabled: !docked }}
  use:watchSheetMotion
  onintrostart={startSheetIntro}
  onoutrostart={startSheetOutro}
>
  {#if !docked && onresizewidth}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="panel-resize-grip"
      class:active={overlayResizing}
      role="separator"
      aria-orientation="vertical"
      aria-label="Ширина окна информации"
      aria-valuemin={overlayMinW}
      aria-valuemax={overlayMaxW}
      aria-valuenow={currentW}
      aria-valuetext={`${currentW} px`}
      title="Потяните, чтобы изменить ширину"
      tabindex="0"
      onpointerdown={overlayResizeStart}
      onpointermove={overlayResizeMove}
      onpointerup={overlayResizeEnd}
      onpointercancel={overlayResizeEnd}
      onlostpointercapture={() => (overlayResizing = false)}
      onkeydown={overlayResizeKey}
    ></div>
  {/if}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <header class:dragging={headerDragging}
    onpointerdown={headerPointerDown} onpointermove={headerPointerMove} onpointerup={headerPointerUp}
    onpointercancel={clearHeaderPointer} onlostpointercapture={clearHeaderPointer} ondblclick={togglePinnedFromHeader}>
    <div class="panel-heading">
      {#if !home}
        <button type="button" class="sheet-layout-btn" onclick={() => select(null)} aria-label={backToOverview} title={backToOverview}>
          <Icon name="chevron-left" size={19} />
        </button>
        {#if !masked && displayed && title}
          <span class="section-owner" dir="auto" title={title}>{title}</span><span aria-hidden="true">/</span>
        {/if}
        {#if active}
          <span class="section-location" title={TAB_LABELS[active]}>{TAB_LABELS[active]}</span>
          <small>{formatCount(tabs.find(t => t.kind === active)?.count ?? 0)}</small>
        {:else}
          <span class="section-location" title="Активность">Активность</span>
        {/if}
      {:else}
        {#if onback}
          <button type="button" class="sheet-layout-btn" bind:this={senderBackEl} onclick={onback} aria-label="Назад к подарку" title="Назад к подарку">
            <Icon name="chevron-left" size={19} />
          </button>
        {/if}
        <span>{peerOverview}</span>
      {/if}
    </div>
    <div class="header-actions">
      {#if ontogglehorizontal}
        <button
          type="button"
          class="sheet-layout-btn"
          class:active={horizontal}
          onclick={ontogglehorizontal}
          title={horizontal ? "Компактный вертикальный вид" : "Широкий горизонтальный вид"}
          aria-label={horizontal ? "Компактный вертикальный вид" : "Широкий горизонтальный вид"}
          aria-pressed={horizontal}
        >
          <Icon name="layers" size={16} />
        </button>
      {/if}
      {#if canpin && onpinchange && !profile && !onback}
        <button type="button" class="sheet-layout-btn" class:active={docked}
          onclick={() => void changePinnedMode(!docked)}
          title={`${docked ? "Развернуть" : "Закрепить"} ${pinPanelLabel}`}
          aria-label={`${docked ? "Развернуть" : "Закрепить"} ${pinPanelLabel}`} aria-pressed={docked}>
          <Icon name="pin" size={16} />
        </button>
      {/if}
      <button type="button" class="sheet-close-btn" onclick={onclose} aria-label="Закрыть">
        <Icon name="close" size={16} />
      </button>
    </div>
  </header>

  {#if failedLink && failedLink.current()}
    {@const failure = failedLink}
    <div class="profile-link-error" role="alert">
      Не удалось открыть ссылку.
      {#if canCopyFailedLink(failure.source)}
        <button type="button" class="link" onclick={() => {
          if (failure.current() && canCopyFailedLink(failure.source)) void copyInfoValue(failure.href, "failedLink");
        }}>{copiedField === "failedLink" ? "Адрес скопирован" : "Копировать адрес"}</button>
      {/if}
    </div>
  {/if}

  {#if masked}
    <p class="dim center">Профиль скрыт в режиме стримера</p>
  {:else if error && !displayed}
    <div class="error" role="alert">
      <p>{error}</p>
      <button class="retry" onclick={() => (infoRetry += 1)}>Повторить</button>
    </div>
  {:else if !displayed}
    <p class="dim loading">Загрузка…</p>
  {:else}
    <div class="profile-workspace" class:home class:person class:activity={activityOpen} class:no-media={!tabs.length && !!(info || error)}
      style:--collectible={settings.profileAccentBackground ? showcase?.accent : undefined}>
    {#snippet profileIntro()}
    <div hidden={!home} inert={!home}>
    <div class="hero" class:online>
      {#if displayed.photoId && !(displayed.kind === "saved" && !profile)}
        <button
          type="button"
          class="hero-avatar-bloom hero-avatar-trigger"
          aria-label={`Открыть фотографию ${peerGenitive}`}
          title={`Открыть фотографию ${peerGenitive}`}
          onclick={openHeroAvatar}
        >
          <Avatar
            peerId={displayed.id}
            photoId={displayed.photoId}
            {title}
            saved={false}
            size={108}
            slot={accountSlot}
          />
        </button>
      {:else}
        <div class="hero-avatar-bloom">
          <Avatar
            peerId={displayed.id}
            photoId={displayed.photoId}
            {title}
            saved={displayed.kind === "saved" && !profile}
            size={108}
            slot={accountSlot}
          />
        </div>
      {/if}
      <div class="profile-name">
        <div class="name-line">
        <h2 dir="auto">{title}</h2>
        {#if activeEmojiStatus}
          {@const statusLabel = activeEmojiStatus.kind === "collectible" && activeEmojiStatus.title
            ? `Коллекционный статус Telegram: ${sanitizeDisplayLabel(activeEmojiStatus.title)}`
            : "Эмодзи-статус Telegram"}
          <span
            class="profile-emoji-status"
            class:collectible={activeEmojiStatus.kind === "collectible"}
            role="img"
            aria-label={statusLabel}
            title={statusLabel}
          >
            <CustomEmoji id={activeEmojiStatus.documentId} size={20} slot={accountSlot} />
          </span>
        {/if}
        {#if info && (info.kind === "user" || info.kind === "saved")}
          <ClientBadges peerId={info.id} localProjectAlpha={profile || info.kind === "saved"} />
        {/if}
        </div>
        <p class="dim profile-presence" class:online>
          {info ? subtitle : error ? "Данные из списка чатов" : "Загружаем профиль…"}
        {#if activityRows.length}
          {@const latest = activityRows[0]}
          <button type="button" bind:this={activityPeekEl} class="activity-peek" class:pressing={activityPressing} class:looker={latest.sourceKind === "looker"} aria-expanded={activityExpanded}
            aria-label={`Подробности активности: ${activityPeekDescription(latest)}`}
            title={activityPeekDescription(latest)} onpointerdown={beginActivityPress}
            onpointermove={finishActivityPress} onpointerup={finishActivityPress}
            onpointercancel={finishActivityPress} onpointerleave={finishActivityPress}
            onclick={(event) => {
              const suppressed = event.detail !== 0 && (suppressLongPressClick || performance.now() < suppressDragClickUntil);
              suppressLongPressClick = false;
              suppressDragClickUntil = 0;
              if (!suppressed) activityExpanded = !activityExpanded;
            }}>
            <span class="activity-peek-time">{activityPeekText(latest)}<span class="sr-only">{activityPeekSourceSuffix(latest)}</span></span>
            {#if latest.sourceKind === "looker"}
              <span class="activity-peek-eye" aria-hidden="true"><Icon name="eye" size={11} /></span>
            {/if}
            <span class="activity-peek-chevron" class:open={activityExpanded} aria-hidden="true"><Icon name="chevron-down" size={11} /></span>
          </button>
        {/if}
        </p>
        {#if heroUsername}
          <div class="id-chips hero-identifiers">
            <button type="button" class="hero-id-pill hero-username" aria-label={`Скопировать ${heroUsername}`}
              onclick={() => void copyInfoValue(heroUsername, "heroUsername")}>
              <span dir="ltr">{heroUsername}</span><Icon name={copiedField === "heroUsername" ? "check-circle" : "copy"} size={13} tone="solid" />
            </button>
            <button type="button" class="hero-id-pill hero-link" aria-label={`Скопировать ссылку на ${peerAccusative}`} title={`Скопировать ссылку на ${peerAccusative}`}
              onclick={() => void copyInfoValue(shareLink!, "heroLink")}>
              <Icon name={copiedField === "heroLink" ? "check-circle" : "link"} size={13} /><span>Ссылка</span>
            </button>
          </div>
        {/if}
        {#if info && showcase && accountSlot && !masked && (showcase.music || (showcase.channel && onopenchat))}
          {#key `${accountSlot}:${info.id}`}
            <div class="profile-features" class:paired={!!showcase.music && !!showcase.channel && !!onopenchat}>
              {#if showcase.channel && onopenchat}
                {@const owner = info.id}
                {@const channel = showcase.channel}
                {@const channelTitle = sanitizeDisplayLabel(channel.title) || "Канал"}
                <button type="button" class="profile-channel" title={`Личный канал: ${channelTitle}`} aria-label={`Личный канал: ${channelTitle}`}
                  onclick={() => {
                    if (showcaseCurrent() && info?.id === owner && showcase?.channel?.id === channel.id) {
                      onopenchat?.({ ...channel, title: channelTitle, kind: "channel" });
                    }
                  }}>
                  <Avatar peerId={channel.id} photoId={channel.photoId} title={channelTitle} size={Math.max(28, Math.round(24 * settings.textScalePct / 100))} slot={accountSlot} />
                  <span class="channel-copy"><strong dir="auto">{channelTitle}</strong><small>Канал</small></span>
                  <span class="channel-arrow"><Icon name="chevron-right" size={14} tone="muted" /></span>
                </button>
              {/if}
              {#if showcase.music}
                <ProfileMusic bind:this={musicPanel} first={showcase.music} peerId={info.id} slot={accountSlot} current={showcaseCurrent} />
              {/if}
            </div>
          {/key}
        {/if}
      </div>
    </div>

    {#if activityExpanded && activityRows.length}
      {@const hasLookerRows = activityRows.some(row => row.sourceKind === "looker")}
      <section class="presence-evidence" aria-label="Последняя активность">
        <header class="evidence-head">
          <span class="evidence-head-title">
            <span class="evidence-head-ico" class:looker={hasLookerRows} aria-hidden="true">
              <Icon name={hasLookerRows ? "eye" : "activity"} size={13} />
            </span>
            <span>{hasLookerRows ? "TheLooker" : "Активность"}</span>
            <span class="evidence-count">{activityRows.length}</span>
          </span>
          <button
            type="button"
            class="evidence-close"
            aria-label="Скрыть подробности активности"
            title="Скрыть"
            onclick={() => {
              activityExpanded = false;
              activityPeekEl?.focus({ preventScroll: true });
            }}
          >
            <Icon name="close" size={13} />
          </button>
        </header>
        <div class="evidence-list">
        {#each activityRows as row, idx (row.key)}
          <div class="evidence-row" style:--row-i={Math.min(idx, 6)}>
            <time datetime={new Date(row.at * 1000).toISOString()}>{formatTime(row.at)}</time>
            <div>
              <strong>{activityActionText(row)}</strong>
              {#if onopenchat && row.peerId && row.action !== "status"}
                <button
                  type="button"
                  class="link evidence-jump"
                  aria-label={`Открыть источник активности: ${row.chatTitle || row.source}`}
                  title={row.messageId ? "Перейти к сообщению" : row.topicId ? "Открыть тему" : "Открыть чат"}
                  onclick={() => openActivitySource(row)}
                >{formatDay(row.at)} · {row.source}</button>
              {:else}
                <span>{formatDay(row.at)} · {row.source}</span>
              {/if}
            </div>
          </div>
        {/each}
        </div>
        {#if activityRows.some(row => row.action !== "status")}
          <p>Время действия может отличаться от времени последнего посещения.</p>
        {/if}
      </section>
    {/if}
    {#if info}
    {#if telegramWarnings?.scam || telegramWarnings?.fake || scamMatch}
      <div class="warnings" role="status">
        {#if telegramWarnings?.scam}
          <div class="warning-badge telegram">Метка Telegram: Мошенничество (Scam)</div>
        {/if}
        {#if telegramWarnings?.fake}
          <div class="warning-badge telegram">Метка Telegram: Фейк (Fake)</div>
        {/if}
        {#if scamMatch}
          <div class="warning-badge registry">
            <span class="warning-text">Есть запись в {scamMatch.sourceId}</span>
            {#if scamMatch.evidenceUrl}
              <button
                type="button"
                class="link warning-link"
                onclick={() =>
                  void openExternalLink({
                    href: scamMatch!.evidenceUrl,
                    label: scamMatch!.evidenceUrl,
                  })}
              >
                {scamMatch.evidenceUrl}
              </button>
            {/if}
          </div>
        {/if}
      </div>
    {/if}
    {@const canDiscuss = info.kind === "channel" && info.linkedDiscussion && onopenchat}
    {@const canSendGift = Boolean(accountSlot) && !profile && info.kind === "user" && !info.technical?.flags.includes("bot")}
    {@const canMessage = !profile && onopenchat && info.kind !== "saved"}
    <!-- The public-link copy pill and this action performed the same copy. Keep the
         pill for username-based links, and the action for invite-only links. -->
    {@const copyGroupInvite = isGroupLike && shareLink && !heroUsername}
    {@const hasQuickActions = copyGroupInvite || canDiscuss || canSendGift || canMessage}
    {#if hasQuickActions}
      <div class="actions">
        {#if canMessage}
          <button type="button" class="tile message-sender" onclick={() => {
            if (info && showcaseCurrent()) (onmessagechat ?? onopenchat)?.({ id: info.id, title, photoId: info.photoId,
              kind: info.kind === "group" || info.kind === "channel" ? info.kind : undefined });
          }}>
            <Icon name="chat" size={20} /><span>{isGroupLike ? `Открыть ${peerAccusative}` : "Написать"}</span>
          </button>
        {/if}
        {#if copyGroupInvite}
          <button type="button" class="tile" aria-label={`Скопировать ссылку на ${peerAccusative}`} use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={() => void copyInfoValue(shareLink!, "share")}>
            <Icon name={copiedField === "share" ? "check-circle" : "link"} size={20} />
            <span>{copiedField === "share" ? "Скопировано" : "Ссылка"}</span>
          </button>
        {/if}
        {#if canDiscuss}
          <button type="button" class="tile" use:squish={{ dragPull: true, scale: 0.94, tilt: true }} onclick={openDiscussion}>
            <Icon name="chat" size={20} /><span>Обсуждение</span>
          </button>
        {/if}
        {#if canSendGift}
          <button type="button" class="tile" title="Подписанный подарок" onclick={openSignedGift}
            aria-busy={signedGiftOpen && SignedGiftModalLazy.loading} aria-disabled={signedGiftOpen && SignedGiftModalLazy.loading}>
            <Icon name="gift" size={20} /><span>{signedGiftOpen && SignedGiftModalLazy.loading ? "Загрузка подарков…" : signedGiftOpen && SignedGiftModalLazy.error ? "Повторить загрузку подарков" : "Подарить"}</span>
          </button>
        {/if}
      </div>
      {#if canSendGift && signedGiftOpen && SignedGiftModalLazy.error}
        <p class="dim center" role="alert">Не удалось загрузить окно подарка.</p>
      {/if}
    {/if}
    {@const regEstimate = person ? estimateAccountRegistration(info.id) : null}
    {@const hasPhone = Boolean(person && info.phone)}
    {@const hasUsername = Boolean(info.username)}
    {@const hasBirthday = Boolean(person && info.birthday)}
    {@const hasReg = Boolean(regEstimate)}
    {@const oneIdentifier = hasPhone !== hasUsername}
    {@const oneDate = hasBirthday !== hasReg}
    {#if info.about || hasUsername || (person && (info.phone || info.birthday || (!masked && info.commonChats) || regEstimate))}
      <dl class="card contact-basics"
        class:dates-paired={hasBirthday && hasReg}
        class:one-identifier={oneIdentifier}
        class:solo-identifier={oneIdentifier && !oneDate}
        class:solo-date={oneDate && !oneIdentifier}>
        {#if person && info.phone}
          {@const phoneMasked = masked || (settings.hidePhoneMode !== "off" && !phoneRevealed)}
          {@const phoneRegion = resolvePhoneRegion(info.phone, {
            masked: phoneMasked,
            streamerMode: masked,
            assumeE164: true,
          })}
          <div class="row phone-row">
            <span class="ico"><Icon name="phone" size={20} /></span>
            <div>
              <dd>
                {#if masked}
                  <span class="phone-masked-static">{formatMaskedPhone(info.phone, "hidden", false)}</span>
                {:else if settings.hidePhoneMode === "off"}
                  <span>+{info.phone}</span>
                {:else}
                  <button
                    type="button"
                    class="phone-toggle-btn"
                    class:blurred={settings.hidePhoneMode === "spoiler" && !phoneRevealed}
                    title={phoneRevealed ? "Скрыть номер" : "Показать номер"}
                    aria-label={phoneRevealed ? "Скрыть номер телефона" : "Показать номер телефона"}
                    onclick={() => (phoneRevealed = !phoneRevealed)}
                  >{formatMaskedPhone(info.phone, settings.hidePhoneMode, phoneRevealed)}</button>
                {/if}
              </dd>
              <dt class="phone-caption">
                Телефон
                {#if phoneRegion}
                  <span
                    class="phone-region-pill"
                    title="Приблизительный регион по коду страны (E.164)"
                  >{phoneRegion.flag} {phoneRegion.country} · ~{phoneRegion.callingCode}</span>
                {/if}
              </dt>
            </div>
          </div>
        {/if}
        {#if info.username}
          <div class="row username-row">
            <span class="ico"><Icon name="at" size={20} /></span>
            <div>
              <dd class="username-dd">
                <button
                  type="button"
                  class="link"
                  onclick={() =>
                    void openExternalLink({
                      href: `https://t.me/${info?.username}`,
                      label: `@${info?.username}`,
                    })}
                >
                  @{info.username}
                </button>
                <button
                  type="button"
                  class="qr-inline-btn"
                  title={`QR-код ${peerGenitive}`}
                  aria-label={`Показать QR-код ${peerGenitive}`}
                  onclick={() => (profileQr = "plain")}
                  use:squish
                >
                  <Icon name="qr-code" size={18} />
                </button>
              </dd>
              <dt>{isGroupLike ? "Ссылка" : "Имя пользователя"}</dt>
            </div>
          </div>
        {/if}
        {#if person && info.birthday}
          <div class="row birthday-row">
            <span class="ico"><Icon name="cake" size={20} /></span>
            <div><dd>{birthdayText(info.birthday)}</dd><dt>День рождения</dt></div>
          </div>
        {/if}
        {#if regEstimate}
          <div class="row registration-row">
            <span class="ico"><Icon name="calendar" size={20} /></span>
            <div><dd>{regEstimate}</dd><dt>Регистрация (прибл.)</dt></div>
          </div>
        {/if}
        {#if info.about}
          <div class="row about-row">
            <span class="ico"><Icon name="info" size={20} /></span>
            <div>
              <dd class="about">
                {#each parseBioSegments(info.about) as seg, idx (idx)}
                  {#if seg.kind === "link"}
                    <button
                      type="button"
                      class="link bio-link"
                      onclick={() => void openExternalLink({ href: seg.href, label: seg.label })}
                    >{seg.label}</button>
                  {:else}
                    {seg.text}
                  {/if}
                {/each}
              </dd>
              <dt>{isGroupLike ? "Описание" : "О себе"}</dt>
            </div>
          </div>
        {/if}
        {#if info.commonChats && accountSlot && !masked && onopenchat && info.kind === "user"}
          {#key `${accountSlot}:${info.id}`}
            <ProfileCommonGroups bind:this={commonGroupsPanel} count={info.commonChats} peerId={info.id} slot={accountSlot} current={showcaseCurrent} {onopenchat} />
          {/key}
        {:else if person && info.commonChats && !masked}
          <div class="row common-groups-static">
            <dt><span class="ico"><Icon name="users" size={20} /></span>Общие группы</dt>
            <dd class="profile-group-count">{formatCount(info.commonChats)}</dd>
          </div>
        {/if}
      </dl>
    {/if}
    {/if}
    </div>
    {/snippet}
    <div class="profile-scroll" class:shared={!home} class:activity-navigation={activityOpen}>
    {#key peerId}
      <ProfileNavigation bind:this={navigation} {tabs} {active} {activityOpen} loading={!info && !error}
        kind={displayedKind} prefix={tabId} onselect={select} onactivity={openActivity}
        intro={profileIntro} notifications={canMute ? { enabled: !currentMuted, busy: muteBusy, error: muteError, toggle: toggleMute } : undefined} />
    {/key}
    <div class="profile-details" hidden={!home} inert={!home}>
    {#if info}
    {#if info.mediaUnavailable && !masked}
      <div class="count-failure">
        <p role="status">{countsError || "Не удалось загрузить разделы вложений."}</p>
        <button type="button" class="retry" aria-disabled={countsBusy} aria-busy={countsBusy} onclick={retryCounts}>{countsBusy ? "Загрузка…" : "Повторить загрузку разделов"}</button>
      </div>
    {/if}
    {#if showcase && accountSlot && !masked}
      {#key `${accountSlot}:${info.id}`}
        {#if showcase.giftCount > 0}
          <ProfileGifts bind:this={giftsPanel} count={showcase.giftCount} peerId={info.id} slot={accountSlot}
            current={showcaseCurrent} oncopy={copyInfoValue} copied={copiedField} onopensender={visitSender}
            onprofileqr={hasProfileQr(info.username) ? art => { if (showcaseCurrent()) profileQr = art; } : undefined} />
        {/if}
      {/key}
    {/if}


    {#if info.inviteLink || pluginProfileRows.length}
      <dl class="card">
        {#if info.inviteLink}
          <div class="row">
            <span class="ico"><Icon name="link" size={18} /></span>
            <div>
              <dd>
                <button
                  type="button"
                  class="link"
                  onclick={() =>
                    void openExternalLink({
                      href: info?.inviteLink ?? "",
                      label: info?.inviteLink ?? "",
                    })}
                >
                  {info.inviteLink}
                </button>
              </dd>
              <dt>Ссылка-приглашение</dt>
            </div>
          </div>
        {/if}
        {#each pluginProfileRows as row, idx (`${row.label}:${idx}`)}
          <div class="row">
            <span class="ico"><Icon name="puzzle" size={18} /></span>
            <div>
              <dd>
                {#if row.copyValue}
                  <button
                    type="button"
                    class="link copy-field"
                    onclick={async () => {
                      const gen = generation;
                      const targetPeer = peerId;
                      const job = startAccountJob(accountSlot);
                      const ok = await pluginEngine.verifyPluginCopy(row.pluginId, row.copyValue!);
                      if (
                        !ok ||
                        !panelEl?.isConnected ||
                        gen !== generation ||
                        peerId !== targetPeer ||
                        !accountJobIsCurrent(job)
                      ) {
                        return;
                      }
                      await copyInfoValue(row.copyValue!, `plugin-${idx}`);
                    }}
                  ><span>{row.value}</span><Icon name={copiedField === `plugin-${idx}` ? "check-circle" : "copy"} size={13} tone="solid" /></button>
                {:else}
                  {row.value}
                {/if}
              </dd>
              <dt>{row.label}</dt>
            </div>
          </div>
        {/each}
      </dl>
    {/if}

    {#if heroRawId || info.technical}
      <div class="card members-card">
        <button type="button" class="members-toggle" aria-expanded={technicalOpen} onclick={() => (technicalOpen = !technicalOpen)}>
          <span class="ico"><Icon name="code" size={18} /></span>
          <span class="members-title">Технические данные</span>
          <span class="members-chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
        </button>
        {#if technicalOpen}
          {@const idPairSummary = extractPeerIdPair(info.id, info.kind)}
          <div class="members-body">
            <div class="id-chips tech-identifiers">
              {#if heroRawId}
                <button type="button" class="hero-id-pill" aria-label={`Скопировать ID ${heroRawId}`}
                  onclick={() => void copyInfoValue(heroRawId, "heroId")}>
                  <span class="identity-label" aria-hidden="true">ID</span>{heroRawId}<Icon name={copiedField === "heroId" ? "check-circle" : "copy"} size={13} tone="solid" />
                </button>
              {/if}
              {#if idPairSummary.botApiId}
                <button type="button" class="hero-id-pill" aria-label={`Скопировать Bot API ID ${idPairSummary.botApiId}`}
                  onclick={() => void copyInfoValue(idPairSummary.botApiId!, "botId")}>
                  <span class="identity-label" aria-hidden="true">Bot API ID</span>{idPairSummary.botApiId}<Icon name={copiedField === "botId" ? "check-circle" : "copy"} size={13} tone="solid" />
                </button>
              {/if}
            </div>
          </div>
          {#if info.technical}
            {@const json = technicalJson(info, info.technical)}
            {@const summaryText = [
              `Имя: ${info.title}`,
              `Тип: ${info.technical.peerType}`,
              `ID: ${heroRawId || idPairSummary.rawId}`,
              idPairSummary.botApiId ? `Bot API ID: ${idPairSummary.botApiId}` : "",
              info.username ? `Username: @${info.username}` : "",
              info.members ? `Участников: ${info.members}${info.online ? ` (онлайн: ${info.online})` : ""}` : "",
              info.technical.flags.length > 0 ? `Флаги: ${info.technical.flags.join(", ")}` : "",
              person ? (() => { const est = estimateAccountRegistration(info.id); return est ? `Оценка регистрации по ID: ${est}` : ""; })() : "",
            ].filter(Boolean).join("\n")}
            <div class="members-body">
              <pre class="technical-json">{json}</pre>
              <div class="tech-copy-row">
                <button type="button" class="link" onclick={() => void copyInfoValue(summaryText, "inspector")}>
                  {copiedField === "inspector" ? "Сводка скопирована" : "Копировать сводку"}
                </button>
                <button type="button" class="link" onclick={() => void copyInfoValue(json, "technical")}>
                  {copiedField === "technical" ? "Скопировано" : "Копировать JSON"}
                </button>
              </div>
            </div>
          {/if}
        {/if}
      </div>
    {/if}

    {#if info.technical?.peerType === "channel" && info.technical.flags.some((flag) => flag === "creator" || flag === "restrictMembers") && RestrictionsPanelLazy.current}
      {@const RestrictionsPanel = RestrictionsPanelLazy.current}
      {#key `${accountSlot}:${info.id}`}
        <RestrictionsPanel slot={accountSlot} peerId={info.id} />
      {/key}
    {/if}

    {#if isGroupLike && info.technical?.flags.includes("manageWelcomeMessages") && WelcomeTemplatesPanelLazy.current}
      {@const WelcomeTemplatesPanel = WelcomeTemplatesPanelLazy.current}
      {#key `${accountSlot}:${info.id}`}
        <WelcomeTemplatesPanel bind:this={welcomePanel} slot={accountSlot} peerId={info.id} />
      {/key}
    {/if}

    {@const showBlock = canBlock && (blockReady || blockError)}
    {@const showDeleteConflict = !!ondeletechat && !profile && info.kind !== "saved" && deletionTypeConflict}
    {@const showDelete = !!ondeletechat && !profile && info.kind !== "saved" && !deletionTypeConflict}
    {#if isGroupLike || info.kind === "group" || showBlock || showDelete || showDeleteConflict}
      <div class="card profile-action-list">
      {#if isGroupLike}
        <button
          type="button"
          class="members-toggle admin-audit-trigger"
          aria-label="Права и управление чатом"
          onclick={() => (adminAuditOpen = true)}
        >
          <span class="ico"><Icon name="shield" size={18} /></span>
          <span class="members-title">Права и управление</span>
          <span class="members-chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
        </button>
      {/if}

      {#if info.kind === "group"}
        <button
          type="button"
          class="members-toggle"
          bind:this={membersToggle}
          aria-expanded={membersOpen}
          onclick={() => void toggleGroupMembers()}
        >
          <span class="ico"><Icon name="users" size={18} /></span>
          <span class="members-title">
            Участники{info.members != null ? ` (${formatCount(info.members)})` : ""}
            <small class="action-hint">{membersOpen ? "Скрыть" : "Показать"}</small>
          </span>
          <span class="members-chev" aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
        </button>
        {#if membersOpen}
          <div class="members-body">
            {#if membersLoading}
              <p class="dim small">Загрузка…</p>
            {/if}
            {#if membersError}
              <p class="error small" role="alert">{membersError}</p>
            {/if}
            {#if members.length === 0 && !membersLoading && !membersError}
              <p class="dim small">Список участников скрыт или пуст</p>
            {:else if members.length > 0}
              <p class="dim small">До 200 участников. Если список скрыт, здесь могут быть авторы прошлых сообщений.</p>
              <ul class="members-list">
                {#each members as member (member.id)}
                  {@const displayName = memberTitle(member)}
                  {@const cleanHandle = member.username ? sanitizeDisplayLabel(member.username) : ""}
                  <li>
                    <button
                      type="button"
                      class="member-row-btn"
                      onclick={() => openMember(member)}
                    >
                      <span class="member-name" title={displayName}>{displayName}</span>
                      {#if cleanHandle}
                        <span class="member-handle" title={`@${cleanHandle}`}>@{cleanHandle}</span>
                      {/if}
                    </button>
                  </li>
                {/each}
              </ul>
            {/if}
            <button type="button" class="retry" disabled={membersLoading} onclick={() => void loadGroupMembers()}>
              Обновить список
            </button>
          </div>
        {/if}
      {/if}

      {#if showBlock || showDelete}
      <div class="chat-actions">
        {#if showBlock}
          {@const blockIcon = !blockReady ? "refresh" : blocked ? "user" : "ban"}
          <button type="button" class="tile block-action" onclick={() => void toggleBlocked()} disabled={blockBusy} aria-busy={blockBusy}>
            <span class="ico"><Icon name={blockBusy ? "loading-ring" : blockIcon} size={18} /></span>
            <span>{!blockReady ? "Проверить блокировку" : blocked ? "Разблокировать" : "Заблокировать"}</span>
          </button>
        {/if}
        {#if showDelete}
          <button type="button" class="tile delete-chat-action" onclick={deleteVerifiedChat}>
            <span class="ico"><Icon name={isGroupLike ? "leave" : "delete"} size={18} /></span><span>{isGroupLike ? `Покинуть ${peerAccusative}` : "Удалить чат"}</span>
          </button>
        {/if}
      </div>
      {#if showBlock && blockError}<p class="error small" role="alert">{blockError}</p>{/if}
      {/if}
      {#if showDeleteConflict}<p class="dim small" role="status">Тип чата изменился. Обновите список чатов перед удалением или выходом.</p>{/if}
      </div>
    {/if}
    {:else if error}
      <div class="error" role="alert">
        <p>{error}</p>
        <button class="retry" onclick={() => (infoRetry += 1)}>Повторить</button>
      </div>
    {:else}
      <div class="preview-lines" aria-hidden="true"><span></span><span></span><span></span></div>
    {/if}
    </div>
    </div>
    {#if activityOpen}
      <div class="content showing activity-scroll">
        <ProfileActivity {peerId} slot={accountSlot} kind={displayedKind} current={displayedIsCurrent}
          filtered={activityFiltered} privacy={sharedPrivacy}
          onjump={onopenchat ? jumpToMessage : undefined} />
      </div>
    {:else if tabs.length}
      {#key active}
      <div class="content" class:showing={!!active} hidden={!active}
        id={`${tabId}-content`}
        bind:this={contentEl}
        role={active ? "tabpanel" : undefined}
        aria-labelledby={active ? `${tabId}-${active}` : undefined}
        aria-busy={active && (current.loading || (!sharedReady && !blockError && !privacyError) || (!!shared.missing.length && !quoteError)) ? "true" : undefined}
      >
        {#if active === "media" || active === "gif"}
          <div class="grid">
            {#each shared.visible as message (message.id)}
              <div class="cell">
                <MessageImage {message} slot={accountSlot} cover targetWidth={128} onopen={(_thumbnail, time) => openGridViewer(message, time)} />
              </div>
            {/each}
          </div>
        {:else if active === "link"}
          <ul class="list">
            {#each shared.visible as message (message.id)}
              {@const links = extractUrlsFromTextAndEntities(message.text, message.entities, true)}
              {@const excerpt = linkExcerpt(maskMessageSpoilers(message), links)}
              <li class="item">
                <span class="ico small"><Icon name="link" size={18} /></span>
                <div class="grow">
                  {#each links as item, idx (`${item.href}\0${item.label ?? ""}\0${idx}`)}
                    <div class="link-entry">
                      <button
                        type="button"
                        class="link url"
                        onclick={() => void openExternalLink(item, message)}
                      >
                        {item.label || item.href}
                      </button>
                      {#if item.label && item.label !== item.href}
                        <span class="dim meta link-target">{item.href}</span>
                      {/if}
                    </div>
                  {/each}
                  {#if excerpt}<p class="snippet" dir="auto">{excerpt}</p>{/if}
                  <p class="dim meta" title={formatDay(message.date)}>{attachmentDate(message.date)}</p>
                </div>
                {@render gotoSource(message)}
              </li>
            {/each}
          </ul>
        {:else if active}
          <ul class="list">
            {#each shared.visible as message (message.id)}
              {@const sound = active === "voice" || active === "audio"}
              {@const label = fileTitle(message)}
              {@const extension = message.kind === "voice" ? "" : label.match(/[.][a-z0-9]{1,10}$/i)?.[0] ?? ""}
              <li class="file-item" class:sound>
                <button type="button" title={canSave(message) ? "Сохранить «" + label + "»" : "Сохранение недоступно"}
                  class="item file"
                  onclick={() => save(message)}
                  disabled={!canSave(message) || saved[message.id] === "Сохранение…"}
                  aria-busy={saved[message.id] === "Сохранение…"}
                >
                  {#if !sound}
                    <span class="ico small">
                      <Icon name={TAB_ICONS[active]} size={18} />
                    </span>
                  {/if}
                  <span class="grow">
                    <span class="name" class:voice-stamp={message.kind === "voice"} title={label} dir="auto"><span>{label.slice(0, label.length - extension.length)}</span>{extension}</span>
                    {#if !canSave(message) || saved[message.id]}
                      <span class="dim meta">{!canSave(message) ? "Сохранение недоступно" : saved[message.id]}</span>
                    {:else}
                      <span class="dim meta file-meta" title={formatDay(message.date)}>
                        {#if message.kind === "voice"}<span>Голосовое</span>{/if}
                        <span>{formatFileSize(message.fileSize)}</span>
                        {#if message.kind !== "voice"}<span>{attachmentDate(message.date)}</span>{/if}
                      </span>
                    {/if}
                  </span>
                  {#if canSave(message)}<Icon name="download" size={16} tone="muted" />{/if}
                </button>
                {@render gotoSource(message)}
                {#if sound && message.kind === "round"}
                  {#if canSave(message) && !message.mediaSpoiler && message.playable}
                    <button class="round-open" type="button" disabled={messageCacheState(accountSlot, message.peerId, message.id) === "pending"} onclick={() => {
                      if (showcaseCurrent() && isSharedVisible(message) && allowMessageCacheLoad(accountSlot, message.peerId, message.id)) viewer = message;
                    }}>Посмотреть кружок</button>
                  {:else if onopenchat && message.id > 0}
                    <button class="round-open" type="button" onclick={() => {
                      if (showcaseCurrent() && isSharedVisible(message)) jumpToMessage(message.id, message.topicId ?? undefined);
                    }}>Открыть кружок в чате</button>
                  {/if}
                {:else if sound}
                  <SharedAudio {message} slot={accountSlot} current={showcaseCurrent} />
                {/if}
              </li>
            {/each}
          </ul>
        {/if}

        {#if current.error}
          <div class="error small" role="alert">
            <p>{current.error}</p>
            <button class="retry" onclick={() => { if (active) retryPage(active); }}>Повторить</button>
          </div>
        {/if}
        {#if current.loading}
          {#if !shared.visible.length}
            <div class="attachment-skeleton" class:grid-skeleton={active === "media" || active === "gif"} aria-hidden="true">
              {#each Array(active === "media" || active === "gif" ? 9 : 5) as _}<span></span>{/each}
            </div>
          {/if}
          <p class="dim center" role="status">Загрузка…</p>
        {/if}
        {#if active && sharedPrivacy === null}
          <p class="dim center" role="status">{privacyError ? "Не удалось получить настройки приватности." : "Загружаем настройки приватности…"}</p>
          <button class="retry" disabled={checkingPrivacy} onclick={() => void retryPrivacy()}>Проверить настройки</button>
        {:else if active && !sharedReady}
          {#if blockError}
            <p class="error small" role="alert">{blockError}</p>
            <button class="retry" onclick={() => void checkBlockedStatus()}>Повторить</button>
          {:else}
            <p class="dim center" role="status">Проверяем список блокировок…</p>
          {/if}
        {:else if shared.missing.length}
          {#if quoteError}
            <p class="error small" role="alert">Не удалось проверить авторов цитат.</p>
            <button class="retry" onclick={() => (quoteError = false)}>Повторить</button>
          {:else}
            <p class="dim center" role="status">Проверяем авторов цитат…</p>
          {/if}
        {:else if !shared.visible.length && current.done && !current.error}
          <div class="category-empty" role="status">
            {#if active}<Icon name={TAB_ICONS[active]} size={30} tone="muted" />{/if}
            <span>Здесь пока ничего нет</span>
          </div>
        {/if}
        {#if sharedReady && !shared.missing.length && !current.done && !current.error && !current.loading && current.items.length && !shared.visible.length}
          <p class="dim center">Вложения скрыты настройками приватности</p>
          <button class="retry" onclick={showMore}>Показать ещё</button>
        {:else if sharedReady && active && !current.done && !current.loading && !current.error && current.items.length >= pageLimit(active)}
          <button class="retry" onclick={showMore}>Показать ещё</button>
        {:else if sharedReady && !current.done && !current.error}
          <div class="sentinel" bind:this={sentinel}></div>
        {/if}
      </div>
      {/key}
    {/if}
    </div>
  {/if}
</aside>

{#snippet gotoSource(message: Message)}
  {#if onopenchat && message.id > 0}
    <button type="button" class="goto-source" aria-label="К сообщению" title="К сообщению"
      onclick={() => { if (isSharedVisible(message)) jumpToMessage(message.id, message.topicId ?? undefined); }}>
      <Icon name="chat" size={16} />
    </button>
  {/if}
{/snippet}

{#if sender !== undefined && !masked}
  {#key sender}
    <InfoPanel peerId={sender} slot={accountSlot} {privacy} {docked} {horizontal} {panelWidth} {now}
      {ontogglehorizontal} {onresizewidth} {onclose} {onopenchat} {onmessagechat} {onpeermuted} {getMuted} {beginProfileMuteRead} {setMuted}
      onback={() => leaveSender()} onopensender={visitSender} />
  {/key}
{/if}

<div class="info-overlays-anchor"><div class="info-overlays-portal" inert={masked} use:portalToOverlays {@attach masked ? mask.coverPortal : undefined}>
{#if signedGiftOpen && home && sender === undefined && !masked && accountSlot && info?.id === peerId && info.kind === "user" && SignedGiftModalLazy.current}
  {@const SignedGiftModal = SignedGiftModalLazy.current}
  {#key `${accountSlot}:${peerId}`}
    <SignedGiftModal slot={accountSlot} recipientId={peerId} recipientName={info.title} onclose={() => (signedGiftOpen = false)} />
  {/key}
{/if}

{#if adminAuditOpen && accountSlot && info && info.id === peerId && isGroupLike && AdminAndAuditModalLazy.current}
  {@const AdminAndAuditModal = AdminAndAuditModalLazy.current}
  {@const targetId = info.id}
  {@const targetTitle = info.title}
  {#key `${accountSlot}:${peerId}`}
    <AdminAndAuditModal
      slot={accountSlot}
      peerId={targetId}
      chatTitle={targetTitle}
      loadPermissions={() => api.chatPermissions(targetId, accountSlot)}
      loadAdmins={(offset = 0) => api.chatAdmins(targetId, offset, 50, accountSlot)}
      loadAdminLog={(query, maxId) => api.chatAdminLog(targetId, query, maxId, accountSlot, 50)}
      oncreatepoll={oncreatepoll}
      onclose={() => (adminAuditOpen = false)}
    />
  {/key}
{/if}

{#if avatarViewerOpen && displayed?.photoId && ProfilePhotoViewerLazy.current}
  {@const ProfilePhotoViewer = ProfilePhotoViewerLazy.current}
  <ProfilePhotoViewer peerId={displayed.id} photoId={displayed.photoId} {title} kind={displayed.kind} slot={accountSlot} onclose={closeAvatarViewer} />
{/if}

{#if viewer}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    class="viewer"
    bind:this={viewerEl}
    onkeydown={trapViewerTab}
    onclick={(event) => {
      if (!(event.target instanceof Element) || !event.target.closest(".profile-viewer-caption")) closeViewer();
    }}
    role="dialog"
    aria-modal="true"
    aria-label="Просмотр"
    tabindex="-1"
  >
    <button
      type="button"
      class="viewer-backdrop"
      tabindex="-1"
      aria-hidden="true"
      in:viewerBackdropTransition|global
      out:viewerBackdropTransition|global={{ exit: true }}
      onintrostart={() => {
        viewerEl?.classList.remove("closing");
        viewerEl?.removeAttribute("inert");
      }}
      onoutrostart={() => {
        stopVideo(viewerEl?.querySelector("video"));
        viewerEl?.classList.add("closing");
        viewerEl?.setAttribute("inert", "");
      }}
    ></button>
    <div
      class="viewer-bar"
      in:viewerChromeTransition|global={{ y: -8 }}
      out:viewerChromeTransition|global={{ y: -6, exit: true }}
    >
      <button
        type="button"
        class="viewer-close"
        onclick={(event) => {
          event.stopPropagation();
          closeViewer();
        }}
        aria-label="Закрыть"
      ><Icon name="close" size={18} tone="solid" /></button>
      {#if onopenchat && viewer.id > 0}
        {@const message = viewer}
        <button type="button" class="viewer-source" title={formatDay(message.date)}
          onclick={(event) => {
            event.stopPropagation();
            if (!message || !isSharedVisible(message) || !showcaseCurrent()) return;
            const { id, topicId } = message;
            closeViewer();
            jumpToMessage(id, topicId ?? undefined);
          }}><Icon name="chat" size={17} tone="solid" />К сообщению</button>
      {/if}
      {#if viewer.playable && canSave(viewer)}
        {@const message = viewer}
        <button
          class="save"
          disabled={saved[message.id] === "Сохранение…"}
          aria-busy={saved[message.id] === "Сохранение…"}
          onclick={(event) => { event.stopPropagation(); void save(message); }}
        >
          {saved[message.id] ?? "Сохранить"}
        </button>
      {/if}
    </div>
    <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
    <div
      class="stage"
      onclick={(event) => { if (event.target !== event.currentTarget) event.stopPropagation(); }}
      in:viewerMediaTransition|global
      out:viewerMediaTransition|global={{ exit: true }}
    >
      {#if viewerError}
        <p class="error small" role="alert">{viewerError}</p>
        <button type="button" class="retry" onclick={retryViewer}>Повторить</button>
      {:else if viewerVideo && full}
        <!-- svelte-ignore a11y_media_has_caption -->
        <video
          src={full}
          onerror={viewerDecodeFailed}
          controls
          controlsList={viewer.exportProtected ? "nodownload" : undefined}
          disablePictureInPicture={viewer.exportProtected ? true : undefined}
          autoplay={viewerAutoplay && !viewerStartAt && !masked}
          onplay={(e) => {
            if (masked || (!pageVisible() && document.pictureInPictureElement !== e.currentTarget)) e.currentTarget.pause();
            else if (!e.currentTarget.paused) stopChatPlayback();
          }}
          use:videoLifecycle={viewerStartAt}
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        ></video>
      {:else if full && !viewerVideo}
        <img
          src={full}
          onerror={viewerDecodeFailed}
          alt=""
          decoding="async"
          draggable={viewer.exportProtected ? false : undefined}
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        />
      {:else if viewer.playable}
        <Progress done={viewerBytes} total={viewer.fileSize} size={84} />
      {:else if thumb}
        <img
          src={thumb}
          onerror={viewerDecodeFailed}
          alt=""
          decoding="async"
          draggable={viewer.exportProtected ? false : undefined}
          oncontextmenu={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
          ondragstart={(e) => { if (viewer?.exportProtected) e.preventDefault(); }}
        />
      {:else}
        <Progress size={84} />
      {/if}
    </div>
    {#if viewer.text && !masked}
      <div class="profile-viewer-caption" dir="auto">
        <ViewerCaptionText message={viewer} {masked} />
      </div>
    {/if}
  </div>
{/if}

{#if pendingLinkConfirm}
  {@const decision = pendingLinkConfirm.decision}
  <div class="confirm">
    <button
      type="button"
      class="confirm-backdrop"
      onclick={() => resolvePendingLinkConfirm(false)}
      tabindex="-1"
      aria-hidden="true"
    ></button>
    <div
      class="confirm-box glass-panel-static"
      role="alertdialog"
      aria-modal="true"
      aria-label="Перейти по ссылке?"
      tabindex="-1"
      bind:this={linkConfirmBoxEl}
      onkeydown={trapLinkConfirmTab}
    >
      <h2>Перейти по ссылке?</h2>
      <p class="confirm-host">Домен: <strong>{decision.host}</strong></p>
      <ul class="confirm-reasons">
        {#each describeLinkReasons(decision.reasons) as reason, i (i)}
          <li>{reason}</li>
        {/each}
      </ul>
      <p class="confirm-href">{decision.href}</p>
      <div class="confirm-actions">
        <button
          type="button"
          class="ghost"
          bind:this={linkConfirmCancelBtn}
          onclick={() => resolvePendingLinkConfirm(false)}
        >
          Отмена
        </button>
        <button
          type="button"
          class="danger"
          onclick={() => resolvePendingLinkConfirm(true)}
        >
          Открыть
        </button>
      </div>
    </div>
  </div>
{/if}

{#if profileQr && info?.username && (profileQr === "plain" || !masked)}
  <QrProfileModal
    username={info.username}
    displayTitle={info.title}
    kind={info.kind}
    gift={profileQr === "plain" ? null : profileQr}
    onclose={() => (profileQr = null)}
  />
{/if}
</div></div>

<style>
  .info-overlays-anchor,
  .info-overlays-portal {
    display: contents;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    z-index: calc(var(--z-panel, 25) - 1);
    background: var(--scrim);
    animation: none;
  }

  .panel {
    --info-gutter: 14px;
    --profile-card: color-mix(in srgb, var(--bg-input) 66%, transparent);
    /* One optical column is shared by the contact rows, common groups and
       management actions, including when a value wraps under large text. */
    --profile-row-inset: 10px;
    --profile-row-gap: 10px;
    --profile-row-icon-size: clamp(29px, calc(var(--fs-md) * 1.5), 38px);
    --profile-row-icon-bg: color-mix(in srgb, var(--text) 7%, transparent);
    --profile-row-icon-fg: var(--text-dim);
    --profile-row-line: calc(var(--fs-md) * 1.32);
    --profile-row-text-offset: max(0px, calc((var(--profile-row-icon-size) - var(--profile-row-line)) / 2));
    --profile-row-icon-offset: max(0px, calc((var(--profile-row-line) - var(--profile-row-icon-size)) / 2));
    container: profile-panel / size;
    position: absolute;
    inset: 0 0 0 auto;
    z-index: var(--z-panel, 25);
    width: min(var(--info-panel-w, 560px), calc(100% - 32px));
    display: flex;
    flex-direction: column;
    overflow: hidden;
    overscroll-behavior: contain;
  }

  .panel-resize-grip {
    position: absolute;
    inset: 0 auto 0 0;
    width: 10px;
    z-index: 6;
    cursor: col-resize;
    touch-action: none;
  }

  .panel-resize-grip::after {
    content: "";
    position: absolute;
    left: 3px;
    top: 28px;
    bottom: 28px;
    width: 2px;
    border-radius: 999px;
    background: var(--accent);
    opacity: 0;
    transition: opacity 150ms ease;
  }

  .panel-resize-grip:hover::after,
  .panel-resize-grip.active::after,
  .panel-resize-grip:focus-visible::after {
    opacity: 0.72;
  }

  .panel-resize-grip:focus-visible {
    outline: none;
  }

  header .header-actions {
    --header-hit: var(--hit-min);
    margin-inline-start: auto;
    display: inline-grid;
    grid-auto-flow: column;
    grid-auto-columns: var(--header-hit);
    align-items: center;
    gap: 4px;
    flex: none;
  }
  /* Use one optical grid for layout, pin and close, not the global close
     button's larger minimum beside differently padded local buttons. */
  header .header-actions > button {
    display: grid;
    place-items: center;
    box-sizing: border-box;
    width: var(--header-hit);
    height: var(--header-hit);
    min-width: var(--header-hit);
    min-height: var(--header-hit);
    padding: 0;
    line-height: 1;
    border-radius: 999px;
  }
  .sheet-layout-btn {
    width: 30px;
    height: 30px;
    border-radius: 999px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-dim);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  @media (pointer: coarse) {
    header .header-actions { --header-hit: var(--hit-touch); }
    .sheet-layout-btn {
      min-width: var(--hit-touch);
      min-height: var(--hit-touch);
    }
  }

  .sheet-layout-btn:hover {
    background: color-mix(in srgb, var(--text) 8%, transparent);
    color: var(--text);
  }

  .sheet-layout-btn.active {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    border-color: color-mix(in srgb, var(--accent) 34%, transparent);
    color: var(--text);
  }

  @container profile-panel (min-width: 540px) and (min-width: 35em) {
    .panel.horizontal dl.card {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 2px 6px;
      padding: 4px 3px;
    }

    .panel.horizontal .card .about-row,
    .panel.horizontal .contact-basics .common-groups-static,
    .panel.horizontal .contact-basics :global(.common-groups) {
      grid-column: 1 / -1;
    }
    /* Span any solitary identifier or solitary date across both columns so
       no half-width row sits beside an empty cell. */
    .panel.horizontal .contact-basics.solo-identifier :is(.phone-row, .username-row),
    .panel.horizontal .contact-basics.solo-date :is(.birthday-row, .registration-row) {
      grid-column: 1 / -1;
    }
    /* Treat QR as the trailing action of a half-width username row.
       A solitary full-width identifier keeps its compact inline control. */
    .panel.horizontal .contact-basics:not(.solo-identifier) .username-dd {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      justify-content: stretch;
    }
    .panel.horizontal .contact-basics:not(.solo-identifier) .username-dd .qr-inline-btn {
      justify-self: end;
    }
  }

  .bio-link {
    display: inline;
    padding: 0;
    margin: 0;
    border: 0;
    background: transparent;
    font: inherit;
    color: var(--link, var(--accent));
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
    word-break: break-word;
    text-align: left;
  }

  .bio-link:hover {
    opacity: 0.85;
  }

  .panel[hidden], .profile-details[hidden], .content[hidden] { display: none; }
  .panel:focus-visible { outline: none; }
  .panel.profile-dragging { user-select: none; }
  .panel > header { touch-action: pan-y; }
  .panel.profile-dragging > header { cursor: grabbing; touch-action: none; }
  .profile-workspace {
    position: relative;
    display: flex;
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .profile-workspace.activity { flex-direction: column; }
  .profile-scroll, .content {
    flex: 1 1 0;
    min-width: 0;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    padding-bottom: var(--info-gutter);
    scroll-padding-block: var(--info-gutter);
  }
  /* Full peer info can make the overview scrollable after the first paint.
     Reserve the same gutter on both sides of that hand-off (without changing
     the shared-media rail's width). Activity periods can also gain rows. */
  .profile-workspace.home > .profile-scroll, .activity-scroll { scrollbar-gutter: stable; }
  .profile-scroll { display: flex; flex-direction: column; container: profile-body / inline-size; }
  .profile-scroll > :global(*) { flex-shrink: 0; }
  .profile-details { display: flex; flex-direction: column; }
  .profile-details > :global(*) { flex-shrink: 0; }
  .profile-scroll.shared { flex: 0 0 max(13.5em, min(34cqw, 208px)); }
  /* Use the intrinsic header height, but keep the calendar reachable in short
     panels. Outrank shared/no-media rules consistently at every panel width. */
  .profile-workspace.activity > .profile-scroll.activity-navigation { flex: 0 1 auto; max-height: 45%; padding: 0; }
  .content.activity-scroll { padding-bottom: 0; }
  .no-media .profile-scroll.shared { flex: none; max-height: 45%; }
  /* Give the vertical category rail a readable minimum for labels and the
     notification switch, while reserving 15em for attachment titles/actions. */
  @container profile-panel (width < 480px) or (width < 28.5em) {
    .profile-workspace { flex-direction: column; }
    .profile-scroll.shared { flex: none; max-height: 55%; }
  }

  .panel:not(.docked) {
    inset: 0;
    margin: auto;
    height: min(820px, calc(100% - 32px));
    max-width: calc(100% - 32px);
    background: var(--glass-bg-elevated);
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-sheet, 22px);
    box-shadow: var(--glass-shadow);
    animation: none;
    transform-origin: center;
  }
  .panel:global([data-sheet-exiting]) { pointer-events: none; }

  :global(:root[data-eco="true"]) .panel:not(.docked),
  :global(:root[data-hq="false"]) .panel:not(.docked) {
    background: var(--glass-panel-solid);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  .panel.docked {
    position: static;
    width: 100%;
    height: 100%;
    margin: 0;
    background: transparent;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    border: none;
    border-radius: 0;
    box-shadow: none;
  }

  .content.showing { animation: attachment-reveal calc(140ms * var(--anim-speed-scale, 1)) ease-out; }
  @keyframes attachment-reveal {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .attachment-skeleton { display: grid; gap: 12px; padding: 12px; }
  .attachment-skeleton span { height: 48px; border-radius: 8px; background: var(--bg-raised); }
  .attachment-skeleton.grid-skeleton { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .attachment-skeleton.grid-skeleton span { height: auto; aspect-ratio: 1; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .content.showing { animation: none; }
  @media (prefers-reduced-motion: reduce) { .content.showing { animation: none; } }

  /* A passive dock can appear before peer_info. Animate the fixed surface
     once, not freshly inserted children: title and avatar must not slide in
     separately when a snapshot resolves or a scrollbar appears. Explicit
     sheet/pin interactions keep their own transitions. */
  @keyframes docked-profile-opacity { from { opacity: 0; } to { opacity: 1; } }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .panel.docked {
      animation: docked-profile-opacity calc(140ms * var(--anim-speed-scale, 1)) ease-out;
    }
  }

  header {
    display: flex;
    align-items: center;
    flex: none;
    gap: 8px;
    padding: 6px 10px 6px 16px;
    min-height: 48px;
    border-bottom: 1px solid var(--contour-edge);
    font-size: var(--fs-lg);
    font-weight: 600;
  }
  .panel-heading {
    display: flex;
    align-items: center;
    min-width: 0;
    gap: 7px;
  }
  .panel-heading > span {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .panel-heading > .section-owner { max-width: 40%; }
  .tech-identifiers { flex-wrap: wrap; }
  .profile-link-error { padding: .5em 1em; overflow-wrap: anywhere; }
  .panel-heading > small {
    overflow: hidden;
    text-overflow: ellipsis;
    font-size: var(--fs-xs);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    font-weight: 500;
    white-space: nowrap;
  }
  .panel-heading .sheet-layout-btn { flex: none; margin-left: -8px; }
  .hero {
    position: relative;
    isolation: isolate;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: 18px;
    padding: 14px var(--info-gutter) 12px;
    min-width: 0;
    overflow: hidden;
  }
  .hero-avatar-bloom { box-shadow: 0 0 0 2px var(--contour-edge), 0 4px 14px #0002; }
  .hero h2 { font-size: calc(var(--fs-xl) * 1.12); font-weight: 650; line-height: 1.2; letter-spacing: -.018em; }
  .hero .dim { font-size: var(--fs-sm); color: var(--text-dim); }
  .hero p.online { color: var(--ok); font-weight: 600; }
  .hero.online .hero-avatar-bloom { position: relative; }
  .hero.online .hero-avatar-bloom::after {
    content: ""; position: absolute; right: 6%; bottom: 6%; pointer-events: none;
    width: 16%; aspect-ratio: 1; border-radius: 50%; background: var(--ok);
    box-shadow: 0 0 0 3px var(--bg-input);
  }
  /* Put channel and music side by side below the identifiers. Query the
     identity column itself (not the whole panel) to keep each strip legible.
     A single real item stays compact; when both cannot fit, use two rows. */
  .profile-features {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 3px;
    justify-self: start;
    width: fit-content;
    min-width: 0;
    /* A small identity accessory, not a second wide profile card. Large
       accessibility text can widen it within the existing identity column. */
    max-width: min(100%, max(216px, calc(216px * var(--text-scale, 1))));
  }
  .profile-features :global(.profile-music) { width: 100%; max-width: 100%; }
  .profile-features:has(:global(.profile-music.expanded)) {
    width: 100%;
    max-width: 100%;
  }
  .profile-features:has(:global(.profile-music.expanded)) .profile-channel {
    width: fit-content;
    max-width: min(100%, max(216px, calc(216px * var(--text-scale, 1))));
  }
  .panel .profile-features :global(.profile-music.expanded) {
    grid-column: 1 / -1;
    width: 100%;
    max-width: 100%;
  }
  @container profile-identity (min-width: 360px) and (min-width: 20em) {
    .profile-features.paired {
      --paired-chip-cap: max(180px, calc(180px * var(--text-scale, 1)));
      grid-template-columns: repeat(2, minmax(0, max-content));
      /* Fit the text, not the whole identity column. Wider labels can
         shrink without pushing the neighbouring chip or its arrow away. */
      width: fit-content;
      max-width: 100%;
      gap: 6px;
      align-items: start;
    }
    .profile-features.paired:has(:global(.profile-music.expanded)) {
      grid-template-columns: minmax(0, 1fr);
      width: 100%;
    }
    .profile-features.paired .profile-channel,
    .profile-features.paired :global(.profile-music) { max-width: var(--paired-chip-cap); }
    .profile-features.paired:has(:global(.profile-music.expanded)) .profile-channel {
      justify-self: start;
      width: fit-content;
      max-width: var(--paired-chip-cap);
    }
    /* Two very short lines give the title priority over the metadata instead
       of showing "Бе…" for the channel in a compact paired row. */
    .profile-features.paired .channel-copy {
      display: grid;
      gap: 0;
    }
    .profile-features.paired .channel-copy small::before { content: none; }
  }
  @media (pointer: coarse) {
    @container profile-identity (width < 420px) {
      /* Two 44px touch targets per player need a little more room for the
         seek control; return to one compact column on smaller touch panels. */
      .profile-features.paired {
        grid-template-columns: minmax(0, 1fr);
        width: fit-content;
        max-width: min(100%, max(216px, calc(216px * var(--text-scale, 1))));
        gap: 3px;
      }
      .profile-features.paired:has(:global(.profile-music.expanded)) {
        width: 100%;
        max-width: 100%;
      }
      .profile-features.paired .profile-channel,
      .profile-features.paired :global(.profile-music) { max-width: 100%; }
      .profile-features.paired:has(:global(.profile-music.expanded)) .profile-channel {
        width: fit-content;
        max-width: min(100%, max(216px, calc(216px * var(--text-scale, 1))));
      }
    }
  }
  .profile-channel {
    display: flex; align-items: center; gap: 4px;
    width: 100%; min-width: 0; box-sizing: border-box;
    padding: 1.5px 5px 1.5px 2px;
    border: 0; border-radius: 10px;
    background: color-mix(in srgb, var(--text) 6%, transparent);
    font: inherit; text-align: start; color: var(--text); cursor: pointer;
  }
  .profile-channel:hover { background: color-mix(in srgb, var(--text) 12%, transparent); }
  .profile-channel:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  .channel-copy { flex: 1; display: flex; align-items: baseline; min-width: 0; gap: .3em; line-height: 1.15; }
  .channel-copy small { flex: none; font-size: var(--fs-xs); color: var(--text-dim); white-space: nowrap; }
  .channel-copy small::before { content: "·"; margin-inline-end: .3em; }
  .channel-copy strong { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-sm); font-weight: 600; }
  .channel-arrow { flex: none; display: grid; place-items: center; width: 16px; height: 24px; color: var(--text-dim); }
  @container profile-panel (max-width: 479.98px) {
    .profile-features { justify-self: center; }
    .profile-features:has(:global(.profile-music.expanded)) .profile-channel { justify-self: center; }
  }
  @container profile-body (max-width: 320px) {
    .profile-features { justify-self: center; }
    .profile-features:has(:global(.profile-music.expanded)) .profile-channel { justify-self: center; }
  }
  @container profile-panel (max-width: 23em) {
    .channel-copy { display: grid; gap: 0; }
    .channel-copy small { white-space: normal; overflow-wrap: anywhere; }
    .channel-copy small::before { content: none; }
  }
  @media (pointer: coarse) { .profile-channel { min-height: 47px; } }
  @media (forced-colors: active) { .profile-channel { outline: 1px solid ButtonBorder; } }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .profile-channel {
      transition: background-color var(--dur-ui) var(--ease-ui);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .channel-arrow {
      transition: transform var(--dur-ui) var(--ease-ui);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .profile-channel:hover .channel-arrow { transform: translateX(1px); }
  }
  .hero-avatar-bloom {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 108px;
    height: 108px;
    flex: none;
    border-radius: 50%;
  }

  .profile-name { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-width: 0; width: 100%; container: profile-identity / inline-size; }
  .name-line { display: flex; flex-wrap: wrap; align-items: center; min-width: 0; gap: 4px; }
  .name-line:has(:global(.client-badges:empty)):not(:has(.profile-emoji-status)) { gap: 0; }
  .profile-emoji-status {
    display: inline-flex; align-items: center; justify-content: center; flex: none;
    line-height: 1; vertical-align: middle;
  }
  .profile-emoji-status.collectible {
    padding: 1px; border-radius: 6px;
    background: color-mix(in srgb, var(--collectible, var(--accent)) 14%, transparent);
  }

  @container profile-body (max-width: 320px) {
    .hero { grid-template-columns: minmax(0, 1fr); justify-items: center; text-align: center; gap: 12px; }
    .profile-name { max-width: 100%; }
    .name-line, .id-chips { justify-content: center; }
  }
  @container profile-body (max-width: 220px) {
    .hero { padding-block: 18px; }
    .hero-avatar-bloom { width: 88px; height: 88px; }
    .hero-avatar-bloom :global(.avatar) { width: 100% !important; height: 100% !important; }
    .hero h2 { font-size: var(--fs-lg); }
  }

  .hero-id-pill,
  .copy-field {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .copy-field {
    max-width: 100%;
  }

  .copy-field > span {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .hero-id-pill {
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim);
    font: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    line-height: 1.3;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .hero-id-pill:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 36%, transparent);
  }

  .hero-id-pill:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent) 65%, transparent);
    outline-offset: 2px;
  }

  h2 {
    max-width: 100%;
    min-width: 0;
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  p {
    margin: 0;
  }

  p.dim {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .preview-lines { display: grid; gap: 20px; margin: 18px var(--info-gutter); }
  .preview-lines span { height: 10px; width: 74%; background: color-mix(in srgb, var(--text-dim) 13%, transparent); border-radius: 8px; }
  .preview-lines span:nth-child(2) { width: 53%; }
  .preview-lines span:last-child { width: 63%; }

  .loading,
  .error {
    overflow-wrap: anywhere;
    padding: 16px;
  }

  .error.small {
    padding: 4px var(--info-gutter) 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .retry {
    margin-top: var(--space-2);
    padding: 6px 14px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-control, 12px);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--accent);
    font-size: var(--fs-sm);
    transition: background 150ms ease, border-color 150ms ease;
  }

  .retry:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--field-border));
  }

  .error.small .retry {
    font-size: var(--fs-xs);
  }

  .center {
    padding: var(--space-3) var(--space-4);
    text-align: center;
  }

  .actions {
    --profile-action-font: calc(var(--fs-sm) * 1.15);
    display: grid;
    font-size: var(--profile-action-font);
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5em), 1fr));
    gap: 5px;
    margin: 0;
  }
  .actions .tile {
    justify-content: center;
    gap: 8px;
    padding-block: 9px;
    min-height: max(44px, var(--hit-min));
    font-size: var(--profile-action-font);
  }
  @media (pointer: coarse) {
    .actions .tile { min-height: var(--hit-touch); }
  }
  .actions .tile span { overflow-wrap: anywhere; }
  .tile {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    flex: 1 0 126px;
    gap: 10px;
    padding: 8px 12px;
    min-height: 38px;
    min-width: 0;
    border-radius: var(--radius-control, 12px);
    border: none;
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    color: var(--accent);
    font-size: var(--fs-sm);
    font-weight: 550;
    transition: background-color 140ms ease;
    text-align: left;
    cursor: pointer;
  }
  .tile span { min-width: 0; overflow-wrap: normal; }
  .tile :global(svg) { flex: none; }
  .profile-action-list {
    display: grid;
    gap: 2px;
    padding: 3px;
  }
  .profile-action-list > .members-toggle, .profile-action-list .chat-actions .tile {
    border-radius: var(--radius-sm, 10px);
  }
  .chat-actions { display: grid; gap: 2px; min-width: 0; }
  .profile-action-list > .members-toggle + .chat-actions,
  .profile-action-list > .members-body + .chat-actions {
    border-top: 1px solid var(--contour-edge);
    padding-top: 2px;
  }
  .chat-actions .tile {
    justify-content: flex-start;
    gap: var(--profile-row-gap);
    padding: 8px var(--profile-row-inset);
    color: var(--danger);
    background: transparent;
    font-size: var(--fs-sm);
  }
  .chat-actions .tile > span:last-child { overflow-wrap: anywhere; }
  .chat-actions .tile .ico { color: inherit; background: color-mix(in srgb, currentColor 11%, transparent); }
  .chat-actions .tile:hover:not(:disabled) { background: color-mix(in srgb, var(--danger) 8%, transparent); }
  .chat-actions .tile:disabled { cursor: progress; }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.chat-actions .tile, .members-toggle) {
      transition: background-color 140ms ease, scale var(--dur-press) ease-out;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.chat-actions .tile, .members-toggle):not(:disabled):active {
      scale: var(--press-scale-lg, 1);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .panel:not(.docked):not(:has(.panel-resize-grip.active)) {
      transition: width calc(200ms * var(--anim-speed-scale, 1)) var(--ease-ui);
    }
  }
  .tile:hover { background: color-mix(in srgb, currentColor 15%, transparent); }
  @container profile-panel (max-width: 330px) {
    .actions .tile { padding-inline: 6px; gap: 5px; }
    .hero-link span { display: none; }
    .hero-link { justify-content: center; width: 28px; }
  }
  .card {
    margin: 0 var(--info-gutter) 6px;
    padding: 4px 3px;
    border-radius: var(--radius-control, 12px);
    background: var(--profile-card);
  }
  /* The contact card is already inside the navigation gutter. Do not indent
     it a second time; all profile icon columns share the same starting edge. */
  .contact-basics {
    --contact-value-size: calc(var(--fs-md) * 1.13);
    --contact-label-size: calc(var(--fs-xs) * 1.15);
    --profile-row-icon-size: clamp(32px, calc(var(--contact-value-size) * 1.5), 43px);
    margin-inline: 0;
    margin-block-end: 0;
  }
  .contact-basics .row dd { font-size: var(--contact-value-size); }
  .contact-basics .row dt { font-size: var(--contact-label-size); }
  .contact-basics .phone-region-pill {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)) * 1.15);
  }
  .contact-basics .qr-inline-btn { min-height: 25px; }
  .card.contact-basics :global(.profile-group-count) { font-size: var(--contact-label-size); }
  /* Leave a clear group gap after destructive/primary actions while keeping
     the contact block itself free of unused bottom/inter-row space. */
  .actions + .contact-basics { margin-block-start: 8px; }
  .contact-basics .row {
    padding-block: 6px;
    align-items: center;
  }
  @keyframes profile-contact-arrive {
    from { opacity: 0; translate: 0 5px; }
    to { opacity: 1; translate: 0 0; }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics > .row {
      animation: profile-contact-arrive calc(190ms * var(--anim-speed-scale, 1)) var(--ease-out-expo) both;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics > .row:nth-child(2) { animation-delay: 24ms; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics > .row:nth-child(3) { animation-delay: 48ms; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics > .row:nth-child(n + 4) { animation-delay: 68ms; }
  }
  .contact-basics .row > .ico { margin-top: 0; }
  .contact-basics .row > div { padding-top: 0; }
  .contact-basics .about-row {
    align-items: flex-start;
    padding-block-end: 5px;
  }
  /* A multi-line biography is a text block, not a centered single value.
     Keep its icon aligned to the first line's optical centre without negative
     margins, and avoid orphan last words with text-wrap: pretty. */
  .contact-basics .about-row > .ico {
    margin-block-start: max(0px, calc((var(--contact-value-size) * 1.32 - var(--profile-row-icon-size)) / 2));
  }
  .contact-basics .about-row > div {
    padding-block-start: max(0px, calc((var(--profile-row-icon-size) - var(--contact-value-size) * 1.32) / 2));
  }
  .contact-basics .about { text-wrap: pretty; }
  .contact-basics .username-dd .link {
    min-width: 0;
    max-width: 100%;
    justify-self: start;
    overflow-wrap: anywhere;
  }
  /* Give the username a genuinely shrinkable track. max-content made long
     handles push the QR action out of line in narrow drawers. */
  .contact-basics .username-dd {
    grid-template-columns: minmax(0, 1fr) auto;
    width: 100%;
    max-width: 100%;
    gap: 6px;
  }
  .contact-basics .username-row > div { min-width: 0; }
  .contact-basics .username-dd .link {
    display: block;
    padding: 3px 8px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--accent) 7%, transparent);
    line-height: 1.3;
    text-align: start;
  }
  .contact-basics .username-dd .link:hover,
  .contact-basics .username-dd .link:focus-visible {
    background: color-mix(in srgb, var(--accent) 13%, transparent);
  }
  .contact-basics .qr-inline-btn { flex: none; }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics .username-dd :is(.link, .qr-inline-btn) {
      transition: background-color var(--dur-ui) var(--ease-ui),
        border-color var(--dur-ui) var(--ease-ui), color var(--dur-ui) var(--ease-ui),
        scale var(--dur-press) ease-out;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"]))
    .contact-basics .username-dd :is(.link, .qr-inline-btn):active { scale: .97; }
  }
  @media (pointer: coarse) {
    .contact-basics .qr-inline-btn {
      min-width: var(--hit-touch);
      min-height: var(--hit-touch);
      justify-content: center;
    }
  }
  .contact-basics :global(.common-groups .trigger) { padding-block: 6px; }
  /* The whole row is a hit target, but keep the compact count/disclosure
     beside its label, rather than at the far end of a full-width grid span. */
  .contact-basics :global(.common-groups .trigger .name) {
    flex: 0 1 auto;
    font-size: var(--contact-value-size);
  }
  .contact-basics .common-groups-static { justify-content: flex-start; }
  .contact-basics .common-groups-static dt { font-size: var(--contact-value-size); }
  .contact-basics .common-groups-static dd { font-size: var(--contact-label-size); }
  .panel.profile-accent-bg .profile-workspace {
    background: radial-gradient(ellipse 104% 280px at 15% 0%, color-mix(in srgb, var(--profile-tint) 13%, transparent), transparent 85%);
  }

  @media (prefers-reduced-transparency: reduce) {
    .panel:not(.docked),
    .panel.profile-accent-bg {
      background: var(--glass-panel-solid);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }

    header,
    :global(:root[data-theme="light"]) header {
      background: var(--glass-panel-solid, var(--bg-raised));
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  .row {
    display: flex;
    align-items: flex-start;
    gap: var(--profile-row-gap);
    padding: 7px var(--profile-row-inset);
    min-width: 0;
  }

  .common-groups-static { container: common-group-row / inline-size; align-items: center; justify-content: space-between; }
  .common-groups-static dt {
    display: flex; align-items: center; gap: var(--profile-row-gap); min-width: 0;
    margin: 0; color: var(--text); font-size: var(--fs-md); overflow-wrap: anywhere;
  }
  .common-groups-static .ico {
    width: var(--profile-row-icon-size); height: var(--profile-row-icon-size);
    border-radius: var(--radius-sm); background: var(--profile-row-icon-bg);
  }
  @container common-group-row (max-width: 10.75em) {
    .common-groups-static .ico { display: none; }
    .common-groups-static, .common-groups-static dt { gap: 5px; }
  }
  /* The read-only and expandable forms share the same quiet numeric badge. */
  .card :global(.profile-group-count) {
    display: inline-block; flex: none; box-sizing: border-box;
    min-inline-size: 1.65em; max-inline-size: 42%; padding: .08em .45em;
    border-radius: 999px; background: var(--profile-row-icon-bg);
    color: var(--text-dim); font-size: var(--fs-xs); font-weight: 600;
    line-height: 1.35; text-align: center; font-variant-numeric: tabular-nums;
    margin: 0; overflow-wrap: anywhere;
  }
  .row > div {
    flex: 1;
    min-width: 0;
    padding-top: var(--profile-row-text-offset);
    overflow-wrap: anywhere;
  }
  .row > .ico {
    margin-top: var(--profile-row-icon-offset);
  }

  .phone-caption {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 6px;
  }

  .phone-region-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    max-width: 100%;
    line-height: 1.3;
  }

  .tech-copy-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .technical-json {
    margin: 0 0 8px;
    padding: 8px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .ico {
    flex: none;
    width: 23px;
    height: 25px;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm, 10px);
    background: transparent;
    border: none;
    box-shadow: none;
    color: var(--text-dim);
  }

  .row > .ico,
  .members-toggle > .ico,
  .chat-actions .ico {
    width: var(--profile-row-icon-size);
    height: var(--profile-row-icon-size);
    border-radius: var(--radius-sm, 10px);
    background: var(--profile-row-icon-bg);
    color: var(--profile-row-icon-fg);
  }
  /* Static metadata does not change just because the pointer crosses it.
     Only the actual links/actions provide an interactive hover affordance. */
  .members-toggle:hover > .ico, .row:focus-within > .ico, .item:hover .ico {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    color: var(--accent);
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .ico {
      transition: background-color 140ms ease, color 140ms ease;
    }
  }

  .ico.small {
    width: 40px;
    height: 40px;
  }

  dd {
    margin: 0;
    font-size: var(--fs-md);
    line-height: 1.32;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }

  .id-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .about {
    white-space: pre-wrap;
  }

  dt {
    margin-top: 1px;
    color: var(--text-dim);
    font-size: var(--fs-xs);
  }

  .link {
    padding: 0;
    background: none;
    color: var(--accent);
    font: inherit;
    text-align: left;
    overflow-wrap: anywhere;
  }

  .phone-toggle-btn {
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: 0;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    text-align: left;
    transition: filter 180ms ease;
  }

  .phone-toggle-btn.blurred {
    filter: blur(4px);
  }

  .members-card { padding: 0 3px; }
  .members-toggle:hover { background: var(--bg-hover); }
  .members-toggle[aria-expanded="true"] .members-chev[aria-hidden="true"] { transform: rotate(90deg); }
  .members-chev[aria-hidden="true"] { display: flex; }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .members-chev[aria-hidden="true"] {
      transition: transform 160ms ease;
    }
  }

  .members-toggle {
    display: flex;
    align-items: center;
    gap: var(--profile-row-gap);
    width: 100%;
    padding: 8px var(--profile-row-inset);
    border-radius: inherit;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    font-size: var(--fs-sm);
    cursor: pointer;
    text-align: left;
  }

  .members-title {
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
    font-weight: 500;
  }

  .action-hint {
    display: block;
    margin-top: 2px;
    font-size: var(--fs-xs);
    color: var(--text-dim);
    font-weight: 400;
  }

  .members-chev {
    flex: none;
    color: var(--accent);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .members-body {
    padding: 4px 10px 10px;
  }

  @container profile-panel (max-width: 25em) {
    .members-body { padding-inline: 10px; }
    .profile-workspace { --profile-row-inset: 9px; --profile-row-gap: 8px; }
    .members-list .member-row-btn { flex-direction: column; gap: 2px; align-items: start; }
    .member-row-btn .member-name, .member-row-btn .member-handle {
      overflow-wrap: anywhere;
      white-space: normal;
      max-width: 100%;
    }
  }

  /* In the side-by-side header the text block grows when optional fields
     arrive. Anchor both columns instead of recentering the name/avatar. */
  @container profile-panel (min-width: 480px) {
    .hero { align-items: start; }
    .profile-name { padding-block-start: 4px; }
  }

  @container profile-panel (max-width: 479.98px) {
    .hero { grid-template-columns: minmax(0, 1fr); justify-items: center; text-align: center; gap: 8px; padding: 12px 8px; }
    .profile-name { max-width: 100%; }
    .name-line, .id-chips { justify-content: center; }
  }

  @container profile-panel (max-width: 19em) {
    .hero h2 { font-size: var(--fs-lg); }
    .header-actions { flex: none; }
    header { gap: 4px; padding-left: 12px; }
    .panel-heading { font-size: var(--fs-md); }
    .panel-heading small { display: none; }
    /* Give the current section a full line rather than truncating both
       the owner and destination into two indistinguishable fragments. */
    header:has(.section-owner) {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      row-gap: 2px;
    }
    header:has(.section-owner) .panel-heading { display: contents; }
    header:has(.section-owner) .panel-heading > .sheet-layout-btn { grid-area: 1 / 1; }
    .panel-heading > .section-owner { grid-area: 1 / 2; max-width: 100%; font-size: var(--fs-sm); }
    .panel-heading > .section-owner + [aria-hidden="true"] { display: none; }
    header:has(.section-owner) .header-actions { grid-area: 1 / 3; }
    .panel-heading > .section-location { grid-area: 2 / 1 / auto / -1; white-space: normal; overflow-wrap: anywhere; }
  }

  .members-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 260px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .member-row-btn {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 5px 0;
    border-radius: 8px;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    text-align: left;
  }

  .member-row-btn:hover {
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .member-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .member-handle {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 45%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .hero-identifiers { gap: 5px; }
  .hero-id-pill { min-height: 28px; }
  .hero-username { color: var(--accent); }
  .hero-username span { min-width: 0; overflow-wrap: anywhere; }
  .identity-label { opacity: .7; font-size: .9em; }
  .profile-presence { min-width: 0; overflow-wrap: anywhere; }
  .activity-peek {
    display: inline-flex; align-items: center; gap: 3px; vertical-align: baseline; margin: 0 0 0 4px; padding: 1px 7px 1px 6px;
    border: 1px solid transparent; border-radius: 999px;
    color: color-mix(in srgb, var(--accent) 82%, var(--text));
    background: color-mix(in srgb, var(--accent) 9%, transparent);
    font: inherit; font-size: 0.94em; font-weight: 560; line-height: 1.35;
    font-variant-numeric: tabular-nums; max-inline-size: 100%; min-width: 0; cursor: pointer;
    touch-action: pan-y; -webkit-touch-callout: none; user-select: none;
    transition:
      background-color calc(160ms * var(--anim-speed-scale, 1)) ease,
      border-color calc(160ms * var(--anim-speed-scale, 1)) ease,
      color calc(160ms * var(--anim-speed-scale, 1)) ease,
      transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }
  .activity-peek-time { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .activity-peek.looker {
    background: color-mix(in srgb, var(--accent) 11%, transparent);
    border-color: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .activity-peek-eye, .activity-peek-chevron { display: inline-flex; align-items: center; opacity: 0.78; flex: none; }
  .activity-peek-chevron {
    transition: transform calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)), opacity 140ms ease;
  }
  .activity-peek-chevron.open { transform: rotate(180deg); opacity: 1; }
  .activity-peek:hover {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    border-color: color-mix(in srgb, var(--accent) 26%, transparent);
  }
  .activity-peek[aria-expanded="true"] {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  }
  .activity-peek.pressing, .activity-peek:active {
    transform: scale(0.95);
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  }
  .activity-peek:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .presence-evidence {
    margin: 2px var(--info-gutter) 12px;
    padding: 8px 12px 6px;
    background: color-mix(in srgb, var(--profile-card) 92%, var(--accent) 3%);
    border: 1px solid color-mix(in srgb, var(--accent) 18%, var(--contour-edge));
    border-radius: var(--radius-card);
    box-shadow: 0 10px 24px -12px rgb(0 0 0 / 28%), inset 0 1px 0 rgb(255 255 255 / 6%);
    min-width: 0;
    animation: activity-reveal calc(230ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(.16,1,.3,1)) both;
    transform-origin: top center;
  }
  :global(:root[data-theme="light"]) .presence-evidence {
    box-shadow: 0 8px 20px -10px rgb(15 28 48 / 12%), inset 0 1px 0 rgb(255 255 255 / 65%);
  }
  .evidence-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding-bottom: 6px; margin-bottom: 2px;
    border-bottom: 1px solid var(--contour-edge);
  }
  .evidence-head-title {
    display: inline-flex; align-items: center; gap: 6px;
    font-size: var(--fs-xs); font-weight: 650; letter-spacing: 0.01em; color: var(--text);
  }
  .evidence-head-ico {
    display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; border-radius: 6px;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
  }
  .evidence-head-ico.looker {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 26%, transparent);
  }
  .evidence-count {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1))); font-weight: 650; font-variant-numeric: tabular-nums;
    background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text-dim);
  }
  .evidence-close {
    display: inline-flex; align-items: center; justify-content: center;
    width: 24px; height: 24px; padding: 0; border: 0; border-radius: 7px;
    background: transparent; color: var(--text-dim); cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }
  @media (pointer: coarse) {
    .evidence-close { min-width: var(--hit-touch, 44px); min-height: var(--hit-touch, 44px); }
  }
  .evidence-close:hover { background: color-mix(in srgb, var(--text) 8%, transparent); color: var(--text); }
  .evidence-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .evidence-list { display: flex; flex-direction: column; }
  .evidence-row {
    display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 12px; font-size: var(--fs-sm); text-align: start;
    animation: evidence-row-in calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(.16,1,.3,1)) both;
    animation-delay: calc(var(--row-i, 0) * 28ms);
  }
  .evidence-row time { padding-block: 8px; font-variant-numeric: tabular-nums; color: var(--accent); font-weight: 600; font-size: var(--fs-xs); }
  .evidence-row > div { display: grid; gap: 2px; padding-block: 8px; padding-inline: 12px 0; border-inline-start: 1px solid var(--contour-edge); position: relative; overflow-wrap: anywhere; }
  .evidence-row > div::before { content: ""; position: absolute; inset-inline-start: -4px; top: calc(8px + 0.45em); width: 7px; height: 7px; border-radius: 50%; background: var(--text-dim); }
  .evidence-row:first-child > div::before { background: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 20%, transparent); }
  .evidence-row span, .evidence-jump, .presence-evidence p { color: var(--text-dim); font-size: var(--fs-xs); line-height: 1.45; }
  .evidence-jump { justify-self: start; padding: 0; border: 0; background: none; cursor: pointer; text-align: start; overflow-wrap: anywhere; }
  .evidence-jump:hover, .evidence-jump:focus-visible { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
  .presence-evidence p { padding-block: 7px 2px; margin: 2px 0 0; border-top: 1px solid var(--contour-edge); }
  @keyframes activity-reveal { from { opacity: 0; transform: translateY(-6px) scale(0.985); } to { opacity: 1; transform: none; } }
  @keyframes evidence-row-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .presence-evidence,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .evidence-row { animation: none; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .activity-peek,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .activity-peek-chevron,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .evidence-close { transition: none; }
  @media (prefers-reduced-motion: reduce) {
    .presence-evidence, .evidence-row { animation: none; }
    .activity-peek, .activity-peek-chevron, .evidence-close { transition: none; }
  }

  .category-empty {
    display: grid;
    place-items: center;
    gap: 12px;
    color: var(--text-dim);
    font-size: var(--fs-sm);
    text-align: center;
    padding: 56px 16px;
  }
  .profile-workspace.no-media { flex-direction: column; }
  @container profile-panel (max-width: 409px) {
    .profile-workspace { --info-gutter: 8px; }
    .hero { padding: 12px 2px; gap: 8px; }
    .hero-avatar-bloom { width: 88px; height: 88px; }
    .hero-avatar-bloom :global(.avatar) { width: 100% !important; height: 100% !important; }
    .hero h2 { font-size: var(--fs-lg); }
    .profile-workspace { --profile-row-inset: 8px; --profile-row-gap: 8px; }
  }
  @container profile-panel (max-width: 282px) {
    .profile-workspace { --info-gutter: 7px; }
    .profile-workspace { --profile-row-inset: 7px; --profile-row-gap: 6px; }
  }
  @container profile-panel (max-height: 600px) {
    .hero { padding-block: 9px; gap: 6px; }
    .hero-avatar-bloom { width: 80px; height: 80px; }
    .hero-avatar-bloom :global(.avatar) { width: 100% !important; height: 100% !important; }
  }

  .hero-avatar-trigger {
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    cursor: zoom-in;
  }

  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .hero-avatar-trigger {
      transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .hero-avatar-trigger:hover:not(:disabled) {
      transform: scale(1.03);
    }
  }

  .hero-avatar-trigger:disabled {
    cursor: default;
  }

  .hero-avatar-trigger:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 4px;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 4px;
    padding: var(--info-gutter);
  }

  .cell {
    aspect-ratio: 1;
    min-width: 0;
    border-radius: 8px;
    overflow: hidden;
    background: var(--bg-input);
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
  }

  .list {
    margin: 0;
    padding: 4px 0;
    list-style: none;
  }

  .list > li { content-visibility: auto; contain-intrinsic-block-size: auto 68px; }
  .list > li.sound { contain-intrinsic-block-size: auto 100px; }
  .file-meta { display: flex; flex-wrap: wrap; gap: 2px 10px; }
  .file-meta span { width: max-content; max-width: 100%; }
  .file-item { display: flex; align-items: center; }
  .file-item.sound { display: grid; grid-template-columns: minmax(0, 1fr) auto; padding: 6px var(--info-gutter); }
  .file-item.sound + .sound { border-top: 1px solid var(--contour-edge); }
  .file-item.sound button.file { align-items: center; padding: 4px; border-radius: 9px; }
  .file-item.sound .goto-source { margin-right: 0; }
  .sound .voice-stamp > span { font-size: var(--fs-sm); white-space: normal; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .sound :global(.shared-audio) { grid-column: 1 / -1; margin: 1px 4px; }
  .file-item .file { flex: 1; padding-inline-end: 7px; }
  .goto-source {
    display: grid;
    place-items: center;
    align-self: center;
    flex: 0 0 32px;
    height: 32px;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    border-radius: 10px;
    cursor: pointer;
  }
  .file-item .goto-source { margin-right: 6px; }
  .goto-source:hover, .goto-source:focus-visible { color: var(--accent); background: var(--bg-hover); }
  @container profile-panel (max-width: 410px) or (max-width: 29em) {
    .list .item { gap: 7px; padding-inline: 12px 8px; }
    .item .ico { display: none; }
  }
  @container profile-panel (max-width: 330px) {
    .list .item { gap: 5px; padding-inline: 7px 4px; }
    .list .file-item.sound { padding-inline: 4px; }
    .list .file-item .goto-source { margin-right: 2px; }
  }
  .item {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    width: 100%;
    padding: 8px 16px;
    min-width: 0;
    text-align: left;
    color: var(--text);
  }

  button.item {
    background: transparent;
    color: var(--text);
    font-weight: 400;
    border-radius: 0;
  }

  /* Disabled here means download is unavailable. The filename is still content. */
  .item.file:disabled {
    opacity: 1;
    cursor: default;
  }

  button.item:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .grow {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .name {
    display: flex;
    unicode-bidi: isolate;
  }
  .name > span {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    overflow-wrap: anywhere;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .url {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }

  .snippet {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .sentinel {
    height: 1px;
  }

  .viewer {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer, 60);
    display: flex;
    flex-direction: column;
  }

  .viewer:global(.closing) {
    pointer-events: none;
  }

  .viewer-backdrop {
    position: absolute;
    inset: 0;
    z-index: -1;
    border: none;
    border-radius: 0;
    background: rgb(6 10 18 / 68%);
    -webkit-backdrop-filter: blur(22px) saturate(1.26);
    backdrop-filter: blur(22px) saturate(1.26);
    cursor: zoom-out;
  }

  :global(:root[data-theme="light"]) .viewer-backdrop {
    background: rgb(10 14 24 / 56%);
  }

  :global(:root[data-hq="false"]) .viewer-backdrop,
  :global(:root[data-eco="true"]) .viewer-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    background: rgb(6 10 18 / 88%);
  }

  @media (prefers-reduced-transparency: reduce) {
    .viewer-backdrop {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
      background: rgb(6 10 18 / 88%);
    }
  }

  .viewer-bar {
    position: relative;
    z-index: 2;
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    max-height: 32vh;
    overflow-y: auto;
    padding: 10px 12px;
  }

  .viewer-bar button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 8px 14px;
    border-radius: var(--radius-control, 12px);
    background: rgb(255 255 255 / 12%);
    color: #fff;
  }

  .viewer-bar .viewer-source { gap: 6px; margin-inline-start: auto; }
  .viewer-bar .viewer-close + .save { margin-inline-start: auto; }
  .viewer:focus-visible { outline: none; }
  .count-failure { padding: 8px 12px; }
  .round-open {
    grid-column: 1 / -1; justify-self: start; min-height: 36px; padding-inline: 4px;
    color: var(--link, var(--accent)); text-decoration: underline;
  }
  .profile-viewer-caption {
    position: relative; z-index: 1; align-self: center; max-width: min(80ch, 92%);
    max-height: 24vh; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap;
    color: #fff; background: rgb(0 0 0 / 72%); border-radius: 10px;
    padding: 8px 12px; margin-bottom: 12px;
  }
  .viewer-bar .save {
    min-width: 0;
    max-height: 22vh;
    overflow-y: auto;
    overflow-wrap: anywhere;
  }

  .viewer-bar button.viewer-close {
    flex: none;
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--radius-pill, 9999px);
  }

  .stage {
    position: relative;
    z-index: 1;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 0 16px 16px;
    cursor: zoom-out;
  }

  .stage img,
  .stage video {
    max-width: 100%;
    cursor: default;
    max-height: 100%;
    object-fit: contain;
  }

  .warnings {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0 var(--info-gutter) 12px;
  }

  .warning-badge {
    overflow-wrap: anywhere;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 9px 12px;
    border-radius: var(--radius-control, 12px);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 35%, transparent);
    background: color-mix(in srgb, var(--danger, #e5484d) 12%, transparent);
    color: var(--danger, #e5484d);
  }

  .warning-badge.registry {
    border-color: var(--warning-border);
    background: var(--warning-bg);
    color: var(--warning-fg);
  }

  .warning-badge.registry .warning-text {
    font-weight: 600;
  }

  .warning-link {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: inherit;
    text-decoration: underline;
  }

  .link-entry {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .link-target {
    overflow-wrap: anywhere;
  }

  .confirm {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 79);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .confirm-backdrop {
    position: absolute;
    inset: 0;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    cursor: default;
  }

  .confirm-box {
    position: relative;
    width: min(420px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 24px;
    border-radius: var(--radius-card, 22px);
  }

  .confirm-box h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .confirm-host,
  .confirm-href {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }

  .confirm-host strong {
    color: var(--text);
  }

  .confirm-reasons {
    margin: 0;
    padding-left: 18px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    line-height: 1.4;
  }

  .confirm-href {
    padding: 8px 10px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-input);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .confirm-actions .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.backdrop, .panel, .hero-avatar-bloom) { animation: none; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .panel :is(button, .ico, .members-chev) { transition: none; }
  @media (prefers-reduced-motion: reduce) {
    .backdrop, .panel:not(.docked), .hero-avatar-bloom { animation: none; }
    .panel :is(button, .ico, .members-chev) { transition: none; }
  }

  .username-dd {
    display: grid;
    grid-template-columns: minmax(0, max-content) auto;
    justify-content: start;
    align-items: center;
    gap: 8px;
  }

  .qr-inline-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 22px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.14));
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .qr-inline-btn:hover {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    border-color: var(--accent);
  }
</style>
