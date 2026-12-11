<script lang="ts">
  import { onDestroy, onMount, setContext, tick, untrack } from "svelte";
  import { getVersion } from "@tauri-apps/api/app";
  import { holdDescriptionScope } from "../lib/holdDescription";
  import {
    api,
    accountJobIsCurrent,
    activateAccount,
    cleanerCancel,
    describeError,
    errorCode,
    effectivePrivacy,
    dialogTitle,
    kindLabel,
    setDeviceFingerprint,
    type AccountInfo,
    type AppSettings,
    type Dialog,
    type FeedPost,
    type Me,
    type Message,
    type PeerStoryGroup,
    startAccountJob,
    type UiEvent,
    type UiEventEnvelope,
    type TypingAction,
    type TypingState,
    type SecurityStatus,
    type UiState,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import Logo from "../lib/Logo.svelte";
  import DialogList from "./DialogList.svelte";
  import Chat from "./Chat.svelte";
  import { forumApi, forumDraftKey, GENERAL_TOPIC_ID, isPossibleForum, mergeForumTopics, type ForumCursor, type ForumTopic } from "../lib/forum";
  import PillStack from "../lib/PillStack.svelte";
  import LockScreen from "../lib/LockScreen.svelte";
  import { trapFocusInContainer } from "../lib/overlay";
  import { getPasscodeState, type PasscodeState } from "../lib/passcode";
  import { clearSlotWebDataAsync } from "../lib/slotWipe";
  import { recordRecentChat } from "../lib/recentChats";
  import Icon from "../lib/Icon.svelte";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import {
    registerPluginDlpHandler,
    type PluginDlpDecision,
    type PluginDlpPrompt,
  } from "../lib/plugins/dlp";
  import { applyFolderOrder, loadFolderOrder, saveFolderOrder } from "../lib/folderOrder";
  import { sanitizeDisplayLabel, stripZalgo } from "../lib/textSanitize";
  import { formatMaskedPhone, isPhoneBlurred, needsPhoneReveal } from "../lib/phoneMask";
  import { getCompiledKeywordRadar, matchKeywordRadar } from "../lib/keywordRadar";
  import { playCustomNotifySound } from "../lib/notifySound";
  import { hiddenByBlockList } from "../lib/moderation";
  import { acceptBlockedPeers, blockedPeersFor, refreshBlockedPeers } from "../lib/moderation.svelte";
  import { acceptEphemeralEvent } from "../lib/welcomeMessages.svelte";
  import { evaluateAutoArchive, runAutoArchiveSweep } from "../lib/autoArchiver";
  import { recordLookerEvent, retractLookerEvent } from "../lib/theLooker.svelte";
  import { DEVICE_PRESETS, type SettingsTab } from "../lib/devicePresets";
  import { lazyComponent } from "../lib/lazy.svelte";
  import SidebarUpdateCard from "../lib/SidebarUpdateCard.svelte";
  import QuickChatsDock from "../lib/QuickChatsDock.svelte";
  import { pageVisible } from "../lib/viewport.svelte";
  const WhatsNewModalLazy = lazyComponent(() => import("../lib/WhatsNewModal.svelte"));
  import {
    buildPreviewChangelogEntry,
    formatDisplayVersion,
    getBundledChangelog,
    markVersionSeen,
    seedInitialSeenVersion,
    shouldShowWhatsNew,
    type ChangelogEntry,
  } from "../lib/changelog";
  import { updater } from "../lib/updater.svelte";
  import { isProgressMotionAllowed } from "../lib/progressMotion";
  import { saveSettings, settings as prefs, visualTransition } from "../lib/settings.svelte";
  import { patchIn, liftIn } from "../lib/dialogBatch";
  import { forgetMediaUrls } from "../lib/ipc";
  import { createPillSpring, liquidGlass, squish } from "../lib/liquidGlass";
  import { chooseTheme, currentTheme, THEME_LABEL } from "../lib/theme";
  import ThemeGlyph from "../lib/ThemeGlyph.svelte";
  import type { Contact, Folder, FoundChat, FoundMessage } from "../lib/ipc";
  import Confirm from "../lib/Confirm.svelte";
  import type { MentionAvatarInfo } from "../lib/RichText.svelte";

  const InfoPanelLazy = lazyComponent(() => import("./InfoPanel.svelte"));
  const ForumSidebarLazy = lazyComponent(() => import("../lib/ForumSidebar.svelte"));
  const ContactsLazy = lazyComponent(() => import("./Contacts.svelte"));
  const GroupMentionsModalLazy = lazyComponent(() => import("../lib/GroupMentionsModal.svelte"));
  const FolderManagerModalLazy = lazyComponent(() => import("../lib/FolderManagerModal.svelte"));
  const MessageCleanerModalLazy = lazyComponent(() => import("../lib/MessageCleanerModal.svelte"));
  const LocalChannelsModalLazy = lazyComponent(() => import("../lib/LocalChannelsModal.svelte"));
  const MirrorModalLazy = lazyComponent(() => import("../lib/MirrorModal.svelte"));
  const PluginsModalLazy = lazyComponent(() => import("../lib/PluginsModal.svelte"));
  const PluginDlpModalLazy = lazyComponent(() => import("../lib/PluginDlpModal.svelte"));
  const ChannelFeedModalLazy = lazyComponent(() => import("../lib/ChannelFeedModal.svelte"));
  const QuickSwitcherModalLazy = lazyComponent(() => import("../lib/QuickSwitcherModal.svelte"));
  const SettingsModalLazy = lazyComponent(() => import("../lib/SettingsModal.svelte"));
  const ForwardPickerLazy = lazyComponent(() => import("../lib/ForwardPicker.svelte"));
  const StoriesViewerModalLazy = lazyComponent(() => import("../lib/StoriesViewerModal.svelte"));
  const QrProfileModalLazy = lazyComponent(() => import("../lib/QrProfileModal.svelte"));
  import { normalizeHexAccent } from "../lib/desktopAppearance";
  import Toast from "../lib/Toast.svelte";
  import CurrencyPopover from "../lib/CurrencyPopover.svelte";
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
  import { LOCAL_PROJECT_ALPHA_ACCOUNTS, refreshExteraBadges } from "../lib/badgeDirectory.svelte";
  import { hydrateP2pKeysFromVault } from "../lib/p2pCrypto";
  import { syncPasscodeWithBackend } from "../lib/passcode";
  import { hydrateSettingsSecretsFromVault } from "../lib/settings.svelte";

  let {
    me,
    onstate,
    onreplayWelcome,
    initialUnlocked = false,
    onpasscodeLockChange,
  }: {
    me: Me;
    onstate: (next: UiState) => void;
    onreplayWelcome?: () => void;
    initialUnlocked?: boolean;
    onpasscodeLockChange?: (locked: boolean) => void;
  } = $props();

  const isTauriRuntime = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  let storiesGroups = $state.raw<PeerStoryGroup[]>([]);
  let activeStoryPeerId = $state<number | null>(null);
  let activeStoryScope = $state<"main" | "archive">("main");
  let ownQrOpen = $state(false);
  const cloudDraftTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>();
  const localTouchedDraftKeys = new Set<string>();

  function cancelCloudDraftTimer(key: string) {
    const prev = cloudDraftTimers.get(key);
    if (prev) {
      clearTimeout(prev.timer);
      cloudDraftTimers.delete(key);
    }
  }

  function cancelCloudDraftTimersForSlot(slot: string) {
    const prefix = `${slot}:`;
    for (const [key, entry] of cloudDraftTimers) {
      if (key.startsWith(prefix)) {
        clearTimeout(entry.timer);
        cloudDraftTimers.delete(key);
      }
    }
    for (const key of localTouchedDraftKeys) {
      if (key.startsWith(prefix)) localTouchedDraftKeys.delete(key);
    }
  }

  async function syncSystemAccentIfEnabled() {
    if (!prefs.systemAccentSync || !isTauriRuntime()) return;
    try {
      const raw = await api.getSystemAccent();
      const hex = raw ? normalizeHexAccent(raw) : null;
      if (!hex || destroyed || !prefs.systemAccentSync) return;
      if (prefs.accentPalette !== "custom" || prefs.customAccentColor.toLowerCase() !== hex.toLowerCase()) {
        prefs.accentPalette = "custom";
        prefs.customAccentColor = hex;
        saveSettings();
      }
    } catch {
      /* best-effort DWM read */
    }
  }

  const slotDraftWipeGen = new Map<string, number>();

  async function hydrateCloudDrafts(slot: string) {
    if (!isTauriRuntime()) return;
    const wipeGen = slotDraftWipeGen.get(slot) ?? 0;
    try {
      const remote = await api.getCloudDrafts(slot);
      if (destroyed || (slotDraftWipeGen.get(slot) ?? 0) !== wipeGen || !Array.isArray(remote) || remote.length === 0) return;
      let changed = false;
      const next = { ...drafts };
      for (const d of remote) {
        if (!d.text.trim()) continue;
        const key = forumDraftKey(slot, d.peerId, d.topicId ?? null);
        if (!next[key] && !localTouchedDraftKeys.has(key)) {
          next[key] = d.text;
          changed = true;
        }
      }
      if (changed) {
        drafts = next;
        try {
          localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
        } catch {
          /* ignore quota */
        }
      }
    } catch {
      /* offline or unavailable */
    }
  }

  async function refreshStories(slot: string) {
    if (!isTauriRuntime()) return;
    try {
      const list = await api.storiesList(slot);
      if (!destroyed && slot === activeSlot && Array.isArray(list)) {
        storiesGroups = list;
      }
    } catch {
      /* stories unavailable or offline */
    }
  }

  let passcodeReady = $state(false);
  let shellQueueTick = $state(0);

  async function executeShellActionAsync(action: import("../lib/ipc").ShellActionEvent): Promise<boolean> {
    if (destroyed || !passcodeReady || appLocked) return false;
    if (action.kind === "open_saved") {
      openSaved();
      return true;
    }
    if (action.kind === "toggle_ghost") {
      await quickToggleGhostForActive();
      return true;
    }
    if (action.kind === "toggle_streamer") {
      toggleStreamerMode();
      return true;
    }
    if (action.kind === "switch_account" && action.slot) {
      let found = accounts.find((a) => a.slot === action.slot);
      if (!found) {
        await loadAccounts();
        if (destroyed || !passcodeReady || appLocked) return false;
        found = accounts.find((a) => a.slot === action.slot);
      }
      if (found) {
        await switchAccount(found);
      }
      return true;
    }
    return true;
  }

  async function runSerializedShellActions() {
    const {
      pendingShellActionsQueue,
      requeueShellActionFront,
      tryAcquireShellActionDrain,
      releaseShellActionDrain,
    } = await import("../lib/ipc");
    if (destroyed || !passcodeReady || appLocked || pendingShellActionsQueue.length === 0) return;
    if (!tryAcquireShellActionDrain()) return;
    try {
      while (!destroyed && passcodeReady && !appLocked && pendingShellActionsQueue.length > 0) {
        const next = pendingShellActionsQueue.shift()!;
        const ran = await executeShellActionAsync(next);
        if (!ran) {
          // Always restore unexecuted actions to the shared queue before releasing
          // drain ownership so a newly mounted Main resumes strictly in FIFO order.
          requeueShellActionFront(next);
          break;
        }
      }
    } finally {
      releaseShellActionDrain();
    }
  }

  $effect(() => {
    void shellQueueTick;
    if (passcodeReady && !appLocked) {
      void runSerializedShellActions();
    }
  });

  onMount(() => {
    let lastFocusRefreshAt = 0;
    const refresh = () => {
      const now = Date.now();
      if (lastFocusRefreshAt > 0 && now - lastFocusRefreshAt < 30_000) return;
      lastFocusRefreshAt = now;
      void refreshExteraBadges();
      void syncSystemAccentIfEnabled();
    };
    refresh();
    void pluginEngine.init();
    void hydrateP2pKeysFromVault(activeSlot);
    void hydrateSettingsSecretsFromVault();
    void hydrateCloudDrafts(activeSlot);
    void refreshStories(activeSlot);
    const drainShellActionQueue = () => {
      if (!isTauriRuntime()) return;
      void import("../lib/ipc")
        .then(async (m) => {
          const items = await m.takePendingShellAction();
          // Always append to the shared module queue regardless of component lifetime
          // because Rust has already popped these items.
          m.enqueueShellActions(items);
        })
        .catch(() => {});
    };

    void syncPasscodeWithBackend().then((st) => {
      if (destroyed) return;
      passcodeState = {
        enabled: st.enabled,
        hasPanicCode: st.hasPanicCode,
        autoLockMinutes: st.autoLockMinutes,
      };
      if (st.corrupt || (st.enabled && !initialUnlocked)) {
        appLocked = true;
      }
      passcodeReady = true;
    });
    window.addEventListener("focus", refresh);
    let unlistenShellAction: (() => void) | null = null;
    let unsubscribeShellQueue: (() => void) | null = null;
    if (isTauriRuntime()) {
      void import("../lib/ipc").then((m) => {
        if (destroyed) return;
        unsubscribeShellQueue = m.subscribeShellActionQueue(() => {
          if (!destroyed) shellQueueTick += 1;
        });
      });
      // Subscribe BEFORE the initial drain so actions dispatched during mount are never missed.
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen("shell-action-pending", () => drainShellActionQueue()),
        )
        .then((unlisten) => {
          if (destroyed) {
            unlisten();
            return;
          }
          unlistenShellAction = unlisten;
          drainShellActionQueue();
        })
        .catch(() => {
          drainShellActionQueue();
        });
    }
    return () => {
      window.removeEventListener("focus", refresh);
      unlistenShellAction?.();
      unsubscribeShellQueue?.();
      for (const entry of cloudDraftTimers.values()) {
        clearTimeout(entry.timer);
        entry.flush();
      }
      cloudDraftTimers.clear();
    };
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
  const localProjectAlphaAccounts = $derived(new Set([me.id, ...accounts.map((account) => account.userId)]));
  setContext(LOCAL_PROJECT_ALPHA_ACCOUNTS, () => localProjectAlphaAccounts);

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
  let resolvedMentionCache = $state<Record<string, MentionAvatarInfo>>({});

  const mentionLookup = $derived.by(() => {
    const map = new Map<string, MentionAvatarInfo>();
    if (me?.username) {
      map.set(me.username.toLowerCase(), {
        peerId: me.id,
        photoId: me.photoId,
        title: me.name || me.username,
      });
    }
    for (const acc of accounts) {
      if (acc.username) {
        map.set(acc.username.toLowerCase(), {
          peerId: acc.userId,
          photoId: acc.photoId,
          title: acc.name || acc.username,
        });
      }
    }
    for (const [k, v] of Object.entries(resolvedMentionCache)) {
      if (!map.has(k)) map.set(k, v);
    }
    return map;
  });
  /** unlimitedPins mode: the pinned block sorts by the device-only order. */
  let unlimitedPins = $state(false);

  function effectivePinned(d: Dialog): boolean {
    const isServer = d.serverPinned !== undefined ? Boolean(d.serverPinned) : (d.pinned && (d.localPinOrder ?? 0) === 0);
    return isServer || (unlimitedPins && (d.localPinOrder ?? 0) > 0);
  }

  function pinOrder(list: Dialog[]): Dialog[] {
    const projected = list.map((d) => {
      const nextPinned = effectivePinned(d);
      return nextPinned === d.pinned ? d : { ...d, pinned: nextPinned };
    });
    const isServer = (d: Dialog) =>
      d.serverPinned !== undefined ? Boolean(d.serverPinned) : (d.pinned && (d.localPinOrder ?? 0) === 0);
    // #011: In unlimited mode show server pins FIRST in Telegram order, then
    // local-only pins newest-first, without duplicates.
    const serverPinned = projected
      .filter((d) => isServer(d))
      .sort((a, b) => (a.serverPinOrder ?? 0) - (b.serverPinOrder ?? 0));
    const localOnly = unlimitedPins
      ? projected
          .filter((d) => !isServer(d) && d.pinned)
          .sort((a, b) => (b.localPinOrder ?? 0) - (a.localPinOrder ?? 0))
      : [];
    const unpinned = projected.filter((d) => !d.pinned);
    return [...serverPinned, ...localOnly, ...unpinned];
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
  let splitPeerId = $state<number | null>(null);
  let splitWidth = $state(420);
  let splitDragging = $state(false);
  let online = $state(true);
  let chat = $state<ReturnType<typeof Chat>>();
  let splitChat = $state<ReturnType<typeof Chat>>();

  const quickChatIds = $derived(prefs.quickChatsBarPeersBySlot[activeSlot] ?? []);
  const quickChatDialogs = $derived.by(() => {
    if (quickChatIds.length === 0) return [] as Dialog[];
    const byId = new Map<number, Dialog>();
    for (const d of dialogs) byId.set(d.id, d);
    const out: Dialog[] = [];
    for (const id of quickChatIds) {
      const d = byId.get(id);
      if (d) out.push(d);
    }
    return out;
  });

  const splitDialog = $derived(
    splitPeerId !== null && splitPeerId !== activeId
      ? dialogs.find((d) => d.id === splitPeerId) ?? null
      : null,
  );

  function toggleQuickChat(dialog: Dialog) {
    const slotKey = activeSlot;
    const prev = prefs.quickChatsBarPeersBySlot[slotKey] ?? [];
    const next = prev.includes(dialog.id)
      ? prev.filter((id) => id !== dialog.id)
      : [...prev, dialog.id].slice(0, 24);
    prefs.quickChatsBarPeersBySlot = { ...prefs.quickChatsBarPeersBySlot, [slotKey]: next };
    saveSettings();
  }

  function removeQuickChat(peerId: number) {
    const slotKey = activeSlot;
    const prev = prefs.quickChatsBarPeersBySlot[slotKey] ?? [];
    if (!prev.includes(peerId)) return;
    prefs.quickChatsBarPeersBySlot = {
      ...prefs.quickChatsBarPeersBySlot,
      [slotKey]: prev.filter((id) => id !== peerId),
    };
    saveSettings();
  }

  function reorderQuickChats(orderedIds: number[]) {
    const slotKey = activeSlot;
    const existing = prefs.quickChatsBarPeersBySlot[slotKey] ?? [];
    const existingSet = new Set(existing);
    // Only reorder IDs that already belong to this slot and preserve any saved
    // peers whose dialogs have not loaded yet.
    const validReordered: number[] = [];
    for (const id of orderedIds) {
      if (existingSet.has(id) && !validReordered.includes(id)) {
        validReordered.push(id);
      }
    }
    const reorderedSet = new Set(validReordered);
    let cursor = 0;
    const merged = existing.map((id) => (reorderedSet.has(id) ? validReordered[cursor++] : id));
    prefs.quickChatsBarPeersBySlot = {
      ...prefs.quickChatsBarPeersBySlot,
      [slotKey]: merged.slice(0, 24),
    };
    saveSettings();
  }

  function openSplitChat(dialog: Dialog) {
    if (winW < 920) {
      showToast("Расширьте окно (от 920 px), чтобы открыть второй чат рядом", "info");
      open(dialog);
      return;
    }
    if (activeId === null) {
      open(dialog);
      return;
    }
    if (dialog.id === activeId) return;
    splitPeerId = dialog.id;
  }

  function swapSplitChat() {
    if (!splitDialog || activeId === null) return;
    const prevPrimary = activeId;
    const nextPrimary = splitDialog;
    splitPeerId = prevPrimary;
    open(nextPrimary);
  }

  let splitDragStartX = 0;
  let splitDragStartW = 420;
  function splitDragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    splitDragging = true;
    splitDragStartX = event.clientX;
    splitDragStartW = effectiveSplitW;
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }
  function splitDragMove(event: PointerEvent) {
    if (!splitDragging) return;
    const delta = splitDragStartX - event.clientX;
    splitWidth = Math.max(320, Math.min(720, Math.round(splitDragStartW + delta)));
  }
  function splitDragEnd(event: PointerEvent) {
    if (!splitDragging) return;
    splitDragging = false;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  }

  /** Unsent texts by chat, kept for this computer only. */
  /** The "Экономия памяти" window. */
  let saver = $state(false);

  const DRAFTS_KEY = "project_alpha.drafts";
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
    cancelDrawerHold();
    clearForumRefresh();
    cancelPrefetchWait();
    if (morphTimer !== null) {
      clearTimeout(morphTimer);
      morphTimer = null;
    }
    if (updaterCheckTimer !== null) {
      clearTimeout(updaterCheckTimer);
      updaterCheckTimer = null;
    }
    if (updaterInterval !== null) {
      clearInterval(updaterInterval);
      updaterInterval = null;
    }
    unsubscribeEvents?.();
    unsubscribeEvents = null;
    closeMenu();
    for (const ctrl of autoArchiveControllersBySlot.values()) ctrl.abort();
    autoArchiveControllersBySlot.clear();
    autoArchiveBusySlots.clear();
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
          // Drop unscoped legacy drafts rather than adopting them into an arbitrary account.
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

  function saveDraft(slot: string, peerId: number, text: string, topicId: number | null = null) {
    const key = forumDraftKey(slot, peerId, topicId);
    const trimmed = text.trim() ? text : "";
    if ((drafts[key] ?? "") === trimmed) return;
    localTouchedDraftKeys.add(key);
    const { [key]: _, ...rest } = drafts;
    drafts = trimmed ? { ...rest, [key]: trimmed } : rest;
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    } catch {
      // Not remembered after a restart; still kept for this session.
    }
    if (isTauriRuntime() && Number.isFinite(peerId) && peerId !== 0) {
      cancelCloudDraftTimer(key);
      const delay = trimmed ? 1200 : 150;
      const flush = () => {
        void api.saveCloudDraft(peerId, trimmed, { slot, topicId }).catch(() => {});
      };
      const timer = setTimeout(() => {
        cloudDraftTimers.delete(key);
        flush();
      }, delay);
      cloudDraftTimers.set(key, { timer, flush });
    }
  }

  /** The dialog list previews drafts by peer id: this account's share only. */
  const listDrafts = $derived.by(() => {
    const prefix = `${activeSlot}:`;
    const byPeer: Record<number, string> = {};
    for (const [key, text] of Object.entries(drafts)) {
      if (!key.startsWith(prefix)) continue;
      const peerKey = key.slice(prefix.length);
      if (!peerKey.includes(":")) byPeer[Number(peerKey)] = text;
    }
    return byPeer;
  });

  /** Who is typing where; each entry clears itself after a few seconds. */
  let typing = $state.raw<TypingState>({});
  type TopicTyping = Record<string, TypingState[number]>;
  let topicTyping = $state.raw<TopicTyping>({});
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function ontyping(peerId: number, userId: number, action: TypingAction, topicId?: number) {
    const key = topicId === undefined ? String(peerId) : `${peerId}:${topicId}`;
    const get = () => topicId === undefined ? typing : topicTyping;
    function publish(next: TopicTyping) {
      if (topicId === undefined) typing = next;
      else topicTyping = next;
    }
    if (action === "cancel") {
      // Only a real entry needs the copy: cancels arrive for every message,
      // most of them from chats that never reported typing. Check ownership
      // before clearing the timer so another user's cancel never freezes typing.
      const current = get();
      if (!(key in current)) return;
      if (userId > 0 && (current as TopicTyping)[key]?.userId !== userId) return;
      clearTimeout(typingTimers.get(key));
      typingTimers.delete(key);
      const { [key]: _, ...rest } = current as TopicTyping;
      publish(rest);
      return;
    }
    clearTimeout(typingTimers.get(key));
    typingTimers.delete(key);
    publish({ ...get(), [key]: { userId, action } });
    // Telegram repeats the status every few seconds while it lasts.
    typingTimers.set(
      key,
      setTimeout(() => {
        typingTimers.delete(key);
        const { [key]: _, ...rest } = get() as TopicTyping;
        publish(rest);
      }, 6000),
    );
  }

  let drawer = $state(false);
  let drawerMoreOpen = $state(false);
  let drawerPhoneRevealed = $state(false);
  let drawerNavEl = $state<HTMLDivElement>();
  let pillDockH = $state(0);

  $effect(() => {
    if (!drawer) {
      drawerMoreOpen = false;
      hoveredNavEl = null;
      drawerNavSpring?.sync(null);
    }
  });
  let drawerNavPillEl = $state<HTMLSpanElement>();
  let drawerNavSpring: ReturnType<typeof createPillSpring> | null = null;
  let hoveredNavEl = $state<HTMLElement | null>(null);
  let showArchive = $state(false);
  let contactsOpen = $state(false);
  let groupMentionsOpen = $state(false);

  async function copyDrawerPhone(e: MouseEvent) {
    if (!me.phone) return;
    if (needsPhoneReveal(prefs.hidePhoneMode, drawerPhoneRevealed)) {
      drawerPhoneRevealed = true;
      return;
    }
    const anchor = e.clientX > 0 || e.clientY > 0 ? { x: e.clientX, y: e.clientY } : null;
    if (!navigator.clipboard?.writeText) {
      showToast("Буфер обмена недоступен", "error", 2400, anchor);
      return;
    }
    try {
      await navigator.clipboard.writeText(`+${me.phone}`);
      showToast("Номер скопирован", "ok", 1450, anchor);
    } catch {
      showToast("Не удалось скопировать номер", "error", 2400, anchor);
    }
  }

  async function copyDrawerId(e: MouseEvent) {
    if (!Number.isSafeInteger(me.id) || me.id <= 0) return;
    const copiedId = me.id;
    const anchor = e.clientX > 0 || e.clientY > 0 ? { x: e.clientX, y: e.clientY } : null;
    if (!navigator.clipboard?.writeText) {
      showToast("Буфер обмена недоступен", "error", 2400, anchor);
      return;
    }
    try {
      await navigator.clipboard.writeText(String(copiedId));
      if (destroyed || me.id !== copiedId) return;
      showToast("ID скопирован", "ok", 1450, anchor);
    } catch {
      if (destroyed || me.id !== copiedId) return;
      showToast("Не удалось скопировать ID", "error", 2400, anchor);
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
  let pluginsOpen = $state(false);
  let channelFeedOpen = $state(false);
  let quickSwitcherOpen = $state(false);
  const initialPasscode = getPasscodeState();
  let passcodeState = $state<PasscodeState>(initialPasscode);
  // svelte-ignore state_referenced_locally
  let appLocked = $state(initialPasscode.enabled && !initialUnlocked);
  $effect(() => {
    onpasscodeLockChange?.(appLocked);
  });
  let securityStatus = $state<SecurityStatus | null>(null);
  let hiddenUnlockOpen = $state(false);
  let hiddenPinDraft = $state("");
  let hiddenPinError = $state("");
  let hiddenPinBusy = $state(false);
  let hiddenPinCardEl = $state<HTMLDivElement>();
  let hiddenPinInputEl = $state<HTMLInputElement>();
  let hiddenPinInvoker: HTMLElement | null = null;
  let drawerHoldTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    if (!drawer) cancelDrawerHold();
  });

  function openHiddenUnlockModal() {
    if (document.activeElement instanceof HTMLElement) {
      hiddenPinInvoker = document.activeElement;
    }
    hiddenPinDraft = "";
    hiddenPinError = "";
    hiddenUnlockOpen = true;
    void tick().then(() => hiddenPinInputEl?.focus());
  }

  function closeHiddenUnlockModal() {
    if (!hiddenUnlockOpen) return;
    hiddenUnlockOpen = false;
    hiddenPinDraft = "";
    hiddenPinError = "";
    const ret = hiddenPinInvoker;
    hiddenPinInvoker = null;
    if (ret?.isConnected) void tick().then(() => ret.focus());
  }

  let drawerHoldFired = false;

  function startDrawerHold(event: PointerEvent) {
    if (event.button !== 0) return;
    cancelDrawerHold();
    drawerHoldFired = false;
    drawerHoldTimer = setTimeout(() => {
      drawerHoldTimer = null;
      drawerHoldFired = true;
      void handleHeaderHoldUnlock();
    }, 3000);
  }

  function cancelDrawerHold() {
    if (drawerHoldTimer !== null) {
      clearTimeout(drawerHoldTimer);
      drawerHoldTimer = null;
    }
  }

  function openChangelogFromDrawer() {
    drawer = false;
    whatsNewIsInstalled = true;
    whatsNewRelease = getBundledChangelog(version);
  }

  function accountDisplayLabel(account: AccountInfo): string {
    const label = sanitizeDisplayLabel(account.name).trim();
    if (!label || /^[?\uFFFD\u25A1\u25A0\s]+$/u.test(label)) {
      return account.userId ? `Аккаунт ${account.userId}` : `Аккаунт ${account.slot}`;
    }
    return label;
  }

  async function clearSlotWebViewData(slot: string): Promise<boolean> {
    if (!slot) return true;
    slotDraftWipeGen.set(slot, (slotDraftWipeGen.get(slot) ?? 0) + 1);
    cancelCloudDraftTimersForSlot(slot);
    const prefix = `${slot}:`;
    drafts = Object.fromEntries(
      Object.entries(drafts).filter(([key]) => !key.startsWith(prefix)),
    );
    const wipedOk = await clearSlotWebDataAsync(slot);
    let draftsOk = true;
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    } catch {
      draftsOk = false;
    }
    return wipedOk && draftsOk;
  }

  let securityCurtain = $state(false);
  let securityCurtainError = $state("");
  let securityLockPending = $state(false);
  let securityMaskGen = 0;

  function beginSecurityMask() {
    securityMaskGen += 1;
    securityCurtain = true;
    securityCurtainError = "";
    activateAccount("");
    resetForAccountChange();
  }

  async function retrySecurityMask() {
    if (securityLockPending) {
      beginSecurityMask();
      try {
        securityStatus = await api.securityLockHidden();
        securityLockPending = false;
      } catch (err) {
        if (!destroyed) {
          securityCurtainError = describeError(err);
        }
        return;
      }
    }
    await syncAfterSecurityChange();
  }

  async function syncAfterSecurityChange(wipedSlots: string[] = []): Promise<{ ok: boolean; failedStorage: number }> {
    let failedStorage = 0;
    for (const wipedSlot of wipedSlots) {
      if (!(await clearSlotWebViewData(wipedSlot))) failedStorage += 1;
    }
    if (destroyed) return { ok: false, failedStorage };
    beginSecurityMask();
    const maskGen = securityMaskGen;
    try {
      const nextState = await api.getState();
      if (destroyed || maskGen !== securityMaskGen) return { ok: false, failedStorage };
      if (nextState.stage === "ready") {
        const nextSlot = String(nextState.me.id);
        activateAccount(nextSlot);
        activeSlot = nextSlot;
        await loadAccounts();
        if (destroyed || maskGen !== securityMaskGen) return { ok: false, failedStorage };
        onstate(nextState);
        await tick();
        if (destroyed || maskGen !== securityMaskGen) return { ok: false, failedStorage };
        loadPage(true);
        void loadFolders(nextState.me.id, nextSlot);
        securityCurtain = false;
      } else {
        await loadAccounts();
        if (destroyed || maskGen !== securityMaskGen) return { ok: false, failedStorage };
        securityCurtain = false;
        onstate(nextState);
      }
      return { ok: true, failedStorage };
    } catch (err) {
      if (!destroyed && maskGen === securityMaskGen) {
        securityCurtainError = describeError(err);
      }
      return { ok: false, failedStorage };
    }
  }

  async function handleHeaderHoldUnlock() {
    const job = startAccountJob(activeSlot);
    const status = securityStatus ?? (await api.securityStatus().catch(() => null));
    if (destroyed || !accountJobIsCurrent(job)) return;
    if (status) securityStatus = status;
    if (!status?.hasPin) {
      openOverlay("settings");
      showToast("Задайте Rust PIN в Настройках → Приватность");
      return;
    }
    if (status.revealed) {
      beginSecurityMask();
      securityLockPending = true;
      try {
        securityStatus = await api.securityLockHidden();
        securityLockPending = false;
        const res = await syncAfterSecurityChange();
        if (res.ok) showToast("Скрытые аккаунты скрыты");
      } catch (err) {
        securityCurtainError = describeError(err);
        showToast(securityCurtainError);
      }
      return;
    }
    openHiddenUnlockModal();
  }

  async function submitHiddenPin(event?: Event) {
    event?.preventDefault();
    if (hiddenPinBusy || !hiddenPinDraft.trim()) return;
    hiddenPinBusy = true;
    hiddenPinError = "";
    try {
      const res = await api.securityVerifyPin(hiddenPinDraft.trim());
      securityStatus = res.status;
      if (res.outcome === "invalid") {
        hiddenPinError = "Неверный PIN-код";
        hiddenPinDraft = "";
        return;
      }
      closeHiddenUnlockModal();
      if (res.outcome === "panic") {
        const syncRes = await syncAfterSecurityChange(res.wipedSlots ?? []);
        const failedCount = (res.failedSlots ?? []).length;
        if (failedCount > 0 || syncRes.failedStorage > 0) {
          showToast(`Panic PIN: не удалось полностью очистить (${failedCount + syncRes.failedStorage})`);
        } else {
          showToast("Panic PIN: скрытые аккаунты очищены");
        }
      } else {
        await loadAccounts();
        showToast("Скрытые аккаунты раскрыты");
      }
    } catch (err) {
      hiddenPinError = describeError(err);
    } finally {
      hiddenPinBusy = false;
    }
  }

  async function quickToggleGhostForActive() {
    if (!privacy) return;
    const targetSlot = activeSlot;
    if (!targetSlot) {
      await toggleSetting("ghostRead", !privacy.ghostRead);
      return;
    }
    const job = startAccountJob(targetSlot);
    const latestPrivacy = await api.getSettings().catch(() => privacy);
    if (destroyed || !accountJobIsCurrent(job) || !latestPrivacy) return;
    const existing = latestPrivacy.accountPrivacy?.[targetSlot];
    const base = existing ?? {
      ghostRead: latestPrivacy.ghostRead,
      ghostTyping: latestPrivacy.ghostTyping,
      ghostOnline: latestPrivacy.ghostOnline,
      markReadAfterSend: latestPrivacy.markReadAfterSend,
      saveDeleted: latestPrivacy.saveDeleted,
      saveTtl: latestPrivacy.saveTtl,
      cacheRemovedChats: latestPrivacy.cacheRemovedChats,
      spoilerChatIds: latestPrivacy.spoilerChatsBySlot?.[targetSlot] ?? [],
    };
    const nextOn = !(base.ghostRead || base.ghostTyping || base.ghostOnline);
    try {
      const updated = await api.setAccountPrivacy(targetSlot, {
        ...base,
        ghostRead: nextOn,
        ghostTyping: nextOn,
        ghostOnline: nextOn,
      });
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = updated;
      showToast(nextOn ? "Ghost Мод включён для аккаунта" : "Ghost Мод выключен");
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  let spoilerToggleSeq = 0;

  async function handleToggleSpoilerChat(peerId: number, enabled: boolean) {
    const slot = activeSlot;
    if (!slot) return;
    const job = startAccountJob();
    const seq = ++spoilerToggleSeq;
    try {
      const updated = await api.toggleSpoilerChat(slot, peerId, enabled);
      if (destroyed || activeSlot !== slot || !accountJobIsCurrent(job) || seq !== spoilerToggleSeq) {
        return;
      }
      privacy = updated;
    } catch (err) {
      if (!destroyed && activeSlot === slot && accountJobIsCurrent(job) && seq === spoilerToggleSeq) {
        showToast(describeError(err), "error");
      }
    }
  }

  $effect(() => {
    const status = securityStatus;
    if (!status?.hasPin || !status.revealed || status.autoHideTimeoutSec <= 0) return;
    const ms = status.autoHideTimeoutSec * 1000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(async () => {
        if (destroyed) return;
        beginSecurityMask();
        securityLockPending = true;
        try {
          securityStatus = await api.securityLockHidden();
          securityLockPending = false;
          await syncAfterSecurityChange();
        } catch (err) {
          if (!destroyed) securityCurtainError = describeError(err);
        }
      }, ms);
    };
    bump();
    window.addEventListener("pointerdown", bump, { passive: true });
    window.addEventListener("keydown", bump, { passive: true });
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
    };
  });

  function triggerPanicUnlock() {
    activeId = null;
    closeOverlays();
    roundPlayback.clearSession("close");
    void api.roundWindowClose().catch(() => {});
    void pluginEngine.setSafeMode(true).catch(() => {});
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    void clearSlotWebViewData(targetSlot);
    api
      .clearCache(targetSlot)
      .then((bytes) => {
        forgetMediaUrls(targetSlot);
        if (!destroyed && activeSlot === targetSlot && accountJobIsCurrent(job)) {
          cacheBytes = bytes;
        }
      })
      .catch(() => {});
    if (!securityStatus || securityStatus.hasPin || securityStatus.revealed) {
      beginSecurityMask();
      securityLockPending = true;
      void api
        .securityLockHidden()
        .then(async (st) => {
          securityLockPending = false;
          securityStatus = st;
          await syncAfterSecurityChange();
        })
        .catch((err) => {
          securityCurtainError = describeError(err);
        });
    }
    appLocked = false;
  }

  function isStreamerActive(): boolean {
    return Boolean(prefs.streamerMode || privacy?.streamerMode);
  }

  function toggleStreamerMode(force?: boolean) {
    const prevPref = prefs.streamerMode;
    const prevPriv = privacy?.streamerMode;
    const next = typeof force === "boolean" ? force : !isStreamerActive();
    prefs.streamerMode = next;
    if (privacy) privacy = { ...privacy, streamerMode: next };
    saveSettings();
    if (next) {
      roundPlayback.clearSession("close");
      void api.roundWindowClose().catch(() => {});
    }
    void toggleSetting("streamerMode", next).then((ok) => {
      if (ok === false) {
        prefs.streamerMode = prevPref;
        if (privacy && prevPriv !== undefined) privacy = { ...privacy, streamerMode: prevPriv };
        saveSettings();
      }
    });
    showToast(next ? "Режим стримера включён (Ctrl+Shift+P)" : "Режим стримера выключен");
  }

  $effect(() => {
    if (typeof document === "undefined") return;
    if (isStreamerActive()) {
      document.documentElement.dataset.streamerMode = "true";
    } else {
      delete document.documentElement.dataset.streamerMode;
    }
    return () => {
      delete document.documentElement.dataset.streamerMode;
    };
  });

  $effect(() => {
    if (!appLocked) return;
    roundPlayback.clearSession("close");
    void api.roundWindowClose().catch(() => {});
  });

  $effect(() => {
    if (!passcodeState.enabled || passcodeState.autoLockMinutes <= 0 || appLocked) return;
    const ms = passcodeState.autoLockMinutes * 60_000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        appLocked = true;
      }, ms);
    };
    bump();
    window.addEventListener("pointerdown", bump, { passive: true });
    window.addEventListener("keydown", bump, { passive: true });
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("pointerdown", bump);
      window.removeEventListener("keydown", bump);
    };
  });
  let visibleDialogs = $state.raw<Dialog[] | undefined>(undefined);
  let folderId = $state(0);
  const theme = $derived($currentTheme);

  function toggleTheme() {
    chooseTheme(theme === "dark" ? "light" : "dark");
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
    dialogs = insertUnpinnedByDate(dialogs, stub);
    open(stub);
  }
  /** A message to scroll to once its chat opens (from the global search). */
  let jumpTo = $state<number | null>(null);

  function openFound(hit: FoundMessage) {
    forumSearchJumpGeneration++;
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
    if (!known) dialogs = insertUnpinnedByDate(dialogs, target);
    jumpTo = hit.message.id;
    forumTopicId = null;
    open(target);
  }

  let navGen = 0;

  /** Opens a chat from a mention or a t.me link, adding it to the list if needed. */
  async function openChat(target: { username?: string; id?: number; title?: string; kind?: Dialog["kind"]; photoId?: string | null }) {
    const job = startAccountJob(activeSlot);
    const nav = ++navGen;
    try {
      let found: FoundChat | null = null;
      if (target.username) found = await api.resolveUsername(target.username, activeSlot);
      if (destroyed || !accountJobIsCurrent(job) || nav !== navGen) return;
      if (found && target.username) {
        const key = target.username.replace(/^@/, "").toLowerCase();
        if (key && Object.keys(resolvedMentionCache).length < 200) {
          resolvedMentionCache = {
            ...resolvedMentionCache,
            [key]: { peerId: found.id, photoId: found.photoId, title: found.title },
          };
        }
      }
      const id = found?.id ?? target.id;
      if (id === undefined) {
        showToast("Чат или ссылка не найдены", "error");
        return;
      }
      const known = dialogs.find((dialog) => dialog.id === id);
      if (known) {
        open(known);
        return;
      }
      const stub: Dialog = {
        id,
        kind: found?.kind ?? target.kind ?? "user",
        title: found?.title ?? target.title ?? "",
        photoId: found?.photoId ?? target.photoId ?? null,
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
      dialogs = insertUnpinnedByDate(dialogs, stub);
      open(stub);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  let settings = $state(false);
  let settingsInitialTab = $state<SettingsTab>("privacy");
  let cacheBytes = $state<number | null>(null);
  let autostart = $state(false);
  let privacy = $state<AppSettings | null>(null);
  let hiddenPreviewIds = $state.raw(new Map<number, number>());
  const displayDialogs = $derived.by(() => {
    if (!privacy?.hideBlockedMessages) return dialogs;
    const peers = blockedPeersFor(activeSlot);
    if (!peers.size) return dialogs;
    return dialogs.map((row) => {
      const sender = row.lastSenderId ?? (row.kind === "user" ? row.id : null);
      const hidden = !row.lastOutgoing && ((sender !== null && peers.has(sender)) || (
        privacy?.hideBlockedReplies && (hiddenPreviewIds.get(row.id) === row.lastId ||
          (row.lastReplySenderId !== undefined && peers.has(row.lastReplySenderId)))
      ));
      return hidden ? { ...row, lastText: "Сообщение скрыто" } : row;
    });
  });

  $effect(() => {
    const slot = activeSlot;
    const shouldHide = privacy?.hideBlockedMessages;
    hiddenPreviewIds = new Map();
    if (shouldHide) void refreshBlockedPeers(slot);
  });
  let scamRegistryCount = $state(0);
  let overlayInvoker: HTMLElement | null = null;

  $effect(() => {
    if (active && activeForum?.mode === "ready" && forumSidebarOpen) void ForumSidebarLazy.load();
    if ((infoId !== null && !wide) || dockId !== null) void InfoPanelLazy.load();
    if (contactsOpen) void ContactsLazy.load();
    if (settings || saver) void SettingsModalLazy.load();
    if (groupMentionsOpen) void GroupMentionsModalLazy.load();
    if (cleanerOpen) void MessageCleanerModalLazy.load();
    if (localChannelsOpen) void LocalChannelsModalLazy.load();
    if (mirrorOpen) void MirrorModalLazy.load();
    if (quickSwitcherOpen) void QuickSwitcherModalLazy.load();
    if (channelFeedOpen) void ChannelFeedModalLazy.load();
    if (pluginsOpen) void PluginsModalLazy.load();
    if (activeDlpPrompt) void PluginDlpModalLazy.load();
    if (folderManagerOpen) void FolderManagerModalLazy.load();
    if (forwarding) void ForwardPickerLazy.load();
  });

  function openOverlay(kind: "drawer" | "saver" | "settings", tab: SettingsTab = "privacy") {
    if (!overlayInvoker && document.activeElement instanceof HTMLElement) {
      overlayInvoker = document.activeElement;
    }
    if (kind === "drawer") {
      hoveredNavEl = null;
      drawerNavSpring?.sync(null, true);
      drawer = true;
    } else if (kind === "saver") {
      drawer = false;
      settings = false;
      saver = true;
    } else {
      drawer = false;
      saver = false;
      settingsInitialTab = tab;
      settings = true;
      if (accounts.length === 0) void loadAccounts();
    }
  }

  let settingsSeq = 0;

  // Figures for the settings window, fetched each time it opens. The memory
  // saver shares the same privacy snapshot, so it must refresh it too.
  $effect(() => {
    if (!settings && !saver) return;
    let live = true;
    const job = startAccountJob(activeSlot);
    const seq = ++settingsSeq;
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
        if (!live || destroyed || !accountJobIsCurrent(job) || seq !== settingsSeq) return;
        privacy = s;
        setTrackingSettings({ onOpen: s.stripTrackingOnOpen, onPaste: s.stripTrackingOnPaste });
        setShowSeconds(s.showSeconds);
      },
      () => {
        // Keep last known privacy on transient settings fetch failure.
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
      | "ghostRead" | "ghostTyping" | "ghostOnline" | "markReadAfterSend"
      | "streamerMode" | "ghostReadOnReply" | "ghostReadOnReact" | "ghostReadOnVoice" | "ghostStories"
      | "saveDeleted" | "saveTtl" | "cacheRemovedChats"
      | "stripTrackingOnOpen" | "stripTrackingOnPaste" | "dateOfForwardedMsg"
      | "showResultsBeforeVoting" | "unlimitedPins" | "showSeconds" | "lazyAccounts"
      | "shredBeforeDelete" | "hideBlockedMessages" | "hideBlockedReplies"
      | "translationKeepMarkdown" | "disableLinkPreviews" | "askBeforeSendingSticker"
      | "askBeforeSendingGif" | "voiceNoiseSuppression" | "voiceEchoCancellation"
      | "voiceAutoGain",
    value: boolean,
    event?: Event,
  ) {
    const input = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    const job = startAccountJob(activeSlot);
    const seq = ++settingsSeq;
    try {
      const nextPrivacy = await api.setSetting(key, value);
      if (destroyed || !accountJobIsCurrent(job) || seq < settingsSeq) return;
      privacy = nextPrivacy;
      setTrackingSettings({
        onOpen: privacy.stripTrackingOnOpen,
        onPaste: privacy.stripTrackingOnPaste,
      });
      setShowSeconds(privacy.showSeconds);
      unlimitedPins = privacy.unlimitedPins;
      dialogs = pinOrder(dialogs);
      if (key === "streamerMode") {
        prefs.streamerMode = Boolean(privacy.streamerMode);
        saveSettings();
      }
      // #011: Switching unlimitedPins ON or OFF must re-hydrate authoritative server + local pins.
      if (key === "unlimitedPins") loadPage(true);
      if (key === "hideBlockedMessages" || key === "hideBlockedReplies") loadPage(true);
      return true;
    } catch (err) {
      if (destroyed || !accountJobIsCurrent(job)) return false;
      // The native checkbox already flipped; a rejected write must not leave
      // the UI claiming a value the backend never accepted. When no event was
      // passed (most toggles), reassign `privacy` so the bound `checked`
      // re-evaluates and Svelte restores the previous value.
      if (key === "streamerMode") {
        prefs.streamerMode = privacy?.streamerMode ?? !value;
        saveSettings();
      }
      if (input) input.checked = privacy?.[key] ?? !value;
      else if (privacy) privacy = { ...privacy };
      showToast(describeError(err), "error");
      return false;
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
      showToast(describeError(err), "error");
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

  let lastSyncedProxyUrl: string | null = null;
  $effect(() => {
    if (!(settings || saver)) {
      lastSyncedProxyUrl = null;
      return;
    }
    if (privacy && !proxyBusy && privacy.proxyUrl !== lastSyncedProxyUrl) {
      lastSyncedProxyUrl = privacy.proxyUrl;
      proxyDraft = privacy.proxyUrl;
    }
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
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    } finally {
      proxyBusy = false;
    }
  }

  async function setDownloadBoost(level: number) {
    const job = startAccountJob(activeSlot);
    try {
      const next = await api.setDownloadBoost(level);
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = next;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  async function setCaptureProtection(mode: 0 | 1 | 2) {
    const job = startAccountJob(activeSlot);
    try {
      const next = await api.setCaptureProtection(mode);
      if (destroyed || !accountJobIsCurrent(job)) return;
      privacy = next;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
  let whatsNewRelease = $state<ChangelogEntry | null>(null);
  let whatsNewIsInstalled = $state(false);
  let whatsNewAutoChecked = false;
  let pendingWhatsNewVersion = $state<string | null>(null);
  let updaterCheckScheduled = false;
  let updaterCheckTimer: ReturnType<typeof setTimeout> | null = null;
  let updaterInterval: ReturnType<typeof setInterval> | null = null;

  $effect(() => {
    if (whatsNewRelease) {
      void WhatsNewModalLazy.load();
    }
  });

  $effect(() => {
    const pending = pendingWhatsNewVersion;
    if (!pending || destroyed || appLocked || settings || saver || whatsNewRelease) return;
    pendingWhatsNewVersion = null;
    whatsNewAutoChecked = true;
    if (shouldShowWhatsNew(pending)) {
      whatsNewIsInstalled = true;
      whatsNewRelease = getBundledChangelog(pending);
    } else {
      seedInitialSeenVersion(pending);
    }
  });

  const MAX_DLP_QUEUE = 20;
  const savedTtlKeys = new Set<string>();
  let activeDlpPrompt = $state.raw<PluginDlpPrompt | null>(null);
  let activeDlpResolve: ((d: PluginDlpDecision) => void) | null = null;
  const dlpQueue: { prompt: PluginDlpPrompt; resolve: (d: PluginDlpDecision) => void }[] = [];

  function pumpDlpQueue() {
    if (activeDlpPrompt || dlpQueue.length === 0) return;
    const next = dlpQueue.shift()!;
    activeDlpPrompt = next.prompt;
    activeDlpResolve = next.resolve;
  }

  function resolveActiveDlp(decision: PluginDlpDecision) {
    const prompt = activeDlpPrompt;
    const resolve = activeDlpResolve;
    activeDlpPrompt = null;
    activeDlpResolve = null;
    if (decision === "disable" && prompt) {
      for (let i = dlpQueue.length - 1; i >= 0; i--) {
        if (dlpQueue[i].prompt.pluginId === prompt.pluginId) {
          const [dropped] = dlpQueue.splice(i, 1);
          dropped.resolve("deny");
        }
      }
    }
    resolve?.(decision);
    pumpDlpQueue();
  }

  $effect(() => {
    registerPluginDlpHandler(
      (prompt) =>
        new Promise<PluginDlpDecision>((resolve) => {
          if (dlpQueue.length >= MAX_DLP_QUEUE) {
            resolve("deny");
            return;
          }
          dlpQueue.push({ prompt, resolve });
          pumpDlpQueue();
        }),
    );
    return () => {
      registerPluginDlpHandler(null);
      if (activeDlpResolve) {
        activeDlpResolve("deny");
        activeDlpResolve = null;
      }
      activeDlpPrompt = null;
      while (dlpQueue.length > 0) {
        dlpQueue.shift()!.resolve("deny");
      }
      savedTtlKeys.clear();
    };
  });

  /** Runs a repeating timer ONLY while the window is visible (zero idle/tray CPU wakeups). */
  function startVisibleInterval(fn: () => void, ms: number, runOnVisible = false): () => void {
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id === null) id = setInterval(fn, ms);
    };
    const stop = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (runOnVisible) fn();
        start();
      } else {
        stop();
      }
    };
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }

  /** Unix seconds, ticking so "в сети" expires and "N минут назад" moves on. */
  let now = $state(Math.floor(Date.now() / 1000));
  $effect(() =>
    startVisibleInterval(
      () => {
        now = Math.floor(Date.now() / 1000);
      },
      30_000,
      true,
    ),
  );

  const active = $derived(dialogs.find((dialog) => dialog.id === activeId) ?? null);
  const possibleForum = $derived(active && isPossibleForum(active) ? active.id : null);
  type ActiveForum = {
    slot: string;
    peerId: number;
    mode: "loading" | "ready" | "ordinary" | "error";
    topics: ForumTopic[];
    next: ForumCursor | null;
    paging: boolean;
    error: string;
  };
  let forum = $state.raw<ActiveForum | null>(null);
  let forumTopicId = $state<number | null>(null);
  let forumSidebarOpen = $state(false);
  let forumRetry = $state(0);
  let forumGeneration = 0;
  let forumSearchJumpGeneration = 0;
  let forumRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let forumRefreshAll = false;
  const forumRefreshIds = new Set<number>();
  const activeForum = $derived(forum?.peerId === possibleForum && forum.slot === activeSlot ? forum : null);
  const forumTopic = $derived(activeForum?.topics.find((topic) => topic.id === forumTopicId) ?? null);

  function clearForumRefresh() {
    if (forumRefreshTimer !== null) clearTimeout(forumRefreshTimer);
    forumRefreshTimer = null;
    forumRefreshAll = false;
    forumRefreshIds.clear();
  }

  function currentForumRequest(scope: Pick<ActiveForum, "peerId" | "slot">) {
    const gen = forumGeneration;
    const job = startAccountJob(scope.slot);
    return () => !destroyed && gen === forumGeneration && activeId === scope.peerId && accountJobIsCurrent(job);
  }

  function preferredForumTopic(topics: ForumTopic[]): number {
    const visible = topics.filter((topic) => !topic.hidden);
    // Zero leaves the forum open without posting a whole-group read receipt.
    return (visible.find((topic) => topic.id === GENERAL_TOPIC_ID) ?? visible[0])?.id ?? 0;
  }

  $effect(() => {
    const peerId = possibleForum;
    const slot = activeSlot;
    void forumRetry;
    ++forumGeneration;
    clearForumRefresh();
    forumTopicId = null;
    forumSidebarOpen = false;
    if (peerId === null) {
      forum = null;
      return;
    }
    const scope: ActiveForum = { slot, peerId, mode: "loading", topics: [], next: null, paging: false, error: "" };
    forum = scope;
    const live = untrack(() => currentForumRequest(scope));
    void forumApi.topics(slot, peerId).then((page) => {
      if (!live()) return;
      if (page === null) {
        forum = { ...scope, mode: "ordinary" };
        return;
      }
      const topics = mergeForumTopics([], page.topics, page.deletedIds);
      forumTopicId = jumpTo === null ? preferredForumTopic(topics) : null;
      forum = { ...scope, mode: "ready", topics, next: page.next };
      forumSidebarOpen = true;
    }, (err) => {
      if (live()) forum = { ...scope, mode: "error", error: describeError(err) };
    });
  });

  async function loadMoreForumTopics() {
    const scope = activeForum;
    if (scope?.mode !== "ready" || !scope.next || scope.paging) return;
    const live = currentForumRequest(scope);
    forum = { ...scope, paging: true, error: "" };
    try {
      const page = await forumApi.topics(scope.slot, scope.peerId, scope.next);
      if (!live() || !activeForum) return;
      if (!page) {
        forumTopicId = null;
        forumSidebarOpen = false;
        forum = { ...activeForum, mode: "ordinary", topics: [], next: null, paging: false };
        return;
      }
      const topics = mergeForumTopics(activeForum.topics, page.topics, page.deletedIds);
      forum = { ...activeForum, topics, next: page.next, paging: false };
      if (forumTopicId === 0 || (forumTopicId !== null && page.deletedIds.includes(forumTopicId))) {
        forumTopicId = preferredForumTopic(topics);
      }
    } catch (err) {
      if (live() && activeForum) forum = { ...activeForum, paging: false, error: describeError(err) };
    }
  }

  let forumRefreshSeq = 0;
  let forumRefreshRetries = 0;

  function queueForumRefresh(topicIds: number[]) {
    const scope = activeForum;
    if (scope?.mode !== "ready") return;
    forumRefreshRetries = 0;
    if (topicIds.length === 0) forumRefreshAll = true;
    for (const id of topicIds) if (id > 0) forumRefreshIds.add(id);
    if (forumRefreshTimer !== null) return;
    const live = currentForumRequest(scope);
    const runRefresh = () => {
      const all = forumRefreshAll;
      const ids = [...forumRefreshIds];
      const seq = ++forumRefreshSeq;
      clearForumRefresh();
      if (!live() || (!all && !ids.length)) return;
      void forumApi.topics(scope.slot, scope.peerId, null, all ? null : ids).then((page) => {
        const latest = activeForum;
        if (!live() || !latest || seq !== forumRefreshSeq) return;
        forumRefreshRetries = 0;
        if (!page) {
          forumTopicId = null;
          forumSidebarOpen = false;
          forum = { ...latest, mode: "ordinary", topics: [], next: null };
          return;
        }
        const topics = all
          ? mergeForumTopics(page.topics, latest.topics.filter((topic) => !page.topics.some((fresh) => fresh.id === topic.id)), page.deletedIds)
          : mergeForumTopics(latest.topics, page.topics, page.deletedIds);
        forum = { ...latest, topics };
        if (forumTopicId === 0 || (forumTopicId !== null && page.deletedIds.includes(forumTopicId))) {
          forumTopicId = preferredForumTopic(topics);
        }
      }, () => {
        if (!live()) return;
        if (all) forumRefreshAll = true;
        for (const id of ids) forumRefreshIds.add(id);
        if (forumRefreshTimer === null && forumRefreshRetries < 2) {
          forumRefreshRetries += 1;
          forumRefreshTimer = setTimeout(runRefresh, 1500 * forumRefreshRetries);
        }
      });
    };
    forumRefreshTimer = setTimeout(runRefresh, 350);
  }

  function updateForumFromEvent(event: UiEvent, hidden: boolean) {
    const scope = activeForum;
    if (scope?.mode !== "ready") return;
    if (event.type === "forumTopicsChanged" && event.peerId === scope.peerId) {
      queueForumRefresh(event.topicIds);
    } else if (event.type === "connection" && event.online) {
      queueForumRefresh([]);
    } else if (event.type === "deleted" && event.peerId === scope.peerId) {
      const roots = scope.topics.filter((topic) => topic.id !== GENERAL_TOPIC_ID && event.ids.includes(topic.id));
      if (roots.length) {
        const deletedIds = roots.map((topic) => topic.id);
        const topics = mergeForumTopics(scope.topics, [], deletedIds);
        forum = { ...scope, topics };
        if (forumTopicId !== null && deletedIds.includes(forumTopicId)) forumTopicId = preferredForumTopic(topics);
      }
      const moved = scope.topics.filter((topic) => event.ids.includes(topic.topMessageId)).map((topic) => topic.id);
      if (moved.length) queueForumRefresh(moved);
    } else if (event.type === "edited" && event.message.peerId === scope.peerId && !hidden) {
      const topic = scope.topics.find((topic) => topic.topMessageId === event.message.id);
      if (topic) queueForumRefresh([topic.id]);
    } else if (event.type === "message" && event.message.peerId === scope.peerId && !hidden) {
      const topicId = event.topicId ?? GENERAL_TOPIC_ID;
      const topic = scope.topics.find((topic) => topic.id === topicId);
      if (!topic) {
        queueForumRefresh([topicId]);
      } else if (event.message.id > topic.topMessageId) {
        const { message } = event;
        const updated = { ...topic, topMessageId: message.id, lastDate: message.date,
          preview: message.text, unread: topic.unread + (message.outgoing ? 0 : 1) };
        forum = { ...scope, topics: mergeForumTopics(scope.topics, [updated], []) };
      }
    }
  }

  function forumRead(topicId: number, maxId: number) {
    const scope = activeForum;
    const topic = scope?.topics.find((topic) => topic.id === topicId);
    if (!scope || !topic || topic.readInboxMaxId >= maxId) return;
    const read = { ...topic, readInboxMaxId: maxId, unread: topic.topMessageId <= maxId ? 0 : topic.unread };
    forum = { ...scope, topics: mergeForumTopics(scope.topics, [read], []) };
  }

  function selectForumTopic(topicId: number | null) {
    forumSearchJumpGeneration++;
    jumpTo = null;
    forumTopicId = topicId;
    if (compact) forumSidebarOpen = false;
  }

  async function openForumSearchHit(topicId: number, messageId: number) {
    const scope = activeForum;
    if (scope?.mode !== "ready" || topicId < GENERAL_TOPIC_ID || messageId <= 0) return;
    const request = ++forumSearchJumpGeneration;
    const origin = forumTopicId;
    const sameForum = currentForumRequest(scope);
    const live = () => sameForum() && request === forumSearchJumpGeneration && forumTopicId === origin;
    try {
      if (!scope.topics.some((topic) => topic.id === topicId)) {
        const page = await forumApi.topics(scope.slot, scope.peerId, null, [topicId]);
        const current = activeForum;
        if (!live() || current?.mode !== "ready") return;
        if (!page?.topics.some((topic) => topic.id === topicId) || page.deletedIds.includes(topicId)) {
          showToast("Тема недоступна");
          return;
        }
        forum = { ...current, topics: mergeForumTopics(current.topics, page.topics, page.deletedIds) };
      }
      if (!live()) return;
      forumTopicId = topicId;
      jumpTo = messageId;
    } catch (err) {
      if (live()) showToast(describeError(err), "error");
    }
  }

  // Resizable chat list. `want` is what the user asked for; the shown width
  // is derived from it so a narrow window never loses the preference.
  const SIDEBAR_KEY = "project_alpha.sidebarWidth";
  const COMPACT_W = 76;
  const MIN_W = 280;
  const SIDE_RAIL_MIN_W = 340;
  const MAX_W = 1200;
  const DEFAULT_W = 360;
  const SNAP_W = 200;
  const SNAP_COLLAPSE_W = 190;
  const SNAP_EXPAND_W = 216;
  const MIN_CHAT_W = 320;
  const MAX_SIDEBAR_SHARE = 0.75;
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

  let folderReorderSeq = 0;

  async function handleReorderFolders(order: number[]) {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    const seq = ++folderReorderSeq;
    const prevFolders = folders;
    const prevOrder = prevFolders.map((f) => f.id);
    folders = applyFolderOrder(folders, order);
    saveFolderOrder(targetSlot, order);
    try {
      const updated = await api.reorderFolders(me.id, order, targetSlot);
      if (destroyed || targetSlot !== activeSlot || !accountJobIsCurrent(job) || seq !== folderReorderSeq) return;
      if (Array.isArray(updated) && updated.length > 0) {
        folders = applyFolderOrder(updated, order);
      }
    } catch (err) {
      if (!destroyed && targetSlot === activeSlot && accountJobIsCurrent(job) && seq === folderReorderSeq) {
        folders = prevFolders;
        saveFolderOrder(targetSlot, prevOrder);
        showToast(describeError(err), "error");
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

  function sidebarBudget(room: number, dockOpen: boolean): number {
    const floatingGeometry = room >= 680;
    const padding = floatingGeometry ? 16 : 0;
    const gaps = floatingGeometry ? (dockOpen ? 16 : 8) : 0;
    return room - padding - gaps - (dockOpen ? DOCK_W : 0);
  }

  function expandedSidebarCap(room: number, dockOpen: boolean): number {
    const pairRoom = sidebarBudget(room, dockOpen);
    return Math.min(
      MAX_W,
      pairRoom - MIN_CHAT_W,
      Math.max(460, Math.floor(pairRoom * MAX_SIDEBAR_SHARE)),
    );
  }

  /** Maps a requested width to a legal one: compact below the snap point or on narrow windows. */
  function fit(raw: number, room: number, dockOpen: boolean): number {
    const minW = minSidebarW;
    const cap = expandedSidebarCap(room, dockOpen);
    const snap = resizing ? (lastCompact ? SNAP_EXPAND_W : SNAP_COLLAPSE_W) : SNAP_W;
    if (raw < snap || cap < minW) return COMPACT_W;
    return Math.max(COMPACT_W, Math.min(cap, Math.max(minW, raw)));
  }

  // Wide windows keep the chat's profile as a third column, as Telegram
  // Desktop does; closing it there is remembered.
  const DOCK_KEY = "project_alpha.infoDocked";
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

  const sidebarCap = $derived(expandedSidebarCap(winW, dockId !== null));
  const effectiveMaxSidebarW = $derived(sidebarCap < minSidebarW ? COMPACT_W : sidebarCap);
  const sidebarW = $derived(fit(want, winW, dockId !== null));
  const forumSidebarW = $derived(
    Math.min(
      Math.max(sidebarW, Math.min(230, Math.round(winW * 0.34))),
      Math.max(COMPACT_W, sidebarBudget(winW, dockId !== null) - MIN_CHAT_W),
    ),
  );
  const SPLIT_GRIP_W = 6;
  const compact = $derived(sidebarW <= COMPACT_W);
  const floating = $derived(!compact && winW >= 680);
  const renderedSidebarW = $derived(
    forumSidebarOpen && activeForum?.mode === "ready" ? forumSidebarW : sidebarW,
  );
  const stageWidth = $derived(
    Math.max(0, sidebarBudget(winW, dockId !== null) - renderedSidebarW),
  );
  const maxSplitW = $derived(Math.max(MIN_CHAT_W, stageWidth - MIN_CHAT_W - SPLIT_GRIP_W));
  const splitVisible = $derived(
    Boolean(splitDialog && winW >= 920 && stageWidth >= 2 * MIN_CHAT_W + SPLIT_GRIP_W),
  );
  const effectiveSplitW = $derived(
    Math.max(MIN_CHAT_W, Math.min(splitWidth, maxSplitW)),
  );

  const normalizedStories = $derived.by(() => {
    if (storiesGroups.length === 0) return storiesGroups;
    const byId = new Map<number, Dialog>();
    for (const d of dialogs) byId.set(d.id, d);
    return storiesGroups.flatMap((grp) => {
      const items = (grp.items ?? []).filter((s) => !s.expireDate || s.expireDate > now);
      if (items.length === 0) return [];
      const live = byId.get(grp.peerId);
      const storiesHidden = Boolean(grp.storiesHidden);
      const unreadCount = items.filter((s) => s.id > grp.maxReadId && !s.out).length;
      const archived: boolean | null =
        grp.archived === true || live?.archived === true
          ? true
          : grp.archived === false
            ? false
            : null;
      const muted = Boolean(grp.muted) || storiesHidden;
      if (!live) {
        return [{ ...grp, items, unreadCount, archived, muted }];
      }
      return [
        {
          ...grp,
          items,
          unreadCount,
          photoId: live.photoId,
          archived,
          muted,
        },
      ];
    });
  });

  const viewerStoryGroups = $derived.by(() =>
    normalizedStories.filter((grp) => {
      if (activeStoryScope === "archive") return grp.archived === true;
      return grp.archived === false && !grp.storiesHidden;
    }),
  );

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

  let dragMoved = false;
  let dragStartX = 0;

  function dragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Synthetic PointerEvents in unit tests may not have an active pointerId.
    }
    dragMoved = false;
    dragStartX = event.clientX;
    resizing = true;
  }

  function dragMove(event: PointerEvent) {
    if (!resizing) return;
    if (!dragMoved && Math.abs(event.clientX - dragStartX) < 1) return;
    dragMoved = true;
    const inset = floating ? 8 : 0;
    want = event.clientX - inset;
  }

  function dragEnd(event?: PointerEvent) {
    if (!resizing) return;
    const didMove = dragMoved;
    const width = sidebarW;
    resizing = false;
    dragMoved = false;
    // Preserve clamped user preference if the grip was clicked without moving.
    if (didMove) {
      want = width;
      saveWidth();
    }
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
      if (delta > 0 && sidebarCap >= minSidebarW) {
        want = minSidebarW;
        saveWidth();
      }
      return;
    }
    if (sidebarW + delta < minSidebarW) {
      want = COMPACT_W;
    } else {
      const next = Math.min(effectiveMaxSidebarW, sidebarW + delta);
      if (next === sidebarW) return;
      want = next;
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
    if (!reset && (pendingResyncId !== 0 ? pendingResyncIds.size : dialogs.length) >= 2000) {
      if (pendingResyncId !== 0) {
        const kept = dialogs.filter(
          (dialog) =>
            pendingResyncIds.has(dialog.id) ||
            dialog.id === activeId ||
            dialog.lastDate >= pendingResyncStartedAt,
        );
        resyncId = pendingResyncId;
        pendingResyncId = 0;
        pendingResyncIds.clear();
        pendingDepth = 0;
        cachedExhausted = true;
        done = true;
        dialogs = pinOrder(kept);
      }
      return;
    }
    if (!reset && resyncId === 0 && pendingResyncId === 0 && !cachedExhausted) {
      loading = true;
      error = "";
      const gen = ++pageGen;
      const slot = activeSlot;
      try {
        const more = await api.cachedDialogs(slot, cachedOffset, CACHED_DIALOGS_PAGE);
        if (gen !== pageGen || slot !== activeSlot) return;
        const byId = new Map(dialogs.map((dialog) => [dialog.id, dialog]));
        for (const dialog of more) {
          const current = byId.get(dialog.id);
          if (
            current &&
            (current.lastDate > dialog.lastDate ||
              (current.lastDate === dialog.lastDate && current.lastId > dialog.lastId))
          ) {
            byId.set(dialog.id, {
              ...current,
              readOutbox: Math.max(current.readOutbox, dialog.readOutbox),
            });
          } else {
            byId.set(
              dialog.id,
              current && current.readOutbox > dialog.readOutbox
                ? { ...dialog, readOutbox: current.readOutbox }
                : dialog,
            );
          }
        }
        dialogs = pinOrder([...byId.values()]);
        cachedOffset += more.length;
        cachedExhausted = more.length < CACHED_DIALOGS_PAGE;
      } catch {
        if (gen === pageGen) cachedExhausted = true;
      } finally {
        if (gen === pageGen) loading = false;
        if (resetRequested) {
          resetRequested = false;
          queueMicrotask(() => loadPage(true));
        }
      }
      return;
    }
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
        // Live events may have advanced lastId/lastDate/unread/readOutbox while this page was in flight.
        const current = byId.get(dialog.id);
        let next =
          current && current.readOutbox > dialog.readOutbox
            ? { ...dialog, readOutbox: current.readOutbox }
            : dialog;
        if (
          current &&
          (current.lastDate > next.lastDate ||
            (current.lastDate === next.lastDate && current.lastId > next.lastId))
        ) {
          next = {
            ...next,
            lastText: current.lastText,
            lastDate: current.lastDate,
            lastOutgoing: current.lastOutgoing,
            lastId: current.lastId,
            lastSenderId: current.lastSenderId,
            lastReplySenderId: current.lastReplySenderId,
            unread: current.unread,
          };
        }
        byId.set(dialog.id, next);
        return next;
      });
      const previousDepth = dialogs.length;
      if (pendingResyncId !== 0 && page.resync_id === pendingResyncId) {
        for (const dialog of pageDialogs) pendingResyncIds.add(dialog.id);
        if (page.done) {
          const kept = [...byId.values()].filter(
            (dialog) =>
              pendingResyncIds.has(dialog.id) ||
              dialog.id === activeId ||
              dialog.lastDate >= pendingResyncStartedAt,
          );
          resyncId = page.resync_id;
          pendingResyncId = 0;
          pendingResyncIds.clear();
          cachedExhausted = true;
          dialogs = pinOrder(kept);
        } else {
          dialogs = pinOrder([...byId.values()]);
        }
      } else if (page.resync_id !== resyncId) {
        if (page.done) {
          // Single-page complete resync: safe to replace the list atomically.
          const previous = dialogs;
          const cutoff = Math.floor(Date.now() / 1000) - 5;
          resyncId = page.resync_id;
          pendingResyncId = 0;
          pendingResyncIds.clear();
          cachedExhausted = true;
          let nextDialogs = pinOrder(pageDialogs);
          for (const prev of previous) {
            if (
              (prev.id === activeId || prev.lastDate >= cutoff) &&
              !nextDialogs.some((dialog) => dialog.id === prev.id)
            ) {
              nextDialogs = pinOrder([...nextDialogs, prev]);
            }
          }
          dialogs = nextDialogs;
        } else {
          // Incomplete new generation: keep cached/saved dialogs visible until
          // `page.done === true` so a mid-sync disconnect never wipes the cache.
          pendingResyncId = page.resync_id;
          pendingResyncStartedAt = Math.floor(Date.now() / 1000);
          pendingResyncIds = new Set(pageDialogs.map((dialog) => dialog.id));
          dialogs = pinOrder([...byId.values()]);
          pendingDepth = Math.max(pendingDepth, previousDepth);
        }
      } else if (page.done && page.start === 0) {
        dialogs = pinOrder(pageDialogs);
      } else {
        dialogs = pinOrder([...byId.values()]);
      }
      done = page.done;
      if (pendingDepth > 0) {
        const fetchedCount = pendingResyncId !== 0 ? pendingResyncIds.size : dialogs.length;
        if (page.done || fetchedCount >= pendingDepth) pendingDepth = 0;
        else queueMicrotask(() => loadPage(false));
      }
    } catch (err) {
      if (gen === pageGen) {
        // A generation replaced under us is not a user-visible failure: the
        // reset path already reloads; just allow the next call through.
        if (errorCode(err) !== "DIALOGS_SUPERSEDED") error = describeError(err);
        // Backend invalidated its iterator: the next call is a NEW generation,
        // not an exhausted continuation, so it must be allowed through.
        pendingResyncId = 0;
        pendingResyncIds.clear();
        pendingDepth = 0;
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
  /** In-progress resync generation buffered until `page.done === true`. */
  let pendingResyncId = 0;
  let pendingResyncStartedAt = 0;
  let pendingResyncIds = new Set<number>();
  /** Depth to restore after a generation switch replaced the list. */
  let pendingDepth = 0;
  const CACHED_DIALOGS_PAGE = 250;
  let cachedOffset = 0;
  let cachedExhausted = false;

  async function start() {
    const startSlot = activeSlot;
    cachedOffset = 0;
    cachedExhausted = false;

    getVersion().then(
      (value) => {
        version = value;
        if (!destroyed && !whatsNewAutoChecked) {
          if (shouldShowWhatsNew(value)) {
            if (!settings && !saver && !appLocked) {
              whatsNewAutoChecked = true;
              whatsNewIsInstalled = true;
              whatsNewRelease = getBundledChangelog(value);
            } else {
              pendingWhatsNewVersion = value;
            }
          } else {
            whatsNewAutoChecked = true;
            seedInitialSeenVersion(value);
          }
        }
      },
      () => {},
    );
    if (!updaterCheckScheduled) {
      updaterCheckScheduled = true;
      updaterCheckTimer = setTimeout(() => {
        updaterCheckTimer = null;
        if (!destroyed) void updater.check(true);
      }, 2500);
      updaterInterval = setInterval(() => {
        if (!destroyed) void updater.check(true);
      }, 4 * 60 * 60 * 1000);
    }
    if (prefs.autoUpdateTrackingFilter) {
      void updateTrackingFilter()
        .then((result) => {
          if (!destroyed) filterDate = result.date;
        })
        .catch(() => {});
    }

    // Paint cached dialogs immediately in parallel with settings & event subscription.
    const cachedPromise = api
      .cachedDialogs(startSlot, 0, CACHED_DIALOGS_PAGE)
      .then((cached) => {
        if (destroyed || activeSlot !== startSlot) return;
        if (resyncId === 0 && pendingResyncId === 0) {
          const byId = new Map(cached.map((dialog) => [dialog.id, dialog]));
          for (const existing of dialogs) {
            byId.set(existing.id, existing);
          }
          dialogs = pinOrder([...byId.values()]);
          cachedOffset = cached.length;
          cachedExhausted = cached.length < CACHED_DIALOGS_PAGE;
        }
      })
      .catch(() => {
        if (!destroyed && activeSlot === startSlot) {
          cachedExhausted = true;
        }
      });

    const initSettingsSeq = settingsSeq;
    const settingsPromise = api
      .getSettings()
      .then((s) => {
        if (destroyed || settingsSeq !== initSettingsSeq) return;
        privacy = s;
        unlimitedPins = s.unlimitedPins;
        setShowSeconds(s.showSeconds);
        setTrackingSettings({ onOpen: s.stripTrackingOnOpen, onPaste: s.stripTrackingOnPaste });
        if (dialogs.length > 0) {
          dialogs = pinOrder(dialogs);
        }
      })
      .catch(() => {
        // The module defaults already match the shipping settings.
      });

    const initMaskGen = securityMaskGen;
    api
      .securityStatus()
      .then((status) => {
        if (!destroyed && securityStatus === null && securityMaskGen === initMaskGen) {
          securityStatus = status;
        }
      })
      .catch(() => {
        if (!destroyed && securityStatus === null && securityMaskGen === initMaskGen) {
          securityStatus = null;
        }
      });
    void loadAccounts();

    let subscriptionError = "";
    const subscribePromise = api
      .subscribe(onevents)
      .then((unsub) => {
        if (destroyed) {
          unsub();
          return;
        }
        unsubscribeEvents = unsub;
      })
      .catch((err) => {
        subscriptionError = describeError(err);
      });

    void settingsPromise;
    await Promise.allSettled([subscribePromise, cachedPromise]);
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
    if (destroyed || !prefs.prefetchChats || !pageVisible()) return;
    const job = startAccountJob(activeSlot);
    const top = dialogs.filter((dialog) => !dialog.archived).slice(0, PREFETCH_CHATS);
    if (top.length === 0) return;
    if (top.length > 1 && !(await waitPrefetch(PREFETCH_INITIAL_DELAY_MS, job))) return;
    for (let i = 0; i < top.length; i += 1) {
      if (destroyed || !prefs.prefetchChats || !pageVisible() || !accountJobIsCurrent(job)) return;
      if (i > 0 && !(await waitPrefetch(PREFETCH_STAGGER_MS, job))) return;
      if (destroyed || !prefs.prefetchChats || !pageVisible() || !accountJobIsCurrent(job)) return;
      const dialog = top[i];
      try {
        await api.prefetchHistory(dialog.id, PREFETCH_PAGE, activeSlot);
      } catch (err) {
        if (isFloodWaitError(err)) return;
        return; // Offline or rate-limited: opening a chat loads it anyway.
      }
    }
  }

  // Chat navigation back/forward stack (Mouse 4/5 & Alt+Left/Right, adapted from oxigram).
  type NavEntry = { slot: string; peerId: number };
  let navHistory: NavEntry[] = [];
  let navCursor = -1;
  let navigatingHistory = false;

  function pushNavHistory(slot: string, peerId: number) {
    if (navigatingHistory || !slot) return;
    const current = navHistory[navCursor];
    if (current && current.slot === slot && current.peerId === peerId) return;
    navHistory = navHistory.slice(0, navCursor + 1);
    navHistory.push({ slot, peerId });
    if (navHistory.length > 64) {
      navHistory = navHistory.slice(navHistory.length - 64);
    }
    navCursor = navHistory.length - 1;
  }

  function stepNavHistory(delta: -1 | 1): boolean {
    if (appLocked || securityCurtain || !activeSlot) return false;
    let nextIdx = navCursor + delta;
    while (nextIdx >= 0 && nextIdx < navHistory.length) {
      const entry = navHistory[nextIdx];
      if (entry.slot === activeSlot && entry.peerId !== activeId) {
        const target = dialogs.find((d) => d.id === entry.peerId);
        if (target) {
          navCursor = nextIdx;
          navigatingHistory = true;
          try {
            open(target);
          } finally {
            navigatingHistory = false;
          }
          return true;
        }
      }
      nextIdx += delta;
    }
    return false;
  }

  function onMouseHistoryNav(event: MouseEvent) {
    if (event.button === 3) {
      if (stepNavHistory(-1)) event.preventDefault();
    } else if (event.button === 4) {
      if (stepNavHistory(1)) event.preventDefault();
    }
  }

  function open(dialog: Dialog) {
    if (!dialogs.some((d) => d.id === dialog.id)) {
      dialogs = insertUnpinnedByDate(dialogs, dialog);
    }
    navGen++;
    activeId = dialog.id;
    pushNavHistory(activeSlot, dialog.id);
    recordRecentChat(activeSlot, dialog.id);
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
    patch(id, { unread: 0, unreadMark: false });
  }

  /** Bumped to rebuild the open chat (e.g. after its history was cleared). */
  let chatEpoch = $state(0);
  let pendingDelete = $state<{ kind: "clear" | "delete"; dialog: Dialog } | null>(null);
  let forwarding = $state<{ from: number; ids: number[]; dropAuthor?: boolean } | null>(null);

  /** Bounded dedup set so replayed older incoming events never double-bump unread. */
  const recentUnreadMsgKeys = new Set<string>();

  /** Drops every account-owned overlay/job target along with the list. */
  function resetForAccountChange() {
    navHistory = [];
    navCursor = -1;
    recentUnreadMsgKeys.clear();
    localChannelsUnread = 0;
    navGen++;
    forumRefreshRetries = 0;
    cancelPrefetchWait();
    pageGen++;
    resyncId = 0;
    pendingResyncId = 0;
    pendingResyncIds.clear();
    pendingDepth = 0;
    cachedOffset = 0;
    cachedExhausted = false;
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
    splitPeerId = null;
    dialogs = [];
    foldersGen++;
    folders = [];
    // The timers belong to the account being left: a callback must not fire
    // into the state the next account is about to build.
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    typing = {};
    topicTyping = {};
    pendingDelete = null;
    forwarding = null;
    jumpTo = null;
    forumSearchJumpGeneration++;
    infoId = null;
    infoProfile = false;
  }

  async function togglePin(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    const nextPinned = !dialog.pinned;
    try {
      await api.pinDialog(dialog.id, nextPinned, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const current = dialogs.find((d) => d.id === dialog.id) ?? dialog;
      const updated: Dialog = { ...current, pinned: nextPinned };
      if (updated.pinned) {
        if (unlimitedPins) {
          if (!current.serverPinned) {
            updated.localPinOrder =
              dialogs.reduce((max, d) => Math.max(max, d.localPinOrder), 0) + 1;
          }
        } else {
          updated.serverPinned = true;
          updated.serverPinOrder =
            dialogs.reduce((min, d) => (d.serverPinned ? Math.min(min, d.serverPinOrder ?? 1) : min), 1) - 1;
        }
        dialogs = pinOrder([updated, ...dialogs.filter((d) => d.id !== dialog.id)]);
      } else {
        if (unlimitedPins) {
          updated.serverPinned = false;
          updated.serverPinOrder = 0;
          updated.localPinOrder = 0;
        } else {
          updated.serverPinned = false;
          updated.serverPinOrder = 0;
        }
        dialogs = insertUnpinnedByDate(dialogs, updated);
      }
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  let folderPinQueue: Promise<void> = Promise.resolve();

  function toggleFolderPin(folderId: number, dialog: Dialog, nextPinned: boolean) {
    // #015: Serialize read-modify-save per click against the LATEST folder state
    // and preserve membership in `include` when unpinning from a folder.
    const job = startAccountJob(activeSlot);
    const capturedSlot = activeSlot;
    folderPinQueue = folderPinQueue
      .catch(() => {})
      .then(async () => {
        if (destroyed || !accountJobIsCurrent(job)) return;
        const latest = folders.find((f) => f.id === folderId);
        if (!latest) return;
        const currentPinned = latest.pinnedPeers ?? [];
        const currentInclude = latest.include ?? [];
        const currentExclude = latest.exclude ?? [];
        let pinnedPeers: number[];
        let include: number[];
        const exclude = currentExclude.filter((id) => id !== dialog.id);
        if (nextPinned) {
          pinnedPeers = [dialog.id, ...currentPinned.filter((id) => id !== dialog.id)];
          include = currentInclude.filter((id) => id !== dialog.id);
        } else {
          pinnedPeers = currentPinned.filter((id) => id !== dialog.id);
          // Preserve membership: in Telegram DialogFilter a pinned peer might not be in `include`.
          include = currentInclude.includes(dialog.id)
            ? currentInclude
            : [...currentInclude, dialog.id];
        }
        try {
          const saved = await api.saveFolder(
            me.id,
            {
              id: latest.id,
              title: latest.title,
              emoticon: latest.emoticon,
              contacts: latest.contacts,
              nonContacts: latest.nonContacts,
              groups: latest.groups,
              channels: latest.channels,
              bots: latest.bots,
              excludeMuted: latest.excludeMuted,
              excludeRead: latest.excludeRead,
              excludeArchived: latest.excludeArchived,
              include,
              pinnedPeers,
              exclude,
            },
            capturedSlot,
          );
          if (destroyed || !accountJobIsCurrent(job)) return;
          folders = applyFolderOrder(saved, loadFolderOrder(capturedSlot));
        } catch (err) {
          if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
        }
      });
  }

  async function markUnread(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.markUnread(dialog.id, true, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const current = dialogs.find((d) => d.id === dialog.id) ?? dialog;
      patch(dialog.id, { unread: Math.max(1, current.unread) });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  async function toggleMute(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      const nextMuted = !dialog.muted;
      await api.setMuted(dialog.id, nextMuted, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      patch(dialog.id, { muted: nextMuted });
      patchStoryMeta(dialog.id, { muted: nextMuted });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  // The backend rings for new messages; it needs to know which chat (+ forum topic)
  // is open (#041) and how many unread messages wait (title bar and tray tooltip).
  $effect(() => {
    api.setActiveChat(activeId, activeSlot, forumTopicId).catch(() => {});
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
    api.setUnread(unreadTotal, activeSlot).catch(() => {});
  });
  $effect(() => {
    if (!isTauriRuntime()) return;
    const eff = effectivePrivacy(privacy, activeSlot);
    const ghostOn = Boolean(eff && (eff.ghostRead || eff.ghostOnline || eff.ghostTyping));
    const streamerOn = Boolean(prefs.streamerMode || privacy?.streamerMode);
    const list = accounts.length > 0
      ? accounts.map((a) => ({
          slot: a.slot,
          name: sanitizeDisplayLabel(a.name || a.username || a.slot),
          unread: a.slot === activeSlot ? unreadTotal : (a.unread ?? 0),
        }))
      : [{ slot: activeSlot, name: sanitizeDisplayLabel(me.name || me.username || activeSlot), unread: unreadTotal }];
    void import("../lib/ipc")
      .then((m) => m.syncTrayMenu(list, activeSlot, ghostOn, streamerOn))
      .catch(() => {});
  });

  function patchStoryMeta(peerId: number, fields: { archived?: boolean; muted?: boolean }) {
    if (!storiesGroups.some((g) => g.peerId === peerId)) return;
    storiesGroups = storiesGroups.map((g) => (g.peerId === peerId ? { ...g, ...fields } : g));
  }

  async function toggleArchive(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      const nextArchived = !dialog.archived;
      await api.archiveDialog(dialog.id, nextArchived, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      patch(dialog.id, { archived: nextArchived });
      patchStoryMeta(dialog.id, { archived: nextArchived });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  const autoArchiveFloodUntilBySlot = new Map<string, number>();
  const autoArchiveBusySlots = new Set<string>();
  const autoArchiveControllersBySlot = new Map<string, AbortController>();

  $effect(() => {
    const current = activeSlot;
    for (const [slot, ctrl] of autoArchiveControllersBySlot) {
      if (slot !== current) ctrl.abort();
    }
  });

  async function runAutoArchiveNow(manual = false): Promise<number> {
    if (!manual && !prefs.autoArchiveEnabled) return 0;
    const targetSlot = activeSlot;
    if (autoArchiveBusySlots.has(targetSlot)) return 0;
    const floodUntil = autoArchiveFloodUntilBySlot.get(targetSlot) ?? 0;
    if (!manual && Date.now() < floodUntil) return 0;
    const controller = new AbortController();
    autoArchiveBusySlots.add(targetSlot);
    autoArchiveControllersBySlot.set(targetSlot, controller);
    const job = startAccountJob(targetSlot);
    try {
      const getLiveCfg = () => (manual ? { ...prefs, autoArchiveEnabled: true } : prefs);
      const res = await runAutoArchiveSweep(
        dialogs,
        getLiveCfg(),
        async (dialogId) => {
          if (destroyed || activeSlot !== targetSlot || !accountJobIsCurrent(job)) {
            controller.abort();
            return;
          }
          await api.archiveDialog(dialogId, true, targetSlot);
          if (!destroyed && activeSlot === targetSlot && accountJobIsCurrent(job)) {
            patch(dialogId, { archived: true });
            patchStoryMeta(dialogId, { archived: true });
          }
        },
        {
          signal: controller.signal,
          getLiveState: () =>
            destroyed || activeSlot !== targetSlot || !accountJobIsCurrent(job)
              ? { dialogs: [], cfg: { ...getLiveCfg(), autoArchiveEnabled: false } }
              : { dialogs, cfg: getLiveCfg() },
        },
      );
      if (res.floodWaitSec !== null) {
        autoArchiveFloodUntilBySlot.set(targetSlot, Date.now() + res.floodWaitSec * 1000);
      }
      return res.archivedIds.length;
    } catch {
      return 0;
    } finally {
      autoArchiveBusySlots.delete(targetSlot);
      if (autoArchiveControllersBySlot.get(targetSlot) === controller) {
        autoArchiveControllersBySlot.delete(targetSlot);
      }
    }
  }

  $effect(() => {
    if (!prefs.autoArchiveEnabled) return;
    return startVisibleInterval(() => {
      void runAutoArchiveNow(false);
    }, 60_000);
  });

  const syncLocalChannelsInFlight = new Map<string, { refresh: boolean; job: ReturnType<typeof startAccountJob>; promise: Promise<void> }>();

  function syncLocalChannels(refresh = false): Promise<void> {
    const slot = activeSlot;
    const existing = syncLocalChannelsInFlight.get(slot);
    if (existing && accountJobIsCurrent(existing.job) && (!refresh || existing.refresh)) {
      return existing.promise;
    }
    let entry!: { refresh: boolean; job: ReturnType<typeof startAccountJob>; promise: Promise<void> };
    const job = startAccountJob(slot);
    const promise = (async () => {
      try {
        if (existing) {
          await existing.promise.catch(() => {});
          if (destroyed || activeSlot !== slot || !accountJobIsCurrent(job)) return;
        }
        if (refresh) {
          const res = await api.refreshLocalChannels(slot);
          if (destroyed || !accountJobIsCurrent(job)) return;
          if (res.newMessages > 0 && prefs.localChannelsNotify) {
            showToast(`Новые посты в локальных каналах: ${res.newMessages}`);
          }
        }
        const list = await api.listLocalChannels(slot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        const joinedChannels = new Set(dialogs.filter((d) => d.kind === "channel").map((d) => d.id));
        localChannelsUnread = list
          .filter((ch) => !joinedChannels.has(ch.peerId))
          .reduce((sum, ch) => sum + Math.max(0, ch.unreadCount), 0);
      } catch {
        // Optional local channels store: ignore when offline or unstubbed.
      } finally {
        if (syncLocalChannelsInFlight.get(slot) === entry) {
          syncLocalChannelsInFlight.delete(slot);
        }
      }
    })();
    entry = { refresh: refresh || Boolean(existing?.refresh), job, promise };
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
    return startVisibleInterval(() => {
      void syncLocalChannels(true);
    }, mins * 60_000);
  });

  async function confirmPending(revokeForEveryone = false) {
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
        await api.deleteChat(
          dialog.id,
          activeSlot,
          dialog.kind === "user" ? revokeForEveryone : undefined,
        );
        if (destroyed || !accountJobIsCurrent(job)) return;
        dialogs = dialogs.filter((d) => d.id !== dialog.id);
        if (activeId === dialog.id) activeId = null;
      }
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  async function forwardTo(
    target: Dialog,
    dropAuthor = false,
    targetSlot?: string,
    topicId?: number,
    dropCaption = false,
  ) {
    const pending = forwarding;
    forwarding = null;
    if (!pending) return;
    chat?.clearChatSelection();
    const isCross = Boolean(targetSlot && targetSlot !== activeSlot);
    const job = startAccountJob(activeSlot);
    try {
      const result = isCross
        ? await api.crossAccountForward(
            activeSlot,
            pending.from,
            pending.ids,
            targetSlot!,
            target.id,
            dropAuthor,
            topicId,
          )
        : dropCaption
          ? await api.forwardMessages(pending.from, pending.ids, target.id, dropAuthor, activeSlot, topicId, true)
          : await api.forwardMessages(pending.from, pending.ids, target.id, dropAuthor, activeSlot, topicId);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const sent = result.rows;
      const last = sent[sent.length - 1];
      if (!isCross && last) showLatest(last);
      if (result.partialError) {
        showToast(
          `Переслано ${sent.length} из ${sent.length + result.skipped}: ${result.partialError}`,
          "error",
        );
      } else if (result.skipped > 0) {
        showToast(
          `Скопировано ${sent.length} из ${sent.length + result.skipped}: остальное скопировать нельзя`,
        );
      } else if (isCross) {
        showToast(`Переслано на другой аккаунт → «${dialogTitle(target)}»`);
      } else {
        showToast(`Переслано в «${dialogTitle(target)}»`);
      }
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
      text: `Удалить чат «${name}» только у себя или у обоих собеседников?`,
      label: "Удалить у всех",
      secondaryLabel: "Удалить у себя",
    };
  });

  async function markRead(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      await api.markRead(dialog.id, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      onread(dialog.id);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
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
    const seen = message.outgoing || (message.peerId === activeId && document.hasFocus() &&
      (possibleForum === null || activeForum?.mode === "ready" || activeForum?.mode === "ordinary") &&
      (activeForum?.mode !== "ready" || forumTopicId === null || (peer?.topicId ?? GENERAL_TOPIC_ID) === forumTopic?.id));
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
    const msgKey = `${activeSlot}:${message.peerId}:${message.id}`;
    const alreadyCounted = recentUnreadMsgKeys.has(msgKey);
    if (!alreadyCounted) {
      recentUnreadMsgKeys.add(msgKey);
      if (recentUnreadMsgKeys.size > 500) {
        const oldest = recentUnreadMsgKeys.values().next().value;
        if (oldest !== undefined) recentUnreadMsgKeys.delete(oldest);
      }
    }
    const isOlder =
      current !== undefined &&
      (message.date < current.lastDate ||
        (message.date === current.lastDate && message.id < current.lastId));
    if (isOlder) {
      if (!seen && !alreadyCounted && current && !message.outgoing) {
        patchIn(ensureList(), message.peerId, { unread: current.unread + 1 });
        listDirty = true;
      }
      return;
    }
    liftIn(ensureList(), {
      ...base,
      lastText: message.text || (message.kind === "text" ? "Сообщение" : (kindLabel(message.kind) ?? "Медиа")),
      lastDate: message.date,
      lastOutgoing: message.outgoing,
      lastId: message.id,
      lastSenderId: message.senderId ?? undefined,
      lastReplySenderId: undefined,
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
    let nextHiddenPreviews: Map<number, number> | null = null;
    for (const { event } of mine) {
      if (event.type === "ephemeralMessage" || event.type === "ephemeralMessagesDeleted") {
        acceptEphemeralEvent(activeSlot, event);
        continue;
      }
      if (event.type === "blockedPeers") {
        const previous = blockedPeersFor(activeSlot);
        acceptBlockedPeers(activeSlot, event);
        if (previous !== blockedPeersFor(activeSlot)) nextHiddenPreviews = new Map();
        continue;
      }
      const hidden = Boolean(
        event.type === "message" &&
          ((privacy === null && event.hiddenByBlockList) ||
            (privacy?.hideBlockedMessages &&
              (event.hiddenByBlockList || hiddenByBlockList(event.message, blockedPeersFor(activeSlot), false)))),
      );
      handleEvent(event, readList, ensureList, chatEvents, hidden);
      if (hidden && event.type === "message" &&
          readList().find((row) => row.id === event.message.peerId)?.lastId === event.message.id) {
        nextHiddenPreviews ??= new Map(hiddenPreviewIds);
        nextHiddenPreviews.set(event.message.peerId, event.message.id);
        if (nextHiddenPreviews.size > 2000) {
          const oldest = nextHiddenPreviews.keys().next().value;
          if (oldest !== undefined) nextHiddenPreviews.delete(oldest);
        }
      }
      updateForumFromEvent(event, hidden);
    }
    if (nextHiddenPreviews) hiddenPreviewIds = nextHiddenPreviews;
    // Publish only when a mutation actually happened (typing/connection
    // or no-op batches leave the list untouched).
    if (list && listDirty) dialogs = list;
    // One chat batch: the open chat rebuilds its message list once, not per event.
    if (chatEvents.length) {
      chat?.receiveBatch(chatEvents);
      splitChat?.receiveBatch(chatEvents);
    }
  }

  function handleEvent(
    event: UiEvent,
    readList: () => Dialog[],
    ensureList: () => Dialog[],
    chatEvents: UiEvent[],
    hiddenByModeration: boolean,
  ) {
    if (event.type === "connection") {
      online = event.online;
      // Whatever happened while offline was missed: start from a fresh list.
      if (event.online) {
        loadPage(true);
        if (privacy?.hideBlockedMessages) void refreshBlockedPeers(activeSlot);
      }
    } else if (event.type === "resyncRequired") {
      // Server reported DifferenceTooLong (#013): reload dialogs and open chat head.
      loadPage(true);
      void loadFolders(me.id, activeSlot);
      chatEvents.push(event);
    } else if (event.type === "unreadMark") {
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog && Boolean(dialog.unreadMark) !== event.unreadMark) {
        listDirty = patchIn(ensureList(), event.peerId, { unreadMark: event.unreadMark }) || listDirty;
      }
    } else if (event.type === "dialogArchived") {
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog && dialog.archived !== event.archived) {
        listDirty = patchIn(ensureList(), event.peerId, { archived: event.archived }) || listDirty;
      }
      patchStoryMeta(event.peerId, { archived: event.archived });
    } else if (event.type === "dialogMuted") {
      const dialog = readList().find((d) => d.id === event.peerId);
      if (dialog && dialog.muted !== event.muted) {
        listDirty = patchIn(ensureList(), event.peerId, { muted: event.muted }) || listDirty;
      }
      patchStoryMeta(event.peerId, { muted: event.muted });
    } else if (event.type === "foldersChanged") {
      void loadFolders(me.id, activeSlot);
    } else if (event.type === "draft") {
      const key = forumDraftKey(activeSlot, event.peerId, event.topicId ?? null);
      // Cancel any pending debounced upload so an older local timer cannot overwrite the server draft.
      cancelCloudDraftTimer(key);
      const isCurrentlyEditing = active?.id === event.peerId && (forumTopic?.id ?? null) === (event.topicId ?? null);
      const trimmed = event.text.trim() ? event.text : "";
      if (!isCurrentlyEditing) {
        const { [key]: _, ...rest } = drafts;
        drafts = trimmed ? { ...rest, [key]: trimmed } : rest;
        try {
          localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
        } catch {
          /* ignore quota */
        }
      }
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
      if (dialog && (dialog.unread !== event.stillUnread || (event.stillUnread === 0 && dialog.unreadMark))) {
        listDirty =
          patchIn(ensureList(), event.peerId, {
            unread: event.stillUnread,
            ...(event.stillUnread === 0 ? { unreadMark: false } : {}),
          }) || listDirty;
      }
      // Same for the open chat's "new messages below" counter.
      chatEvents.push(event);
    } else if (event.type === "typing") {
      ontyping(event.peerId, event.userId, event.action, event.topicId);
      if (prefs.theLookerEnabled && event.userId > 0) {
        if (event.action === "cancel") {
          retractLookerEvent(activeSlot, event.userId, event.peerId);
        } else {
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
      if (target) {
        const next = ensureList();
        const nextServerOrder = event.pinned
          ? next.reduce((min, d) => (d.serverPinned ? Math.min(min, d.serverPinOrder ?? 1) : min), 1) - 1
          : 0;
        const nextEffPinned = event.pinned || (unlimitedPins && (target.localPinOrder ?? 0) > 0);
        const updated: Dialog = {
          ...target,
          serverPinned: event.pinned,
          serverPinOrder: nextServerOrder,
          pinned: nextEffPinned,
        };
        const sorted = nextEffPinned
          ? pinOrder([updated, ...next.filter((d) => d.id !== event.peerId)])
          : insertUnpinnedByDate(next, updated);
        next.splice(0, next.length, ...sorted);
        listDirty = true;
      }
    } else if (event.type === "pinnedDialogs") {
      const next = ensureList();
      const orderMap = new Map(event.order.map((id, i) => [id, i + 1]));
      const updated = next.map((d) => {
        if (d.archived) return d;
        const serverPinned = orderMap.has(d.id);
        const serverPinOrder = orderMap.get(d.id) ?? 0;
        const pinned = serverPinned || (unlimitedPins && (d.localPinOrder ?? 0) > 0);
        if (
          d.serverPinned === serverPinned &&
          (d.serverPinOrder ?? 0) === serverPinOrder &&
          d.pinned === pinned
        ) {
          return d;
        }
        return { ...d, serverPinned, serverPinOrder, pinned };
      });
      const sorted = pinOrder(updated);
      next.splice(0, next.length, ...sorted);
      listDirty = true;
    } else {
      if (event.type === "message") {
        showLatestIn(readList, ensureList, event.message, event);
        if (!event.message.outgoing && !hiddenByModeration) {
          if (event.topicId === undefined) ontyping(event.message.peerId, 0, "cancel");
          ontyping(event.message.peerId, 0, "cancel", event.topicId ?? GENERAL_TOPIC_ID);
          const senderId = event.message.senderId ?? 0;
          if (
            prefs.theLookerEnabled &&
            senderId > 0 &&
            senderId !== me.id &&
            event.message.peerId !== senderId
          ) {
            const chatRow = readList().find((d) => d.id === event.message.peerId);
            const title = chatRow ? dialogTitle(chatRow) : sanitizeDisplayLabel(event.peer.title);
            if (title) {
              recordLookerEvent(activeSlot, senderId, {
                peerId: event.message.peerId,
                chatTitle: title,
                action: "message",
                at: event.message.date * 1000,
              });
            }
          }
          if (prefs.autoArchiveEnabled && Date.now() >= (autoArchiveFloodUntilBySlot.get(activeSlot) ?? 0)) {
            const candidate = readList().find((d) => d.id === event.message.peerId);
            if (candidate && evaluateAutoArchive([candidate], prefs).length > 0) {
              void runAutoArchiveNow(false);
            }
          }
          if (
            prefs.autoSaveTtlDownloads &&
            effectivePrivacy(privacy, activeSlot)?.saveTtl &&
            event.message.ephemeral &&
            !event.message.deleted
          ) {
            const ttlKey = `${activeSlot}:${event.message.peerId}:${event.message.id}`;
            if (!savedTtlKeys.has(ttlKey)) {
              if (savedTtlKeys.size >= 256) {
                const oldest = savedTtlKeys.values().next().value;
                if (oldest !== undefined) savedTtlKeys.delete(oldest);
              }
              savedTtlKeys.add(ttlKey);
              const ttlSlot = activeSlot;
              void api
                .saveTtlToDownloads(event.message.peerId, event.message.id, ttlSlot)
                .then(() => {
                  if (!destroyed && activeSlot === ttlSlot) {
                    showToast("View-Once сохранён в Downloads/project_alpha/View Once", "ok");
                  }
                })
                .catch(() => {
                  savedTtlKeys.delete(ttlKey);
                });
            }
          }
          const viewingThisMessage =
            document.hasFocus() &&
            event.message.peerId === activeId &&
            (forumTopicId === null || forumTopicId === (event.topicId ?? null));
          if (!event.silent && !hiddenByModeration && prefs.customNotifySound !== "default" && prefs.customNotifySound !== "mute") {
            const ageSec = Math.abs(Date.now() / 1000 - event.message.date);
            if (ageSec <= 120) {
              const chatRow = readList().find((d) => d.id === event.message.peerId);
              const isMuted = chatRow ? chatRow.muted : event.message.peerId < 0;
              if (!isMuted && !viewingThisMessage) {
                playCustomNotifySound(prefs.customNotifySound);
              }
            }
          }
          if (!event.silent && !hiddenByModeration && prefs.keywordRadarEnabled && event.message.text) {
            const compiled = getCompiledKeywordRadar(
              prefs.keywordRadarWords,
              prefs.keywordRadarAutoSelf ? me.name : "",
              prefs.keywordRadarAutoSelf ? me.username : "",
            );
            const matched = matchKeywordRadar(event.message.text, compiled);
            if (matched) {
              const chatRow = readList().find((d) => d.id === event.message.peerId);
              const title = chatRow ? dialogTitle(chatRow) : sanitizeDisplayLabel(event.peer.title) || "Чат";
              if (!viewingThisMessage) {
                const isMuted = chatRow ? chatRow.muted : event.message.peerId < 0;
                const isSpoilerChat = Boolean(
                  effectivePrivacy(privacy, activeSlot)?.spoilerChatIds?.includes(event.message.peerId),
                );
                const baseTitle = isSpoilerChat ? `Радар · ${title}` : `Радар (${matched}) · ${title}`;
                const baseBody = isSpoilerChat ? "Новое сообщение" : stripZalgo(event.message.text);
                if (pluginEngine.hasNotificationHooks) {
                  const eventSlot = activeSlot;
                  const eventPeerId = event.message.peerId;
                  void pluginEngine
                    .runNotification({
                      peerId: eventPeerId,
                      title: baseTitle,
                      body: baseBody,
                      muted: isMuted,
                      slot: eventSlot,
                    })
                    .then((res) => {
                      if (destroyed || activeSlot !== eventSlot || res.suppress) return;
                      if (eventPeerId === activeId && document.hasFocus()) return;
                      // Re-check spoiler-chat status right before notifying in case the user marked it while hooks ran.
                      const spoilerNow =
                        isSpoilerChat ||
                        Boolean(effectivePrivacy(privacy, eventSlot)?.spoilerChatIds?.includes(eventPeerId));
                      const maskedTitle = `Радар · ${title}`;
                      const maskedBody = "Новое сообщение";
                      const finalTitle = spoilerNow ? maskedTitle : (res.title ?? baseTitle);
                      const finalBody = spoilerNow ? maskedBody : (res.body ?? baseBody);
                      showToast(finalTitle, "ok", 3500);
                      if (isMuted && prefs.keywordRadarBreakMute) {
                        void api.showLocalNotification(finalTitle, finalBody);
                      }
                    })
                    .catch(() => {
                      if (!destroyed && activeSlot === eventSlot) {
                        const spoilerNow =
                          isSpoilerChat ||
                          Boolean(effectivePrivacy(privacy, eventSlot)?.spoilerChatIds?.includes(eventPeerId));
                        const finalTitle = spoilerNow ? `Радар · ${title}` : baseTitle;
                        const finalBody = spoilerNow ? "Новое сообщение" : baseBody;
                        showToast(finalTitle, "ok", 3500);
                        if (isMuted && prefs.keywordRadarBreakMute) {
                          void api.showLocalNotification(finalTitle, finalBody);
                        }
                      }
                    });
                } else {
                  showToast(baseTitle, "ok", 3500);
                  if (isMuted && prefs.keywordRadarBreakMute) {
                    void api.showLocalNotification(baseTitle, baseBody);
                  }
                }
              }
            }
          }
        }
      }
      chatEvents.push(event);
    }
  }

  function closeOverlays() {
    drawer = false;
    cancelDrawerHold();
    settings = false;
    saver = false;
    closeHiddenUnlockModal();
    folderManagerOpen = false;
    groupMentionsOpen = false;
    cleanerOpen = false;
    cleanerPeerId = null;
    localChannelsOpen = false;
    mirrorOpen = false;
    pluginsOpen = false;
    channelFeedOpen = false;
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
    if (securityCurtain) {
      if (event.key === "Tab" || event.key === "Escape" || event.ctrlKey || event.metaKey || event.altKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (appLocked) {
      const targetEl = event.target instanceof Element ? event.target : null;
      const inLock = Boolean(targetEl?.closest(".lock-overlay"));
      const keyLower = event.key.toLowerCase();
      const allowedEditChord =
        inLock &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (keyLower === "a" || keyLower === "c" || keyLower === "v" || keyLower === "x" || keyLower === "z");
      if (event.key === "Tab") {
        const lockEl = document.querySelector(".lock-overlay") as HTMLElement | null;
        if (lockEl) {
          trapFocusInContainer(event, lockEl);
        } else {
          event.preventDefault();
        }
        event.stopImmediatePropagation();
        return;
      }
      const isAltGraph =
        event.getModifierState?.("AltGraph") ||
        (event.ctrlKey && event.altKey && event.key.length === 1);
      if (
        !inLock ||
        event.key === "Escape" ||
        (!isAltGraph && (event.ctrlKey || event.metaKey || event.altKey) && !allowedEditChord)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      return;
    }
    if (hiddenUnlockOpen) {
      if (event.key === "Escape" && !event.repeat) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeHiddenUnlockModal();
        return;
      }
      if (event.key === "Tab" && hiddenPinCardEl) {
        trapFocusInContainer(event, hiddenPinCardEl);
        event.stopImmediatePropagation();
        return;
      }
      return;
    }
    if (
      passcodeState.enabled &&
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.code === "KeyL"
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      appLocked = true;
      return;
    }
    // Ctrl+Shift+P (Cmd on macOS): toggle Streamer / Privacy Mode immediately.
    if (
      (event.ctrlKey || event.metaKey) &&
      event.shiftKey &&
      !event.altKey &&
      !event.repeat &&
      event.code === "KeyP"
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleStreamerMode();
      return;
    }
    // PluginDlpModal owns Escape and navigation shortcuts while a DLP prompt is active.
    if (activeDlpPrompt) return;
    // Ctrl+/ or Ctrl+Shift+K (Cmd on macOS): toggle Quick Switcher spotlight.
    // Never bind plain Ctrl+K without Shift — Chat.svelte owns Ctrl+K for Insert Link.
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.repeat &&
      (event.code === "Slash" || event.key === "/" || (event.shiftKey && event.code === "KeyK"))
    ) {
      if (
        !quickSwitcherOpen &&
        (confirmLogout || overlayAboveDrawerOpen() || (modalOpen() && !drawer))
      ) return;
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
      // A modal owns the keyboard: switching chats underneath would strand it.
      if (modalOpen()) return;
      event.preventDefault();
      stepDialog(event.shiftKey ? -1 : 1);
      return;
    }
    // Alt+ArrowUp / Alt+ArrowDown: step through visible dialogs.
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      /^[1-9]$/.test(event.key)
    ) {
      if (modalOpen()) return;
      const idx = Number.parseInt(event.key, 10) - 1;
      const target = prefs.quickChatsBarEnabled ? quickChatDialogs[idx] : undefined;
      if (target) {
        event.preventDefault();
        event.stopImmediatePropagation();
        open(target);
        return;
      }
    }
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
      pluginsOpen ||
      channelFeedOpen ||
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
    const hadActive = activeId !== null;
    activeId = null;
    // Otherwise the chat's row keeps its keyboard-focus outline.
    if (hadActive && document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }

  async function signOut() {
    // Route through the same path as the drawer logout: purge the account's
    // drafts, invalidate its jobs, reset the lists and reconcile to whatever
    // the backend picks next. The legacy sign_out left a stale view bound to
    // the old slot while slot-less commands went to the new active account.
    const targetSlot = activeSlot;
    if (!accounts.length) await loadAccounts();
    const account =
      accounts.find((a) => a.slot === targetSlot) ?? ({ slot: targetSlot } as AccountInfo);
    await logoutAccount(account);
  }

  let switchingAccount = false;

  /** Switching replaces every list and the profile, so the app starts over. */
  async function switchAccount(account: AccountInfo) {
    if (switchingAccount) return;
    if (account.slot === activeSlot) {
      drawer = false;
      return;
    }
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
      // Flush any live events from the old account that arrived while `accountsSwitch` was awaiting.
      resetForAccountChange();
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
      void loadFolders(me.id, activeSlot);
      showToast(describeError(err), "error");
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
      showToast(describeError(err), "error");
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
    if (switchingAccount) {
      showToast("Подождите завершения текущей операции с аккаунтом", "info");
      return;
    }
    switchingAccount = true;
    const isActive = account.slot === activeSlot;
    if (isActive) {
      activateAccount("");
    }
    let backendCommitted = false;
    try {
      const next = await api.accountsLogout(account.slot);
      backendCommitted = true;
      // The logged-out account's drafts must not survive logout, but a local
      // WebView cleanup error or stall must never roll back a committed logout
      // or deadlock `switchingAccount`.
      try {
        let timer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          clearSlotWebViewData(account.slot).finally(() => {
            if (timer !== null) clearTimeout(timer);
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2500);
          }),
        ]);
      } catch (cleanupErr) {
        console.warn("clearSlotWebViewData failed after logout:", cleanupErr);
      }
      if (destroyed) return;
      if (isActive) {
        // The active account is gone: invalidate its jobs before showing
        // whatever the backend picked next (or leaving the ready view).
        const nextSlot = next.stage === "ready" ? String(next.me.id) : "";
        activateAccount(nextSlot);
        if (next.stage === "ready") activeSlot = nextSlot;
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
      if (!backendCommitted && isActive && !destroyed) {
        activateAccount(activeSlot);
      }
      showToast(describeError(err), "error");
    } finally {
      switchingAccount = false;
    }
  }

  // The list may be stale (unread badges, online dots): refresh on open.
  $effect(() => {
    if (drawer) loadAccounts();
  });

  start();
</script>

<svelte:window onkeydowncapture={onescape} onmouseup={onMouseHistoryNav} bind:innerWidth={winW} />

<div
  class="layout"
  class:floating
  class:resizing
  class:morphing
  class:compact-mode={compact}
  use:holdDescriptionScope
  inert={appLocked || securityCurtain}
  aria-hidden={appLocked || securityCurtain ? "true" : undefined}
  style:--pill-dock-h={prefs.showPillStack && pillDockH > 0 ? `${pillDockH + 20}px` : "0px"}
  style:grid-template-columns="{forumSidebarOpen && activeForum?.mode === 'ready' ? forumSidebarW : sidebarW}px 1fr{dockId !== null ? ` ${DOCK_W}px` : ''}"
>
  <aside class="glass-panel-static">
    {#if active && activeForum?.mode === "ready" && forumSidebarOpen && ForumSidebarLazy.current}
      {@const ForumSidebar = ForumSidebarLazy.current}
      <ForumSidebar
        topics={activeForum.topics}
        activeTopicId={forumTopicId}
        title={dialogTitle(active)}
        slot={activeSlot}
        showPreviews={Boolean(privacy && !privacy.hideBlockedMessages)}
        loading={activeForum.paging}
        hasMore={activeForum.next !== null}
        error={activeForum.error}
        onselect={selectForumTopic}
        onnext={loadMoreForumTopics}
        onback={() => (forumSidebarOpen = false)}
      />
    {:else}
    {#key activeSlot}
    <DialogList
      bind:showArchive
      bind:folderId
      bind:visibleDialogs
      {compact}
      {morphing}
      dialogs={displayDialogs}
      {unlimitedPins}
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
      onopennetwork={() => openOverlay("settings", "memory")}
      onopen={open}
      onopensplit={openSplitChat}
      {quickChatIds}
      ontogglequickchat={toggleQuickChat}
      onend={() => loadPage(false)}
      onmenu={() => openOverlay("drawer")}
      updateBadge={updater.hasBadge}
      updateBadgeLabel={updater.state.kind === "downloading"
        ? "Меню — загружается обновление"
        : updater.state.kind === "ready_to_install"
          ? "Меню — обновление готово к установке"
          : updater.state.kind === "available"
            ? "Меню — доступно обновление"
            : "Меню"}
      onmarkread={markRead}
      oninfo={(dialog) => ((infoId = dialog.id), (infoProfile = false))}
      onpin={togglePin}
      onpinfolder={toggleFolderPin}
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
      {privacy}
      {securityStatus}
      onquickToggleGhost={() => void quickToggleGhostForActive()}
      ontoggleSpoilerChat={(pid, en) => void handleToggleSpoilerChat(pid, en)}
      onheaderHoldUnlock={() => void handleHeaderHoldUnlock()}
      stories={normalizedStories}
      onopenstory={(pid, scope = "main") => {
        activeStoryScope = scope;
        activeStoryPeerId = pid;
        void StoriesViewerModalLazy.load().then((mod) => {
          if (!mod && activeStoryPeerId === pid) {
            activeStoryPeerId = null;
            showToast("Не удалось загрузить просмотр Stories", "error");
          }
        });
      }}
    />
    {/key}
    <!-- A focusable separator is a WAI-ARIA "window splitter" widget. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      class="grip"
      role="separator"
      aria-orientation="vertical"
      aria-label="Ширина списка чатов"
      title="Двойной клик — сбросить ширину"
      aria-valuenow={sidebarW}
      aria-valuemin={COMPACT_W}
      aria-valuemax={effectiveMaxSidebarW}
      tabindex="0"
      onpointerdown={dragStart}
      onpointermove={dragMove}
      onpointerup={dragEnd}
      onpointercancel={dragEnd}
      ondblclick={resetWidth}
      onkeydown={handleKey}
    ></div>
    {/if}
  </aside>
  <section>
    {#if prefs.quickChatsBarEnabled && quickChatDialogs.length > 0}
      <QuickChatsDock
        dialogs={quickChatDialogs}
        {activeId}
        splitId={splitVisible ? splitDialog?.id ?? null : null}
        slot={activeSlot}
        showNames={prefs.quickChatsBarShowNames}
        onopen={open}
        onopensplit={openSplitChat}
        onremove={removeQuickChat}
        onreorder={reorderQuickChats}
      />
    {/if}
    <div class="stage-panes">
    <div class="primary-pane">
    {#if active}
      {#if possibleForum !== null && (!activeForum || activeForum.mode === "loading" || activeForum.mode === "error")}
        <div class="forum-discovery">
          {#if activeForum?.mode === "error"}
            <p role="alert">{activeForum.error}</p>
            <button type="button" onclick={() => (forumRetry += 1)}>Повторить</button>
            <button type="button" onclick={() => { if (activeForum) forum = { ...activeForum, mode: "ordinary" }; }}>Все сообщения</button>
          {:else}
            <p role="status">Загрузка чата…</p>
          {/if}
        </div>
      {:else if activeForum?.mode === "ready" && forumTopicId !== null && !forumTopic}
        <div class="forum-discovery">
          <p>Нет доступных тем</p>
          <button type="button" onclick={() => (forumSidebarOpen = true)}>Темы форума</button>
        </div>
      {:else}
      {#key `${activeSlot}:${active.id}:${forumTopic?.id ?? "all"}:${chatEpoch}`}
        {@const mountedSlot = activeSlot}
        {@const mountedPeer = active.id}
        {@const mountedTopic = forumTopic?.id ?? null}
        <Chat
          bind:this={chat}
          dialog={forumTopic ? { ...active, readOutbox: forumTopic.readOutboxMaxId } : active}
          {forumTopic}
          onforum={activeForum?.mode === "ready" ? () => (forumSidebarOpen = !forumSidebarOpen) : undefined}
          onforumresult={activeForum?.mode === "ready" ? openForumSearchHit : undefined}
          onforumread={forumRead}
          slot={activeSlot}
          appSettings={privacy}
          onsettingsUpdated={(next) => (privacy = next)}
          selfName={me.name}
          selfUsername={me.username}
          {mentionLookup}
          {now}
          typing={forumTopic
            ? topicTyping[`${active.id}:${forumTopic.id}`] ?? (forumTopic.id === GENERAL_TOPIC_ID ? typing[active.id] : null) ?? null
            : typing[active.id] ?? null}
          {otherUnreadCount}
          onnextunread={openNextUnread}
          {onread}
          {onsent}
          oninfo={toggleInfo}
          onclean={() => {
            cleanerPeerId = active.id;
            cleanerOpen = true;
          }}
          onforward={(ids, dropAuthor) => {
            if (accounts.length === 0) void loadAccounts();
            forwarding = { from: active.id, ids, dropAuthor };
          }}
          onopensettings={(tab) => {
            closeOverlays();
            settingsInitialTab = tab;
            settings = true;
          }}
          onopenchat={openChat}
          initialDraft={drafts[forumDraftKey(activeSlot, active.id, forumTopic?.id ?? null)] ?? ""}
          {jumpTo}
          onjumped={() => (jumpTo = null)}
          ondraft={(text, update) =>
            // The immutable payload names the chat that produced the text.
            // The mutable chatSlot/chatPeer already point at the NEXT chat
            // when a fast switch flushes this one's draft on unmount.
            saveDraft(update?.slot ?? mountedSlot, update?.peerId ?? mountedPeer, update?.text ?? text, update?.topicId ?? mountedTopic)}
        />
      {/key}
      {/if}
    {:else}
      {#if visualTransition.prevChatBg}
        {#key visualTransition.seq}
          <div class="atm-crossfade" style:background={visualTransition.prevChatBg} aria-hidden="true"></div>
        {/key}
      {/if}
      <div class="empty-stage">
        <div class="empty-card glass-panel-static">
          <Logo size={48} />
          <h2 class="empty-title streamer-mask">Привет, {sanitizeDisplayLabel(me.name)}</h2>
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
    {#if infoId !== null && !wide && InfoPanelLazy.current}
      {@const InfoPanel = InfoPanelLazy.current}
      {@const targetInfoId = infoId}
      <InfoPanel
        peerId={targetInfoId}
        slot={activeSlot}
        {now}
        profile={infoProfile}
        onclose={() => (infoId = null)}
        onmuted={(muted) => {
          patch(targetInfoId, { muted });
          patchStoryMeta(targetInfoId, { muted });
        }}
        onopenchat={openChat}
      />
    {/if}
    </div>
    {#if splitVisible && splitDialog}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="split-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label="Ширина второго чата"
        aria-valuenow={effectiveSplitW}
        aria-valuemin={MIN_CHAT_W}
        aria-valuemax={maxSplitW}
        tabindex="0"
        onpointerdown={splitDragStart}
        onpointermove={splitDragMove}
        onpointerup={splitDragEnd}
        onpointercancel={splitDragEnd}
        onkeydown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            splitWidth = Math.min(maxSplitW, effectiveSplitW + 24);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            splitWidth = Math.max(MIN_CHAT_W, effectiveSplitW - 24);
          } else if (e.key === "Home") {
            e.preventDefault();
            splitWidth = MIN_CHAT_W;
          } else if (e.key === "End") {
            e.preventDefault();
            splitWidth = maxSplitW;
          }
        }}
      ></div>
      <div class="split-pane" style:width="{effectiveSplitW}px" data-testid="split-chat-pane">
        <div class="split-pane-bar">
          <span class="split-pane-label streamer-mask">
            <Icon name="layers" size={13} />
            <span>{sanitizeDisplayLabel(splitDialog.title)}</span>
          </span>
          <div class="split-pane-actions">
            <button
              type="button"
              class="split-pane-btn"
              title="Поменять чаты местами"
              aria-label="Поменять чаты местами"
              onclick={swapSplitChat}
            >
              <Icon name="refresh" size={13} />
            </button>
            <button
              type="button"
              class="split-pane-btn"
              title="Закрыть второй чат"
              aria-label="Закрыть второй чат"
              onclick={() => (splitPeerId = null)}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        </div>
        <div class="split-pane-body">
          {#key `split:${activeSlot}:${splitDialog.id}:${chatEpoch}`}
            {@const mountedSlot = activeSlot}
            {@const mountedPeer = splitDialog.id}
            <Chat
              bind:this={splitChat}
              dialog={splitDialog}
              slot={activeSlot}
              appSettings={privacy}
              onsettingsUpdated={(next) => (privacy = next)}
              selfName={me.name}
              selfUsername={me.username}
              {mentionLookup}
              {now}
              typing={typing[splitDialog.id] ?? null}
              {otherUnreadCount}
              onnextunread={openNextUnread}
              {onread}
              {onsent}
              oninfo={() => ((infoId = splitDialog.id), (infoProfile = false))}
              onclean={() => {
                cleanerPeerId = splitDialog.id;
                cleanerOpen = true;
              }}
              onforward={(ids, dropAuthor) => {
                if (accounts.length === 0) void loadAccounts();
                forwarding = { from: splitDialog.id, ids, dropAuthor };
              }}
              onopensettings={(tab) => {
                closeOverlays();
                settingsInitialTab = tab;
                settings = true;
              }}
              onopenchat={openChat}
              initialDraft={drafts[forumDraftKey(activeSlot, splitDialog.id, null)] ?? ""}
              jumpTo={null}
              onjumped={() => {}}
              ondraft={(text, update) =>
                saveDraft(update?.slot ?? mountedSlot, update?.peerId ?? mountedPeer, update?.text ?? text, update?.topicId ?? null)}
            />
          {/key}
        </div>
      </div>
    {/if}
    </div>
  </section>
  {#if dockId !== null && InfoPanelLazy.current}
    {@const InfoPanel = InfoPanelLazy.current}
    {@const targetDockId = dockId}
    <div class="dock glass-panel-static">
      {#key dockId}
        <InfoPanel
          peerId={targetDockId}
          slot={activeSlot}
          {now}
          profile={infoId !== null && infoProfile}
          docked
          onclose={closeDock}
          onmuted={(muted) => {
            patch(targetDockId, { muted });
            patchStoryMeta(targetDockId, { muted });
          }}
          onopenchat={openChat}
        />
      {/key}
    </div>
  {/if}
</div>

<div
  class="app-overlays-root"
  use:holdDescriptionScope
  inert={appLocked || securityCurtain}
  aria-hidden={appLocked || securityCurtain ? "true" : undefined}
>
{#if pendingDelete && pendingTexts}
  <Confirm
    title={pendingTexts.title}
    text={pendingTexts.text}
    confirmLabel={pendingTexts.label}
    secondaryConfirmLabel={pendingTexts.secondaryLabel ?? ""}
    onconfirm={() => confirmPending(true)}
    onsecondaryconfirm={pendingTexts.secondaryLabel ? () => confirmPending(false) : undefined}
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

{#if forwarding && ForwardPickerLazy.current}
  {@const ForwardPicker = ForwardPickerLazy.current}
  <ForwardPicker
    {dialogs}
    {accounts}
    {activeSlot}
    initialDropAuthor={Boolean(forwarding.dropAuthor)}
    onpick={forwardTo}
    onclose={() => (forwarding = null)}
  />
{/if}

<Toast />
<CurrencyPopover />

{#if isStreamerActive()}
  <button
    type="button"
    class="streamer-pill glass-surface"
    title="Режим стримера активен — нажмите или Ctrl+Shift+P, чтобы выключить"
    onclick={() => toggleStreamerMode(false)}
    use:liquidGlass={{ radius: 999, tier: "capsule" }}
    use:squish
  >
    <Icon name="eye-off" size={13} />
    Режим стримера
  </button>
{/if}

{#if activeStoryPeerId !== null && StoriesViewerModalLazy.current}
  {@const StoriesViewerModal = StoriesViewerModalLazy.current}
  <StoriesViewerModal
    groups={viewerStoryGroups}
    initialPeerId={activeStoryPeerId}
    slot={activeSlot}
    ghostStories={privacy?.ghostStories ?? false}
    warnWithoutGhost={prefs.warnStoryWithoutGhost}
    onclose={() => (activeStoryPeerId = null)}
    onread={(pid, maxId) => {
      storiesGroups = storiesGroups.map((g) => {
        if (g.peerId !== pid) return g;
        const nextMaxRead = Math.max(g.maxReadId, maxId);
        return {
          ...g,
          maxReadId: nextMaxRead,
          unreadCount: g.items.filter((s) => s.id > nextMaxRead && !s.out).length,
        };
      });
    }}
  />
{/if}

{#if ownQrOpen && me.username && QrProfileModalLazy.current}
  {@const QrProfileModal = QrProfileModalLazy.current}
  <QrProfileModal
    username={me.username}
    displayTitle={me.name}
    onclose={() => (ownQrOpen = false)}
  />
{/if}

{#if prefs.showPillStack}
  <div class="pill-stack-dock" bind:clientHeight={pillDockH}>
    <PillStack {privacy} slot={activeSlot} onopenplugins={() => (pluginsOpen = true)} />
  </div>
{/if}

{#if drawer}
  <div class="backdrop" onclick={closeOverlays} role="presentation"></div>
  <nav class="drawer glass-panel-static" aria-label="Меню">
    <div class="profile-head">
      <div class="profile streamer-mask">
        <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={52} slot={activeSlot} />
        <div class="drawer-name-row">
          <span class="name">{sanitizeDisplayLabel(me.name)}</span>
          {#if Number.isSafeInteger(me.id) && me.id > 0}
            <button
              type="button"
              class="drawer-id-pill"
              title="Нажмите, чтобы скопировать ID"
              aria-label={`Скопировать ID ${me.id}`}
              onclick={(e) => void copyDrawerId(e)}
            >{me.id}</button>
          {/if}
          {#if me.username}
            <button
              type="button"
              class="drawer-id-pill"
              title="QR-код профиля"
              aria-label="QR-код профиля"
              onclick={() => {
                ownQrOpen = true;
                void QrProfileModalLazy.load().then((mod) => {
                  if (!mod && ownQrOpen) {
                    ownQrOpen = false;
                    showToast("Не удалось загрузить QR-окно", "error");
                  }
                });
              }}
            >QR</button>
          {/if}
        </div>
        {#if me.phone}
          {@const drawerNeedsReveal = needsPhoneReveal(prefs.hidePhoneMode, drawerPhoneRevealed)}
          <button
            type="button"
            class="drawer-phone-btn"
            class:blurred={isPhoneBlurred(prefs.hidePhoneMode, drawerPhoneRevealed)}
            title={drawerNeedsReveal ? "Нажмите, чтобы показать номер" : "Нажмите, чтобы скопировать номер"}
            aria-label={drawerNeedsReveal ? "Показать номер телефона" : "Скопировать номер телефона"}
            onclick={(e) => void copyDrawerPhone(e)}
          >{formatMaskedPhone(me.phone, prefs.hidePhoneMode, drawerPhoneRevealed)}</button>
        {/if}
      </div>
      <button
        type="button"
        class="theme-pill"
        role="switch"
        aria-checked={theme === "dark"}
        aria-label="Ночной режим"
        title="Ночной режим"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onclick={toggleTheme}
      >
        <ThemeGlyph {theme} />
        <span class="theme-label">{THEME_LABEL[theme]}</span>
      </button>
    </div>

    <div class="accounts" role="group" aria-label="Аккаунты">
      <div class="accounts-list">
        {#each accounts as account (account.slot)}
          {@const accLabel = accountDisplayLabel(account)}
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <div
            class="account"
            class:active={account.slot === activeSlot}
            class:offline={!account.online}
            role="button"
            tabindex="0"
            title={accLabel}
            use:squish={{ dragPull: true, scale: 0.96 }}
            onclick={() => switchAccount(account)}
            onkeydown={(event) => {
              if (event.target instanceof Element && event.target.closest("button")) return;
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
            <Avatar peerId={account.userId} photoId={account.photoId} title={accLabel} size={32} slot={account.slot} />
            {#if account.unread > 0}
              <span class="account-unread">{account.unread > 999 ? "999+" : account.unread}</span>
            {/if}
            {#if account.slot === activeSlot}
              <span class="account-dot" aria-label="Активный аккаунт"></span>
            {/if}
            <!-- Always reachable «Выйти» button alongside the context menu. -->
            <button
              type="button"
              class="account-leave"
              aria-label="Выйти из аккаунта"
              title={`Выйти из аккаунта: ${accLabel}`}
              onpointerdown={(event) => event.stopPropagation()}
              onclick={(event) => {
                event.stopPropagation();
                askLogout(account);
              }}><Icon name="close" size={13} tone="solid" /></button
            >
            <span class="account-name streamer-mask">{accLabel}</span>
          </div>
        {/each}
        <button
          type="button"
          class="add-account"
          use:squish={{ dragPull: true, scale: 0.96 }}
          aria-label="Добавить аккаунт"
          title="Добавить аккаунт"
          onclick={addAccount}
        >
          <span class="add-ico"><Icon name="plus" size={15} strokeWidth={2.1} /></span>
          <span class="add-account-label">Добавить</span>
        </button>
      </div>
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
        class="drawer-nav-item drawer-more-toggle"
        aria-expanded={drawerMoreOpen}
        aria-controls="drawer-more-group"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={(e) => {
          drawerMoreOpen = !drawerMoreOpen;
          hoverNavItem(e.currentTarget);
        }}
      >
        <Icon name="more" size={18} strokeWidth={2.8} class="menu-ico" tone="solid" />
        <span>Ещё</span>
        {#if pluginEngine.activeCount > 0 && !pluginEngine.safeMode}
          <span class="drawer-more-badge">{pluginEngine.activeCount}</span>
        {/if}
        <span class="drawer-more-chevron" class:open={drawerMoreOpen} aria-hidden="true"></span>
      </button>
      {#if drawerMoreOpen}
      <div id="drawer-more-group" class="drawer-more-group" role="group" aria-label="Дополнительные разделы">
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
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          closeOverlays();
          channelFeedOpen = true;
        }}
      >
        <Icon name="layers" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Лента каналов</span>
      </button>
      <button
        type="button"
        class="drawer-nav-item"
        use:squish={{ dragPull: true, scale: 0.95 }}
        onpointerenter={(e) => hoverNavItem(e.currentTarget)}
        onfocusin={(e) => hoverNavItem(e.currentTarget)}
        onclick={() => {
          closeOverlays();
          pluginsOpen = true;
        }}
      >
        <Icon name="puzzle" size={18} strokeWidth={1.8} class="menu-ico" />
        <span>Плагины{#if pluginEngine.activeCount > 0 && !pluginEngine.safeMode} ({pluginEngine.activeCount}){/if}</span>
      </button>
      {#if passcodeState.enabled}
        <button
          type="button"
          class="drawer-nav-item"
          use:squish={{ dragPull: true, scale: 0.95 }}
          onpointerenter={(e) => hoverNavItem(e.currentTarget)}
          onfocusin={(e) => hoverNavItem(e.currentTarget)}
          onclick={() => {
            closeOverlays();
            appLocked = true;
          }}
        >
          <Icon name="shield" size={18} strokeWidth={1.8} class="menu-ico" />
          <span>Заблокировать</span>
        </button>
      {/if}
      {#each pluginEngine.getMenuItems("drawer") as pItem (`${pItem.pluginId}:${pItem.id}`)}
        <button
          type="button"
          class="drawer-nav-item"
          use:squish={{ dragPull: true, scale: 0.95 }}
          onpointerenter={(e) => hoverNavItem(e.currentTarget)}
          onfocusin={(e) => hoverNavItem(e.currentTarget)}
          onclick={async () => {
            const targetSlot = activeSlot;
            closeOverlays();
            try {
              const res = await pluginEngine.invokeMenuItem(pItem.pluginId, pItem.id, { slot: targetSlot });
              if (destroyed || appLocked || activeSlot !== targetSlot) return;
              let copied = true;
              if (res?.copyText) {
                try {
                  await navigator.clipboard.writeText(res.copyText);
                } catch {
                  copied = false;
                  showToast("Не удалось скопировать в буфер обмена", "error");
                }
              }
              if (res?.toast && copied) showToast(res.toast);
            } catch (err) {
              if (!destroyed && !appLocked && activeSlot === targetSlot) {
                showToast(describeError(err), "error");
              }
            }
          }}
        >
          <Icon name="sparkle" size={18} strokeWidth={1.8} class="menu-ico" />
          <span>{pItem.label}</span>
        </button>
      {/each}
      </div>
      {/if}
    </div>

    <div class="drawer-footer">
      <SidebarUpdateCard
        state={updater.state}
        motion={prefs.highQuality && isProgressMotionAllowed()}
        hasConsumedCompletion={(token) => updater.hasConsumedCompletion(token)}
        onCompletionConsumed={(token) => updater.markCompletionConsumed(token)}
        onDownload={() => void updater.startDownload(true)}
        onCancel={() => void updater.cancelDownload()}
        onSkip={() => updater.skipCurrentUpdate()}
        onInstall={() => void updater.installNow()}
        onRetry={() => void updater.retry()}
        onOpenWhatsNew={(ver, notes) => {
          whatsNewIsInstalled = false;
          whatsNewRelease = buildPreviewChangelogEntry(ver, notes);
        }}
      />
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
      <button
        type="button"
        class="version dim"
        data-skip-hold-desc="true"
        onpointerdown={startDrawerHold}
        onpointerup={cancelDrawerHold}
        onpointerleave={cancelDrawerHold}
        onpointercancel={cancelDrawerHold}
        onclick={(event) => {
          const held = drawerHoldFired;
          drawerHoldFired = false;
          if (held && event.detail > 0) return;
          openChangelogFromDrawer();
        }}
        onkeydown={(event) => {
          if (event.shiftKey && event.key === "Enter") {
            event.preventDefault();
            if (!event.repeat) void handleHeaderHoldUnlock();
          }
        }}
        title="Что нового · удерживайте 3 сек или Shift+Enter для скрытых аккаунтов"
      ><Logo size={18} /> project_alpha α {formatDisplayVersion(version)}</button>
    </div>
  </nav>
{/if}

{#if contactsOpen && ContactsLazy.current}
  {@const Contacts = ContactsLazy.current}
  <Contacts {now} slot={activeSlot} onpick={openContact} onclose={() => (contactsOpen = false)} />
{/if}

{#if (settings || saver) && SettingsModalLazy.current}
  {@const SettingsModal = SettingsModalLazy.current}
  <SettingsModal
    mode={saver ? "saver" : "settings"}
    {me}
    accountSlot={activeSlot}
    {accounts}
    initialTab={settingsInitialTab}
    {version}
    {theme}
    ontoggleTheme={toggleTheme}
    onreplayWelcome={onreplayWelcome
      ? () => {
          settings = false;
          saver = false;
          onreplayWelcome();
        }
      : undefined}
    onopenwhatsnew={() => {
      whatsNewIsInstalled = true;
      whatsNewRelease = getBundledChangelog(version);
    }}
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
    onsetDownloadBoost={setDownloadBoost}
    onsetCaptureProtection={setCaptureProtection}
    onpasscodeChanged={(next) => (passcodeState = next)}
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
    onopenPlugins={() => {
      closeOverlays();
      pluginsOpen = true;
    }}
    onrunautoarchive={() => runAutoArchiveNow(true)}
    onrefreshDialogs={() => {
      closeOverlays();
      loadPage(true);
    }}
    oncheckSessionDevice={() => api.currentSessionDevice(activeSlot)}
    {scamRegistryCount}
    {securityStatus}
    onimportScamRegistry={importScamRegistry}
    onclearScamRegistry={clearScamRegistry}
    onprivacyUpdated={(next) => (privacy = next)}
    onsecurityUpdated={async (st, meta) => {
      securityStatus = st;
      const wiped = meta?.wipedSlots ?? [];
      if ((st.hasPin && !st.revealed) || wiped.length > 0) {
        await syncAfterSecurityChange(wiped);
      } else {
        await loadAccounts();
      }
    }}
    onclose={closeOverlays}
  />
{/if}

{#if groupMentionsOpen && GroupMentionsModalLazy.current}
  {@const GroupMentionsModal = GroupMentionsModalLazy.current}
  <GroupMentionsModal onclose={() => (groupMentionsOpen = false)} />
{/if}

{#if cleanerOpen && MessageCleanerModalLazy.current}
  {@const MessageCleanerModal = MessageCleanerModalLazy.current}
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

{#if LocalChannelsModalLazy.current}
  {@const LocalChannelsModal = LocalChannelsModalLazy.current}
  <LocalChannelsModal
    open={localChannelsOpen}
    accountSlot={activeSlot}
    onopenchannel={async (peerId) => {
      const targetSlot = activeSlot;
      localChannelsOpen = false;
      try {
        await api.markLocalChannelRead(peerId, targetSlot);
      } catch (err) {
        if (!destroyed && activeSlot === targetSlot) showToast(describeError(err), "error");
      }
      if (!destroyed && activeSlot === targetSlot) {
        void syncLocalChannels(false);
        void openChat({ id: peerId });
      }
    }}
    onchanged={(total) => (localChannelsUnread = total)}
    onclose={() => (localChannelsOpen = false)}
  />
{/if}

{#if mirrorOpen && MirrorModalLazy.current}
  {@const MirrorModal = MirrorModalLazy.current}
  <MirrorModal
    {dialogs}
    accountSlot={activeSlot}
    onclose={() => (mirrorOpen = false)}
  />
{/if}

{#if whatsNewRelease && WhatsNewModalLazy.current}
  {@const WhatsNewModal = WhatsNewModalLazy.current}
  <WhatsNewModal
    release={whatsNewRelease}
    motion={prefs.highQuality && isProgressMotionAllowed()}
    onPresented={(ver) => {
      if (whatsNewIsInstalled) markVersionSeen(ver);
    }}
    onClose={() => {
      whatsNewRelease = null;
    }}
    onOpenAppearance={() => {
      whatsNewRelease = null;
      openOverlay("settings", "appearance");
    }}
  />
{:else if whatsNewRelease && WhatsNewModalLazy.error}
  <div class="whats-new-err-backdrop" role="dialog" aria-modal="true" aria-label="Ошибка загрузки окна «Что нового»">
    <div class="whats-new-err-card">
      <p>Не удалось загрузить окно «Что нового».</p>
      <div class="whats-new-err-actions">
        <button type="button" onclick={() => void WhatsNewModalLazy.load()}>Повторить</button>
        <button type="button" onclick={() => (whatsNewRelease = null)}>Закрыть</button>
      </div>
    </div>
  </div>
{/if}

{#if quickSwitcherOpen && QuickSwitcherModalLazy.current}
  {@const QuickSwitcherModal = QuickSwitcherModalLazy.current}
  <QuickSwitcherModal
    {dialogs}
    {folders}
    {accounts}
    {activeSlot}
    {theme}
    spoilerChatIds={effectivePrivacy(privacy, activeSlot)?.spoilerChatIds ?? []}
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
    onopensettings={(tab) => {
      quickSwitcherOpen = false;
      openOverlay("settings", (tab as SettingsTab | undefined) ?? "privacy");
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
    onopenplugins={() => {
      quickSwitcherOpen = false;
      pluginsOpen = true;
    }}
    onopenfeed={() => {
      quickSwitcherOpen = false;
      channelFeedOpen = true;
    }}
  />
{/if}

{#if channelFeedOpen && ChannelFeedModalLazy.current}
  {@const ChannelFeedModal = ChannelFeedModalLazy.current}
  <ChannelFeedModal
    accountSlot={activeSlot}
    {dialogs}
    onmarkread={(pid, slot) => {
      if (slot === activeSlot) patch(pid, { unread: 0 });
    }}
    onopenpost={(post: FeedPost) => {
      channelFeedOpen = false;
      openFound({
        message: post.message,
        peer: { kind: "channel", title: post.peerTitle, photoId: post.peerPhotoId },
      });
    }}
    onclose={() => (channelFeedOpen = false)}
  />
{/if}

{#if pluginsOpen && PluginsModalLazy.current}
  {@const PluginsModal = PluginsModalLazy.current}
  <PluginsModal onclose={() => (pluginsOpen = false)} />
{/if}

{#if activeDlpPrompt && PluginDlpModalLazy.current}
  {@const PluginDlpModal = PluginDlpModalLazy.current}
  {#key activeDlpPrompt.id}
    <PluginDlpModal prompt={activeDlpPrompt} onresolve={resolveActiveDlp} />
  {/key}
{/if}

{#if folderManagerOpen && FolderManagerModalLazy.current}
  {@const FolderManagerModal = FolderManagerModalLazy.current}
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
</div>

{#if securityCurtain}
  <div class="security-curtain" role="status" aria-live="polite">
    <div class="hidden-pin-card glass-panel-static">
      <h3>Переключение режима скрытия</h3>
      {#if securityCurtainError}
        <p class="hidden-pin-err" role="alert">{securityCurtainError}</p>
        <div class="hidden-pin-actions">
          <button type="button" onclick={() => void retrySecurityMask()}>Повторить</button>
        </div>
      {:else}
        <p class="dim">Закрытие скрытого профиля…</p>
      {/if}
    </div>
  </div>
{/if}

{#if appLocked}
  <LockScreen
    onunlock={() => (appLocked = false)}
    onpanic={triggerPanicUnlock}
  />
{/if}

{#if hiddenUnlockOpen}
  <div class="hidden-pin-backdrop" onclick={closeHiddenUnlockModal} role="presentation">
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div
      bind:this={hiddenPinCardEl}
      class="hidden-pin-card glass-panel-static"
      role="dialog"
      aria-modal="true"
      aria-labelledby="hidden-pin-title"
      tabindex="-1"
      onclick={(e) => e.stopPropagation()}
    >
      <form style="display:contents" onsubmit={submitHiddenPin}>
        <h3 id="hidden-pin-title">Скрытые аккаунты</h3>
        <p class="dim">Введите Rust PIN для раскрытия скрытых слотов (или Panic PIN).</p>
        <input
          bind:this={hiddenPinInputEl}
          class="os-input"
          type="password"
          aria-label="Rust PIN-код"
          bind:value={hiddenPinDraft}
          placeholder="PIN-код"
        />
        {#if hiddenPinError}
          <p class="hidden-pin-err" role="alert">{hiddenPinError}</p>
        {/if}
        <div class="hidden-pin-actions">
          <button type="button" class="ghost" onclick={closeHiddenUnlockModal}>Отмена</button>
          <button type="submit" disabled={hiddenPinBusy || !hiddenPinDraft.trim()}>
            {hiddenPinBusy ? "…" : "Подтвердить"}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<style>
  .app-overlays-root {
    display: contents;
  }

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

  .pill-stack-dock {
    position: fixed;
    left: 10px;
    bottom: 10px;
    z-index: var(--z-pill-dock, 15);
    pointer-events: none;
  }

  .pill-stack-dock :global(.ps-pill) {
    pointer-events: auto;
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
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge);
  }

  /* Rule of one frame: docked sidebar stays flat with a single hairline divider */
  .layout:not(.floating) aside {
    --surface-shadow: 0 0 transparent;
    background-image: none;
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: 0;
    border-inline-end: 1px solid var(--border);
    border-radius: 0;
  }

  .layout.floating aside > :global(:first-child) {
    border-radius: inherit;
  }

  :global(:root[data-reduced-motion="true"]) .layout,
  :global(:root[data-reduced-motion="true"]) aside,
  :global(:root[data-reduced-motion="true"]) aside::after,
  :global(:root[data-reduced-motion="true"]) section {
    transition: none !important;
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
    right: -6px;
    z-index: 6;
    width: 12px;
    cursor: col-resize;
    touch-action: none;
    background: transparent;
  }

  @media (pointer: coarse) {
    .grip {
      width: 24px;
      right: -12px;
    }

    .layout.floating .grip {
      right: -16px;
    }
  }

  .layout.floating .grip {
    right: -10px;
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
    isolation: isolate;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--chat-bg);
    transition:
      border-radius 280ms cubic-bezier(0.22, 1, 0.36, 1),
      border-color 260ms ease;
  }

  .stage-panes {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    position: relative;
    overflow: hidden;
  }

  .primary-pane {
    flex: 1;
    min-width: 0;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }

  .split-grip {
    flex-shrink: 0;
    width: 6px;
    cursor: col-resize;
    position: relative;
    background: transparent;
    z-index: 5;
  }

  .split-grip::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 2px;
    width: 1px;
    background: var(--contour-edge, var(--border));
    transition: width 120ms ease, background-color 120ms ease;
  }

  .split-grip:hover::after,
  .split-grip:focus-visible::after {
    width: 3px;
    left: 1px;
    background: var(--accent);
  }

  .split-pane {
    flex-shrink: 0;
    min-width: 320px;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
    overflow: hidden;
    background: var(--chat-bg);
  }

  .split-pane-bar {
    flex-shrink: 0;
    height: 32px;
    padding: 0 8px 0 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    border-bottom: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-elevated, var(--bg)) 78%, transparent);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .split-pane-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: var(--text);
  }

  .split-pane-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .split-pane-btn {
    width: 24px;
    height: 24px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-dim);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .split-pane-btn:hover {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--text);
  }

  .split-pane-body {
    flex: 1;
    min-width: 0;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }

  .forum-discovery {
    display: grid;
    justify-items: center;
    align-content: center;
    height: 100%;
    padding: 18px;
    gap: 8px;
    color: var(--text-dim);
    text-align: center;
  }

  .forum-discovery button {
    padding: 6px 14px;
    border: 1px solid transparent;
    border-radius: var(--radius-pill, 999px);
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
    cursor: pointer;
    transition: background-color 150ms ease, box-shadow 150ms ease;
  }

  .forum-discovery button:hover {
    background: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent);
  }

  .forum-discovery button:focus-visible {
    outline: 2px solid var(--text);
    outline-offset: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .forum-discovery button {
      transition: none;
    }
  }

  .layout.floating section {
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge);
  }

  .dock {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .layout:not(.floating) .dock {
    --surface-shadow: 0 0 transparent;
    background-image: none;
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: 0;
    border-inline-start: 1px solid var(--border);
    border-radius: 0;
  }

  .layout.floating .dock {
    border-radius: var(--radius-sheet, 20px);
  }

  .empty-stage {
    position: relative;
    z-index: 1;
    height: 100%;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    align-items: safe center;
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
      color-mix(in srgb, var(--bg-input) 76%, rgb(var(--glass-rgb, 16 22 34) / 68%));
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
      color-mix(in srgb, var(--bg-hover) 82%, rgb(var(--glass-rgb, 16 22 34) / 72%));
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

  .profile-head,
  .accounts,
  .drawer-nav,
  .drawer-footer {
    flex-shrink: 0;
  }

  .profile-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    overflow: hidden;
    margin: 8px;
    padding: 12px;
    border-radius: var(--radius-card);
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
    gap: 5px;
    min-height: 34px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 85%, transparent);
    background: color-mix(in srgb, var(--bg-input) 80%, transparent);
    color: var(--text);
    white-space: nowrap;
    font-size: var(--fs-xs);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 14%);
    transition: transform 160ms ease;
  }

  .drawer .theme-pill:hover {
    background: var(--bg-hover);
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

  .drawer-name-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    max-width: 100%;
    margin-top: 8px;
  }

  .name {
    max-width: 100%;
    min-width: 0;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.01em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .drawer .profile .drawer-id-pill {
    flex-shrink: 0;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim-glass, var(--text-dim));
    font: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    line-height: 1.3;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .drawer .profile .drawer-id-pill:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 36%, transparent);
  }

  .drawer .profile .drawer-id-pill:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent) 65%, transparent);
    outline-offset: 2px;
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

  .accounts-list {
    display: flex;
    flex-direction: row;
    align-items: stretch;
    gap: 6px;
    max-height: none;
    overflow-x: auto;
    overflow-y: hidden;
    padding: 6px 12px 8px;
    scroll-padding-inline: 12px;
    overscroll-behavior-x: contain;
    scrollbar-width: thin;
    scroll-snap-type: x proximity;
  }

  .account {
    position: relative;
    display: flex;
    flex: none;
    width: 64px;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 0;
    padding: 6px 4px;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    cursor: pointer;
    scroll-snap-align: start;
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

  /* Offline accounts stay clickable (switch reconnects them) while badges keep full contrast. */
  .account.offline > :not(.account-unread, .account-dot, .account-leave) {
    opacity: 0.62;
  }

  .account-name {
    flex: none;
    width: 100%;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: center;
    unicode-bidi: isolate;
    font-size: var(--fs-xs);
    font-weight: 500;
    line-height: 1.15;
  }

  .account.active .account-name {
    font-weight: 600;
  }

  .account-unread {
    position: absolute;
    top: 26px;
    right: 6px;
    z-index: 1;
    min-width: 16px;
    max-width: calc(100% - 8px);
    padding: 1px 4px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    line-height: 1.25;
    text-align: center;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    box-shadow: 0 1px 3px rgb(0 0 0 / 30%);
  }

  .account-dot {
    position: absolute;
    top: 7px;
    left: 12px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--bg) 55%, transparent);
    pointer-events: none;
  }

  /* Scoped under `.drawer` so these beat the generic `.drawer button` rule. */
  .drawer .account-leave {
    position: absolute;
    top: 2px;
    right: 2px;
    z-index: 2;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    min-height: 24px;
    padding: 2px;
    border: none;
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-input) 88%, transparent);
    color: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    opacity: 0.72;
    pointer-events: auto;
    transition: opacity 140ms ease, background-color 140ms ease, color 140ms ease;
  }

  .account:hover .account-leave,
  .account:focus-within .account-leave,
  .account-leave:focus-visible {
    opacity: 1;
    pointer-events: auto;
  }

  @media (hover: none) {
    .account.active .account-leave {
      opacity: 1;
      pointer-events: auto;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .drawer .account-leave {
      transition: none;
    }
  }

  .drawer .account-leave:hover {
    background: var(--danger);
    color: var(--danger-text);
  }

  .drawer .add-account {
    flex: none;
    width: 64px;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: 4px;
    margin: 0;
    padding: 6px 4px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    line-height: 1.15;
    text-align: center;
    box-shadow: none;
    transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease;
  }

  .add-account-label {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .add-ico {
    width: 32px;
    height: 32px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--bg-input);
    border: 1px solid var(--border);
    color: var(--accent);
    flex: none;
    transition: background-color 150ms ease, border-color 150ms ease;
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

  .drawer-more-badge {
    margin-left: auto;
    min-width: 18px;
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 36%, transparent);
    color: var(--text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .drawer-more-chevron {
    width: 7px;
    height: 7px;
    margin-left: auto;
    margin-right: 6px;
    border-right: 1.6px solid currentColor;
    border-bottom: 1.6px solid currentColor;
    transform: rotate(-45deg);
    opacity: 0.7;
    transition: transform 160ms ease;
  }

  .drawer-more-badge + .drawer-more-chevron {
    margin-left: 6px;
  }

  .drawer-more-chevron.open {
    transform: rotate(45deg);
  }

  .drawer-more-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .drawer-more-chevron {
      transition: none;
    }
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

  .drawer .version {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border: none;
    border-radius: var(--radius-sm, 10px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    text-align: left;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .drawer .version:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  :global(:root[data-reduced-motion="true"]) .backdrop,
  :global(:root[data-reduced-motion="true"]) .drawer {
    animation: none !important;
  }

  :global(:root[data-reduced-motion="true"]) .grip::after,
  :global(:root[data-reduced-motion="true"]) .empty-action,
  :global(:root[data-reduced-motion="true"]) .empty-action :global(.ox-icon),
  :global(:root[data-reduced-motion="true"]) .drawer .theme-pill,
  :global(:root[data-reduced-motion="true"]) .drawer .profile .drawer-phone-btn,
  :global(:root[data-reduced-motion="true"]) .drawer .profile .drawer-id-pill,
  :global(:root[data-reduced-motion="true"]) section,
  :global(:root[data-reduced-motion="true"]) .account,
  :global(:root[data-reduced-motion="true"]) .account-leave,
  :global(:root[data-reduced-motion="true"]) .drawer .add-account,
  :global(:root[data-reduced-motion="true"]) .add-ico,
  :global(:root[data-reduced-motion="true"]) .drawer :global(.menu-ico),
  :global(:root[data-reduced-motion="true"]) .drawer-nav-pill,
  :global(:root[data-reduced-motion="true"]) .drawer .settings-btn,
  :global(:root[data-reduced-motion="true"]) .drawer .saver-icon-btn,
  :global(:root[data-reduced-motion="true"]) .drawer-more-chevron,
  :global(:root[data-reduced-motion="true"]) .forum-discovery button {
    transition: none !important;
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
    .drawer .profile .drawer-id-pill,
    section,
    .account,
    .account-leave,
    .drawer .add-account,
    .add-ico,
    .drawer :global(.menu-ico),
    .drawer-nav-pill,
    .drawer .settings-btn,
    .drawer .saver-icon-btn,
    .forum-discovery button {
      transition: none !important;
    }
  }

  .hidden-pin-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 79);
    isolation: isolate;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 16px;
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--scrim, rgb(5 10 18 / 55%));
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }

  :global(:root[data-eco="true"]) .hidden-pin-backdrop,
  :global(:root[data-hq="false"]) .hidden-pin-backdrop {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .hidden-pin-backdrop {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  .hidden-pin-card {
    width: min(340px, 100%);
    max-width: 100%;
    margin-block: auto;
    flex-shrink: 0;
    padding: 18px;
    border-radius: var(--radius-sheet, 16px);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .hidden-pin-card h3 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
  }

  .hidden-pin-card p {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .hidden-pin-err {
    color: var(--danger);
  }

  .hidden-pin-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .security-curtain {
    position: fixed;
    inset: 0;
    z-index: var(--z-lock, 90);
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
  }

  .streamer-pill {
    position: fixed;
    bottom: 14px;
    right: 14px;
    z-index: var(--z-pill-dock);
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 11px;
    border-radius: 999px;
    background-color: color-mix(in srgb, var(--glass-bg-elevated, var(--bg-raised)) 86%, var(--accent) 14%);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    box-shadow: var(--glass-shadow);
    transition: background-color 140ms ease, transform 110ms ease;
  }

  .streamer-pill:hover {
    background-color: color-mix(in srgb, var(--glass-bg-elevated, var(--bg-raised)) 76%, var(--accent) 24%);
  }

  .streamer-pill:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  .whats-new-err-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 60);
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--backdrop-scrim, rgba(8, 12, 20, 0.56));
    backdrop-filter: blur(10px);
  }

  .whats-new-err-card {
    max-width: 340px;
    padding: 18px 20px;
    border-radius: 16px;
    border: 1px solid var(--contour-edge, var(--border));
    background: var(--glass-bg-elevated, var(--bg-raised));
    color: var(--text);
    box-shadow: var(--glass-shadow);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .whats-new-err-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
