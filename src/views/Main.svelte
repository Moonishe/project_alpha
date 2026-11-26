<script lang="ts">
  import { onDestroy, onMount, setContext, tick } from "svelte";
  import { getVersion } from "@tauri-apps/api/app";
  import {
    api,
    accountJobIsCurrent,
    activateAccount,
    cleanerCancel,
    describeError,
    errorCode,
    dialogTitle,
    setDeviceFingerprint,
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
  import Logo from "../lib/Logo.svelte";
  import DialogList from "./DialogList.svelte";
  import Chat from "./Chat.svelte";
  import InfoPanel from "./InfoPanel.svelte";
  import Contacts from "./Contacts.svelte";
  import GroupMentionsModal from "../lib/GroupMentionsModal.svelte";
  import FolderManagerModal from "../lib/FolderManagerModal.svelte";
  import MessageCleanerModal from "../lib/MessageCleanerModal.svelte";
  import LocalChannelsModal from "../lib/LocalChannelsModal.svelte";
  import MirrorModal from "../lib/MirrorModal.svelte";
  import QuickSwitcherModal from "../lib/QuickSwitcherModal.svelte";
  import Icon from "../lib/Icon.svelte";
  import { applyFolderOrder, saveFolderOrder } from "../lib/folderOrder";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import { evaluateAutoArchive, runAutoArchiveSweep } from "../lib/autoArchiver";
  import { recordLookerEvent } from "../lib/theLooker.svelte";
  import SettingsModal, { DEVICE_PRESETS } from "../lib/SettingsModal.svelte";
  import { saveSettings, settings as prefs } from "../lib/settings.svelte";
  import { patchIn, liftIn } from "../lib/dialogBatch";
  import { forgetMediaUrls } from "../lib/ipc";
  import { createPillSpring, squish } from "../lib/liquidGlass";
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
  import { closeMenu, openMenu } from "../lib/menu.svelte";
  import { layerOpen, modalOpen, overlayAboveDrawerOpen } from "../lib/overlay";
  import { roundPlayback } from "../lib/roundPlayback.svelte";
  import { LOCAL_KYUS_ACCOUNTS, refreshExteraBadges } from "../lib/badgeDirectory.svelte";

  let { me, onstate }: { me: Me; onstate: (next: UiState) => void } = $props();

  onMount(() => {
    const refresh = () => void refreshExteraBadges();
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  });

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
  const localKyusAccounts = $derived(new Set([me.id, ...accounts.map((account) => account.userId)]));
  setContext(LOCAL_KYUS_ACCOUNTS, () => localKyusAccounts);

  async function loadAccounts() {
    const job = startAccountJob(activeSlot);
    try {
      const list = await api.accountsList();
      if (destroyed || !accountJobIsCurrent(job)) return;
      accounts = list;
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
    const pinned = list.filter((d) => d.pinned);
    if (unlimitedPins) {
      pinned.sort((a, b) => (b.localPinOrder ?? 0) - (a.localPinOrder ?? 0));
    }
    return [...pinned, ...list.filter((d) => !d.pinned)];
  }

  function insertUnpinnedByDate(list: Dialog[], updated: Dialog): Dialog[] {
    const rest = list.filter((d) => d.id !== updated.id);
    const pinned = rest.filter((d) => d.pinned);
    const unpinned = rest.filter((d) => !d.pinned);
    const idx = unpinned.findIndex((d) => d.lastDate <= updated.lastDate);
    if (idx < 0) unpinned.push(updated);
    else unpinned.splice(idx, 0, updated);
    return [...pinned, ...unpinned];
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

  const DRAFTS_KEY = "kyus.drafts";
  /** How many chats from the top get their history fetched ahead of time. */
  const PREFETCH_CHATS = 4;
  /** Initial delay before background prefetching starts, avoiding startup bursts. */
  const PREFETCH_INITIAL_DELAY_MS = 1800;
  /** Pause between sequential prefetch requests. */
  const PREFETCH_STAGGER_MS = 450;
  /** Matches the first page a chat loads when opened. */
  const PREFETCH_PAGE = 50;
  let destroyed = false;
  let unsubscribeEvents: (() => void) | null = null;
  let prefetchWaitCancel: (() => void) | null = null;
  const menuOwner = Symbol("Main");
  onDestroy(() => {
    destroyed = true;
    cancelPrefetchWait();
    if (morphTimer !== null) {
      clearTimeout(morphTimer);
      morphTimer = null;
    }
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    closeMenu();
    syncLocalChannelsInFlight.clear();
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
  let drawerPhoneRevealed = $state(false);
  let drawerNavEl = $state<HTMLDivElement>();
  let drawerNavPillEl = $state<HTMLSpanElement>();
  let drawerNavSpring: ReturnType<typeof createPillSpring> | null = null;
  let hoveredNavEl = $state<HTMLElement | null>(null);
  let showArchive = $state(false);
  let contactsOpen = $state(false);
  let groupMentionsOpen = $state(false);

  async function copyDrawerPhone(e: MouseEvent) {
    if (!me.phone) return;
    if (!drawerPhoneRevealed) {
      drawerPhoneRevealed = true;
      return;
    }
    const anchor = { x: e.clientX, y: e.clientY };
    try {
      await navigator.clipboard?.writeText(`+${me.phone}`);
      showToast("Номер скопирован", "ok", 1450, anchor);
    } catch {
      showToast("Не удалось скопировать номер", "error", 2400, anchor);
    }
  }

  $effect(() => {
    void me.id;
    drawerPhoneRevealed = false;
  });

  $effect(() => {
    const nav = drawerNavEl;
    const pill = drawerNavPillEl;
    if (!drawer || !nav || !pill) {
      drawerPhoneRevealed = false;
      drawerNavSpring = null;
      hoveredNavEl = null;
      return;
    }
    const spring = createPillSpring(nav, pill, "y");
    drawerNavSpring = spring;
    return () => {
      spring.destroy();
      if (drawerNavSpring === spring) drawerNavSpring = null;
    };
  });

  function hoverNavItem(target: HTMLElement) {
    const wasVisible = hoveredNavEl !== null;
    hoveredNavEl = target;
    drawerNavSpring?.sync(target, !wasVisible);
  }
  let cleanerOpen = $state(false);
  let cleanerPeerId = $state<number | null>(null);
  let localChannelsOpen = $state(false);
  let localChannelsUnread = $state(0);
  let mirrorOpen = $state(false);
  let quickSwitcherOpen = $state(false);
  let visibleDialogs = $state.raw<Dialog[] | undefined>(undefined);
  let folderId = $state(0);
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
    dialogs = pinOrder([stub, ...dialogs]);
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
    if (!known) dialogs = pinOrder([target, ...dialogs]);
    jumpTo = hit.message.id;
    open(target);
  }

  /** Opens a chat from a mention or a t.me link, adding it to the list if needed. */
  async function openChat(target: { username?: string; id?: number; title?: string; kind?: Dialog["kind"] }) {
    const job = startAccountJob(activeSlot);
    try {
      let found: FoundChat | null = null;
      if (target.username) found = await api.resolveUsername(target.username, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const id = found?.id ?? target.id;
      if (id === undefined) return;
      const known = dialogs.find((dialog) => dialog.id === id);
      if (known) {
        open(known);
        return;
      }
      const stub: Dialog = {
        id,
        kind: found?.kind ?? target.kind ?? "user",
        title: found?.title ?? target.title ?? "",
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
      dialogs = pinOrder([stub, ...dialogs]);
      open(stub);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    }
  }

  let settings = $state(false);
  let cacheBytes = $state<number | null>(null);
  let autostart = $state(false);
  let privacy = $state<AppSettings | null>(null);
  let scamRegistryCount = $state(0);
  let overlayInvoker: HTMLElement | null = null;

  function openOverlay(kind: "drawer" | "saver" | "settings") {
    if (!overlayInvoker && document.activeElement instanceof HTMLElement) {
      overlayInvoker = document.activeElement;
    }
    if (kind === "drawer") {
      hoveredNavEl = null;
      drawerNavSpring?.sync(null, true);
      drawer = true;
    } else if (kind === "saver") {
      drawer = false;
      saver = true;
    } else {
      drawer = false;
      settings = true;
    }
  }

  // Figures for the settings window, fetched each time it opens. The memory
  // saver shares the same privacy snapshot, so it must refresh it too.
  $effect(() => {
    if (!settings && !saver) return;
    let live = true;
    const job = startAccountJob(activeSlot);
    api.cacheSize().then(
      (bytes) => {
        if (live && !destroyed && accountJobIsCurrent(job)) cacheBytes = bytes;
      },
      () => {
        if (live && !destroyed && accountJobIsCurrent(job)) cacheBytes = null;
      },
    );
    api.autostartEnabled().then(
      (on) => {
        if (live && !destroyed && accountJobIsCurrent(job)) autostart = on;
      },
      () => {},
    );
    api.scamRegistryStatus().then(
      (status) => {
        if (live && !destroyed && accountJobIsCurrent(job)) {
          scamRegistryCount = status.entryCount;
        }
      },
      () => {},
    );
    filterDate = trackingFilterDate();
    api.getSettings().then(
      (s) => {
        if (!live || destroyed || !accountJobIsCurrent(job)) return;
        privacy = s;
        setTrackingSettings({ onOpen: s.stripTrackingOnOpen, onPaste: s.stripTrackingOnPaste });
        setShowSeconds(s.showSeconds);
      },
      () => {
        if (live && !destroyed && accountJobIsCurrent(job)) privacy = null;
      },
    );
    return () => {
      live = false;
    };
  });

  async function importScamRegistry(jsonText: string) {
    const job = startAccountJob(activeSlot);
    try {
      const status = await api.scamRegistryImport(jsonText);
      if (destroyed || !accountJobIsCurrent(job)) return;
      scamRegistryCount = status.entryCount;
      showToast(`Импортировано записей: ${status.entryCount}`);
    } catch (err) {
      const msg = describeError(err);
      if (!destroyed && accountJobIsCurrent(job)) showToast(msg);
      throw new Error(msg, { cause: err });
    }
  }

  async function clearScamRegistry() {
    const job = startAccountJob(activeSlot);
    try {
      const status = await api.scamRegistryClear();
      if (destroyed || !accountJobIsCurrent(job)) return;
      scamRegistryCount = status.entryCount;
      showToast("База мошенников очищена");
    } catch (err) {
      const msg = describeError(err);
      if (!destroyed && accountJobIsCurrent(job)) showToast(msg);
      throw new Error(msg, { cause: err });
    }
  }

  async function toggleSetting(
    key:
      | "ghostRead" | "ghostTyping" | "ghostOnline" | "saveDeleted" | "saveTtl" | "cacheRemovedChats"
      | "stripTrackingOnOpen" | "stripTrackingOnPaste" | "dateOfForwardedMsg"
      | "showResultsBeforeVoting" | "unlimitedPins" | "showSeconds" | "lazyAccounts"
      | "shredBeforeDelete",
    value: boolean,
    event?: Event,
  ) {
    const input = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    const job = startAccountJob(activeSlot);
    try {
      const nextPrivacy = await api.setSetting(key, value);
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = nextPrivacy;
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
      if (destroyed || !accountJobIsCurrent(job)) return;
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

  let deviceModelDraft = $state("");
  let systemVersionDraft = $state("");
  let appVersionDraft = $state("");
  let devicePreset = $state("default");
  let deviceBusy = $state(false);
  let deviceDirty = $state(false);

  function matchDevicePreset(model: string, sys: string, app: string): string {
    const found = DEVICE_PRESETS.find(
      (p) => p.deviceModel === model && p.systemVersion === sys && p.appVersion === app,
    );
    return found ? found.id : "custom";
  }

  $effect(() => {
    if ((settings || saver) && privacy && !proxyBusy) proxyDraft = privacy.proxyUrl;
  });

  $effect(() => {
    if (!settings && !saver) {
      deviceDirty = false;
      return;
    }
    if (privacy && !deviceBusy && !deviceDirty) {
      deviceModelDraft = privacy.deviceModel;
      systemVersionDraft = privacy.systemVersion;
      appVersionDraft = privacy.appVersion;
      devicePreset = matchDevicePreset(privacy.deviceModel, privacy.systemVersion, privacy.appVersion);
    }
  });

  function chooseDevicePreset(id: string) {
    devicePreset = id;
    deviceDirty = true;
    const preset = DEVICE_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    deviceModelDraft = preset.deviceModel;
    systemVersionDraft = preset.systemVersion;
    appVersionDraft = preset.appVersion;
  }

  async function applyDeviceFingerprint() {
    if (deviceBusy) return;
    deviceBusy = true;
    const job = startAccountJob(activeSlot);
    try {
      const next = await setDeviceFingerprint(
        deviceModelDraft.trim(),
        systemVersionDraft.trim(),
        appVersionDraft.trim(),
      );
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = next;
      deviceModelDraft = privacy.deviceModel;
      systemVersionDraft = privacy.systemVersion;
      appVersionDraft = privacy.appVersion;
      devicePreset = matchDevicePreset(privacy.deviceModel, privacy.systemVersion, privacy.appVersion);
      deviceDirty = false;
      showToast("Параметры устройства сохранены");
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    } finally {
      deviceBusy = false;
    }
  }

  async function resetDeviceFingerprint() {
    if (deviceBusy) return;
    deviceBusy = true;
    const job = startAccountJob(activeSlot);
    try {
      const next = await setDeviceFingerprint("", "", "");
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = next;
      deviceModelDraft = "";
      systemVersionDraft = "";
      appVersionDraft = "";
      devicePreset = "default";
      deviceDirty = false;
      showToast("Параметры устройства сброшены");
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    } finally {
      deviceBusy = false;
    }
  }

  async function applyProxy() {
    if (proxyBusy) return;
    proxyBusy = true;
    const job = startAccountJob(activeSlot);
    try {
      const next = await api.setProxy(proxyDraft);
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = next;
      proxyDraft = privacy.proxyUrl;
      showToast("Прокси сохранён");
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    } finally {
      proxyBusy = false;
    }
  }

  let clearingMedia = $state(false);

  async function clearMedia() {
    if (clearingMedia) return;
    clearingMedia = true;
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    try {
      const bytes = await api.clearCache(targetSlot);
      forgetMediaUrls(targetSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      cacheBytes = bytes;
      showToast("Кэш очищен");
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
    } finally {
      clearingMedia = false;
    }
  }

  async function toggleAutostart() {
    const job = startAccountJob(activeSlot);
    try {
      const target = !autostart;
      await api.setAutostart(target);
      if (destroyed || !accountJobIsCurrent(job)) return;
      autostart = target;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err));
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
  const SIDEBAR_KEY = "kyus.sidebarWidth";
  const COMPACT_W = 76;
  const MIN_W = 280;
  const SIDE_RAIL_MIN_W = 340;
  const MAX_W = 460;
  const DEFAULT_W = 360;
  const SNAP_W = 200;
  const SNAP_COLLAPSE_W = 190;
  const SNAP_EXPAND_W = 216;
  const MIN_CHAT_W = 360;
  const KEY_STEP = 16;

  let folders = $state.raw<Folder[]>([]);
  let folderManagerOpen = $state(false);
  let foldersGen = 0;

  async function loadFolders(userId = me.id, targetSlot = activeSlot) {
    const gen = ++foldersGen;
    const job = startAccountJob(targetSlot);
    try {
      const list = await api.folders(userId, targetSlot);
      if (destroyed || gen !== foldersGen || targetSlot !== activeSlot || !accountJobIsCurrent(job)) {
        return;
      }
      folders = list;
    } catch {
      // Optional folders refresh: preserve existing tabs on failure.
    }
  }

  async function handleReorderFolders(order: number[]) {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    folders = applyFolderOrder(folders, order);
    saveFolderOrder(targetSlot, order);
    try {
      const updated = await api.reorderFolders(me.id, order, targetSlot);
      if (destroyed || targetSlot !== activeSlot || !accountJobIsCurrent(job)) return;
      if (Array.isArray(updated) && updated.length > 0) {
        folders = applyFolderOrder(updated, order);
      }
    } catch (err) {
      if (!destroyed && targetSlot === activeSlot && accountJobIsCurrent(job)) {
        showToast(describeError(err));
      }
    }
  }

  const minSidebarW = $derived(
    prefs.folderPosition === "side" && folders.length > 0 ? SIDE_RAIL_MIN_W : MIN_W,
  );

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
  let morphing = $state(false);
  let morphTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCompact = loadWidth() < SNAP_W;

  /** Maps a requested width to a legal one: compact below the snap point or on narrow windows. */
  function fit(raw: number, room: number): number {
    const minW = minSidebarW;
    const cap = Math.min(MAX_W, room - MIN_CHAT_W);
    const snap = resizing ? (lastCompact ? SNAP_EXPAND_W : SNAP_COLLAPSE_W) : SNAP_W;
    if (raw < snap || cap < minW) return COMPACT_W;
    return Math.max(COMPACT_W, Math.min(cap, Math.max(minW, raw)));
  }

  // Wide windows keep the chat's profile as a third column, as Telegram
  // Desktop does; closing it there is remembered.
  const DOCK_KEY = "kyus.infoDocked";
  const DOCK_MIN_WINDOW = 1360;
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
  const floating = $derived(!compact && winW >= 680);

  $effect(() => {
    const currentCompact = compact;
    if (currentCompact !== lastCompact) {
      lastCompact = currentCompact;
      morphing = true;
      if (morphTimer !== null) clearTimeout(morphTimer);
      morphTimer = setTimeout(() => {
        morphTimer = null;
        morphing = false;
      }, 280);
    }
  });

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
    if (!resizing) return;
    const inset = floating ? 8 : 0;
    want = event.clientX - inset;
  }

  function dragEnd(event?: PointerEvent) {
    if (!resizing) return;
    resizing = false;
    want = sidebarW;
    saveWidth();
    const target = event?.currentTarget;
    if (target instanceof HTMLElement && document.activeElement === target) {
      target.blur();
    }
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
      if (delta > 0) want = minSidebarW;
    } else if (sidebarW + delta < minSidebarW) {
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
    if (prefs.autoUpdateTrackingFilter) {
      void updateTrackingFilter()
        .then((result) => {
          if (!destroyed) filterDate = result.date;
        })
        .catch(() => {});
    }
    let subscriptionError = "";
    try {
      const unsub = await api.subscribe(onevents);
      if (destroyed) {
        unsub();
        return;
      }
      unsubscribeEvents = unsub;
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
    void loadFolders(me.id, startSlot);
    prefetch();
  }

  function cancelPrefetchWait() {
    prefetchWaitCancel?.();
    prefetchWaitCancel = null;
  }

  function waitPrefetch(ms: number, job: ReturnType<typeof startAccountJob>): Promise<boolean> {
    if (destroyed || !accountJobIsCurrent(job)) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    cancelPrefetchWait();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (prefetchWaitCancel === abort) prefetchWaitCancel = null;
        resolve(!destroyed && accountJobIsCurrent(job));
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        if (prefetchWaitCancel === abort) prefetchWaitCancel = null;
        resolve(false);
      };
      prefetchWaitCancel = abort;
    });
  }

  function isFloodWaitError(err: unknown): boolean {
    if (errorCode(err) === "FLOOD_WAIT") return true;
    if (err && typeof err === "object") {
      const e = err as { code?: unknown; waitSeconds?: unknown };
      if (e.code === "FLOOD_WAIT" || e.waitSeconds != null) return true;
    }
    return false;
  }

  /**
   * Warms the message cache of the chats at the top of the list, one at a
   * time in the background, so opening them shows messages at once instead
   * of waiting for the network. Nothing is marked read.
   */
  async function prefetch() {
    if (destroyed || !prefs.prefetchChats) return;
    const job = startAccountJob(activeSlot);
    const top = dialogs.filter((dialog) => !dialog.archived).slice(0, PREFETCH_CHATS);
    if (top.length === 0) return;
    if (top.length > 1 && !(await waitPrefetch(PREFETCH_INITIAL_DELAY_MS, job))) return;
    for (let i = 0; i < top.length; i += 1) {
      if (destroyed || !accountJobIsCurrent(job)) return;
      if (i > 0 && !(await waitPrefetch(PREFETCH_STAGGER_MS, job))) return;
      const dialog = top[i];
      try {
        await api.prefetchHistory(dialog.id, PREFETCH_PAGE, activeSlot);
      } catch (err) {
        if (isFloodWaitError(err)) return;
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
      const job = startAccountJob(activeSlot);
      api.peerPresence(dialog.id, activeSlot).then(
        (presence) => {
          if (presence && !destroyed && accountJobIsCurrent(job)) {
            patch(dialog.id, { presence });
          }
        },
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
    cancelPrefetchWait();
    pageGen++;
    resyncId = 0;
    pendingDepth = 0;
    loading = false;
    done = false;
    void cleanerCancel();
    roundPlayback.clearSession("switch");
    void api.roundWindowClose().catch(() => {});
    // Picture URLs and sizes belong to the previous account's files: drop the
    // media/avatar caches (and revoke their object URLs) before anything from
    // the new account is fetched under the same keys.
    forgetMediaUrls();
    closeMenu();
    closeOverlays();
    activeId = null;
    dialogs = [];
    foldersGen++;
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
        dialogs = pinOrder([updated, ...dialogs.filter((d) => d.id !== dialog.id)]);
      } else {
        dialogs = insertUnpinnedByDate(dialogs, updated);
      }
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
  const otherUnreadCount = $derived(
    dialogs.reduce((sum, d) => (d.id === active?.id || d.muted || d.archived ? sum : sum + d.unread), 0),
  );
  function openNextUnread() {
    const next = dialogs.find((d) => !d.muted && !d.archived && d.id !== active?.id && d.unread > 0);
    if (next) void openChat({ id: next.id });
  }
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

  let autoArchiveFloodUntil = 0;
  let autoArchiveBusy = false;

  async function runAutoArchiveNow(manual = false): Promise<number> {
    if (!manual && !prefs.autoArchiveEnabled) return 0;
    if (autoArchiveBusy) return 0;
    if (!manual && Date.now() < autoArchiveFloodUntil) return 0;
    autoArchiveBusy = true;
    const job = startAccountJob(activeSlot);
    try {
      const cfg = manual ? { ...prefs, autoArchiveEnabled: true } : prefs;
      const res = await runAutoArchiveSweep(dialogs, cfg, async (dialogId) => {
        await api.archiveDialog(dialogId, true, activeSlot);
        if (!destroyed && accountJobIsCurrent(job)) patch(dialogId, { archived: true });
      });
      if (res.floodWaitSec !== null) {
        autoArchiveFloodUntil = Date.now() + res.floodWaitSec * 1000;
      }
      return res.archivedIds.length;
    } finally {
      autoArchiveBusy = false;
    }
  }

  $effect(() => {
    if (!prefs.autoArchiveEnabled) return;
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void runAutoArchiveNow(false);
    }, 60_000);
    return () => clearInterval(id);
  });

  const syncLocalChannelsInFlight = new Map<string, { refresh: boolean; promise: Promise<void> }>();

  function syncLocalChannels(refresh = false): Promise<void> {
    const slot = activeSlot;
    const existing = syncLocalChannelsInFlight.get(slot);
    if (existing && (!refresh || existing.refresh)) {
      return existing.promise;
    }
    let entry!: { refresh: boolean; promise: Promise<void> };
    const promise = (async () => {
      if (existing) {
        await existing.promise.catch(() => {});
        if (destroyed || activeSlot !== slot) return;
      }
      const job = startAccountJob(slot);
      try {
        if (refresh) {
          const res = await api.refreshLocalChannels(slot);
          if (destroyed || !accountJobIsCurrent(job)) return;
          if (res.newMessages > 0 && prefs.localChannelsNotify) {
            showToast(`Новые посты в локальных каналах: ${res.newMessages}`);
          }
        }
        const list = await api.listLocalChannels(slot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        localChannelsUnread = list.reduce((sum, ch) => sum + Math.max(0, ch.unreadCount), 0);
      } catch {
        // Optional local channels store: ignore when offline or unstubbed.
      } finally {
        if (syncLocalChannelsInFlight.get(slot) === entry) {
          syncLocalChannelsInFlight.delete(slot);
        }
      }
    })();
    entry = { refresh: refresh || Boolean(existing?.refresh), promise };
    syncLocalChannelsInFlight.set(slot, entry);
    return promise;
  }

  $effect(() => {
    void activeSlot;
    void syncLocalChannels(false);
  });

  $effect(() => {
    if (!prefs.localChannelsAutoCheck) return;
    const mins = Math.max(2, Math.round(prefs.localChannelsIntervalMin || 15));
    const id = setInterval(() => {
      if (document.visibilityState === "visible") void syncLocalChannels(true);
    }, mins * 60_000);
    return () => clearInterval(id);
  });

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
    chat?.clearChatSelection();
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
  function showLatestIn(
    readList: () => Dialog[],
    ensureList: () => Dialog[],
    message: Message,
    peer?: UiEvent & { type: "message" },
  ) {
    const current = readList().find((dialog) => dialog.id === message.peerId);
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
    liftIn(ensureList(), {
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
    let next: Dialog[] | null = null;
    const prevDirty = listDirty;
    listDirty = false;
    showLatestIn(
      () => next ?? dialogs,
      () => (next ??= [...dialogs]),
      message,
      peer,
    );
    if (next && listDirty) dialogs = next;
    listDirty = prevDirty;
  }

  function onsent(message: Message) {
    showLatest(message);
  }

  /**
   * Events arrive wrapped in envelopes that name their account. Only the
   * active account's events reach the handlers below — the window shows one
   * account at a time, and the unread total (the one cross-account figure)
   * is computed backend-side, so foreign envelopes are simply dropped.
   * The whole batch mutates ONE working copy lazily on actual change, published
   * once: up to 100 events used to mean 100 full list copies, and no-op batches
   * avoid copying `dialogs` at all.
   */
  function onevents(envelopes: UiEventEnvelope[]) {
    // The backend may still deliver a batch after this view was swapped out.
    if (destroyed) return;
    const mine = envelopes.filter(({ account }) => account === activeSlot);
    if (mine.length === 0) return;
    let list: Dialog[] | null = null;
    const ensureList = () => (list ??= [...dialogs]);
    const readList = () => list ?? dialogs;
    listDirty = false;
    const chatEvents: UiEvent[] = [];
    for (const { event } of mine) {
      handleEvent(event, readList, ensureList, chatEvents);
    }
    // Publish only when a mutation actually happened (typing/connection
    // or no-op batches leave the list untouched).
    if (list && listDirty) dialogs = list;
    // One chat batch: the open chat rebuilds its message list once, not per event.
    if (chatEvents.length) chat?.receiveBatch(chatEvents);
  }

  function handleEvent(
    event: UiEvent,
    readList: () => Dialog[],
    ensureList: () => Dialog[],
    chatEvents: UiEvent[],
  ) {
    if (event.type === "connection") {
      online = event.online;
      // Whatever happened while offline was missed: start from a fresh list.
      if (event.online) loadPage(true);
    } else if (event.type === "readOutbox") {
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog && event.maxId > dialog.readOutbox) {
        listDirty = patchIn(ensureList(), event.peerId, { readOutbox: event.maxId }) || listDirty;
      }
      // Forward both sources to Chat. A dialog opened from search can be a
      // stub outside this list, and Chat uses the source for its read time.
      chatEvents.push(event);
    } else if (event.type === "readInbox") {
      // Read on another device: the badge drops to the server's remaining count.
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog && dialog.unread !== event.stillUnread) {
        listDirty = patchIn(ensureList(), event.peerId, { unread: event.stillUnread }) || listDirty;
      }
      // Same for the open chat's "new messages below" counter.
      chatEvents.push(event);
    } else if (event.type === "typing") {
      ontyping(event.peerId, event.userId, event.action);
      if (prefs.theLookerEnabled && event.action !== "cancel" && event.userId > 0) {
        const chatRow = readList().find((d) => d.id === event.peerId);
        if (chatRow && chatRow.kind !== "user") {
          recordLookerEvent(activeSlot, event.userId, {
            peerId: event.peerId,
            chatTitle: dialogTitle(chatRow),
            action: event.action,
            at: Date.now(),
          });
        }
      }
    } else if (event.type === "presence") {
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog) {
        const cur = dialog.presence;
        const next = event.presence;
        const same =
          cur === next ||
          (cur !== null && next !== null && cur.kind === next.kind && cur.at === next.at);
        if (!same) {
          listDirty = patchIn(ensureList(), event.peerId, { presence: next }) || listDirty;
        }
      }
    } else if (event.type === "dialogPinned") {
      const target = readList().find((d) => d.id === event.peerId);
      if (target && target.pinned !== event.pinned) {
        const next = ensureList();
        const updated = { ...target, pinned: event.pinned };
        const sorted = event.pinned
          ? pinOrder([updated, ...next.filter((d) => d.id !== event.peerId)])
          : insertUnpinnedByDate(next, updated);
        next.splice(0, next.length, ...sorted);
        listDirty = true;
      }
    } else if (event.type === "pinnedDialogs") {
      const next = ensureList();
      const orderMap = new Map(event.order.map((id, i) => [id, i]));
      const pinnedSet = new Set(event.order);
      const updated = next.map((d) =>
        pinnedSet.has(d.id) !== d.pinned ? { ...d, pinned: pinnedSet.has(d.id) } : d,
      );
      if (!unlimitedPins) {
        const pinned = updated
          .filter((d) => d.pinned)
          .sort((a, b) => (orderMap.get(a.id) ?? 9999) - (orderMap.get(b.id) ?? 9999));
        const unpinned = updated
          .filter((d) => !d.pinned)
          .sort((a, b) => b.lastDate - a.lastDate);
        next.splice(0, next.length, ...pinned, ...unpinned);
      } else {
        const sorted = pinOrder(updated);
        next.splice(0, next.length, ...sorted);
      }
      listDirty = true;
    } else {
      if (event.type === "message") {
        showLatestIn(readList, ensureList, event.message, event);
        if (!event.message.outgoing) {
          ontyping(event.message.peerId, 0, "cancel");
          const senderId = event.message.senderId ?? 0;
          if (
            prefs.theLookerEnabled &&
            senderId > 0 &&
            senderId !== me.id &&
            event.message.peerId !== senderId
          ) {
            const chatRow = readList().find((d) => d.id === event.message.peerId);
            const title = chatRow ? dialogTitle(chatRow) : event.peer.title;
            if (title) {
              recordLookerEvent(activeSlot, senderId, {
                peerId: event.message.peerId,
                chatTitle: title,
                action: "message",
                at: event.message.date * 1000,
              });
            }
          }
          if (prefs.autoArchiveEnabled && Date.now() >= autoArchiveFloodUntil) {
            const candidate = readList().find((d) => d.id === event.message.peerId);
            if (candidate && evaluateAutoArchive([candidate], prefs).length > 0) {
              void runAutoArchiveNow(false);
            }
          }
        }
      }
      chatEvents.push(event);
    }
  }

  function closeOverlays() {
    drawer = false;
    settings = false;
    saver = false;
    folderManagerOpen = false;
    groupMentionsOpen = false;
    cleanerOpen = false;
    cleanerPeerId = null;
    localChannelsOpen = false;
    mirrorOpen = false;
    quickSwitcherOpen = false;
    confirmSignOut = false;
    confirmLogout = null;
    const ret = overlayInvoker;
    overlayInvoker = null;
    if (ret?.isConnected) void tick().then(() => ret.focus());
  }

  function stepDialog(delta: -1 | 1) {
    const list = visibleDialogs ?? dialogs.filter((dialog) => !dialog.archived);
    if (list.length === 0) return;
    const at = list.findIndex((dialog) => dialog.id === activeId);
    const next = at < 0 ? 0 : (at + delta + list.length) % list.length;
    open(list[next]);
  }

  function openSaved() {
    closeOverlays();
    const saved = dialogs.find((dialog) => dialog.kind === "saved");
    if (saved) open(saved);
    else void openChat({ id: me.id, title: "Избранное", kind: "saved" });
  }

  /**
   * Esc peels one layer at a time, as in Telegram Desktop: an open menu,
   * viewer or panel first (they close themselves), then the chat itself.
   * Runs in the capture phase, before those layers react and disappear.
   */
  function onescape(event: KeyboardEvent) {
    // Ctrl+/ or Ctrl+Shift+K (Cmd on macOS): toggle Quick Switcher spotlight.
    // Never bind plain Ctrl+K without Shift — Chat.svelte owns Ctrl+K for Insert Link.
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.repeat &&
      (event.code === "Slash" || event.key === "/" || (event.shiftKey && event.code === "KeyK"))
    ) {
      if (!quickSwitcherOpen && modalOpen() && !drawer) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (quickSwitcherOpen) {
        quickSwitcherOpen = false;
      } else {
        drawer = false;
        overlayInvoker = null;
        quickSwitcherOpen = true;
      }
      return;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab: next / previous chat, as in Telegram Desktop.
    if (event.ctrlKey && !event.altKey && event.key === "Tab") {
      event.preventDefault();
      // A modal owns the keyboard: switching chats underneath would strand it.
      if (modalOpen()) return;
      stepDialog(event.shiftKey ? -1 : 1);
      return;
    }
    // Alt+ArrowUp / Alt+ArrowDown: step through visible dialogs.
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      if (modalOpen()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      stepDialog(event.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    if (
      quickSwitcherOpen ||
      contactsOpen ||
      groupMentionsOpen ||
      cleanerOpen ||
      localChannelsOpen ||
      mirrorOpen ||
      folderManagerOpen
    ) {
      return;
    }
    // The logout Confirm owns this Escape and cancels itself; closing the
    // drawer underneath would strand the confirmation (one layer per key).
    if (confirmLogout) return;
    // A context menu/Confirm/picker can sit ABOVE the drawer; it owns this
    // Escape. Consuming the key here used to leave the menu hanging.
    if (overlayAboveDrawerOpen()) {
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

  let switchingAccount = false;

  /** Switching replaces every list and the profile, so the app starts over. */
  async function switchAccount(account: AccountInfo) {
    if (switchingAccount) return;
    switchingAccount = true;
    const previousSlot = activeSlot;
    // Invalidate first, while the backend switch is still awaiting its lock or
    // network state. Old confirmations cannot start under the new active slot,
    // and no old job may publish into the cleared list during the transition.
    activateAccount("");
    resetForAccountChange();
    try {
      const next = await api.accountsSwitch(account.slot);
      if (destroyed) return;
      activateAccount(account.slot);
      activeSlot = account.slot;
      onstate(next);
      await tick();
      if (destroyed) return;
      loadAccounts();
      loadPage(true);
      if (next.stage === "ready") {
        void loadFolders(next.me.id, activeSlot);
      }
    } catch (err) {
      if (destroyed) return;
      activateAccount(previousSlot);
      activeSlot = previousSlot;
      resetForAccountChange();
      loadPage(true);
      showToast(describeError(err));
    } finally {
      switchingAccount = false;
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
        await tick();
        if (destroyed) return;
        // Without a ready account there is no slot to page: the list is
        // already cleared by resetForAccountChange.
        if (next.stage === "ready") loadPage(true);
        if (next.stage === "ready") {
          void loadFolders(next.me.id, activeSlot);
        }
      } else {
        forgetMediaUrls(account.slot);
        if (roundPlayback.session?.slot === account.slot) {
          roundPlayback.clearSession("switch");
          void api.roundWindowClose().catch(() => {});
        }
      }
      if (!destroyed) loadAccounts();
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
  class:floating
  class:resizing
  class:morphing
  class:compact-mode={compact}
  style:grid-template-columns="{sidebarW}px 1fr{dockId !== null ? ` ${DOCK_W}px` : ''}"
>
  <aside class="glass-panel-static">
    {#key activeSlot}
    <DialogList
      bind:showArchive
      bind:folderId
      bind:visibleDialogs
      {compact}
      {morphing}
      {dialogs}
      {activeId}
      {now}
      {typing}
      drafts={listDrafts}
      {folders}
      {localChannelsUnread}
      slot={activeSlot}
      onopenlocalchannels={() => (localChannelsOpen = true)}
      onopenmessage={openFound}
      onopenchat={(id) => openChat({ id })}
      {loading}
      {error}
      {online}
      onopen={open}
      onend={() => loadPage(false)}
      onmenu={() => openOverlay("drawer")}
      onmarkread={markRead}
      oninfo={(dialog) => ((infoId = dialog.id), (infoProfile = false))}
      onpin={togglePin}
      onunread={markUnread}
      onarchive={toggleArchive}
      onmute={toggleMute}
      onclear={(dialog) => (pendingDelete = { kind: "clear", dialog })}
      ondelete={(dialog) => (pendingDelete = { kind: "delete", dialog })}
      onclean={(dialog) => {
        cleanerPeerId = dialog.id;
        cleanerOpen = true;
      }}
      onmanagefolders={() => (folderManagerOpen = true)}
      onreorderfolders={handleReorderFolders}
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
          {otherUnreadCount}
          onnextunread={openNextUnread}
          {onread}
          {onsent}
          oninfo={toggleInfo}
          onclean={() => {
            cleanerPeerId = active.id;
            cleanerOpen = true;
          }}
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
      <div class="empty-stage">
        <div class="empty-card glass-panel-static">
          <Logo size={48} />
          <h2 class="empty-title">Привет, {sanitizeDisplayLabel(me.name)}</h2>
          <div class="empty-actions">
            <button
              type="button"
              class="empty-action"
              use:squish={{ dragPull: true, scale: 0.95 }}
              onclick={() => (quickSwitcherOpen = true)}
            >
              <Icon name="command" size={16} />
              <span>Быстрый переход (Ctrl+/)</span>
            </button>
            <button
              type="button"
              class="empty-action"
              use:squish={{ dragPull: true, scale: 0.95 }}
              onclick={openSaved}
            >
              <Icon name="bookmark" size={16} />
              <span>Избранное</span>
            </button>
            <button
              type="button"
              class="empty-action"
              aria-label="Открыть настройки"
              use:squish={{ dragPull: true, scale: 0.95 }}
              onclick={() => openOverlay("settings")}
            >
              <Icon name="settings" size={16} />
              <span>Настройки</span>
            </button>
          </div>
        </div>
      </div>
    {/if}
    {#if infoId !== null && !wide}
      <InfoPanel
        peerId={infoId}
        slot={activeSlot}
        {now}
        profile={infoProfile}
        onclose={() => (infoId = null)}
        onmuted={(muted) => infoId !== null && patch(infoId, { muted })}
        onopenchat={openChat}
      />
    {/if}
  </section>
  {#if dockId !== null}
    <div class="dock glass-panel-static">
      {#key dockId}
        <InfoPanel
          peerId={dockId}
          slot={activeSlot}
          {now}
          profile={infoId !== null && infoProfile}
          docked
          onclose={closeDock}
          onmuted={(muted) => patch(dockId, { muted })}
          onopenchat={openChat}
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
  <nav class="drawer glass-panel-static" aria-label="Меню">
    <div class="profile-head">
      <div class="profile">
        <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={52} slot={activeSlot} />
        <span class="name">{sanitizeDisplayLabel(me.name)}</span>
        {#if me.phone}
          <button
            type="button"
            class="drawer-phone-btn"
            class:blurred={!drawerPhoneRevealed}
            title={drawerPhoneRevealed ? "Нажмите ещё раз, чтобы скопировать номер" : "Нажмите, чтобы показать номер"}
            aria-label={drawerPhoneRevealed ? "Скопировать номер телефона" : "Показать номер телефона"}
            onclick={(e) => void copyDrawerPhone(e)}
          >+{me.phone}</button>
        {/if}
      </div>
      <button
        type="button"
        class="theme-pill"
        class:dark={theme === "dark"}
        role="switch"
        aria-checked={theme === "dark"}
        aria-label="Ночной режим"
        title="Ночной режим"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onclick={toggleTheme}
      >
        {#if theme === "dark"}
          <Icon name="sun" size={16} strokeWidth={1.8} class="menu-ico" tone="solid" />
        {:else}
          <Icon name="moon" size={16} strokeWidth={1.8} class="menu-ico" />
        {/if}
      </button>
    </div>

    <div class="accounts" role="group" aria-label="Аккаунты">
      <div class="accounts-head">
        <span class="accounts-title dim">Аккаунты</span>
        {#if accounts.length > 1}
          <span class="accounts-count">{accounts.length}</span>
        {/if}
      </div>
      <div class="accounts-list">
        {#each accounts as account (account.slot)}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            class="account"
            class:active={account.slot === activeSlot}
            class:offline={!account.online}
            role="button"
            tabindex="0"
            use:squish={{ dragPull: true, scale: 0.96 }}
            onclick={() => switchAccount(account)}
            onkeydown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                switchAccount(account);
              }
            }}
            oncontextmenu={(event) =>
              openMenu(
                event,
                [
                  {
                    label: "Выйти из аккаунта",
                    danger: true,
                    action: () => askLogout(account),
                  },
                ],
                null,
                menuOwner,
              )}
          >
            <Avatar peerId={account.userId} photoId={account.photoId} title={account.name} size={32} slot={account.slot} />
            <span class="account-name">{sanitizeDisplayLabel(account.name)}</span>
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
              }}><Icon name="close" size={13} tone="solid" /></button
            >
          </div>
        {/each}
      </div>
      <button class="add-account" use:squish={{ dragPull: true, scale: 0.96 }} onclick={addAccount}>
        <span class="add-ico"><Icon name="plus" size={15} strokeWidth={2.1} /></span>
        <span>Добавить аккаунт</span>
      </button>
    </div>

    <div
      class="drawer-nav"
      role="group"
      aria-label="Навигация"
      bind:this={drawerNavEl}
      onpointerleave={() => {
        hoveredNavEl = null;
        drawerNavSpring?.sync(null);
      }}
      onfocusout={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!next || !drawerNavEl?.contains(next)) {
          hoveredNavEl = null;
          drawerNavSpring?.sync(null);
        }
      }}
    >
      <span
        class="drawer-nav-pill"
        class:visible={hoveredNavEl !== null}
        bind:this={drawerNavPillEl}
        aria-hidden="true"
      ></span>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          closeOverlays();
          infoId = me.id;
          infoProfile = true;
        }}
      >
        <Icon name="user" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Мой профиль</span>
      </button>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={openSaved}
      >
        <Icon name="bookmark" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Избранное</span>
      </button>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          closeOverlays();
          showArchive = true;
        }}
      >
        <Icon name="archive" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Архив</span>
      </button>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          closeOverlays();
          contactsOpen = true;
        }}
      >
        <Icon name="users" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Контакты</span>
      </button>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          drawer = false;
          overlayInvoker = null;
          folderManagerOpen = true;
        }}
      >
        <Icon name="folder" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Папки</span>
      </button>
    </div>

    <div class="drawer-footer">
      <div class="drawer-footer-actions">
        <button
          type="button"
          class="settings-btn"
          use:squish={{ dragPull: true, scale: 0.95 }}
          onclick={() => {
            openOverlay("settings");
          }}
        >
          <Icon name="settings" size={18} strokeWidth={1.8} class="menu-ico" />
          <span>Настройки</span>
        </button>
        <button
          type="button"
          class="saver-icon-btn"
          aria-label="Экономия памяти"
          title="Экономия памяти"
          use:squish={{ dragPull: true, scale: 0.95 }}
          onclick={() => {
            openOverlay("saver");
          }}
        >
          <Icon name="cpu" size={18} strokeWidth={1.8} class="menu-ico" />
        </button>
      </div>
      <span class="version dim"><Logo size={18} /> kyus {version}</span>
    </div>
  </nav>
{/if}

{#if contactsOpen}
  <Contacts {now} slot={activeSlot} onpick={openContact} onclose={() => (contactsOpen = false)} />
{/if}

{#if settings || saver}
  <SettingsModal
    mode={saver ? "saver" : "settings"}
    {me}
    {version}
    {theme}
    ontoggleTheme={toggleTheme}
    {privacy}
    {autostart}
    {cacheBytes}
    {clearingMedia}
    {filterDate}
    {filterBusy}
    bind:proxyDraft
    {proxyBusy}
    bind:deviceModelDraft
    bind:systemVersionDraft
    bind:appVersionDraft
    bind:devicePreset
    bind:deviceDirty
    {deviceBusy}
    {confirmSignOut}
    ontoggleSetting={toggleSetting}
    ontoggleAutostart={toggleAutostart}
    onclearMedia={clearMedia}
    onrefreshFilter={refreshFilter}
    onresetFilter={resetFilter}
    onapplyProxy={applyProxy}
    onchooseDevicePreset={chooseDevicePreset}
    onapplyDeviceFingerprint={applyDeviceFingerprint}
    onresetDeviceFingerprint={resetDeviceFingerprint}
    onaskSignOut={() => (confirmSignOut = true)}
    oncancelSignOut={() => (confirmSignOut = false)}
    onsignOut={signOut}
    onopenGroupMentions={() => {
      closeOverlays();
      groupMentionsOpen = true;
    }}
    onopenCleaner={() => {
      closeOverlays();
      cleanerPeerId = null;
      cleanerOpen = true;
    }}
    onopenmirror={() => {
      closeOverlays();
      mirrorOpen = true;
    }}
    onrunautoarchive={() => runAutoArchiveNow(true)}
    onrefreshDialogs={() => {
      closeOverlays();
      loadPage(true);
    }}
    oncheckSessionDevice={() => api.currentSessionDevice(activeSlot)}
    {scamRegistryCount}
    onimportScamRegistry={importScamRegistry}
    onclearScamRegistry={clearScamRegistry}
    onclose={closeOverlays}
  />
{/if}

{#if groupMentionsOpen}
  <GroupMentionsModal onclose={() => (groupMentionsOpen = false)} />
{/if}

{#if cleanerOpen}
  <MessageCleanerModal
    {dialogs}
    initialPeerId={cleanerPeerId}
    slot={activeSlot}
    onclose={() => {
      cleanerOpen = false;
      cleanerPeerId = null;
    }}
    ondeleted={(peerId) => {
      dialogs = dialogs.filter((d) => d.id !== peerId);
      if (activeId === peerId) activeId = null;
    }}
  />
{/if}

<LocalChannelsModal
  open={localChannelsOpen}
  accountSlot={Number(activeSlot) || me.id}
  onopenchannel={(peerId) => {
    localChannelsOpen = false;
    void api.markLocalChannelRead(peerId, activeSlot).catch(() => {});
    void syncLocalChannels(false);
    void openChat({ id: peerId });
  }}
  onchanged={(total) => (localChannelsUnread = total)}
  onclose={() => (localChannelsOpen = false)}
/>

{#if mirrorOpen}
  <MirrorModal
    {dialogs}
    accountSlot={Number(activeSlot) || me.id}
    onclose={() => (mirrorOpen = false)}
  />
{/if}

{#if quickSwitcherOpen}
  <QuickSwitcherModal
    {dialogs}
    {folders}
    {accounts}
    {activeSlot}
    {theme}
    onclose={() => (quickSwitcherOpen = false)}
    onopenchat={(peerId) => {
      quickSwitcherOpen = false;
      void openChat({ id: peerId });
    }}
    onselectfolder={(id) => {
      quickSwitcherOpen = false;
      showArchive = false;
      folderId = id ?? 0;
    }}
    onswitchaccount={(account) => {
      quickSwitcherOpen = false;
      void switchAccount(account);
    }}
    onopensaved={() => {
      quickSwitcherOpen = false;
      openSaved();
    }}
    onopensettings={() => {
      quickSwitcherOpen = false;
      openOverlay("settings");
    }}
    onopencontacts={() => {
      quickSwitcherOpen = false;
      contactsOpen = true;
    }}
    onopencleaner={() => {
      quickSwitcherOpen = false;
      cleanerPeerId = null;
      cleanerOpen = true;
    }}
    ontoggletheme={() => {
      quickSwitcherOpen = false;
      toggleTheme();
    }}
  />
{/if}

{#if folderManagerOpen}
  <FolderManagerModal
    {folders}
    {dialogs}
    selfId={me.id}
    slot={activeSlot}
    onupdated={(next?: Folder[]) => {
      if (Array.isArray(next)) folders = next;
      else void loadFolders();
    }}
    onclose={() => (folderManagerOpen = false)}
  />
{/if}

<style>
  .layout {
    height: 100%;
    display: grid;
    grid-template-columns: 336px 1fr;
    background: var(--bg);
    transition:
      grid-template-columns 280ms cubic-bezier(0.22, 1, 0.36, 1),
      padding 280ms cubic-bezier(0.22, 1, 0.36, 1),
      gap 280ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .layout.floating {
    padding: 8px;
    gap: 8px;
  }

  .layout.resizing {
    cursor: col-resize;
    user-select: none;
    transition: none;
  }

  aside {
    position: relative;
    min-width: 0;
    min-height: 0;
    border-radius: 0;
    border-top: none;
    border-bottom: none;
    border-left: none;
    border-right: 1px solid var(--border);
    transition:
      border-radius 280ms cubic-bezier(0.22, 1, 0.36, 1),
      border-color 260ms ease,
      box-shadow 280ms ease;
  }

  aside::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    pointer-events: none;
    opacity: 0;
    box-shadow:
      inset 0 1px 1px rgb(255 255 255 / 24%),
      0 0 12px rgb(0 0 0 / 14%);
    transition: opacity 280ms ease;
  }

  .layout.morphing aside::after {
    opacity: 1;
  }

  aside:has(:global(.compact-search)) {
    z-index: var(--z-popover, 20);
  }

  .layout.floating aside {
    border-radius: 18px;
    border: 1px solid var(--contour-edge);
  }

  .layout.floating aside > :global(:first-child) {
    border-radius: inherit;
  }

  @media (prefers-reduced-motion: reduce) {
    .layout,
    aside,
    aside::after,
    section {
      transition: none !important;
    }
  }

  .grip {
    position: absolute;
    top: 0;
    bottom: 0;
    right: -3px;
    z-index: 6;
    width: 6px;
    cursor: col-resize;
    touch-action: none;
    background: transparent;
  }

  .layout.floating .grip {
    right: -7px;
  }

  .grip::after {
    content: "";
    position: absolute;
    left: 50%;
    top: 24px;
    bottom: 24px;
    width: 2px;
    transform: translateX(-50%);
    border-radius: 999px;
    background: var(--accent);
    opacity: 0;
    pointer-events: none;
    transition: opacity 150ms ease, width 150ms ease;
  }

  .grip:hover::after,
  .layout.resizing .grip::after {
    opacity: 0.65;
  }

  .grip:focus-visible {
    outline: none;
  }

  .grip:focus-visible::after {
    width: 3px;
    opacity: 0.85;
  }

  section {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--chat-bg);
    transition:
      border-radius 280ms cubic-bezier(0.22, 1, 0.36, 1),
      border-color 260ms ease;
  }

  .layout.floating section {
    border-radius: 18px;
    border: 1px solid var(--contour-edge);
  }

  .dock {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .layout.floating .dock {
    border-radius: 18px;
  }

  .empty-stage {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }

  .empty-card {
    width: min(380px, 100%);
    min-width: 0;
    overflow: hidden;
    padding: 24px;
    border-radius: var(--radius-sheet, 22px);
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 12px;
  }

  .empty-title {
    max-width: 100%;
    min-width: 0;
    margin: 4px 0 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    unicode-bidi: isolate;
  }

  .empty-actions {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .empty-action {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    padding: 10px 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .empty-action :global(.ox-icon) {
    color: var(--text-dim);
    transition: color 150ms ease;
  }

  .empty-action:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 20%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 14%),
      0 4px 12px rgb(0 0 0 / 16%);
  }

  .empty-action:hover :global(.ox-icon) {
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .empty-action {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(246 248 252 / 72%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 2px 8px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .empty-action:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 96%) 0%, rgb(246 248 252 / 86%) 100%);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(15 23 42 / 14%));
    box-shadow:
      inset 0 1px 0 #ffffff,
      0 4px 12px rgb(15 23 42 / 9%);
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-drawer, 30);
    background: var(--scrim);
    animation: drawer-backdrop-in 180ms ease both;
  }

  @keyframes drawer-backdrop-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  .drawer {
    position: fixed;
    inset: 12px auto 12px 12px;
    z-index: calc(var(--z-drawer, 30) + 1);
    width: min(280px, calc(100vw - 24px));
    display: flex;
    flex-direction: column;
    overflow-y: auto;
    border-radius: var(--radius-card);
    animation: drawer-in 250ms var(--ease-out-expo) both;
  }

  .drawer:focus {
    outline: none;
  }

  @keyframes drawer-in {
    from {
      opacity: 0;
      transform: translateX(-20px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .profile-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    overflow: hidden;
    margin: 8px;
    padding: 12px;
    border-radius: 16px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 85%, transparent);
    background: color-mix(in srgb, var(--bg-input) 58%, transparent);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  :global(:root[data-theme="light"]) .profile-head {
    background: linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(246 248 252 / 72%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 2px 10px rgb(15 23 42 / 6%);
  }

  .profile {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .drawer .theme-pill {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    padding: 0;
    border-radius: var(--radius-pill);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 85%, transparent);
    background: color-mix(in srgb, var(--bg-input) 80%, transparent);
    color: var(--text);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 14%);
    transition: background-color 160ms ease, transform 160ms ease, box-shadow 160ms ease;
  }

  .drawer .theme-pill:hover {
    background: var(--bg-hover);
  }

  .drawer .theme-pill.dark {
    background: color-mix(in srgb, var(--accent) 88%, #fff 12%);
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--accent-text);
    box-shadow:
      0 1px 3px rgb(0 0 0 / 24%),
      inset 0 1px 0 rgb(255 255 255 / 35%);
  }

  :global(:root[data-theme="light"]) .drawer .theme-pill {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 2px 6px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .drawer .theme-pill:hover {
    background: rgb(255 255 255 / 94%);
    border-color: color-mix(in srgb, var(--accent) 40%, rgb(15 23 42 / 14%));
  }

  :global(:root[data-theme="light"]) .drawer .theme-pill.dark {
    background: color-mix(in srgb, var(--accent) 92%, #fff 8%);
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    color: var(--accent-text);
    box-shadow:
      0 1px 3px rgb(15 23 42 / 14%),
      inset 0 1px 0 rgb(255 255 255 / 45%);
  }

  .name {
    max-width: 100%;
    margin-top: 8px;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .drawer .profile .drawer-phone-btn {
    align-self: flex-start;
    padding: 1px 4px;
    margin: -1px -4px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text-dim-glass, var(--text-dim));
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: filter 220ms var(--ease-out-expo), color 150ms ease, background-color 150ms ease;
  }

  .drawer .profile .drawer-phone-btn.blurred {
    filter: blur(5px);
    user-select: none;
  }

  .drawer .profile .drawer-phone-btn:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .accounts {
    display: flex;
    flex-direction: column;
    padding: 0 0 8px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
    margin-bottom: 4px;
    min-height: 0;
  }

  .accounts-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 16px 4px;
  }

  .accounts-title {
    color: var(--text-dim-glass, var(--text-dim));
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .accounts-count {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    padding: 1px 7px;
    border-radius: 999px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim-glass, var(--text-dim));
  }

  :global(:root[data-theme="light"]) .accounts-count {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .accounts-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 210px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }

  .account {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 0 8px;
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    cursor: pointer;
    transition: background-color 160ms ease, box-shadow 180ms ease;
  }

  .account:hover {
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .account:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .account.active {
    background: rgb(var(--glass-rgb, 16 22 34) / 52%);
    background-image:
      radial-gradient(120% 70% at 50% -18%, rgb(255 255 255 / 18%) 0%, transparent 60%),
      linear-gradient(
        156deg,
        color-mix(in srgb, var(--contour-top) 18%, transparent) 0%,
        transparent 44%,
        color-mix(in srgb, var(--irid-violet) 12%, transparent) 100%
      );
    color: var(--text);
    box-shadow:
      0 6px 18px -6px rgb(0 0 0 / 42%),
      inset 0 1.2px 0.8px rgb(255 255 255 / 54%),
      inset 0 0 0 1px color-mix(in srgb, var(--contour-top) 44%, var(--irid-cyan) 30%),
      inset 0 -1px 0.8px rgb(190 225 255 / 20%);
  }

  :global(:root[data-theme="light"]) .account.active {
    background: rgb(255 255 255 / 88%);
    color: var(--text);
    box-shadow:
      0 6px 16px -6px rgb(15 28 46 / 12%),
      inset 0 1px 0 #ffffff,
      inset 0 0 0 1px color-mix(in srgb, var(--accent) 34%, rgb(15 28 46 / 10%));
  }

  /* Offline accounts stay clickable (switch reconnects them) but look asleep. */
  .account.offline {
    opacity: 0.55;
  }

  .account-name {
    flex: 1;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .account.active .account-name {
    font-weight: 600;
  }

  .account-unread {
    flex: none;
    min-width: 20px;
    padding: 1px 7px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 20%, rgb(var(--glass-rgb, 16 22 34) / 36%));
    border: 1px solid color-mix(in srgb, var(--accent) 38%, transparent);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .account.active .account-unread {
    background: color-mix(in srgb, var(--accent) 26%, rgb(255 255 255 / 10%));
    border-color: color-mix(in srgb, var(--accent) 52%, transparent);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .account-unread,
  :global(:root[data-theme="light"]) .account.active .account-unread {
    background: color-mix(in srgb, var(--accent) 14%, #ffffff);
    color: var(--accent);
  }

  .account-dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
  }

  .account.active .account-dot {
    background: var(--accent);
  }

  /* Scoped under `.drawer` so these beat the generic `.drawer button` rule. */
  .drawer .account-leave {
    flex: none;
    display: none;
    padding: 3px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
  }

  .account:hover .account-leave,
  .account:focus-visible .account-leave {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .drawer .account-leave:hover {
    background: var(--danger);
    color: var(--danger-text);
  }

  .drawer .add-account {
    margin: 6px 8px 2px;
    padding: 8px 10px;
    gap: 10px;
    border: 1px solid color-mix(in srgb, var(--contour-top) 24%, var(--contour-edge));
    border-radius: var(--radius-control, 12px);
    background: rgb(var(--glass-rgb, 16 22 34) / 28%);
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    text-align: left;
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease, box-shadow 160ms ease;
  }

  .add-ico {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--icon-tile-bg);
    border: 1px solid var(--icon-tile-border);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--accent);
    flex: none;
    transition: background 150ms ease, border-color 150ms ease;
  }

  .drawer .add-account:hover .add-ico {
    background: var(--icon-tile-hover-bg);
    border-color: var(--icon-tile-hover-border);
  }

  .drawer .add-account:hover {
    background: rgb(var(--glass-rgb, 16 22 34) / 48%);
    border-color: color-mix(in srgb, var(--contour-top) 42%, var(--contour-edge));
    color: var(--text);
    box-shadow:
      0 4px 12px rgb(0 0 0 / 24%),
      inset 0 1px 0 rgb(255 255 255 / 22%);
  }

  :global(:root[data-theme="light"]) .drawer .add-account {
    background: rgb(255 255 255 / 64%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 92%),
      0 1px 3px rgb(15 23 42 / 6%);
    color: var(--text-dim);
  }

  :global(:root[data-theme="light"]) .drawer .add-account:hover {
    background: rgb(255 255 255 / 90%);
    border-color: rgb(15 23 42 / 20%);
    box-shadow:
      0 2px 8px rgb(15 23 42 / 8%),
      inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  .drawer button {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    border: none;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .drawer :global(.menu-ico) {
    flex: none;
    opacity: 0.84;
    transition: color 150ms ease, opacity 150ms ease;
  }

  .drawer-nav {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px 8px;
  }

  .drawer-nav-pill {
    position: absolute;
    left: 0;
    top: 0;
    border-radius: var(--radius-control, 12px);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent);
    pointer-events: none;
    opacity: 0;
    transition: opacity 150ms ease;
    z-index: 0;
  }

  .drawer-nav-pill.visible {
    opacity: 1;
  }

  .drawer .drawer-nav-item {
    position: relative;
    z-index: 1;
    border-radius: var(--radius-control, 12px);
    padding: 10px 12px;
    outline: none;
  }

  .drawer .drawer-nav-item:hover {
    background: transparent;
    outline: none;
  }

  .drawer .drawer-nav-item:focus-visible {
    background: transparent;
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .drawer .drawer-nav-item:hover :global(.menu-ico),
  .drawer .drawer-nav-item:focus-visible :global(.menu-ico) {
    color: var(--accent);
    opacity: 1;
  }

  .drawer-footer {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  .drawer-footer-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .drawer .settings-btn {
    flex: 1;
    min-width: 0;
    border-radius: var(--radius-control, 12px);
    padding: 10px 12px;
    background: rgb(var(--glass-rgb, 16 22 34) / 34%);
    border: 1px solid color-mix(in srgb, var(--contour-top) 24%, var(--contour-edge));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
    font-weight: 500;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .drawer .settings-btn:hover {
    background: rgb(var(--glass-rgb, 16 22 34) / 52%);
    border-color: color-mix(in srgb, var(--contour-top) 38%, var(--contour-edge));
  }

  .drawer .saver-icon-btn {
    flex: none;
    width: 40px;
    height: 40px;
    justify-content: center;
    padding: 0;
    border-radius: var(--radius-control, 12px);
    background: rgb(var(--glass-rgb, 16 22 34) / 34%);
    border: 1px solid color-mix(in srgb, var(--contour-top) 24%, var(--contour-edge));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .drawer .saver-icon-btn:hover {
    background: rgb(var(--glass-rgb, 16 22 34) / 52%);
    border-color: color-mix(in srgb, var(--contour-top) 38%, var(--contour-edge));
  }

  :global(:root[data-theme="light"]) .drawer .settings-btn,
  :global(:root[data-theme="light"]) .drawer .saver-icon-btn {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 #ffffff;
  }

  :global(:root[data-theme="light"]) .drawer .settings-btn:hover,
  :global(:root[data-theme="light"]) .drawer .saver-icon-btn:hover {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
  }

  .version {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .drawer {
      animation: none !important;
    }

    .grip::after,
    .empty-action,
    .empty-action :global(.ox-icon),
    .drawer .theme-pill,
    .drawer .profile .drawer-phone-btn,
    .account,
    .drawer .add-account,
    .add-ico,
    .drawer :global(.menu-ico),
    .drawer-nav-pill,
    .drawer .settings-btn,
    .drawer .saver-icon-btn {
      transition: none !important;
    }
  }
</style>
