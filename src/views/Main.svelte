<script lang="ts">
  import { getVersion } from "@tauri-apps/api/app";
  import {
    api,
    accountJobIsCurrent,
    activateAccount,
    describeError,
    errorCode,
    dialogTitle,
    type AccountInfo,
    type AppSettings,
    type Dialog,
    type Me,
    type Message,
    startAccountJob,
    type UiEvent,
    type UiEventEnvelope,
    type TypingAction,
    type TypingState,
    type UiState,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import DialogList from "./DialogList.svelte";
  import Chat from "./Chat.svelte";
  import InfoPanel from "./InfoPanel.svelte";
  import Contacts from "./Contacts.svelte";
  import { saveSettings, settings as prefs } from "../lib/settings.svelte";
  import { patchIn, liftIn } from "../lib/dialogBatch";
  import { forgetMediaUrls, formatFileSize } from "../lib/ipc";
  import { applyTheme, savedTheme, type Theme } from "../lib/theme";
  import type { Contact, Folder, FoundChat, FoundMessage } from "../lib/ipc";
  import Confirm from "../lib/Confirm.svelte";
  import ForwardPicker from "../lib/ForwardPicker.svelte";
  import Toast from "../lib/Toast.svelte";
  import { showToast } from "../lib/notify.svelte";
  import {
    resetTrackingFilter,
    setTrackingSettings,
    trackingFilterDate,
    updateTrackingFilter,
  } from "../lib/urlCleaner";
  import { setShowSeconds } from "../lib/ipc";
  import { openMenu } from "../lib/menu.svelte";
  import { layerOpen, modalOpen } from "../lib/overlay";

  let { me, onstate }: { me: Me; onstate: (next: UiState) => void } = $props();

  /**
   * The account whose events this window shows. The slot is the user id as a
   * string (the directory the account lives in). Deliberately captured once:
   * `me` is replaced wholesale on switch/logout, which this view survives
   * only until `onstate` swaps it — and by then `activeSlot` was already set
   * from the switch result, so re-deriving from `me` would add nothing.
   */
  // svelte-ignore state_referenced_locally
  let activeSlot = $state(String(me.id));
  // svelte-ignore state_referenced_locally
  activateAccount(activeSlot);
  /** Rows of the drawer's «Аккаунты» section, refreshed on demand. */
  let accounts = $state.raw<AccountInfo[]>([]);

  async function loadAccounts() {
    try {
      accounts = await api.accountsList();
    } catch {
      // The section simply stays as it was; switching still works.
    }
  }

  // `$state.raw`: these arrays are replaced wholesale, so Svelte does not
  // need to wrap every dialog in a deep reactive proxy.
  let dialogs = $state.raw<Dialog[]>([]);
  /** unlimitedPins mode: the pinned block sorts by the device-only order. */
  let unlimitedPins = $state(false);

  function pinOrder(list: Dialog[]): Dialog[] {
    if (!unlimitedPins) return list;
    const pinned = list
      .filter((d) => d.pinned)
      .sort((a, b) => (b.localPinOrder ?? 0) - (a.localPinOrder ?? 0));
    return [...pinned, ...list.filter((d) => !d.pinned)];
  }
  let done = $state(false);
  let loading = $state(false);
  let error = $state("");
  let activeId = $state<number | null>(null);
  let online = $state(true);
  let chat = $state<ReturnType<typeof Chat>>();

  /** Unsent texts by chat, kept for this computer only. */
  /** The "Экономия памяти" window. */
  let saver = $state(false);
  const SAVER = [
    {
      key: "avatars",
      title: "Фото на аватарках",
      note: "Без них — цветной кружок с буквой.",
    },
    {
      key: "autoloadImages",
      title: "Загружать картинки в чатах сами",
      note: "Без этого картинка и превью видео грузятся по клику.",
    },
    {
      key: "autoplayGifs",
      title: "Проигрывать GIF и видеостикеры",
      note: "Без этого они стоят на месте, пока не откроешь.",
    },
    {
      key: "customEmoji",
      title: "Кастомные эмодзи в реакциях",
      note: "Картинки таких реакций, по клику можно поставить такую же. Без этого — одна ✨ с общим числом.",
    },
    {
      key: "prefetchChats",
      title: "Подгружать верхние чаты заранее",
      note: "Десять верхних чатов открываются сразу, без ожидания сети.",
    },
  ] as const;

  const DRAFTS_KEY = "oxigram.drafts";
  /** How many chats from the top get their history fetched ahead of time. */
  const PREFETCH_CHATS = 10;
  /** Matches the first page a chat loads when opened. */
  const PREFETCH_PAGE = 50;
  let destroyed = false;
  $effect(() => () => {
    destroyed = true;
    // The typing expiries must not fire into a dead view's state.
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
  });
  function loadDrafts(slot: string): Record<string, string> {
    try {
      const stored: Record<string, string> =
        JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") ?? {};
      const migrated: Record<string, string> = {};
      let legacy = false;
      for (const [key, text] of Object.entries(stored)) {
        if (key.includes(":")) {
          migrated[key] = text;
        } else {
          // Old builds keyed drafts by peer id alone, so they leaked across
          // accounts: adopt them for the account loading them right now.
          migrated[`${slot}:${key}`] = text;
          legacy = true;
        }
      }
      if (legacy) {
        try {
          localStorage.setItem(DRAFTS_KEY, JSON.stringify(migrated));
        } catch {
          // The rekeying still holds for this session.
        }
      }
      return migrated;
    } catch {
      return {};
    }
  }
  // svelte-ignore state_referenced_locally
  let drafts = $state.raw<Record<string, string>>(loadDrafts(activeSlot));
  /** The account/peer of the currently open chat, captured at open() so the
   * unmount draft save uses the chat's own slot, not the active one. */
  let chatSlot = "";
  let chatPeer = 0;

  function saveDraft(slot: string, peerId: number, text: string) {
    const key = `${slot}:${peerId}`;
    const trimmed = text.trim() ? text : "";
    if ((drafts[key] ?? "") === trimmed) return;
    const { [key]: _, ...rest } = drafts;
    drafts = trimmed ? { ...rest, [key]: trimmed } : rest;
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    } catch {
      // Not remembered after a restart; still kept for this session.
    }
  }

  /** The dialog list previews drafts by peer id: this account's share only. */
  const listDrafts = $derived.by(() => {
    const prefix = `${activeSlot}:`;
    const byPeer: Record<number, string> = {};
    for (const [key, text] of Object.entries(drafts)) {
      if (key.startsWith(prefix)) byPeer[Number(key.slice(prefix.length))] = text;
    }
    return byPeer;
  });

  /** Who is typing where; each entry clears itself after a few seconds. */
  let typing = $state.raw<TypingState>({});
  const typingTimers = new Map<number, ReturnType<typeof setTimeout>>();

  function ontyping(peerId: number, userId: number, action: TypingAction) {
    clearTimeout(typingTimers.get(peerId));
    typingTimers.delete(peerId);
    if (action === "cancel") {
      // Only a real entry needs the copy: cancels arrive for every message,
      // most of them from chats that never reported typing.
      if (!(peerId in typing)) return;
      const { [peerId]: _, ...rest } = typing;
      typing = rest;
      return;
    }
    typing = { ...typing, [peerId]: { userId, action } };
    // Telegram repeats the status every few seconds while it lasts.
    typingTimers.set(
      peerId,
      setTimeout(() => {
        typingTimers.delete(peerId);
        const { [peerId]: _, ...rest } = typing;
        typing = rest;
      }, 6000),
    );
  }

  let drawer = $state(false);
  let showArchive = $state(false);
  let contactsOpen = $state(false);
  let theme = $state<Theme>(savedTheme());

  function toggleTheme() {
    theme = theme === "dark" ? "light" : "dark";
    applyTheme(theme);
  }

  /** Opens the private chat with a contact, even one with no messages yet. */
  function openContact(contact: Contact) {
    contactsOpen = false;
    showArchive = false;
    const known = dialogs.find((dialog) => dialog.id === contact.id);
    if (known) {
      open(known);
      return;
    }
    const stub: Dialog = {
      id: contact.id,
      kind: "user",
      title: contact.title,
      photoId: contact.photoId,
      lastText: "",
      lastDate: 0,
      lastOutgoing: false,
      lastId: 0,
      unread: 0,
      pinned: false,
      localPinOrder: 0,
      archived: false,
      readOutbox: 0,
      unreadReactions: 0,
      muted: false,
      contact: true,
      bot: false,
      presence: contact.presence,
    };
    dialogs = [stub, ...dialogs];
    open(stub);
  }
  /** A message to scroll to once its chat opens (from the global search). */
  let jumpTo = $state<number | null>(null);

  function openFound(hit: FoundMessage) {
    const known = dialogs.find((dialog) => dialog.id === hit.message.peerId);
    const target: Dialog = known ?? {
      id: hit.message.peerId,
      kind: hit.peer.kind,
      title: hit.peer.title,
      photoId: hit.peer.photoId,
      lastText: "",
      lastDate: 0,
      lastOutgoing: false,
      lastId: 0,
      unread: 0,
      pinned: false,
      localPinOrder: 0,
      archived: false,
      readOutbox: 0,
      unreadReactions: 0,
      muted: false,
      contact: false,
      bot: false,
      presence: null,
    };
    if (!known) dialogs = [target, ...dialogs];
    jumpTo = hit.message.id;
    open(target);
  }

  /** Opens a chat from a mention or a t.me link, adding it to the list if needed. */
  async function openChat(target: { username?: string; id?: number }) {
    try {
      let found: FoundChat | null = null;
      if (target.username) found = await api.resolveUsername(target.username, activeSlot);
      const id = found?.id ?? target.id;
      if (id === undefined) return;
      const known = dialogs.find((dialog) => dialog.id === id);
      if (known) {
        open(known);
        return;
      }
      const stub: Dialog = {
        id,
        kind: found?.kind ?? "user",
        title: found?.title ?? "",
        photoId: found?.photoId ?? null,
        lastText: "",
        lastDate: 0,
        lastOutgoing: false,
        lastId: 0,
        unread: 0,
        pinned: false,
        localPinOrder: 0,
        archived: false,
        readOutbox: 0,
        unreadReactions: 0,
        muted: false,
        contact: false,
        bot: false,
        presence: null,
      };
      dialogs = [stub, ...dialogs];
      open(stub);
    } catch (err) {
      showToast(describeError(err));
    }
  }

  let settings = $state(false);
  let cacheBytes = $state<number | null>(null);
  let autostart = $state(false);
  let privacy = $state<AppSettings | null>(null);

  // Figures for the settings window, fetched each time it opens. The memory
  // saver shares the same privacy snapshot, so it must refresh it too.
  $effect(() => {
    if (!settings && !saver) return;
    if (settings) {
      api.cacheSize().then((bytes) => (cacheBytes = bytes), () => (cacheBytes = null));
      api.autostartEnabled().then((on) => (autostart = on), () => {});
      filterDate = trackingFilterDate();
    }
    api.getSettings().then(
      (s) => {
        privacy = s;
        setTrackingSettings({ onOpen: s.stripTrackingOnOpen, onPaste: s.stripTrackingOnPaste });
        setShowSeconds(s.showSeconds);
      },
      () => (privacy = null),
    );
  });

  async function toggleSetting(
    key:
      | "ghostRead" | "ghostTyping" | "ghostOnline" | "saveDeleted" | "saveTtl" | "cacheRemovedChats"
      | "stripTrackingOnOpen" | "stripTrackingOnPaste" | "dateOfForwardedMsg"
      | "showResultsBeforeVoting" | "unlimitedPins" | "showSeconds" | "lazyAccounts",
    value: boolean,
    event?: Event,
  ) {
    const input = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    try {
      privacy = await api.setSetting(key, value);
      setTrackingSettings({
        onOpen: privacy.stripTrackingOnOpen,
        onPaste: privacy.stripTrackingOnPaste,
      });
      setShowSeconds(privacy.showSeconds);
      unlimitedPins = privacy.unlimitedPins;
      dialogs = pinOrder(dialogs);
      // Leaving local-pin mode must restore the server's pin order.
      if (key === "unlimitedPins" && !value) loadPage(true);
    } catch (err) {
      // The native checkbox already flipped; a rejected write must not leave
      // the UI claiming a value the backend never accepted. When no event was
      // passed (most toggles), reassign `privacy` so the bound `checked`
      // re-evaluates and Svelte restores the previous value.
      if (input) input.checked = privacy?.[key] ?? !value;
      else if (privacy) privacy = { ...privacy };
      showToast(describeError(err));
    }
  }

  /** Tracking-filter management (the «Ссылки» section). */
  let filterDate = $state<string | null>(null);
  let filterBusy = $state(false);

  async function refreshFilter() {
    filterBusy = true;
    try {
      const result = await updateTrackingFilter();
      filterDate = result.date;
      showToast(result.updated ? "Фильтр обновлён" : "Уже актуален");
    } catch (err) {
      showToast(describeError(err));
    } finally {
      filterBusy = false;
    }
  }

  function resetFilter() {
    if (filterBusy) return;
    resetTrackingFilter();
    filterDate = trackingFilterDate();
    showToast("Фильтр сброшен на встроенный");
  }

  /** The proxy field, editable apart from the switches (it is a string). */
  let proxyDraft = $state("");
  let proxyBusy = $state(false);

  $effect(() => {
    if (settings && privacy && !proxyBusy) proxyDraft = privacy.proxyUrl;
  });

  async function applyProxy() {
    if (proxyBusy) return;
    proxyBusy = true;
    try {
      privacy = await api.setProxy(proxyDraft);
      proxyDraft = privacy.proxyUrl;
      showToast("Прокси сохранён");
    } catch (err) {
      showToast(describeError(err));
    } finally {
      proxyBusy = false;
    }
  }

  async function clearMedia() {
    try {
      cacheBytes = await api.clearCache();
      forgetMediaUrls();
      showToast("Кэш очищен");
    } catch (err) {
      showToast(describeError(err));
    }
  }

  async function toggleAutostart() {
    try {
      await api.setAutostart(!autostart);
      autostart = !autostart;
    } catch (err) {
      showToast(describeError(err));
    }
  }

  /** Asked once before signing out, since it cannot be undone. */
  let confirmSignOut = $state(false);
  /** Drawer logout (✕ / context menu) asks through the shared Confirm before
   * the irreversible accounts_logout, like Settings does inline (N-09). */
  let confirmLogout = $state.raw<AccountInfo | null>(null);
  let infoId = $state<number | null>(null);
  /** The panel shows the own profile, not the "Saved Messages" chat. */
  let infoProfile = $state(false);
  let version = $state("");

  /** Unix seconds, ticking so "в сети" expires and "N минут назад" moves on. */
  let now = $state(Math.floor(Date.now() / 1000));
  $effect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") now = Math.floor(Date.now() / 1000);
    }, 30_000);
    return () => clearInterval(timer);
  });

  const active = $derived(dialogs.find((dialog) => dialog.id === activeId) ?? null);

  // Resizable chat list. `want` is what the user asked for; the shown width
  // is derived from it so a narrow window never loses the preference.
  const SIDEBAR_KEY = "oxigram.sidebarWidth";
  const COMPACT_W = 76;
  const MIN_W = 260;
  const MAX_W = 460;
  const DEFAULT_W = 320;
  const SNAP_W = 200;
  const MIN_CHAT_W = 360;
  const KEY_STEP = 16;

  function loadWidth(): number {
    try {
      const value = Number(localStorage.getItem(SIDEBAR_KEY));
      if (Number.isFinite(value) && value >= COMPACT_W && value <= MAX_W) return value;
    } catch {
      // Storage may be unavailable; the default is fine.
    }
    return DEFAULT_W;
  }

  let want = $state(loadWidth());
  let winW = $state(window.innerWidth);
  let resizing = $state(false);

  /** Maps a requested width to a legal one: compact below the snap point. */
  function fit(raw: number, room: number): number {
    if (raw < SNAP_W) return COMPACT_W;
    const cap = Math.min(MAX_W, room - MIN_CHAT_W);
    const lo = Math.min(MIN_W, cap);
    return Math.max(COMPACT_W, Math.min(cap, Math.max(lo, raw)));
  }

  // Wide windows keep the chat's profile as a third column, as Telegram
  // Desktop does; closing it there is remembered.
  const DOCK_KEY = "oxigram.infoDocked";
  const DOCK_MIN_WINDOW = 1200;
  const DOCK_W = 340;

  function loadDock(): boolean {
    try {
      return localStorage.getItem(DOCK_KEY) !== "0";
    } catch {
      return true;
    }
  }

  let dockWanted = $state(loadDock());
  const wide = $derived(winW >= DOCK_MIN_WINDOW);
  /** What the docked column shows, or null when there is none. */
  const dockId = $derived(
    !wide
      ? null
      : (infoId ??
          (dockWanted && active && active.kind !== "saved" ? active.id : null)),
  );

  function setDock(on: boolean) {
    dockWanted = on;
    try {
      localStorage.setItem(DOCK_KEY, on ? "1" : "0");
    } catch {
      // Not persisted; ignore.
    }
  }

  /** The chat header was clicked: toggle the column, or open the overlay. */
  function toggleInfo() {
    if (!active) return;
    infoProfile = false;
    if (!wide) {
      infoId = active.id;
    } else if (infoId !== null) {
      infoId = null;
      setDock(true);
    } else {
      // On wide screens the header opens the info column; it is closed only by
      // the panel's own ✕, so clicking the header never hides the info.
      setDock(true);
      if (active.kind === "saved") infoId = active.id;
    }
  }

  function closeDock() {
    if (infoId !== null) infoId = null;
    else setDock(false);
  }

  const sidebarW = $derived(fit(want, winW));
  const compact = $derived(sidebarW <= COMPACT_W);

  function saveWidth() {
    try {
      localStorage.setItem(SIDEBAR_KEY, String(want));
    } catch {
      // Not persisted; ignore.
    }
  }

  function dragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    resizing = true;
  }

  function dragMove(event: PointerEvent) {
    if (resizing) want = event.clientX;
  }

  function dragEnd() {
    if (!resizing) return;
    resizing = false;
    want = sidebarW;
    saveWidth();
  }

  function resetWidth() {
    want = DEFAULT_W;
    saveWidth();
  }

  function handleKey(event: KeyboardEvent) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? KEY_STEP : -KEY_STEP;
    if (compact) {
      if (delta > 0) want = MIN_W;
    } else if (sidebarW + delta < MIN_W) {
      want = COMPACT_W;
    } else {
      want = sidebarW + delta;
    }
    saveWidth();
  }

  async function loadPage(reset: boolean) {
    // A page queued or resolved after unmount belongs to nobody.
    if (destroyed) return;
    if (loading) {
      // Reconnect must not be lost behind an in-flight page: queue one
      // trailing full resync instead of dropping it on the floor.
      if (reset) resetRequested = true;
      return;
    }
    if (done && !reset) return;
    // Cap background paging: a 10k-dialog account otherwise grows the JS list
    // (and every rebuild's sort/filter cost) without bound. A full reset still
    // re-syncs; the cap only stops endless auto-paging.
    if (!reset && dialogs.length >= 2000) return;
    loading = true;
    error = "";
    // Account-switch guard: a page fetched for the previous account must not
    // land in the new account's list (the switch bumps pageGen and clears
    // loading so this request is superseded, not blocking).
    const gen = ++pageGen;
    const slot = activeSlot;
    try {
      const page = await api.loadDialogs(reset, slot);
      if (gen !== pageGen || slot !== activeSlot) return;
      // Pages UPSERT into the current list: pins and the old tail survive
      // until the full generation is done. Only its canonical snapshot may
      // replace the whole list, never a lone page 1 or a retry's last page.
      const byId = new Map(dialogs.map((dialog) => [dialog.id, dialog]));
      const pageDialogs = page.dialogs.map((dialog) => {
        // A read event may have advanced the watermark while this page was in flight.
        const current = byId.get(dialog.id);
        const next = current && current.readOutbox > dialog.readOutbox
          ? { ...dialog, readOutbox: current.readOutbox }
          : dialog;
        byId.set(dialog.id, next);
        return next;
      });
      const previousDepth = dialogs.length;
      if (page.resync_id !== resyncId) {
        // A new backend generation must REPLACE the list, even when its first
        // page is not the last: a mid-pagination generation switch used to
        // UPSERT new-gen rows into the old list (resync_id was ignored).
        const previous = dialogs;
        resyncId = page.resync_id;
        dialogs = pinOrder(pageDialogs);
        // The open chat may sit beyond page 1, or be a local stub the server
        // list does not contain. Keep its old row until the pages catch up;
        // otherwise every refresh/reconnect unmounts the Chat and jumps the
        // list to the top.
        const open = previous.find((dialog) => dialog.id === activeId);
        if (open && !dialogs.some((dialog) => dialog.id === open.id)) {
          dialogs = pinOrder([...dialogs, open]);
        }
        // The first page is short; keep paging in the background so a
        // refresh/reconnect does not truncate the already-loaded list.
        pendingDepth = previousDepth;
      } else if (page.done && page.start === 0) {
        dialogs = pinOrder(pageDialogs);
      } else {
        dialogs = pinOrder([...byId.values()]);
      }
      done = page.done;
      if (pendingDepth > 0) {
        if (page.done || dialogs.length >= pendingDepth) pendingDepth = 0;
        else queueMicrotask(() => loadPage(false));
      }
    } catch (err) {
      if (gen === pageGen) {
        // A generation replaced under us is not a user-visible failure: the
        // reset path already reloads; just allow the next call through.
        if (errorCode(err) !== "DIALOGS_SUPERSEDED") error = describeError(err);
        // Backend invalidated its iterator: the next call is a NEW generation,
        // not an exhausted continuation, so it must be allowed through.
        done = false;
      }
    } finally {
      if (gen === pageGen) loading = false;
      if (resetRequested) {
        resetRequested = false;
        queueMicrotask(() => loadPage(true));
      }
    }
  }

  let resetRequested = $state(false);

  let folders = $state.raw<Folder[]>([]);
  /** Bumped on account switch to discard in-flight dialog pages. */
  let pageGen = 0;
  /** The backend generation the visible list belongs to (resync_id). */
  let resyncId = 0;
  /** Depth to restore after a generation switch replaced the list. */
  let pendingDepth = 0;

  async function start() {
    getVersion().then(
      (value) => (version = value),
      () => {},
    );
    try {
      const s = await api.getSettings();
      privacy = s;
      unlimitedPins = s.unlimitedPins;
      setShowSeconds(s.showSeconds);
      setTrackingSettings({ onOpen: s.stripTrackingOnOpen, onPaste: s.stripTrackingOnPaste });
    } catch {
      // The module defaults already match the shipping settings.
    }
    // Cached dialogs are interactive while the first network page is
    // loading. Attach first so history can deliver their read snapshots.
    if (destroyed) return;
    let subscriptionError = "";
    try {
      await api.subscribe(onevents);
    } catch (err) {
      subscriptionError = describeError(err);
    }
    if (destroyed) return;
    const startSlot = activeSlot;
    try {
      const cached = await api.cachedDialogs(startSlot);
      if (destroyed || activeSlot !== startSlot) return;
      dialogs = pinOrder(cached);
    } catch {
      // The cache is only a head start; the network load below reports errors.
    }
    if (destroyed || activeSlot !== startSlot) return;
    await loadPage(true);
    if (destroyed || activeSlot !== startSlot) return;
    if (subscriptionError) error = subscriptionError;
    api.folders(me.id, startSlot).then(
      (list) => {
        if (!destroyed && activeSlot === startSlot) folders = list;
      },
      () => {},
    );
    prefetch();
  }

  /**
   * Warms the message cache of the chats at the top of the list, one at a
   * time in the background, so opening them shows messages at once instead
   * of waiting for the network. Nothing is marked read.
   */
  async function prefetch() {
    if (destroyed || !prefs.prefetchChats) return;
    const top = dialogs.filter((dialog) => !dialog.archived).slice(0, PREFETCH_CHATS);
    for (const dialog of top) {
      if (destroyed) return;
      try {
        await api.history(dialog.id, null, PREFETCH_PAGE, activeSlot);
      } catch {
        return; // Offline or rate-limited: opening a chat loads it anyway.
      }
    }
  }

  function open(dialog: Dialog) {
    activeId = dialog.id;
    // Capture the account this chat belongs to: its unmount draft save must
    // land under THIS slot, not whatever account is active by then.
    chatSlot = activeSlot;
    chatPeer = dialog.id;
    infoId = null;
    infoProfile = false;
    // The list's status may be minutes old; ask for the current one.
    if (dialog.kind === "user") {
      api.peerPresence(dialog.id, activeSlot).then(
        (presence) => presence && patch(dialog.id, { presence }),
        () => {},
      );
    }
  }

  /** Set by every in-place list mutation; onevents publishes only when a
   * batch actually changed something (no event-type whitelist to forget). */
  let listDirty = false;

  function patch(id: number, change: Partial<Dialog>) {
    const next = [...dialogs];
    patchIn(next, id, change);
    dialogs = next;
  }

  function onread(id: number) {
    patch(id, { unread: 0 });
  }

  /** Bumped to rebuild the open chat (e.g. after its history was cleared). */
  let chatEpoch = $state(0);
  let pendingDelete = $state<{ kind: "clear" | "delete"; dialog: Dialog } | null>(null);
  let forwarding = $state<{ from: number; ids: number[] } | null>(null);

  /** Drops every account-owned overlay/job target along with the list. */
  function resetForAccountChange() {
    pageGen++;
    resyncId = 0;
    pendingDepth = 0;
    loading = false;
    done = false;
    // Picture URLs and sizes belong to the previous account's files: drop the
    // media/avatar caches (and revoke their object URLs) before anything from
    // the new account is fetched under the same keys.
    forgetMediaUrls();
    closeOverlays();
    activeId = null;
    dialogs = [];
    folders = [];
    // The timers belong to the account being left: a callback must not fire
    // into the state the next account is about to build.
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    typing = {};
    pendingDelete = null;
    forwarding = null;
    infoId = null;
    infoProfile = false;
  }

  async function togglePin(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.pinDialog(dialog.id, !dialog.pinned, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const updated = { ...dialog, pinned: !dialog.pinned };
      if (updated.pinned) {
        if (unlimitedPins) {
          // Mirror set_local_pin: the newest pin takes max+1, so the next
          // pinOrder sort keeps it on top instead of dropping it below older
          // pins until a DB re-read. Server mode keeps the server's order.
          // A reduce, not a spread: huge lists would overflow Math.max's stack.
          updated.localPinOrder =
            dialogs.reduce((max, d) => Math.max(max, d.localPinOrder), 0) + 1;
        }
        dialogs = [updated, ...dialogs.filter((d) => d.id !== dialog.id)];
      } else lift(updated);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  async function markUnread(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.markUnread(dialog.id, true, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      patch(dialog.id, { unread: Math.max(1, dialog.unread) });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  async function toggleMute(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.setMuted(dialog.id, !dialog.muted, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      patch(dialog.id, { muted: !dialog.muted });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  // The backend rings for new messages; it needs to know which chat is open
  // and how many unread messages wait (title bar and tray tooltip).
  $effect(() => {
    api.setActiveChat(activeId).catch(() => {});
  });
  const unreadTotal = $derived(
    dialogs.reduce((sum, dialog) => (dialog.muted || dialog.archived ? sum : sum + dialog.unread), 0),
  );
  $effect(() => {
    api.setUnread(unreadTotal).catch(() => {});
  });

  async function toggleArchive(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.archiveDialog(dialog.id, !dialog.archived, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      patch(dialog.id, { archived: !dialog.archived });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  async function confirmPending() {
    const current = pendingDelete;
    pendingDelete = null;
    if (!current) return;
    const job = startAccountJob(activeSlot);
    const { kind, dialog } = current;
    try {
      if (kind === "clear") {
        await api.clearHistory(dialog.id, activeSlot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        patch(dialog.id, { lastText: "", unread: 0, unreadReactions: 0 });
        if (dialog.id === activeId) chatEpoch += 1;
      } else {
        await api.deleteChat(dialog.id, activeSlot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        dialogs = dialogs.filter((d) => d.id !== dialog.id);
        if (activeId === dialog.id) activeId = null;
      }
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  async function forwardTo(target: Dialog, dropAuthor = false) {
    const pending = forwarding;
    forwarding = null;
    if (!pending) return;
    const job = startAccountJob(activeSlot);
    try {
      const result = await api.forwardMessages(pending.from, pending.ids, target.id, dropAuthor, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const sent = result.rows;
      const last = sent[sent.length - 1];
      if (last) showLatest(last);
      if (result.skipped > 0) {
        // Only the copy-resend path reports skips; a normal forward's echo may
        // be empty or short without anything being skipped.
        showToast(
          `Скопировано ${sent.length} из ${sent.length + result.skipped}: остальное скопировать нельзя`,
        );
      } else {
        showToast(`Переслано в «${dialogTitle(target)}»`);
      }
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  const pendingTexts = $derived.by(() => {
    if (!pendingDelete) return null;
    const { kind, dialog } = pendingDelete;
    const name = dialogTitle(dialog);
    if (kind === "clear") {
      return {
        title: "Очистить историю",
        text: `Вся переписка в чате «${name}» будет удалена. Это нельзя отменить.`,
        label: "Очистить",
      };
    }
    if (dialog.kind === "group" || dialog.kind === "channel") {
      const noun = dialog.kind === "group" ? "группу" : "канал";
      return { title: `Покинуть ${noun}`, text: `Вы покинете «${name}».`, label: "Покинуть" };
    }
    return {
      title: "Удалить чат",
      text: `Чат «${name}» и его история будут удалены у вас.`,
      label: "Удалить",
    };
  });

  async function markRead(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.markRead(dialog.id, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      onread(dialog.id);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) error = describeError(err);
    }
  }

  function lift(updated: Dialog) {
    const next = [...dialogs];
    liftIn(next, updated);
    dialogs = next;
  }

  /** Reflects a new message in the list, adding the chat if it is not there
   * yet. In-place core shared by the batch path and single sends. */
  function showLatestIn(list: Dialog[], message: Message, peer?: UiEvent & { type: "message" }) {
    const current = list.find((dialog) => dialog.id === message.peerId);
    if (!current && !peer) return;
    // A chat that is not in the list and arrived without its details (short
    // updates carry none, e.g. a message sent from the phone): reload the
    // list instead of showing a nameless placeholder row.
    if (!current && !peer!.peer.title && peer!.peer.kind !== "saved") {
      loadPage(true);
      return;
    }
    const seen = message.outgoing || (message.peerId === activeId && document.hasFocus());
    const base: Dialog = current ?? {
      id: message.peerId,
      kind: peer!.peer.kind,
      title: peer!.peer.title,
      photoId: peer!.peer.photoId,
      lastText: "",
      lastDate: 0,
      lastOutgoing: false,
      lastId: 0,
      unread: 0,
      pinned: false,
      localPinOrder: 0,
      archived: false,
      readOutbox: 0,
      unreadReactions: 0,
      muted: false,
      contact: false,
      bot: false,
      presence: null,
    };
    // An older message arriving late must not replace a newer preview, and a
    // duplicate of the current last message (same id/date) must not bump the
    // unread badge a second time.
    if (current && message.id === current.lastId) return;
    if (current && message.date < current.lastDate) return;
    liftIn(list, {
      ...base,
      lastText: message.text || `[${message.kind}]`,
      lastDate: message.date,
      lastOutgoing: message.outgoing,
      lastId: message.id,
      unread: seen ? base.unread : base.unread + 1,
    });
    listDirty = true;
  }

  function showLatest(message: Message, peer?: UiEvent & { type: "message" }) {
    const next = [...dialogs];
    showLatestIn(next, message, peer);
    dialogs = next;
  }

  function onsent(message: Message) {
    showLatest(message);
  }

  /**
   * Events arrive wrapped in envelopes that name their account. Only the
   * active account's events reach the handlers below — the window shows one
   * account at a time, and the unread total (the one cross-account figure)
   * is computed backend-side, so foreign envelopes are simply dropped.
   * The whole batch mutates ONE working copy, published once: up to 100
   * events used to mean 100 full list copies. Sequential semantics hold —
   * each event sees the previous one's result.
   */
  function onevents(envelopes: UiEventEnvelope[]) {
    // The backend may still deliver a batch after this view was swapped out.
    if (destroyed) return;
    const mine = envelopes.filter(({ account }) => account === activeSlot);
    if (mine.length === 0) return;
    const list = [...dialogs];
    listDirty = false;
    const chatEvents: UiEvent[] = [];
    for (const { event } of mine) {
      handleEvent(event, list, chatEvents);
    }
    // Publish only when a mutation actually happened (typing/connection
    // batches leave the list untouched).
    if (listDirty) dialogs = list;
    // One chat batch: the open chat rebuilds its message list once, not per event.
    if (chatEvents.length) chat?.receiveBatch(chatEvents);
  }

  function handleEvent(event: UiEvent, list: Dialog[], chatEvents: UiEvent[]) {
    if (event.type === "connection") {
      online = event.online;
      // Whatever happened while offline was missed: start from a fresh list.
      if (event.online) loadPage(true);
    } else if (event.type === "readOutbox") {
      const dialog = list.find((d) => d.id === event.peerId);
      if (dialog && event.maxId > dialog.readOutbox) {
        listDirty = patchIn(list, event.peerId, { readOutbox: event.maxId }) || listDirty;
      }
      // Forward both sources to Chat. A dialog opened from search can be a
      // stub outside this list, and Chat uses the source for its read time.
      chatEvents.push(event);
    } else if (event.type === "readInbox") {
      // Read on another device: the badge drops to the server's remaining count.
      listDirty = patchIn(list, event.peerId, { unread: event.stillUnread }) || listDirty;
      // Same for the open chat's "new messages below" counter.
      chatEvents.push(event);
    } else if (event.type === "typing") {
      ontyping(event.peerId, event.userId, event.action);
    } else if (event.type === "presence") {
      // patchIn reports whether the chat is in the list; nothing to guard.
      listDirty = patchIn(list, event.peerId, { presence: event.presence }) || listDirty;
    } else {
      if (event.type === "message") {
        showLatestIn(list, event.message, event);
        if (!event.message.outgoing) ontyping(event.message.peerId, 0, "cancel");
      }
      chatEvents.push(event);
    }
  }

  function closeOverlays() {
    drawer = false;
    settings = false;
    saver = false;
    confirmSignOut = false;
    confirmLogout = null;
  }

  function openSaved() {
    closeOverlays();
    const saved = dialogs.find((dialog) => dialog.kind === "saved");
    if (saved) open(saved);
    else error = "Чат «Избранное» ещё не загружен — прокрутите список чатов ниже.";
  }

  /**
   * Esc peels one layer at a time, as in Telegram Desktop: an open menu,
   * viewer or panel first (they close themselves), then the chat itself.
   * Runs in the capture phase, before those layers react and disappear.
   */
  function onescape(event: KeyboardEvent) {
    // Ctrl+Tab / Ctrl+Shift+Tab: next / previous chat, as in Telegram Desktop.
    if (event.ctrlKey && event.key === "Tab") {
      event.preventDefault();
      // A modal owns the keyboard: switching chats underneath would strand it.
      if (modalOpen()) return;
      const list = dialogs.filter((dialog) => !dialog.archived);
      if (list.length === 0) return;
      const at = list.findIndex((dialog) => dialog.id === activeId);
      const next = at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + list.length) % list.length;
      open(list[next]);
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    if (contactsOpen) return;
    // The logout Confirm owns this Escape and cancels itself; closing the
    // drawer underneath would strand the confirmation (one layer per key).
    if (confirmLogout) return;
    // A context menu/Confirm/picker can sit ABOVE the drawer; it owns this
    // Escape. Consuming the key here used to leave the menu hanging.
    if (
      document.querySelector(
        ".menu[role=menu], .confirm, .picker, .viewer, .emoji-panel",
      )
    ) {
      return;
    }
    if (drawer || settings || saver) {
      // stopImmediate (not stopPropagation): other window-capture listeners
      // would otherwise peel a second layer with the same key.
      event.stopImmediatePropagation();
      closeOverlays();
      return;
    }
    if (layerOpen()) return;
    if (infoId !== null) {
      // A docked profile is closed here; the overlay panel closes itself, so
      // in that case the key must keep propagating to its own handler.
      if (wide) {
        event.stopPropagation();
        infoId = null;
      }
      return;
    }
    // This handler consumes the key: no layer below may also react to it.
    event.stopPropagation();
    activeId = null;
    // Otherwise the chat's row keeps its keyboard-focus outline.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  async function signOut() {
    // Route through the same path as the drawer logout: purge the account's
    // drafts, invalidate its jobs, reset the lists and reconcile to whatever
    // the backend picks next. The legacy sign_out left a stale view bound to
    // the old slot while slot-less commands went to the new active account.
    if (!accounts.length) await loadAccounts();
    const account =
      accounts.find((a) => a.slot === activeSlot) ?? ({ slot: activeSlot } as AccountInfo);
    await logoutAccount(account);
  }

  /** Switching replaces every list and the profile, so the app starts over. */
  async function switchAccount(account: AccountInfo) {
    const previousSlot = activeSlot;
    // Invalidate first, while the backend switch is still awaiting its lock or
    // network state. Old confirmations cannot start under the new active slot,
    // and no old job may publish into the cleared list during the transition.
    activateAccount("");
    resetForAccountChange();
    try {
      const next = await api.accountsSwitch(account.slot);
      activateAccount(account.slot);
      activeSlot = account.slot;
      onstate(next);
      loadAccounts();
      loadPage(true);
      if (next.stage === "ready") {
        const switchSlot = activeSlot;
        api.folders(next.me.id, activeSlot).then(
          (list) => {
            if (activeSlot === switchSlot) folders = list;
          },
          () => {},
        );
      }
    } catch (err) {
      activateAccount(previousSlot);
      activeSlot = previousSlot;
      resetForAccountChange();
      loadPage(true);
      showToast(describeError(err));
    }
  }

  async function addAccount() {
    try {
      // The state turns "needPhone"; App swaps this view for the login flow,
      // which offers «Отменить» because other accounts already exist.
      onstate(await api.accountsAdd());
    } catch (err) {
      showToast(describeError(err));
    }
  }

  /** Drawer logout asks first: the session and cache erase cannot be undone. */
  function askLogout(account: AccountInfo) {
    confirmLogout = account;
  }

  async function doLogout() {
    const account = confirmLogout;
    confirmLogout = null;
    if (account) await logoutAccount(account);
  }

  async function logoutAccount(account: AccountInfo) {
    try {
      const next = await api.accountsLogout(account.slot);
      // The logged-out account's drafts must not survive logout.
      const prefix = `${account.slot}:`;
      drafts = Object.fromEntries(
        Object.entries(drafts).filter(([key]) => !key.startsWith(prefix)),
      );
      try {
        localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
      } catch {
        // Kept for this session only.
      }
      if (account.slot === activeSlot) {
        // The active account is gone: invalidate its jobs before showing
        // whatever the backend picked next (or leaving the ready view).
        activateAccount(next.stage === "ready" ? String(next.me.id) : "");
        if (next.stage === "ready") activeSlot = String(next.me.id);
        resetForAccountChange();
        onstate(next);
        // Without a ready account there is no slot to page: the list is
        // already cleared by resetForAccountChange.
        if (next.stage === "ready") loadPage(true);
        if (next.stage === "ready") {
          const logoutSlot = activeSlot;
          api.folders(next.me.id, activeSlot).then(
            (list) => {
              if (activeSlot === logoutSlot) folders = list;
            },
            () => {},
          );
        }
      }
      loadAccounts();
    } catch (err) {
      showToast(describeError(err));
    }
  }

  // The list may be stale (unread badges, online dots): refresh on open.
  $effect(() => {
    if (drawer) loadAccounts();
  });

  start();
</script>

<svelte:window onkeydowncapture={onescape} bind:innerWidth={winW} />

<div
  class="layout"
  class:resizing
  style:grid-template-columns="{sidebarW}px 1fr{dockId !== null ? ` ${DOCK_W}px` : ''}"
>
  <aside>
    {#key activeSlot}
    <DialogList
      bind:showArchive
      {compact}
      {dialogs}
      {activeId}
      {now}
      {typing}
      drafts={listDrafts}
      {folders}
      slot={activeSlot}
      onopenmessage={openFound}
      onopenchat={(id) => openChat({ id })}
      {loading}
      {error}
      {online}
      onopen={open}
      onend={() => loadPage(false)}
      onmenu={() => (drawer = true)}
      onmarkread={markRead}
      oninfo={(dialog) => ((infoId = dialog.id), (infoProfile = false))}
      onpin={togglePin}
      onunread={markUnread}
      onarchive={toggleArchive}
      onmute={toggleMute}
      onclear={(dialog) => (pendingDelete = { kind: "clear", dialog })}
      ondelete={(dialog) => (pendingDelete = { kind: "delete", dialog })}
    />
    {/key}
    <!-- A focusable separator is a WAI-ARIA "window splitter" widget. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="grip"
      role="separator"
      aria-orientation="vertical"
      aria-label="Ширина списка чатов"
      aria-valuenow={sidebarW}
      aria-valuemin={COMPACT_W}
      aria-valuemax={MAX_W}
      tabindex="0"
      onpointerdown={dragStart}
      onpointermove={dragMove}
      onpointerup={dragEnd}
      onpointercancel={dragEnd}
      ondblclick={resetWidth}
      onkeydown={handleKey}
    ></div>
  </aside>
  <section>
    {#if active}
      {#key `${activeSlot}:${active.id}:${chatEpoch}`}
        <Chat
          bind:this={chat}
          dialog={active}
          slot={activeSlot}
          appSettings={privacy}
          {now}
          typing={typing[active.id] ?? null}
          {onread}
          {onsent}
          oninfo={toggleInfo}
          onforward={(ids) => (forwarding = { from: active.id, ids })}
          onopenchat={openChat}
          initialDraft={drafts[`${activeSlot}:${active.id}`] ?? ""}
          {jumpTo}
          onjumped={() => (jumpTo = null)}
          ondraft={(text, update) =>
            // The immutable payload names the chat that produced the text.
            // The mutable chatSlot/chatPeer already point at the NEXT chat
            // when a fast switch flushes this one's draft on unmount.
            saveDraft(update?.slot ?? chatSlot, update?.peerId ?? chatPeer, update?.text ?? text)}
        />
      {/key}
    {:else}
      <p class="empty"><span>Выберите чат, чтобы начать общение</span></p>
    {/if}
    {#if infoId !== null && !wide}
      <InfoPanel
        peerId={infoId}
        slot={activeSlot}
        {now}
        profile={infoProfile}
        onclose={() => (infoId = null)}
        onmuted={(muted) => infoId !== null && patch(infoId, { muted })}
      />
    {/if}
  </section>
  {#if dockId !== null}
    <div class="dock">
      {#key dockId}
        <InfoPanel
          peerId={dockId}
          slot={activeSlot}
          {now}
          profile={infoId !== null && infoProfile}
          docked
          onclose={closeDock}
          onmuted={(muted) => patch(dockId, { muted })}
        />
      {/key}
    </div>
  {/if}
</div>

{#if pendingDelete && pendingTexts}
  <Confirm
    title={pendingTexts.title}
    text={pendingTexts.text}
    confirmLabel={pendingTexts.label}
    onconfirm={confirmPending}
    oncancel={() => (pendingDelete = null)}
  />
{/if}

{#if confirmLogout}
  <Confirm
    title="Выйти из аккаунта?"
    text="Сессия и кэш на этом компьютере будут удалены. Войти придётся заново."
    confirmLabel="Выйти"
    onconfirm={doLogout}
    oncancel={() => (confirmLogout = null)}
  />
{/if}

{#if forwarding}
  <ForwardPicker {dialogs} onpick={forwardTo} onclose={() => (forwarding = null)} />
{/if}

<Toast />

{#if drawer}
  <div class="backdrop" onclick={closeOverlays} role="presentation"></div>
  <nav class="drawer" aria-label="Меню">
    <div class="profile">
      <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={52} />
      <span class="name">{me.name}</span>
      {#if me.phone}<span class="dim">+{me.phone}</span>{/if}
    </div>
    <div class="accounts" role="group" aria-label="Аккаунты">
      <span class="accounts-title dim">Аккаунты</span>
      {#each accounts as account (account.slot)}
        <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
        <div
          class="account"
          class:active={account.slot === activeSlot}
          class:offline={!account.online}
          role="button"
          tabindex="0"
          onclick={() => switchAccount(account)}
          onkeydown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              switchAccount(account);
            }
          }}
          oncontextmenu={(event) =>
            openMenu(event, [
              {
                label: "Выйти из аккаунта",
                danger: true,
                action: () => askLogout(account),
              },
            ])}
        >
          <Avatar peerId={account.userId} photoId={account.photoId} title={account.name} size={32} />
          <span class="account-name">{account.name}</span>
          {#if account.unread > 0}
            <span class="account-unread">{account.unread > 999 ? "999+" : account.unread}</span>
          {/if}
          {#if account.slot === activeSlot}
            <span class="account-dot" aria-label="Активный аккаунт"></span>
          {/if}
          <!-- The same «Выйти» as in the context menu, for discoverability. -->
          <button
            class="account-leave"
            aria-label="Выйти из аккаунта"
            title="Выйти из аккаунта"
            onclick={(event) => {
              event.stopPropagation();
              askLogout(account);
            }}>✕</button
          >
        </div>
      {/each}
      <button class="add-account" onclick={addAccount}>Добавить аккаунт</button>
    </div>
    <button
      onclick={() => {
        closeOverlays();
        infoId = me.id;
        infoProfile = true;
      }}>Мой профиль</button
    >
    <button onclick={openSaved}>Избранное</button>
    <button
      onclick={() => {
        closeOverlays();
        showArchive = true;
      }}>Архив</button
    >
    <button
      onclick={() => {
        closeOverlays();
        contactsOpen = true;
      }}>Контакты</button
    >
    <button class="toggle" onclick={toggleTheme} role="switch" aria-checked={theme === "dark"}>
      <span>Ночной режим</span>
      <span class="switch" class:on={theme === "dark"}></span>
    </button>
    <button
      onclick={() => {
        closeOverlays();
        loadPage(true);
      }}>Обновить список чатов</button
    >
    <button
      onclick={() => {
        drawer = false;
        saver = true;
      }}>Экономия памяти</button
    >
    <button
      onclick={() => {
        drawer = false;
        settings = true;
      }}>Настройки</button
    >
    <span class="version dim">Oxigram {version}</span>
  </nav>
{/if}

{#if contactsOpen}
  <Contacts {now} slot={activeSlot} onpick={openContact} onclose={() => (contactsOpen = false)} />
{/if}

{#if saver}
  <div class="backdrop" onclick={closeOverlays} role="presentation"></div>
  <div class="modal" role="dialog" aria-label="Экономия памяти">
    <h2>Экономия памяти</h2>
    <p class="dim hint">
      Что включено, то занимает память и трафик. Выключенное не загружается совсем.
    </p>
    <div class="prefs">
      {#each SAVER as option (option.key)}
        <label class="pref">
          <span class="pref-text">
            <span>{option.title}</span>
            <span class="dim">{option.note}</span>
          </span>
          <input
            type="checkbox"
            checked={prefs[option.key]}
            onchange={(event) => {
              prefs[option.key] = event.currentTarget.checked;
              saveSettings();
            }}
          />
        </label>
      {/each}
      <label class="pref">
        <span class="pref-text">
          <span>Неактивные аккаунты — без live-соединения</span>
          <span class="dim">Экономит память и трафик. Непрочитанное неактивных аккаунтов пересчитывается из локального кэша раз в минуту; новые сообщения и уведомления из трея приходят только когда аккаунт подключён. Отправку перед переключением может не завершиться. Настройка применяется при следующем запуске приложения (закрытие в трей не перезапускает его).</span>
        </span>
        <input
          type="checkbox"
          checked={privacy?.lazyAccounts ?? false}
          disabled={privacy === null}
          onchange={(event) => toggleSetting("lazyAccounts", event.currentTarget.checked, event)}
        />
      </label>
    </div>
    <div class="actions">
      <button class="ghost" onclick={closeOverlays}>Закрыть</button>
    </div>
  </div>
{/if}

{#if settings}
  <div class="backdrop" onclick={closeOverlays} role="presentation"></div>
  <div class="modal" role="dialog" aria-label="Настройки">
    <h2>Настройки</h2>
    <dl>
      <dt>Версия</dt>
      <dd>{version || "—"}</dd>
      <dt>Аккаунт</dt>
      <dd>{me.name}{me.username ? ` · @${me.username}` : ""}</dd>
      <dt>Ключи API</dt>
      <dd>Встроенные ключи Telegram Desktop; свои можно задать после выхода из аккаунта.</dd>
    </dl>

    <div class="prefs">
      <div class="pref">
        <span>Размер текста</span>
        <div class="segmented" role="radiogroup" aria-label="Размер текста">
          {#each [["small", "Мелкий"], ["normal", "Обычный"], ["large", "Крупный"]] as [value, label] (value)}
            <button
              role="radio"
              aria-checked={prefs.textSize === value}
              class:on={prefs.textSize === value}
              onclick={() => {
                prefs.textSize = value as typeof prefs.textSize;
                saveSettings();
              }}>{label}</button
            >
          {/each}
        </div>
      </div>
      <label class="pref">
        <span>Запускать вместе с системой (сразу в трей)</span>
        <input type="checkbox" checked={autostart} onchange={toggleAutostart} />
      </label>
      <div class="pref">
        <span>Кэш медиа: {cacheBytes === null ? "…" : formatFileSize(cacheBytes)}</span>
        <button class="ghost" onclick={clearMedia} disabled={!cacheBytes}>Очистить</button>
      </div>
    </div>

    <h3 class="section-title">Приватность</h3>
    <div class="prefs">
      <label class="pref">
        <span>Не отправлять прочтения</span>
        <input
          type="checkbox"
          checked={privacy?.ghostRead ?? false}
          onchange={(event) => toggleSetting("ghostRead", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Не показывать „печатает…“</span>
        <input
          type="checkbox"
          checked={privacy?.ghostTyping ?? false}
          onchange={(event) => toggleSetting("ghostTyping", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Не показывать онлайн</span>
        <input
          type="checkbox"
          checked={privacy?.ghostOnline ?? false}
          onchange={(event) => toggleSetting("ghostOnline", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Сохранять удалённые сообщения</span>
        <input
          type="checkbox"
          checked={privacy?.saveDeleted ?? false}
          onchange={(event) => toggleSetting("saveDeleted", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Сохранять исчезающие медиа</span>
        <input
          type="checkbox"
          checked={privacy?.saveTtl ?? false}
          onchange={(event) => toggleSetting("saveTtl", event.currentTarget.checked, event)}
        />
      </label>
      <p class="dim hint">
        Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
      </p>
    </div>

    <h3 class="section-title">Чаты и сеть</h3>
    <div class="prefs">
      <label class="pref">
        <span>Кэшировать удалённые чаты (кик из группы, удаление) — история остаётся доступной в архиве</span>
        <input
          type="checkbox"
          checked={privacy?.cacheRemovedChats ?? false}
          onchange={(event) => toggleSetting("cacheRemovedChats", event.currentTarget.checked, event)}
        />
      </label>
      <div class="pref">
        <span>Прокси Socks5 (например, 127.0.0.1:9050)</span>
        <div class="proxy-row">
          <input
            class="proxy-input"
            bind:value={proxyDraft}
            placeholder="выключен"
            spellcheck="false"
            autocomplete="off"
          />
          <button class="ghost" onclick={applyProxy} disabled={proxyBusy}>
            {proxyBusy ? "…" : "Сохранить"}
          </button>
        </div>
      </div>
      <p class="dim hint">
        Прокси применяется сразу ко всем аккаунтам. Пустое поле — прямое соединение.
      </p>
    </div>

    <h3 class="section-title">Ссылки</h3>
    <div class="prefs">
      <label class="pref">
        <span>Убирать трекинг из ссылок при открытии</span>
        <input
          type="checkbox"
          checked={privacy?.stripTrackingOnOpen ?? true}
          onchange={(event) => toggleSetting("stripTrackingOnOpen", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Убирать трекинг из ссылок при вставке</span>
        <input
          type="checkbox"
          checked={privacy?.stripTrackingOnPaste ?? true}
          onchange={(event) => toggleSetting("stripTrackingOnPaste", event.currentTarget.checked, event)}
        />
      </label>
      <div class="pref">
        <span>Фильтр трекинга{filterDate ? ` от ${filterDate}` : ""}</span>
        <button class="ghost" onclick={refreshFilter} disabled={filterBusy}>
          {filterBusy ? "…" : "Обновить"}
        </button>
        <button class="ghost" onclick={resetFilter} disabled={filterBusy}>Сбросить</button>
      </div>
      <p class="dim hint">
        Фильтр AdGuard URL Tracking Protection: убирает utm-метки и прочие трекинг-параметры, адрес сайта не меняется.
      </p>
    </div>

    <h3 class="section-title">Вид и чаты</h3>
    <div class="prefs">
      <label class="pref">
        <span>Показывать дату пересылки сообщения</span>
        <input
          type="checkbox"
          checked={privacy?.dateOfForwardedMsg ?? true}
          onchange={(event) => toggleSetting("dateOfForwardedMsg", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Показывать результаты опроса до голосования</span>
        <input
          type="checkbox"
          checked={privacy?.showResultsBeforeVoting ?? true}
          onchange={(event) => toggleSetting("showResultsBeforeVoting", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Показывать секунды во времени сообщений</span>
        <input
          type="checkbox"
          checked={privacy?.showSeconds ?? true}
          onchange={(event) => toggleSetting("showSeconds", event.currentTarget.checked, event)}
        />
      </label>
      <label class="pref">
        <span>Бесконечное закрепление чатов</span>
        <input
          type="checkbox"
          checked={privacy?.unlimitedPins ?? false}
          onchange={(event) => toggleSetting("unlimitedPins", event.currentTarget.checked, event)}
        />
      </label>
      <p class="dim hint">
        Закрепления хранятся только на этом устройстве и не синхронизируются с Telegram.
      </p>
    </div>
    <div class="actions">
      {#if confirmSignOut}
        <span class="dim">Сессия и кэш на этом компьютере будут удалены.</span>
        <button class="ghost" onclick={() => (confirmSignOut = false)}>Отмена</button>
        <button class="danger" onclick={signOut}>Выйти</button>
      {:else}
        <button class="ghost" onclick={closeOverlays}>Закрыть</button>
        <button class="ghost danger-text" onclick={() => (confirmSignOut = true)}>
          Выйти из аккаунта
        </button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .layout {
    height: 100%;
    display: grid;
    grid-template-columns: 320px 1fr;
  }

  .layout.resizing {
    cursor: col-resize;
    user-select: none;
  }

  aside {
    position: relative;
    min-width: 0;
    min-height: 0;
    border-right: 1px solid var(--border);
    background: var(--bg-raised);
  }

  .grip {
    position: absolute;
    top: 0;
    bottom: 0;
    right: -3px;
    z-index: 5;
    width: 6px;
    cursor: col-resize;
    touch-action: none;
  }

  .grip:hover,
  .grip:focus-visible,
  .layout.resizing .grip {
    background: var(--accent);
    opacity: 0.5;
  }

  .grip:focus-visible {
    outline: none;
  }

  section {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--chat-bg);
  }

  .dock {
    min-width: 0;
    min-height: 0;
  }

  .empty {
    height: 100%;
    margin: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .empty span {
    padding: 5px 14px;
    border-radius: 14px;
    background: var(--bg-raised);
    color: var(--text-dim);
    font-size: 13px;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 15;
    background: rgb(0 0 0 / 45%);
  }

  .drawer {
    position: fixed;
    inset: 0 auto 0 0;
    z-index: 16;
    width: 280px;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    background: var(--bg-raised);
    box-shadow: 4px 0 20px rgb(0 0 0 / 40%);
  }

  .profile {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 20px 18px 14px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 6px;
  }

  .name {
    margin-top: 10px;
    font-weight: 600;
  }

  .accounts {
    display: flex;
    flex-direction: column;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 6px;
  }

  .accounts-title {
    padding: 8px 18px 4px;
    font-size: 12px;
  }

  .account {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 18px;
    cursor: pointer;
  }

  .account:hover {
    background: var(--bg-hover);
  }

  .account.active {
    background: var(--bg-active);
    color: #fff;
  }

  /* Offline accounts stay clickable (switch reconnects them) but look asleep. */
  .account.offline {
    opacity: 0.55;
  }

  .account-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
  }

  .account-unread {
    flex: none;
    min-width: 20px;
    padding: 1px 6px;
    border-radius: 10px;
    background: var(--accent);
    color: #fff;
    font-size: 12px;
    font-weight: 600;
    text-align: center;
  }

  .account.active .account-unread {
    background: #fff;
    color: var(--bg-active);
  }

  .account-dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
  }

  .account.active .account-dot {
    background: #fff;
  }

  /* Scoped under `.drawer` so these beat the generic `.drawer button` rule. */
  .drawer .account-leave {
    flex: none;
    display: none;
    padding: 2px 6px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font-size: 13px;
    line-height: 1;
  }

  .account:hover .account-leave,
  .account:focus-visible .account-leave {
    display: block;
  }

  .drawer .account-leave:hover {
    background: var(--danger);
    color: var(--danger-text);
  }

  .drawer .add-account {
    padding: 9px 18px;
    border: none;
    background: transparent;
    color: var(--accent);
    font-weight: 400;
    text-align: left;
  }

  .drawer .add-account:hover {
    background: var(--bg-hover);
  }

  .drawer button {
    padding: 11px 18px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .switch {
    position: relative;
    width: 34px;
    height: 18px;
    border-radius: 9px;
    background: var(--bg-input);
    transition: background 0.15s;
  }

  .switch::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    background: var(--text-dim);
    transition: transform 0.15s;
  }

  .switch.on {
    background: var(--accent);
  }

  .switch.on::after {
    transform: translateX(16px);
    background: #fff;
  }

  .drawer button:hover {
    background: var(--bg-hover);
  }

  .version {
    margin-top: auto;
    padding: 12px 18px;
    font-size: 12px;
  }

  .modal {
    position: fixed;
    inset: 50% auto auto 50%;
    z-index: 16;
    width: min(420px, calc(100% - 32px));
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    transform: translate(-50%, -50%);
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 22px;
    border-radius: 12px;
    background: var(--bg-raised);
    box-shadow: 0 10px 40px rgb(0 0 0 / 50%);
  }

  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }

  .section-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }

  dl {
    margin: 0;
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 10px 16px;
  }

  dt {
    color: var(--text-dim);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .prefs {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  .hint {
    margin: -4px 0 14px;
    font-size: 13px;
  }

  .pref-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .pref-text .dim {
    font-size: 12.5px;
  }

  .pref {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 14px;
  }

  .proxy-row {
    display: flex;
    gap: 8px;
    min-width: 0;
  }

  .proxy-input {
    width: 190px;
  }

  .segmented {
    display: flex;
    border-radius: 8px;
    background: var(--bg-input);
    overflow: hidden;
  }

  .segmented button {
    padding: 5px 10px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text-dim);
    font-size: 13px;
    font-weight: 500;
  }

  .segmented button.on {
    background: var(--accent);
    color: #fff;
  }

  .actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
  }

  .actions span {
    flex: 1 1 100%;
    font-size: 13px;
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  .danger-text {
    color: var(--danger);
  }
</style>
