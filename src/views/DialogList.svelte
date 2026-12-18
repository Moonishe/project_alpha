<script module lang="ts">
  import { dialogTitle, folderMatcher, type Dialog, type Folder } from "../lib/ipc";
  import { normalizeListQuery, normalizedDialogTitle } from "../lib/listSearch";
  import { prepareStories, visibleStoryGroups } from "../lib/dialogStories";

  export function folderPreferenceKey(slot: string | undefined): string | null {
    return slot ? `${slot}:folder` : null;
  }

</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { isUiMotionAllowed } from "../lib/uiMotion";
  import { beginGhostReadExceptions, canReadUnderGhost } from "../lib/ghostReadExceptions.svelte";
  import { formatCount, formatListDate, isOnline, previewText, typingText, type TypingState, api, kindLabel, type AppSettings, type FoundMessage, type FoundChat, type GlobalSearchFilter, type PeerStoryGroup, type SecurityStatus, describeError } from "../lib/ipc";
  import { clearChatOrder, loadChatOrder, moveChatInOrder, saveChatOrder } from "../lib/chatOrder";
  import { applyFolderOrder, loadFolderOrder, moveFolderInOrder, saveFolderOrder } from "../lib/folderOrder";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import { summarizeDialogs } from "../lib/dialogUpdates";
  import { archivedSearchPeers, cachedSearchRow, canSearchMessages, visibleSearchMessages } from "../lib/listSearch";
  import { blockedPeersFor, blockedPeersReady } from "../lib/moderation.svelte";
  import { openMenu, type MenuItem } from "../lib/menu.svelte";
  import { focusVirtualRow } from "../lib/focusVirtualRow";
  import { selectedTargetWarmup } from "../lib/selectedTargetWarmup";
  import { layerAboveCompactSearchOpen, modalOpen } from "../lib/overlay";
  import {
    listDensityPctToMetrics,
    listDensityToPct,
    pctToListDensity,
    settings,
  } from "../lib/settings.svelte";
  import { createPillSpring, glassShine, squish } from "../lib/liquidGlass";
  import VirtualList from "../lib/VirtualList.svelte";
  import Avatar from "../lib/Avatar.svelte";
  import { screenMask } from "../lib/streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  import BirthdaysPill from "../lib/BirthdaysPill.svelte";
  import Icon from "../lib/Icon.svelte";
  import { folderIcon } from "../lib/folderIcons";
  import {
    computeOwedStatus,
    dismissOwedPeer,
    loadOwedState,
    snoozeOwedPeer,
    toggleIgnoreOwedPeer,
    type OwedStatus,
  } from "../lib/owedTracker";

  let {
    dialogs,
    summary,
    activeId,
    now,
    loading,
    error,
    online,
    onopennetwork,
    onopen,
    onopensplit,
    quickChatIds = [],
    ontogglequickchat,
    onend,
    onmenu,
    updateBadge = false,
    updateBadgeLabel = "Меню",
    onmarkread,
    oninfo,
    onpin,
    onpinfolder,
    onunread,
    onarchive,
    onmute,
    typing = {},
    drafts = {},
    folders = [],
    onopenmessage,
    onopenchat,
    onclear,
    ondelete,
    onclean,
    compact = false,
    morphing = false,
    unlimitedPins = false,
    slot = undefined,
    showArchive = $bindable(false),
    folderId = $bindable<number | undefined>(),
    visibleDialogs = $bindable<Dialog[] | undefined>(),
    onvisiblechange,
    localChannelsUnread = 0,
    onopenlocalchannels,
    onmanagefolders,
    onreorderfolders,
    privacy = null,
    securityStatus = null,
    onquickToggleGhost,
    ontoggleSpoilerChat,
    pendingSpoiler,
    coveredPeers,
    onheaderHoldUnlock,
    stories = [],
    onopenstory,
    locallyViewedByPeer = {},
  }: {
    onpin: (dialog: Dialog) => void;
    onopensplit?: (dialog: Dialog) => void;
    quickChatIds?: readonly number[];
    ontogglequickchat?: (dialog: Dialog) => void;
    onpinfolder?: (folderId: number, dialog: Dialog, pinned: boolean) => void;
    onunread: (dialog: Dialog) => void;
    onarchive: (dialog: Dialog) => void;
    onmute: (dialog: Dialog) => void;
    /** Who is typing where, to show instead of the last message. */
    typing?: TypingState;
    /** Unsent texts by chat, shown as "Черновик: …". */
    drafts?: Record<number, string>;
    /** The user's chat folders, shown as tabs above or beside the list. */
    folders?: Folder[];
    /** A message from the global search was clicked. */
    onopenmessage: (found: FoundMessage) => void;
    /** A person/group/channel from the name search or birthdays pill was clicked. */
    onopenchat?: (id: number) => void;
    onclear: (dialog: Dialog) => void;
    ondelete: (dialog: Dialog) => void;
    /** Opens the self-message cleaner for this dialog. */
    onclean?: (dialog: Dialog) => void;
    /** Avatar-only rows, for the narrowest sidebar. */
    compact?: boolean;
    /** Sidebar width is actively morphing between expanded and compact rail. */
    morphing?: boolean;
    unlimitedPins?: boolean;
    /** Account identity for per-account folder persistence. Without it the
     * keyed account remount deliberately starts from "Все чаты". */
    slot?: string;
    /** The Archive folder is shown instead of the main list. */
    showArchive?: boolean;
    /** Currently active folder id (0 = "Все чаты"). */
    folderId?: number;
    /** Currently visible filtered dialogs (bound by Main for Ctrl+Tab / Alt+Arrows). */
    visibleDialogs?: Dialog[];
    onvisiblechange?: (dialogs: Dialog[]) => void;
    localChannelsUnread?: number;
    onopenlocalchannels?: () => void;
    onmanagefolders?: () => void;
    onreorderfolders?: (order: number[]) => void;
    privacy?: AppSettings | null;
    securityStatus?: SecurityStatus | null;
    onquickToggleGhost?: () => void;
    ontoggleSpoilerChat?: (peerId: number, enabled: boolean) => void;
    pendingSpoiler?: (peerId: number) => boolean | undefined;
    coveredPeers?: ReadonlySet<number>;
    onheaderHoldUnlock?: () => void;
    stories?: PeerStoryGroup[];
    onopenstory?: (peerId: number, scope?: "main" | "archive") => void;
    /** Highest message ID genuinely seen in the open chat viewport per peer (Ghost Mode). */
    locallyViewedByPeer?: Record<number, number>;
    dialogs: Dialog[];
    summary?: ReturnType<typeof summarizeDialogs>;
    activeId: number | null;
    /** Unix seconds, for expiring online dots. */
    now: number;
    loading: boolean;
    error: string;
    onopennetwork?: () => void;
    online: boolean;
    onopen: (dialog: Dialog) => void;
    onend: () => void;
    /** The hamburger button was pressed. */
    onmenu: () => void;
    updateBadge?: boolean;
    updateBadgeLabel?: string;
    onmarkread: (dialog: Dialog) => void;
    oninfo: (dialog: Dialog) => void;
  } = $props();

  const effectiveDensityPct = $derived(
    pctToListDensity(settings.listDensityPct) !== settings.listDensity
      ? listDensityToPct(settings.listDensity)
      : settings.listDensityPct,
  );
  const densityMetrics = $derived(listDensityPctToMetrics(effectiveDensityPct));
  const avatarSize = $derived(densityMetrics.avatarSize);
  const rowHeight = $derived(
    Math.round(densityMetrics.rowHeight * Math.max(1, Math.min(1.45, settings.textScalePct / 100))),
  );

  /** The Archive folder is a separate list, as in official clients. */
  const effectiveSlotPrivacy = $derived(
    (slot && privacy?.accountPrivacy?.[slot]) || privacy,
  );
  let systemOnline = $state(true);
  const ghostModeActive = $derived(
    Boolean(
      effectiveSlotPrivacy?.ghostRead ||
      effectiveSlotPrivacy?.ghostTyping ||
      effectiveSlotPrivacy?.ghostOnline,
    ),
  );
  function spoilerRequested(id: number) {
    return pendingSpoiler?.(id) ?? spoilerChatIds.has(id);
  }
  const spoilerChatIds = $derived(
    coveredPeers ?? new Set(
      slot
        ? [
            ...(privacy?.spoilerChatsBySlot?.[slot] ?? []),
            ...(privacy?.accountPrivacy?.[slot]?.spoilerChatIds ?? []),
          ]
        : [],
    ),
  );

  let headerHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let holdFired = false;
  let headerHolding = $state(false);

  function cancelHeaderHold(resetFired = false) {
    if (headerHoldTimer !== null) {
      clearTimeout(headerHoldTimer);
      headerHoldTimer = null;
    }
    headerHolding = false;
    if (resetFired) holdFired = false;
  }

  function startHeaderHold(event: PointerEvent) {
    if (event.button !== 0 || !onheaderHoldUnlock) return;
    cancelHeaderHold();
    holdFired = false;
    headerHolding = true;
    headerHoldTimer = setTimeout(() => {
      headerHoldTimer = null;
      headerHolding = false;
      holdFired = true;
      onheaderHoldUnlock?.();
    }, 3000);
  }

  function onGhostBadgeClick() {
    if (holdFired) {
      holdFired = false;
      return;
    }
    onquickToggleGhost?.();
  }

  // Local view state for ghost-mode read exceptions; the source of truth is
  // the backend table. We track only which chats the user has toggled this
  // session so the menu label flips correctly.
  let ghostExcepted = $state<Set<number>>(new Set());
  // Same pattern for the ghost-typing exceptions (independent backend table).
  let ghostTypingExcepted = $state<Set<number>>(new Set());
  // Peers the user toggled before the initial load resolved: its late answer
  // must not clobber the optimistic state.
  const ghostTouched = new Set<number>();
  const ghostTypingTouched = new Set<number>();
  const ghostInFlight = new Map<number, symbol>();
  const ghostDesired = new Map<number, boolean>();
  const ghostTypingInFlight = new Map<number, symbol>();
  const ghostTypingDesired = new Map<number, boolean>();
  let ghostSlotEpoch = 0;
  let ghostReadList: ReturnType<typeof beginGhostReadExceptions> | undefined;
  let ghostLoadFailed = $state(false);
  let ghostTypingLoadFailed = $state(false);

  // The backend is the source of truth: load the persisted exceptions once,
  // so a chat the user excepted in an earlier session shows the right label
  // right away (not only after a fresh toggle).
  $effect(() => {
    const currentSlot = slot;
    let live = true;
    ghostSlotEpoch += 1;
    const permissions = beginGhostReadExceptions(currentSlot);
    ghostReadList = permissions;
    ghostExcepted = new Set();
    ghostTypingExcepted = new Set();
    ghostTouched.clear();
    ghostTypingTouched.clear();
    ghostInFlight.clear();
    ghostDesired.clear();
    ghostTypingInFlight.clear();
    ghostTypingDesired.clear();
    ghostLoadFailed = false;
    ghostTypingLoadFailed = false;

    api.ghostExceptions(currentSlot).then(
      (ids) => {
        if (!live || currentSlot !== slot) return;
        const loaded = new Set(ids);
        for (const id of ghostTouched) {
          if (ghostExcepted.has(id)) loaded.add(id);
          else loaded.delete(id);
        }
        permissions.loaded(ids, ghostTouched);
        ghostExcepted = loaded;
      },
      () => {
        if (!live || currentSlot !== slot) return;
        ghostLoadFailed = true;
      },
    );
    api.ghostTypingExceptions(currentSlot).then(
      (ids) => {
        if (!live || currentSlot !== slot) return;
        const loaded = new Set(ids);
        for (const id of ghostTypingTouched) {
          if (ghostTypingExcepted.has(id)) loaded.add(id);
          else loaded.delete(id);
        }
        ghostTypingExcepted = loaded;
      },
      () => {
        if (!live || currentSlot !== slot) return;
        ghostTypingLoadFailed = true;
      },
    );
    return () => {
      live = false;
      ghostSlotEpoch += 1;
      permissions.dispose();
    };
  });

  let query = $state("");
  let compactSearchOpen = $state(false);
  let searchInput = $state<HTMLInputElement>();
  let compactSearchButton = $state<HTMLButtonElement>();
  let paneEl = $state<HTMLDivElement>();

  // Resizing can replace the input. Keep the query reachable and preserve an
  // active selection, without taking focus away from the conversation.
  $effect.pre(() => {
    const small = compact;
    untrack(() => {
      const focused = searchInput && searchInput === document.activeElement;
      const start = searchInput?.selectionStart;
      const end = searchInput?.selectionEnd;
      compactSearchOpen = small && (!!focused || !!query.trim());
      if (focused) void tick().then(() => {
        if (layerAboveCompactSearchOpen()) return;
        searchInput?.focus({ preventScroll: true });
        if (start != null && end != null) searchInput?.setSelectionRange(start, end);
      });
    });
  });

  function openCompactSearch() {
    compactSearchOpen = true;
    void tick().then(() => searchInput?.focus());
  }

  function closeCompactSearch(restoreFocus = true) {
    compactSearchOpen = false;
    query = "";
    if (restoreFocus) void tick().then(() => compactSearchButton?.focus());
  }

  function setArchive(open: boolean) {
    query = "";
    compactSearchOpen = false;
    showArchive = open;
    void tick().then(() => {
      if (layerAboveCompactSearchOpen()) return;
      const row = !open && paneEl?.querySelector<HTMLButtonElement>(".archive-row");
      (row || searchInput || compactSearchButton)?.focus();
    });
  }

  function ignoreShortcut(event: KeyboardEvent) {
    return event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat;
  }

  /** Main calls this during capture, before it considers closing the chat. */
  export function handleEscape(event: KeyboardEvent): boolean {
    if (event.key !== "Escape" || ignoreShortcut(event) || layerAboveCompactSearchOpen()) return false;
    if (folderReorderActive) cancelFolderReorder(true, true);
    else if (dragActive) cancelChatDrag();
    else if (compactSearchOpen) closeCompactSearch();
    else {
      const target = event.target instanceof Node ? event.target : document.activeElement;
      if (!paneEl?.contains(target)) return false;
      if (query) {
        query = "";
        searchInput?.focus();
      } else if (showArchive) setArchive(false);
      else return false;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  function navigateRows(event: KeyboardEvent) {
    if (!paneEl || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || dragActive || folderReorderActive) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || !paneEl.contains(target)) return;
    const fromInput = target === searchInput;
    const down = event.key === "ArrowDown";
    const searching = !!query.trim();
    if (event.key === "Enter") {
      if (!fromInput || !searching || layerAboveCompactSearchOpen()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) paneEl.querySelector<HTMLButtonElement>(".results .dialog")?.click();
      return;
    }
    if (fromInput ? !down : !target.matches(".dialog, .results .retry")) return;
    if (layerAboveCompactSearchOpen()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const focusInput = () => (searchInput ?? compactSearchButton)?.focus();
    if (searching) {
      const buttons = [...paneEl.querySelectorAll<HTMLButtonElement>(".results .dialog, .results .retry")];
      const index = fromInput ? -1 : buttons.findIndex(button => button === target);
      const next = index + (down ? 1 : -1);
      if (next < 0) focusInput();
      else buttons[next]?.focus();
      return;
    }
    const archive = paneEl.querySelector<HTMLButtonElement>(".archive-row");
    if (fromInput && archive) {
      archive.focus();
      return;
    }
    if (target === archive && !down) {
      focusInput();
      return;
    }
    const current = fromInput || target === archive ? -1 : shown.findIndex(d => d.id === Number(target.dataset.dialogId));
    const next = current + (down ? 1 : -1);
    if (next < 0) {
      if (archive) archive.focus();
      else focusInput();
      return;
    }
    const viewport = paneEl.querySelector<HTMLElement>(".list-stage .viewport");
    if (!viewport || !shown[next]) return;
    const selector = '.dialog[data-dialog-id="' + shown[next].id + '"]';
    focusVirtualRow(viewport, selector, next, rowHeight, down && current >= 0 ? "end" : "start");
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter") {
      navigateRows(event);
      return;
    }
    if (event.key === "Escape") {
      handleEscape(event);
      return;
    }
    if (
      !ignoreShortcut(event) &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      orderedFolders.length > 0 &&
      /^Digit[1-9]$/.test(event.code) &&
      !modalOpen() && !layerAboveCompactSearchOpen()
    ) {
      const index = Number(event.code.slice(5)) - 1;
      const id = index === 0 ? 0 : orderedFolders[index - 1]?.id;
      if (id === undefined) return;
      event.preventDefault();
      if (compactSearchOpen) closeCompactSearch();
      else query = "";
      chooseFolder(id);
    }
  }

  const dialogSummary = $derived(summary ?? summarizeDialogs(dialogs, folders.length ? settings.countMutedInFolders : null));
  const archivedCount = $derived(dialogSummary.archivedCount);
  const archivedPreviewText = $derived(
    dialogSummary.archivedPreviewNames.length > 0
      ? dialogSummary.archivedPreviewNames.join(", ")
      : archivedCount > 0
        ? `${formatCount(archivedCount)} ${chatsWord(archivedCount)}`
        : "Архивированные чаты",
  );
  const resolveStories = $derived(prepareStories(stories, now));
  const resolvedStories = $derived(resolveStories(dialogs));
  const visibleStories = $derived(visibleStoryGroups(resolvedStories, showArchive));

  const archiveHasAnyStories = $derived(
    resolvedStories.some((grp) => grp.archived === true),
  );
  const archiveHasUnmutedStories = $derived(
    resolvedStories.some(
      (grp) => grp.archived === true && !grp.muted && !grp.storiesHidden,
    ),
  );
  const archiveHasUnreadUnmutedStories = $derived(
    resolvedStories.some(
      (grp) =>
        grp.archived === true &&
        !grp.muted &&
        !grp.storiesHidden &&
        grp.unreadCount > 0,
    ),
  );
  // Local titles match immediately. Remote message search has an explicit
  // lifecycle so a transport failure can never masquerade as zero results.
  type SearchState = "idle" | "loading" | "results" | "empty" | "error";
  let messageHits = $state.raw<FoundMessage[]>([]);
  const searchModeration = $derived(privacy?.hideBlockedMessages ? {
    blocked: slot && blockedPeersReady(slot) ? blockedPeersFor(slot) : undefined,
    replies: privacy.hideBlockedReplies,
  } : null);
  const remoteQueryReady = $derived(canSearchMessages(query.trim()));
  let remotePeople = $state.raw<FoundChat[]>([]);
  const SEARCH_FILTER_TABS: Array<{ id: GlobalSearchFilter; label: string }> = [
    { id: "all", label: "Все" },
    { id: "channels", label: "Каналы" },
    { id: "groups", label: "Группы" },
    { id: "users", label: "Люди" },
    { id: "photos", label: "Фото" },
    { id: "video", label: "Видео" },
    { id: "files", label: "Файлы" },
    { id: "links", label: "Ссылки" },
    { id: "voice", label: "Голос" },
    { id: "music", label: "Музыка" },
  ];
  let searchFilter = $state<GlobalSearchFilter>("all");

  function isVoicePreview(d: Dialog): boolean {
    if (d.unread <= 0 || d.lastOutgoing) return false;
    const t = d.lastText.trim();
    const low = t.toLowerCase();
    return (
      low === "[voice]" ||
      low === "[round]" ||
      t === "Голосовое сообщение" ||
      t === "Видеосообщение" ||
      t === "Кружок"
    );
  }

  function isMediaSearchFilter(f: GlobalSearchFilter): boolean {
    return (
      f === "photos" ||
      f === "video" ||
      f === "files" ||
      f === "links" ||
      f === "voice" ||
      f === "music"
    );
  }

  let remoteSearch = $state<SearchState>("idle");
  let searchError = $state("");
  let peopleSearchError = $state("");
  let localResultsLimit = $state(30);
  let searchRetry = $state(0);
  const mediaOnly = $derived(isMediaSearchFilter(searchFilter));
  function matchesSearchKind(kind: Dialog["kind"], filter = searchFilter): boolean {
    switch (filter) {
      case "all": return true;
      case "channels": return kind === "channel";
      case "groups": return kind === "group";
      case "users": return kind === "user" || kind === "saved";
      default: return false;
    }
  }

  // Name lookup is independent of which chat type is selected.
  let peoplePending = $state(false);
  $effect(() => {
    const needle = query.trim();
    const searchSlot = slot;
    void searchRetry;
    remotePeople = [];
    peopleSearchError = "";
    peoplePending = false;
    if (!remoteQueryReady || mediaOnly || showArchive) return;
    peoplePending = true;
    let live = true;
    const timer = setTimeout(() => {
      api.searchPeople(needle, searchSlot).then(
        (list) => {
          if (!live) return;
          remotePeople = list ?? [];
          peoplePending = false;
        },
        (err) => {
          if (!live) return;
          peopleSearchError = describeError(err);
          peoplePending = false;
        },
      );
    }, 450);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  let searchSequence = 0;
  $effect(() => {
    const needle = query.trim();
    void searchRetry;
    const sequence = ++searchSequence;
    messageHits = [];
    const searchSlot = slot;
    searchError = "";
    localResultsLimit = 30;
    const results = untrack(() => paneEl?.querySelector<HTMLElement>(".results"));
    if (results) results.scrollTop = 0;
    if (needle.length === 0) {
      if (searchFilter !== "all") searchFilter = "all";
      remoteSearch = "idle";
      return;
    }
    const activeFilter = searchFilter;
    const isMediaFilter = isMediaSearchFilter(activeFilter);
    if (!isMediaFilter && !remoteQueryReady) {
      remoteSearch = "idle";
      return;
    }
    remoteSearch = "loading";
    let live = true;
    const timer = setTimeout(() => {
      const req = activeFilter === "all"
        ? api.searchGlobal(needle, searchSlot)
        : api.searchGlobal(needle, searchSlot, activeFilter);
      req.then(
        (list) => {
          if (!live || sequence !== searchSequence) return;
          messageHits = list ?? [];
          remoteSearch = messageHits.length > 0 ? "results" : "empty";
        },
        (err) => {
          if (!live || sequence !== searchSequence) return;
          searchError = describeError(err);
          remoteSearch = "error";
        },
      );
    }, 450);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  // Chat folders as tabs. Main currently keys this component by activeSlot;
  // with no slot prop that remount resets safely to "Все чаты". Supplying a
  // slot additionally restores only that account's own persisted choice.
  const activeFolderId = $derived(folderId ?? 0);
  let folderOrderIds = $state.raw<number[]>([]);
  $effect(() => {
    // The manager and the rollback handler update the stored order before publishing folders.
    void folders;
    folderOrderIds = loadFolderOrder(slot);
  });
  const orderedFolders = $derived(applyFolderOrder(folders, folderOrderIds));
  function loadFolder(accountSlot: string | undefined): number {
    const key = folderPreferenceKey(accountSlot);
    if (key === null) return 0;
    try {
      const stored = Number(localStorage.getItem(key));
      return Number.isInteger(stored) && stored > 0 ? stored : 0;
    } catch {
      return 0;
    }
  }
  $effect(() => {
    folderId = loadFolder(slot);
  });
  let foldersLoaded = false;
  let initialFolders: Folder[] | null = null;
  $effect(() => {
    void slot;
    foldersLoaded = false;
    initialFolders = null;
  });
  $effect(() => {
    const list = folders;
    if (initialFolders === null) {
      initialFolders = list;
      if (list.length > 0) foldersLoaded = true;
    } else if (list !== initialFolders || list.length > 0) {
      foldersLoaded = true;
    }
    if (!foldersLoaded || showArchive) return;
    if (activeFolderId !== 0 && !list.some((f) => f.id === activeFolderId)) {
      folderId = 0;
    }
  });
  // The persisted or newly chosen folder may live off the strip's edge: bring
  // its tab into view after the DOM updates (including "Все чаты" when 0).
  $effect(() => {
    const targetFolderId = activeFolderId;
    void folders.length;
    void orderedFolders.length;
    // Badge updates must not undo manual scrolling to browse other folders.
    revealActiveTab(targetFolderId);
  });
  function chooseFolder(id: number) {
    folderId = id;
    showArchive = false;
    const key = folderPreferenceKey(slot);
    if (key === null) return;
    try {
      localStorage.setItem(key, String(id));
    } catch {
      // Not remembered; fine.
    }
  }
  const folder = $derived(folders.find((f) => f.id === activeFolderId) ?? null);
  // Compiling a matcher allocates membership sets. Share them until the folder rules change.
  const folderMatchers = $derived(new Map(folders.map((f) => [f.id, folderMatcher(f)])));
  /** Unread chats per folder, for the tab badges. */
  const folderUnread = $derived.by(() => {
    const badges: Record<number, number> = {};
    if (!folderMatchers.size) return badges;
    for (const id of folderMatchers.keys()) badges[id] = 0;
    const { unreadDialogs } = dialogSummary;
    if (!unreadDialogs.length) return badges;
    for (const d of unreadDialogs) {
      for (const [id, belongs] of folderMatchers) {
        if (belongs(d)) badges[id] += 1;
      }
    }
    return badges;
  });

  // Avoid remeasuring tabs and interrupting a moving pill on unrelated updates.
  const badgeLayout = $derived(folders.map((f) => folderUnread[f.id]).join(","));

  function navigateTabs(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey ||
        event.altKey || event.shiftKey || folderReorderActive || folderHoldId !== null) return;
    const strip = event.currentTarget;
    const vertical = strip.getAttribute("aria-orientation") === "vertical";
    const prev = vertical ? "ArrowUp" : "ArrowLeft";
    const next = vertical ? "ArrowDown" : "ArrowRight";
    if (![prev, next, "Home", "End"].includes(event.key)) return;
    const tabs = [...strip.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
    const index = tabs.findIndex((tab) => tab === event.target);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
      (index + (event.key === next ? 1 : -1) + tabs.length) % tabs.length;
    if (target === index) return;
    tabs[target].focus({ preventScroll: strip === stripEl });
    tabs[target].click();
  }

  /** A vertical mouse wheel scrolls the tab strip sideways. */
  function sideways(strip: HTMLElement) {
    if (strip.getAttribute("aria-orientation") === "vertical") return;
    const onwheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || strip.scrollWidth <= strip.clientWidth || event.deltaX !== 0) return;
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
    };
    strip.addEventListener("wheel", onwheel, { passive: false });
    return () => strip.removeEventListener("wheel", onwheel);
  }

  // --- Tab strip overflow affordances -------------------------------------
  // Which side(s) still have hidden tabs: masks fade those edges and the
  // hover arrows scroll them. Updated from a passive scroll listener plus a
  // single ResizeObserver (tab set or strip width changing re-reads geometry);
  // the observer is disconnected in the attach cleanup.
  let canScrollLeft = $state(false);
  let canScrollRight = $state(false);

  function measureScroll(strip: HTMLElement) {
    const tabs = strip.querySelectorAll<HTMLElement>(".tab");
    const firstTab = tabs[0];
    const lastTab = tabs[tabs.length - 1];
    if (firstTab && lastTab && (firstTab.offsetWidth > 0 || lastTab.offsetWidth > 0)) {
      const firstLeft = firstTab.offsetLeft;
      const lastRight = lastTab.offsetLeft + lastTab.offsetWidth;
      canScrollLeft = strip.scrollLeft > firstLeft + 2;
      canScrollRight = strip.scrollLeft + strip.clientWidth < lastRight - 2;
      return;
    }
    canScrollLeft = strip.scrollLeft > 2;
    canScrollRight = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 2;
  }

  // The attach-phase ResizeObserver only knows the tabs mounted with it; a
  // folder created later (or a badge growth widening the strip) fires no
  // scroll event, so the arrows would stay stale until the first real
  // scroll. Folder changes re-read the geometry once the DOM settles.
  $effect(() => {
    void folders.length;
    void badgeLayout;
    const strip = stripEl;
    if (!strip) return;
    measureScroll(strip);
  });

  const FOLDER_REORDER_HOLD_MS = 3000;
  const FOLDER_REORDER_CHARGE_MS = 450;
  const FOLDER_REORDER_CANCEL_DIST = 6;

  let folderReorderActive = $state(false);
  let folderDragId = $state<number | null>(null);
  let folderDragFromIdx = $state(-1);
  let folderDragTargetIdx = $state(-1);
  let folderHoldChargingId = $state<number | null>(null);

  let folderHoldId: number | null = null;
  let folderHoldPointerId: number | null = null;
  let folderHoldStartX = 0;
  let folderHoldStartY = 0;
  let folderHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let folderChargeTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressFolderDragClick = false;
  let folderSuppressResetTimer: ReturnType<typeof setTimeout> | null = null;
  let folderSuppressCleanup: (() => void) | null = null;
  let cancelFoldersStripDrag: (() => void) | null = null;

  function swallowFolderClick(event: MouseEvent) {
    event.stopImmediatePropagation();
    event.preventDefault();
    suppressFolderDragClick = false;
  }

  function cleanupFolderReorderListeners() {
    if (folderHoldTimer !== null) {
      clearTimeout(folderHoldTimer);
      folderHoldTimer = null;
    }
    if (folderChargeTimer !== null) {
      clearTimeout(folderChargeTimer);
      folderChargeTimer = null;
    }
    window.removeEventListener("pointermove", onFolderPointerMove);
    window.removeEventListener("pointerup", onFolderPointerUp);
    window.removeEventListener("pointercancel", onFolderPointerCancel);
    window.removeEventListener("blur", onFolderWindowBlur);
  }

  function onFolderWindowBlur() {
    cancelFolderReorder();
  }

  function cancelFolderReorder(suppressTrailing = false, waitForRelease = false) {
    cleanupFolderReorderListeners();
    folderHoldId = null;
    folderHoldPointerId = null;
    folderHoldChargingId = null;
    folderReorderActive = false;
    folderDragId = null;
    folderDragFromIdx = -1;
    folderDragTargetIdx = -1;
    if (suppressTrailing) {
      folderSuppressCleanup?.();
      suppressFolderDragClick = true;
      stripEl?.addEventListener("click", swallowFolderClick, { capture: true, once: true });
      const clearSuppression = () => {
        if (folderSuppressResetTimer !== null) {
          clearTimeout(folderSuppressResetTimer);
          folderSuppressResetTimer = null;
        }
        window.removeEventListener("pointerup", scheduleClear, true);
        window.removeEventListener("pointercancel", scheduleClear, true);
        window.removeEventListener("blur", clearSuppression);
        window.removeEventListener("pointerdown", clearSuppression, true);
        suppressFolderDragClick = false;
        stripEl?.removeEventListener("click", swallowFolderClick, { capture: true });
        folderSuppressCleanup = null;
      };
      const scheduleClear = () => {
        if (folderSuppressResetTimer !== null) clearTimeout(folderSuppressResetTimer);
        folderSuppressResetTimer = setTimeout(clearSuppression, 0);
      };
      folderSuppressCleanup = clearSuppression;
      window.addEventListener("pointerup", scheduleClear, true);
      window.addEventListener("pointercancel", scheduleClear, true);
      window.addEventListener("blur", clearSuppression);
      window.addEventListener("pointerdown", clearSuppression, true);
      if (!waitForRelease) scheduleClear();
    }
  }

  function updateFolderDragTarget(clientX: number, clientY: number) {
    const strip = stripEl;
    if (!strip || !folderReorderActive) return;
    const isSideAxis = settings.folderPosition === "side" && !compactSearchOpen;
    const customTabs = [...strip.querySelectorAll<HTMLElement>(".tab[data-folder-id]")].filter(
      (tab) => Number(tab.dataset.folderId) !== 0,
    );
    if (customTabs.length === 0) return;
    const pointerCoord = isSideAxis ? clientY : clientX;
    let bestIdx = folderDragTargetIdx >= 0 ? folderDragTargetIdx : 0;
    let bestDist = Infinity;
    for (let i = 0; i < customTabs.length; i += 1) {
      const rect = customTabs[i].getBoundingClientRect();
      const w = rect.width || Math.max(0, rect.right - rect.left);
      const h = rect.height || Math.max(0, rect.bottom - rect.top);
      if (w <= 0 && h <= 0) continue;
      const center = isSideAxis ? rect.top + h / 2 : rect.left + w / 2;
      const dist = Math.abs(pointerCoord - center);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestDist < Infinity) {
      folderDragTargetIdx = Math.max(0, Math.min(customTabs.length - 1, bestIdx));
    }
  }

  function activateFolderReorder() {
    folderHoldTimer = null;
    folderChargeTimer = null;
    folderHoldChargingId = null;
    if (folderHoldId === null) {
      cancelFolderReorder();
      return;
    }
    const fromIdx = orderedFolders.findIndex((f) => f.id === folderHoldId);
    if (fromIdx < 0) {
      cancelFolderReorder();
      return;
    }
    folderReorderActive = true;
    folderDragId = folderHoldId;
    folderDragFromIdx = fromIdx;
    folderDragTargetIdx = fromIdx;
    cancelFoldersStripDrag?.();
  }

  function onFolderPointerMove(event: PointerEvent) {
    if (folderHoldPointerId === null || event.pointerId !== folderHoldPointerId) return;
    if (!folderReorderActive) {
      if (
        Math.hypot(event.clientX - folderHoldStartX, event.clientY - folderHoldStartY) >
        FOLDER_REORDER_CANCEL_DIST
      ) {
        cancelFolderReorder();
      }
      return;
    }
    event.preventDefault();
    updateFolderDragTarget(event.clientX, event.clientY);
  }

  function onFolderPointerUp(event: PointerEvent) {
    if (folderHoldPointerId === null || event.pointerId !== folderHoldPointerId) return;
    if (!folderReorderActive) {
      cancelFolderReorder();
      return;
    }
    const movedId = folderDragId;
    const fromIdx = folderDragFromIdx;
    const targetIdx = folderDragTargetIdx;
    const currentIds = orderedFolders.map((f) => f.id);
    cancelFolderReorder(true);
    if (movedId !== null && targetIdx >= 0 && targetIdx !== fromIdx) {
      const nextIds = moveFolderInOrder(currentIds, movedId, targetIdx);
      folderOrderIds = nextIds;
      saveFolderOrder(slot, nextIds);
      onreorderfolders?.(nextIds);
    }
  }

  function onFolderPointerCancel(event: PointerEvent) {
    if (folderHoldPointerId === null || event.pointerId !== folderHoldPointerId) return;
    cancelFolderReorder(folderReorderActive);
  }

  function handleFolderTabPointerDown(event: PointerEvent, id: number) {
    if (event.button !== 0 || id === 0) return;
    cancelFolderReorder();
    folderHoldId = id;
    folderHoldPointerId = event.pointerId;
    folderHoldStartX = event.clientX;
    folderHoldStartY = event.clientY;
    window.addEventListener("pointermove", onFolderPointerMove);
    window.addEventListener("pointerup", onFolderPointerUp);
    window.addEventListener("pointercancel", onFolderPointerCancel);
    window.addEventListener("blur", onFolderWindowBlur);
    folderChargeTimer = setTimeout(() => {
      folderChargeTimer = null;
      if (folderHoldId === id && !folderReorderActive) {
        folderHoldChargingId = id;
      }
    }, FOLDER_REORDER_CHARGE_MS);
    folderHoldTimer = setTimeout(activateFolderReorder, FOLDER_REORDER_HOLD_MS);
  }

  $effect(() => {
    void slot;
    void compactSearchOpen;
    untrack(() => {
      if (folderReorderActive || folderHoldId !== null) cancelFolderReorder();
    });
  });

  /** Drag-to-scroll when overflowing from non-active space, or elastic Liquid
   *  Glass pill pull + magnetic tab scrubbing when dragging the active pill or
   *  when the strip does not overflow on the main axis. */
  function foldersDrag(strip: HTMLElement) {
    type DragAnchor = {
      x: number;
      y: number;
      axisPos: number;
      vel: number;
      lastMoveTime: number;
      left: number;
      top: number;
      vertical: boolean;
      mode: "pan" | "scrub";
      lastFolderId: number;
    };
    let anchor: DragAnchor | null = null;
    let moved = false;
    let pointerId: number | null = null;
    let suppressOffsetUntil = 0;
    const swallowClick = (event: MouseEvent) => {
      event.stopImmediatePropagation();
    };
    const releaseCapture = () => {
      if (pointerId === null) return;
      try {
        if (strip.hasPointerCapture?.(pointerId)) strip.releasePointerCapture(pointerId);
      } catch {
        // Synthetic test pointers may not bind capture.
      }
      pointerId = null;
    };
    const findTabAt = (clientX: number, clientY: number, vertical: boolean): HTMLElement | null => {
      const tabs = strip.querySelectorAll<HTMLElement>(".tab[data-folder-id]");
      for (const tab of tabs) {
        const rect = tab.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) continue;
        if (vertical) {
          if (clientY >= rect.top && clientY <= rect.bottom) return tab;
        } else if (clientX >= rect.left && clientX <= rect.right) {
          return tab;
        }
      }
      if (typeof document.elementFromPoint === "function") {
        const hit = document.elementFromPoint(clientX, clientY);
        const tab = hit?.closest<HTMLElement>(".tab[data-folder-id]");
        if (tab && strip.contains(tab)) return tab;
      }
      return null;
    };
    let requireButtons = false;
    const onpointerdown = (event: PointerEvent) => {
      if (folderReorderActive) return;
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      requireButtons = event.buttons !== 0;
      const isSideAxis = settings.folderPosition === "side" && !compactSearchOpen;
      const hasLayout = isSideAxis ? strip.clientHeight > 0 : strip.clientWidth > 0;
      const overflows = isSideAxis
        ? strip.scrollHeight > strip.clientHeight
        : strip.scrollWidth > strip.clientWidth;
      const targetEl = event.target instanceof Element ? event.target : null;
      const startedOnActive = targetEl?.closest(".tab.on") !== null;
      const mode: "pan" | "scrub" =
        startedOnActive || (hasLayout && !overflows) ? "scrub" : "pan";
      const vertical =
        isSideAxis &&
        strip.scrollHeight > strip.clientHeight &&
        strip.scrollWidth <= strip.clientWidth;
      anchor = {
        x: event.clientX,
        y: event.clientY,
        axisPos: isSideAxis ? event.clientY : event.clientX,
        vel: 0,
        lastMoveTime: performance.now(),
        left: strip.scrollLeft,
        top: strip.scrollTop,
        vertical,
        mode,
        lastFolderId: activeFolderId,
      };
      moved = false;
      suppressOffsetUntil = 0;
      pointerId = event.pointerId;
    };
    const onpointermove = (event: PointerEvent) => {
      if (folderReorderActive) {
        if (anchor) resetDrag();
        return;
      }
      if (!anchor || (pointerId !== null && event.pointerId !== pointerId)) return;
      if (requireButtons && event.buttons === 0) {
        resetDrag();
        return;
      }
      if (!moved) {
        if (Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) <= 4) return;
        moved = true;
        if (anchor.mode === "scrub") {
          pillSpring?.setLift(true);
          lensHoveredId = anchor.lastFolderId;
        }
        try {
          strip.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic test events may omit active pointer capture.
        }
      }
      event.preventDefault();
      if (anchor.mode === "scrub") {
        const isSideAxis = settings.folderPosition === "side" && !compactSearchOpen;
        const now = performance.now();
        const dtMs = Math.max(8, now - anchor.lastMoveTime);
        const curAxis = isSideAxis ? event.clientY : event.clientX;
        const instVel = ((curAxis - anchor.axisPos) / dtMs) * 1000;
        anchor.vel = anchor.vel * 0.55 + instVel * 0.45;
        anchor.axisPos = curAxis;
        anchor.lastMoveTime = now;
        const hovered = findTabAt(event.clientX, event.clientY, isSideAxis);
        const hoveredId = hovered ? Number(hovered.dataset.folderId) : Number.NaN;
        lensHoveredId = Number.isFinite(hoveredId) ? hoveredId : null;
        if (Number.isFinite(hoveredId) && hoveredId !== anchor.lastFolderId) {
          anchor.lastFolderId = hoveredId;
          anchor.x = event.clientX;
          anchor.y = event.clientY;
          pillSpring?.clearDragOffset();
          suppressOffsetUntil = performance.now() + 240;
          chooseFolder(hoveredId);
          return;
        }
        const rawDelta = isSideAxis ? event.clientY - anchor.y : event.clientX - anchor.x;
        const tabs = strip.querySelectorAll<HTMLElement>(".tab[data-folder-id]");
        const firstId = tabs.length > 0 ? Number(tabs[0].dataset.folderId) : Number.NaN;
        const lastId = tabs.length > 0 ? Number(tabs[tabs.length - 1].dataset.folderId) : Number.NaN;
        const atEdge =
          (anchor.lastFolderId === firstId && rawDelta < 0) ||
          (anchor.lastFolderId === lastId && rawDelta > 0);
        const dampedDelta = atEdge ? Math.tanh(rawDelta / 45) * 3 : Math.tanh(rawDelta / 60) * 28;
        const stretch = atEdge
          ? 1 + Math.min(0.05, Math.abs(rawDelta) * 0.001)
          : 1 + Math.min(0.22, Math.abs(rawDelta) * 0.004);
        if (performance.now() >= suppressOffsetUntil) {
          pillSpring?.setDragOffset(dampedDelta, stretch);
        }
        return;
      }
      if (anchor.vertical) {
        strip.scrollTop = anchor.top - (event.clientY - anchor.y);
      } else {
        strip.scrollLeft = anchor.left - (event.clientX - anchor.x);
      }
    };
    const resetDrag = () => {
      lensHoveredId = null;
      suppressOffsetUntil = 0;
      if (anchor?.mode === "scrub") {
        pillSpring?.setLift(false);
        pillSpring?.clearDragOffset();
      }
      releaseCapture();
      anchor = null;
      moved = false;
      pointerId = null;
    };
    const onpointerup = (event: PointerEvent) => {
      if (!anchor || (pointerId !== null && event.pointerId !== pointerId)) return;
      if (folderReorderActive) {
        resetDrag();
        return;
      }
      if (moved) {
        const idleMs = Math.max(0, performance.now() - anchor.lastMoveTime);
        const decayedVel = idleMs > 90 ? 0 : anchor.vel * Math.max(0, 1 - idleMs / 90);
        if (anchor.mode === "scrub" && Math.abs(decayedVel) > 180) {
          const isSideAxis = settings.folderPosition === "side" && !compactSearchOpen;
          const stripRect = strip.getBoundingClientRect();
          const projectedLocal = isSideAxis
            ? anchor.axisPos - stripRect.top + strip.scrollTop + decayedVel * 0.11
            : anchor.axisPos - stripRect.left + strip.scrollLeft + decayedVel * 0.11;
          let closestId: number | null = null;
          let bestDist = Infinity;
          for (const tab of strip.querySelectorAll<HTMLElement>(".tab[data-folder-id]")) {
            const c = isSideAxis
              ? tab.offsetTop + tab.offsetHeight * 0.5
              : tab.offsetLeft + tab.offsetWidth * 0.5;
            const d = Math.abs(projectedLocal - c);
            if (d < bestDist) {
              bestDist = d;
              const parsed = Number(tab.dataset.folderId);
              if (Number.isFinite(parsed)) closestId = parsed;
            }
          }
          pillSpring?.setLift(false);
          pillSpring?.clearDragOffset();
          if (closestId !== null && closestId !== activeFolderId) chooseFolder(closestId);
          pillSpring?.throwWithVelocity(decayedVel);
          releaseCapture();
          lensHoveredId = null;
          anchor = null;
          moved = false;
          pointerId = null;
        }
        // The release over a tab replays a click; eat exactly that one (the
        // flag is removed before the next interaction can matter).
        strip.addEventListener("click", swallowClick, { capture: true, once: true });
        setTimeout(() => strip.removeEventListener("click", swallowClick, { capture: true }), 0);
      }
      if (anchor) resetDrag();
    };
    const onpointercancel = (event: PointerEvent) => {
      if (pointerId !== null && event.pointerId !== pointerId) return;
      resetDrag();
    };
    const onlostcapture = () => {
      if (anchor) resetDrag();
    };
    cancelFoldersStripDrag = resetDrag;
    strip.addEventListener("pointerdown", onpointerdown);
    strip.addEventListener("pointermove", onpointermove);
    strip.addEventListener("pointerup", onpointerup);
    window.addEventListener("pointerup", onpointerup);
    strip.addEventListener("pointercancel", onpointercancel);
    window.addEventListener("pointercancel", onpointercancel);
    strip.addEventListener("lostpointercapture", onlostcapture);
    return () => {
      if (cancelFoldersStripDrag === resetDrag) cancelFoldersStripDrag = null;
      resetDrag();
      strip.removeEventListener("pointerdown", onpointerdown);
      strip.removeEventListener("pointermove", onpointermove);
      strip.removeEventListener("pointerup", onpointerup);
      window.removeEventListener("pointerup", onpointerup);
      strip.removeEventListener("pointercancel", onpointercancel);
      window.removeEventListener("pointercancel", onpointercancel);
      strip.removeEventListener("lostpointercapture", onlostcapture);
      strip.removeEventListener("click", swallowClick, { capture: true });
    };
  }

  function observeFolderTabs(observer: ResizeObserver, strip: HTMLElement) {
    $effect(() => {
      void orderedFolders;
      const tabs = [...strip.querySelectorAll<HTMLElement>(".tab")];
      for (const tab of tabs) observer.observe(tab);
      return () => {
        for (const tab of tabs) observer.unobserve(tab);
      };
    });
  }

  function foldersChrome(strip: HTMLElement) {
    let measureRaf = 0;
    const scheduleMeasure = () => {
      if (measureRaf) return;
      measureRaf = requestAnimationFrame(() => {
        measureRaf = 0;
        measureScroll(strip);
        pillSpring?.sync(strip.querySelector<HTMLElement>(".tab.on"), true);
      });
    };
    const onscroll = () => measureScroll(strip);
    strip.addEventListener("scroll", onscroll, { passive: true });
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(strip);
    observeFolderTabs(observer, strip);
    measureScroll(strip);
    return () => {
      if (measureRaf) cancelAnimationFrame(measureRaf);
      strip.removeEventListener("scroll", onscroll);
      observer.disconnect();
    };
  }

  /** Nudge the strip by one "page" of tabs (the arrows are a mouse affordance;
   *  touch and wheel already scroll natively). */
  function scrollFolders(direction: -1 | 1) {
    const strip = stripEl;
    if (!strip) return;
    strip.scrollBy({ left: direction * strip.clientWidth * 0.8, behavior: isUiMotionAllowed() ? "smooth" : "instant" });
  }

  /** Keep the active tab visible by adjusting ONLY stripEl's own scroll offset
   *  (never scrollIntoView, which can shift ancestor panes horizontally). */
  function revealActiveTab(targetFolderId = activeFolderId) {
    const strip = stripEl;
    if (!strip) return;
    const tab =
      strip.querySelector<HTMLElement>(`.tab[data-folder-id="${targetFolderId}"]`) ??
      strip.querySelector<HTMLElement>(".tab.on");
    if (!tab) return;

    const tRect = tab.getBoundingClientRect();
    const sRect = strip.getBoundingClientRect();
    const hasRect = tRect.width > 0 || tRect.height > 0;

    if (settings.folderPosition === "side" && !compactSearchOpen) {
      const viewH = strip.clientHeight;
      const tabTop = hasRect ? tRect.top - sRect.top + strip.scrollTop : tab.offsetTop;
      const tabH = hasRect ? tRect.height : tab.offsetHeight;
      if (viewH <= 0 || tabH <= 0) return;
      const viewTop = strip.scrollTop;
      const viewBottom = viewTop + viewH;
      if (tabTop < viewTop) {
        strip.scrollTop = Math.max(0, tabTop);
      } else if (tabTop + tabH > viewBottom) {
        strip.scrollTop = Math.max(0, tabTop + tabH - viewH);
      }
      return;
    }

    const viewW = strip.clientWidth;
    const tabLeft = hasRect ? tRect.left - sRect.left + strip.scrollLeft : tab.offsetLeft;
    const tabW = hasRect ? tRect.width : tab.offsetWidth;
    if (viewW <= 0 || tabW <= 0) return;
    const viewLeft = strip.scrollLeft;
    const viewRight = viewLeft + viewW;
    if (tabLeft < viewLeft) {
      strip.scrollLeft = Math.max(0, tabLeft);
    } else if (tabLeft + tabW > viewRight) {
      strip.scrollLeft = Math.max(0, tabLeft + tabW - viewW);
    }
    measureScroll(strip);
  }

  let stripEl = $state<HTMLElement>();
  let pillEl = $state<HTMLElement>();
  let lensHoveredId = $state<number | null>(null);
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillFolder: number | null = null;

  $effect(() => {
    const strip = stripEl;
    const pill = pillEl;
    const axis: "x" | "y" =
      settings.folderPosition === "side" && !compactSearchOpen ? "y" : "x";
    if (!strip || !pill) {
      pillSpring = null;
      lastPillFolder = null;
      return;
    }
    const spring = createPillSpring(strip, pill, axis);
    pillSpring = spring;
    lastPillFolder = untrack(() => activeFolderId);

    spring.sync(strip.querySelector<HTMLElement>(".tab.on"), true);

    return () => {
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
    };
  });

  $effect(() => {
    const currentFolder = activeFolderId;
    void folders;
    void orderedFolders;
    void badgeLayout;
    const strip = stripEl;
    const spring = pillSpring;
    if (!strip || !spring) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || pillSpring !== spring) return;
      const immediate = lastPillFolder === currentFolder;
      lastPillFolder = currentFolder;
      spring.sync(strip.querySelector<HTMLElement>(".tab.on"), immediate);
    });
    return () => {
      cancelled = true;
    };
  });

  const activeFolderMatcher = $derived(folderMatchers.get(activeFolderId));
  const folderPinRank = $derived(folder?.pinnedPeers?.length
    ? new Map(folder.pinnedPeers.map((id, i) => [id, i])) : null);

  let manualOrder = $state.raw<number[]>([]);
  const manualOrderRank = $derived.by(() => {
    if (!manualOrder.length) return null;
    const rank = new Map<number, number>();
    for (const id of manualOrder) {
      if (!rank.has(id)) rank.set(id, rank.size);
    }
    return rank;
  });

  $effect(() => {
    manualOrder = loadChatOrder(slot, activeFolderId);
  });

  let cachedSearchGen = 0;
  let cachePending = $state(false);
  let cachedSearchResult = $state.raw<{ query: string; slot: string | undefined; hits: Dialog[] } | null>(null);

  $effect(() => {
    const trimmed = query.trim();
    const searchSlot = slot;
    void searchRetry;
    const gen = ++cachedSearchGen;
    cachedSearchResult = null;
    cachePending = false;
    if (!trimmed || mediaOnly || typeof api?.searchCachedDialogs !== "function") return;
    cachePending = true;
    const timer = setTimeout(() => {
      void api
        .searchCachedDialogs(trimmed, searchSlot, 150)
        .then((hits) => {
          if (gen !== cachedSearchGen || slot !== searchSlot || query.trim() !== trimmed) return;
          cachedSearchResult = { query: trimmed, slot: searchSlot, hits: Array.isArray(hits) ? hits : [] };
        })
        .catch(() => {})
        .finally(() => {
          if (gen === cachedSearchGen) cachePending = false;
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      cachedSearchGen += 1;
    };
  });

  const cachedHits = $derived(
    cachedSearchResult && cachedSearchResult.query === query.trim() && cachedSearchResult.slot === slot
      ? cachedSearchResult.hits : [],
  );
  const archivePeers = $derived(showArchive && messageHits.length ? archivedSearchPeers(dialogs, cachedHits) : null);
  const found = $derived(visibleSearchMessages(messageHits, archivePeers, searchModeration));

  const searchMatch = $derived.by(() => {
    const needle = normalizeListQuery(query);
    if (!needle || mediaOnly) return null;
    const archive = showArchive;
    const filter = searchFilter;
    return (d: Dialog) => (!archive || d.archived) && matchesSearchKind(d.kind, filter) && normalizedDialogTitle(d).includes(needle);
  });
  const localHits = $derived(searchMatch ? dialogs.filter(searchMatch) : null);
  const shown = $derived.by(() => {
    if (localHits && searchMatch) {
      if (!cachedHits.length) return localHits;
      // Index only the bounded cache page. A live row wins even when it no longer matches.
      const extra = new Map<number, Dialog>();
      for (const hit of cachedHits) if (!extra.has(hit.id) && searchMatch(hit)) extra.set(hit.id, hit);
      for (const row of dialogs) {
        extra.delete(row.id);
        if (!extra.size) return localHits;
      }
      return localHits.concat(Array.from(extra.values(), (hit) => cachedSearchRow(hit, searchModeration)));
    }
    if (mediaOnly && normalizeListQuery(query)) return [];
    if (activeFolderMatcher && !showArchive) {
      // #016: Inside a folder, ALWAYS use the folder's own pinnedPeers order (never
      // global localPinOrder or global dialog.pinned), and apply manualOrder only to
      // the remaining non-folder-pinned rows so global pins never outrank folder pins.
      const pinRank = folderPinRank;
      const orderRank = manualOrderRank;
      const matches = activeFolderMatcher;
      const pinned: Dialog[] = [];
      const untracked: Dialog[] = [];
      const tracked: Dialog[] = [];
      for (const d of dialogs) {
        if (!matches(d)) continue;
        if (pinRank?.has(d.id)) pinned.push(d);
        else if (orderRank?.has(d.id)) tracked.push(d);
        else untracked.push(d);
      }
      if (pinRank && pinned.length > 1) {
        pinned.sort((a, b) => (pinRank.get(a.id) ?? 0) - (pinRank.get(b.id) ?? 0));
      }
      if (orderRank && tracked.length > 1) {
        tracked.sort((a, b) => (orderRank.get(a.id) ?? 0) - (orderRank.get(b.id) ?? 0));
      }
      if (!pinned.length && !tracked.length) return untracked;
      return [...pinned, ...untracked, ...tracked];
    }
    const archive = showArchive;
    const orderRank = !archive ? manualOrderRank : null;
    if (archivedCount === 0 && !orderRank) {
      return archive ? [] : dialogs;
    }
    if (!orderRank) {
      return dialogs.filter((dialog) => dialog.archived === archive);
    }
    const pinnedRows: Dialog[] = [];
    const untracked: Dialog[] = [];
    const tracked: Dialog[] = [];
    const checkArchived = archivedCount > 0;
    for (const row of dialogs) {
      if (checkArchived && row.archived !== archive) continue;
      if (row.pinned) pinnedRows.push(row);
      else if (orderRank.has(row.id)) tracked.push(row);
      else untracked.push(row);
    }
    if (tracked.length > 1) {
      tracked.sort((a, b) => (orderRank.get(a.id) ?? 0) - (orderRank.get(b.id) ?? 0));
    }
    return [...pinnedRows, ...untracked, ...tracked];
  });

  const hasFolders = $derived(folders.length > 0 && !query.trim() && !showArchive);
  const pinFolder = $derived(hasFolders ? folder : null);
  const isSide = $derived(settings.folderPosition === "side");
  const renderSide = $derived(isSide && !compactSearchOpen);

  // --- Press-and-hold drag-to-reorder chats -------------------------------
  const DRAG_HOLD_MS = 260;
  const DRAG_CANCEL_DIST = 6;
  const AUTO_SCROLL_EDGE = 44;

  let listStageEl = $state<HTMLElement>();
  let dragActive = $state(false);
  let dragDialog = $state<Dialog | null>(null);
  let dragFromIndex = $state(-1);
  let dragTargetIndex = $state(-1);
  let dragGhostY = $state(0);
  let dragScrollTop = $state(0);
  let suppressDragClick = false;
  let suppressDragContextMenu = false;

  type PendingChatDrag = {
    dialog: Dialog;
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    grabOffsetY: number;
  };
  let pendingDrag: PendingChatDrag | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let autoScrollRaf = 0;
  let activeScrollViewport: HTMLElement | null = null;
  let suppressResetTimer: ReturnType<typeof setTimeout> | null = null;
  let dragSuppressCleanup: (() => void) | null = null;

  function clearDragSuppressionListeners() {
    dragSuppressCleanup?.();
    dragSuppressCleanup = null;
    if (suppressResetTimer !== null) {
      clearTimeout(suppressResetTimer);
      suppressResetTimer = null;
    }
  }

  function getDragViewport(): HTMLElement | null {
    return listStageEl?.querySelector<HTMLElement>(".viewport") ?? null;
  }

  function updateDragPosition(clientY: number) {
    if (!dragActive || !pendingDrag || !listStageEl) return;
    const stageRect = listStageEl.getBoundingClientRect();
    const viewport = getDragViewport();
    const viewportRect = viewport?.getBoundingClientRect() ?? stageRect;
    const scrollTop = viewport?.scrollTop ?? 0;
    dragScrollTop = scrollTop;
    const rawGhostY = clientY - stageRect.top - pendingDrag.grabOffsetY;
    const maxGhostY =
      stageRect.height > rowHeight ? stageRect.height - rowHeight : Number.POSITIVE_INFINITY;
    dragGhostY = Math.max(0, Math.min(maxGhostY, rawGhostY));

    const contentCenterY =
      clientY - viewportRect.top + scrollTop - pendingDrag.grabOffsetY + rowHeight / 2;
    dragTargetIndex = Math.max(
      0,
      Math.min(shown.length - 1, Math.floor(contentCenterY / rowHeight)),
    );
  }

  function onDragViewportScroll() {
    if (!dragActive || !pendingDrag) return;
    updateDragPosition(pendingDrag.lastY);
  }

  function stepAutoScroll() {
    autoScrollRaf = 0;
    if (!dragActive || !pendingDrag) return;
    const viewport = getDragViewport();
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    if (rect.height <= rowHeight) return;
    const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (maxScroll <= 0) return;

    let speed = 0;
    const distTop = pendingDrag.lastY - rect.top;
    const distBottom = rect.bottom - pendingDrag.lastY;
    if (distTop < AUTO_SCROLL_EDGE && viewport.scrollTop > 0) {
      speed = -Math.max(
        2,
        Math.ceil(((AUTO_SCROLL_EDGE - Math.max(0, distTop)) / AUTO_SCROLL_EDGE) * 10),
      );
    } else if (distBottom < AUTO_SCROLL_EDGE && viewport.scrollTop < maxScroll) {
      speed = Math.max(
        2,
        Math.ceil(((AUTO_SCROLL_EDGE - Math.max(0, distBottom)) / AUTO_SCROLL_EDGE) * 10),
      );
    }
    if (speed !== 0) {
      viewport.scrollTop = Math.max(0, Math.min(maxScroll, viewport.scrollTop + speed));
      updateDragPosition(pendingDrag.lastY);
      autoScrollRaf = requestAnimationFrame(stepAutoScroll);
    }
  }

  function ensureAutoScroll() {
    if (autoScrollRaf !== 0 || !dragActive || !pendingDrag) return;
    const viewport = getDragViewport();
    if (!viewport) return;
    const rect = viewport.getBoundingClientRect();
    if (rect.height <= rowHeight) return;
    const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (maxScroll <= 0) return;
    const nearTop = pendingDrag.lastY - rect.top < AUTO_SCROLL_EDGE && viewport.scrollTop > 0;
    const nearBottom =
      rect.bottom - pendingDrag.lastY < AUTO_SCROLL_EDGE && viewport.scrollTop < maxScroll;
    if (nearTop || nearBottom) {
      autoScrollRaf = requestAnimationFrame(stepAutoScroll);
    }
  }

  function cleanupChatDragResources() {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (autoScrollRaf !== 0) {
      cancelAnimationFrame(autoScrollRaf);
      autoScrollRaf = 0;
    }
    if (activeScrollViewport) {
      activeScrollViewport.removeEventListener("scroll", onDragViewportScroll);
      activeScrollViewport = null;
    }
    if (pendingDrag) {
      try {
        if (listStageEl?.hasPointerCapture?.(pendingDrag.pointerId)) {
          listStageEl.releasePointerCapture(pendingDrag.pointerId);
        }
      } catch {
        // Synthetic test events may omit pointer capture.
      }
    }
    window.removeEventListener("pointermove", onDragPointerMove);
    window.removeEventListener("pointerup", onDragPointerUp);
    window.removeEventListener("pointercancel", onDragPointerCancel);
    window.removeEventListener("blur", onChatWindowBlur);
  }

  function onChatWindowBlur() {
    finishChatDrag(dragActive);
  }

  function finishChatDrag(suppressTrailing: boolean, waitForPointerRelease = false) {
    cleanupChatDragResources();
    dragActive = false;
    dragDialog = null;
    dragFromIndex = -1;
    dragTargetIndex = -1;
    dragGhostY = 0;
    dragScrollTop = 0;
    pendingDrag = null;
    if (suppressTrailing) {
      clearDragSuppressionListeners();
      suppressDragClick = true;
      suppressDragContextMenu = true;
      const clearSuppression = () => {
        clearDragSuppressionListeners();
        suppressDragClick = false;
        suppressDragContextMenu = false;
      };
      if (waitForPointerRelease) {
        const onRelease = () => {
          clearDragSuppressionListeners();
          suppressResetTimer = setTimeout(clearSuppression, 0);
        };
        window.addEventListener("pointerup", onRelease, true);
        window.addEventListener("pointercancel", onRelease, true);
        dragSuppressCleanup = () => {
          window.removeEventListener("pointerup", onRelease, true);
          window.removeEventListener("pointercancel", onRelease, true);
        };
        // Safety fallback if pointerup never arrives (e.g. window blur).
        suppressResetTimer = setTimeout(clearSuppression, 4000);
      } else {
        suppressResetTimer = setTimeout(clearSuppression, 0);
      }
    }
  }

  function cancelChatDrag() {
    finishChatDrag(dragActive, dragActive);
  }

  function activateChatDrag() {
    holdTimer = null;
    if (!pendingDrag || query.trim() || showArchive || shown.length <= 1) {
      cancelChatDrag();
      return;
    }
    const fromIdx = shown.findIndex((d) => d.id === pendingDrag!.dialog.id);
    if (fromIdx === -1) {
      cancelChatDrag();
      return;
    }
    dragActive = true;
    dragDialog = pendingDrag.dialog;
    dragFromIndex = fromIdx;
    dragTargetIndex = fromIdx;
    try {
      listStageEl?.setPointerCapture?.(pendingDrag.pointerId);
    } catch {
      // Synthetic test events may omit pointer capture.
    }
    const viewport = getDragViewport();
    if (viewport) {
      activeScrollViewport = viewport;
      viewport.addEventListener("scroll", onDragViewportScroll, { passive: true });
    }
    updateDragPosition(pendingDrag.lastY);
    ensureAutoScroll();
  }

  function onDragPointerMove(event: PointerEvent) {
    if (!pendingDrag || event.pointerId !== pendingDrag.pointerId) return;
    pendingDrag.lastX = event.clientX;
    pendingDrag.lastY = event.clientY;
    if (!dragActive) {
      if (
        Math.hypot(event.clientX - pendingDrag.startX, event.clientY - pendingDrag.startY) >
        DRAG_CANCEL_DIST
      ) {
        cancelChatDrag();
      }
      return;
    }
    event.preventDefault();
    updateDragPosition(event.clientY);
    ensureAutoScroll();
  }

  function onDragPointerUp(event: PointerEvent) {
    if (!pendingDrag || event.pointerId !== pendingDrag.pointerId) return;
    if (!dragActive) {
      cancelChatDrag();
      return;
    }
    const movedId = dragDialog?.id;
    const targetIdx = dragTargetIndex;
    const currentIds = shown.map((d) => d.id);
    const currentFromIdx = movedId !== undefined ? currentIds.indexOf(movedId) : -1;
    finishChatDrag(true);
    if (movedId !== undefined && targetIdx >= 0 && currentFromIdx !== -1 && targetIdx !== currentFromIdx) {
      const nextOrder = moveChatInOrder(currentIds, movedId, targetIdx);
      manualOrder = nextOrder;
      saveChatOrder(slot, activeFolderId, nextOrder);
    }
  }

  function onDragPointerCancel(event: PointerEvent) {
    if (!pendingDrag || event.pointerId !== pendingDrag.pointerId) return;
    finishChatDrag(dragActive, false);
  }

  function handleRowPointerDown(event: PointerEvent, dialog: Dialog) {
    if (event.button !== 0) return;
    if (query.trim() || showArchive || shown.length <= 1) return;
    cancelChatDrag();
    const btnRect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const offset = btnRect.height > 0 ? event.clientY - btnRect.top : rowHeight / 2;
    pendingDrag = {
      dialog,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      grabOffsetY: Math.max(0, Math.min(rowHeight, offset)),
    };
    window.addEventListener("pointermove", onDragPointerMove);
    window.addEventListener("pointerup", onDragPointerUp);
    window.addEventListener("pointercancel", onDragPointerCancel);
    window.addEventListener("blur", onChatWindowBlur);
    holdTimer = setTimeout(activateChatDrag, DRAG_HOLD_MS);
  }

  $effect(() => {
    void slot;
    void activeFolderId;
    void showArchive;
    void query.trim();
    untrack(() => {
      if (dragActive || pendingDrag) cancelChatDrag();
    });
  });

  const dragIndices = $derived.by(() => {
    if (!dragActive || !dragDialog) return null;
    const indices = new Map<number, number>();
    const rows = shown;
    for (let i = 0; i < rows.length; i++) indices.set(rows[i].id, i);
    return indices;
  });

  $effect(() => {
    const stage = listStageEl;
    const indexById = dragIndices;
    if (!stage) return;
    if (!indexById) {
      for (const row of stage.querySelectorAll<HTMLElement>(".row")) {
        row.style.transform = "";
        row.style.transition = "";
      }
      return;
    }
    const fromIdx = dragFromIndex;
    const targetIdx = dragTargetIndex;
    const height = rowHeight;
    void dragScrollTop;
    for (const row of stage.querySelectorAll<HTMLElement>(".row")) {
      const btn = row.querySelector<HTMLElement>(".dialog[data-dialog-id]");
      const id = btn ? Number(btn.dataset.dialogId) : Number.NaN;
      const idx = indexById.get(id);
      let shift = 0;
      if (idx !== undefined && idx !== fromIdx) {
        if (targetIdx > fromIdx && idx > fromIdx && idx <= targetIdx) {
          shift = -height;
        } else if (targetIdx < fromIdx && idx >= targetIdx && idx < fromIdx) {
          shift = height;
        }
      }
      row.style.transition = "transform 180ms cubic-bezier(0.22, 1, 0.36, 1)";
      row.style.transform = shift === 0 ? "" : `translate3d(0, ${shift}px, 0)`;
    }
  });

  onDestroy(() => {
    cancelHeaderHold();
    cancelChatDrag();
    cancelFolderReorder();
    clearDragSuppressionListeners();
    suppressDragClick = false;
    suppressDragContextMenu = false;
    folderSuppressCleanup?.();
    if (folderSuppressResetTimer !== null) {
      clearTimeout(folderSuppressResetTimer);
      folderSuppressResetTimer = null;
    }
  });

  function openCompactFolderMenu(event: MouseEvent) {
    const items: MenuItem[] = [
      {
        label: "Все чаты",
        icon: activeFolderId === 0 ? "check" : "chat",
        shortcut: orderedFolders.length ? "Ctrl+1" : undefined,
        action: () => chooseFolder(0),
      },
      ...orderedFolders.map((f, index) => ({
        label: masked ? `Папка ${index + 1}` :
          folderUnread[f.id] > 0
            ? `${sanitizeDisplayLabel(f.title)} (${formatCount(folderUnread[f.id])})`
            : sanitizeDisplayLabel(f.title),
        icon: f.id === activeFolderId ? "check" : masked ? "folder" : folderIcon(f) ?? "folder",
        shortcut: index < 8 ? `Ctrl+${index + 2}` : undefined,
        action: () => chooseFolder(f.id),
      })),
    ];
    if (onmanagefolders) items.push({
      label: "Управление папками",
      icon: "settings",
      separator: true,
      action: onmanagefolders,
    });
    openMenu(event, items, null);
  }

  function onMorePointerDown(event: PointerEvent) {
    holdFired = false;
    startHeaderHold(event);
  }

  function openHeaderMenu(event: MouseEvent) {
    const items: Array<{ label: string; icon: string; action: () => void }> = [];
    if (onquickToggleGhost) {
      items.push({
        label: ghostModeActive ? "Выключить Ghost Мод" : "Ghost Мод",
        icon: "ghost",
        action: () => onquickToggleGhost?.(),
      });
    }
    if (settings.localChannelsBarButton && onopenlocalchannels) {
      items.push({
        label:
          localChannelsUnread > 0
            ? `Локальные каналы (${formatCount(localChannelsUnread)})`
            : "Локальные каналы",
        icon: "broadcast",
        action: () => onopenlocalchannels?.(),
      });
    }
    if (archivedCount > 0 && !showArchive) {
      items.push({
        label: `Архив (${formatCount(archivedCount)})`,
        icon: "archive",
        action: () => setArchive(true),
      });
    }
    if (onmanagefolders) {
      items.push({
        label: "Управление папками",
        icon: "folder",
        action: () => onmanagefolders?.(),
      });
    }
    if (items.length > 0) openMenu(event, items, null);
  }

  function onHeaderMoreClick(event: MouseEvent) {
    if (event.detail > 0 && holdFired) {
      holdFired = false;
      return;
    }
    openHeaderMenu(event);
  }

  $effect(() => {
    visibleDialogs = shown;
    onvisiblechange?.(shown);
  });

  const people = $derived.by(() => {
    if (!remotePeople.length || mediaOnly || showArchive) return [];
    const displayed = new Set(shown.slice(0, localResultsLimit).map((dialog) => dialog.id));
    return remotePeople.filter((peer) => {
      if (!matchesSearchKind(peer.kind) || displayed.has(peer.id)) return false;
      displayed.add(peer.id);
      return true;
    });
  });

  const searchStatus = $derived.by<SearchState>(() => {
    const needle = query.trim();
    if (needle.length === 0) return "idle";
    if (remoteSearch === "loading" || remoteSearch === "error") return remoteSearch;
    if (shown.length || people.length || found.length) return "results";
    return peoplePending || cachePending ? "loading" : "empty";
  });

  function retrySearch() {
    const needle = query.trim();
    if (remoteQueryReady || (needle.length > 0 && mediaOnly)) {
      searchRetry += 1;
    }
  }

  function chatsWord(count: number): string {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return "чатов";
    if (ones === 1) return "чат";
    if (ones >= 2 && ones <= 4) return "чата";
    return "чатов";
  }

  let owedState = $state(loadOwedState(""));
  $effect(() => {
    owedState = loadOwedState(slot ?? "");
  });

  function compactDialogAriaLabel(dialog: Dialog, owed: OwedStatus | null): string {
    const base = masked ? mask.label(dialog.id) : dialogTitle(dialog);
    const parts = [base];
    if (dialog.unread > 0) parts.push(`непрочитанных ${dialog.unread}`);
    else if (dialog.unreadMark) parts.push("не прочитан");
    if (dialog.unreadReactions > 0) parts.push("новые реакции");
    if (dialog.muted) parts.push("без звука");
    if (!masked && owed) parts.push(`ждёт ответа: ${owed.label}`);
    return parts.join(", ");
  }

  function owedStatusFor(dialog: Dialog): OwedStatus | null {
    if (!settings.showOwedRings || masked) return null;
    const viewedWatermark = Math.max(
      locallyViewedByPeer[dialog.id] ?? 0,
      owedState.locallyViewed[String(dialog.id)] ?? 0,
    );
    return computeOwedStatus(dialog, owedState, now * 1000, {
      streamerMode: masked,
      locallyViewed: Boolean(
        effectiveSlotPrivacy?.ghostRead && !canReadUnderGhost(slot ?? "", dialog.id) &&
        viewedWatermark > 0 && viewedWatermark >= dialog.lastId,
      ),
    });
  }

  function menuFor(event: MouseEvent, dialog: Dialog) {
    const capturedSlot = slot;
    const capturedGhostEpoch = ghostSlotEpoch;
    const capturedFolderId = activeFolderId;
    const capturedFolder = pinFolder;
    const pinnedInScope = capturedFolder
      ? (capturedFolder.pinnedPeers?.includes(dialog.id) ?? false)
      : dialog.pinned;
    const inQuickDock = quickChatIds.includes(dialog.id);
    const navigation: MenuItem[] = [
      { label: "Открыть", icon: "open", action: () => onopen(dialog) },
      ...(onopensplit
        ? [{ label: "Открыть чат рядом", icon: "layers" as const, action: () => onopensplit(dialog) }]
        : []),
      ...(ontogglequickchat
        ? [
            {
              label: inQuickDock ? "Убрать из быстрой панели" : "В быструю панель",
              icon: inQuickDock ? ("unpin" as const) : ("pin" as const),
              action: () => ontogglequickchat(dialog),
            },
          ]
        : []),
    ];
    // When titles are hidden the destination can't be confirmed safely.
    if (masked) {
      openMenu(event, navigation);
      return;
    }
    openMenu(event, [
      ...navigation,
      ...(!capturedFolder || onpinfolder
        ? [
            {
              // #015: Folder view pins/unpins inside that folder instead of mutating global account pins.
              label: capturedFolder
                ? pinnedInScope
                  ? "Открепить из папки"
                  : "Закрепить в папке"
                : pinnedInScope
                  ? "Открепить"
                  : "Закрепить",
              icon: pinnedInScope ? ("unpin" as const) : ("pin" as const),
              action: () =>
                capturedFolder && onpinfolder
                  ? onpinfolder(capturedFolder.id, dialog, !pinnedInScope)
                  : onpin(dialog),
            },
          ]
        : []),
      dialog.unread > 0 || dialog.unreadMark
        ? { label: "Отметить как прочитанное", icon: "read", action: () => onmarkread(dialog) }
        : { label: "Отметить как непрочитанное", icon: "unread", action: () => onunread(dialog) },
      {
        label: dialog.archived ? "Из архива" : "В архив",
        icon: dialog.archived ? "unarchive" : "archive",
        action: () => onarchive(dialog),
      },
      ...(dialog.kind === "saved"
        ? []
        : [
            {
              label: dialog.muted ? "Включить уведомления" : "Выключить уведомления",
              icon: dialog.muted ? "bell" : "bell-off",
              action: () => onmute(dialog),
            },
          ]),
      ...(settings.showOwedRings && !masked && dialog.kind === "user" && !dialog.bot
        ? (() => {
            const owedNow = owedStatusFor(dialog);
            const ignored = owedState.ignored.includes(dialog.id);
            const extra: Array<{ label: string; icon: string; action: () => void }> = [];
            if (owedNow) {
              extra.push(
                {
                  label: "Ответ не нужен",
                  icon: "check-circle",
                  action: () => {
                    owedState = dismissOwedPeer(capturedSlot ?? "", dialog.id, dialog.lastId);
                  },
                },
                {
                  label: "Отложить напоминание (2 ч)",
                  icon: "clock",
                  action: () => {
                    owedState = snoozeOwedPeer(capturedSlot ?? "", dialog.id, 2 * 3600 * 1000);
                  },
                },
              );
            }
            extra.push({
              label: ignored ? "Отслеживать ответы" : "Не отслеживать ответы",
              icon: ignored ? "bell" : "bell-off",
              action: () => {
                owedState = toggleIgnoreOwedPeer(capturedSlot ?? "", dialog.id);
              },
            });
            return extra;
          })()
        : []),
      {
        // ghost_exceptions = chats where read receipts are ALLOWED even when
        // the global ghost_read switch is on. So "allow here" = add exception.
        label: ghostLoadFailed
          ? "Исключения прочтения (ошибка загрузки)"
          : ghostExcepted.has(dialog.id)
            ? "Не отправлять прочтение здесь"
            : "Отправлять прочтения здесь",
        icon: "read",
        disabled: ghostLoadFailed,
        action: () => {
          if (ghostLoadFailed || slot !== capturedSlot || capturedGhostEpoch !== ghostSlotEpoch) return;
          const peerId = dialog.id;
          const prev = ghostExcepted.has(peerId);
          const next = !prev;
          const setVisible = (enabled: boolean) => {
            const updated = new Set(ghostExcepted);
            if (enabled) updated.add(peerId);
            else updated.delete(peerId);
            ghostExcepted = updated;
          };
          setVisible(next);
          ghostTouched.add(peerId);
          // Revoke immediately. Only the final acknowledged write can allow reads.
          ghostReadList?.set(peerId, false);
          ghostDesired.set(peerId, next);
          if (ghostInFlight.has(peerId)) return;
          const runEpoch = ghostSlotEpoch;
          const runToken = Symbol("ghost");
          ghostInFlight.set(peerId, runToken);
          void (async () => {
            let confirmed = prev;
            try {
              while (ghostSlotEpoch === runEpoch && slot === capturedSlot && ghostDesired.has(peerId)) {
                const target = ghostDesired.get(peerId)!;
                ghostDesired.delete(peerId);
                try {
                  await api.ghostException(peerId, target, capturedSlot);
                  confirmed = target;
                } catch {
                  if (ghostSlotEpoch !== runEpoch || slot !== capturedSlot) return;
                  if (!ghostDesired.has(peerId)) setVisible(confirmed);
                }
              }
            } finally {
              if (ghostInFlight.get(peerId) === runToken) {
                ghostInFlight.delete(peerId);
                if (ghostSlotEpoch === runEpoch && slot === capturedSlot) ghostReadList?.set(peerId, confirmed);
              }
            }
          })();
        },
      },
      {
        // ghost_typing_exceptions = chats where the typing notice is still
        // SENT even when the global ghost_typing switch is on. So "show
        // here" = add exception, mirroring the read-receipt toggle above.
        label: ghostTypingLoadFailed
          ? "Исключения печатания (ошибка загрузки)"
          : ghostTypingExcepted.has(dialog.id)
            ? "Не показывать печатание здесь"
            : "Показывать печатание здесь",
        icon: "edit",
        disabled: ghostTypingLoadFailed,
        action: () => {
          if (ghostTypingLoadFailed || slot !== capturedSlot || capturedGhostEpoch !== ghostSlotEpoch) return;
          const peerId = dialog.id;
          const prev = ghostTypingExcepted.has(peerId);
          const next = !prev;
          const setVisible = (enabled: boolean) => {
            const updated = new Set(ghostTypingExcepted);
            if (enabled) updated.add(peerId);
            else updated.delete(peerId);
            ghostTypingExcepted = updated;
          };
          setVisible(next);
          ghostTypingTouched.add(peerId);
          ghostTypingDesired.set(peerId, next);
          if (ghostTypingInFlight.has(peerId)) return;
          const runEpoch = ghostSlotEpoch;
          const runToken = Symbol("ghostTyping");
          ghostTypingInFlight.set(peerId, runToken);
          void (async () => {
            let confirmed = prev;
            try {
              while (
                ghostSlotEpoch === runEpoch &&
                slot === capturedSlot &&
                ghostTypingDesired.has(peerId)
              ) {
                const target = ghostTypingDesired.get(peerId)!;
                ghostTypingDesired.delete(peerId);
                try {
                  await api.ghostTypingException(peerId, target, capturedSlot);
                  confirmed = target;
                } catch {
                  if (ghostSlotEpoch !== runEpoch || slot !== capturedSlot) return;
                  if (!ghostTypingDesired.has(peerId)) setVisible(confirmed);
                }
              }
            } finally {
              if (ghostTypingInFlight.get(peerId) === runToken) ghostTypingInFlight.delete(peerId);
            }
          })();
        },
      },
      {
        label: spoilerRequested(dialog.id)
          ? "Показать превью чата"
          : "Скрыть превью спойлером",
        icon: "spoiler",
        action: () => ontoggleSpoilerChat?.(dialog.id, !spoilerRequested(dialog.id)),
      },
      { label: "Информация", icon: "info", action: () => oninfo(dialog) },
      ...(manualOrder.length > 0 && !showArchive && !query.trim()
        ? [
            {
              label: "Сбросить порядок чатов",
              icon: "refresh",
              action: () => {
                clearChatOrder(capturedSlot, capturedFolderId);
                if (capturedFolderId === activeFolderId) manualOrder = [];
              },
            },
          ]
        : []),
      {
        label: "Очистить мои сообщения",
        icon: "clear",
        action: () => onclean?.(dialog),
      },
      ...(dialog.kind === "channel"
        ? []
        : [
            {
              label: "Очистить историю",
              icon: "clear",
              danger: true,
              action: () => onclear(dialog),
            },
          ]),
      {
        label:
          dialog.kind === "group"
            ? "Покинуть группу"
            : dialog.kind === "channel"
              ? "Покинуть канал"
              : "Удалить чат",
        icon: dialog.kind === "user" || dialog.kind === "saved" ? "delete" : "leave",
        danger: true,
        action: () => ondelete(dialog),
      },
    ]);
  }
</script>

{#snippet unreadReactionBadge(onAvatar = false)}
  <span class="reaction-badge" class:on-avatar={onAvatar} role="img" aria-label="Новые реакции" title="Новые реакции">
    <Icon name="reaction-unread" size={onAvatar ? 14 : 16} strokeWidth={2.05} tone="solid" animate={false} />
  </span>
{/snippet}

{#snippet folderGlyph(folder: Folder, size: number)}
  {@const name = masked ? "folder" : folderIcon(folder)}
  {#if name}
    <Icon {name} {size} tone="solid" />
  {:else}
    {folder.emoticon}
  {/if}
{/snippet}

{#snippet folderTabs(side: boolean)}
  <div
    class="folders" class:side class:top={!side}
    role="tablist" tabindex="-1"
    aria-orientation={side ? "vertical" : "horizontal"}
    aria-label="Папки чатов" onkeydown={navigateTabs}
    bind:this={stripEl}
    {@attach sideways}
    {@attach foldersDrag}
    {@attach foldersChrome}
  >
    <div
      class="folder-pill" class:side
      bind:this={pillEl}
      aria-hidden="true"
    ></div>
    <button
      type="button"
      class="tab"
      role="tab"
      data-folder-id={0}
      aria-selected={activeFolderId === 0}
      tabindex={activeFolderId === 0 ? 0 : -1}
      class:on={activeFolderId === 0}
      class:lens-hovered={lensHoveredId === 0}
      title={side ? "Все чаты" : undefined}
      use:squish={{ scale: 0.96 }}
      use:glassShine
      onclick={() => chooseFolder(0)}
    >
      {#if side}
        <span class="tab-ico" aria-hidden="true">
          <Icon name="chat" size={18} strokeWidth={1.8} />
        </span>
      {/if}
      <span class="tab-label">Все чаты</span>
    </button>
    {#each orderedFolders as f, idx (f.id)}
      {@const label = masked ? `Папка ${idx + 1}` : sanitizeDisplayLabel(f.title)}
      <button
        type="button"
        class="tab"
        role="tab"
        data-folder-id={f.id}
        aria-selected={activeFolderId === f.id}
        tabindex={activeFolderId === f.id ? 0 : -1}
        class:on={activeFolderId === f.id}
        class:lens-hovered={lensHoveredId === f.id}
        class:folder-hold-charging={folderHoldChargingId === f.id}
        class:folder-dragging={folderReorderActive && folderDragId === f.id}
        class:folder-drop-before={folderReorderActive && folderDragTargetIdx !== folderDragFromIdx && idx === folderDragTargetIdx && folderDragTargetIdx < folderDragFromIdx}
        class:folder-drop-after={folderReorderActive && folderDragTargetIdx !== folderDragFromIdx && idx === folderDragTargetIdx && folderDragTargetIdx > folderDragFromIdx}
        title={label}
        use:squish={{ scale: 0.96 }}
        use:glassShine
        onpointerdown={(event) => handleFolderTabPointerDown(event, f.id)}
        onclick={() => {
          if (suppressFolderDragClick) {
            suppressFolderDragClick = false;
            return;
          }
          chooseFolder(f.id);
        }}
      >
        <span class={side ? "tab-ico" : "tab-ico-inline"} aria-hidden="true">
          {@render folderGlyph(f, side ? 18 : 15)}
        </span>
        <span class="tab-label">{label}</span>{#if folderUnread[f.id] > 0}<span class="tab-badge">{formatCount(folderUnread[f.id])}</span>{/if}
      </button>
    {/each}
  </div>
{/snippet}

{#snippet draftMark()}
  <span class="draft"><Icon name="edit" size={13} tone="solid" />Черновик:</span>
{/snippet}

{#snippet dialogRow(dialog: Dialog)}
  {@const active = dialog.id === activeId}
  {@const avatarOnly = compact && !compactSearchOpen}
  {@const owed = owedStatusFor(dialog)}
  <button
    type="button"
    class="dialog"
    class:active
    class:drag-origin={dragActive && dragDialog?.id === dialog.id}
    data-dialog-id={dialog.id}
    use:selectedTargetWarmup={{ slot, peerId: dialog.id, enabled: !masked }}
    aria-current={active ? "true" : undefined}
    aria-label={avatarOnly ? compactDialogAriaLabel(dialog, owed) : undefined}
    title={masked ? undefined : avatarOnly ? dialogTitle(dialog) : owed ? `Ждёт ответа: ${owed.label}` : undefined}
    onpointerdown={(event) => handleRowPointerDown(event, dialog)}
    onclick={() => {
      if (suppressDragClick) {
        suppressDragClick = false;
        return;
      }
      onopen(dialog);
      if (compactSearchOpen) closeCompactSearch(false);
    }}
    oncontextmenu={(event) => {
      if (dragActive || suppressDragContextMenu) {
        event.preventDefault();
        return;
      }
      menuFor(event, dialog);
    }}
  >
    <span class="ava" class:has-owed={Boolean(owed)} aria-hidden={avatarOnly ? "true" : undefined}>
      {#if owed}
        {@const circ = 2 * Math.PI * 22.5}
        <svg class="owed-ring" viewBox="0 0 48 48" aria-hidden="true">
          <circle class="owed-ring-track" cx="24" cy="24" r="22.5" />
          <circle
            class="owed-ring-arc"
            cx="24"
            cy="24"
            r="22.5"
            stroke={owed.stroke}
            stroke-dasharray={`${(owed.ratio * circ).toFixed(1)} ${circ.toFixed(1)}`}
          />
        </svg>
      {/if}
      {#if masked && avatarOnly}
        {@const number = mask.label(dialog.id).split(" ").at(-1) ?? ""}
        <span class="anonymous-number" aria-hidden="true" style:font-size="{Math.min(16, avatarSize / (number.length * 0.74 + 0.8))}px">{number}</span>
      {:else}
      <Avatar
        peerId={dialog.id}
        photoId={dialog.photoId}
        title={dialogTitle(dialog)}
        saved={dialog.kind === "saved"}
        size={avatarSize}
        {slot}
      />
      {/if}
      {#if owed && !(avatarOnly && dialog.unreadReactions > 0)}
        <span class="owed-pill owed-{owed.tier}" title={`Ждёт ответа: ${owed.label}`}>{owed.label}</span>
      {/if}
      {#if !masked && isOnline(dialog.presence, now)}<span class="online"></span>{/if}
      {#if avatarOnly && (dialog.unread > 0 || dialog.unreadMark)}
        {#if dialog.unread > 0}
          <span class="unread badge" class:quiet={dialog.muted}>{dialog.unread > 99 ? "99+" : dialog.unread}</span>
        {:else}
          <span class="unread badge unread-dot" class:quiet={dialog.muted} aria-label="Не прочитано"></span>
        {/if}
      {/if}
      {#if avatarOnly && dialog.unreadReactions > 0}
        {@render unreadReactionBadge(true)}
      {/if}
    </span>
    <span class="body" aria-hidden={avatarOnly}>
      <span class="top">
        <span class="title-group">
          <span class="title" title={masked ? undefined : dialogTitle(dialog)}>{masked ? mask.label(dialog.id) : dialogTitle(dialog)}</span>
          {#if dialog.muted}
            <span class="muted-icon" aria-label="Без звука">
              <Icon name="bell-off" size={14} strokeWidth={2} tone={active ? "solid" : "auto"} animate={false} />
            </span>
          {/if}
        </span>
        {#if dialog.lastOutgoing && (dialog.kind === "user" || dialog.kind === "group")}
          {@const read = dialog.lastId > 0 && dialog.lastId <= dialog.readOutbox}
          <span class="ticks" role="img" aria-label={read ? "Прочитано" : "Отправлено"}>
            <Icon name={read ? "read" : "sent"} size={16} strokeWidth={2.3} tone="solid" animate={false} />
          </span>
        {/if}
        <span class="date">{formatListDate(dialog.lastDate)}</span>
      </span>
      <span class="bottom">
        <span
          class="preview"
          class:spoiler-blur={!masked && spoilerChatIds.has(dialog.id)}
          aria-hidden={spoilerChatIds.has(dialog.id) ? "true" : undefined}
        >
          {#if masked}
            Скрыто
          {:else if typing[dialog.id]}
            <span class="typing">{typingText(typing[dialog.id].action)}</span>
          {:else if drafts[dialog.id] && dialog.id !== activeId}
            {@render draftMark()}{drafts[dialog.id].replace(/\s+/g, " ")}
          {:else}
            {#if dialog.lastOutgoing && dialog.kind !== "saved" && dialog.kind !== "user"}<span class="you"
                >{"Вы: "}</span
              >{/if}{previewText(dialog.lastText)}
          {/if}
        </span>
        {#if !avatarOnly && dialog.unreadReactions > 0}
          {@render unreadReactionBadge()}
        {/if}
        {#if pinFolder ? (pinFolder.pinnedPeers?.includes(dialog.id) ?? false) : dialog.pinned}
          <span class="pin" aria-label="Закреплён">
            <Icon name="pin" size={14} filled tone={active ? "solid" : "auto"} animate={false} />
          </span>
        {/if}
        {#if !masked && !avatarOnly && isVoicePreview(dialog)}
          <span class="voice-unread-dot" title="Непрослушанное голосовое" aria-label="Непрослушанное голосовое"></span>
        {/if}
        {#if dialog.unread > 0}
          <span class="unread" class:quiet={dialog.muted}>{dialog.unread > 999 ? "999+" : dialog.unread}</span>
        {:else if dialog.unreadMark}
          <span class="unread unread-dot" class:quiet={dialog.muted} aria-label="Не прочитано"></span>
        {/if}
      </span>
    </span>
  </button>
{/snippet}

<svelte:document
  onpointerdowncapture={(event) => {
    if (
      compactSearchOpen &&
      !layerAboveCompactSearchOpen() &&
      paneEl &&
      !paneEl.contains(event.target as Node)
    ) {
      closeCompactSearch(false);
    }
  }}
/>

<div
  class="pane"
  class:compact
  class:morphing
  class:searching={compact && compactSearchOpen}
  style:--effective-row-height="{rowHeight}px"
  bind:this={paneEl}
>
  <header class:compact>
    {#if compact && compactSearchOpen}
      <div class="compact-search glass-panel-static">
        <input
          class="search"
          type="search"
          bind:value={query}
          bind:this={searchInput}
          placeholder={showArchive ? "Поиск в архиве" : "Поиск"}
          aria-label={showArchive ? "Поиск в архиве" : "Поиск"}
          spellcheck="false"
        />
        <button type="button" class="icon" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => closeCompactSearch()} aria-label="Закрыть поиск">
          <Icon name="close" size={20} strokeWidth={2} />
        </button>
      </div>
    {:else}
      {#if showArchive && !query.trim()}
        <button class="icon" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => setArchive(false)} aria-label="Назад к чатам">
          <Icon name="chevron-left" size={20} strokeWidth={2} />
        </button>
      {:else}
        <button
          class="icon menu-trigger-btn"
          class:has-update={updateBadge}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onclick={onmenu}
          aria-label={updateBadgeLabel}
        >
          <Icon name="menu" size={20} strokeWidth={2} />
          {#if updateBadge}<span class="menu-update-dot" aria-hidden="true"></span>{/if}
        </button>
      {/if}
      {#if !compact}
        <input
          class="search"
          type="search"
          bind:value={query}
          bind:this={searchInput}
          placeholder={showArchive ? "Поиск в архиве" : "Поиск"}
          aria-label={showArchive ? "Поиск в архиве" : "Поиск"}
          spellcheck="false"
        />
      {:else}
        <button
          class="icon"
          use:squish={{ dragPull: true, scale: 0.94 }}
          bind:this={compactSearchButton}
          onclick={openCompactSearch}
          aria-label="Поиск"
        >
          <Icon name="search" size={20} strokeWidth={2} />
        </button>
        {#if hasFolders || (onmanagefolders && !showArchive)}
          <button
            type="button"
            class="icon folder-menu-btn"
            class:filtered={activeFolderId !== 0}
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={openCompactFolderMenu}
            aria-haspopup="menu"
            aria-label="Папки чатов"
            title="Папки чатов"
          >
            <Icon name="folder" size={18} strokeWidth={1.9} />
            {#if activeFolderId !== 0}
              <span class="folder-active-dot" aria-hidden="true"></span>
            {/if}
          </button>
        {/if}
      {/if}
      {#if onquickToggleGhost || onheaderHoldUnlock}
        <button
          type="button"
          class="icon ghost-header-btn"
          data-skip-hold-desc="true"
          class:active={ghostModeActive}
          class:holding={headerHolding}
          class:revealed={Boolean(securityStatus?.revealed)}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onpointerdown={startHeaderHold}
          onpointerup={() => cancelHeaderHold(false)}
          onpointerleave={() => cancelHeaderHold(true)}
          onpointercancel={() => cancelHeaderHold(true)}
          onclick={onGhostBadgeClick}
          onkeydown={(event) => {
            if (event.shiftKey && event.key === "Enter" && onheaderHoldUnlock) {
              event.preventDefault();
              onheaderHoldUnlock();
            }
          }}
          aria-pressed={ghostModeActive}
          aria-label={securityStatus?.revealed
            ? "Ghost Мод (удерживайте 3 сек или Shift+Enter для скрытых аккаунтов)"
            : "Ghost Мод"}
          title={`Ghost Мод ${ghostModeActive ? "включён" : "выключен"}${securityStatus?.revealed
            ? " · Удержание 3с или Shift+Enter: скрытые аккаунты" : ""}`}
        >
          <Icon name="ghost" size={18} strokeWidth={1.9} filled={ghostModeActive} tone="solid" />
        </button>
      {/if}
      {#if settings.localChannelsBarButton && onopenlocalchannels}
        <button
          type="button"
          class="local-channels-btn"
          class:compact
          use:squish={{ dragPull: true, scale: 0.94 }}
          onclick={onopenlocalchannels}
          title="Локальные каналы"
          aria-label="Локальные каналы"
        >
          <Icon name="broadcast" size={16} />
          {#if !compact}
            <span>Локальные</span>
          {/if}
          {#if localChannelsUnread > 0}
            <span class="local-channels-badge">{formatCount(localChannelsUnread)}</span>
          {/if}
        </button>
      {/if}
      {#if !compact && (onquickToggleGhost || onheaderHoldUnlock || (settings.localChannelsBarButton && onopenlocalchannels) || onmanagefolders || (archivedCount > 0 && !showArchive))}
        <button
          type="button"
          class="icon header-more-btn"
          data-skip-hold-desc="true"
          class:active={ghostModeActive}
          class:holding={headerHolding}
          class:revealed={Boolean(securityStatus?.revealed)}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onpointerdown={onMorePointerDown}
          onpointerup={() => cancelHeaderHold(false)}
          onpointerleave={() => cancelHeaderHold(true)}
          onpointercancel={() => cancelHeaderHold(true)}
          onclick={onHeaderMoreClick}
          onkeydown={(event) => {
            if (event.shiftKey && event.key === "Enter" && onheaderHoldUnlock) {
              event.preventDefault();
              onheaderHoldUnlock();
            }
          }}
          aria-haspopup="menu"
          aria-label="Ещё"
          title="Ещё"
        >
          <Icon name="more" size={19} strokeWidth={2.8} tone="solid" />
          {#if (onquickToggleGhost && ghostModeActive) || (settings.localChannelsBarButton && onopenlocalchannels && localChannelsUnread > 0)}
            <span class="header-more-dot" aria-hidden="true"></span>
          {/if}
        </button>
      {/if}
    {/if}
  </header>

  {#if !masked && !query.trim() && settings.showBirthdaysPill && (!compact || compactSearchOpen)}
    <div class="quick-chips" class:compact-mode={compact && !compactSearchOpen}>
      <BirthdaysPill {slot} online={online && systemOnline} compactChip onopenchat={(id) => onopenchat?.(id)} />
    </div>
  {/if}

  {#if !online || !systemOnline}
    {@const label = !systemOnline ? "Нет сети" : "Переподключение…"}
    <div class="offline" role="status">
      <button
        type="button"
        class="offline-action"
        aria-label={onopennetwork ? `${label} Настройки подключения` : label}
        title={onopennetwork ? "Настройки подключения" : label}
        onclick={onopennetwork}
        disabled={!onopennetwork}
      >
        <Icon name={systemOnline ? "refresh" : "wifi-off"} size={16} tone="solid" />
        <span>{compact && systemOnline ? "Связь…" : label}</span>
      </button>
    </div>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  <div class="pane-body" class:side={hasFolders && renderSide}>
    {#if hasFolders && renderSide}
      <div
        class="folders-wrap side"
        class:collapsed={compact && !compactSearchOpen}
        inert={compact && !compactSearchOpen}
        class:can-left={canScrollLeft}
        class:can-right={canScrollRight}
      >
        {@render folderTabs(true)}
        <button
          type="button"
          class="folders-manage-btn side"
          title="Настроить папки"
          aria-label="Настроить папки"
          onclick={() => onmanagefolders?.()}
        >
          <Icon name="settings" size={16} />
        </button>
      </div>
    {:else if hasFolders}
      <div class="collapse-chrome" class:collapsed={compact && !compactSearchOpen} inert={compact && !compactSearchOpen}>
        <div class="collapse-chrome-inner">
          <div
            class="folders-wrap top"
            class:can-left={canScrollLeft}
            class:can-right={canScrollRight}
          >
            <span class="fold-nav-slot left" class:open={canScrollLeft}>
              {#if canScrollLeft}
                <button class="fold-nav left" onclick={() => scrollFolders(-1)} aria-label="Прокрутить влево">
                  <Icon name="chevron-left" size={14} strokeWidth={2.2} />
                </button>
              {:else}
                <span class="fold-nav-exit" aria-hidden="true">
                  <Icon name="chevron-left" size={14} strokeWidth={2.2} />
                </span>
              {/if}
            </span>
            {@render folderTabs(false)}
            <span class="fold-nav-slot right" class:open={canScrollRight}>
              {#if canScrollRight}
                <button class="fold-nav right" onclick={() => scrollFolders(1)} aria-label="Прокрутить вправо">
                  <Icon name="chevron-right" size={14} strokeWidth={2.2} />
                </button>
              {:else}
                <span class="fold-nav-exit" aria-hidden="true">
                  <Icon name="chevron-right" size={14} strokeWidth={2.2} />
                </span>
              {/if}
            </span>
            <button
              type="button"
              class="folders-manage-btn top"
              title="Настроить папки"
              aria-label="Настроить папки"
              onclick={() => onmanagefolders?.()}
            >
              <Icon name="settings" size={16} />
            </button>
          </div>
        </div>
      </div>
    {/if}

    <div class="pane-main">
      <div class="list">
        {#if !masked && !query.trim() && !compact && visibleStories.length > 0 && onopenstory}
          <div class="stories-strip" role="region" aria-label="Stories" {@attach sideways}>
            {#each visibleStories as grp (grp.peerId)}
              <button
                type="button"
                class="story-pill"
                class:unread={grp.unreadCount > 0}
                title={masked ? undefined : sanitizeDisplayLabel(grp.title)}
                onclick={() => onopenstory(grp.peerId, showArchive ? "archive" : "main")}
              >
                <span class="story-ring">
                  <Avatar
                    peerId={grp.peerId}
                    photoId={grp.photoId ?? null}
                    title={grp.title}
                    size={36}
                    {slot}
                  />
                </span>
                <span class="story-name">{masked ? "История" : sanitizeDisplayLabel(grp.title)}</span>
              </button>
            {/each}
          </div>
        {/if}
        {#if !query.trim() && !showArchive && (archivedCount > 0 || archiveHasAnyStories)}
          {@const archiveCompact = compact && !compactSearchOpen}
          <button
            type="button"
            class="dialog archive archive-row"
            class:icon-only={archiveCompact}
            class:has-stories={archiveHasUnmutedStories}
            class:has-unread-stories={archiveHasUnreadUnmutedStories}
            title={archiveCompact || archivedCount === 0 ? "Архив" : `Архив · ${formatCount(archivedCount)} ${chatsWord(archivedCount)}`}
            aria-label={archivedCount > 0 ? `Архив (${formatCount(archivedCount)})` : "Архив"}
            onclick={() => setArchive(true)}
          >
            <span class="ava archive-ava" aria-hidden="true">
              <span class="archive-ava-circle">
                <Icon name="archive" size={Math.max(18, Math.round(avatarSize * 0.44))} filled tone="solid" />
              </span>
              {#if archiveCompact && archivedCount > 0}
                <span class="unread badge quiet">{archivedCount > 99 ? "99+" : archivedCount}</span>
              {/if}
            </span>
            <span class="body" aria-hidden={archiveCompact}>
              <span class="top">
                <span class="title-group">
                  <span class="title">Архив</span>
                </span>
                {#if archivedCount > 0}
                  <span class="archive-count-pill">{formatCount(archivedCount)}</span>
                {/if}
              </span>
              <span class="bottom">
                <span class="preview">{masked ? "Скрытые чаты" : archivedPreviewText}</span>
              </span>
            </span>
          </button>
        {/if}
        {#if query.trim()}
          <div class="results">
            <div class="search-filter-tabs" role="tablist" tabindex="-1" aria-label="Фильтр глобального поиска" onkeydown={navigateTabs} {@attach sideways}>
              {#each SEARCH_FILTER_TABS as tab (tab.id)}
                <button
                  type="button"
                  role="tab"
                  class="search-filter-tab"
                  class:active={searchFilter === tab.id}
                  aria-selected={searchFilter === tab.id}
                  tabindex={searchFilter === tab.id ? 0 : -1}
                  onclick={() => (searchFilter = tab.id)}
                >
                  {#if tab.id === "all"}<Icon name="filter-lines" size={12} tone="solid" />{/if}
                  {tab.label}
                </button>
              {/each}
            </div>
            {#if showArchive}
              <p class="archive-search-note">Только загруженные чаты архива. В выдаче Telegram могут быть не все сообщения.</p>
            {/if}
            {#each shown.slice(0, localResultsLimit) as dialog (dialog.id)}
              <div class="result-row">{@render dialogRow(dialog)}</div>
            {/each}
            {#if shown.length > localResultsLimit}
              <button
                type="button"
                class="retry"
                onclick={() => (localResultsLimit += 30)}
              >Показать ещё ({shown.length - localResultsLimit})</button>
            {/if}
            {#if people.length > 0}
              <p class="section">Люди и чаты</p>
              {#each people as p (p.id)}
                <button
                  type="button"
                  class="dialog hit"
                  onclick={() => {
                    onopenchat?.(p.id);
                    if (compactSearchOpen) closeCompactSearch(false);
                  }}
                >
                  <Avatar peerId={p.id} photoId={p.photoId} title={p.title} size={avatarSize} {slot} />
                  <span class="body">
                    <span class="top"><span class="title">{masked ? mask.label(p.id) : sanitizeDisplayLabel(p.title) || "Без названия"}</span></span>
                    <span class="bottom"><span class="preview">{kindLabel(p.kind)}</span></span>
                  </span>
                </button>
              {/each}
            {/if}
            {#if found.length > 0 || remoteSearch === "loading"}
              <p class="section">Сообщения</p>
            {/if}
            {#each found as { hit, redact } (hit.message.peerId + ":" + hit.message.id)}
              <button
                type="button"
                class="dialog hit"
                onclick={() => {
                  onopenmessage(hit);
                  if (compactSearchOpen) closeCompactSearch(false);
                }}
              >
                <Avatar
                  peerId={hit.message.peerId}
                  photoId={hit.peer.photoId}
                  title={sanitizeDisplayLabel(hit.peer.title)}
                  saved={hit.peer.kind === "saved"}
                  size={avatarSize}
                  {slot}
                />
                <span class="body">
                  <span class="top">
                    <span class="title">{masked ? mask.label(hit.message.peerId) : hit.peer.kind === "saved" ? "Избранное" : sanitizeDisplayLabel(hit.peer.title) || "Без названия"}</span>
                    <span class="date">{formatListDate(hit.message.date)}</span>
                  </span>
                  <span class="bottom">
                    <span
                      class="preview"
                      class:spoiler-blur={spoilerChatIds.has(hit.message.peerId)}
                      aria-hidden={spoilerChatIds.has(hit.message.peerId) ? "true" : undefined}
                    >{masked || redact ? "Сообщение скрыто" : previewText(hit.message.text || kindLabel(hit.message.kind) || "")}</span>
                  </span>
                </span>
              </button>
            {/each}
            {#if searchStatus === "loading" && found.length === 0}
              <p class="dim placeholder" role="status">{remoteSearch === "loading" ? "Поиск сообщений…" : "Поиск людей и чатов…"}</p>
            {:else if searchStatus === "error"}
              <div class="search-error" role="alert">
                <p>{searchError}</p>
                <button class="retry" onclick={retrySearch}>Повторить</button>
              </div>
            {:else if peopleSearchError && people.length === 0}
              <div class="search-error" role="alert">
                <p>{peopleSearchError}</p>
                <button class="retry" onclick={retrySearch}>Повторить</button>
              </div>
            {:else if searchStatus === "empty"}
              <p class="dim placeholder" role="status">
                {!mediaOnly && !remoteQueryReady ? "Чатов не найдено. Для поиска сообщений введите ещё один символ." : "Ничего не найдено"}
              </p>
            {/if}
          </div>
        {:else if shown.length === 0}
          <p class="dim placeholder">
            {loading ? "Загрузка чатов…" : "Чатов нет"}
          </p>
        {:else}
          {#key `${slot ?? "account-remount"}:${activeFolderId}:${showArchive}`}
            <div class="list-stage" class:dragging={dragActive} bind:this={listStageEl}>
              <VirtualList items={shown} {rowHeight} key={(dialog) => dialog.id} {onend}>
                {#snippet row(dialog)}{@render dialogRow(dialog)}{/snippet}
              </VirtualList>
              {#if dragActive && dragDialog}
                <div
                  class="drag-drop-indicator"
                  style:height="{rowHeight}px"
                  style:transform="translate3d(0, {dragTargetIndex * rowHeight - dragScrollTop}px, 0)"
                  aria-hidden="true"
                ></div>
                <div
                  class="drag-ghost glass-surface"
                  class:compact-row={compact && !compactSearchOpen}
                  style:height="{rowHeight}px"
                  style:transform="translate3d(0, {dragGhostY}px, 0) scale(1.02)"
                  aria-hidden="true"
                >
                  <span class="ava">
                    <Avatar
                      peerId={dragDialog.id}
                      photoId={dragDialog.photoId}
                      title={dialogTitle(dragDialog)}
                      saved={dragDialog.kind === "saved"}
                      size={avatarSize}
                      {slot}
                    />
                    {#if isOnline(dragDialog.presence, now)}<span class="online"></span>{/if}
                    {#if compact && !compactSearchOpen && dragDialog.unread > 0}
                      <span class="unread badge" class:quiet={dragDialog.muted}>{dragDialog.unread > 99 ? "99+" : dragDialog.unread}</span>
                    {/if}
                  </span>
                  <span class="body" aria-hidden={compact && !compactSearchOpen}>
                    <span class="top">
                      <span class="title">{masked ? mask.label(dragDialog.id) : dialogTitle(dragDialog)}</span>
                      <span class="date">{formatListDate(dragDialog.lastDate)}</span>
                    </span>
                    <span class="bottom">
                      <span class="preview" class:spoiler-blur={spoilerChatIds.has(dragDialog.id)}>
                        {#if masked}
                          Сообщение скрыто
                        {:else if typing[dragDialog.id]}
                          <span class="typing">{typingText(typing[dragDialog.id].action)}</span>
                        {:else if drafts[dragDialog.id] && dragDialog.id !== activeId}
                          {@render draftMark()}{drafts[dragDialog.id].replace(/\s+/g, " ")}
                        {:else}
                          {previewText(dragDialog.lastText)}
                        {/if}
                      </span>
                    </span>
                  </span>
                </div>
              {/if}
            </div>
          {/key}
        {/if}
      </div>
    </div>
  </div>
</div>

<svelte:window bind:online={systemOnline} onkeydowncapture={handleWindowKeydown} />

<style>
  .pane {
    height: 100%;
    min-width: 0;
    max-width: 100%;
    display: flex;
    flex-direction: column;
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 52px;
    padding: 8px 10px;
    container-type: inline-size;
    container-name: dialog-header;
    transition:
      padding var(--dur-layout, 280ms) cubic-bezier(0.22, 1, 0.36, 1),
      gap var(--dur-layout, 280ms) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .icon {
    flex: none;
    width: 36px;
    height: 36px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    transition:
      width var(--dur-modal) cubic-bezier(0.22, 1, 0.36, 1),
      height var(--dur-modal) cubic-bezier(0.22, 1, 0.36, 1),
      background 150ms ease,
      border-color 150ms ease,
      color 150ms ease;
  }

  .icon:hover {
    background: var(--hover-quiet, var(--bg-hover));
    color: var(--text);
  }

  .icon:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .search {
    flex: 1;
    min-width: 0;
    height: max(36px, 1.5em);
    padding: 0 14px;
    border: 1px solid var(--border, rgb(255 255 255 / 12%));
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    transition: border-color 150ms ease;
  }

  .search:focus {
    border-color: var(--accent);
  }

  .local-channels-btn {
    position: relative;
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 36px;
    padding: 0 10px;
    border: 1px solid var(--border, rgb(255 255 255 / 12%));
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease;
  }

  .local-channels-btn:hover {
    background: var(--hover-quiet, var(--bg-hover));
    border-color: color-mix(in srgb, var(--accent) 42%, var(--border, rgb(255 255 255 / 20%)));
  }

  .header-more-btn {
    position: relative;
  }

  .header-more-dot {
    position: absolute;
    top: 7px;
    right: 7px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 2px var(--bg, transparent);
    pointer-events: none;
  }

  @container dialog-header (max-width: 419.98px) {
    header:not(.compact) .ghost-header-btn,
    header:not(.compact) .local-channels-btn {
      display: none;
    }
  }

  @container dialog-header (min-width: 420px) {
    .header-more-dot {
      display: none;
    }
  }

  .quick-chips {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px 6px;
    flex-wrap: nowrap;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }

  .quick-chips:not(:has(*)) {
    display: none;
    padding: 0;
  }

  .quick-chips::-webkit-scrollbar {
    display: none;
  }

  .quick-chips.compact-mode {
    justify-content: safe center;
    padding: 2px 6px 6px;
  }

  :global(:root[data-reduced-motion="true"]) header,
  :global(:root[data-reduced-motion="true"]) .icon {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    header,
    .icon {
      transition: none;
    }
  }

  .local-channels-btn.compact {
    width: 36px;
    padding: 0;
    justify-content: center;
  }

  .local-channels-badge {
    min-width: 17px;
    height: 17px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    line-height: 17px;
    text-align: center;
  }

  .local-channels-btn.compact .local-channels-badge {
    position: absolute;
    top: -4px;
    right: -4px;
    min-width: 15px;
    height: 15px;
    padding: 0 4px;
    font-size: calc(9.5px * var(--text-scale, var(--scale, 1)));
    line-height: 15px;
  }

  .compact-search {
    position: absolute;
    top: 6px;
    left: 6px;
    z-index: var(--z-popover, 20);
    width: min(290px, calc(100vw - 12px));
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-pill, 9999px);
  }

  .search-error {
    padding: 16px 12px;
    text-align: center;
  }

  .search-error p {
    margin: 0 0 10px;
  }

  .retry {
    padding: 6px 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: 16px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(var(--glass-rgb, 16 22 34) / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--accent);
    transition: background 150ms ease, border-color 150ms ease;
  }

  .retry:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(var(--glass-rgb, 16 22 34) / 72%));
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(255 255 255 / 18%));
  }

  :global(:root[data-theme="light"]) .retry {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 6px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .retry:hover {
    background: rgb(255 255 255 / 92%);
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(15 23 42 / 16%));
  }

  .offline {
    flex: none;
    margin: 0;
    padding: 4px 8px;
  }

  .offline-action {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    min-height: 32px;
    padding: 4px 8px;
    border: 1px solid color-mix(in srgb, var(--warning-border) 60%, var(--border));
    border-radius: var(--radius-control, 10px);
    background: color-mix(in srgb, var(--warning-bg) 34%, var(--bg-input));
    color: var(--warning-fg);
    font-size: var(--fs-xs);
    text-align: center;
  }

  .offline-action:disabled {
    opacity: 1;
    cursor: default;
  }

  .offline-action:not(:disabled):hover {
    border-color: var(--warning-fg);
  }

  .offline-action:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .error {
    flex: none;
    margin: 0;
    padding: 6px 12px;
  }

  .collapse-chrome {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 1fr;
    opacity: 1;
    transition:
      grid-template-rows var(--dur-layout, 280ms) cubic-bezier(0.22, 1, 0.36, 1),
      opacity var(--dur-ui) var(--ease-ui);
  }

  .collapse-chrome.collapsed {
    grid-template-rows: 0fr;
    opacity: 0;
    pointer-events: none;
  }

  .collapse-chrome > .collapse-chrome-inner {
    min-height: 0;
    overflow: visible;
  }

  .collapse-chrome.collapsed > .collapse-chrome-inner,
  .pane.morphing .collapse-chrome > .collapse-chrome-inner {
    overflow: hidden;
  }

  .pane-body {
    flex: 1;
    min-width: 0;
    max-width: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .pane-body.side {
    flex-direction: row;
  }

  .pane-main {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .list {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .list :global(.viewport) {
    box-sizing: border-box;
    padding-bottom: var(--pill-dock-h, 0px);
  }

  .list-stage {
    position: relative;
    flex: 1;
    height: auto;
    min-height: 0;
    overflow: hidden;
    animation: folder-list-in var(--dur-ui) var(--ease-out-expo) backwards;
  }

  .list-stage.dragging {
    user-select: none;
    cursor: grabbing;
  }

  .drag-drop-indicator {
    position: absolute;
    top: 0;
    left: 6px;
    right: 6px;
    z-index: 1;
    pointer-events: none;
    border-radius: 14px;
    border: 1.5px dashed color-mix(in srgb, var(--accent) 55%, transparent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    box-sizing: border-box;
    transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .drag-ghost {
    position: absolute;
    top: 0;
    left: 6px;
    right: 6px;
    z-index: 5;
    pointer-events: none;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 10px;
    border-radius: 14px;
    color: var(--text);
    box-shadow:
      var(--glass-shadow),
      0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent);
    will-change: transform;
  }

  .drag-ghost.compact-row {
    justify-content: flex-start;
    gap: 0;
    padding: 0 8px;
    border-radius: 16px;
  }

  .drag-ghost.compact-row .body {
    opacity: 0;
    width: 0;
    flex: 0 0 0;
    overflow: hidden;
  }

  @keyframes folder-list-in {
    from {
      opacity: 0;
      transform: translate3d(0, 4px, 0);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) :is(.list-stage, .pane.compact.searching),
  :global(:root[data-hq="false"]) .pane.compact.searching {
    animation-duration: 0s !important;
  }

  :global(:root:is([data-eco="true"], [data-bg-idle="true"])) :is(header, .icon, .collapse-chrome, .folders-wrap.side, .body, .tab, .tab-ico) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .list-stage,
    .pane.compact.searching {
      animation-duration: 0s !important;
    }

    .collapse-chrome,
    .drag-drop-indicator,
    .tab-ico {
      transition: none;
    }
  }

  .placeholder {
    margin: 0;
    padding: 20px 12px;
    text-align: center;
  }

  .dialog,
  .archive {
    width: calc(100% - 12px);
    margin: 1px 6px;
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: var(--list-row-gap, 12px);
    padding: 0 var(--list-row-pad-x, 10px);
    border: none;
    border-radius: var(--list-row-radius, 14px);
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background-color 180ms ease;
  }

  .dialog {
    height: calc(100% - 2px);
    overflow: hidden;
  }

  .dialog.drag-origin {
    opacity: 0.22;
    transform: scale(0.98);
  }

  .archive {
    flex: none;
    height: var(--effective-row-height, var(--list-row-height, 66px));
  }

  .archive-icon {
    flex: none;
    width: var(--list-avatar-size, 48px);
    height: var(--list-avatar-size, 48px);
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--icon-tile-bg);
    border: 1px solid var(--icon-tile-border);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
  }

  .archive:hover .archive-icon {
    background: var(--icon-tile-hover-bg);
    border-color: var(--icon-tile-hover-border);
    color: var(--accent);
  }

  .dialog:hover,
  .archive:hover {
    background: var(--bg-hover);
  }

  .dialog.active {
    background: var(--bg-active);
    color: #fff;
  }

  @media (forced-colors: active) {
    .dialog.active {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
  }

  .dialog:focus-visible,
  .archive:focus-visible {
    outline-offset: -2px;
  }

  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    transition:
      opacity 150ms ease,
      transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .top,
  .bottom {
    min-width: 0;
    max-width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .title-group {
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
    gap: 4px;
  }

  .title,
  .preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .title-group > .title {
    flex: 0 1 auto;
  }

  .title {
    font-weight: 600;
  }

  .preview,
  .date {
    color: var(--text-dim);
  }

  .ticks {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: calc(16px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    height: 11px;
    margin-right: -4px;
    color: var(--accent);
  }

  .dialog.active .ticks {
    color: #fff;
  }

  .date {
    flex: none;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .you {
    color: var(--accent);
  }

  .dialog.active .preview,
  .dialog.active .date,
  .dialog.active .you,
  .dialog.active .pin,
  .dialog.active .muted-icon {
    color: rgb(255 255 255 / 75%);
  }

  :global(:root[data-theme="light"]) .dialog.active .preview,
  :global(:root[data-theme="light"]) .dialog.active .date,
  :global(:root[data-theme="light"]) .dialog.active .you,
  :global(:root[data-theme="light"]) .dialog.active .pin,
  :global(:root[data-theme="light"]) .dialog.active .muted-icon {
    color: #ffffff;
  }

  .folders-wrap {
    position: relative;
    flex: none;
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
    overflow: hidden;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    background-color: color-mix(in srgb, var(--text) 5%, transparent);
    background-image: none;
    border: 1px solid var(--border);
    box-shadow: none;
  }

  .folders-wrap::after {
    content: none;
  }

  :global(:root[data-theme="light"]) .folders-wrap,
  :global(:root[data-eco="true"]) .folders-wrap,
  :global(:root[data-hq="false"]) .folders-wrap {
    background-color: color-mix(in srgb, var(--text) 4%, transparent);
  }

  @media (prefers-reduced-transparency: reduce) {
    .folders-wrap,
    :global(:root[data-theme="light"]) .folders-wrap,
    :global(:root[data-eco="true"]) .folders-wrap,
    :global(:root[data-hq="false"]) .folders-wrap {
      background-color: var(--glass-panel-solid);
      background-image: none;
      border: 1px solid var(--border);
      box-shadow: none;
    }
  }

  .folders-wrap.top {
    position: relative;
    display: flex;
    align-items: center;
    width: auto;
    margin: 6px 10px 8px;
    border-radius: 999px;
  }

  .folders-wrap.side {
    width: 76px;
    height: auto;
    align-self: stretch;
    margin: 8px 0 8px 8px;
    border-radius: 22px;
    display: flex;
    flex-direction: column;
    transition:
      width var(--dur-layout, 280ms) cubic-bezier(0.22, 1, 0.36, 1),
      margin var(--dur-layout, 280ms) cubic-bezier(0.22, 1, 0.36, 1),
      opacity var(--dur-ui) var(--ease-ui);
  }

  .folders-wrap.side.collapsed {
    width: 0;
    margin: 0;
    opacity: 0;
    overflow: hidden;
    pointer-events: none;
  }

  .folders {
    position: relative;
    flex: none;
    display: flex;
    scrollbar-width: none;
    /* A drag-to-scroll pan must not sweep-select the tab captions. */
    user-select: none;
  }

  .folders::-webkit-scrollbar {
    display: none;
  }

  .folders.top {
    flex: 1;
    min-width: 0;
    max-width: 100%;
    align-items: center;
    gap: 4px;
    padding: 4px;
    border-radius: 999px;
    scroll-padding-inline: 12px;
    overflow-x: auto;
    overflow-y: hidden;
    border-bottom: none;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .folders.side {
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 8px 6px calc(8px + var(--pill-dock-h, 0px));
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    border: none;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .folders-wrap.top.can-left .folders {
    mask-image: linear-gradient(to right, transparent 0%, rgb(0 0 0 / 55%) 16px, #000 32px);
  }

  .folders-wrap.top.can-right .folders {
    mask-image: linear-gradient(to left, transparent 0%, rgb(0 0 0 / 55%) 16px, #000 32px);
  }

  .folders-wrap.top.can-left.can-right .folders {
    mask-image: linear-gradient(
      to right,
      transparent 0%,
      rgb(0 0 0 / 55%) 16px,
      #000 32px,
      #000 calc(100% - 32px),
      rgb(0 0 0 / 55%) calc(100% - 16px),
      transparent 100%
    );
  }

  /* Overlaid circular Liquid Glass chevrons inside the top scroll strip (fade via opacity without resizing the flex strip). */
  .fold-nav-slot {
    position: absolute;
    top: 50%;
    z-index: 2;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--dur-ui) var(--ease-ui);
  }

  .fold-nav-slot.open {
    opacity: 1;
    pointer-events: auto;
  }

  .fold-nav-slot.left {
    left: 4px;
  }

  .fold-nav-slot.right {
    right: 36px;
  }

  .fold-nav,
  .fold-nav-exit {
    position: relative;
    z-index: 2;
    flex: none;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--glass-panel-solid) 78%, rgb(255 255 255 / 8%));
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
    border: 1px solid rgb(255 255 255 / 16%);
    box-shadow:
      0 2px 8px rgb(0 0 0 / 24%),
      inset 0 1px 0 rgb(255 255 255 / 16%);
    color: var(--text-dim);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .fold-nav {
    cursor: pointer;
    transition:
      opacity 150ms ease,
      background-color 150ms ease,
      color 150ms ease;
  }

  .fold-nav-exit {
    pointer-events: none;
  }

  :global(:root[data-theme="light"]) .fold-nav,
  :global(:root[data-theme="light"]) .fold-nav-exit {
    background: color-mix(in srgb, #ffffff 82%, transparent);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      0 2px 8px rgb(15 28 46 / 10%),
      inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .fold-nav:hover {
    background: color-mix(in srgb, var(--glass-panel-solid) 92%, var(--accent) 12%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .fold-nav:hover {
    background: color-mix(in srgb, #ffffff 92%, var(--accent) 12%);
    color: var(--text);
  }

  .fold-nav:active {
    transform: scale(0.94);
  }

  :global(:root[data-eco="true"]) .fold-nav,
  :global(:root[data-eco="true"]) .fold-nav-exit,
  :global(:root[data-hq="false"]) .fold-nav,
  :global(:root[data-hq="false"]) .fold-nav-exit {
    -webkit-backdrop-filter: none !important;
    backdrop-filter: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .fold-nav-slot {
      transition: none;
    }
  }

  .folder-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: 999px;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    background: color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 10%));
    box-shadow:
      0 2px 8px rgb(0 0 0 / 16%),
      inset 0 1px 0 rgb(255 255 255 / 20%);
    transition: background-color 180ms ease, box-shadow 200ms ease;
  }

  :global(:root[data-theme="light"]) .folder-pill {
    background: color-mix(in srgb, var(--accent) 12%, rgb(255 255 255 / 88%));
    box-shadow:
      0 2px 8px rgb(15 28 46 / 8%),
      inset 0 0 0 1px rgb(15 28 46 / 8%);
  }

  .folder-pill.side {
    border-radius: 16px;
  }

  :global(.folder-pill[data-lifted="true"]) {
    background: color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 18%));
    box-shadow:
      0 10px 22px rgb(0 0 0 / 28%),
      0 4px 14px color-mix(in srgb, var(--accent) 24%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 60%),
      inset 0 -1px 0 rgb(0 0 0 / 28%);
  }

  :global(:root[data-theme="light"]) :global(.folder-pill[data-lifted="true"]) {
    background: color-mix(in srgb, var(--accent) 12%, rgb(255 255 255 / 94%));
    box-shadow:
      0 10px 22px rgb(15 28 46 / 15%),
      0 4px 14px color-mix(in srgb, var(--accent) 18%, transparent),
      inset 0 1px 0 #ffffff,
      inset 0 -1px 0 rgb(15 28 46 / 12%);
  }

  .tab {
    position: relative;
    z-index: 1;
    flex: none;
    display: flex;
    align-items: center;
    border: none;
    background: transparent;
    color: var(--text-dim);
    font-weight: 600;
    transition: color var(--dur-ui) var(--ease-ui), background-color var(--dur-ui) var(--ease-ui);
  }

  .tab.lens-hovered {
    transform: scale(1.035);
    color: var(--text);
  }

  .tab:hover:not(.on) {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .folders .tab:focus-visible,
  .folders .tab.on:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .folders.top .tab {
    gap: 6px;
    padding: 6px 12px;
    min-height: 30px;
    border-radius: 999px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    letter-spacing: -0.01em;
    white-space: nowrap;
  }

  .folders.side .tab {
    width: 100%;
    flex-direction: column;
    justify-content: center;
    gap: 4px;
    padding: 8px 4px;
    border-radius: 16px;
  }

  .tab-ico {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    transition: transform var(--dur-modal) var(--ease-out-expo), color var(--dur-ui) var(--ease-ui);
  }

  .tab.on .tab-ico {
    transform: translateY(-1px) scale(1.04);
    color: var(--accent);
  }

  .tab-ico-inline {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
  }

  .tab-label {
    unicode-bidi: isolate;
  }

  .folders.top .tab-label {
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .folders.side .tab-label {
    width: 100%;
    padding: 0 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: center;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.2;
  }

  .tab.folder-hold-charging {
    box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--accent) 65%, transparent);
    animation: ox-folder-charge 2.55s linear forwards;
  }

  .tab.folder-dragging {
    opacity: 0.92;
    transform: scale(1.04);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    box-shadow:
      0 4px 14px rgb(0 0 0 / 24%),
      inset 0 0 0 1.5px var(--accent);
    cursor: grabbing;
    z-index: 2;
  }

  .folders.side .tab.folder-drop-before::before,
  .folders.side .tab.folder-drop-after::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    height: 2px;
    border-radius: 999px;
    background: var(--accent);
    pointer-events: none;
    z-index: 3;
  }

  .folders.side .tab.folder-drop-before::before {
    top: -3px;
  }

  .folders.side .tab.folder-drop-after::after {
    bottom: -3px;
  }

  .folders.top .tab.folder-drop-before::before,
  .folders.top .tab.folder-drop-after::after {
    content: "";
    position: absolute;
    top: 5px;
    bottom: 5px;
    width: 2px;
    border-radius: 999px;
    background: var(--accent);
    pointer-events: none;
    z-index: 3;
  }

  .folders.top .tab.folder-drop-before::before {
    left: -3px;
  }

  .folders.top .tab.folder-drop-after::after {
    right: -3px;
  }

  @keyframes ox-folder-charge {
    0% {
      transform: scale(1);
    }
    50% {
      transform: scale(0.97);
    }
    100% {
      transform: scale(1.02);
    }
  }

  .folders-manage-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: color 150ms ease, background-color 150ms ease;
  }

  .folders-manage-btn:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }

  .folders-manage-btn.side {
    width: calc(100% - 12px);
    height: 34px;
    margin: 2px 6px 6px;
    border-radius: 14px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
  }

  .folders-manage-btn.top {
    width: 28px;
    height: 28px;
    margin-right: 5px;
    border-radius: 999px;
  }

  .tab.on {
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .tab.on {
    color: var(--accent);
  }

  .tab-badge {
    min-width: 18px;
    padding: 0 6px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    line-height: max(18px, 1.25em);
    text-align: center;
  }

  .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 14%, transparent);
    color: var(--text-dim);
  }

  :global(:root[data-theme="light"]) .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  .folders.side .tab-badge {
    position: absolute;
    top: 4px;
    right: 4px;
    z-index: 2;
    min-width: 15px;
    height: max(15px, 1.2em);
    padding: 0 4px;
    font-size: calc(9.5px * var(--text-scale, var(--scale, 1)));
    line-height: max(15px, 1.2em);
    border-radius: 999px;
    font-weight: 700;
    background: var(--accent);
    color: var(--accent-text);
  }

  .folders.side .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 14%, var(--glass-bg-elevated));
    color: var(--text);
  }

  .results {
    scroll-padding-block: calc(1.25em + 18px) 6px;
    overscroll-behavior: contain;
    height: 100%;
    box-sizing: border-box;
    padding-bottom: var(--pill-dock-h, 0px);
    overflow-y: auto;
  }

  .result-row {
    height: var(--effective-row-height, var(--list-row-height, 66px));
  }

  .hit {
    height: var(--effective-row-height, var(--list-row-height, 66px));
  }

  .section {
    position: sticky;
    top: 0;
    z-index: 2;
    margin: 0;
    padding: 8px 12px;
    background: var(--glass-panel-solid);
    border-bottom: 1px solid rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .section {
    background: var(--glass-panel-solid);
    border-bottom-color: rgb(15 23 42 / 8%);
  }

  .typing {
    color: var(--accent);
  }

  .draft {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-inline-end: 4px;
    color: var(--accent);
  }

  .dialog.active .draft,
  .dialog.active .typing {
    color: #fff;
  }

  :global(:root[data-theme="light"]) .dialog.active .draft,
  :global(:root[data-theme="light"]) .dialog.active .typing {
    color: #ffffff;
  }

  .unread.quiet {
    background: var(--text-dim);
    color: var(--bg-raised);
  }

  .muted-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: calc(14px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    height: calc(14px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    color: var(--text-dim);
  }

  .muted-icon :global(.ox-icon) {
    width: 100% !important;
    height: 100% !important;
  }

  .unread {
    flex: none;
    min-width: calc(22px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.6));
    padding: calc(2px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.4)) calc(7px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.4));
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .unread.unread-dot {
    min-width: 10px;
    width: 10px;
    height: 10px;
    padding: 0;
  }

  .dialog.active .unread {
    background: #fff;
    color: var(--bg-active);
  }

  :global(:root[data-theme="light"]) .dialog.active .unread {
    color: var(--accent);
  }

  .ava {
    position: relative;
    flex: none;
    display: flex;
    width: var(--list-avatar-size, 48px);
    height: var(--list-avatar-size, 48px);
    align-items: center;
    justify-content: center;
    overflow: visible;
  }

  .anonymous-number {
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    background: var(--bg-active);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    font-weight: 650;
  }
  .owed-ring {
    position: absolute;
    inset: -3px;
    width: calc(100% + 6px);
    height: calc(100% + 6px);
    transform: rotate(-90deg);
    pointer-events: none;
    z-index: 2;
  }

  .owed-ring-track {
    fill: none;
    stroke: color-mix(in srgb, var(--text) 14%, transparent);
    stroke-width: 2;
  }

  .owed-ring-arc {
    fill: none;
    stroke-width: 2.2;
    stroke-linecap: round;
    transition: stroke-dasharray 240ms ease, stroke 240ms ease;
  }

  /* Archive chat row pinned above all chats with crisp circular story ring around its avatar */
  .archive-row {
    flex: none;
    width: calc(100% - 12px);
    margin: 4px 6px 2px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge, var(--border)) 65%, transparent);
  }

  .archive-row.icon-only {
    justify-content: center;
    padding: 4px;
  }

  .archive-row.icon-only .body {
    display: none;
  }

  .archive-ava-circle {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(
      145deg,
      color-mix(in srgb, var(--accent) 28%, var(--bg-input)) 0%,
      color-mix(in srgb, var(--bg-raised) 82%, var(--accent) 18%) 100%
    );
    color: color-mix(in srgb, var(--text) 78%, var(--accent));
    border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--contour-edge));
    box-sizing: border-box;
    transition: transform 150ms ease, background 150ms ease;
  }

  .archive-row:hover .archive-ava-circle {
    background: linear-gradient(
      145deg,
      color-mix(in srgb, var(--accent) 36%, var(--bg-input)) 0%,
      color-mix(in srgb, var(--bg-raised) 74%, var(--accent) 26%) 100%
    );
  }

  .archive-row.has-stories .archive-ava::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: 50%;
    border: 2px solid color-mix(in srgb, var(--accent) 52%, transparent);
    pointer-events: none;
    box-sizing: border-box;
  }

  .archive-row.has-unread-stories .archive-ava::after {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 26%, transparent);
  }

  .archive-count-pill {
    flex: none;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.4;
    color: var(--text-dim);
    background: color-mix(in srgb, var(--text) 9%, transparent);
    font-variant-numeric: tabular-nums;
  }

  .owed-pill {
    position: absolute;
    left: -3px;
    bottom: -3px;
    z-index: 3;
    padding: 0 5px;
    min-height: 16px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.2;
    background: var(--bg-raised);
    border: 1px solid var(--contour-edge);
    color: var(--text);
    box-shadow: 0 2px 6px rgb(0 0 0 / 22%);
    pointer-events: none;
  }

  .owed-pill.owed-calm {
    border-color: color-mix(in srgb, var(--cat-emerald-fg, #3ecf8e) 55%, var(--contour-edge));
    color: var(--cat-emerald-fg, #3ecf8e);
  }

  .owed-pill.owed-warm {
    border-color: color-mix(in srgb, var(--warning-fg, #f0a43c) 58%, var(--contour-edge));
    color: var(--warning-fg, #f0a43c);
  }

  .owed-pill.owed-urgent {
    border-color: color-mix(in srgb, var(--danger, #ff6b7a) 62%, var(--contour-edge));
    color: var(--danger, #ff6b7a);
  }

  :global(:root[data-reduced-motion="true"]) .owed-ring-arc {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .owed-ring-arc {
      transition: none;
    }
  }

  :global(:root[data-density="compact"]) .dialog,
  :global(:root[data-density="compact"]) .archive:not(.quick-chip) {
    gap: var(--list-row-gap, 10px);
    padding: 2px var(--list-row-pad-x, 8px);
    border-radius: var(--list-row-radius, 12px);
  }

  :global(:root[data-density="compact"]) .archive:not(.quick-chip),
  :global(:root[data-density="compact"]) .result-row,
  :global(:root[data-density="compact"]) .hit {
    height: var(--effective-row-height, var(--list-row-height, 54px));
  }

  :global(:root[data-density="compact"]) .ava,
  :global(:root[data-density="compact"]) .archive:not(.quick-chip) .archive-icon {
    width: var(--list-avatar-size, 40px);
    height: var(--list-avatar-size, 40px);
  }

  :global(:root[data-density="compact"]) .ava {
    align-items: center;
    justify-content: center;
  }

  :global(:root[data-density="compact"]) .dialog .body,
  :global(:root[data-density="compact"]) .drag-ghost .body {
    gap: 1px;
  }

  :global(:root[data-density="compact"]) .top,
  :global(:root[data-density="compact"]) .bottom {
    gap: 6px;
  }

  :global(:root[data-density="compact"]) .title,
  :global(:root[data-density="compact"]) .preview {
    line-height: 1.2;
  }

  .online {
    position: absolute;
    right: 1px;
    bottom: 1px;
    width: 12px;
    height: 12px;
    border: 2px solid var(--glass-panel-solid);
    border-radius: 50%;
    background: #4fce5d;
  }

  .dialog:hover .online {
    border-color: var(--bg-hover);
  }

  .dialog.active .online {
    border-color: var(--bg-active);
  }

  .reaction-badge {
    flex: none;
    width: 22px;
    height: 22px;
    display: inline-grid;
    place-items: center;
    border: 1px solid var(--contour-edge);
    border-radius: 7px;
    background:
      linear-gradient(160deg, color-mix(in srgb, var(--contour-top) 55%, transparent), transparent 68%),
      color-mix(in srgb, var(--text) 9%, var(--glass-panel-solid));
    box-shadow: inset 0 1px var(--contour-top);
    color: var(--text);
  }

  .reaction-badge.on-avatar {
    position: absolute;
    left: -3px;
    bottom: -3px;
    width: 18px;
    height: 18px;
    border-radius: 6px;
    box-shadow:
      0 0 0 2px var(--reaction-avatar-ring, var(--glass-panel-solid)),
      inset 0 1px var(--contour-top);
  }

  .dialog:hover .reaction-badge.on-avatar {
    --reaction-avatar-ring: var(--bg-hover);
  }

  .dialog.active .reaction-badge.on-avatar {
    --reaction-avatar-ring: var(--bg-active);
  }

  .pin {
    flex: none;
    color: var(--text-dim);
  }

  .archive-search-note {
    margin: 4px 14px 8px;
    font-size: 0.84em;
    line-height: 1.35;
    color: var(--text-dim);
  }

  .pane.compact.searching {
    position: absolute;
    inset: 0 auto 0 0;
    /* The rail can be only 76px wide. Do not inherit its max-width while
       the search panel overlays the conversation. */
    width: min(clamp(340px, 24em, 420px), calc(100vw - 20px));
    max-width: none;
    height: 100%;
    z-index: var(--z-popover, 20);
    background: var(--glass-panel-solid);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    border-right: 1px solid var(--contour-edge);
    box-shadow: var(--glass-shadow);
  }

  :global(:root[data-eco="true"]) .pane.compact.searching,
  :global(:root[data-hq="false"]) .pane.compact.searching {
    background: var(--glass-panel-solid);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .pane.compact.searching,
    .fold-nav,
    .fold-nav-exit {
      background: var(--glass-panel-solid);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  @keyframes compact-search-in {
    from { opacity: 0.78; transform: translateX(-8px); }
    to { opacity: 1; transform: translateX(0); }
  }
  .pane.compact.searching {
    animation: compact-search-in var(--dur-ui) cubic-bezier(0.2, 0.72, 0.22, 1);
  }

  .pane.compact.searching header {
    justify-content: flex-start;
    padding: 8px 12px;
  }

  .pane.compact.searching .compact-search {
    position: static;
    width: 100%;
  }

  .compact:not(.searching) header {
    justify-content: center;
    flex-wrap: wrap;
    gap: 4px;
    padding: 8px 4px;
  }

  .compact:not(.searching) header .icon,
  .compact:not(.searching) header :global(.local-channels-btn.compact) {
    position: relative;
    width: 30px;
    height: 30px;
    padding: 0;
  }

  .folder-menu-btn.filtered {
    color: var(--accent);
  }

  .folder-active-dot {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
  }

  .compact:not(.searching) .list :global(.viewport) {
    scrollbar-width: none;
  }

  .compact:not(.searching) .list :global(.viewport::-webkit-scrollbar) {
    display: none;
  }

  .compact:not(.searching) .dialog {
    width: calc(100% - 12px);
    margin: 2px 6px;
    justify-content: flex-start;
    gap: 0;
    padding: 0 8px;
    border-radius: 16px;
  }

  /* Only virtual rows have a fixed-height wrapper. The archive is a direct
     child of the list and keeps its density-based height. */
  .compact:not(.searching) .dialog:not(.archive) {
    height: calc(100% - 4px);
  }

  .compact:not(.searching) .body {
    opacity: 0;
    pointer-events: none;
    width: 0;
    flex: 0 0 0;
    overflow: hidden;
    transform: translateX(-6px);
  }

  /* Choreographed morph into compact rail */
  .pane.compact.morphing:not(.searching) header > button {
    animation: ox-compact-icon-in var(--dur-reveal) cubic-bezier(0.22, 1, 0.36, 1) backwards;
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(2) {
    animation-delay: calc(20ms * var(--anim-speed-scale, 1));
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(3) {
    animation-delay: calc(40ms * var(--anim-speed-scale, 1));
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(4) {
    animation-delay: calc(60ms * var(--anim-speed-scale, 1));
  }

  .pane.compact.morphing:not(.searching) .badge {
    animation: ox-compact-badge-pop var(--dur-reveal) cubic-bezier(0.22, 1, 0.36, 1) calc(60ms * var(--anim-speed-scale, 1)) backwards;
  }

  /* Choreographed morph expanding back to full sidebar */
  .pane:not(.compact).morphing header > :is(.search, .local-channels-btn) {
    animation: ox-expand-search-in var(--dur-modal) cubic-bezier(0.22, 1, 0.36, 1) backwards;
  }

  @keyframes ox-compact-icon-in {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.84);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes ox-compact-badge-pop {
    0% {
      opacity: 0;
      transform: scale(0.35);
    }
    68% {
      opacity: 1;
      transform: scale(1.1);
    }
    100% {
      opacity: 1;
      transform: scale(1);
    }
  }

  @keyframes ox-expand-search-in {
    from {
      opacity: 0;
      transform: scaleX(0.76);
      transform-origin: left center;
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .tab.folder-hold-charging {
    animation: none;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .pane.morphing :is(header > button, .badge, .search) {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
  }

  @media (prefers-reduced-motion: reduce) {
    header,
    .icon,
    .search,
    .local-channels-btn,
    .retry,
    .archive-icon,
    .fold-nav,
    .folder-pill,
    .tab,
    .folders-manage-btn,
    .folders-wrap.side,
    .dialog,
    .archive,
    .body,
    .preview.spoiler-blur {
      transition: none !important;
    }

    .tab.folder-hold-charging {
      animation: none;
    }

    .pane.compact.morphing:not(.searching) header > button,
    .pane.compact.morphing:not(.searching) .badge,
    .pane:not(.compact).morphing header > :is(.search, .local-channels-btn) {
      animation-duration: 0s !important;
      animation-delay: 0s !important;
    }
  }

  .compact:not(.searching) .offline {
    padding: 4px 5px;
  }

  .compact:not(.searching) .offline-action {
    flex-direction: column;
    gap: 2px;
    padding: 4px 2px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  .compact:not(.searching) .error {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 6px 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
  }

  .compact:not(.searching) .placeholder {
    padding: 20px 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
  }

  .menu-trigger-btn {
    position: relative;
  }

  .menu-update-dot {
    position: absolute;
    top: 5px;
    right: 5px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--icon-gradient-start, var(--accent));
    box-shadow: 0 0 0 2px var(--bg);
    pointer-events: none;
  }

  .badge {
    position: absolute;
    top: -3px;
    right: -6px;
    min-width: 18px;
    padding: 1px 5px;
    border-radius: 9px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 16px;
    box-shadow: 0 0 0 2px var(--glass-panel-solid);
  }

  .dialog:hover .badge {
    box-shadow: 0 0 0 2px var(--bg-hover);
  }

  .dialog.active .badge {
    box-shadow: 0 0 0 2px var(--bg-active);
  }

  .preview.spoiler-blur {
    filter: blur(5.5px);
    user-select: none;
    transition: filter 150ms ease;
  }

  .ghost-header-btn.active {
    color: var(--text);
    border-color: var(--border);
    background: var(--hover-quiet-active);
    box-shadow: inset 0 1px rgb(255 255 255 / 28%);
  }

  .ghost-header-btn.revealed {
    box-shadow: inset 0 0 0 1.5px var(--accent);
  }

  .ghost-header-btn.holding {
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--accent) 70%, transparent);
    opacity: 0.78;
  }

  .stories-strip {
    flex: none;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 10px 8px;
    overflow-x: auto;
    overflow-y: visible;
    scrollbar-width: none;
    border-bottom: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.06));
  }

  .stories-strip::-webkit-scrollbar {
    display: none;
  }

  .story-pill {
    flex: none;
    width: 56px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    border: 0;
    background: transparent;
    color: var(--text);
    padding: 0;
    cursor: pointer;
  }

  .story-ring {
    flex: none;
    width: 44px;
    height: 44px;
    box-sizing: border-box;
    border-radius: 50%;
    padding: 2px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 2px solid color-mix(in srgb, var(--text-dim) 42%, transparent);
    background: transparent;
    transition: border-color 150ms ease, box-shadow 150ms ease;
  }

  .story-pill.unread .story-ring {
    border-color: var(--accent);
  }

  .story-pill:hover .story-ring {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 26%, transparent);
  }

  .story-name {
    max-width: 54px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .search-filter-tabs {
    display: flex;
    gap: 5px;
    padding: 4px 10px 8px;
    overflow-x: auto;
    scrollbar-width: none;
  }

  .search-filter-tabs::-webkit-scrollbar {
    display: none;
  }

  .search-filter-tab {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: none;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.1));
    background: color-mix(in srgb, var(--bg-input) 70%, transparent);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .search-filter-tab:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .search-filter-tab:hover {
    color: var(--text);
  }

  .search-filter-tab.active {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    border-color: var(--accent);
    color: var(--text);
    font-weight: 600;
  }

  .voice-unread-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--accent);
    flex: none;
    margin-right: 4px;
  }

  .dialog.active .voice-unread-dot {
    background: #fff;
  }
</style>
