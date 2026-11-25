<script module lang="ts">
  import { dialogTitle, folderMatcher, type Dialog, type Folder } from "../lib/ipc";

  export function folderPreferenceKey(slot: string | undefined): string | null {
    return slot ? `${slot}:folder` : null;
  }

  /** Lower-cased titles, computed once per Dialog object: a search keystroke
   * must not re-lower every title of the list. A patched dialog is a new
   * object, so its entry simply falls out of the WeakMap; nothing leaks.
   * INVARIANT: dialogs are immutable rows — every update path replaces the
   * object (dialogBatch.patchIn/liftIn, loadPage's IPC rows). Assigning a
   * title in place would leave this cache stale. */
  const lowerTitleCache = new WeakMap<Dialog, string>();

  function lowerTitle(d: Dialog): string {
    let lower = lowerTitleCache.get(d);
    if (lower === undefined) {
      lower = dialogTitle(d).toLocaleLowerCase();
      lowerTitleCache.set(d, lower);
    }
    return lower;
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import { formatCount, formatListDate, isOnline, previewText, typingText, type TypingState, api, kindLabel, type FoundMessage, type FoundChat, describeError } from "../lib/ipc";
  import { openMenu } from "../lib/menu.svelte";
  import { layerAboveCompactSearchOpen, modalOpen } from "../lib/overlay";
  import { settings } from "../lib/settings.svelte";
  import { createPillSpring, liquidGlass, squish } from "../lib/liquidGlass";
  import VirtualList from "../lib/VirtualList.svelte";
  import Avatar from "../lib/Avatar.svelte";
  import BirthdaysPill from "../lib/BirthdaysPill.svelte";
  import Icon from "../lib/Icon.svelte";

  let {
    dialogs,
    activeId,
    now,
    loading,
    error,
    online,
    onopen,
    onend,
    onmenu,
    onmarkread,
    oninfo,
    onpin,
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
    slot = undefined,
    showArchive = $bindable(false),
    folderId = $bindable<number | undefined>(),
    visibleDialogs = $bindable<Dialog[] | undefined>(),
    onvisiblechange,
    localChannelsUnread = 0,
    onopenlocalchannels,
  }: {
    onpin: (dialog: Dialog) => void;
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
    dialogs: Dialog[];
    activeId: number | null;
    /** Unix seconds, for expiring online dots. */
    now: number;
    loading: boolean;
    error: string;
    online: boolean;
    onopen: (dialog: Dialog) => void;
    onend: () => void;
    /** The hamburger button was pressed. */
    onmenu: () => void;
    onmarkread: (dialog: Dialog) => void;
    oninfo: (dialog: Dialog) => void;
  } = $props();

  const avatarSize = $derived(settings.listDensity === "compact" ? 40 : 48);
  const rowHeight = $derived(
    Math.round(
      (settings.listDensity === "compact" ? 54 : 66) *
        Math.max(1, Math.min(1.45, settings.textScalePct / 100)),
    ),
  );

  /** The Archive folder is a separate list, as in official clients. */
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

  // The backend is the source of truth: load the persisted exceptions once,
  // so a chat the user excepted in an earlier session shows the right label
  // right away (not only after a fresh toggle).
  $effect(() => {
    const currentSlot = slot;
    let live = true;
    ghostExcepted = new Set();
    ghostTypingExcepted = new Set();
    ghostTouched.clear();
    ghostTypingTouched.clear();

    api.ghostExceptions(currentSlot).then(
      (ids) => {
        if (!live || currentSlot !== slot) return;
        const loaded = new Set(ids);
        for (const id of ghostTouched) {
          if (ghostExcepted.has(id)) loaded.add(id);
          else loaded.delete(id);
        }
        ghostExcepted = loaded;
      },
      () => {},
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
      () => {},
    );
    return () => {
      live = false;
    };
  });

  let query = $state("");
  let compactSearchOpen = $state(false);
  let compactSearchInput = $state<HTMLInputElement>();
  let compactSearchButton = $state<HTMLButtonElement>();
  let paneEl = $state<HTMLDivElement>();

  $effect(() => {
    if (!compact && compactSearchOpen) compactSearchOpen = false;
  });

  function openCompactSearch() {
    compactSearchOpen = true;
    void tick().then(() => compactSearchInput?.focus());
  }

  function closeCompactSearch(restoreFocus = true) {
    compactSearchOpen = false;
    query = "";
    if (restoreFocus) void tick().then(() => compactSearchButton?.focus());
  }

  /** Handles Ctrl+1..9 folder switching and Escape closing compact search. */
  function handleWindowKeydown(event: KeyboardEvent) {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      folders.length > 0 &&
      /^Digit[1-9]$/.test(event.code) &&
      !modalOpen()
    ) {
      const index = Number(event.code.slice(5)) - 1;
      if (index === 0) {
        event.preventDefault();
        chooseFolder(0);
        return;
      }
      const targetFolder = folders[index - 1];
      if (targetFolder) {
        event.preventDefault();
        chooseFolder(targetFolder.id);
        return;
      }
    }
    if (event.key !== "Escape" || !compactSearchOpen) return;
    // A layer above the sidebar (menu/Confirm/picker/viewer/chat search/
    // drawer/modal) owns this key. Without this guard the window-capture
    // listener swallowed the first Escape meant for that layer.
    if (layerAboveCompactSearchOpen()) {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    closeCompactSearch();
  }

  const dialogSummary = $derived.by(() => {
    let archivedCount = 0;
    const unreadDialogs: Dialog[] = [];
    const trackUnread = folders.length > 0;
    for (const d of dialogs) {
      if (d.archived) archivedCount += 1;
      if (trackUnread && d.unread > 0 && !d.muted) unreadDialogs.push(d);
    }
    return { archivedCount, unreadDialogs };
  });
  const archivedCount = $derived(dialogSummary.archivedCount);
  // Local titles match immediately. Remote message search has an explicit
  // lifecycle so a transport failure can never masquerade as zero results.
  type SearchState = "idle" | "loading" | "results" | "empty" | "error";
  let found = $state.raw<FoundMessage[]>([]);
  let people = $state.raw<FoundChat[]>([]);
  let remoteSearch = $state<SearchState>("idle");
  let searchError = $state("");
  let searchRetry = $state(0);
  let searchSequence = 0;
  $effect(() => {
    const needle = query.trim();
    void searchRetry;
    const sequence = ++searchSequence;
    found = [];
    people = [];
    searchError = "";
    if (needle.length < 2) {
      remoteSearch = "idle";
      return;
    }
    remoteSearch = "loading";
    let live = true;
    const timer = setTimeout(() => {
      api.searchPeople(needle, slot).then(
        (list) => {
          if (live && sequence === searchSequence) people = list ?? [];
        },
        () => {},
      );
      api.searchGlobal(needle, slot).then(
        (list) => {
          if (!live || sequence !== searchSequence) return;
          found = list;
          remoteSearch = list.length > 0 ? "results" : "empty";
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
  // The persisted or newly chosen folder may live off the strip's edge: bring
  // its tab into view after the DOM updates (including "Все чаты" when 0).
  $effect(() => {
    const targetFolderId = activeFolderId;
    void folders.length;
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
  /** Unread chats per folder, for the tab badges. */
  const folderUnread = $derived.by(() => {
    const badges: Record<number, number> = {};
    // No tabs, no badges: skip the dialog scan entirely (the empty object is
    // the same result the loop below would produce).
    if (folders.length === 0) return badges;
    // Badges only ever count unread, unmuted chats, pre-filtered in
    // dialogSummary's single pass over dialogs.
    const { unreadDialogs } = dialogSummary;
    for (const f of folders) {
      // The same matcher as the list below: a badge can never disagree with
      // the rows it counts.
      const belongs = folderMatcher(f);
      let count = 0;
      for (const d of unreadDialogs) if (belongs(d)) count += 1;
      badges[f.id] = count;
    }
    return badges;
  });

  /** A vertical mouse wheel scrolls the tab strip sideways. */
  function sideways(strip: HTMLElement) {
    if (settings.folderPosition === "side") return;
    const onwheel = (event: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth || event.deltaX !== 0) return;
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
    canScrollLeft = strip.scrollLeft > 0;
    canScrollRight = strip.scrollLeft + strip.clientWidth < strip.scrollWidth;
  }

  // The attach-phase ResizeObserver only knows the tabs mounted with it; a
  // folder created later (or a badge growth widening the strip) fires no
  // scroll event, so the arrows would stay stale until the first real
  // scroll. Folder changes re-read the geometry once the DOM settles.
  $effect(() => {
    void folders.length;
    void folderUnread;
    const strip = stripEl;
    if (!strip) return;
    measureScroll(strip);
  });

  /** Drag-to-scroll when overflowing from non-active space, or elastic Liquid
   *  Glass pill pull + magnetic tab scrubbing when dragging the active pill or
   *  when the strip does not overflow on the main axis. */
  function foldersDrag(strip: HTMLElement) {
    type DragAnchor = {
      x: number;
      y: number;
      left: number;
      top: number;
      vertical: boolean;
      mode: "pan" | "scrub";
      lastFolderId: number;
    };
    let anchor: DragAnchor | null = null;
    let moved = false;
    let pointerId: number | null = null;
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
    const onpointerdown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      const isSideAxis = settings.folderPosition === "side";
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
        left: strip.scrollLeft,
        top: strip.scrollTop,
        vertical,
        mode,
        lastFolderId: activeFolderId,
      };
      moved = false;
      pointerId = event.pointerId;
    };
    const onpointermove = (event: PointerEvent) => {
      if (!anchor) return;
      if (!moved) {
        if (Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) <= 4) return;
        moved = true;
        try {
          strip.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic test events may omit active pointer capture.
        }
      }
      event.preventDefault();
      if (anchor.mode === "scrub") {
        const isSideAxis = settings.folderPosition === "side";
        const hovered = findTabAt(event.clientX, event.clientY, isSideAxis);
        const hoveredId = hovered ? Number(hovered.dataset.folderId) : Number.NaN;
        if (Number.isFinite(hoveredId) && hoveredId !== anchor.lastFolderId) {
          anchor.lastFolderId = hoveredId;
          anchor.x = event.clientX;
          anchor.y = event.clientY;
          chooseFolder(hoveredId);
          return;
        }
        const rawDelta = isSideAxis ? event.clientY - anchor.y : event.clientX - anchor.x;
        const dampedDelta = Math.tanh(rawDelta / 60) * 28;
        const stretch = 1 + Math.min(0.22, Math.abs(rawDelta) * 0.004);
        pillSpring?.setDragOffset(dampedDelta, stretch);
        return;
      }
      if (anchor.vertical) {
        strip.scrollTop = anchor.top - (event.clientY - anchor.y);
      } else {
        strip.scrollLeft = anchor.left - (event.clientX - anchor.x);
      }
    };
    const resetDrag = () => {
      if (anchor?.mode === "scrub") {
        pillSpring?.clearDragOffset();
      }
      releaseCapture();
      anchor = null;
      moved = false;
    };
    const onpointerup = () => {
      if (moved) {
        // The release over a tab replays a click; eat exactly that one (the
        // flag is removed before the next interaction can matter).
        strip.addEventListener("click", swallowClick, { capture: true, once: true });
        setTimeout(() => strip.removeEventListener("click", swallowClick, { capture: true }), 0);
      }
      resetDrag();
    };
    const onlostcapture = () => {
      if (anchor) resetDrag();
    };
    strip.addEventListener("pointerdown", onpointerdown);
    strip.addEventListener("pointermove", onpointermove);
    strip.addEventListener("pointerup", onpointerup);
    strip.addEventListener("pointercancel", resetDrag);
    strip.addEventListener("lostpointercapture", onlostcapture);
    return () => {
      resetDrag();
      strip.removeEventListener("pointerdown", onpointerdown);
      strip.removeEventListener("pointermove", onpointermove);
      strip.removeEventListener("pointerup", onpointerup);
      strip.removeEventListener("pointercancel", resetDrag);
      strip.removeEventListener("lostpointercapture", onlostcapture);
      strip.removeEventListener("click", swallowClick, { capture: true });
    };
  }

  function foldersChrome(strip: HTMLElement) {
    let measureRaf = 0;
    const scheduleMeasure = () => {
      if (measureRaf) return;
      measureRaf = requestAnimationFrame(() => {
        measureRaf = 0;
        measureScroll(strip);
      });
    };
    const onscroll = () => measureScroll(strip);
    strip.addEventListener("scroll", onscroll, { passive: true });
    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>(".tab")) observer.observe(tab);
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
    strip.scrollBy({ left: direction * strip.clientWidth * 0.8, behavior: "smooth" });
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

    if (settings.folderPosition === "side") {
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
  }

  let stripEl = $state<HTMLElement>();
  let pillEl = $state<HTMLElement>();
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillFolder: number | null = null;

  $effect(() => {
    const strip = stripEl;
    const pill = pillEl;
    const axis: "x" | "y" = settings.folderPosition === "side" ? "y" : "x";
    if (!strip || !pill) {
      pillSpring = null;
      lastPillFolder = null;
      return;
    }
    const spring = createPillSpring(strip, pill, axis);
    pillSpring = spring;
    lastPillFolder = activeFolderId;

    let syncRaf = 0;
    const syncImmediate = () => {
      spring.sync(strip.querySelector<HTMLElement>(".tab.on"), true);
    };
    const scheduleSync = () => {
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncImmediate();
        measureScroll(strip);
      });
    };

    syncImmediate();

    const observer = new ResizeObserver(scheduleSync);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>(".tab")) observer.observe(tab);

    return () => {
      if (syncRaf) cancelAnimationFrame(syncRaf);
      observer.disconnect();
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
    };
  });

  $effect(() => {
    const currentFolder = activeFolderId;
    void folders;
    void folderUnread;
    const strip = stripEl;
    const spring = pillSpring;
    if (!strip || !spring) return;
    const immediate = lastPillFolder === currentFolder;
    lastPillFolder = currentFolder;
    spring.sync(strip.querySelector<HTMLElement>(".tab.on"), immediate);
  });

  /** Compiled once per selected folder, shared by the list filter. Null while
   * "Все чаты" is active. */
  const activeFolderMatcher = $derived(folder ? folderMatcher(folder) : null);

  const shown = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    // Searching looks through every chat, archived or not.
    if (needle) {
      return dialogs.filter((dialog) => lowerTitle(dialog).includes(needle));
    }
    if (activeFolderMatcher && !showArchive) return dialogs.filter(activeFolderMatcher);
    return dialogs.filter((dialog) => dialog.archived === showArchive);
  });

  const hasFolders = $derived(folders.length > 0 && !query.trim());
  const isSide = $derived(settings.folderPosition === "side");
  const showFolders = $derived(hasFolders && (!compact || compactSearchOpen || !isSide));

  $effect(() => {
    visibleDialogs = shown;
    onvisiblechange?.(shown);
  });

  const searchStatus = $derived.by<SearchState>(() => {
    const needle = query.trim();
    if (needle.length === 0) return "idle";
    if (needle.length < 2) return shown.length > 0 ? "results" : "idle";
    if (remoteSearch === "loading" || remoteSearch === "error") return remoteSearch;
    return shown.length > 0 || people.length > 0 || found.length > 0 ? "results" : "empty";
  });

  function retrySearch() {
    if (query.trim().length >= 2) searchRetry += 1;
  }

  function chatsWord(count: number): string {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return "чатов";
    if (ones === 1) return "чат";
    if (ones >= 2 && ones <= 4) return "чата";
    return "чатов";
  }

  function menuFor(event: MouseEvent, dialog: Dialog) {
    openMenu(event, [
      { label: "Открыть", icon: "open", action: () => onopen(dialog) },
      {
        label: dialog.pinned ? "Открепить" : "Закрепить",
        icon: dialog.pinned ? "unpin" : "pin",
        action: () => onpin(dialog),
      },
      dialog.unread > 0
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
              icon: dialog.muted ? "unmute" : "mute",
              action: () => onmute(dialog),
            },
          ]),
      {
        // ghost_exceptions = chats where read receipts are ALLOWED even when
        // the global ghost_read switch is on. So "allow here" = add exception.
        label: ghostExcepted.has(dialog.id)
          ? "Не отправлять прочтение здесь"
          : "Отправлять прочтения здесь",
        icon: "read",
        action: () => {
          const next = !ghostExcepted.has(dialog.id);
          const updated = new Set(ghostExcepted);
          if (next) updated.add(dialog.id);
          else updated.delete(dialog.id);
          ghostExcepted = updated;
          ghostTouched.add(dialog.id);
          api.ghostException(dialog.id, next, slot).catch(() => {
            // Revert the optimistic toggle on failure.
            const reverted = new Set(ghostExcepted);
            if (next) reverted.delete(dialog.id);
            else reverted.add(dialog.id);
            ghostExcepted = reverted;
          });
        },
      },
      {
        // ghost_typing_exceptions = chats where the typing notice is still
        // SENT even when the global ghost_typing switch is on. So "show
        // here" = add exception, mirroring the read-receipt toggle above.
        label: ghostTypingExcepted.has(dialog.id)
          ? "Не показывать печатание здесь"
          : "Показывать печатание здесь",
        icon: "edit",
        action: () => {
          const next = !ghostTypingExcepted.has(dialog.id);
          const updated = new Set(ghostTypingExcepted);
          if (next) updated.add(dialog.id);
          else updated.delete(dialog.id);
          ghostTypingExcepted = updated;
          ghostTypingTouched.add(dialog.id);
          api.ghostTypingException(dialog.id, next, slot).catch(() => {
            // Revert the optimistic toggle on failure.
            const reverted = new Set(ghostTypingExcepted);
            if (next) reverted.delete(dialog.id);
            else reverted.add(dialog.id);
            ghostTypingExcepted = reverted;
          });
        },
      },
      { label: "Информация", icon: "info", action: () => oninfo(dialog) },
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

{#snippet dialogRow(dialog: Dialog)}
  <button
    type="button"
    class="dialog"
    class:active={dialog.id === activeId}
    aria-current={dialog.id === activeId ? "true" : undefined}
    title={compact && !compactSearchOpen ? dialogTitle(dialog) : undefined}
    onclick={() => {
      onopen(dialog);
      if (compactSearchOpen) closeCompactSearch(false);
    }}
    oncontextmenu={(event) => menuFor(event, dialog)}
  >
    <span class="ava">
      <Avatar
        peerId={dialog.id}
        photoId={dialog.photoId}
        title={dialogTitle(dialog)}
        saved={dialog.kind === "saved"}
        size={avatarSize}
        {slot}
      />
      {#if isOnline(dialog.presence, now)}<span class="online"></span>{/if}
      {#if compact && !compactSearchOpen && dialog.unread > 0}
        <span class="unread badge">{dialog.unread > 99 ? "99+" : dialog.unread}</span>
      {/if}
    </span>
    {#if !compact || compactSearchOpen}
    <span class="body">
      <span class="top">
        <span class="title">{dialogTitle(dialog)}</span>
        {#if dialog.muted}
          <svg class="muted-icon" viewBox="0 0 24 24" width="14" height="14" aria-label="Без звука">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M11 5 6 9H3v6h3l5 4V5zM16 9l5 6M21 9l-5 6"
            />
          </svg>
        {/if}
        {#if dialog.lastOutgoing && (dialog.kind === "user" || dialog.kind === "group")}
          {@const read = dialog.lastId > 0 && dialog.lastId <= dialog.readOutbox}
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
        <span class="date">{formatListDate(dialog.lastDate)}</span>
      </span>
      <span class="bottom">
        <span class="preview">
          {#if typing[dialog.id]}<span class="typing">{typingText(typing[dialog.id].action)}</span
            >{:else if drafts[dialog.id] && dialog.id !== activeId}<span class="draft">Черновик: </span
            >{drafts[dialog.id].replace(/\s+/g, " ")}{:else}
          {#if dialog.lastOutgoing && dialog.kind !== "saved" && dialog.kind !== "user"}<span class="you"
              >{"Вы: "}</span
            >{/if}{previewText(dialog.lastText)}
          {/if}
        </span>
        {#if dialog.unreadReactions > 0}
          <span class="reaction-badge" aria-label="Новые реакции">
            <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"
              ><path
                fill="currentColor"
                d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 3 4.5 6.7 4.5c2.1 0 3.6 1.2 5.3 3 1.7-1.8 3.2-3 5.3-3 3.7 0 5.8 3.9 4.3 7.3C19.5 16.4 12 21 12 21z"
              /></svg
            >
          </span>
        {/if}
        {#if dialog.unread > 0}
          <span class="unread" class:quiet={dialog.muted}>{dialog.unread > 999 ? "999+" : dialog.unread}</span>
        {:else if dialog.pinned}
          <svg class="pin" viewBox="0 0 24 24" width="14" height="14" aria-label="Закреплён">
            <path
              fill="currentColor"
              d="M14 3l7 7-3 1-3 3 .5 4.5L14 20l-4-4-5 5v-1.5L9.5 15l-4-4 1.5-1.5L11.5 10l3-3 .5-3z"
            />
          </svg>
        {/if}
      </span>
    </span>
    {/if}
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

<div class="pane" class:compact class:searching={compact && compactSearchOpen} bind:this={paneEl}>
  <header>
    {#if compact && compactSearchOpen}
      <div class="compact-search glass-panel">
        <input
          class="search"
          type="search"
          bind:value={query}
          bind:this={compactSearchInput}
          placeholder="Поиск"
          aria-label="Поиск"
          spellcheck="false"
          onkeydown={(event) => {
            // Escape peels this layer only; Main and Chat defer to it.
            if (event.key === "Escape") {
              event.stopPropagation();
              closeCompactSearch();
            }
          }}
        />
        <button type="button" class="icon" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => closeCompactSearch()} aria-label="Закрыть поиск">
          <Icon name="close" size={20} strokeWidth={2} />
        </button>
      </div>
    {:else}
      {#if showArchive && !query}
        <button class="icon" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => (showArchive = false)} aria-label="Назад к чатам">
          <Icon name="chevron-left" size={20} strokeWidth={2} />
        </button>
      {:else}
        <button class="icon" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onmenu} aria-label="Меню">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              d="M4 7h16M4 12h16M4 17h16"
            />
          </svg>
        </button>
      {/if}
      {#if !compact}
        <input
          class="search"
          type="search"
          bind:value={query}
          placeholder={showArchive ? "Поиск в архиве" : "Поиск"}
          aria-label="Поиск"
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
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2" />
            <path d="m16 16 5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
          </svg>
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
          <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M4 11a9 9 0 0 1 9 9M4 4a16 16 0 0 1 16 16"
            />
            <circle cx="5" cy="19" r="1.5" fill="currentColor" />
          </svg>
          {#if !compact}
            <span>Локальные</span>
          {/if}
          {#if localChannelsUnread > 0}
            <span class="local-channels-badge">{formatCount(localChannelsUnread)}</span>
          {/if}
        </button>
      {/if}
    {/if}
  </header>

  {#if !compact && !query.trim() && settings.showBirthdaysPill}
    <BirthdaysPill {slot} onopenchat={(id) => onopenchat?.(id)} />
  {/if}

  {#if !online}
    <p class="offline">{compact ? "Нет сети" : "Нет соединения, переподключение…"}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  <div class="pane-body" class:side={showFolders && isSide}>
    {#if showFolders}
      <div
        class="folders-wrap"
        class:side={isSide}
        class:top={!isSide}
        class:can-left={canScrollLeft}
        class:can-right={canScrollRight}
      >
        <div
          class="folders"
          class:side={isSide}
          class:top={!isSide}
          role="tablist"
          aria-orientation={isSide ? "vertical" : "horizontal"}
          bind:this={stripEl}
          {@attach sideways}
          {@attach foldersDrag}
          {@attach foldersChrome}
        >
          <div
            class="folder-pill glass-surface"
            class:side={isSide}
            bind:this={pillEl}
            use:liquidGlass={{ tier: "capsule", chromatic: true }}
            aria-hidden="true"
          ></div>
          <button
            type="button"
            class="tab"
            role="tab"
            data-folder-id={0}
            aria-selected={activeFolderId === 0}
            class:on={activeFolderId === 0}
            title={isSide ? "Все чаты" : undefined}
            use:squish={{ scale: 0.96 }}
            onclick={() => chooseFolder(0)}
          >
            {#if isSide}
              <span class="tab-ico" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </span>
            {/if}
            <span class="tab-label">Все чаты</span>
          </button>
          {#each folders as f (f.id)}
            <button
              type="button"
              class="tab"
              role="tab"
              data-folder-id={f.id}
              aria-selected={activeFolderId === f.id}
              class:on={activeFolderId === f.id}
              title={f.title}
              use:squish={{ scale: 0.96 }}
              onclick={() => chooseFolder(f.id)}
            >
              {#if isSide}
                <span class="tab-ico" aria-hidden="true">
                  {#if f.emoticon}
                    {f.emoticon}
                  {:else}
                    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
                    </svg>
                  {/if}
                </span>
              {:else if f.emoticon}
                <span class="tab-ico-inline" aria-hidden="true">{f.emoticon}</span>
              {/if}
              <span class="tab-label">{f.title}</span>{#if folderUnread[f.id] > 0}<span class="tab-badge">{formatCount(folderUnread[f.id])}</span>{/if}
            </button>
          {/each}
        </div>
        {#if !isSide && canScrollLeft}
          <button class="fold-nav left" onclick={() => scrollFolders(-1)} aria-label="Прокрутить влево">
            <Icon name="chevron-left" size={16} strokeWidth={2} />
          </button>
        {/if}
        {#if !isSide && canScrollRight}
          <button class="fold-nav right" onclick={() => scrollFolders(1)} aria-label="Прокрутить вправо">
            <Icon name="chevron-right" size={16} strokeWidth={2} />
          </button>
        {/if}
      </div>
    {/if}

    <div class="pane-main">
      {#if archivedCount > 0 && !showArchive && !query}
        <button class="archive" title={compact ? "Архив" : undefined} onclick={() => (showArchive = true)}>
          <span class="archive-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="22" height="22">
              <path
                fill="currentColor"
                d="M4 4h16a1 1 0 0 1 1 1v3H3V5a1 1 0 0 1 1-1zm0 6h16v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9zm5 3v2h6v-2H9z"
              />
            </svg>
          </span>
          {#if !compact}
            <span class="body">
              <span class="title">Архив</span>
              <span class="preview">{formatCount(archivedCount)} {chatsWord(archivedCount)}</span>
            </span>
          {/if}
        </button>
      {/if}

      <div class="list">
        {#if query.trim()}
          <div class="results">
            {#each shown.slice(0, 30) as dialog (dialog.id)}
              <div class="result-row">{@render dialogRow(dialog)}</div>
            {/each}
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
                    <span class="top"><span class="title">{p.title || "Без названия"}</span></span>
                    <span class="bottom"><span class="preview">{kindLabel(p.kind)}</span></span>
                  </span>
                </button>
              {/each}
            {/if}
            {#if found.length > 0 || searchStatus === "loading"}
              <p class="section">Сообщения</p>
            {/if}
            {#each found as hit (hit.message.peerId + ":" + hit.message.id)}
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
                  title={hit.peer.title}
                  saved={hit.peer.kind === "saved"}
                  size={avatarSize}
                  {slot}
                />
                <span class="body">
                  <span class="top">
                    <span class="title">{hit.peer.kind === "saved" ? "Избранное" : hit.peer.title || "Без названия"}</span>
                    <span class="date">{formatListDate(hit.message.date)}</span>
                  </span>
                  <span class="bottom">
                    <span class="preview">{previewText(hit.message.text || kindLabel(hit.message.kind) || "")}</span>
                  </span>
                </span>
              </button>
            {/each}
            {#if searchStatus === "loading" && found.length === 0}
              <p class="dim placeholder" role="status">Поиск сообщений…</p>
            {:else if searchStatus === "error"}
              <div class="search-error" role="alert">
                <p>{searchError}</p>
                <button class="retry" onclick={retrySearch}>Повторить</button>
              </div>
            {:else if searchStatus === "empty"}
              <p class="dim placeholder">Ничего не найдено</p>
            {:else if searchStatus === "idle" && query.trim()}
              <p class="dim placeholder">Введите ещё хотя бы один символ</p>
            {/if}
          </div>
        {:else if shown.length === 0}
          <p class="dim placeholder">
            {query ? "Ничего не найдено" : loading ? "Загрузка чатов…" : "Чатов нет"}
          </p>
        {:else}
          {#key `${slot ?? "account-remount"}:${activeFolderId}:${showArchive}`}
            <div class="list-stage">
              <VirtualList items={shown} {rowHeight} key={(dialog) => dialog.id} {onend}>
                {#snippet row(dialog)}{@render dialogRow(dialog)}{/snippet}
              </VirtualList>
            </div>
          {/key}
        {/if}
      </div>
    </div>
  </div>
</div>

<svelte:window onkeydowncapture={handleWindowKeydown} />

<style>
  .pane {
    height: 100%;
    min-width: 0;
    max-width: 100%;
    display: flex;
    flex-direction: column;
    font-size: calc(14.5px * var(--ui-scale, 1));
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 52px;
    padding: 8px 10px;
  }

  .icon {
    flex: none;
    width: 36px;
    height: 36px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
  }

  .icon:hover {
    background: var(--bg-hover);
  }

  .search {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 14px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
  }

  .search:focus {
    border-color: var(--accent);
  }

  .local-channels-btn {
    position: relative;
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 34px;
    padding: 0 10px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .local-channels-btn:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--contour-edge));
  }

  .local-channels-btn.compact {
    width: 34px;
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
    font-size: 10.5px;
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
    font-size: 9.5px;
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
    border-radius: 16px;
    background: var(--bg-input);
    color: var(--accent);
  }

  .offline {
    flex: none;
    margin: 0;
    padding: 5px 10px;
    background: var(--warning-bg);
    color: var(--warning-fg);
    font-size: 12px;
    text-align: center;
  }

  .error {
    flex: none;
    margin: 0;
    padding: 6px 12px;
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
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .list-stage {
    height: 100%;
    min-height: 0;
    animation: folder-list-in 150ms var(--ease-out-expo) both;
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

  @media (prefers-reduced-motion: reduce) {
    .list-stage {
      animation: none;
    }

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
    margin: 0 6px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 10px;
    border: none;
    border-radius: 14px;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .dialog {
    height: 100%;
  }

  .archive {
    flex: none;
    height: 66px;
  }

  .archive-icon {
    flex: none;
    width: 48px;
    height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: var(--bg-input);
    color: var(--text-dim);
  }

  .dialog:hover,
  .archive:hover {
    background: var(--bg-hover);
  }

  .dialog.active {
    background: var(--bg-active);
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
  }

  .top,
  .bottom {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .title,
  .preview {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .title {
    font-weight: 600;
  }

  .preview,
  .date {
    color: var(--text-dim);
  }

  .ticks {
    flex: none;
    margin-right: -4px;
    fill: none;
    stroke: var(--accent);
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .dialog.active .ticks {
    stroke: #fff;
  }

  :global(:root[data-theme="light"]) .dialog.active .ticks {
    stroke: #071c30;
  }

  .date {
    flex: none;
    font-size: 12px;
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
    color: #092540;
  }

  .folders-wrap {
    position: relative;
    flex: none;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: color-mix(in srgb, var(--bg-raised) 82%, transparent);
    border: 1px solid var(--contour-edge);
  }

  :global(:root[data-theme="light"]) .folders-wrap {
    background: color-mix(in srgb, var(--bg-raised) 86%, transparent);
    border-color: var(--contour-edge);
  }

  :global(:root[data-eco="true"]) .folders-wrap,
  :global(:root[data-hq="false"]) .folders-wrap {
    background: var(--glass-panel-solid);
    box-shadow: none;
  }

  :global(:root[data-theme="light"][data-eco="true"]) .folders-wrap,
  :global(:root[data-theme="light"][data-hq="false"]) .folders-wrap {
    border-color: var(--border);
  }

  @media (prefers-reduced-transparency: reduce) {
    .folders-wrap {
      background: var(--glass-panel-solid);
      box-shadow: none;
    }

    :global(:root[data-theme="light"]) .folders-wrap {
      border-color: var(--border);
    }
  }

  .folders-wrap.top {
    width: auto;
    margin: 4px 10px 6px;
    border-radius: 999px;
    box-shadow: inset 0 1px 0 var(--contour-mid);
  }

  .folders-wrap.side {
    width: 76px;
    height: auto;
    align-self: stretch;
    margin: 8px 0 8px 8px;
    border-radius: 22px;
    display: flex;
    flex-direction: column;
    box-shadow: inset 0 1px 0 var(--contour-mid);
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
    width: 100%;
    max-width: 100%;
    gap: 4px;
    padding: 4px 6px;
    overflow-x: auto;
    border-bottom: none;
    font-size: calc(13px * var(--ui-scale, 1));
  }

  .folders.side {
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: 4px;
    margin: 0;
    padding: 8px 6px;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    border: none;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .folders-wrap.top.can-left .folders {
    mask-image: linear-gradient(to right, transparent, #000 24px);
  }

  .folders-wrap.top.can-right .folders {
    mask-image: linear-gradient(to left, transparent, #000 24px);
  }

  .folders-wrap.top.can-left.can-right .folders {
    mask-image: linear-gradient(to right, transparent, #000 24px, #000 calc(100% - 24px), transparent);
  }

  /* Hover arrows over the masked edges; touch and wheel scroll natively. */
  .fold-nav {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 2;
    width: 28px;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--glass-panel-solid);
    color: var(--text-dim);
    display: none;
    align-items: center;
    justify-content: center;
  }

  .fold-nav.left {
    left: 0;
    justify-content: flex-start;
    padding-left: 2px;
  }

  .fold-nav.right {
    right: 0;
    justify-content: flex-end;
    padding-right: 2px;
  }

  .folders-wrap:hover .fold-nav,
  .folders-wrap:focus-within .fold-nav {
    display: flex;
  }

  .fold-nav:hover {
    color: var(--text);
  }

  .folder-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 18%, color-mix(in srgb, #fff 10%, var(--glass-bg)));
    background-image: linear-gradient(
      165deg,
      color-mix(in srgb, var(--contour-top) 30%, transparent) 0%,
      transparent 48%,
      color-mix(in srgb, var(--irid-violet) 22%, transparent) 100%
    );
    box-shadow:
      0 6px 16px rgb(0 0 0 / 18%),
      0 0 12px color-mix(in srgb, var(--accent) 16%, transparent),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 95%, #fff 25%),
      inset 1px 0 0.5px var(--irid-cyan),
      inset -1px 0 0.5px var(--irid-violet),
      inset 0 0 0 1px color-mix(in srgb, var(--accent) 30%, var(--contour-edge));
  }

  :global(:root[data-theme="light"]) .folder-pill {
    background: color-mix(in srgb, var(--accent) 12%, rgb(255 255 255 / 90%));
    box-shadow:
      0 5px 14px rgb(15 28 46 / 9%),
      0 0 10px color-mix(in srgb, var(--accent) 14%, transparent),
      inset 0 1px 0.5px rgb(255 255 255 / 98%),
      inset 1px 0 0.5px var(--irid-cyan),
      inset -1px 0 0.5px var(--irid-violet),
      inset 0 0 0 1px color-mix(in srgb, var(--accent) 24%, rgb(15 28 46 / 10%));
  }

  .folder-pill.side {
    border-radius: 16px;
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
    transition: color 180ms ease, background-color 180ms ease;
  }

  .tab:hover:not(.on) {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .folders .tab:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1.5px var(--accent);
  }

  .folders .tab.on:focus-visible {
    box-shadow: none;
  }

  .folders.top .tab {
    gap: 6px;
    padding: 6px 10px;
    border-radius: 999px;
    font-size: calc(13px * var(--ui-scale, 1));
    white-space: nowrap;
  }

  .folders.side .tab {
    width: 100%;
    flex-direction: column;
    justify-content: center;
    gap: 3px;
    padding: 8px 4px;
    border-radius: 16px;
  }

  .tab-ico {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    font-size: 18px;
    line-height: 1;
    transition: transform 220ms var(--ease-out-expo), color 180ms ease;
  }

  .tab.on .tab-ico {
    transform: translateY(-1px) scale(1.04);
  }

  .tab-ico-inline {
    font-size: 13px;
    line-height: 1;
  }

  .folders.side .tab-label {
    width: 100%;
    padding: 0 2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-align: center;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.2;
  }

  .tab.on {
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .tab.on {
    color: var(--accent);
  }

  .tab-badge {
    min-width: 18px;
    padding: 0 5px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
    line-height: 18px;
    text-align: center;
  }

  .tab:not(.on) .tab-badge {
    background: var(--text-dim);
    color: var(--bg-raised);
  }

  .folders.side .tab-badge {
    position: absolute;
    top: 4px;
    right: 5px;
    z-index: 2;
    min-width: 15px;
    height: 15px;
    padding: 0 4px;
    font-size: 9.5px;
    line-height: 15px;
    border-radius: 999px;
    font-weight: 700;
    background: var(--accent);
    color: var(--accent-text);
    box-shadow: 0 0 0 2px var(--glass-panel-solid), 0 1px 4px rgb(0 0 0 / 22%);
  }

  .folders.side .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 14%, var(--glass-bg-elevated));
    color: var(--text);
    box-shadow:
      0 0 0 2px var(--glass-panel-solid),
      0 1px 4px rgb(0 0 0 / 20%);
  }

  .results {
    height: 100%;
    overflow-y: auto;
  }

  .result-row {
    height: 66px;
  }

  .hit {
    height: 66px;
  }

  .section {
    margin: 0;
    padding: 8px 12px 6px;
    background: var(--bg);
    color: var(--text-dim);
    font-size: 13px;
    font-weight: 600;
  }

  .typing {
    color: var(--accent);
  }

  .draft {
    color: var(--danger);
  }

  .dialog.active .draft,
  .dialog.active .typing {
    color: #fff;
  }

  :global(:root[data-theme="light"]) .dialog.active .draft,
  :global(:root[data-theme="light"]) .dialog.active .typing {
    color: #071c30;
  }

  .unread.quiet {
    background: var(--text-dim);
    color: var(--bg-raised);
  }

  .muted-icon {
    flex: none;
    margin-left: -4px;
    color: var(--text-dim);
  }

  .unread {
    flex: none;
    min-width: 22px;
    padding: 2px 7px;
    border-radius: 11px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 12px;
    font-weight: 600;
    text-align: center;
  }

  .dialog.active .unread {
    background: #fff;
    color: var(--bg-active);
  }

  .ava {
    position: relative;
    flex: none;
    display: flex;
  }

  :global(:root[data-density="compact"]) .dialog,
  :global(:root[data-density="compact"]) .archive {
    gap: 10px;
    padding: 2px 8px;
    border-radius: 12px;
  }

  :global(:root[data-density="compact"]) .archive,
  :global(:root[data-density="compact"]) .result-row,
  :global(:root[data-density="compact"]) .hit {
    height: 54px;
  }

  :global(:root[data-density="compact"]) .ava,
  :global(:root[data-density="compact"]) .archive-icon {
    width: 40px;
    height: 40px;
  }

  :global(:root[data-density="compact"]) .ava {
    align-items: center;
    justify-content: center;
  }

  :global(:root[data-density="compact"]) .body {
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
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: #e5484d;
    color: #fff;
  }

  .pin {
    flex: none;
    color: var(--text-dim);
  }

  .pane.compact.searching {
    position: absolute;
    inset: 0 auto 0 0;
    width: min(308px, calc(100vw - 12px));
    height: 100%;
    z-index: var(--z-popover, 20);
    background: var(--glass-panel-solid);
    border-right: 1px solid var(--contour-edge);
    box-shadow: 0 14px 36px rgb(0 0 0 / 42%);
  }

  .pane.compact.searching header {
    justify-content: flex-start;
    padding: 8px 10px;
  }

  .pane.compact.searching .compact-search {
    position: static;
    width: 100%;
  }

  .compact:not(.searching) header {
    justify-content: center;
    padding: 0;
  }

  .compact:not(.searching) .list :global(.viewport) {
    scrollbar-width: none;
  }

  .compact:not(.searching) .list :global(.viewport::-webkit-scrollbar) {
    display: none;
  }

  .compact:not(.searching) .dialog,
  .compact:not(.searching) .archive {
    width: calc(100% - 12px);
    margin: 0 6px;
    justify-content: center;
    padding: 0;
    border-radius: 16px;
  }

  .compact:not(.searching) .offline {
    padding: 4px 2px;
    font-size: 10px;
  }

  .compact:not(.searching) .error {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 6px 4px;
    font-size: 11px;
  }

  .compact:not(.searching) .placeholder {
    padding: 20px 4px;
    font-size: 11px;
  }

  .badge {
    position: absolute;
    top: -3px;
    right: -6px;
    min-width: 18px;
    padding: 1px 5px;
    border-radius: 9px;
    font-size: 11px;
    line-height: 16px;
    box-shadow: 0 0 0 2px var(--glass-panel-solid);
  }

  .dialog:hover .badge {
    box-shadow: 0 0 0 2px var(--bg-hover);
  }

  .dialog.active .badge {
    box-shadow: 0 0 0 2px var(--bg-active);
  }
</style>
