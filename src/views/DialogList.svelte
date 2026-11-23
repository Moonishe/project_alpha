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
  import VirtualList from "../lib/VirtualList.svelte";
  import Avatar from "../lib/Avatar.svelte";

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
    compact = false,
    slot = undefined,
    showArchive = $bindable(false),
  }: {
    onpin: (dialog: Dialog) => void;
    onunread: (dialog: Dialog) => void;
    onarchive: (dialog: Dialog) => void;
    onmute: (dialog: Dialog) => void;
    /** Who is typing where, to show instead of the last message. */
    typing?: TypingState;
    /** Unsent texts by chat, shown as "Черновик: …". */
    drafts?: Record<number, string>;
    /** The user's chat folders, shown as tabs above the list. */
    folders?: Folder[];
    /** A message from the global search was clicked. */
    onopenmessage: (found: FoundMessage) => void;
    /** A person/group/channel from the name search was clicked. */
    onopenchat?: (id: number) => void;
    onclear: (dialog: Dialog) => void;
    ondelete: (dialog: Dialog) => void;
    /** Avatar-only rows, for the narrowest sidebar. */
    compact?: boolean;
    /** Account identity for per-account folder persistence. Without it the
     * keyed account remount deliberately starts from "Все чаты". */
    slot?: string;
    /** The Archive folder is shown instead of the main list. */
    showArchive?: boolean;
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

  const ROW_HEIGHT = 66;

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
    api.ghostExceptions(slot).then(
      (ids) => {
        const loaded = new Set(ids);
        for (const id of ghostTouched) {
          if (ghostExcepted.has(id)) loaded.add(id);
          else loaded.delete(id);
        }
        ghostExcepted = loaded;
      },
      () => {},
    );
    api.ghostTypingExceptions(slot).then(
      (ids) => {
        const loaded = new Set(ids);
        for (const id of ghostTypingTouched) {
          if (ghostTypingExcepted.has(id)) loaded.add(id);
          else loaded.delete(id);
        }
        ghostTypingExcepted = loaded;
      },
      () => {},
    );
  });

  let query = $state("");
  let compactSearchOpen = $state(false);
  let compactSearchInput = $state<HTMLInputElement>();
  let compactSearchButton = $state<HTMLButtonElement>();

  function openCompactSearch() {
    compactSearchOpen = true;
    void tick().then(() => compactSearchInput?.focus());
  }

  function closeCompactSearch() {
    compactSearchOpen = false;
    query = "";
    void tick().then(() => compactSearchButton?.focus());
  }

  /** Escape closes the compact search even when focus left its input; the
   * LAYERS/FOREIGN guards otherwise made the key a no-op (LOW-4). */
  function compactEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !compactSearchOpen) return;
    // A layer above the sidebar (menu/Confirm/picker/viewer/chat search/
    // drawer/modal) owns this key. Without this guard the window-capture
    // listener swallowed the first Escape meant for that layer.
    if (
      document.querySelector(
        ".menu[role=menu], .confirm, .picker, .viewer, .emoji-panel, .chat-search, .revisions, .sendbox, .panel:not(.docked), .modal, .drawer",
      )
    ) {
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
  let folderId = $state<number>(0);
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
    void folderId;
    void folders.length;
    revealActiveTab();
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
  const folder = $derived(folders.find((f) => f.id === folderId) ?? null);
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

  /** Drag-to-scroll with the mouse: press + move past 4px pans the strip; a
   *  smaller wiggle stays a click so tab selection keeps working. A pan that
   *  ends back on the tab it started on must not also activate it. */
  function foldersDrag(strip: HTMLElement) {
    let anchor: { x: number; y: number; left: number } | null = null;
    let moved = false;
    const swallowClick = (event: MouseEvent) => {
      event.stopImmediatePropagation();
    };
    const onpointerdown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      anchor = { x: event.clientX, y: event.clientY, left: strip.scrollLeft };
      moved = false;
    };
    const onpointermove = (event: PointerEvent) => {
      if (!anchor) return;
      if (!moved) {
        if (Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) <= 4) return;
        moved = true;
        strip.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      strip.scrollLeft = anchor.left - (event.clientX - anchor.x);
    };
    const onpointerup = () => {
      if (moved) {
        // The release over a tab replays a click; eat exactly that one (the
        // flag is removed before the next interaction can matter).
        strip.addEventListener("click", swallowClick, { capture: true, once: true });
        setTimeout(() => strip.removeEventListener("click", swallowClick, { capture: true }), 0);
      }
      anchor = null;
      moved = false;
    };
    strip.addEventListener("pointerdown", onpointerdown);
    strip.addEventListener("pointermove", onpointermove);
    strip.addEventListener("pointerup", onpointerup);
    strip.addEventListener("pointercancel", onpointerup);
    return () => {
      strip.removeEventListener("pointerdown", onpointerdown);
      strip.removeEventListener("pointermove", onpointermove);
      strip.removeEventListener("pointerup", onpointerup);
      strip.removeEventListener("pointercancel", onpointerup);
      strip.removeEventListener("click", swallowClick, { capture: true });
    };
  }

  function foldersChrome(strip: HTMLElement) {
    const onscroll = () => measureScroll(strip);
    strip.addEventListener("scroll", onscroll, { passive: true });
    const observer = new ResizeObserver(() => measureScroll(strip));
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>(".tab")) observer.observe(tab);
    measureScroll(strip);
    return () => {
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

  /** Keep the active tab visible: called after the choice settles and after a
   *  restored (persisted) folder id lands. */
  function revealActiveTab() {
    const strip = stripEl;
    if (!strip) return;
    strip
      .querySelector<HTMLElement>(".tab.on")
      ?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  let stripEl = $state<HTMLElement>();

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

  const searchStatus = $derived.by<SearchState>(() => {
    const needle = query.trim();
    if (needle.length === 0) return "idle";
    if (needle.length < 2) return shown.length > 0 ? "results" : "idle";
    if (remoteSearch === "loading" || remoteSearch === "error") return remoteSearch;
    return shown.length > 0 || found.length > 0 ? "results" : "empty";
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
          if (next) ghostExcepted.add(dialog.id);
          else ghostExcepted.delete(dialog.id);
          ghostTouched.add(dialog.id);
          api.ghostException(dialog.id, next, slot).catch(() => {
            // Revert the optimistic toggle on failure.
            if (next) ghostExcepted.delete(dialog.id);
            else ghostExcepted.add(dialog.id);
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
          if (next) ghostTypingExcepted.add(dialog.id);
          else ghostTypingExcepted.delete(dialog.id);
          ghostTypingTouched.add(dialog.id);
          api.ghostTypingException(dialog.id, next, slot).catch(() => {
            // Revert the optimistic toggle on failure.
            if (next) ghostTypingExcepted.delete(dialog.id);
            else ghostTypingExcepted.add(dialog.id);
          });
        },
      },
      { label: "Информация", icon: "info", action: () => oninfo(dialog) },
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
    class="dialog"
    class:active={dialog.id === activeId}
    title={compact ? dialogTitle(dialog) : undefined}
    onclick={() => onopen(dialog)}
    oncontextmenu={(event) => menuFor(event, dialog)}
  >
    <span class="ava">
      <Avatar
        peerId={dialog.id}
        photoId={dialog.photoId}
        title={dialogTitle(dialog)}
        saved={dialog.kind === "saved"}
        size={48}
      />
      {#if isOnline(dialog.presence, now)}<span class="online"></span>{/if}
      {#if compact && dialog.unread > 0}
        <span class="unread badge">{dialog.unread > 99 ? "99+" : dialog.unread}</span>
      {/if}
    </span>
    {#if !compact}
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

<div class="pane" class:compact>
  <header>
    {#if compact && compactSearchOpen}
      <div class="compact-search">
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
        <button class="icon" onclick={closeCompactSearch} aria-label="Закрыть поиск">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
    {:else}
      {#if showArchive && !query}
        <button class="icon" onclick={() => (showArchive = false)} aria-label="Назад к чатам">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M15 6l-6 6 6 6"
            />
          </svg>
        </button>
      {:else}
        <button class="icon" onclick={onmenu} aria-label="Меню">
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
    {/if}
  </header>

  {#if folders.length > 0 && !compact && !query.trim()}
    <div class="folders-wrap" class:can-left={canScrollLeft} class:can-right={canScrollRight}>
      <div class="folders" bind:this={stripEl} {@attach sideways} {@attach foldersDrag} {@attach foldersChrome}>
        <button class="tab" class:on={folderId === 0} onclick={() => chooseFolder(0)}>Все чаты</button>
        {#each folders as f (f.id)}
          <button class="tab" class:on={folderId === f.id} onclick={() => chooseFolder(f.id)}>
            {f.title}{#if folderUnread[f.id] > 0}<span class="tab-badge">{formatCount(folderUnread[f.id])}</span>{/if}
          </button>
        {/each}
      </div>
      {#if canScrollLeft}
        <button class="fold-nav left" onclick={() => scrollFolders(-1)} aria-label="Прокрутить влево">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m14 6-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
      {/if}
      {#if canScrollRight}
        <button class="fold-nav right" onclick={() => scrollFolders(1)} aria-label="Прокрутить вправо">
          <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="m10 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
      {/if}
    </div>
  {/if}

  {#if !online}
    <p class="offline">{compact ? "Нет сети" : "Нет соединения, переподключение…"}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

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
            <button class="dialog hit" onclick={() => onopenchat?.(p.id)}>
              <Avatar peerId={p.id} photoId={p.photoId} title={p.title} size={48} />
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
          <button class="dialog hit" onclick={() => onopenmessage(hit)}>
            <Avatar
              peerId={hit.message.peerId}
              photoId={hit.peer.photoId}
              title={hit.peer.title}
              saved={hit.peer.kind === "saved"}
              size={48}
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
      {#key `${slot ?? "account-remount"}:${folderId}:${showArchive}`}
        <VirtualList items={shown} rowHeight={ROW_HEIGHT} key={(dialog) => dialog.id} {onend}>
          {#snippet row(dialog)}{@render dialogRow(dialog)}{/snippet}
        </VirtualList>
      {/key}
    {/if}
  </div>
</div>

<svelte:window onkeydowncapture={compactEscape} />

<style>
  .pane {
    height: 100%;
    display: flex;
    flex-direction: column;
  }

  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 52px;
    padding: 0 10px;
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
    border: 1px solid transparent;
    border-radius: 17px;
    background: var(--bg-input);
  }

  .compact-search {
    position: absolute;
    top: 6px;
    left: 6px;
    z-index: 12;
    width: min(290px, calc(100vw - 12px));
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    border-radius: 22px;
    background: var(--bg-raised);
    box-shadow: 0 4px 18px rgb(0 0 0 / 35%);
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
    background: #4a3a17;
    color: #f1d38a;
    font-size: 12px;
    text-align: center;
  }

  .error {
    flex: none;
    margin: 0;
    padding: 6px 12px;
  }

  .list {
    flex: 1;
    min-height: 0;
  }

  .placeholder {
    margin: 0;
    padding: 20px 12px;
    text-align: center;
  }

  .dialog,
  .archive {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 10px;
    border: none;
    border-radius: 0;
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
  .dialog.active .pin {
    color: rgb(255 255 255 / 75%);
  }

  .folders-wrap {
    position: relative;
    flex: none;
  }

  .folders {
    flex: none;
    display: flex;
    gap: 2px;
    padding: 0 6px;
    overflow-x: auto;
    border-bottom: 1px solid var(--border);
    scrollbar-width: none;
    /* A drag-to-scroll pan must not sweep-select the tab captions. */
    user-select: none;
    /* Fade the edge that still hides tabs; no mask once that side is fully
       scrolled (canScroll* flips). `background` is fixed, not --bg: masks
       composite with the strip's own backdrop, which is the sidebar bg. */
  }

  .folders-wrap.can-left .folders {
    mask-image: linear-gradient(to right, transparent, #000 24px);
  }

  .folders-wrap.can-right .folders {
    mask-image: linear-gradient(to left, transparent, #000 24px);
  }

  .folders-wrap.can-left.can-right .folders {
    mask-image: linear-gradient(to right, transparent, #000 24px, #000 calc(100% - 24px), transparent);
  }

  /* Hover arrows over the masked edges; touch and wheel scroll natively. */
  .fold-nav {
    position: absolute;
    top: 0;
    bottom: 1px;
    width: 28px;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--bg);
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

  .tab {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 9px 10px 8px;
    border: none;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    background: transparent;
    color: var(--text-dim);
    font-size: 14px;
    font-weight: 600;
    white-space: nowrap;
  }

  .tab.on {
    border-bottom-color: var(--accent);
    color: var(--accent);
  }

  .tab-badge {
    min-width: 18px;
    padding: 0 5px;
    border-radius: 9px;
    background: var(--accent);
    color: #fff;
    font-size: 11px;
    line-height: 18px;
    text-align: center;
  }

  .tab:not(.on) .tab-badge {
    background: var(--text-dim);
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

  .dialog.active .draft {
    color: #fff;
  }

  .dialog.active .typing {
    color: #fff;
  }

  .unread.quiet {
    background: var(--text-dim);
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
    color: #fff;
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

  .online {
    position: absolute;
    right: 1px;
    bottom: 1px;
    width: 12px;
    height: 12px;
    border: 2px solid var(--bg-raised);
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

  .compact header {
    justify-content: center;
    padding: 0;
  }

  .compact .dialog,
  .compact .archive {
    justify-content: center;
    padding: 0;
  }

  .compact .offline {
    padding: 4px 2px;
    font-size: 10px;
  }

  .compact .error {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 6px 4px;
    font-size: 11px;
  }

  .compact .placeholder {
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
    box-shadow: 0 0 0 2px var(--bg-raised);
  }

  .dialog:hover .badge {
    box-shadow: 0 0 0 2px var(--bg-hover);
  }

  .dialog.active .badge {
    box-shadow: 0 0 0 2px var(--bg-active);
  }
</style>
