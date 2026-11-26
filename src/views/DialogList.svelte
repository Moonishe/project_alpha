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
    morphing = false,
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
    /** Sidebar width is actively morphing between expanded and compact rail. */
    morphing?: boolean;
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
      pointerId = event.pointerId;
    };
    const onpointermove = (event: PointerEvent) => {
      if (!anchor) return;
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
      lensHoveredId = null;
      if (anchor?.mode === "scrub") {
        pillSpring?.setLift(false);
        pillSpring?.clearDragOffset();
      }
      releaseCapture();
      anchor = null;
      moved = false;
    };
    const onpointerup = () => {
      if (moved) {
        if (anchor?.mode === "scrub" && Math.abs(anchor.vel) > 180) {
          const isSideAxis = settings.folderPosition === "side" && !compactSearchOpen;
          const stripRect = strip.getBoundingClientRect();
          const projectedLocal = isSideAxis
            ? anchor.axisPos - stripRect.top + strip.scrollTop + anchor.vel * 0.11
            : anchor.axisPos - stripRect.left + strip.scrollLeft + anchor.vel * 0.11;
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
          const vel = anchor.vel;
          pillSpring?.setLift(false);
          pillSpring?.clearDragOffset();
          if (closestId !== null && closestId !== activeFolderId) chooseFolder(closestId);
          pillSpring?.throwWithVelocity(vel);
          releaseCapture();
          lensHoveredId = null;
          anchor = null;
          moved = false;
        }
        // The release over a tab replays a click; eat exactly that one (the
        // flag is removed before the next interaction can matter).
        strip.addEventListener("click", swallowClick, { capture: true, once: true });
        setTimeout(() => strip.removeEventListener("click", swallowClick, { capture: true }), 0);
      }
      if (anchor) resetDrag();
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
    measureScroll(strip);
  }

  let stripEl = $state<HTMLElement>();
  let pillEl = $state<HTMLElement>();
  let trailEl = $state<HTMLElement>();
  let lensHoveredId = $state<number | null>(null);
  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastPillFolder: number | null = null;

  $effect(() => {
    const strip = stripEl;
    const pill = pillEl;
    const trail = trailEl;
    const axis: "x" | "y" = settings.folderPosition === "side" ? "y" : "x";
    if (!strip || !pill) {
      pillSpring = null;
      lastPillFolder = null;
      return;
    }
    const spring = createPillSpring(strip, pill, axis, { trail });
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
    if (activeFolderMatcher && !showArchive) {
      const matched = dialogs.filter(activeFolderMatcher);
      const pinnedPeers = folder?.pinnedPeers;
      if (!pinnedPeers || pinnedPeers.length === 0) return matched;
      const pinRank = new Map(pinnedPeers.map((id, i) => [id, i]));
      const pinned: Dialog[] = [];
      const rest: Dialog[] = [];
      for (const d of matched) {
        if (pinRank.has(d.id)) pinned.push(d);
        else rest.push(d);
      }
      pinned.sort((a, b) => (pinRank.get(a.id) ?? 0) - (pinRank.get(b.id) ?? 0));
      return [...pinned, ...rest];
    }
    return dialogs.filter((dialog) => dialog.archived === showArchive);
  });

  const hasFolders = $derived(folders.length > 0 && !query.trim());
  const isSide = $derived(settings.folderPosition === "side");
  const renderSide = $derived(isSide && !compactSearchOpen);
  const showFolders = $derived(hasFolders && (!compact || compactSearchOpen));

  function openCompactFolderMenu(event: MouseEvent) {
    const items = [
      {
        label: "Все чаты",
        icon: "message-circle",
        action: () => chooseFolder(0),
      },
      ...folders.map((f) => ({
        label:
          folderUnread[f.id] > 0 ? `${f.title} (${formatCount(folderUnread[f.id])})` : f.title,
        icon: "folder",
        action: () => chooseFolder(f.id),
      })),
    ];
    openMenu(event, items, null);
  }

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
          <span class="muted-icon" aria-label="Без звука">
            <Icon name="mute" size={14} strokeWidth={2} />
          </span>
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
            <Icon name="heart" size={11} filled tone="solid" />
          </span>
        {/if}
        {#if folder && !showArchive ? (folder.pinnedPeers?.includes(dialog.id) ?? false) : dialog.pinned}
          <span class="pin" aria-label="Закреплён">
            <Icon name="pin" size={14} filled />
          </span>
        {/if}
        {#if dialog.unread > 0}
          <span class="unread" class:quiet={dialog.muted}>{dialog.unread > 999 ? "999+" : dialog.unread}</span>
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

<div class="pane" class:compact class:morphing class:searching={compact && compactSearchOpen} bind:this={paneEl}>
  <header>
    {#if compact && compactSearchOpen}
      <div class="compact-search glass-panel" use:liquidGlass={{ radius: 18, tier: "menu" }}>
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
          <Icon name="menu" size={20} strokeWidth={2} />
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
          <Icon name="search" size={20} strokeWidth={2} />
        </button>
        {#if hasFolders}
          <button
            type="button"
            class="icon folder-menu-btn"
            class:filtered={activeFolderId !== 0}
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={openCompactFolderMenu}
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
          <Icon name="broadcast" size={14} />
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

  <div class="pane-body" class:side={showFolders && renderSide}>
    {#if showFolders}
      <div
        class="folders-wrap"
        class:side={renderSide}
        class:top={!renderSide}
        class:can-left={canScrollLeft}
        class:can-right={canScrollRight}
      >
        {#if !renderSide}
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
        {/if}
        <div
          class="folders"
          class:side={renderSide}
          class:top={!renderSide}
          role="tablist"
          aria-orientation={renderSide ? "vertical" : "horizontal"}
          bind:this={stripEl}
          {@attach sideways}
          {@attach foldersDrag}
          {@attach foldersChrome}
        >
          <div
            class="folder-pill-trail"
            class:side={renderSide}
            bind:this={trailEl}
            aria-hidden="true"
          ></div>
          <div
            class="folder-pill glass-surface"
            class:side={renderSide}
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
            class:lens-hovered={lensHoveredId === 0}
            title={renderSide ? "Все чаты" : undefined}
            use:squish={{ scale: 0.96 }}
            onclick={() => chooseFolder(0)}
          >
            {#if renderSide}
              <span class="tab-ico" aria-hidden="true">
                <Icon name="chat" size={19} strokeWidth={1.8} />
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
              class:lens-hovered={lensHoveredId === f.id}
              title={f.title}
              use:squish={{ scale: 0.96 }}
              onclick={() => chooseFolder(f.id)}
            >
              {#if renderSide}
                <span class="tab-ico" aria-hidden="true">
                  {#if f.emoticon}
                    {f.emoticon}
                  {:else}
                    <Icon name="folder" size={19} strokeWidth={1.8} />
                  {/if}
                </span>
              {:else if f.emoticon}
                <span class="tab-ico-inline" aria-hidden="true">{f.emoticon}</span>
              {/if}
              <span class="tab-label">{f.title}</span>{#if folderUnread[f.id] > 0}<span class="tab-badge">{formatCount(folderUnread[f.id])}</span>{/if}
            </button>
          {/each}
        </div>
        {#if !renderSide}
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
        {/if}
      </div>
    {/if}

    <div class="pane-main">
      {#if archivedCount > 0 && !showArchive && !query}
        <button class="archive" title={compact ? "Архив" : undefined} onclick={() => (showArchive = true)}>
          <span class="archive-icon" aria-hidden="true">
            <Icon name="archive" size={22} filled />
          </span>
          {#if !compact || compactSearchOpen}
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
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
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
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .icon:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: rgb(255 255 255 / 16%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .icon:hover {
    background: rgb(255 255 255 / 84%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 8px rgb(15 23 42 / 8%);
    color: var(--text);
  }

  .search {
    flex: 1;
    min-width: 0;
    height: 34px;
    padding: 0 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-pill, 9999px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    transition: border-color 150ms ease, box-shadow 150ms ease;
  }

  :global(:root[data-theme="light"]) .search {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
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
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-pill, 9999px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .local-channels-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 20%));
  }

  :global(:root[data-theme="light"]) .local-channels-btn {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 6px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .local-channels-btn:hover {
    background: rgb(255 255 255 / 92%);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(15 23 42 / 14%));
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
    background-image: linear-gradient(180deg, rgb(255 255 255 / 22%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 32%),
      0 2px 6px color-mix(in srgb, var(--accent) 32%, transparent);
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
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--accent);
    transition: background 150ms ease, border-color 150ms ease;
  }

  .retry:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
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
    padding: 5px 10px;
    background: var(--warning-bg);
    color: var(--warning-fg);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    width: calc(16px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    height: auto;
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
    border: 0;
    background-color: rgb(var(--glass-rgb, 16 22 34) / 56%);
    background-image:
      radial-gradient(110% 55% at 50% -12%, rgb(255 255 255 / 14%) 0%, transparent 58%),
      linear-gradient(
        156deg,
        color-mix(in srgb, var(--contour-top) 16%, transparent) 0%,
        transparent 38%,
        color-mix(in srgb, var(--irid-violet) 10%, transparent) 100%
      );
    box-shadow:
      0 10px 24px -6px rgb(0 0 0 / 38%),
      0 2px 6px rgb(0 0 0 / 22%),
      0 0 0 0.5px rgb(0 0 0 / 42%),
      inset 0 5px 12px -5px rgb(0 0 0 / 36%),
      inset 0 1.2px 0.8px rgb(255 255 255 / 52%),
      inset 0 -1px 0.8px rgb(190 225 255 / 18%);
  }

  .folders-wrap::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    padding: 1px;
    background: linear-gradient(
      138deg,
      color-mix(in srgb, var(--contour-top) 92%, transparent) 0%,
      color-mix(in srgb, var(--irid-cyan) 44%, var(--contour-edge)) 24%,
      color-mix(in srgb, var(--contour-edge) 44%, transparent) 52%,
      color-mix(in srgb, var(--irid-violet) 40%, var(--contour-edge)) 78%,
      color-mix(in srgb, var(--contour-mid) 88%, transparent) 100%
    );
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    pointer-events: none;
    z-index: 3;
    opacity: 0.78;
    transition: opacity 160ms ease;
  }

  :global(:root[data-touch-glow="true"]) .folders-wrap:hover::after {
    background:
      radial-gradient(
        150px circle at var(--mx, 50%) var(--my, 50%),
        rgb(255 255 255 / 74%) 0%,
        color-mix(in srgb, var(--irid-cyan) 46%, transparent) 38%,
        transparent 72%
      ),
      linear-gradient(
        138deg,
        color-mix(in srgb, var(--contour-top) 92%, transparent) 0%,
        color-mix(in srgb, var(--irid-cyan) 44%, var(--contour-edge)) 24%,
        color-mix(in srgb, var(--contour-edge) 44%, transparent) 52%,
        color-mix(in srgb, var(--irid-violet) 40%, var(--contour-edge)) 78%,
        color-mix(in srgb, var(--contour-mid) 88%, transparent) 100%
      );
    opacity: 0.94;
  }

  :global(:root[data-theme="light"]) .folders-wrap {
    background-color: color-mix(in srgb, var(--bg-raised) 86%, transparent);
    box-shadow:
      0 8px 20px -6px rgb(15 28 46 / 11%),
      0 2px 6px rgb(15 28 46 / 6%),
      0 0 0 0.5px var(--glass-outer-stroke, rgb(15 25 40 / 12%)),
      inset 0 4px 10px -5px rgb(15 28 46 / 7%),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 95%, white 20%),
      inset 0 -1px 0.5px color-mix(in srgb, var(--contour-mid) 82%, transparent);
  }

  :global(:root[data-theme="light"][data-touch-glow="true"]) .folders-wrap:hover::after {
    background:
      radial-gradient(
        150px circle at var(--mx, 50%) var(--my, 50%),
        rgb(255 255 255 / 92%) 0%,
        color-mix(in srgb, var(--accent) 38%, transparent) 40%,
        transparent 72%
      ),
      linear-gradient(
        138deg,
        color-mix(in srgb, var(--contour-top) 96%, transparent) 0%,
        var(--irid-cyan) 24%,
        color-mix(in srgb, var(--contour-edge) 44%, transparent) 52%,
        var(--irid-violet) 78%,
        color-mix(in srgb, var(--contour-mid) 92%, transparent) 100%
      );
  }

  :global(:root[data-eco="true"]) .folders-wrap,
  :global(:root[data-hq="false"]) .folders-wrap {
    background-color: var(--glass-panel-solid);
    background-image: none;
    border: 1px solid var(--contour-edge);
    box-shadow: none;
  }

  :global(:root[data-eco="true"]) .folders-wrap::after,
  :global(:root[data-hq="false"]) .folders-wrap::after {
    display: none;
  }

  :global(:root[data-theme="light"][data-eco="true"]) .folders-wrap,
  :global(:root[data-theme="light"][data-hq="false"]) .folders-wrap {
    border-color: var(--border);
  }

  @media (prefers-reduced-transparency: reduce) {
    .folders-wrap {
      background-color: var(--glass-panel-solid);
      background-image: none;
      border: 1px solid var(--contour-edge);
      box-shadow: none;
    }

    .folders-wrap::after {
      display: none;
    }

    :global(:root[data-theme="light"]) .folders-wrap {
      border-color: var(--border);
    }
  }

  .folders-wrap.top {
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
    gap: 3px;
    padding: 4px 5px;
    scroll-padding-inline: 12px;
    overflow-x: auto;
    border-bottom: none;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    mask-image: linear-gradient(to right, transparent 0%, rgb(0 0 0 / 60%) 10px, #000 22px);
  }

  .folders-wrap.top.can-right .folders {
    mask-image: linear-gradient(to left, transparent 0%, rgb(0 0 0 / 60%) 10px, #000 22px);
  }

  .folders-wrap.top.can-left.can-right .folders {
    mask-image: linear-gradient(
      to right,
      transparent 0%,
      rgb(0 0 0 / 60%) 10px,
      #000 22px,
      #000 calc(100% - 22px),
      rgb(0 0 0 / 60%) calc(100% - 10px),
      transparent 100%
    );
  }

  /* Inline circular Liquid Glass chevrons flanking the scroll strip (smooth animated width slot, synchronous button unmount). */
  .fold-nav-slot {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    overflow: hidden;
    width: 0;
    opacity: 0;
    transform: scale(0.72);
    transition:
      width 220ms cubic-bezier(0.22, 1, 0.36, 1),
      opacity 180ms ease,
      transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .fold-nav-slot.open {
    width: 28px;
    opacity: 1;
    transform: scale(1);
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
    background: color-mix(in srgb, var(--glass-panel-solid) 68%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-top) 36%, var(--contour-edge));
    box-shadow:
      0 2px 8px rgb(0 0 0 / 24%),
      inset 0 1px 0 color-mix(in srgb, var(--contour-top) 60%, transparent);
    color: var(--text-dim);
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .fold-nav {
    cursor: pointer;
    transition:
      transform 180ms var(--ease-out-expo),
      background-color 150ms ease,
      color 150ms ease;
  }

  .fold-nav-exit {
    pointer-events: none;
  }

  :global(:root[data-theme="light"]) .fold-nav,
  :global(:root[data-theme="light"]) .fold-nav-exit {
    background: color-mix(in srgb, var(--glass-panel-solid) 86%, white);
    border-color: color-mix(in srgb, var(--contour-edge) 90%, transparent);
    box-shadow:
      0 2px 8px rgb(15 28 46 / 10%),
      inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .fold-nav:hover {
    background: color-mix(in srgb, var(--glass-panel-solid) 92%, var(--accent) 12%);
    color: var(--text);
    transform: scale(1.06);
  }

  @media (prefers-reduced-motion: reduce) {
    .fold-nav-slot {
      transition: none;
    }
  }

  .folder-pill-trail {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: 999px;
    background: linear-gradient(
      90deg,
      var(--irid-cyan),
      color-mix(in srgb, var(--accent) 32%, transparent),
      var(--irid-violet)
    );
    filter: blur(6px);
  }

  .folder-pill-trail.side {
    border-radius: 16px;
  }

  :global([data-eco="true"]) .folder-pill-trail,
  :global([data-hq="false"]) .folder-pill-trail {
    display: none;
  }

  .folder-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 12%, rgb(255 255 255 / 11%));
    background-image:
      radial-gradient(120% 70% at 50% -18%, rgb(255 255 255 / 26%) 0%, transparent 56%),
      linear-gradient(
        158deg,
        color-mix(in srgb, var(--contour-top) 28%, transparent) 0%,
        transparent 40%,
        color-mix(in srgb, var(--irid-violet) 16%, transparent) 100%
      );
    box-shadow:
      0 5px 14px rgb(0 0 0 / 22%),
      0 2px 10px -2px color-mix(in srgb, var(--accent) 20%, transparent),
      inset 0 1.2px 0.8px rgb(255 255 255 / 70%),
      inset 1px 0 0.8px color-mix(in srgb, var(--irid-cyan) 82%, transparent),
      inset -1px 0 0.8px color-mix(in srgb, var(--irid-violet) 82%, transparent),
      inset 0 -1px 0.8px color-mix(in srgb, var(--contour-mid) 78%, transparent);
    transition: background-color 180ms ease, box-shadow 200ms ease;
  }

  :global(:root[data-theme="light"]) .folder-pill {
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 88%));
    box-shadow:
      0 4px 12px rgb(15 28 46 / 9%),
      0 2px 10px -2px color-mix(in srgb, var(--accent) 16%, transparent),
      inset 0 1px 0.5px rgb(255 255 255 / 98%),
      inset 1px 0 0.5px color-mix(in srgb, var(--irid-cyan) 70%, transparent),
      inset -1px 0 0.5px color-mix(in srgb, var(--irid-violet) 70%, transparent),
      inset 0 -1px 0.5px rgb(15 28 46 / 8%);
  }

  .folder-pill.side {
    border-radius: 16px;
  }

  :global(.folder-pill[data-lifted="true"]) {
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 16%));
    box-shadow:
      0 12px 26px rgb(0 0 0 / 30%),
      0 4px 16px color-mix(in srgb, var(--accent) 24%, transparent),
      inset 0 1.5px 1px rgb(255 255 255 / 90%),
      inset 1.5px 0 2px var(--irid-cyan),
      inset -1.5px 0 2px var(--irid-violet),
      inset 0 -1px 1px color-mix(in srgb, var(--contour-mid) 90%, transparent);
  }

  :global(:root[data-theme="light"]) :global(.folder-pill[data-lifted="true"]) {
    background: color-mix(in srgb, var(--accent) 8%, rgb(255 255 255 / 76%));
    box-shadow:
      0 12px 24px rgb(15 28 46 / 16%),
      0 4px 14px color-mix(in srgb, var(--accent) 18%, transparent),
      inset 0 1.5px 1px #ffffff,
      inset 1.5px 0 2px var(--irid-cyan),
      inset -1.5px 0 2px var(--irid-violet),
      inset 0 -1px 1px rgb(15 28 46 / 10%);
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
    transition: color 180ms ease, background-color 180ms ease, transform 200ms var(--ease-out-expo);
  }

  .tab.lens-hovered {
    transform: scale(1.035);
    color: var(--text);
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
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    transition: transform 220ms var(--ease-out-expo), color 180ms ease;
  }

  .tab.on .tab-ico {
    transform: translateY(-1px) scale(1.04);
    color: var(--accent);
    filter: var(--icon-accent-glow);
  }

  .tab-ico-inline {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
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
    line-height: 18px;
    text-align: center;
    box-shadow:
      0 2px 8px color-mix(in srgb, var(--accent) 40%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 32%);
  }

  .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 14%, transparent);
    color: var(--text-dim);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  :global(:root[data-theme="light"]) .tab:not(.on) .tab-badge {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 55%);
  }

  .folders.side .tab-badge {
    position: absolute;
    top: 4px;
    right: 5px;
    z-index: 2;
    min-width: 15px;
    height: 15px;
    padding: 0 4px;
    font-size: calc(9.5px * var(--text-scale, var(--scale, 1)));
    line-height: 15px;
    border-radius: 999px;
    font-weight: 700;
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 22%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    color: var(--accent-text);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 32%),
      0 0 0 2px var(--glass-panel-solid),
      0 1px 4px rgb(0 0 0 / 22%);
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
    position: sticky;
    top: 0;
    z-index: 2;
    margin: 0;
    padding: 8px 12px 6px;
    background: color-mix(in srgb, var(--glass-bg-panel) 84%, transparent);
    backdrop-filter: blur(10px) saturate(1.6);
    -webkit-backdrop-filter: blur(10px) saturate(1.6);
    border-bottom: 1px solid rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .section {
    background: color-mix(in srgb, var(--glass-bg-panel) 90%, transparent);
    border-bottom-color: rgb(15 23 42 / 8%);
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
    width: calc(14px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    height: calc(14px * clamp(0.75, var(--text-scale, var(--scale, 1)), 1.5));
    margin-left: -4px;
    color: var(--text-dim);
  }

  .unread {
    flex: none;
    min-width: calc(22px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.6));
    padding: calc(2px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.4)) calc(7px * clamp(0.8, var(--text-scale, var(--scale, 1)), 1.4));
    border-radius: 999px;
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 22%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 32%),
      0 2px 6px color-mix(in srgb, var(--accent) 28%, transparent);
    color: var(--accent-text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .dialog.active .unread {
    background: #fff;
    color: var(--bg-active);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 90%);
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
    background-image: linear-gradient(180deg, rgb(255 255 255 / 22%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 32%),
      0 2px 6px rgb(229 72 77 / 30%);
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
    background: var(--glass-bg-elevated);
    backdrop-filter: var(--glass-panel-blur);
    -webkit-backdrop-filter: var(--glass-panel-blur);
    border-right: 1px solid var(--contour-edge);
    box-shadow: var(--glass-shadow);
  }

  :global(:root[data-eco="true"]) .pane.compact.searching,
  :global(:root[data-hq="false"]) .pane.compact.searching {
    background: var(--glass-panel-solid);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .pane.compact.searching {
      background: var(--glass-panel-solid);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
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
    flex-wrap: wrap;
    gap: 4px;
    padding: 6px 4px;
  }

  .compact:not(.searching) header .icon,
  .compact:not(.searching) header :global(.local-channels-btn.compact) {
    position: relative;
    width: 32px;
    height: 32px;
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

  .compact:not(.searching) .dialog,
  .compact:not(.searching) .archive {
    width: calc(100% - 12px);
    margin: 0 6px;
    justify-content: center;
    padding: 0;
    border-radius: 16px;
    transition:
      padding 300ms cubic-bezier(0.22, 1, 0.36, 1),
      border-radius 300ms cubic-bezier(0.22, 1, 0.36, 1),
      margin 300ms cubic-bezier(0.22, 1, 0.36, 1),
      gap 300ms cubic-bezier(0.22, 1, 0.36, 1),
      background-color 140ms ease;
  }

  /* Choreographed morph into compact rail */
  .pane.compact.morphing:not(.searching) header > button {
    animation: ox-compact-icon-in 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(2) {
    animation-delay: 28ms;
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(3) {
    animation-delay: 56ms;
  }

  .pane.compact.morphing:not(.searching) header > button:nth-child(4) {
    animation-delay: 84ms;
  }

  .pane.compact.morphing:not(.searching) .ava,
  .pane.compact.morphing:not(.searching) .archive-icon {
    animation: ox-compact-ava-settle 300ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .pane.compact.morphing:not(.searching) .badge {
    animation: ox-compact-badge-pop 280ms cubic-bezier(0.22, 1, 0.36, 1) 70ms both;
  }

  /* Choreographed morph expanding back to full sidebar */
  .pane:not(.compact).morphing header > :is(.search, .local-channels-btn) {
    animation: ox-expand-search-in 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .pane:not(.compact).morphing .folders-wrap,
  .pane:not(.compact).morphing :global(.bday-wrap) {
    animation: ox-expand-strip-in 290ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .pane:not(.compact).morphing :is(.dialog, .archive) .body {
    animation: ox-expand-body-in 280ms cubic-bezier(0.22, 1, 0.36, 1) 40ms both;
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

  @keyframes ox-compact-ava-settle {
    from {
      transform: translateX(-8px) scale(0.94);
    }
    to {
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

  @keyframes ox-expand-strip-in {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes ox-expand-body-in {
    from {
      opacity: 0;
      transform: translateX(-10px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .pane.compact.morphing:not(.searching) header > button,
    .pane.compact.morphing:not(.searching) .ava,
    .pane.compact.morphing:not(.searching) .archive-icon,
    .pane.compact.morphing:not(.searching) .badge,
    .pane:not(.compact).morphing header > :is(.search, .local-channels-btn),
    .pane:not(.compact).morphing .folders-wrap,
    .pane:not(.compact).morphing :global(.bday-wrap),
    .pane:not(.compact).morphing :is(.dialog, .archive) .body {
      animation: none !important;
    }
  }

  .compact:not(.searching) .offline {
    padding: 4px 2px;
    font-size: calc(10px * var(--text-scale, var(--scale, 1)));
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
</style>
