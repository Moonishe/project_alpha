<script lang="ts">
  import { tick, flushSync, onDestroy } from "svelte";
  import { allowedLinkHref } from "../lib/richText";
  import { EST_ROW_H, OVERSCAN_PX } from "../lib/windowing";
  import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
  import {
    api,
    videoInfo,
    accountJobIsCurrent,
    canonicalMessageLink,
    dayKey,
    describeError,
    deletedMediaUrl,
    dialogTitle,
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
    invalidateMessageMedia,
    presenceText,
    setShowSeconds,
    startAccountJob,
    kindLabel,
    markupLoss,
    messageFileUrl,
    messageImageUrl,
    textUrlTargetOk,
    escapeLinkLabel,
    type AccountJob,
    type AppSettings,
    type ChatUiEvent,
    type Dialog,
    type DraftUpdate,
    type LastSeen,
    type Message,
    type MessageReactionEntry,
    type ReadParticipant,
    type Revision,
    type TypingAction,
    typingText,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import CustomEmoji from "../lib/CustomEmoji.svelte";
  import { settings as prefs } from "../lib/settings.svelte";
  import MessageImage from "../lib/MessageImage.svelte";
  import MediaViewer, { type ViewerState } from "../lib/MediaViewer.svelte";
  import CommentsPanel from "../lib/CommentsPanel.svelte";
  import RoundVideo from "../lib/RoundVideo.svelte";
  import SendFiles from "../lib/SendFiles.svelte";
  import RichText from "../lib/RichText.svelte";
  import EmojiPicker from "../lib/EmojiPicker.svelte";
  import Confirm from "../lib/Confirm.svelte";
  import VoiceRecorder from "../lib/VoiceRecorder.svelte";
  import { showToast } from "../lib/notify.svelte";
  import { openMenu, type MenuItem } from "../lib/menu.svelte";
  import { offWindowStrippedIds } from "../lib/ramLighten";
  import { foreignLayerOpen, modalOpen } from "../lib/overlay";
  import {
    cleanTextUrls,
    cleanUrlForOpen,
    getTrackingCleaner,
    setTrackingSettings,
  } from "../lib/urlCleaner";
  import { answerPercent, pollPreviewVisible } from "../lib/poll";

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
    initialDraft = "",
    ondraft,
    jumpTo = null,
    onjumped,
    appSettings = null,
  }: {
    /** Live app settings from Main; null keeps the open() snapshot. */
    appSettings?: AppSettings | null;
    /** Scroll to this message once the history is loaded. */
    jumpTo?: number | null;
    onjumped: () => void;
    /** Unsent text left in this chat earlier. */
    initialDraft?: string;
    /** Legacy text first while Main migrates; the second argument is the immutable captured draft payload. */
    ondraft: (text: string, update?: DraftUpdate) => void;
    /** Open another chat: by @username (mentions, t.me links) or by ID. */
    onopenchat: (target: { username?: string; id?: number }) => void;
    /** The user wants to forward these messages of this chat. */
    onforward: (ids: number[]) => void;
    dialog: Dialog;
    /** Account captured by Main when this chat was mounted. */
    slot: string;
    /** Unix seconds, for the "был(а) …" line. */
    now: number;
    /** Someone is typing here right now. */
    typing?: { userId: number; action: TypingAction } | null;
    onread: (peerId: number) => void;
    onsent: (message: Message) => void;
    oninfo: () => void;
  } = $props();

  const PAGE = 50;
  // Props can outlive an async continuation by one microtask; this immutable
  // copy is the account every send from this mounted chat must keep using.
  // svelte-ignore state_referenced_locally
  const accountSlot = slot;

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
  /** Start fetching older messages this close to the top, in pixels. */
  const LOAD_MARGIN = 300;
  /** Closer than this to the end counts as "at the bottom". Small: a wide margin
   *  re-pins the view on every content resize while the user scrolls near the
   *  end, trapping them at the bottom. */
  const BOTTOM_MARGIN = 8;
  const URL_PATTERN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

  // Oldest first, the order they are drawn in.
  let messages = $state.raw<Message[]>([]);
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
    saveDeleted = appSettings.saveDeleted;
    saveTtl = appSettings.saveTtl;
    ghostRead = appSettings.ghostRead;
    stripOnPaste = appSettings.stripTrackingOnPaste;
    dateOfForwardedMsg = appSettings.dateOfForwardedMsg;
    showResultsBeforeVoting = appSettings.showResultsBeforeVoting;
  });
  /** AyuMode spy: when the other side last read our messages here. */
  let readAt = $state<number | null>(null);
  /** Live watermark of OUR messages read by the other side. The dialog prop
   *  can lag: a chat opened from search starts as a stub with readOutbox 0. */
  let readBox = $state(0);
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
  const viewerMedia = $derived(
    messages.filter(
      (m) => m.kind === "photo" || m.kind === "video" || m.kind === "gif" || m.kind === "round",
    ),
  );
  const viewerIndex = $derived(
    viewer?.message ? viewerMedia.findIndex((m) => m.id === viewer!.message.id) : -1,
  );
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
  let audioEl = $state<HTMLAudioElement>();
  /** The round video note currently playing (only one at a time). */
  let roundActive = $state<number | null>(null);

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
  let confirmDel = $state<{ ids: number[]; checkbox: string } | null>(null);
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

  // This component is re-created per chat (`{#key}` in Main), so the props
  // read here never change during its lifetime.
  // svelte-ignore state_referenced_locally
  const peerId = dialog.id;
  // svelte-ignore state_referenced_locally
  const showSenders = dialog.kind === "group";

  /** A bubble: one message, or several that form an album. */
  type Item = {
    key: number;
    first: Message;
    parts: Message[];
    text: string;
    /** Drawn on the right: own messages, and everything in «Избранное». */
    out: boolean;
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

  function nameColor(senderId: number | null): string {
    return NAME_COLORS[Math.abs(senderId ?? 0) % NAME_COLORS.length];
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

  const items = $derived.by(() => {
    const result: Item[] = [];
    for (const message of messages) {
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
    return result;
  });

  // --- Render windowing (T10): bound DOM/component count regardless of history
  // depth. Only items intersecting the viewport (+overscan) are mounted; the
  // rest are represented by measured-height spacers. Heights are measured per
  // row once mounted; unmeasured rows use an estimate until they render.
  let rowHeights = $state.raw(new Map<number, number>());
  let winTop = $state(0);
  let winHeight = $state(800);
  const rowH = (key: number) => rowHeights.get(key) ?? EST_ROW_H;
  // Prefix-sum of row heights. Depends ONLY on items/rowHeights — never on
  // winTop/winHeight — so scrolling does not rebuild it (T3.2).
  const layout = $derived.by(() => {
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

  // --- RAM: release the stripped placeholder off-window --------------------
  // The base64 `stripped` JPEG is the fattest per-row payload. Rows outside the
  // rendered window keep their id/text/deleted flags (quotes, selection and
  // anti-delete need them) but drop the placeholder; MessageImage loads the
  // real picture on re-entry, so the placeholder is only an instant nicety.
  // Deep history only, and one O(n) pass per ~100 scrolled rows.
  const LIGHTEN_MIN_ROWS = 600;
  const LIGHTEN_MARGIN = 200;
  let lightenStart = -1;
  let lightenEnd = -1;
  $effect(() => {
    const { start, end } = windowed;
    if (messages.length <= LIGHTEN_MIN_ROWS) return;
    if (
      lightenStart >= 0 &&
      Math.abs(start - lightenStart) < 100 &&
      Math.abs(end - lightenEnd) < 100
    ) {
      return;
    }
    lightenStart = start;
    lightenEnd = end;
    const list = windowed.list;
    if (list.length === 0) return;
    const firstParts = list[0].parts;
    const lastParts = list[list.length - 1].parts;
    const firstId = firstParts[0]?.id ?? 0;
    const lastId = lastParts[lastParts.length - 1]?.id ?? firstId;
    const release = new Set(
      offWindowStrippedIds(messages, { firstId, lastId }, LIGHTEN_MARGIN),
    );
    if (release.size === 0) return;
    for (const message of messages) {
      // `$state.raw` is shallow: this frees bytes on rows that are not mounted
      // and does not invalidate the keyed derived maps (stripped is not keyed).
      if (release.has(message.id)) message.stripped = null;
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
    const top = scroller.getBoundingClientRect().top;
    for (const el of content.querySelectorAll<HTMLElement>("[data-row-key]")) {
      if (el.getBoundingClientRect().bottom > top) return el;
    }
    return null;
  }

  let rowObserver: ResizeObserver | null = null;
  // Created lazily on the first observeRow action: Svelte runs actions before
  // the parent's $effect, so an effect-created observer would not exist yet
  // when the first row asks to be observed (T3.2).
  function ensureRowObserver(): ResizeObserver {
    if (rowObserver) return rowObserver;
    rowObserver = new ResizeObserver((entries) => {
      // Anchor to a real DOM row because the height model drifts
      // (unmeasured day pills, estimates) and Svelte flushes the spacer update in
      // a microtask AFTER this callback. Capture the anchor's screen position,
      // flush synchronously, then restore it — the visible content stays put no
      // matter which rows changed height, above or below the viewport.
      const anchor = firstVisibleRow();
      const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
      let changed = false;
      for (const entry of entries) {
        if (recordRowHeight(entry.target as HTMLElement, measured(entry))) changed = true;
      }
      if (!changed) return;
      if (rowHeights.size > items.length + 200) {
        const liveKeys = new Set(items.map((it) => it.key));
        const pruned = new Map<number, number>();
        for (const [k, v] of rowHeights) {
          if (liveKeys.has(k)) pruned.set(k, v);
        }
        rowHeights = pruned;
      } else {
        rowHeights = new Map(rowHeights);
      }
      flushSync();
      if (anchor?.isConnected && scroller) {
        setScrollTop(scroller, scroller.scrollTop + anchor.getBoundingClientRect().top - anchorTop);
      }
    });
    return rowObserver;
  }
  onDestroy(() => {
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

  /** Splits text into plain runs and links. */
  /** t.me links open the chat here; anything else goes to the browser. */
  function openLink(url: string) {
    // Never hand an arbitrary scheme (javascript:, data:, file:, …) to the OS
    // opener — the context-menu path bypassed RichText's allowlist.
    if (allowedLinkHref(url) === null) return;
    const match = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]{3,31})\/?(?:\?.*)?$/.exec(url);
    if (match && !["joinchat", "addstickers", "share", "proxy", "socks"].includes(match[1].toLowerCase())) {
      onopenchat({ username: match[1] });
    } else {
      openUrl(cleanUrlForOpen(url)).catch(() => {});
    }
  }

  function segments(text: string): { text: string; link: boolean }[] {
    return text
      .split(URL_PATTERN)
      .filter((part) => part !== "")
      .map((part, index) => ({ text: part, link: index % 2 === 1 }));
  }

  // Bubbles get their real height only once drawn and pictures arrive later,
  // so while the user is at the bottom every growth re-pins the view there.
  $effect(() => {
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (!atBottom || !scroller) return;
      // A window shift / row measurement also resizes the content. Only re-pin
      // when the live geometry still says we are at the end; otherwise this is
      // not "stuck to the bottom" and pinning would trap the user there.
      if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > BOTTOM_MARGIN) {
        atBottom = false;
        return;
      }
      setScrollTop(scroller, scroller.scrollHeight);
    });
    observer.observe(content);
    return () => observer.disconnect();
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
    if (!jobLive(job) || infoSeq !== seq || !messageInfo) return;
    messageInfo = {
      message: msg,
      readAt,
      lastSeen,
      participants,
      reactions,
      loadingExtra: false,
    };
  }

  // Closing / switching the viewer cancels the previous full-file download so
  // its permit returns immediately (the backend also bounds it by timeout).
  let lastViewerFile: { peer: number; id: number } | null = null;
  $effect(() => {
    const cur = viewer?.message
      ? { peer: viewer.message.peerId, id: viewer.message.id }
      : null;
    const prev = lastViewerFile;
    if (prev && (!cur || cur.id !== prev.id || cur.peer !== prev.peer)) {
      void api.cancelDownload(prev.peer, prev.id, accountSlot);
    }
    lastViewerFile = cur;
  });

  async function view(message: Message, thumbnail: string) {
    // One sound at a time: opening the fullscreen viewer silences the inline
    // voice player and round video note.
    stopAudio();
    roundActive = null;
    const video = message.kind === "video" || message.kind === "gif" || message.kind === "round";
    // A preserved copy opens even without thumbnail dims and when the WebView
    // flagged the format unplayable (N-10): the file is local, not on Telegram.
    const preserved = message.deleted && !!message.mediaPath;
    // A photo opens on its thumbnail instantly; the full original is fetched
    // only on Save. Downloading it here left the viewer on a spinner (and hogged
    // a download slot), which read as "the message does not open".
    const needsFile = video || preserved;
    const loadingImage = !video && !preserved && !thumbnail;
    const opened: Viewer = {
      video,
      src: thumbnail,
      loading: needsFile || loadingImage,
      error: video && !message.playable && !preserved ? "Этот формат видео пока не воспроизводится." : "",
      size: message.fileSize,
      message,
    };
    viewer = opened;
    viewerBytes = 0;
    if (!needsFile || (!message.playable && !preserved)) {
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
    try {
      const src = preserved
        ? await deletedMediaUrl(message.peerId, message.id, accountSlot)
        : await messageFileUrl(message.peerId, message.id, (bytes) => {
            if (viewer === opened) viewerBytes = bytes;
          }, accountSlot);
      // Ignore the result if the user closed the viewer or opened another file.
      if (viewer === opened) viewer = { ...opened, src, loading: false };
    } catch (err) {
      if (viewer === opened) viewer = { ...opened, loading: false, error: describeError(err) };
    }
  }

  async function play(message: Message, startAt?: number) {
    const current = audio[message.id];
    if (current?.loading) return;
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
    activeAudioId = message.id;
    try {
      const src =
        message.deleted && message.mediaPath
          ? await deletedMediaUrl(message.peerId, message.id, accountSlot)
          : await messageFileUrl(message.peerId, message.id, undefined, accountSlot);
      audio[message.id] = {
        src,
        loading: false,
        error: "",
        // A seek issued while the file was loading must survive the load.
        position: audio[message.id]?.position ?? startAt ?? 0,
        duration: message.duration,
        playing: true,
      };
    } catch (err) {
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
      if (audioEl.paused) audioEl.play().catch(() => {});
      else audioEl.pause();
    } else {
      void play(file);
    }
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

  /** Silence the voice player when a round video starts (one sound at a time). */
  function stopAudio() {
    if (activeAudioId !== null && audio[activeAudioId]) audio[activeAudioId].playing = false;
    audioEl?.pause();
    activeAudioId = null;
  }

  async function save(message: Message) {
    const current = saves[message.id];
    if (current?.busy) return;
    if (current?.path) return reveal(current.path);
    saves[message.id] = { path: "", busy: true, error: "" };
    try {
      const path = await api.saveFile(message.peerId, message.id, accountSlot);
      saves[message.id] = { path, busy: false, error: "" };
    } catch (err) {
      saves[message.id] = { path: "", busy: false, error: describeError(err) };
    }
  }

  /** Puts the picture open in the viewer on the clipboard, as PNG. */
  async function copyImage(src: string) {
    try {
      const bitmap = await createImageBitmap(await (await fetch(src)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      bitmap.close();
      const png = await canvas.convertToBlob({ type: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      showToast("Картинка скопирована");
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
    if (src && !opened.video) {
      items.push({ label: "Копировать картинку", icon: "copy", action: () => copyImage(src) });
    }
    if (message && SAVABLE.has(message.kind)) {
      items.push({
        label: saves[message.id]?.path ? "Показать в папке" : "Сохранить в «Загрузки»",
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
      if (message.text) {
        items.push({
          label: "Копировать подпись",
          icon: "copy",
          action: () => navigator.clipboard.writeText(message.text),
        });
      }
    }
    openMenu(event, items);
  }

  function reveal(path: string) {
    revealItemInDir(path).catch((err) => (error = describeError(err)));
  }

  const byId = $derived(new Map(messages.map((message) => [message.id, message])));

  /** Reply targets that are not in the loaded array (paged out, or deleted by
   * the other side and kept by anti-delete) resolve their quote text from
   * SQLite instead of the generic «Сообщение» placeholder. Each id is asked
   * once per chat mount; a cache miss stays a placeholder. */
  let quoteRows = $state.raw(new Map<number, Message>());
  const quoteRequested = new Set<number>();
  /** Quote rows resolved since the last flush; one microtask glues them into
   * a single Map rebuild instead of one clone per answer. */
  const quotePending = new Map<number, Message>();
  let quoteFlushQueued = false;
  function flushQuoteRows() {
    quoteFlushQueued = false;
    if (quotePending.size === 0) return;
    const next = new Map(quoteRows);
    for (const [id, row] of quotePending) next.set(id, row);
    quotePending.clear();
    quoteRows = next;
  }
  $effect(() => {
    const missing: number[] = [];
    for (const message of messages) {
      const id = message.replyToId;
      if (id == null || byId.has(id) || quoteRows.has(id) || quoteRequested.has(id)) continue;
      quoteRequested.add(id);
      missing.push(id);
    }
    for (const id of missing) {
      const job = startAccountJob(accountSlot);
      api.cachedMessage(peerId, id, accountSlot).then(
        (row) => {
          if (!row || !jobLive(job)) return;
          // Only the snippet is needed; drop the fat base64 placeholder so the
          // cache does not defeat the off-window RAM lightening.
          quotePending.set(id, { ...row, stripped: null });
          if (!quoteFlushQueued) {
            quoteFlushQueued = true;
            queueMicrotask(flushQuoteRows);
          }
        },
        () => {
          // A cache miss keeps the «Сообщение» fallback; nothing to report.
        },
      );
    }
  });

  /** Forgets cached quote rows for ids the user's deletion actually purged, so
   * a purged target's text does not linger in the open chat. */
  function forgetQuoteRows(ids: Iterable<number>) {
    let next: Map<number, Message> | null = null;
    for (const id of ids) {
      quotePending.delete(id);
      if (!quoteRows.has(id)) continue;
      if (!next) next = new Map(quoteRows);
      next.delete(id);
    }
    if (next) quoteRows = next;
  }

  function senderOf(message: Message): string {
    return message.outgoing ? "Вы" : message.senderName || dialogTitle(dialog);
  }

  /** One line describing a message, for quotes and the reply bar. */
  function snippet(message: Message): string {
    const line = (message.text || kindLabel(message.kind) || "Сообщение").split("\n")[0];
    return line;
  }

  function startReply(message: Message) {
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

  type RevealState = { id: number; loading: boolean; error: string };
  let revealState = $state.raw<RevealState | null>(null);

  function scrollLoadedMessage(id: number): boolean {
    const target = items.find((item) => item.parts.some((part) => part.id === id));
    const element = target && content?.querySelector<HTMLElement>(`[data-key="${target.key}"]`);
    if (!element) return false;
    // Instant (not smooth): revealMessage re-windows around the post-scroll
    // scrollTop synchronously; a smooth animation would land against the
    // model-height layout and then be re-windowed around the pre-scroll position.
    element.scrollIntoView({ block: "center", behavior: "auto" });
    element.classList.add("flash");
    setTimeout(() => element.classList.remove("flash"), 1300);
    return true;
  }

  /** Reveals a loaded message or pages back to it, with an honest Retry state. */
  async function revealMessage(id: number) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    const state: RevealState = { id, loading: true, error: "" };
    revealState = state;
    try {
      while (jobLive(job) && !messages.some((message) => message.id === id) && !reachedStart) {
        const previousFirst = messages[0]?.id;
        await loadOlder();
        if (!jobLive(job) || revealState !== state) return;
        if (!messages.some((message) => message.id === id) && messages[0]?.id === previousFirst && !reachedStart) {
          break; // A shared/already-finished page made no progress: do not spin.
        }
      }
      if (!jobLive(job) || revealState !== state) return;
      // The target can be the 2nd+ photo of an album: the row key is the first
      // part's id, so match any part, not only the key (T3.2).
      const targetIndex = items.findIndex(
        (it) => it.key === id || it.parts.some((part) => part.id === id),
      );
      if (targetIndex < 0) {
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
        return;
      }
      // Re-window around the target's model offset so its row mounts without
      // rendering the whole history; scrollLoadedMessage centres the real
      // element and onscroll() re-windows around the live scrollTop.
      winTop = Math.max(0, layout.cum[targetIndex]);
      flushSync();
      if (!jobLive(job) || revealState !== state) {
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
      } else {
        revealState = { ...state, loading: false, error: "Сообщение не найдено в доступной истории." };
      }
    } catch (err) {
      if (jobLive(job) && revealState === state) {
        revealState = { ...state, loading: false, error: describeError(err) };
      }
    }
  }

  const reactionVersions = new Map<number, number>();
  const editVersions = new Map<number, number>();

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

  /** Arrow Up in an empty input edits the last own text message, as in Telegram. */
  function editLast() {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.outgoing && message.kind === "text" && !message.groupedId) {
        startEdit(message);
        return true;
      }
    }
    return false;
  }

  // Searching inside the chat: the magnifier in the header.
  let searchOpen = $state(false);
  let searchQuery = $state("");
  let searchResults = $state.raw<Message[]>([]);
  let searchBusy = $state(false);
  let searchInput = $state<HTMLInputElement>();

  $effect(() => {
    const needle = searchQuery.trim();
    searchResults = [];
    if (!searchOpen || needle.length < 1) return;
    searchBusy = true;
    let live = true;
    const timer = setTimeout(() => {
      api.searchChat(peerId, needle, accountSlot).then(
        (list) => live && (searchResults = list),
        (err) => live && (error = describeError(err)),
      ).finally(() => live && (searchBusy = false));
    }, 350);
    return () => {
      live = false;
      clearTimeout(timer);
      searchBusy = false;
    };
  });

  async function openSearch() {
    searchOpen = true;
    await tick();
    searchInput?.focus();
  }

  function closeSearch() {
    searchOpen = false;
    searchQuery = "";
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
    if ((event.target as Element | null)?.closest(".edited-btn")) return;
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
      setTimeout(() => (suppressClick = false), 0);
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
    navigator.clipboard.writeText(cleanUrlForOpen(href));
    showToast("Ссылка скопирована");
  }

  function selectedIds(): number[] {
    return selectedItems.flatMap((item) => item.parts.map((part) => part.id)).sort((a, b) => a - b);
  }

  function copySelected() {
    const text = selectedItems
      .map((item) => item.text)
      .filter((text) => text)
      .join("\n\n");
    if (text) navigator.clipboard.writeText(text);
    showToast(text ? "Текст скопирован" : "В выделенных сообщениях нет текста");
    clearSelection();
  }

  function forwardSelected() {
    onforward(selectedIds());
    clearSelection();
  }

  function deleteSelected() {
    const own = selectedItems.every((item) => item.parts.every((part) => part.outgoing));
    const checkbox =
      !hasOwnMessageIds(peerId) && own && !saved
        ? dialog.kind === "user"
          ? "Удалить также у собеседника"
          : "Удалить также у всех"
        : "";
    confirmDel = { ids: selectedIds(), checkbox };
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
    confirmDel = { ids: item.parts.map((part) => part.id), checkbox };
  }

  async function doDelete(checked: boolean) {
    const job = startAccountJob(accountSlot);
    const confirmation = confirmDel;
    confirmDel = null;
    if (!confirmation || !jobLive(job)) return;
    const forEveryone = hasOwnMessageIds(peerId) || (confirmation.checkbox !== "" && checked);
    try {
      // The captured slot binds the RPC to this chat's account even if the
      // window switches while the delete is in flight (N-02/N-11).
      await api.deleteMessages(peerId, confirmation.ids, forEveryone, accountSlot);
      if (!jobLive(job)) return;
      applyDeletion(confirmation.ids);
      if (!saveDeleted) {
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

  /** The newest pinned message, shown as a bar under the header. */
  let pinned = $state<Message | null>(null);
  let pinnedHidden = $state(false);

  async function loadPinned(job = startAccountJob(accountSlot)) {
    if (!jobLive(job)) return;
    try {
      const [latest] = await api.sharedMedia(peerId, "pinned", null, 1, accountSlot);
      if (!jobLive(job)) return;
      pinned = latest ?? null;
      pinnedHidden = false;
    } catch {
      // Not essential: the bar simply stays as it was.
    }
  }

  // In groups the typing line names who types, when their name is known.
  const typingLine = $derived.by(() => {
    if (!typing) return "";
    const text = typingText(typing.action);
    if (dialog.kind === "user") return text;
    let who = "";
    for (let i = messages.length - 1; i >= 0 && !who; i--) {
      if (messages[i].senderId === typing.userId) who = messages[i].senderName;
    }
    return who ? `${who.split(" ")[0]} ${text}` : text;
  });

  /** When the typing status was last sent, to repeat it at most every 5 s. */
  let typingSentAt = 0;
  function announceTyping() {
    if (dialog.kind === "channel" || dialog.kind === "saved" || editing) return;
    const now = Date.now();
    if (now - typingSentAt < 5000) return;
    typingSentAt = now;
    api.setTyping(peerId, accountSlot).catch(() => {});
  }

  async function pinMessage(message: Message, pin = pinned?.id !== message.id) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    try {
      await api.pinMessage(peerId, message.id, pin, accountSlot);
      if (!jobLive(job)) return;
      if (pin) {
        pinned = message;
      } else if (pinned?.id === message.id) {
        pinned = null;
      }
      pinnedHidden = false;
      showToast(pin ? "Сообщение закреплено" : "Сообщение откреплено");
      if (!pin) loadPinned(job);
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    }
  }

  function messageMenu(event: MouseEvent, item: Item) {
    const first = item.first;
    if (first.kind === "service") return;
    const items: MenuItem[] = [{ label: "Ответить", icon: "reply", action: () => startReply(first) }];
    for (const media of item.parts) {
      if (!SAVABLE.has(media.kind)) continue;
      const done = saves[media.id]?.path;
      items.push(
        done
          ? { label: "Показать в папке", icon: "folder", action: () => reveal(done) }
          : {
              icon: "save",
              label: item.parts.filter((m) => SAVABLE.has(m.kind)).length > 1 ? "Сохранить все в «Загрузки»" : "Сохранить в «Загрузки»",
              action: () => item.parts.filter((m) => SAVABLE.has(m.kind)).forEach(save),
            },
      );
      break;
    }
    const selection = window.getSelection()?.toString() ?? "";
    if (selection) {
      items.push({
        label: "Копировать выделенное",
        icon: "copy",
        action: () => navigator.clipboard.writeText(selection),
      });
    }
    if (item.text) {
      items.push({
        label: "Копировать текст",
        icon: "copy",
        action: () => navigator.clipboard.writeText(item.text),
      });
    }
    const anchor = (event.target as HTMLElement).closest("a");
    const link = anchor
      ? canonicalMessageLink(item.parts, anchor.textContent ?? "", anchor.getAttribute("href") ?? "")
      : null;
    if (link) {
      items.push({
        label: "Копировать ссылку",
        icon: "link",
        action: () => {
          navigator.clipboard.writeText(cleanUrlForOpen(link.url));
          showToast("Ссылка скопирована");
        },
      });
      items.push({
        label: "Открыть ссылку",
        icon: "link",
        action: () => {
          if (link.kind === "mention") onopenchat({ username: link.username });
          else if (link.kind === "mentionId") onopenchat({ id: link.id });
          else openLink(link.url);
        },
      });
    }
    if (first.outgoing && first.kind === "text" && item.parts.length === 1) {
      items.push({ label: "Изменить", icon: "edit", action: () => startEdit(first) });
    }
    if (first.edited || item.parts.some((part) => part.edited)) {
      const editedPart = item.parts.find((part) => part.edited) ?? first;
      items.push({ label: "История правок", icon: "edit", action: () => openRevisions(editedPart) });
    }
    const firstPinned = pinned?.id === first.id;
    items.push({
      label: firstPinned ? "Открепить" : "Закрепить",
      icon: "pin",
      action: () => pinMessage(first, !firstPinned),
    });
    items.push({
      label: "Переслать",
      icon: "forward",
      action: () => onforward(item.parts.map((part) => part.id)),
    });
    items.push({ label: "Выделить", icon: "select", action: () => toggleSelect(item) });
    items.push({ label: "Информация", icon: "info", action: () => void openMessageInfo(first) });
    items.push({ label: "Удалить", icon: "delete", danger: true, action: () => askDelete(item) });
    const burnable = item.parts.filter(
      (part) => part.ephemeral && (part.outgoing || dialog.kind !== "channel"),
    );
    if (burnable.length > 0) {
      items.push({
        label: "Сжечь сейчас",
        icon: "delete",
        danger: true,
        action: () => (confirmBurn = { ids: burnable.map((part) => part.id) }),
      });
    }

    const target = item.parts.find((part) => part.reactions.length > 0) ?? first;
    const quick = quickReactions();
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
    );
  }

  function albumColumns(count: number): number {
    return count === 2 || count === 4 ? 2 : 3;
  }

  function noteHeadScroll() {
    if (!headScroll || !scroller || scroller.scrollTop === headScroll.top) return;
    headScroll.top = scroller.scrollTop;
    headScroll.moved = true;
  }

  function setScrollTop(scroll: HTMLElement, top: number) {
    // A user scroll can happen before the browser delivers its scroll event.
    noteHeadScroll();
    scroll.scrollTop = top;
    if (headScroll) headScroll.top = scroll.scrollTop;
  }

  function syncScrollWindow(scroll: HTMLElement) {
    winTop = scroll.scrollTop;
    winHeight = scroll.clientHeight || winHeight;
    atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < BOTTOM_MARGIN;
    if (atBottom) unseen = 0;
  }

  async function scrollToBottom(job?: AccountJob) {
    await tick();
    if (destroyed || (job && !jobLive(job))) return;
    if (scroller) {
      setScrollTop(scroller, scroller.scrollHeight);
      winTop = scroller.scrollTop;
      winHeight = scroller.clientHeight || winHeight;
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
    const top = scroll.getBoundingClientRect().top;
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

  function restoreHeadViewport(
    scroll: HTMLElement,
    anchor: ViewportAnchor | null,
    previousTop: number,
    job: AccountJob,
  ) {
    const index = anchor ? rowIndexOf(anchor.id) : -1;
    if (anchor && index >= 0) winTop = Math.max(0, layout.cum[index] - anchor.offset);
    flushSync();
    if (!jobLive(job) || scroll !== scroller) return;

    let top = previousTop;
    if (anchor && index >= 0) {
      const key = String(items[index].key);
      const viewportTop = scroll.getBoundingClientRect().top;
      let changed = false;
      // Seed the model from the rendered rows before syncing winTop. A large
      // height change above the anchor can otherwise window it out again
      // before the ResizeObserver has a chance to measure the new page.
      for (const row of content?.querySelectorAll<HTMLElement>("[data-row-key]") ?? []) {
        const rect = row.getBoundingClientRect();
        if (recordRowHeight(row, rect.height)) changed = true;
        if (row.dataset.rowKey === key) top = scroll.scrollTop + rect.top - viewportTop - anchor.offset;
      }
      if (changed) rowHeights = new Map(rowHeights);
    }
    setScrollTop(scroll, Math.max(0, top));
    syncScrollWindow(scroll);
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
      ? scroller.scrollTop + divider.top - scroller.getBoundingClientRect().top - scroller.clientTop - 12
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
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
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
  });

  /** A switch invalidates the account epoch; unmount invalidates local work. */
  function jobLive(job: AccountJob): boolean {
    return !destroyed && accountJobIsCurrent(job);
  }

  const draftJob = startAccountJob(accountSlot);
  let draftRevision = 0;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;

  function publishDraft(text: string, revision: number) {
    if (destroyed || !accountJobIsCurrent(draftJob)) return;
    const update: DraftUpdate = { slot: accountSlot, peerId, text, revision };
    // Main saves under update.slot/update.peerId: on a fast chat switch the
    // unmount flush lands after open() already moved its mutable fallbacks.
    ondraft(text, update);
  }

  function flushDraft() {
    if (draftTimer !== null) clearTimeout(draftTimer);
    draftTimer = null;
    publishDraft(draft, draftRevision);
  }

  $effect(() => {
    const text = draft;
    const revision = ++draftRevision;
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
    try {
      await api.markRead(peerId, accountSlot);
      if (!jobLive(job)) return;
      onread(peerId);
    } catch {
      // Not worth interrupting the user: the next open tries again.
    }
  }

  async function open() {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    loadPinned(job);
    if (!jobLive(job)) return;
    api.allowedReactions(peerId, accountSlot).then(
      (list) => {
        if (jobLive(job)) allowed = list;
      },
      () => {},
    );
    // Ticks are drawn in user and group chats; chat_receipts is a local
    // mirror of the readOutbox events, so a stub dialog (opened from search)
    // can seed the watermark without waiting for a live event.
    if ((dialog.kind === "user" || dialog.kind === "group") && jobLive(job)) {
      api.chatReceipts(peerId, 1, accountSlot).then(
        (list) => {
          if (!jobLive(job)) return;
          readAt ??= list[0]?.at ?? null;
          readBox = Math.max(readBox, list[0]?.maxId ?? 0);
        },
        () => {},
      );
    }
    try {
      // Live settings arrive as a prop; the null snapshot (tests, Main still
      // loading) pays one IPC round-trip for the same fields.
      const prefs = appSettings ?? (await api.getSettings());
      if (!jobLive(job)) return;
      saveDeleted = prefs.saveDeleted;
      saveTtl = prefs.saveTtl;
      ghostRead = prefs.ghostRead;
      stripOnPaste = prefs.stripTrackingOnPaste;
      dateOfForwardedMsg = prefs.dateOfForwardedMsg;
      showResultsBeforeVoting = prefs.showResultsBeforeVoting;
      setTrackingSettings({ onOpen: prefs.stripTrackingOnOpen, onPaste: prefs.stripTrackingOnPaste });
      setShowSeconds(prefs.showSeconds);
    } catch {
      // Off is the safe fallback: a deleted row disappears as in plain Telegram.
    }
    if (!jobLive(job)) return;
    try {
      const cached = await api.cachedHistory(peerId, null, PAGE, accountSlot);
      if (!jobLive(job)) return;
      messages = cached.reverse();
      // With unread messages the first painted frame must already sit on the
      // divider: jumping to the bottom here made the view hop once the fresh
      // page landed (and left the divider row outside the render window).
      unreadFrom = unreadAnchorId(messages, dialog.unread);
      if (unreadFrom !== null) await scrollToUnread(job);
      else await scrollToBottom(job);
      if (!jobLive(job)) return;
    } catch {
      // The cache is only a head start; the network load below reports errors.
    }
    if (!jobLive(job)) return;
    liveEditedIds = new Set();
    headRefreshPending = true;
    if (scroller && messages.length > 0) headScroll = { top: scroller.scrollTop, moved: false };
    try {
      const fresh = (await api.history(peerId, null, PAGE, accountSlot)).reverse();
      if (!jobLive(job)) return;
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
      const merged = mergeHistoryPage(messages, fresh, liveEditedIds);
      const anchor = scroll ? captureHeadAnchor(scroll, merged) : null;
      messages = merged;
      headRefreshPending = false;
      reachedStart = fresh.length < PAGE;
      unreadFrom = unreadAnchorId(messages, dialog.unread);
      if (scroll) {
        restoreHeadViewport(scroll, anchor, previousTop, job);
      } else if (unreadFrom !== null) {
        await scrollToUnread(job);
      } else {
        await scrollToBottom(job);
      }
      if (jobLive(job) && dialog.unread > 0) markRead();
    } catch (err) {
      if (jobLive(job)) error = describeError(err);
    } finally {
      headScroll = null;
      if (jobLive(job)) loading = false;
    }
  }

  // A message to show from the global search, now or once history is in.
  $effect(() => {
    if (jumpTo === null || loading) return;
    const target = jumpTo;
    revealMessage(target).finally(() => {
      if (!destroyed && jumpTo === target) onjumped();
    });
  });

  let olderRequest: Promise<void> | null = null;

  function loadOlder(): Promise<void> {
    if (olderRequest) return olderRequest;
    const job = startAccountJob(accountSlot);
    if (loading || loadingOlder || reachedStart || messages.length === 0 || !scroller || !jobLive(job)) {
      return Promise.resolve();
    }
    loadingOlder = true;
    error = "";
    olderRequest = (async () => {
      try {
        const beforeId = messages[0].id;
        const older = (await api.history(peerId, beforeId, PAGE, accountSlot)).reverse();
        if (!jobLive(job)) return;
        reachedStart = older.length < PAGE;
        if (older.length > 0) {
          // Keep the message under the user's eyes where it was and de-dupe
          // any live row that arrived while this page was in flight.
          const present = new Set(messages.map((message) => message.id));
          const scroll = scroller;
          const anchor = firstVisibleRow();
          const anchorKey = anchor ? Number(anchor.dataset.rowKey) : -1;
          const anchorOffset = anchor
            ? anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top
            : 0;
          const before = scroll.scrollHeight - scroll.scrollTop;
          messages = [...older.filter((message) => !present.has(message.id)), ...messages];
          await tick();
          if (!jobLive(job)) return;
          // Re-base the render window onto the anchored row (prepending older
          // rows shifts its document offset) and restore its screen position,
          // so the visible rows stay mounted and the view does not jump.
          const anchorIndex = items.findIndex((it) => it.key === anchorKey);
          let restored = false;
          if (anchorIndex >= 0) {
            let offset = 0;
            for (let i = 0; i < anchorIndex; i++) offset += rowH(items[i].key);
            winTop = Math.max(0, offset + anchorOffset);
            flushSync();
            const el = content?.querySelector<HTMLElement>(`[data-row-key="${anchorKey}"]`);
            if (el) {
              scroll.scrollTop +=
                el.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchorOffset;
              restored = true;
            }
          }
          if (!restored) scroll.scrollTop = scroll.scrollHeight - before;
        }
      } finally {
        olderRequest = null;
        if (jobLive(job)) loadingOlder = false;
      }
    })();
    return olderRequest;
  }

  function onscroll() {
    if (!scroller) return;
    syncScrollWindow(scroller);
    if (scroller.scrollTop < LOAD_MARGIN) {
      loadOlder().catch((err) => {
        if (!destroyed) error = describeError(err);
      });
    }
  }

  let scrollRaf = 0;
  function scheduleScroll() {
    noteHeadScroll();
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
    return true;
  }

  /** The deletion event carries no anti-delete flag, so mirror the current setting. */
  function applyDeletion(ids: number[]) {
    const gone = new Set(ids);
    // Only ids that were loaded can be known-purged; a paged-out target may
    // still live in SQLite (anti-delete/preserved media), so its quote stays.
    const present = new Set(messages.map((message) => message.id));
    if (saveDeleted) {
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
        .map((message) =>
          gone.has(message.id) &&
          (message.mediaPath || burning.has(message.id) || message.deleted)
            ? { ...message, deleted: true, deletedAt: message.deletedAt ?? deletedAt }
            : message,
        )
        .filter(
          (message) =>
            !(
              gone.has(message.id) &&
              !message.mediaPath &&
              !burning.has(message.id) &&
              !message.deleted
            ),
        );
    }
    const alive = new Set(messages.map((message) => message.id));
    forgetQuoteRows(ids.filter((id) => present.has(id) && !alive.has(id)));
    const remainingSelected = [...selected].filter((id) => !gone.has(id));
    if (remainingSelected.length !== selected.size) selected = new Set(remainingSelected);
  }

  /** Live events from Telegram, routed here by Main while this chat is open. */
  // Sending files: chosen with the clip button, pasted, or dropped.
  let picked = $state<File[] | null>(null);
  /** Formats Telegram accepts as a compressed photo. */
  const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/bmp"]);
  /** Telegram's limit of items in one album. */
  const ALBUM_MAX = 10;
  let dragging = $state(false);
  let fileInput = $state<HTMLInputElement>();
  /** Files being uploaded right now, shown as a strip above the input. */
  let uploads = $state<{ token: string; name: string; size: number; done: number }[]>([]);

  type FileEntry = { file: File; token: string; asPhoto: boolean; video: string };
  type OutgoingPayload =
    | { kind: "text"; text: string; reply: Message | null }
    | { kind: "voice"; blob: Blob; reply: Message | null }
    | {
        kind: "files";
        files: File[];
        caption: string;
        asPhoto: boolean;
        reply: Message | null;
        /** Null until metadata probing; after a failure, the failed + remaining groups. */
        groups: FileEntry[][] | null;
      };
  type FailedOutgoing = { id: number; error: string; payload: OutgoingPayload };
  let failedOutgoing = $state.raw<FailedOutgoing[]>([]);
  let retrying = $state<Record<number, boolean>>({});
  let nextOutgoingId = 0;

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
    // More files while the send box is open join the ones already there.
    if (list.length > 0) picked = picked ? [...picked, ...list] : list;
  }

  async function sendFiles(files: File[], caption: string, asPhoto: boolean) {
    const reply = replyTo;
    picked = null;
    await sendFilePayload({ kind: "files", files, caption, asPhoto, reply, groups: null });
  }

  async function sendFilePayload(payload: Extract<OutgoingPayload, { kind: "files" }>, failedId?: number) {
    const job = startAccountJob(accountSlot);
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
        if (!jobLive(job)) return;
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

    for (const [index, group] of groups.entries()) {
      if (!jobLive(job)) return;
      // After a failure the failed group is index zero: its caption/reply are
      // the correct remaining payload, and later groups stay queued.
      const text = index === 0 ? payload.caption : "";
      const reply = index === 0 ? payload.reply : null;
      try {
        let sent: Message[];
        if (group.length === 1) {
          const [{ file, token, asPhoto: photo, video }] = group;
          sent = [
            await api.sendFile(
              peerId,
              file,
              { caption: text, asPhoto: photo, video, replyTo: reply?.id ?? null, token },
              accountSlot,
            ),
          ];
        } else {
          for (const { file, token } of group) {
            if (!jobLive(job)) return;
            await api.uploadFile(file, token, accountSlot);
            if (!jobLive(job)) return;
          }
          sent = await api.sendAlbum(
            peerId,
            group.map(({ token, asPhoto: photo, video }) => ({ token, asPhoto: photo, video })),
            text,
            reply?.id ?? null,
            accountSlot,
          );
        }
        if (!jobLive(job)) return;
        for (const message of sent) {
          append(message);
          onsent(message);
        }
        if (index === 0 && replyTo === reply) replyTo = null;
        await scrollToBottom(job);
      } catch (err) {
        if (jobLive(job)) {
          const remaining = groups!.slice(index);
          const remainingTokens = new Set(remaining.flat().map((entry) => entry.token));
          uploads = uploads.filter((upload) => !remainingTokens.has(upload.token));
          failOutgoing({
            ...payload,
            files: remaining.flat().map((entry) => entry.file),
            caption: text,
            reply,
            groups: remaining,
          }, err, failedId);
        }
        return;
      } finally {
        if (jobLive(job)) {
          const done = new Set(group.map((entry) => entry.token));
          uploads = uploads.filter((upload) => !done.has(upload.token));
        }
      }
    }
    if (jobLive(job) && failedId !== undefined) {
      failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
    }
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
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    dragging = true;
  }

  function ondrop(event: DragEvent) {
    dragging = false;
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    pick(event.dataTransfer.files);
  }

  export function receive(event: ChatUiEvent) {
    receiveBatch([event]);
  }

  /** Applies a batch of envelopes with ONE messages rebuild: a busy group used
   * to copy the whole history per event (edited/reactions/mediaPreserved each
   * did messages.map). Mutate a working copy and publish once. */
  export function receiveBatch(events: ChatUiEvent[]) {
    const next = [...messages];
    let changed = false;
    let scroll = false;
    let read = false;
    for (const event of events) {
      if (event.type === "readOutbox" && event.peerId === peerId) {
        const previous = Math.max(dialog.readOutbox, readBox);
        readBox = Math.max(readBox, event.maxId);
        // The GetPeerDialogs snapshot gives us the watermark alone. A live
        // update records the observation time when nothing was known yet or
        // when the other side advanced past the previously known read.
        if (event.source === "live" && (readAt === null || event.maxId > previous)) {
          readAt = Math.floor(Date.now() / 1000);
        }
      } else if (event.type === "readInbox" && event.peerId === peerId) {
        unseen = event.stillUnread;
      } else if (event.type === "upload") {
        uploads = uploads.map((upload) =>
          upload.token === event.token ? { ...upload, done: event.bytes } : upload,
        );
      } else if (event.type === "mediaPreserved") {
        if (event.peerId === peerId) {
          const at = next.findIndex((m) => m.id === event.id);
          if (at >= 0) {
            next[at] = { ...next[at], mediaPath: event.path };
            changed = true;
          }
          invalidateMessageMedia(peerId, event.id, accountSlot);
        }
      } else if (event.type === "pinned") {
        if (event.peerId === peerId) loadPinned();
      } else if (event.type === "message" && event.message.peerId === peerId) {
        if (!next.some((m) => m.id === event.message.id)) {
          next.push(event.message);
          changed = true;
          if (atBottom) scroll = true;
          else unseen += 1;
          if (!event.message.outgoing && atBottom && document.hasFocus()) read = true;
        }
      } else if (event.type === "edited" && event.message.peerId === peerId) {
        const edited = event.message;
        editVersions.set(edited.id, (editVersions.get(edited.id) ?? 0) + 1);
        if (headRefreshPending) liveEditedIds.add(edited.id);
        const at = next.findIndex((m) => m.id === edited.id);
        if (at >= 0) {
          next[at] = mergeEditedMessage(next[at], edited);
          changed = true;
        }
      } else if (event.type === "reactions" && event.peerId === peerId) {
        reactionVersions.set(event.id, (reactionVersions.get(event.id) ?? 0) + 1);
        const at = next.findIndex((m) => m.id === event.id);
        if (at >= 0) {
          next[at] = { ...next[at], reactions: event.reactions };
          changed = true;
        }
      } else if (event.type === "deleted") {
        const here = event.peerId === peerId || (event.peerId === null && !hasOwnMessageIds(peerId));
        if (!here) continue;
        const present = new Set(next.map((m) => m.id));
        const gone = new Set(event.ids);
        const deletedAt = Math.floor(Date.now() / 1000);
        // Rows already kept by anti-delete survive a replayed deletion even
        // with the switch now off (the backend keeps them as local records).
        const alreadyFlagged = new Set(
          next.filter((m) => gone.has(m.id) && m.deleted).map((m) => m.id),
        );
        for (let i = 0; i < next.length; i++) {
          const m = next[i];
          if (!gone.has(m.id)) continue;
          if (saveDeleted || m.mediaPath || burning.has(m.id)) {
            next[i] = { ...m, deleted: true, deletedAt: m.deletedAt ?? deletedAt };
          } else {
            next[i] = { ...m, deleted: true, deletedAt };
          }
        }
        // Remove only rows that should vanish (not preserved/anti-delete).
        const kept = next.filter(
          (m) =>
            !gone.has(m.id) ||
            saveDeleted ||
            m.mediaPath ||
            burning.has(m.id) ||
            alreadyFlagged.has(m.id),
        );
        next.length = 0;
        next.push(...kept);
        const aliveAfter = new Set(next.map((m) => m.id));
        forgetQuoteRows(event.ids.filter((id) => present.has(id) && !aliveAfter.has(id)));
        changed = true;
        const remainingSelected = [...selected].filter((id) => !gone.has(id));
        if (remainingSelected.length !== selected.size) selected = new Set(remainingSelected);
      }
    }
    if (changed) messages = next;
    if (scroll) scrollToBottom();
    if (read) markRead();
  }

  async function sendTextPayload(
    text: string,
    reply: Message | null,
    clearDraft: { source: string; revision: number } | null,
    failedId?: number,
  ) {
    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    if (failedId === undefined) sending = true;
    error = "";
    try {
      const sent = await api.sendMessage(peerId, text, reply?.id ?? null, accountSlot);
      if (!jobLive(job)) return;
      if (clearDraft && draft === clearDraft.source && draftRevision === clearDraft.revision) draft = "";
      if (replyTo === reply) replyTo = null;
      append(sent);
      onsent(sent);
      if (failedId !== undefined) failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
      await scrollToBottom(job);
    } catch (err) {
      if (jobLive(job)) failOutgoing({ kind: "text", text, reply }, err, failedId);
    } finally {
      if (jobLive(job)) {
        if (failedId === undefined) sending = false;
        input?.focus();
      }
    }
  }

  async function send() {
    const source = draft;
    const text = source.trim();
    if (!text || sending || destroyed) return;
    if (!editing) {
      await sendTextPayload(text, replyTo, { source, revision: draftRevision });
      return;
    }

    const job = startAccountJob(accountSlot);
    if (!jobLive(job)) return;
    sending = true;
    error = "";
    try {
      const target = editing;
      // The draft carries typing markers the stored plain text does not, so
      // compare against the same serialization startEdit put in the composer:
      // an untouched draft is a no-op, not an edit (N-23).
      if (text !== toMarkup(target.text, target.entities).trim()) {
        const version = editVersions.get(target.id) ?? 0;
        // The edited event carries the canonical server row; if subscribe failed
        // or the event lags, apply the server-accepted parsed row from the reply.
        const updated = await api.editMessage(peerId, target.id, text, accountSlot);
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

  async function insertAtRange(start: number, end: number, text: string) {
    draft = draft.slice(0, start) + text + draft.slice(end);
    await tick();
    input?.focus();
    const caret = start + text.length;
    input?.setSelectionRange(caret, caret);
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
          if (selectionCurrent()) navigator.clipboard?.writeText?.(source.slice(selStart, selEnd));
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
    ];
    openMenu(event, items);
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
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    } else if (event.key === "ArrowUp" && draft === "" && !editing && editLast()) {
      event.preventDefault();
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
    try {
      const sent = await api.sendVoice(peerId, blob, reply?.id ?? null, accountSlot);
      if (!jobLive(job)) return;
      if (replyTo === reply) replyTo = null;
      append(sent);
      onsent(sent);
      if (failedId !== undefined) failedOutgoing = failedOutgoing.filter((failure) => failure.id !== failedId);
      await scrollToBottom(job);
    } catch (err) {
      if (jobLive(job)) failOutgoing({ kind: "voice", blob, reply }, err, failedId);
    } finally {
      if (jobLive(job)) input?.focus();
    }
  }

  async function retryOutgoing(failure: FailedOutgoing) {
    const id = failure.id;
    if (retrying[id]) return;
    retrying = { ...retrying, [id]: true };
    try {
      const payload = failure.payload;
      if (payload.kind === "text") await sendTextPayload(payload.text, payload.reply, null, id);
      else if (payload.kind === "voice") await sendVoicePayload(payload.blob, payload.reply, id);
      else await sendFilePayload(payload, id);
    } finally {
      if (!destroyed) retrying = { ...retrying, [id]: false };
    }
  }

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
      }}>изменено</button
    > · {/if}
{/snippet}

{#snippet fwdHeader(message: Message)}
  {#if message.fwdName || message.fwdDate}
    {@const fwdToday = !!message.fwdDate && dayKey(message.fwdDate) === dayKey(now)}
    <span class="fwd"
      >{message.fwdName ? `Переслано от ${message.fwdName}` : "Переслано"}{#if dateOfForwardedMsg && message.fwdDate} · {fwdToday
          ? formatTime(message.fwdDate)
          : `${formatDay(message.fwdDate)} ${formatTime(message.fwdDate)}`}{/if}</span
    >
  {/if}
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
    if (event.key !== "Escape") return;
    // One layer per Escape. Each consuming branch stops the key so no other
    // layer (Main's chat close, a panel behind) reacts to the same press.
    if (viewer) {
      event.stopImmediatePropagation();
      viewer = null;
    } else if (revisionsOverlay) {
      event.stopImmediatePropagation();
      revisionsOverlay = null;
    } else if (messageInfo) {
      event.stopImmediatePropagation();
      closeMessageInfo();
    } else if (linkModal) {
      event.stopImmediatePropagation();
      linkModal = null;
      input?.focus();
    } else if (foreignLayerOpen()) {
      // A menu, Confirm, picker, recorder… closes itself with this key.
      return;
    } else if (selecting) {
      event.stopImmediatePropagation();
      clearSelection();
    } else if (searchOpen) {
      event.stopImmediatePropagation();
      closeSearch();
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
  {ondragover}
  ondragleave={(event) => {
    // Only leaving the chat itself counts, not moving between its children.
    if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node)) dragging = false;
  }}
  {ondrop}
>
  {#if dragging}
    <div class="dropzone" aria-hidden="true"><span>Отпустите, чтобы отправить</span></div>
  {/if}
  {#if selecting}
    <div class="select-bar">
      <button class="sb-x" onclick={clearSelection} aria-label="Отменить выделение">✕</button>
      <span class="sb-count">Выбрано: {selectedItems.length}</span>
      <button class="ghost" onclick={copySelected}>Копировать</button>
      <button class="ghost" onclick={forwardSelected}>Переслать</button>
      <button class="ghost danger-text" onclick={deleteSelected}>Удалить</button>
    </div>
  {/if}
  <header class:hidden={selecting}>
    <button class="peer" onclick={oninfo} aria-label="Информация о чате">
      <Avatar
        peerId={dialog.id}
        photoId={dialog.photoId}
        title={dialogTitle(dialog)}
        saved={dialog.kind === "saved"}
        size={36}
      />
      <span class="names">
        <span class="title">{dialogTitle(dialog)}</span>
        {#if typing}
          <span class="status online">{typingLine}</span>
        {:else if dialog.kind === "user" && dialog.presence}
          <span class="status" class:online={isOnline(dialog.presence, now)}
            >{presenceText(dialog.presence, now)}</span
          >
        {/if}
        {#if !typing && dialog.kind === "user" && readAt}
          <span class="status">прочитано {formatListDate(readAt)}</span>
        {/if}
      </span>
    </button>
    <button class="search-btn" onclick={openSearch} aria-label="Поиск в чате">
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4" />
      </svg>
    </button>
  </header>

  {#if searchOpen}
    <div class="chat-search">
      <input
        bind:this={searchInput}
        bind:value={searchQuery}
        type="search"
        placeholder="Поиск в чате"
        spellcheck="false"
      />
      <span class="cs-count">{searchBusy ? "…" : searchQuery.trim() ? searchResults.length : ""}</span>
      <button class="cs-x" onclick={closeSearch} aria-label="Закрыть поиск">✕</button>
    </div>
    {#if searchResults.length > 0}
      <div class="cs-results">
        {#each searchResults as hit (hit.id)}
          <button class="cs-hit" onclick={() => revealMessage(hit.id)}>
            <span class="cs-who">{hit.outgoing ? "Вы" : hit.senderName || dialogTitle(dialog)}</span>
            <span class="cs-text">{snippet(hit)}</span>
            <span class="cs-date">{formatDay(hit.date)}</span>
          </button>
        {/each}
      </div>
    {/if}
  {/if}

  {#if pinned && !pinnedHidden}
    <div class="pinned">
      <button class="pin-body" onclick={() => pinned && revealMessage(pinned.id)}>
        <span class="pin-title">Закреплённое сообщение</span>
        <span class="pin-text">{snippet(pinned)}</span>
      </button>
      <button class="pin-x" onclick={() => (pinnedHidden = true)} aria-label="Скрыть">✕</button>
    </div>
  {/if}

  {#if revealState}
    <div class="reveal-state" role={revealState.error ? "alert" : "status"}>
      <span>{revealState.loading ? "Поиск сообщения…" : revealState.error}</span>
      {#if !revealState.loading}
        <button class="link" onclick={() => revealState && revealMessage(revealState.id)}>Повторить</button>
      {/if}
      <button class="pin-x" onclick={() => (revealState = null)} aria-label="Закрыть">✕</button>
    </div>
  {/if}

  <div class="scroll-area">
    <div
      class="messages"
      bind:this={scroller}
      onscroll={scheduleScroll}
      onclickcapture={altClick}
      onpointerdowncapture={dragStart}
    >
      <div class="content" bind:this={content}>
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
        <div class="row" class:selected={selected.has(item.key)} data-row-key={item.key} use:observeRow>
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
          <p class="day"><span>{formatDay(message.date)}</span></p>
        {/if}
        {#if unreadFrom !== null && item.parts.some((part) => part.id === unreadFrom)}
          <p class="unread-divider"><span>Непрочитанные сообщения</span></p>
        {/if}

        {#if message.kind === "service"}
          <p class="note service" class:deleted={itemDeleted}>
            <span>{message.text || kindLabel(message.kind)}{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}</span>
          </p>
        {:else if message.kind === "sticker" && hasImage(message)}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="sticker"
            role="article"
            data-key={item.key}
            class:deleted={itemDeleted}
            onclickcapture={(event) => selectClick(event, item)}
            tabindex="0"
            oncontextmenu={(event) => messageMenu(event, item)}
            class:out={item.out}
          >
            <MessageImage {message} />
            <span class="meta">{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{formatTime(message.date)}{@render ticks(message)}</span>
          </div>
        {:else if message.kind === "poll" && message.poll}
          {@const poll = message.poll}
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
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="message poll"
            role="article"
            data-key={item.key}
            class:deleted={itemDeleted}
            onclickcapture={(event) => selectClick(event, item)}
            tabindex="0"
            oncontextmenu={(event) => messageMenu(event, item)}
            class:out={item.out}
            class:joined={item.joined}
            class:tail={item.tail}
          >
            {#if showSenders && !item.out && !item.joined && message.senderName}
              <span class="sender" style:color={nameColor(message.senderId)}>{message.senderName}</span>
            {/if}
            {@render fwdHeader(message)}
            <span class="poll-question">{poll.question}</span>
            <span class="poll-kind"
              >{poll.quiz ? "Викторина" : "Опрос"}{poll.multipleChoice ? " · несколько вариантов" : ""}{!poll.publicVoters ? " · анонимный" : ""}{poll.closed ? " · завершён" : ""}</span
            >
            <div class="poll-answers">
              {#each poll.answers as answer (answer.option)}
                {@const percent = answerPercent(poll, answer)}
                {@const picked = poll.multipleChoice ? selection.includes(answer.option) : false}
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
                      <span>{answer.text}</span>
                    </button>
                  {:else}
                    <span class="poll-answer static" class:picked={answer.chosen} class:correct={poll.quiz && showResults && answer.correct}
                      >{answer.text}{#if answer.chosen} · ваш ответ{/if}{#if poll.quiz && showResults && answer.correct} · верно{/if}</span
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
              <span class="poll-solution">{poll.solution}</span>
            {/if}
            {#if showResults}
              <span class="poll-total">Проголосовало: {formatCount(poll.totalVoters)}</span>
            {/if}
            <span class="meta"
              >{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{@render editedMark(message)}{formatTime(message.date)}{@render ticks(message)}</span
            >
          </div>
        {:else}
          {@const pictures = item.parts.filter(inlineMedia)}
          {@const files = item.parts.filter((part) => !inlineMedia(part) && part.kind !== "text")}
          {@const reacts = shownReactions(item.parts.find((part) => part.reactions.length > 0)?.reactions ?? [])}
          {@const invertText = !!message.invertMedia && (pictures.length > 0 || item.parts.some((p) => p.web))}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div
            class="message"
            role="article"
            data-key={item.key}
            class:deleted={itemDeleted}
            onclickcapture={(event) => selectClick(event, item)}
            tabindex="0"
            oncontextmenu={(event) => messageMenu(event, item)}
            class:out={item.out}
            class:media={pictures.length > 0}
            class:media-only={pictures.length > 0 && !item.text && files.length === 0}
            class:round-bubble={pictures.length === 1 && pictures[0].kind === "round" && !item.text && files.length === 0}
            class:joined={item.joined}
            class:tail={item.tail}
          >
            {#if showSenders && !item.out && !item.joined && message.senderName}
              <span class="sender" style:color={nameColor(message.senderId)}>{message.senderName}</span>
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

            {#if invertText && item.parts.some((p) => p.text)}
              <div class="body inverted-text">
                {#each item.parts.filter((part) => part.text) as textPart, captionIndex (textPart.id)}
                  <span class="text">{#if captionIndex > 0}{"\n"}{/if}<RichText
                      text={textPart.text}
                      entities={textPart.entities}
                      onlink={openLink}
                      onmention={(username) => onopenchat({ username })}
                      onmentionid={(id) => onopenchat({ id })}
                    /></span
                  >{/each}
              </div>
            {/if}

            {#if pictures.length === 1 && pictures[0].kind === "round"}
              <RoundVideo
                message={pictures[0]}
                active={roundActive === pictures[0].id}
                onstart={() => {
                  stopAudio();
                  roundActive = pictures[0].id;
                }}
                onopen={(m) => view(m, "")}
              />
            {:else if pictures.length === 1}
              <div class="single">
                <MessageImage message={pictures[0]} onopen={(src) => view(pictures[0], src)} />
              </div>
            {:else if pictures.length > 1}
              <div class="album" class:two={albumColumns(pictures.length) === 2}>
                {#each pictures as picture (picture.id)}
                  <div class="cell">
                    <MessageImage message={picture} cover onopen={(src) => view(picture, src)} />
                  </div>
                {/each}
              </div>
            {/if}

            {#each files as file (file.id)}
              {@const preserved = file.deleted && !!file.mediaPath}
              {@const sound = (file.playable || preserved) && (file.kind === "voice" || file.kind === "audio")}
              <!-- A preserved copy opens locally regardless of dims/playable
                   (N-10); documents keep the working local-first export. -->
              {@const opensPreserved = preserved && !sound && file.kind !== "document"}
              {@const player = audio[file.id]}
              {@const saving = saves[file.id]}
              {@const savable = SAVABLE.has(file.kind)}
              {#if SPECIAL_MEDIA.has(file.kind)}
                <div class="special-media">
                  <span class="special-badge">{kindLabel(file.kind)}</span>
                  {#if file.fileName}
                    <span class="special-text">{file.fileName}</span>
                  {/if}
                </div>
              {:else}
              <div class="file">
                {#if sound}
                  {@const total = player?.duration || file.duration}
                  {@const progress = total > 0 ? Math.min(1, (player?.position ?? 0) / total) : 0}
                  {#if player?.src && activeAudioId === file.id}
                    <!-- svelte-ignore a11y_media_has_caption -->
                    <audio
                      bind:this={audioEl}
                      src={player.src}
                      autoplay
                      ontimeupdate={() => {
                        if (audioEl && activeAudioId === file.id) audio[file.id].position = audioEl.currentTime;
                      }}
                      onloadedmetadata={() => {
                        if (audioEl && activeAudioId === file.id) {
                          audio[file.id].duration = audioEl.duration || file.duration;
                          // Restore the position lost when this player was
                          // unmounted by another message taking over.
                          if (audioEl.currentTime === 0) audioEl.currentTime = player.position;
                        }
                      }}
                      onplay={() => { if (audio[file.id]) audio[file.id].playing = true; }}
                      onpause={() => { if (audio[file.id]) audio[file.id].playing = false; }}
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
                    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                      {#if player?.loading}
                        <circle class="spin" cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="30 60" />
                      {:else if player?.playing}
                        <path fill="currentColor" d="M7 5h4v14H7zM13 5h4v14h-4z" />
                      {:else}
                        <path fill="currentColor" d="M8 5v14l11-7L8 5z" />
                      {/if}
                    </svg>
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
                  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                    {#if file.playable || (opensPreserved && (file.kind === "video" || file.kind === "gif" || file.kind === "round"))}
                      <path fill="currentColor" d="M8 5v14l11-7L8 5z" />
                    {:else if opensPreserved}
                      <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />
                    {:else if saving?.path}
                      <path fill="none" stroke="currentColor" stroke-width="2" d="M4 7a1 1 0 0 1 1-1h4l2 2h8a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
                    {:else if saving?.busy}
                      <circle class="spin" cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-dasharray="30 60" />
                    {:else}
                      <path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v11m-5-5 5 5 5-5M5 20h14" />
                    {/if}
                  </svg>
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
              </div>
              {/if}
            {/each}

            {#if (item.text && !invertText) || files.length > 0 || pictures.length === 0 || reacts.length > 0 || item.parts.some((p) => p.web)}
              <div class="body">
                {#if !invertText}
                  {#each item.parts.filter((part) => part.text) as textPart, captionIndex (textPart.id)}
                    <span class="text">{#if captionIndex > 0}{"\n"}{/if}<RichText
                        text={textPart.text}
                        entities={textPart.entities}
                        onlink={openLink}
                        onmention={(username) => onopenchat({ username })}
                        onmentionid={(id) => onopenchat({ id })}
                      /></span
                    >{/each}
                {/if}{#if !item.text && files.length === 0 && pictures.length === 0 && !item.parts.some((p) => p.web)}<span
                    class="text muted-kind">{kindLabel(message.kind) ?? "Сообщение без текста"}</span
                  >{/if}{#if item.parts.find((part) => part.web)?.web}{@const web = item.parts.find((part) => part.web)!.web!}<button
                    class="web"
                    onclick={() => openLink(web.url)}
                    >{#if web.site}<span class="web-site">{web.site}</span>{/if}{#if web.title}<span class="web-title"
                        >{web.title}</span
                      >{/if}{#if web.description}<span class="web-desc">{web.description}</span>{/if}</button
                  >{/if}{#if reacts.length > 0}
                  <div class="foot">
                    <div class="reactions">
                      {#each reacts as reaction, at (`${at}:${reaction.emoji}`)}
                        {@const recent = reaction.recent ?? []}
                        {@const tip = recent.length > 0
                          ? recent.map((r) => `${peerProfile(r.peerId).title} (${formatTime(r.date)})`).join(", ")
                          : undefined}
                        <button
                          class="reaction"
                          class:mine={reaction.mine}
                          title={tip}
                          disabled={reaction.emoji === "" || reaction.emoji === PAID}
                          onclick={() => {
                            const target = item.parts.find((part) => part.reactions.length > 0);
                            if (target) react(target, reaction.emoji);
                          }}
                          >{#if reaction.emoji.startsWith(CUSTOM)}<CustomEmoji
                              id={reaction.emoji.slice(CUSTOM.length)}
                            />{:else if reaction.emoji === PAID}⭐{:else}{reaction.emoji || "✨"}{/if}{#if recent.length > 0}<span
                              class="react-avatars"
                              >{#each recent.slice(0, 3) as r (r.peerId)}{@const prof = peerProfile(r.peerId)}<Avatar
                                  peerId={r.peerId}
                                  photoId={prof.photoId}
                                  title={prof.title}
                                  size={18}
                                />{/each}</span
                            >{/if}{#if reaction.count > 1}<b>{formatCount(reaction.count)}</b>{/if}</button
                        >
                      {/each}
                    </div>
                    <span class="meta"
                      >{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{@render editedMark(message)}{formatTime(message.date)}{@render ticks(message)}</span
                    >
                  </div>
                {:else}<span class="meta"
                  >{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{@render editedMark(message)}{formatTime(message.date)}{@render ticks(message)}</span
                >{/if}
              </div>
            {:else}
              <span class="meta"
                >{#if itemDeleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" /></svg></span>{/if}{#if itemEphemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}{@render editedMark(message)}{formatTime(message.date)}{@render ticks(message)}</span
              >
            {/if}

            {#if dialog.kind === "channel" && message.comments}
              <button
                type="button"
                class="comments-btn"
                onclick={(event) => {
                  event.stopPropagation();
                  commentsPost = message;
                }}
              >
                <span>💬 {(message.repliesCount ?? 0) > 0 ? `${formatCount(message.repliesCount!)} комментариев` : "Оставить комментарий"}</span>
                <span class="comments-chevron" aria-hidden="true">›</span>
              </button>
            {/if}
          </div>
        {/if}
        </div>
      {/each}
      <div style:height="{windowed.bottomPad}px" aria-hidden="true"></div>

      {#if messages.length === 0}
        <p class="note">{loading ? "Загрузка сообщений…" : "Сообщений нет"}</p>
      {/if}
      </div>
    </div>

    {#if !atBottom}
      <button class="to-bottom" onclick={() => scrollToBottom()} aria-label="К последним сообщениям">
        {#if unseen > 0}<span class="badge">{unseen}</span>{/if}
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M6 9l6 6 6-6"
          />
        </svg>
      </button>
    {/if}
  </div>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  {#if editing || replyTo}
    {@const target = (editing ?? replyTo)!}
    <div class="compose-bar">
      <div class="cb-body">
        <span class="cb-title">{editing ? "Редактирование" : `Ответ: ${senderOf(target)}`}</span>
        <span class="cb-text">{snippet(target)}</span>
      </div>
      <button class="cb-x" onclick={cancelCompose} aria-label="Отменить">✕</button>
    </div>
  {/if}

  {#each failedOutgoing as failure (failure.id)}
    <div class="failed-job" role="alert">
      <span class="failed-name">Не отправлено: {outgoingLabel(failure.payload)}</span>
      <span class="failed-error">{failure.error}</span>
      <button class="ghost" disabled={retrying[failure.id]} onclick={() => retryOutgoing(failure)}>
        {retrying[failure.id] ? "Повтор…" : "Повторить"}
      </button>
    </div>
  {/each}

  {#each uploads as upload (upload.token)}
    <div class="upload">
      <span class="up-name">Отправка: {upload.name}</span>
      <span class="up-bar"><span style:width="{upload.size > 0 ? Math.min(100, (upload.done / upload.size) * 100) : 0}%"></span></span>
      <span class="up-pct">{upload.size > 0 ? Math.min(100, Math.floor((upload.done / upload.size) * 100)) : 0}%</span>
    </div>
  {/each}

  {#if recording}
    <VoiceRecorder onsend={sendVoice} oncancel={() => (recording = false)} />
  {:else}
  <footer class:has-bar={editing || replyTo}>
    <button class="attach" onclick={() => fileInput?.click()} aria-label="Прикрепить файл" disabled={!!editing}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          d="M20.5 11.5l-8.1 8.1a5.2 5.2 0 0 1-7.4-7.4l8.4-8.4a3.5 3.5 0 0 1 4.9 4.9l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7"
        />
      </svg>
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
    <button class="attach" onclick={() => (emojiOpen = !emojiOpen)} aria-label="Эмодзи">
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <path
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5v.5M15 9.5v.5"
        />
      </svg>
    </button>
    {#if emojiOpen}
      <EmojiPicker onpick={insertEmoji} onclose={() => (emojiOpen = false)} />
    {/if}
    <textarea
      oninput={announceTyping}
      {onpaste}
      oncontextmenu={composerMenu}
      bind:this={input}
      bind:value={draft}
      {onkeydown}
      rows="1"
      placeholder="Сообщение"
      maxlength="4096"
    ></textarea>
    {#if draft.trim() === "" && !editing}
      <button class="send" onclick={() => (recording = true)} aria-label="Записать голосовое">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            fill="currentColor"
            d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V22h2v-3.08A7 7 0 0 0 19 12h-2z"
          />
        </svg>
      </button>
    {:else}
      <button
        class="send"
        disabled={sending || draft.trim().length === 0}
        onclick={send}
        aria-label="Отправить"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path fill="currentColor" d="M3 20.5v-7l10-1.5-10-1.5v-7L22 12 3 20.5z" />
        </svg>
      </button>
    {/if}
  </footer>
  {/if}
</div>

{#if picked}
  <SendFiles
    files={picked}
    onsend={sendFiles}
    onadd={() => fileInput?.click()}
    onpick={pick}
    onremove={(index) => {
      const rest = (picked ?? []).filter((_, at) => at !== index);
      picked = rest.length > 0 ? rest : null;
    }}
    onclose={() => (picked = null)}
  />
{/if}

{#if confirmDel}
  <Confirm
    title={confirmDel.ids.length > 1 ? `Удалить ${confirmDel.ids.length} сообщ.?` : "Удалить сообщение?"}
    checkbox={confirmDel.checkbox}
    confirmLabel="Удалить"
    onconfirm={doDelete}
    oncancel={() => (confirmDel = null)}
  />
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

{#if revisionsOverlay}
  <div class="revisions" role="dialog" aria-label="История правок">
    <button class="revisions-backdrop" aria-label="Закрыть" onclick={() => (revisionsOverlay = null)}></button>
    <div class="revisions-box">
      <div class="revisions-head">
        <h2>История правок</h2>
        <button class="ghost" onclick={() => (revisionsOverlay = null)}>Закрыть</button>
      </div>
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
  <div class="revisions" role="dialog" aria-label="Информация о сообщении">
    <button class="revisions-backdrop" aria-label="Закрыть" onclick={closeMessageInfo}></button>
    <div class="revisions-box">
      <div class="revisions-head">
        <h2>Информация</h2>
        <button class="ghost" onclick={closeMessageInfo}>Закрыть</button>
      </div>
      <div class="msg-info">
        <div class="msg-info-row"><span>Отправитель</span><b>{infoMsg.senderName || (infoMsg.outgoing ? "Вы" : "—")}</b></div>
        <div class="msg-info-row"><span>Отправлено</span><b>{formatDay(infoMsg.date)} · {formatTime(infoMsg.date)}</b></div>
        <div class="msg-info-row"><span>Изменено</span><b>{infoMsg.edited ? "да" : "нет"}</b></div>
        <div class="msg-info-row"><span>ID</span><b>{infoMsg.id}</b></div>
        <div class="msg-info-row"><span>Тип</span><b>{kindLabel(infoMsg.kind) ?? "Текст"}</b></div>
        {#if infoMsg.fwdName}
          <div class="msg-info-row"><span>Переслано от</span><b>{infoMsg.fwdName}</b></div>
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
        {#if infoMsg.fileName || infoMsg.imageW > 0 || infoMsg.fileSize > 0 || infoMsg.duration > 0 || infoMsg.mediaPath}
          <div class="msg-info-section">
            <div class="msg-info-title">Медиа</div>
            {#if infoMsg.fileName}
              <div class="msg-info-row"><span>Файл</span><b>{infoMsg.fileName}</b></div>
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
              <div class="msg-info-row"><span>Сохранено локально</span><b>{infoMsg.mediaPath}</b></div>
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
                  <span>{r.emoji || "✨"}</span>
                  <span>{r.name || peerProfile(r.peerId).title}</span>
                </span>
                <span class="msg-info-item-time">{formatTime(r.date)}</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if linkModal}
  <div class="link-modal modal" role="dialog" aria-modal="true" aria-label="Добавить ссылку">
    <button
      class="revisions-backdrop"
      aria-label="Закрыть"
      onclick={() => {
        linkModal = null;
        input?.focus();
      }}
    ></button>
    <div class="link-modal-box">
      <div class="revisions-head">
        <h2>Добавить ссылку</h2>
        <button
          class="ghost"
          onclick={() => {
            linkModal = null;
            input?.focus();
          }}
        >Закрыть</button>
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

{#if viewer}
  <MediaViewer
    {viewer}
    bytes={viewerBytes}
    saveState={viewer.message ? saves[viewer.message.id] : undefined}
    canSave={!!viewer.message && SAVABLE.has(viewer.message.kind)}
    hasPrev={viewerIndex > 0}
    hasNext={viewerIndex >= 0 && viewerIndex < viewerMedia.length - 1}
    onclose={() => (viewer = null)}
    onsave={() => viewer && save(viewer.message)}
    onprev={() => viewerIndex > 0 && view(viewerMedia[viewerIndex - 1], "")}
    onnext={() => viewerIndex >= 0 && viewerIndex < viewerMedia.length - 1 && view(viewerMedia[viewerIndex + 1], "")}
    oncontextmenu={viewerMenu}
  />
{/if}

{#if commentsPost}
  {@const post = commentsPost}
  <CommentsPanel
    {post}
    loadThread={async () => {
      const info = await api.getDiscussionMessage(peerId, post.id, accountSlot);
      const replies = await api.getReplies(info.discussionPeerId, info.topMsgId, null, 30, accountSlot);
      return {
        discussionPeerId: info.discussionPeerId,
        topMsgId: info.topMsgId,
        replies,
        hasMore: replies.length >= 30,
      };
    }}
    loadMore={(discussionPeerId, topMsgId, beforeId) =>
      api.getReplies(discussionPeerId, topMsgId, beforeId, 30, accountSlot)}
    sendComment={async (discussionPeerId, topMsgId, text, replyToId) => {
      const sent = await api.sendMessage(discussionPeerId, text, replyToId ?? topMsgId, accountSlot);
      if (!destroyed && dialog.id === peerId) {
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

<style>
  .chat {
    /* Painted once on the window-sized box: the pinned bar and the search
       bar shrink the scroll area, and a background on it would re-anchor the
       pattern and re-scale the gradients on every show/hide. */
    position: relative;
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--chat-bg);
  }

  header.hidden {
    display: none;
  }

  .select-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 52px;
    padding: 0 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .sb-x {
    width: 34px;
    height: 34px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
  }

  .sb-count {
    flex: 1;
    font-weight: 600;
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
  .deleted-chip svg {
    display: block;
  }

  /* TTL chip: tinted accent so it reads differently from the grey "удалено". */
  .ephemeral-chip {
    margin-right: 5px;
    padding: 1px 4px;
    border-radius: 4px;
    font-size: 10px;
    line-height: 1;
    background: var(--accent);
    color: var(--accent-text);
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    height: 52px;
    padding: 0 8px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .peer {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 10px 4px 6px;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
  }

  .peer:hover {
    background: var(--bg-hover);
  }

  .title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .scroll-area {
    /* The background lives on .chat (window-sized): this box resizes when the
       pinned bar or the search bar appears. relative is still needed — it is
       the offsetParent of .to-bottom. */
    position: relative;
    flex: 1;
    min-height: 0;
  }

  .messages {
    height: 100%;
    overflow-y: auto;
    /* The windowing ResizeObserver compensates scrollTop itself when a row
       above the viewport is measured. Disable Chromium's native scroll
       anchoring so the two do not both shift the view (double compensation). */
    overflow-anchor: none;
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
    padding: 10px 16px 12px;
  }

  .note,
  .day {
    margin: 8px 0;
    text-align: center;
    color: var(--text-dim);
    font-size: 12px;
  }

  .day {
    position: sticky;
    top: 4px;
    z-index: 1;
  }

  /* Date separators and service lines share one pill. */
  .day span,
  .service span {
    display: inline-block;
    max-width: 80%;
    padding: 3px 12px;
    border-radius: 13px;
    background: var(--pill-bg);
    color: #e3eaf1;
    font-size: 13px;
    line-height: 1.35;
    font-weight: 500;
  }

  /* Measured row wrapper: day pill + unread divider + bubble. The windowing
     ResizeObserver measures this (border-box) so the height model includes the
     pills and margins the bubble alone misses. */
  .row {
    position: relative;
    display: flex;
    flex-direction: column;
  }

  /* Selection highlight lives on the whole row (gutter included), not the
     bubble: the drag-select range then reads as one contiguous block. */
  .row.selected {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-radius: 10px;
  }

  /* Row-level select checkbox: floats in the gutter so it is reachable both
     in select mode and while a row is already selected. */
  .row-check {
    position: absolute;
    left: 6px;
    top: 50%;
    translate: 0 -50%;
    z-index: 1;
    width: 20px;
    height: 20px;
    padding: 0;
    border: 1.5px solid var(--border);
    border-radius: 50%;
    background: var(--bg-raised);
    color: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .row-check.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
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
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 8px;
    padding: 6px 11px 6px;
    border-radius: 18px;
    background: var(--bubble-in);
  }

  .message:focus-visible,
  .sticker:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }

  .message.tail {
    border-bottom-left-radius: 6px;
  }

  .message.out {
    align-self: flex-end;
    background: var(--bubble-out);
  }

  .message.out.tail {
    border-bottom-left-radius: 18px;
    border-bottom-right-radius: 6px;
  }

  .message.joined {
    margin-top: 2px;
  }

  .message.media {
    padding: 4px 4px 6px;
  }

  .message.media > .sender,
  .message.media > .body,
  .message.media > .file {
    margin-inline: 7px;
  }

  .message.media-only {
    padding: 3px;
  }

  /* A lone video note is a bare circle, not a square bubble. */
  .message.round-bubble {
    background: transparent;
    padding: 0;
    border-radius: 0;
    width: min-content;
    max-width: none;
  }

  .sender {
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
  }

  /* Forward header: who the message came from, and (when the toggle is on)
     the original date — today shows the time only, like the dialog list. */
  .fwd {
    display: block;
    color: var(--link);
    font-size: 13.5px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  /* Polls: question, answer buttons before the vote, result bars after
     (or as a preview when showResultsBeforeVoting allows it). */
  .poll {
    min-width: min(320px, 100%);
    gap: 6px;
  }

  .poll-question {
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .poll-kind {
    color: var(--text-dim);
    font-size: 12px;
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
    border-radius: 10px;
    background: var(--pill-bg);
    color: var(--text);
    font-weight: 500;
    text-align: left;
    overflow-wrap: anywhere;
  }

  .poll-answer.picked {
    outline: 2px solid var(--accent);
  }

  .poll-answer.static {
    padding: 0;
    background: transparent;
    font-weight: 400;
  }

  .poll-answer.static.picked {
    color: var(--accent-text);
    font-weight: 600;
  }

  .poll-answer.static.correct {
    color: #6fd388;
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
    background: #6fd388;
  }

  .poll-count {
    color: var(--text-dim);
    font-size: 12px;
  }

  .poll-vote {
    align-self: flex-start;
    padding: 5px 14px;
    border-radius: 12px;
    background: var(--accent);
    color: #fff;
    font-weight: 600;
  }

  .poll-hint,
  .poll-total {
    color: var(--text-dim);
    font-size: 12px;
  }

  .poll-solution {
    font-size: 14px;
    overflow-wrap: anywhere;
  }

  /* Text and time share a line box: the time floats at the end of the last
     line when it fits, otherwise it drops below. */
  .body {
    display: flow-root;
    font-size: calc(15.5px * var(--scale, 1));
    line-height: 1.4;
  }

  .single {
    max-width: 100%;
    border-radius: 12px;
    overflow: hidden;
  }

  .single :global(.image) {
    border-radius: 12px;
  }

  /* A bubble with a picture is exactly as wide as the picture: the caption
     wraps under it instead of stretching the bubble past the image. */
  .message.media {
    width: min-content;
  }

  .message.media .body {
    overflow-wrap: anywhere;
  }

  .album {
    width: 420px;
    max-width: 100%;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 2px;
    border-radius: 12px;
    overflow: hidden;
  }

  .album.two {
    width: 380px;
    grid-template-columns: repeat(2, 1fr);
  }

  .cell {
    aspect-ratio: 1;
    min-width: 0;
  }

  .sticker {
    align-self: flex-start;
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 8px;
    max-width: 168px;
  }

  .sticker.out {
    align-self: flex-end;
  }

  .sticker :global(.image) {
    width: 168px !important;
    max-height: 168px;
    background: transparent;
    cursor: default;
  }

  .sticker :global(img) {
    object-fit: contain;
  }

  .file {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 180px;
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
    color: #fff;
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
    color: #fff;
  }
  .voice-play:disabled {
    opacity: 0.7;
  }

  .voice-main {
    flex: 1;
    min-width: 150px;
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
    font-size: 11.5px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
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
  }

  .file-size {
    color: var(--text-dim);
    font-size: 12px;
  }

  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    -webkit-user-select: text;
  }

  .web {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    width: 100%;
    margin: 6px 0 2px;
    padding: 4px 0 4px 10px;
    border: none;
    border-left: 3px solid var(--link);
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .web-site {
    color: var(--link);
    font-size: 13.5px;
    font-weight: 600;
  }

  .web-title {
    font-weight: 600;
  }

  .web-desc {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    font-size: 14px;
    white-space: pre-wrap;
  }

  .message.out {
    --link: #a9d4ff;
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

  :global(:root[data-theme="light"]) .message.out .file-size {
    color: #092540;
  }

  :global(:root[data-theme="light"]) .message.out .q-name {
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .message.out .q-text {
    color: #092540;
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
    border: none;
    color: inherit;
    font-family: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    padding: 0 9px;
    border-radius: 13px;
    background: rgb(255 255 255 / 9%);
    font-size: 15px;
    line-height: 1;
    user-select: none;
  }

  .reaction:disabled {
    cursor: default;
    opacity: 1;
  }

  .reaction b {
    font-size: 13px;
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
    color: var(--text-dim);
    font-size: 13px;
    font-weight: 400;
  }

  .status.online {
    color: var(--accent);
  }

  .meta {
    align-self: flex-end;
    color: var(--text-dim);
    font-size: 11px;
    line-height: 1;
    white-space: nowrap;
    user-select: none;
  }

  .body > .meta {
    float: right;
    margin: 7px 0 -3px 10px;
  }

  /* The badge is the second way into the revisions panel (the context menu
     stays): "изменено" used to be dead text. The global button chrome is
     reset so the badge reads as text and the meta line does not shift. */
  .meta .edited-btn {
    padding: 0;
    border: none;
    border-radius: 0;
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
    right: 10px;
    bottom: 10px;
    padding: 3px 7px;
    border-radius: 10px;
    background: rgb(0 0 0 / 45%);
    color: #fff;
  }

  .message.out .meta {
    color: rgb(255 255 255 / 60%);
  }

  .message.out.media-only > .meta {
    color: #fff;
  }

  .message.out .file-size {
    color: rgb(255 255 255 / 65%);
  }

  .to-bottom {
    position: absolute;
    right: 16px;
    bottom: 12px;
    width: 40px;
    height: 40px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--bg-input);
    color: var(--text);
    box-shadow: 0 2px 8px rgb(0 0 0 / 40%);
  }

  .badge {
    position: absolute;
    top: -6px;
    right: -4px;
    min-width: 18px;
    padding: 1px 5px;
    border-radius: 9px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
    font-weight: 600;
  }

  .error {
    flex: none;
    margin: 0;
    padding: 4px 16px;
  }

  .quote {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    min-width: 0;
    padding: 3px 8px;
    border: none;
    border-left: 3px solid var(--accent);
    border-radius: 4px 8px 8px 4px;
    background: rgb(255 255 255 / 7%);
    color: inherit;
    font-size: 13px;
    font-weight: 400;
    line-height: 1.3;
    text-align: left;
  }

  .message.out .quote {
    border-left-color: rgb(255 255 255 / 75%);
  }

  .q-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    animation: flash 1.3s ease-out;
  }

  @keyframes flash {
    0%,
    40% {
      box-shadow: 0 0 0 3px var(--accent);
    }
    100% {
      box-shadow: 0 0 0 3px transparent;
    }
  }

  .compose-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px max(12px, calc((100% - 820px) / 2 + 16px)) 0;
    border-top: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .cb-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    padding: 2px 10px;
    border-left: 3px solid var(--accent);
    font-size: 13px;
    line-height: 1.35;
  }

  .cb-title {
    color: var(--accent);
    font-weight: 600;
  }

  .cb-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim);
  }

  .cb-x {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
  }

  .cb-x:hover {
    background: var(--bg-hover);
  }

  footer.has-bar {
    border-top: none;
  }

  .unread-divider {
    margin: 10px -16px 6px;
    padding: 4px 0;
    background: var(--pill-bg);
    color: var(--text-dim);
    font-size: 13px;
    text-align: center;
  }

  .search-btn {
    flex: none;
    width: 38px;
    height: 38px;
    margin-left: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
  }

  .search-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .chat-search {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .chat-search input {
    flex: 1;
    min-width: 0;
    height: 34px;
    border-radius: 17px;
  }

  .cs-count {
    min-width: 24px;
    color: var(--text-dim);
    font-size: 13px;
    text-align: right;
  }

  .cs-x {
    width: 30px;
    height: 30px;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
  }

  .cs-results {
    flex: none;
    max-height: 40%;
    overflow-y: auto;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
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

  .cs-hit:hover {
    background: var(--bg-hover);
  }

  .cs-who {
    color: var(--accent);
    font-weight: 600;
  }

  .cs-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cs-date {
    color: var(--text-dim);
    font-size: 12.5px;
  }

  .reveal-state {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 38px;
    padding: 4px 10px 4px 16px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
    color: var(--text-dim);
    font-size: 13px;
  }

  .reveal-state span {
    flex: 1;
  }

  .pinned {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px 6px 16px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .pin-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 2px 0 2px 10px;
    border: none;
    border-left: 2px solid var(--accent);
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .pin-title {
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
  }

  .pin-text {
    max-width: 100%;
    overflow: hidden;
    font-size: 13.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pin-x {
    width: 30px;
    height: 30px;
    flex: none;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
  }

  .pin-x:hover {
    background: var(--bg-hover);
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
    background: rgb(0 0 0 / 55%);
    pointer-events: none;
  }

  .dropzone span {
    padding: 10px 18px;
    border-radius: 20px;
    background: var(--accent);
    color: #fff;
    font-weight: 600;
  }

  .failed-job {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px max(12px, calc((100% - 820px) / 2 + 16px));
    border-top: 1px solid var(--border);
    background: var(--bg-raised);
    color: var(--danger);
    font-size: 12px;
  }

  .failed-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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

  .upload {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px max(12px, calc((100% - 820px) / 2 + 16px));
    background: var(--bg-raised);
    border-top: 1px solid var(--border);
    font-size: 13px;
  }

  .up-name {
    min-width: 0;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
    height: 100%;
    background: var(--accent);
    transition: width 0.2s;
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
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
  }

  .attach:hover:not(:disabled) {
    color: var(--accent);
    background: var(--bg-hover);
  }

  .file-input {
    display: none;
  }

  footer {
    flex: none;
    display: flex;
    align-items: flex-end;
    gap: 8px;
    /* The input lines up with the message column above it. */
    padding: 8px max(12px, calc((100% - 820px) / 2 + 16px));
    border-top: 1px solid var(--border);
    background: var(--bg-raised);
  }

  textarea {
    flex: 1;
    min-height: 40px;
    max-height: 140px;
    padding: 10px 14px;
    resize: none;
    field-sizing: content;
    background: var(--bg-input);
    border: 1px solid transparent;
    border-radius: 20px;
    color: var(--text);
    font: inherit;
    outline: none;
  }

  textarea:focus {
    border-color: var(--accent);
  }

  .send {
    flex: none;
    width: 40px;
    height: 40px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 0 0 2px;
    border-radius: 50%;
  }

  .spin {
    transform-origin: center;
    animation: spin 0.9s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .small {
    font-size: inherit;
  }

  /* Edit-history overlay: the Confirm modal pattern (backdrop + raised box). */
  .revisions {
    position: fixed;
    inset: 0;
    z-index: 35;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .revisions-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    border-radius: 0;
    background: rgb(0 0 0 / 45%);
  }

  .revisions-box {
    position: relative;
    width: min(480px, calc(100% - 32px));
    max-height: min(560px, calc(100% - 64px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 22px;
    border-radius: 12px;
    background: var(--bg-raised);
    box-shadow: 0 10px 40px rgb(0 0 0 / 50%);
  }

  .revisions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .revisions-head h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
  }

  .revisions-note {
    margin: 0;
    color: var(--text-dim);
  }

  .revisions-list {
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .msg-info {
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
  }
  .msg-info-row {
    display: flex;
    justify-content: space-between;
    gap: 16px;
    font-size: 13px;
  }
  .msg-info-row span {
    color: var(--text-dim);
  }
  .msg-info-row b {
    font-weight: 600;
    text-align: right;
    word-break: break-word;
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
    font-size: 12px;
    font-weight: 600;
    color: var(--text-dim);
  }
  .msg-info-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
  }
  .msg-info-item-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .msg-info-item-time {
    color: var(--text-dim);
    font-size: 12px;
    white-space: nowrap;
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
  .special-badge {
    align-self: flex-start;
    padding: 2px 8px;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
    font-weight: 600;
  }
  .special-text {
    font-size: 13px;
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
    padding: 7px 10px;
    border: none;
    border-top: 1px solid var(--border);
    border-radius: 0 0 10px 10px;
    background: transparent;
    color: var(--accent);
    font-family: inherit;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }
  .comments-btn:hover {
    background: rgb(255 255 255 / 6%);
  }
  .comments-chevron {
    font-size: 16px;
    line-height: 1;
  }

  .revision {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--bg);
  }

  .revision-date {
    font-size: 12px;
    color: var(--text-dim);
  }

  .revision-text {
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }

  .link-modal {
    position: fixed;
    inset: 0;
    z-index: 40;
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
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--bg-raised);
    color: var(--text);
    box-shadow: 0 12px 36px rgb(0 0 0 / 45%);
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
    font-size: 13px;
  }

  .link-modal-field span {
    color: var(--text-dim);
  }

  .link-modal-field input {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }

  .link-modal-field input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .link-modal-error {
    margin: 0;
    font-size: 12px;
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
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
  }
</style>
