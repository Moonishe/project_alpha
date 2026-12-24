<script lang="ts">
  import { onDestroy, onMount, setContext, tick, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { getVersion } from "@tauri-apps/api/app";
  import { revealItemInDir } from "@tauri-apps/plugin-opener";
  import {
    computeGhostModeState,
    formatGhostToggleToast,
    isValidPrivacySlot,
  } from "../lib/ghostModeState";
  import { createChatPreferences } from "../lib/chatPreferences";
  import { jumpForPane, messageJump, type MessageJump } from "../lib/messageJump";
  import { chatHistoryChanged } from "../lib/chatActivityUpdates";
  import { OutboxConfirmations } from "../lib/outbox";
  import { holdDescriptionScope } from "../lib/holdDescription";
  import {
    api,
    syncTrayMenu,
    drainPendingShellActions,
    subscribeShellActionQueue,
    accountJobIsCurrent,
    activateAccount,
    cleanerCancel,
    describeError,
    errorCode,
    effectivePrivacy,
    dialogTitle,
    kindLabel,
    hasOwnMessageIds,
    setDeviceFingerprint,
    type AccountInfo,
    type AppSettings,
    type Dialog,
    type FeedPost,
    type LocalChannelRow,
    type Me,
    type Message,
    type PeerStoryGroup,
    startAccountJob,
    type UiEvent,
    type UiEventEnvelope,
    type TypingAction,
    type TypingState,
    type DraftUpdate,
    type SecurityStatus,
    type UiState,
  } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import Logo from "../lib/Logo.svelte";
  import DialogList from "./DialogList.svelte";
  import { markLocallyViewedPeer } from "../lib/owedTracker";
  import type ChatComponent from "./Chat.svelte";
  import type InfoPanelComponent from "./InfoPanel.svelte";
  import type FolderManagerModalComponent from "../lib/FolderManagerModal.svelte";
  import { accountMenuTransition, profileBackdropTransition, startSheetIntro, startSheetOutro, watchSheetMotion } from "./profileMotion";
  import { forumApi, forumDraftKey, GENERAL_TOPIC_ID, isPossibleForum, mergeForumPage, mergeForumTopics, type ForumCursor, type ForumTopic } from "../lib/forum";
  import PillStack from "../lib/PillStack.svelte";
  import LockScreen from "../lib/LockScreen.svelte";
  import { trapFocusInContainer } from "../lib/overlay";
  import { getPasscodeState, type PasscodeState } from "../lib/passcode";
  import { clearSlotWebDataAsync } from "../lib/slotWipe";
  import { recordRecentChat } from "../lib/recentChats";
  import Icon from "../lib/Icon.svelte";
  import { pluginEngine } from "../lib/plugins/engine.svelte";
  import {
    isDlpPromptExpired,
    registerPluginDlpHandler,
    type PluginDlpDecision,
    type PluginDlpPrompt,
  } from "../lib/plugins/dlp";
  import { applyFolderOrder, loadFolderOrder, saveFolderOrder, type FolderRefreshStatus } from "../lib/folderOrder";
  import FolderRefreshNotice from "../lib/FolderRefreshNotice.svelte";
  import { sanitizeDisplayLabel, stripZalgo } from "../lib/textSanitize";
  import { maskMessageSpoilers, safeSpoilerPreview } from "../lib/spoilerPreview";
  import { formatMaskedPhone, isPhoneBlurred, needsPhoneReveal } from "../lib/phoneMask";
  import { getCompiledKeywordRadar, matchKeywordRadar } from "../lib/keywordRadar";
  import { playCustomNotifySound } from "../lib/notifySound";
  import { hiddenByBlockList } from "../lib/moderation";
  import { acceptBlockedPeers, blockedPeersFor, refreshBlockedPeers } from "../lib/moderation.svelte";
  import { acceptEphemeralEvent } from "../lib/welcomeMessages.svelte";
  import { evaluateAutoArchive, runAutoArchiveSweep, type AutoArchiveResult } from "../lib/autoArchiver";
  import { recordLookerEvent, retractLookerEvent, recordLookerReactions, notifyPeerActivitySignal } from "../lib/theLooker.svelte";
  import { DEVICE_PRESETS, type SettingsTab } from "../lib/devicePresets";
  import { lazyComponent } from "../lib/lazy.svelte";
  import SidebarUpdateCard from "../lib/SidebarUpdateCard.svelte";
  import { whatsNewDialog } from "../lib/whatsNewDialog";
  import QuickChatsDock from "../lib/QuickChatsDock.svelte";
  import { COMPACT_W, MAX_W, MIN_CHAT_W, MIN_SPLIT_WINDOW, SPLIT_GRIP_W, INFO_MIN_W, INFO_MAX_W, paneLayout } from "../lib/paneLayout";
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
  import { saveCommandOverrides, saveSettings, settings as prefs, visualTransition } from "../lib/settings.svelte";
  import { resolveKey, type Context, type Overrides } from "../lib/commandsCatalog";
  import { patchIn } from "../lib/dialogBatch";
  import { prepareStories, visibleStoryGroups } from "../lib/dialogStories";
  import { applyInboxRead, DialogPageChanges, DialogUpdates, emptyPreview, findDialog, summarizeDialogs } from "../lib/dialogUpdates";
  import { clearHistoryFlights, runHistoryPrefetchFlight } from "../lib/historyFlight";
  import { forgetMediaUrls } from "../lib/ipc";
  import { liquidGlass, squish } from "../lib/liquidGlass";
  import { chooseTheme, currentTheme, THEME_LABEL } from "../lib/theme";
  import ThemeGlyph from "../lib/ThemeGlyph.svelte";
import type { Contact, Folder, FolderMembershipPreview, FolderMembershipResult, FoundChat, FoundMessage } from "../lib/ipc";
  import Confirm from "../lib/Confirm.svelte";
  import type { MentionAvatarInfo } from "../lib/RichText.svelte";

  const InfoPanelLazy = lazyComponent(() => import("./InfoPanel.svelte"));
  const ChatLazy = lazyComponent(() => import("./Chat.svelte"));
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
  const DownloadCenterModalLazy = lazyComponent(() => import("../lib/DownloadCenterModal.svelte"));
  import { downloadRegistry, type DownloadItem } from "../lib/downloadRegistry.svelte";
  const QuickSwitcherModalLazy = lazyComponent(() => import("../lib/QuickSwitcherModal.svelte"));
  const SettingsModalLazy = lazyComponent(() => import("../lib/SettingsModal.svelte"));
  const ForwardPickerLazy = lazyComponent(() => import("../lib/ForwardPicker.svelte"));
  const StoriesViewerModalLazy = lazyComponent(() => import("../lib/StoriesViewerModal.svelte"));
  const QrProfileModalLazy = lazyComponent(() => import("../lib/QrProfileModal.svelte"));
  import { normalizeHexAccent } from "../lib/desktopAppearance";
  import Toast from "../lib/Toast.svelte";
  import ArchiveUndo from "../lib/ArchiveUndo.svelte";
  import { createArchiveOperations, type ArchiveReceipt } from "../lib/archiveOperations";
  import CurrencyPopover from "../lib/CurrencyPopover.svelte";
  import { clearToast, showToast } from "../lib/notify.svelte";
  import { createStreamerLabels, provideScreenMask } from "../lib/streamer";
  import { setTrackingSettings } from "../lib/trackingSettings";
  const loadTrackingFilter = () => import("../lib/urlCleaner");
  import { setShowSeconds } from "../lib/ipc";
  import { closeMenu, openMenu } from "../lib/menu.svelte";
  import { closeHoldDescription } from "../lib/holdDescriptionState.svelte";
  import { isUiMotionAllowed, uiMotionDuration } from "../lib/uiMotion";
  import { layerOpen, modalOpen, observeNotificationPanes, overlayAboveDrawerOpen } from "../lib/overlay";
  import { roundPlayback, roundSessionId } from "../lib/roundPlayback.svelte";
  import { floatingRound } from "../lib/floatingRoundController.svelte";
  import { LOCAL_PROJECT_ALPHA_ACCOUNTS, refreshExteraBadges } from "../lib/badgeDirectory.svelte";
  import { hydrateP2pKeysFromVault, reconcileDeliveredP2pMessages } from "../lib/p2pCrypto";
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
  // Only retain changes while the initial cloud snapshot can still race them.
  let draftsChangedDuringLoad: Set<string> | null = null;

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
    if (slot === activeSlot) draftsChangedDuringLoad = null;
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

  async function hydrateCloudDrafts(slot: string) {
    if (!isTauriRuntime()) return;
    const changedKeys = new Set<string>();
    draftsChangedDuringLoad = changedKeys;
    try {
      const remote = await api.getCloudDrafts(slot);
      if (destroyed || draftsChangedDuringLoad !== changedKeys || !Array.isArray(remote) || remote.length === 0) return;
      let next: Record<string, string> | undefined;
      for (const d of remote) {
        if (!d.text.trim()) continue;
        const key = forumDraftKey(slot, d.peerId, d.topicId ?? null);
        if (!(next ?? drafts)[key] && !changedKeys.has(key)) {
          (next ??= { ...drafts })[key] = d.text;
        }
      }
      if (next) {
        drafts = next;
        persistDrafts();
      }
    } catch {
      /* offline or unavailable */
    } finally {
      if (draftsChangedDuringLoad === changedKeys) draftsChangedDuringLoad = null;
    }
  }

  async function refreshStories(slot: string) {
    if (!isTauriRuntime()) return;
    const job = startAccountJob(slot);
    try {
      const list = await api.storiesList(slot);
      if (!destroyed && accountJobIsCurrent(job) && Array.isArray(list)) {
        storiesGroups = list;
      }
    } catch {
      /* stories unavailable or offline */
    }
  }

  let passcodeReady = $state(false);
  // svelte-ignore state_referenced_locally
  const waitPasscodeOnStart = isTauriRuntime() && !initialUnlocked;
  const passcodePending = $derived(waitPasscodeOnStart && !passcodeReady);
  let startupHydrated = false;
  let shellQueueTick = $state(0);

  function runStartupHydration() {
    if (destroyed || startupHydrated) return;
    startupHydrated = true;
    void pluginEngine.init();
    void hydrateP2pKeysFromVault(activeSlot);
    void hydrateSettingsSecretsFromVault();
    void hydrateCloudDrafts(activeSlot);
    void refreshStories(activeSlot);
  }

  async function reloadShellAccounts(): Promise<boolean> {
    // Keep ownership of the FIFO while retrying a transient IPC failure.
    for (const delay of [0, 250, 750]) {
      if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (destroyed || !passcodeReady || surfaceLocked || switchingAccount) return false;
      if (await loadAccounts()) return true;
    }
    return false;
  }

  async function executeShellActionAsync(action: import("../lib/ipc").ShellActionEvent): Promise<boolean> {
    if (destroyed || !passcodeReady || surfaceLocked || switchingAccount) return false;
    if (action.kind === "open_saved") {
      await openSaved();
      return true;
    }
    if (action.kind === "toggle_ghost") {
      await quickToggleGhostForActive();
      return true;
    }
    if (action.kind === "toggle_streamer") {
      await toggleStreamerMode();
      return true;
    }
    if (action.kind === "switch_account" && action.slot) {
      let found = accounts.find((a) => a.slot === action.slot);
      if (!found) {
        const loaded = await reloadShellAccounts();
        if (destroyed || !passcodeReady || surfaceLocked || switchingAccount) return false;
        if (!loaded) {
          showToast("Не удалось загрузить список аккаунтов. Повторите действие.", "error");
          return true;
        }
        found = accounts.find((a) => a.slot === action.slot);
      }
      if (found) {
        await switchAccount(found);
      }
      return true;
    }
    if (action.kind === "open_peer" && Number.isFinite(action.peerId)) {
      if (action.slot && action.slot !== activeSlot) {
        let found = accounts.find((a) => a.slot === action.slot);
        if (!found) {
          const loaded = await reloadShellAccounts();
          if (destroyed || !passcodeReady || surfaceLocked || switchingAccount) return false;
          if (!loaded) {
            showToast("Не удалось загрузить список аккаунтов. Повторите действие.", "error");
            return true;
          }
          found = accounts.find((a) => a.slot === action.slot);
        }
        if (found) {
          await switchAccount(found);
          if (destroyed || !passcodeReady || surfaceLocked || switchingAccount) return false;
        }
      }
      // A removed account or a failed switch cannot be fixed by retrying the head
      // of the queue synchronously. Never open its peer under another slot.
      if (action.slot && action.slot !== activeSlot) {
        showToast("Не удалось открыть уведомление — аккаунт недоступен", "error");
        return true;
      }
      const topicId = action.topicId;
      if (topicId != null && Number.isSafeInteger(topicId) && topicId >= GENERAL_TOPIC_ID) {
        await openChat({ id: action.peerId, kind: "group", topicId });
      } else {
        await openChat({ id: action.peerId });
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
    if (destroyed || !passcodeReady || surfaceLocked || switchingAccount || pendingShellActionsQueue.length === 0) return;
    if (!tryAcquireShellActionDrain()) return;
    try {
      while (!destroyed && passcodeReady && !surfaceLocked && !switchingAccount && pendingShellActionsQueue.length > 0) {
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
    if (passcodeReady && !surfaceLocked && !switchingAccount) {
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
    if (!waitPasscodeOnStart) {
      runStartupHydration();
    }
    let firstPaintTimer: ReturnType<typeof setTimeout> | null = null;
    const firstPaintRaf = requestAnimationFrame(() => {
      firstPaintTimer = setTimeout(() => {
        firstPaintTimer = null;
        if (destroyed) return;
        refresh();
      }, 0);
    });
    const drainShellActionQueue = () => {
      if (isTauriRuntime()) void drainPendingShellActions();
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
      unsubscribeShellQueue = subscribeShellActionQueue(() => {
        if (!destroyed) shellQueueTick += 1;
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
      cancelAnimationFrame(firstPaintRaf);
      if (firstPaintTimer !== null) clearTimeout(firstPaintTimer);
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

  let accountsRequested = 0;
  let accountsApplied = 0;
  async function loadAccounts() {
    const job = startAccountJob(activeSlot);
    const request = ++accountsRequested;
    try {
      const list = await api.accountsList();
      if (destroyed || !accountJobIsCurrent(job)) return false;
      // A newer success wins. A failed refresh must not discard an earlier valid list.
      if (request > accountsApplied) {
        accountsApplied = request;
        accounts = list;
      }
      return true;
    } catch {
      return false;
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

  function pinOrder(list: Iterable<Dialog>): Dialog[] {
    const server: Dialog[] = [], local: Dialog[] = [], unpinned: Dialog[] = [];
    const allowLocal = unlimitedPins;
    for (const row of list) {
      const localOrder = row.localPinOrder ?? 0;
      const onServer = row.serverPinned ?? (row.pinned && localOrder === 0);
      const pinned = onServer || (allowLocal && localOrder > 0);
      const group = onServer ? server : pinned ? local : unpinned;
      group.push(pinned === row.pinned ? row : { ...row, pinned });
    }
    // Server pins retain Telegram order, then local pins newest first.
    server.sort((a, b) => (a.serverPinOrder ?? 0) - (b.serverPinOrder ?? 0));
    local.sort((a, b) => (b.localPinOrder ?? 0) - (a.localPinOrder ?? 0));
    return server.length || local.length ? server.concat(local, unpinned) : unpinned;
  }

  function insertUnpinnedByDate(list: Dialog[], updated: Dialog): Dialog[] {
    const pinned: Dialog[] = [], rest: Dialog[] = [];
    let inserted = false;
    for (const row of list) {
      if (row.id === updated.id) continue;
      if (row.pinned) pinned.push(row);
      else {
        if (!inserted && row.lastDate <= updated.lastDate) {
          rest.push(updated);
          inserted = true;
        }
        rest.push(row);
      }
    }
    if (!inserted) rest.push(updated);
    return pinned.length ? pinned.concat(rest) : rest;
  }
  let done = $state(false);
  let loading = $state(false);
  let error = $state("");
  let activeId = $state<number | null>(null);
  type ParkedMainChat = { slot: string; dialog: Dialog; topic: ForumTopic | null };
  // Keep only the most recently closed main pane alive so its timeline and
  // media consumers can resume without rebuilding the view.
  let parkedMainChat = $state<ParkedMainChat | null>(null);
  let splitPeerId = $state<number | null>(null);
  let splitWidth = $state(420);
  let splitDragging = $state(false);
  let online = $state(true);
  let dialogList = $state<ReturnType<typeof DialogList>>();
  let chat = $state<ReturnType<typeof ChatComponent>>();
  let splitChat = $state<ReturnType<typeof ChatComponent>>();
  let chatEpoch = $state(0);
  const MAX_PENDING_CHAT_EVENTS = 500;
  type PendingChatEvents = { key: string; events: UiEvent[] };
  let pendingChatEvents: PendingChatEvents | null = null;
  let pendingSplitChatEvents: PendingChatEvents | null = null;

  function queueChatEvents(
    pending: PendingChatEvents | null,
    key: string,
    peerId: number,
    topicId: number | null,
    batch: UiEvent[],
  ): PendingChatEvents | null {
    if (pending?.key !== key) pending = null;
    // Other conversations must not evict this pane's early messages. Keep
    // account-wide events, including deletions without a peer, for Chat.
    for (const event of batch) {
      const peer = event.type === "message" || event.type === "edited"
        ? event.message.peerId : "peerId" in event ? event.peerId : null;
      if (peer != null && peer !== peerId) continue;
      if (topicId !== null && (event.type === "message" || event.type === "outgoingQueue") &&
          (event.topicId ?? GENERAL_TOPIC_ID) !== topicId) continue;
      pending ??= { key, events: [] };
      pending.events.push(event);
    }
    if (pending && pending.events.length > MAX_PENDING_CHAT_EVENTS) {
      pending.events.splice(0, pending.events.length - MAX_PENDING_CHAT_EVENTS);
    }
    return pending;
  }

  const quickChatIds = $derived(prefs.quickChatsBarPeersBySlot[activeSlot] ?? []);
  const quickChatDialogs = $derived.by(() => {
    if (!prefs.quickChatsBarEnabled || quickChatIds.length === 0) return [] as Dialog[];
    const byId = new DialogUpdates(dialogs);
    const out: Dialog[] = [];
    for (const id of quickChatIds) {
      const d = byId.get(id);
      if (d) out.push(d);
    }
    return out;
  });

  const splitJoined = $derived(splitPeerId === null ? undefined : findDialog(dialogs, splitPeerId));
  const splitDialog = $derived(
    splitPeerId !== null && splitPeerId !== activeId
      ? splitJoined ?? localDialogFor(splitPeerId)
      : null,
  );

  function toggleQuickChat(dialog: Dialog) {
    const slotKey = activeSlot;
    const prev = prefs.quickChatsBarPeersBySlot[slotKey] ?? [];
    if (!prev.includes(dialog.id) && prev.length >= 24) {
      showToast("В быстрой панели уже 24 чата. Уберите один, чтобы добавить другой", "info");
      return;
    }
    const next = prev.includes(dialog.id)
      ? prev.filter((id) => id !== dialog.id)
      : [...prev, dialog.id];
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
    if (winW < MIN_SPLIT_WINDOW) {
      showToast(`Чтобы открыть два чата рядом, расширьте окно до ${MIN_SPLIT_WINDOW} пикселей`, "info");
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
    // Both new keyed composers can mount before the old split pane unmounts.
    // Publish both edits before either side reads its initial draft.
    chat?.flushDraft();
    splitChat?.flushDraft();
    splitPeerId = prevPrimary;
    open(nextPrimary);
  }

  let splitDragStartX = 0;
  let splitDragStartW = 420;
  let preDragSplitWidth = 420;
  let splitDragFrame = 0;
  let pendingSplitWidth: number | null = null;
  function flushSplitDrag() {
    if (splitDragFrame) cancelAnimationFrame(splitDragFrame);
    splitDragFrame = 0;
    if (pendingSplitWidth !== null) {
      if (pendingSplitWidth !== effectiveSplitW) splitWidth = pendingSplitWidth;
      pendingSplitWidth = null;
    }
  }
  function splitDragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    splitDragging = true;
    splitDragStartX = event.clientX;
    splitDragStartW = effectiveSplitW;
    preDragSplitWidth = splitWidth;
    pendingSplitWidth = null;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  }
  function splitDragMove(event: PointerEvent) {
    if (!splitDragging) return;
    const delta = splitDragStartX - event.clientX;
    pendingSplitWidth = Math.max(MIN_CHAT_W, Math.min(maxSplitW, Math.round(splitDragStartW + delta)));
    if (!splitDragFrame) splitDragFrame = requestAnimationFrame(flushSplitDrag);
  }
  function splitDragEnd(event: PointerEvent) {
    if (!splitDragging) return;
    flushSplitDrag();
    splitDragging = false;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      /* ignore */
    }
  }
  function splitDragCancel(event?: PointerEvent) {
    if (!splitDragging) return;
    if (splitDragFrame) cancelAnimationFrame(splitDragFrame);
    splitDragFrame = 0;
    pendingSplitWidth = null;
    splitDragging = false;
    splitWidth = preDragSplitWidth;
    if (event?.currentTarget instanceof HTMLElement) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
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
    stopAccountPlugins();
    pageGen++;
    outboxMutations.clear();
    previewRequests.clear();
    dialogPages.clear();
    pendingInboxReads.clear();
    pendingChatEvents = null;
    pendingSplitChatEvents = null;
    cancelDrawerHold();
    clearForumRefresh();
    cancelPrefetchWait();
    cancelSidebarMorph();
    if (filterTimer !== null) clearTimeout(filterTimer);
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

  let draftsNeedSave = false;
  function persistDrafts() {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
      draftsNeedSave = false;
    } catch {
      // Keep the session copy and retry on the next edit or before restart.
      draftsNeedSave = true;
    }
  }

  // Check the shared store after both panes have published. The last failed
  // write may also belong to a chat that has already closed.
  $effect(() => updater.registerDraftFlusher(() => {
    chat?.flushDraft();
    splitChat?.flushDraft();
    if (draftsNeedSave) persistDrafts();
    if (draftsNeedSave) {
      throw new Error("Не удалось сохранить черновики. Освободите место и повторите установку.");
    }
  }));

  // One in-memory identity per edited, nonempty draft. New edits, live cloud
  // events and account changes detach a pending receipt from the stored text.
  const draftOwners = new Map<string, DraftUpdate>();
  function acceptClosedDraft(update: DraftUpdate) {
    if (destroyed || activeSlot !== update.slot) return;
    const key = forumDraftKey(update.slot, update.peerId, update.topicId ?? null);
    if (draftOwners.get(key) !== update || drafts[key] !== update.text) return;
    if (chat?.clearRestoredDraft(update) === false || splitChat?.clearRestoredDraft(update) === false) return;
    saveDraft(update.slot, update.peerId, "", update.topicId ?? null);
  }

  function saveDraft(slot: string, peerId: number, text: string, topicId: number | null = null, update?: DraftUpdate) {
    const key = forumDraftKey(slot, peerId, topicId);
    const trimmed = text.trim() ? text : "";
    draftsChangedDuringLoad?.add(key);
    if (!trimmed || !update) draftOwners.delete(key);
    else if (!update.untouched) draftOwners.set(key, update);
    if ((drafts[key] ?? "") === trimmed) return;
    const next = { ...drafts };
    if (trimmed) next[key] = trimmed;
    else delete next[key];
    drafts = next;
    persistDrafts();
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
    for (const key of Object.keys(drafts)) {
      if (!key.startsWith(prefix)) continue;
      const peerKey = key.slice(prefix.length);
      if (!peerKey.includes(":")) byPeer[Number(peerKey)] = drafts[key];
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
    const current = get() as TopicTyping;
    // Repeated status events only renew the timeout. Keep the row's identity.
    if (current[key]?.userId !== userId || current[key].action !== action) {
      publish({ ...current, [key]: { userId, action } });
    }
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
  let drawerEl = $state<HTMLElement>();
  let drawerNavEl = $state<HTMLDivElement>();
  let pillDockH = $state(0);

  // A single session already has its identity in the header. Keep the list
  // accessible for signing out, and surface other sessions on first open.
  let drawerAccountsExpanded = $state<boolean | undefined>();
  let drawerBodyEl = $state<HTMLElement>();
  let drawerCanScrollTop = $state(false);
  let drawerCanScrollBottom = $state(false);
  function syncDrawerScroll() {
    const el = drawerBodyEl;
    if (!el) {
      drawerCanScrollTop = false;
      drawerCanScrollBottom = false;
      return;
    }
    drawerCanScrollTop = el.scrollTop > 2;
    drawerCanScrollBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
  }
  let winH = $state(window.innerHeight);
  $effect(() => {
    void drawer;
    void drawerAccountsOpen;
    void drawerMoreOpen;
    void winH;
    void tick().then(syncDrawerScroll);
  });
  const drawerAccountsOpen = $derived(drawerAccountsExpanded ?? (accounts.length > 1 && winH > 500));
  const drawerAccountsUnread = $derived(drawer && !drawerAccountsOpen
    ? accounts.reduce((sum, account) => account.slot === activeSlot ? sum : sum + account.unread, 0)
    : 0);

  $effect(() => {
    if (!drawer) {
      drawerMoreOpen = false;
      drawerAccountsExpanded = undefined;
      drawerPhoneRevealed = false;
    }
  });

  let showArchive = $state(false);
  let contactsOpen = $state(false);
  let contactsFallbackEl = $state<HTMLDivElement>();
  let contactsRequest = 0;
  let contactsInvoker: HTMLElement | null = null;

  function openContacts(invoker: HTMLElement | null = document.querySelector<HTMLElement>(".menu-trigger-btn")) {
    contactsInvoker = invoker;
    contactsOpen = true;
    const generation = ++contactsRequest;
    void ContactsLazy.load().then(mod => {
      if (!mod && ContactsLazy.error && !destroyed && contactsOpen && generation === contactsRequest) {
        closeContacts();
        showToast("Не удалось загрузить контакты", "error");
      }
    });
  }

  function closeContacts(restoreFocus = true) {
    ++contactsRequest;
    contactsOpen = false;
    const ret = contactsInvoker;
    contactsInvoker = null;
    if (restoreFocus && ret?.isConnected) void tick().then(() => {
      if (!destroyed && !surfaceLocked && ret.isConnected && !contactsOpen && !modalOpen() && !ret.closest("[inert]")) {
        ret.focus({ preventScroll: true });
      }
    });
  }

  $effect(() => {
    if (contactsOpen && !ContactsLazy.current && contactsFallbackEl && !surfaceLocked &&
        !overlayAboveDrawerOpen(contactsFallbackEl)) {
      (contactsFallbackEl.querySelector<HTMLButtonElement>("button") ?? contactsFallbackEl).focus({ preventScroll: true });
    }
  });
  let groupMentionsOpen = $state(false);

  async function copyDrawerPhone(e: MouseEvent) {
    const { id, phone } = me;
    if (!phone) return;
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
      await navigator.clipboard.writeText(`+${phone}`);
      if (destroyed || me.id !== id || me.phone !== phone) return;
      showToast("Номер скопирован", "ok", 1450, anchor);
    } catch {
      if (destroyed || me.id !== id || me.phone !== phone) return;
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
    if (streamerActive) {
      ownQrOpen = false;
      activeStoryPeerId = null;
      // A hidden destination cannot be verified. Leave the original selection
      // intact, but cancel transient prompts that name people or conversations.
      forwarding = null;
      pendingDelete = null;
    }
    drawerPhoneRevealed = false;
  });

  $effect(() => {
    if (drawer && drawerEl && !overlayAboveDrawerOpen()) drawerEl.focus({ preventScroll: true });
  });

  function setDrawerAccounts(open: boolean, focusFirst = false) {
    drawerAccountsExpanded = open;
    if (!open || !focusFirst) return;
    void tick().then(() => {
      if (!drawerAccountsOpen || overlayAboveDrawerOpen()) return;
      drawerEl?.querySelector<HTMLButtonElement>(".account-switch:not(:disabled)")?.focus();
    });
  }

  function setDrawerMore(open: boolean, focusFirst = false) {
    drawerMoreOpen = open;
    if (!open) return;
    void tick().then(() => {
      const group = drawerNavEl?.querySelector<HTMLElement>(".drawer-more-group");
      if (!group || !drawerMoreOpen || overlayAboveDrawerOpen()) return;
      const first = group.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (focusFirst) first?.focus({ preventScroll: true });
      // A long plugin list may exceed the height of the drawer.
      const body = group.closest(".drawer-body");
      const target = body && group.offsetHeight > body.clientHeight ? first : group;
      target?.scrollIntoView?.({ block: "nearest" });
    });
  }

  function navigateDrawer(event: KeyboardEvent): boolean {
    if (!drawerEl || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return false;
    const key = event.key;
    if (key !== "Tab" && (event.shiftKey || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key))) return false;
    if (confirmLogout || overlayAboveDrawerOpen()) return false;
    if (key === "Tab") return trapFocusInContainer(event, drawerEl);
    const current = document.activeElement;
    if (!(current instanceof HTMLElement) || !drawerEl.contains(current)) return false;
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    const inAccounts = !!current.closest(".accounts-list");
    const inShortcuts = horizontal && !!current.closest(".drawer-shortcuts");
    if (horizontal && current.matches(".accounts-toggle")) {
      if (key === "ArrowRight") setDrawerAccounts(true, true);
      else if (drawerAccountsOpen) setDrawerAccounts(false);
      else return false;
    } else if (horizontal && !inAccounts && !inShortcuts) {
      const more = drawerNavEl?.querySelector<HTMLButtonElement>(".drawer-more-toggle");
      if (!more || !(current === more || current.closest(".drawer-more-group"))) return false;
      if (key === "ArrowRight" && current === more) setDrawerMore(true, true);
      else if (key === "ArrowLeft" && drawerMoreOpen) {
        more.focus();
        setDrawerMore(false);
      } else return false;
    } else {
      const selector = inAccounts ? ".account-switch:not(:disabled)"
        : inShortcuts ? ".drawer-shortcuts button:not(:disabled)"
        : ".drawer-nav-item:not(:disabled), .drawer-footer-actions button:not(:disabled)";
      const choices = Array.from(drawerEl.querySelectorAll<HTMLButtonElement>(selector));
      if (!choices.length) return false;
      const from = choices.findIndex((node) => node === current || (inAccounts && node.closest(".account")?.contains(current)));
      const back = key === "ArrowUp" || key === "ArrowLeft";
      const to = key === "Home" ? 0 : key === "End" ? choices.length - 1
        : from < 0 ? (back ? choices.length - 1 : 0)
        : (from + (back ? -1 : 1) + choices.length) % choices.length;
      choices[to]?.focus();
    }
    event.preventDefault();
    return true;
  }

  function openOwnProfileFromDrawer() {
    closeOverlays();
    infoId = me.id;
    infoProfile = true;
  }

  let cleanerOpen = $state(false);
  let cleanerPeerId = $state<number | null>(null);
  let cleanerOnlyPeerId = $state<number | null>(null);
  let localChannelsOpen = $state(false);
  let localChannelRows = $state.raw<LocalChannelRow[]>([]);
  let localPreviews = $state.raw<Dialog[]>([]);
  const publicChannelStubs = new WeakSet<Dialog>();
  let localListRevision = 0;
  let localListLoaded = $state(false);
  const getLocalListRevision = () => localListRevision;

  function savedLocally(dialog: Dialog) {
    if (dialog.kind !== "channel" || !localListLoaded) return undefined;
    return localChannelRows.find((row) => row.peerId === dialog.id) ?? null;
  }

  // A local preview is not a subscription. Only a real dialog takes its place.
  const localChannelsUnread = $derived.by(() => {
    const unread = new Map<number, number>();
    for (const row of localChannelRows) {
      if (row.unreadCount > 0) unread.set(row.peerId, row.unreadCount);
    }
    if (!unread.size) return 0;
    for (const dialog of dialogs) {
      if (dialog.kind === "channel") unread.delete(dialog.id);
      if (!unread.size) return 0;
    }
    let total = 0;
    for (const count of unread.values()) total += count;
    return total;
  });

  function localChannelDialog(row: LocalChannelRow): Dialog {
    return {
      id: row.peerId, kind: "channel", title: row.title || `@${row.username}`,
      photoId: row.photoId === null ? null : String(row.photoId),
      lastText: row.lastText, lastId: row.readThroughId, lastDate: row.lastDate, lastOutgoing: false,
      localSubscriptionId: row.subscriptionId,
      unread: Math.max(0, row.unreadCount), pinned: false, localPinOrder: 0, archived: false,
      readOutbox: 0, unreadReactions: 0, muted: false, contact: false, bot: false, presence: null,
    };
  }

  function localDialogFor(id: number | null): Dialog | null {
    if (id === null) return null;
    const row = localChannelRows.find((ch) => ch.peerId === id);
    if (row) return localChannelDialog(row);
    return localPreviews.find((preview) => preview.id === id) ?? null;
  }

  function rememberLocalPreview(dialog: Dialog) {
    // Keep both panes usable after removal, without retaining the full history.
    localPreviews = [
      { ...dialog, unread: 0, localSubscriptionId: undefined },
      ...localPreviews.filter((p) => p.id !== dialog.id && (p.id === activeId || p.id === splitPeerId)),
    ];
  }

  function updateLocalChannels(rows: LocalChannelRow[]) {
    ++localListRevision;
    localListLoaded = true;
    localChannelRows = rows;
  }

  function applyLocalRead(peerId: number, subscriptionId: string, maxId: number, unread: number) {
    const read = localChannelRows.find((row) => row.peerId === peerId);
    if (!read || read.subscriptionId !== subscriptionId) return false;
    if (read.readThroughId === maxId && read.unreadCount === unread) {
      updateLocalChannels(localChannelRows.map((row) => row === read ? { ...row, unreadCount: 0 } : row));
    }
    return true;
  }

  function applyLocalRemoval(snapshot: LocalChannelRow) {
    const current = localChannelRows.find((row) => row.peerId === snapshot.peerId);
    if (current?.subscriptionId !== snapshot.subscriptionId) return;
    updateLocalChannels(localChannelRows.filter((row) => row !== current));
  }

  function localChannelChanged(
    dialog: Dialog, slot: string, action: "joined" | "added" | "removed" | "refresh" | "read", snapshot?: LocalChannelRow,
  ) {
    if (destroyed || slot !== activeSlot) return;
    // A mention can have created a temporary row before the channel was added.
    // Only remove that exact stub, never a subscription loaded in the meantime.
    if (action === "added" && publicChannelStubs.has(dialog) && dialogs.includes(dialog)) {
      rememberLocalPreview(dialog);
      dialogs = dialogs.filter((row) => row !== dialog);
    }
    if (action === "joined") {
      publicChannelStubs.delete(dialog);
      if (!findDialog(dialogs, dialog.id)) {
        dialogs = insertUnpinnedByDate(dialogs, { ...dialog, localSubscriptionId: undefined, unread: 0 });
      }
    }
    if (action === "added" && snapshot?.peerId === dialog.id && !savedLocally(dialog)) {
      updateLocalChannels([snapshot, ...localChannelRows]);
    } else if ((action === "removed" || action === "joined") && snapshot?.peerId === dialog.id) {
      applyLocalRemoval(snapshot);
    } else if (action === "read") {
      if (dialog.localSubscriptionId === undefined ||
          !applyLocalRead(dialog.id, dialog.localSubscriptionId, dialog.lastId, dialog.unread)) return;
    }
    void syncLocalChannels(false, true);
  }

  let mirrorOpen = $state(false);
  let pluginsOpen = $state(false);
  let channelFeedOpen = $state(false);
  let downloadCenterOpen = $state(false);
  const activeDownloadsCount = $derived(downloadRegistry.activeItems(activeSlot).length);
  let quickSwitcherOpen = $state(false);
  let quickSwitcherFallbackEl = $state<HTMLDivElement>();
  let quickSwitcherInvoker: HTMLElement | null = null;

  function openQuickSwitcher() {
    if (!quickSwitcherOpen && document.activeElement instanceof HTMLElement) {
      quickSwitcherInvoker = document.activeElement;
    }
    quickSwitcherOpen = true;
    void QuickSwitcherModalLazy.load();
  }

  function closeQuickSwitcherFallback() {
    quickSwitcherOpen = false;
    const ret = quickSwitcherInvoker;
    quickSwitcherInvoker = null;
    if (ret?.isConnected) {
      void tick().then(() => {
        if (!destroyed && ret.isConnected && !quickSwitcherOpen && !modalOpen() && !ret.closest("[inert]")) {
          ret.focus({ preventScroll: true });
        }
      });
    }
  }

  $effect(() => {
    if (
      quickSwitcherOpen &&
      !QuickSwitcherModalLazy.current &&
      quickSwitcherFallbackEl &&
      !overlayAboveDrawerOpen(quickSwitcherFallbackEl)
    ) {
      const target =
        quickSwitcherFallbackEl.querySelector<HTMLButtonElement>("button:not(:disabled)") ??
        quickSwitcherFallbackEl;
      target.focus({ preventScroll: true });
    }
  });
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

  function drawerDisplayName(person: { name: string; username?: string | null }, fallback: string): string {
    // The Unicode shield can replace an entire display name with squares.
    // Prefer a public handle to a row of placeholders or a session identifier.
    const label = sanitizeDisplayLabel(person.name).trim();
    if (/[^?\uFFFD\u25A1\u25A0\p{M}\p{Z}\p{C}\s]/u.test(label)) return label;
    const handle = sanitizeDisplayLabel(person.username ?? "").trim().replace(/^@+/, "");
    return /^[a-zA-Z0-9_]+$/.test(handle) ? "@" + handle : fallback;
  }

  function startGreeting(person: { name: string; username?: string | null }, hidden: boolean): string {
    if (hidden) return "Выберите чат";
    const resolved = drawerDisplayName(person, "");
    return resolved ? `Привет, ${resolved}` : "Добро пожаловать!";
  }

  async function clearSlotWebViewData(slot: string): Promise<boolean> {
    if (!slot) return true;
    cancelCloudDraftTimersForSlot(slot);
    const prefix = `${slot}:`;
    for (const key of draftOwners.keys()) if (key.startsWith(prefix)) draftOwners.delete(key);
    drafts = Object.fromEntries(
      Object.entries(drafts).filter(([key]) => !key.startsWith(prefix)),
    );
    // The shared drafts key is filtered synchronously by clearSlotWebData.
    // Never write this component's snapshot after the async part completes.
    return clearSlotWebDataAsync(slot);
  }

  let securityCurtain = $state(false);
  let securityCurtainError = $state("");
  let securityLockPending = $state(false);
  let securityMaskGen = 0;
  const surfaceLocked = $derived(appLocked || securityCurtain || passcodePending);
  $effect(() => {
    if (surfaceLocked) {
      closeMenu();
      closeHoldDescription();
      untrack(() => folderManagerModal?.cancelExternalNavigation());
      if (contactsOpen && !ContactsLazy.current) closeContacts(false);
    }
  });
  $effect(() => {
    if (passcodeReady && !appLocked && !securityCurtain && !startupHydrated) {
      runStartupHydration();
    }
  });

  function beginSecurityMask() {
    securityMaskGen += 1;
    securityCurtain = true;
    securityCurtainError = "";
    stopAccountPlugins();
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
        resumeAccountPlugins();
        loadPage(true);
        void loadFolders(nextState.me.id, nextSlot);
        void refreshStories(nextSlot);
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

  let ghostQuickPendingBySlot = $state.raw<Record<string, number>>({});
  const ghostQuickBusy = $derived(Boolean(activeSlot && (ghostQuickPendingBySlot[activeSlot] ?? 0) > 0));

  async function quickToggleGhostForActive() {
    const targetSlot = activeSlot;
    if (!isValidPrivacySlot(targetSlot)) {
      showToast("Неизвестный аккаунт — действие недоступно", "error");
      return;
    }
    ghostQuickPendingBySlot = {
      ...ghostQuickPendingBySlot,
      [targetSlot]: (ghostQuickPendingBySlot[targetSlot] ?? 0) + 1,
    };
    const job = startAccountJob(targetSlot);
    try {
      const updated = await api.toggleAccountGhost(targetSlot);
      if (destroyed || !accountJobIsCurrent(job) || !acceptSettings(updated)) return;
      const nextState = computeGhostModeState(updated, targetSlot);
      showToast(formatGhostToggleToast(nextState));
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    } finally {
      const pending = ghostQuickPendingBySlot[targetSlot] ?? 0;
      if (pending > 0) {
        const next = { ...ghostQuickPendingBySlot };
        if (pending === 1) delete next[targetSlot];
        else next[targetSlot] = pending - 1;
        ghostQuickPendingBySlot = next;
      }
    }
  }

  const chatPreferences = createChatPreferences(
    (slot) => !destroyed && activeSlot === slot,
    acceptSettings,
    (peer) => !isStreamerActive() && (activeId === peer || (splitVisible && splitPeerId === peer)),
  );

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

  async function triggerPanicUnlock() {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    leavePrimaryChat();
    splitPeerId = null;
    closeOverlays();
    beginSecurityMask();
    const maskGen = securityMaskGen;
    const shouldLockHidden = !securityStatus || securityStatus.hasPin || securityStatus.revealed;
    if (shouldLockHidden) {
      securityLockPending = true;
    }
    try {
      void floatingRound.closeFloatingSession("close");
      void pluginEngine.setSafeMode(true).catch(() => {});
      const [webCleared, bytes] = await Promise.all([
        clearSlotWebViewData(targetSlot).catch(() => false),
        api.clearCache(targetSlot).catch(() => null),
      ]);
      forgetMediaUrls(targetSlot);
      if (destroyed || maskGen !== securityMaskGen) return;
      if (bytes !== null && activeSlot === targetSlot && accountJobIsCurrent(job)) {
        cacheBytes = bytes;
      }
      if (!webCleared) {
        showToast("Не удалось полностью очистить локальные данные");
      }
      if (shouldLockHidden) {
        try {
          const st = await api.securityLockHidden();
          if (destroyed || maskGen !== securityMaskGen) return;
          securityLockPending = false;
          securityStatus = st;
        } catch (err) {
          if (destroyed || maskGen !== securityMaskGen) return;
          securityCurtainError = describeError(err);
          appLocked = false;
          return;
        }
      }
      const syncRes = await syncAfterSecurityChange();
      if (destroyed) return;
      appLocked = false;
      if (!syncRes.ok) {
        securityCurtainError ||= "Не удалось завершить очистку профиля";
      }
    } catch (err) {
      if (destroyed || maskGen !== securityMaskGen) return;
      securityCurtainError = describeError(err);
      appLocked = false;
    }
  }

  let privacy = $state<AppSettings | null>(null);
  const coveredPeers = $derived(chatPreferences.covered(
    activeSlot, effectivePrivacy(privacy, activeSlot)?.spoilerChatIds ?? [],
  ));

  function isStreamerActive(): boolean {
    return Boolean(prefs.streamerMode || privacy?.streamerMode);
  }

  // Main can briefly survive a slot switch. Reset numbers on every switch
  // without assigning correlations between accounts or saving them to disk.
  const screenLabel = $derived.by(() => {
    void activeSlot;
    return createStreamerLabels();
  });
  const streamerActive = $derived(isStreamerActive());
  let coveredPortal = $state(false);
  let maskedPanel = $state<HTMLDivElement>();
  let maskedInvoker: HTMLElement | null = null;
  const editorCovered = $derived(streamerActive && coveredPortal);
  provideScreenMask(() => streamerActive, (peer) => screenLabel(peer), open => (coveredPortal = open));

  $effect.pre(() => {
    if (typeof document === "undefined") return;
    if (streamerActive) {
      const active = document.activeElement;
      maskedInvoker = active instanceof HTMLElement && active.closest(".chat-overlays-portal, .info-overlays-portal")
        ? active : null;
      return;
    }
    const target = maskedInvoker;
    maskedInvoker = null;
    if (!target) return;
    void tick().then(() => {
      if (destroyed || streamerActive || appLocked || securityCurtain || hiddenUnlockOpen || activeDlpPrompt) return;
      if (!target.isConnected || target.closest("[inert], [hidden]")) return;
      const active = document.activeElement;
      if (!active || active === document.body || active.closest(".masked-modal")) target.focus({ preventScroll: true });
    });
  });

  $effect(() => {
    if (editorCovered && maskedPanel && !appLocked && !securityCurtain && !hiddenUnlockOpen && !activeDlpPrompt) {
      maskedPanel.focus({ preventScroll: true });
    }
  });

  function toggleStreamerMode(force?: boolean) {
    const next = force ?? !(pendingStreamerMode ?? isStreamerActive());
    return toggleSetting("streamerMode", next).then((ok) => {
      if (ok && !editorCovered) {
        showToast(next ? "Режим стримера включён (Ctrl+Shift+P)" : "Режим стримера выключен");
      }
    });
  }

  $effect(() => {
    if (typeof document === "undefined") return;
    if (streamerActive) {
      document.documentElement.dataset.streamerMode = "true";
      untrack(() => {
        closeMenu();
        clearToast();
        void floatingRound.closeFloatingSession("close");
      });
    } else {
      delete document.documentElement.dataset.streamerMode;
    }
    return () => {
      delete document.documentElement.dataset.streamerMode;
    };
  });

  $effect(() => {
    if (!appLocked) return;
    void floatingRound.closeFloatingSession("close");
  });

  // Global floating round controller: keeps PiP alive across chat switches and handles
  // cross-chat "Вернуться в чат" navigation + global rate/pause synchronization.
  $effect(() => {
    return floatingRound.mountGlobal({
      onNavigateToMessage: async (targetSlot, targetPeerId, targetMessageId) => {
        if (destroyed || appLocked || switchingAccount) return;
        if (targetSlot && targetSlot !== activeSlot) return;
        await openChat({ id: targetPeerId, messageId: targetMessageId });
      },
    });
  });

  $effect(() => {
    floatingRound.syncSessionSideEffects(roundPlayback.session);
  });

  const activeFloatingRoundSid = $derived(
    roundPlayback.session?.owner === "floating" ? roundSessionId(roundPlayback.session) : null,
  );
  $effect(() => {
    const rate = prefs.voicePlaybackRate;
    const _sid = activeFloatingRoundSid;
    if (!_sid) return;
    const sess = untrack(() => roundPlayback.session);
    floatingRound.syncPlaybackRate(rate, sess);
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

  function dialogStub(id: number, kind: Dialog["kind"], title: string, photoId: Dialog["photoId"]): Dialog {
    return {
      id, kind, title, photoId,
      lastText: "", lastDate: 0, lastOutgoing: false, lastId: 0,
      unread: 0, pinned: false, localPinOrder: 0, archived: false,
      readOutbox: 0, unreadReactions: 0, muted: currentPeerMuted(id) ?? false,
      contact: false, bot: false, presence: null,
    };
  }

  /** Opens the private chat with a contact, even one with no messages yet. */
  function openContact(contact: Contact) {
    closeContacts(false);
    showArchive = false;
    const known = findDialog(dialogs, contact.id);
    if (known) open(known);
    else {
      const stub = dialogStub(contact.id, "user", contact.title, contact.photoId);
      stub.contact = true;
      stub.presence = contact.presence;
      dialogs = insertUnpinnedByDate(dialogs, applyPendingDialogFlags(stub));
      open(stub);
    }
    const generation = navGen;
    void tick().then(() => {
      if (!destroyed && navGen === generation && activeId === contact.id) chat?.focusComposer();
    });
  }
  /** A message to scroll to once its chat opens (from the global search). */
  let jumpTo = $state.raw<MessageJump | null>(null);

  function cancelPrimaryJump() {
    pendingTopicTarget = null;
    pendingForumJump = null;
    forumSearchJumpGeneration++;
    jumpTo = null;
  }

  function leavePrimaryChat(preserveCurrent = false) {
    navGen++;
    cancelPrimaryJump();
    if (preserveCurrent && active) {
      chat?.flushDraft();
      parkedMainChat = { slot: activeSlot, dialog: active, topic: forumTopic };
    } else {
      parkedMainChat = null;
    }
    activeId = null;
  }

  function openFound(hit: FoundMessage) {
    const known = findDialog(dialogs, hit.message.peerId) ?? localDialogFor(hit.message.peerId);
    const target = known ?? dialogStub(hit.message.peerId, hit.peer.kind, hit.peer.title, hit.peer.photoId);
    if (!known && target.kind === "channel") publicChannelStubs.add(target);
    open(target, hit.message.id);
  }

  let navGen = 0;

  type ProfileFocus = {
    id: number; visit: number; job: ReturnType<typeof startAccountJob>; cancel: () => void;
  };
  let profileFocus = $state.raw<ProfileFocus | null>(null);
  function openProfileConversation(target: { id: number; kind?: Dialog["kind"]; title?: string; photoId?: string | null }) {
    if (chatObscured) return;
    profileFocus?.cancel();
    const job = startAccountJob(activeSlot);
    // The known-ID route updates navGen and activeId synchronously.
    void openChat(target);
    const cancel = () => {
      window.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("keydown", cancel, true);
      if (profileFocus === request) profileFocus = null;
    };
    const request: ProfileFocus = { id: target.id, visit: navGen, job, cancel };
    profileFocus = request;
    // Ignore programmatic return-focus from the retiring sheet; respect the
    // next actual user gesture, including during delayed forum discovery.
    window.addEventListener("pointerdown", cancel, true);
    window.addEventListener("keydown", cancel, true);
  }
  onDestroy(() => profileFocus?.cancel());

  $effect(() => {
    const request = profileFocus;
    if (!request) return;
    const ownsDestination = () => !destroyed && !chatObscured && activeSlot === request.job.slot &&
      accountJobIsCurrent(request.job) && activeId === request.id && navGen === request.visit;
    if (!ownsDestination() || ChatLazy.error || activeForum?.mode === "error") { request.cancel(); return; }
    // A group can wait on forum_topics before its pane exists. React to the
    // actual destination mount rather than guessing how many ticks it takes.
    if (!mainChatVisible || !chat) return;
    const pane = chat;
    let valid = true;
    void tick().then(() => {
      if (!valid || profileFocus !== request) return;
      request.cancel();
      if (ownsDestination() && mainChatVisible && chat === pane && !overlayAboveDrawerOpen()) pane.focusConversation();
    });
    return () => { valid = false; };
  });

  /** Opens a chat from a mention or a t.me link, adding it to the list if needed. */
  async function openChat(target: { username?: string; id?: number; messageId?: number; topicId?: number; title?: string; kind?: Dialog["kind"]; photoId?: string | null; resolveKind?: boolean }) {
    const requestSlot = activeSlot;
    const job = startAccountJob(requestSlot);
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
      if (target.topicId != null && target.id !== id) {
        showToast("Тема недоступна");
        return;
      }
      let known = findDialog(dialogs, id) ?? localDialogFor(id);
      if (!known && target.resolveKind && !found && !target.kind) {
        // Cached activity may refer to a peer outside the resident dialog
        // pages. Ask for its actual metadata instead of inventing a DM/group.
        if (surfaceLocked || isStreamerActive()) return;
        const finishMuteRead = beginProfileMuteRead(id);
        try {
          const peer = await api.peerInfo(id, requestSlot);
          if (destroyed || surfaceLocked || isStreamerActive() || !accountJobIsCurrent(job) || nav !== navGen) return;
          if (!peer || peer.id !== id || !["user", "saved", "group", "channel"].includes(peer.kind)) {
            showToast("Не удалось определить тип чата", "error");
            return;
          }
          finishMuteRead(peer.kind === "saved" ? undefined : peer.muted);
          found = { id, kind: peer.kind, title: peer.title, photoId: peer.photoId };
          known = findDialog(dialogs, id) ?? localDialogFor(id);
        } finally {
          finishMuteRead();
        }
      }
      closeContacts(false);
      if (known) {
        open(known, target.messageId, target.topicId);
        return;
      }
      const stub = dialogStub(
        id,
        found?.kind ?? target.kind ?? "user",
        found?.title ?? target.title ?? "",
        found?.photoId ?? target.photoId ?? null,
      );
      if (stub.kind === "channel") publicChannelStubs.add(stub);
      open(stub, target.messageId, target.topicId);
    } catch (err) {
      if (!destroyed && nav === navGen && accountJobIsCurrent(job) &&
          !(target.resolveKind && (surfaceLocked || isStreamerActive()))) showToast(describeError(err), "error");
    }
  }

  let settings = $state(false);
  let settingsInitialTab = $state<SettingsTab>("privacy");
  let cacheBytes = $state<number | null>(null);
  let autostart = $state(false);
  let autostartLoading = $state(false);
  let autostartSaving = $state(false);
  let hiddenPreviewIds = $state.raw(new Map<number, number>());
  const displayDialogs = $derived.by(() => {
    if (!privacy?.hideBlockedMessages) return dialogs;
    const peers = blockedPeersFor(activeSlot);
    if (!peers.size) return dialogs;
    const hiddenReplies = privacy.hideBlockedReplies ? hiddenPreviewIds : null;
    return dialogs.map((row) => {
      const sender = row.lastSenderId ?? (row.kind === "user" ? row.id : null);
      const hidden = !row.lastOutgoing && ((sender !== null && peers.has(sender)) || (
        hiddenReplies && (hiddenReplies.get(row.id) === row.lastId ||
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

  function loadOverlayOrReset(
    loader: { readonly error: boolean; load: () => Promise<unknown | null> },
    isOpen: () => boolean,
    reset: () => void,
    errorLabel: string,
  ) {
    void loader.load().then((mod) => {
      if (!mod && loader.error && !destroyed && isOpen()) {
        reset();
        showToast(errorLabel, "error");
      }
    });
  }

  $effect(() => {
    if (active && activeForum?.mode === "ready" && forumSidebarOpen) {
      loadOverlayOrReset(
        ForumSidebarLazy,
        () => Boolean(active && activeForum?.mode === "ready" && forumSidebarOpen),
        () => { forumSidebarOpen = false; },
        "Не удалось загрузить темы форума",
      );
    }
    if (panelPeerId !== null) {
      loadOverlayOrReset(
        InfoPanelLazy,
        () => panelPeerId !== null,
        closeInfoPanel,
        "Не удалось загрузить панель информации",
      );
    }
    if (settings || saver) {
      loadOverlayOrReset(
        SettingsModalLazy,
        () => settings || saver,
        () => { settings = false; saver = false; },
        "Не удалось загрузить настройки",
      );
    }
    if (groupMentionsOpen) {
      loadOverlayOrReset(
        GroupMentionsModalLazy,
        () => groupMentionsOpen,
        () => { groupMentionsOpen = false; },
        "Не удалось загрузить группы упоминаний",
      );
    }
    if (cleanerOpen) {
      loadOverlayOrReset(
        MessageCleanerModalLazy,
        () => cleanerOpen,
        () => { cleanerOpen = false; cleanerPeerId = null; cleanerOnlyPeerId = null; },
        "Не удалось загрузить очистку сообщений",
      );
    }
    if (localChannelsOpen) {
      loadOverlayOrReset(
        LocalChannelsModalLazy,
        () => localChannelsOpen,
        () => { localChannelsOpen = false; },
        "Не удалось загрузить локальные каналы",
      );
    }
    if (mirrorOpen) {
      loadOverlayOrReset(
        MirrorModalLazy,
        () => mirrorOpen,
        () => { mirrorOpen = false; },
        "Не удалось загрузить зеркало чатов",
      );
    }
    if (quickSwitcherOpen) void QuickSwitcherModalLazy.load();
    if (channelFeedOpen) {
      loadOverlayOrReset(
        ChannelFeedModalLazy,
        () => channelFeedOpen,
        () => { channelFeedOpen = false; },
        "Не удалось загрузить ленту каналов",
      );
    }
    if (downloadCenterOpen) {
      loadOverlayOrReset(
        DownloadCenterModalLazy,
        () => downloadCenterOpen,
        () => { downloadCenterOpen = false; },
        "Не удалось загрузить центр загрузок",
      );
    }
    if (pluginsOpen) {
      loadOverlayOrReset(
        PluginsModalLazy,
        () => pluginsOpen,
        () => { pluginsOpen = false; },
        "Не удалось загрузить плагины",
      );
    }
    // PluginDlpModal is a security confirmation prompt: keep it failing closed.
    if (activeDlpPrompt) void PluginDlpModalLazy.load();
    if (folderManagerOpen) {
      loadOverlayOrReset(
        FolderManagerModalLazy,
        () => folderManagerOpen,
        () => { folderManagerOpen = false; folderManagerEditId = undefined; },
        "Не удалось загрузить менеджер папок",
      );
    }
    if (forwarding) {
      loadOverlayOrReset(
        ForwardPickerLazy,
        () => forwarding !== null,
        () => { forwarding = null; },
        "Не удалось загрузить окно пересылки",
      );
    }
  });

  function openOverlay(kind: "drawer" | "saver" | "settings", tab: SettingsTab = "privacy") {
    if (!overlayInvoker && document.activeElement instanceof HTMLElement) {
      overlayInvoker = document.activeElement;
    }
    if (kind === "drawer") {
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

  // Async IPC calls can complete in a different order from both the clicks
  // and the actual commits. All writers return a complete settings snapshot.
  function acceptSettings(next: AppSettings): boolean {
    if (destroyed || !next || (next.revision ?? 0) < (privacy?.revision ?? 0)) return false;
    const before = privacy;
    const pinsChanged = unlimitedPins !== next.unlimitedPins;
    const blockedChanged = before && (before.hideBlockedMessages !== next.hideBlockedMessages ||
      before.hideBlockedReplies !== next.hideBlockedReplies);
    privacy = next;
    if (next.streamerMode && !prefs.streamerMode) {
      prefs.streamerMode = true;
      saveSettings();
    }
    setTrackingSettings({ onOpen: next.stripTrackingOnOpen, onPaste: next.stripTrackingOnPaste });
    setShowSeconds(next.showSeconds);
    if (pinsChanged) {
      unlimitedPins = next.unlimitedPins;
      if (dialogs.length) dialogs = pinOrder(dialogs);
    }
    if (before && (pinsChanged || blockedChanged)) void loadPage(true);
    return true;
  }

  // Independent toggles can save in parallel. Preserve click order for the
  // same switch including its asynchronous Windows/tray side effects.
  const settingWrites = new Map<string, Promise<AppSettings>>();
  let pendingStreamerMode = $state<boolean | null>(null);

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
    // Windows autostart is global. Reopening during a write must not read a stale value.
    if (!untrack(() => autostartSaving)) {
      autostartLoading = true;
      api.autostartEnabled().then(
        (on) => {
          if (live && !destroyed && accountJobIsCurrent(job)) autostart = on;
        },
        () => {},
      ).finally(() => {
        if (live && !destroyed && accountJobIsCurrent(job)) autostartLoading = false;
      });
    }
    api.scamRegistryStatus().then(
      (status) => {
        if (live && !destroyed && accountJobIsCurrent(job)) {
          scamRegistryCount = status.entryCount;
        }
      },
      () => {},
    );
    if (settings) {
      void loadTrackingFilter().then((filter) => {
        if (live && !destroyed && accountJobIsCurrent(job)) filterDate = filter.trackingFilterDate();
      }, () => {});
    }
    api.getSettings().then(
      (s) => {
        if (live && accountJobIsCurrent(job)) acceptSettings(s);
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
      | "showResultsBeforeVoting" | "unlimitedPins" | "showSeconds" | "lazyAccounts" | "autoMuteNewChats"
      | "shredBeforeDelete" | "hideBlockedMessages" | "hideBlockedReplies"
      | "translationKeepMarkdown" | "disableLinkPreviews" | "askBeforeSendingSticker"
      | "askBeforeSendingGif" | "voiceNoiseSuppression" | "voiceEchoCancellation"
      | "voiceAutoGain",
    value: boolean,
    event?: Event,
  ) {
    const input = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    const job = startAccountJob(activeSlot);
    const previous = settingWrites.get(key);
    const streamer = key === "streamerMode";
    const priorMask = isStreamerActive();
    if (streamer) {
      pendingStreamerMode = value;
      if (value) {
        // Mask immediately. Keep the mask on until a disable is confirmed.
        prefs.streamerMode = true;
        saveSettings();
      }
    }
    const write = () => api.setSetting(key, value);
    const task = previous ? previous.then(write, write) : write();
    settingWrites.set(key, task);
    const latest = () => settingWrites.get(key) === task;
    try {
      const result = await task;
      if (destroyed) return;
      // G4: accept confirmed global snapshot even if the active account switched
      // while the IPC was in flight; revision check keeps stale snapshots out.
      acceptSettings(result);
      if (!accountJobIsCurrent(job)) return;
      if (streamer && latest()) {
        prefs.streamerMode = privacy?.streamerMode ?? value;
        saveSettings();
      }
      return latest() ? true : undefined;
    } catch (err) {
      if (destroyed || !accountJobIsCurrent(job)) return;
      // Windows can fail to remove earlier notifications *after* the mask
      // was persisted. Keep it and report the partial failure separately.
      if (streamer && value && typeof err === "object" && err !== null &&
          "code" in err && err.code === "NOTIFICATION_CLEAR_FAILED") {
        const saved = await api.getSettings().catch(() => null);
        if (destroyed || !accountJobIsCurrent(job)) return;
        if (saved) acceptSettings(saved);
        if (latest()) showToast("Режим стримера включён. Не удалось убрать прежние уведомления Windows.", "error");
        return;
      }
      if (!latest()) return;
      if (streamer) {
        prefs.streamerMode = priorMask || Boolean(privacy?.streamerMode);
        saveSettings();
      }
      if (input) input.checked = streamer ? isStreamerActive() : privacy?.[key] ?? !value;
      else if (privacy) privacy = { ...privacy };
      showToast(describeError(err), "error");
      return false;
    } finally {
      if (latest()) {
        settingWrites.delete(key);
        if (streamer) pendingStreamerMode = null;
      }
    }
  }

  /** Tracking-filter management (the «Ссылки» section). */
  let filterDate = $state<string | null>(null);
  let filterBusy = $state(false);

  let filterTimer: ReturnType<typeof setTimeout> | null = null;
  async function refreshFilter(automatic = false) {
    if (filterBusy || destroyed) return;
    if (filterTimer !== null) clearTimeout(filterTimer);
    filterTimer = null;
    filterBusy = true;
    try {
      const filter = await loadTrackingFilter();
      if (destroyed || (automatic && !prefs.autoUpdateTrackingFilter)) return;
      const result = await filter.updateTrackingFilter();
      if (destroyed) return;
      filterDate = result.date;
      if (!automatic) showToast(result.updated ? "Фильтр обновлён" : "Уже актуален");
    } catch (err) {
      if (!automatic && !destroyed) showToast(describeError(err), "error");
    } finally {
      filterBusy = false;
    }
  }

  async function resetFilter() {
    if (filterBusy) return;
    if (filterTimer !== null) clearTimeout(filterTimer);
    filterTimer = null;
    filterBusy = true;
    try {
      const filter = await loadTrackingFilter();
      if (destroyed) return;
      filter.resetTrackingFilter();
      filterDate = filter.trackingFilterDate();
      showToast("Фильтр сброшен на встроенный");
    } catch (err) {
      if (!destroyed) showToast(describeError(err), "error");
    } finally {
      filterBusy = false;
    }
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

  function deviceDraftKey() {
    return JSON.stringify([devicePreset, deviceModelDraft, systemVersionDraft, appVersionDraft]);
  }

  async function applyDeviceFingerprint() {
    if (deviceBusy) return;
    deviceBusy = true;
    const submitted = deviceDraftKey();
    const job = startAccountJob(activeSlot);
    try {
      const next = await setDeviceFingerprint(
        deviceModelDraft.trim(),
        systemVersionDraft.trim(),
        appVersionDraft.trim(),
      );
      if (destroyed || !accountJobIsCurrent(job)) return;
      acceptSettings(next);
      if (submitted === deviceDraftKey()) deviceDirty = false;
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
    const submitted = deviceDraftKey();
    const job = startAccountJob(activeSlot);
    try {
      const next = await setDeviceFingerprint("", "", "");
      if (destroyed || !accountJobIsCurrent(job)) return;
      acceptSettings(next);
      if (submitted === deviceDraftKey()) deviceDirty = false;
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
      const submitted = proxyDraft;
      const next = await api.setProxy(submitted);
      if (destroyed || !accountJobIsCurrent(job)) return;
      acceptSettings(next);
      lastSyncedProxyUrl = privacy?.proxyUrl ?? next.proxyUrl;
      if (proxyDraft === submitted) proxyDraft = lastSyncedProxyUrl;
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
      acceptSettings(next);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  async function setCaptureProtection(mode: 0 | 1 | 2) {
    const job = startAccountJob(activeSlot);
    try {
      const next = await api.setCaptureProtection(mode);
      if (destroyed || !accountJobIsCurrent(job)) return;
      acceptSettings(next);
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

  async function toggleAutostart(target: boolean) {
    if (autostartSaving || autostartLoading || target === autostart) return;
    const previous = autostart;
    autostartSaving = true;
    autostart = target;
    try {
      await api.setAutostart(target);
    } catch (err) {
      autostart = previous;
      if (!destroyed) showToast(describeError(err), "error");
    } finally {
      autostartSaving = false;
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

  // Workers, pending decisions and render results belong to a single visit.
  // Stop them before awaiting the backend, even on a failed switch back to A.
  let accountPluginsStopped = false;
  function stopAccountPlugins() {
    if (accountPluginsStopped) return;
    accountPluginsStopped = true;
    pluginsOpen = false;
    activeDlpResolve?.("deny");
    activeDlpResolve = null;
    activeDlpPrompt = null;
    for (const pending of dlpQueue.splice(0)) pending.resolve("deny");
    pluginEngine.reset();
  }

  function resumeAccountPlugins() {
    if (destroyed || !accountPluginsStopped || !accountJobIsCurrent(startAccountJob(activeSlot))) return;
    accountPluginsStopped = false;
    void pluginEngine.init();
  }

  function pumpDlpQueue() {
    if (activeDlpPrompt) return;
    while (dlpQueue.length > 0) {
      const next = dlpQueue.shift()!;
      if (isDlpPromptExpired(next.prompt)) {
        next.resolve("deny");
        continue;
      }
      closeMenu();
      activeDlpPrompt = next.prompt;
      activeDlpResolve = next.resolve;
      return;
    }
  }

  function resolveActiveDlp(decision: PluginDlpDecision) {
    const prompt = activeDlpPrompt;
    const resolve = activeDlpResolve;
    activeDlpPrompt = null;
    activeDlpResolve = null;
    const effectiveDecision: PluginDlpDecision =
      prompt && isDlpPromptExpired(prompt) ? "deny" : decision;
    if (effectiveDecision === "disable" && prompt) {
      for (let i = dlpQueue.length - 1; i >= 0; i--) {
        if (dlpQueue[i].prompt.pluginId === prompt.pluginId) {
          const [dropped] = dlpQueue.splice(i, 1);
          dropped.resolve("deny");
        }
      }
    }
    resolve?.(effectiveDecision);
    pumpDlpQueue();
  }

  $effect(() => {
    registerPluginDlpHandler(
      (prompt) =>
        new Promise<PluginDlpDecision>((resolve) => {
          if (destroyed || accountPluginsStopped || dlpQueue.length >= MAX_DLP_QUEUE || isDlpPromptExpired(prompt)) {
            resolve("deny");
            return;
          }
          let settled = false;
          const finish = (decision: PluginDlpDecision) => {
            if (settled) return;
            settled = true;
            prompt.signal?.removeEventListener("abort", onAbort);
            resolve(decision);
          };
          const onAbort = () => {
            const expiredReason = prompt.signal?.reason === "expired";
            if (activeDlpPrompt?.id === prompt.id) {
              activeDlpPrompt = null;
              activeDlpResolve = null;
              finish("deny");
              if (expiredReason && !destroyed) {
                showToast("Время подтверждения DLP истекло — действие отклонено", "error");
              }
              pumpDlpQueue();
              return;
            }
            const idx = dlpQueue.findIndex((entry) => entry.prompt.id === prompt.id);
            if (idx >= 0) dlpQueue.splice(idx, 1);
            finish("deny");
          };
          prompt.signal?.addEventListener("abort", onAbort, { once: true });
          dlpQueue.push({ prompt, resolve: finish });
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

  const activeDialog = $derived(activeId === null ? undefined : findDialog(dialogs, activeId));
  const active = $derived(activeDialog ?? localDialogFor(activeId));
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
  let pendingTopicTarget: { slot: string; peerId: number; topicId: number; messageId?: number } | null = null;

  function applyPendingTopic(scope: ActiveForum, discovering = false): boolean {
    const target = pendingTopicTarget;
    if (!target || target.slot !== scope.slot || target.peerId !== scope.peerId) return false;
    pendingTopicTarget = null;
    // On discovery keep General unread. During a calendar jump keep the current
    // topic mounted until the requested topic is known to be available.
    if (target.messageId == null || discovering) forumTopicId = 0;
    void openForumSearchHit(target.topicId, target.messageId ?? null);
    return true;
  }
  let forumSidebarOpen = $state(false);
  let forumRetry = $state(0);
  let forumGeneration = 0;
  let forumSearchJumpGeneration = 0;
  let pendingForumJump = $state<number | null>(null);
  let forumRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let forumRefreshAll = false;
  const forumRefreshIds = new Set<number>();
  const activeForum = $derived(forum?.peerId === possibleForum && forum.slot === activeSlot ? forum : null);
  const forumTopic = $derived(activeForum?.topics.find((topic) => topic.id === forumTopicId) ?? null);
  const mainChatVisible = $derived(
    Boolean(active) &&
      !(possibleForum !== null && (!activeForum || activeForum.mode === "loading" || activeForum.mode === "error")) &&
      !(activeForum?.mode === "ready" && forumTopicId !== null && !forumTopic),
  );
  const mainChatDialog = $derived(
    mainChatVisible
      ? active
      : parkedMainChat?.slot === activeSlot && (!active || parkedMainChat.dialog.id === active.id)
        ? parkedMainChat.dialog
        : undefined,
  );
  const mainChatTopic = $derived.by(() => {
    const parked = parkedMainChat;
    if (!active) return parked?.slot === activeSlot ? parked.topic : null;
    if (parked?.slot === activeSlot && parked.dialog.id === active.id && parked.topic) {
      const pendingSameTopic = pendingTopicTarget?.slot === activeSlot &&
        pendingTopicTarget.peerId === active.id && pendingTopicTarget.topicId === parked.topic.id;
      const resolvingSameTopic = pendingForumJump !== null && forumTopicId === GENERAL_TOPIC_ID;
      if (pendingSameTopic || resolvingSameTopic) return parked.topic;
    }
    return forumTopic;
  });
  const mainChatKey = $derived(
    mainChatDialog ? `${activeSlot}:${mainChatDialog.id}:${mainChatTopic?.id ?? "all"}:${chatEpoch}` : null,
  );

  $effect(() => {
    const parked = parkedMainChat;
    if (!parked || !active || parked.slot !== activeSlot || parked.dialog.id !== active.id) return;
    const waitingForParkedTopic = parked.topic && (
      (pendingTopicTarget?.slot === parked.slot && pendingTopicTarget.peerId === parked.dialog.id &&
        pendingTopicTarget.topicId === parked.topic.id) ||
      (pendingForumJump !== null && forumTopicId === GENERAL_TOPIC_ID)
    );
    if (waitingForParkedTopic) return;
    if (possibleForum === null || activeForum?.mode === "ready" || activeForum?.mode === "ordinary") {
      parkedMainChat = null;
    }
  });
  const splitChatKey = $derived(
    splitDialog ? `split:${activeSlot}:${splitDialog.id}:${chatEpoch}` : null,
  );

  $effect(() => {
    if (active || splitDialog) {
      void ChatLazy.load();
    }
  });

  $effect(() => {
    const key = mainChatKey;
    const target = chat;
    if (!key) {
      pendingChatEvents = null;
      return;
    }
    if (pendingChatEvents && pendingChatEvents.key !== key) {
      pendingChatEvents = null;
    }
    if (target?.mountedPaneKey === key && pendingChatEvents && pendingChatEvents.key === key && pendingChatEvents.events.length > 0) {
      const queued = pendingChatEvents.events;
      pendingChatEvents = null;
      target.receiveBatch(queued);
    }
  });

  $effect(() => {
    const key = splitChatKey;
    const target = splitChat;
    if (!key) {
      pendingSplitChatEvents = null;
      return;
    }
    if (pendingSplitChatEvents && pendingSplitChatEvents.key !== key) {
      pendingSplitChatEvents = null;
    }
    if (
      target?.mountedPaneKey === key &&
      pendingSplitChatEvents &&
      pendingSplitChatEvents.key === key &&
      pendingSplitChatEvents.events.length > 0
    ) {
      const queued = pendingSplitChatEvents.events;
      pendingSplitChatEvents = null;
      target.receiveBatch(queued);
    }
  });

  function clearForumRefresh() {
    if (forumRefreshTimer !== null) clearTimeout(forumRefreshTimer);
    forumRefreshTimer = null;
    forumRefreshAll = false;
    forumRefreshIds.clear();
    forumRefreshInFlight = false;
    forumRefreshRetries = 0;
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
    if (pendingTopicTarget?.slot !== slot || pendingTopicTarget.peerId !== peerId) pendingTopicTarget = null;
    ++forumGeneration;
    pendingForumJump = null;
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
        if (pendingTopicTarget) {
          // A topic target never grants permission to open the whole forum.
          forum = { ...scope, mode: "error", error: "Тема недоступна" };
          return;
        }
        forum = { ...scope, mode: "ordinary" };
        return;
      }
      const topics = mergeForumTopics([], page.topics, page.deletedIds);
      forum = { ...scope, mode: "ready", topics, next: page.next };
      scheduleForumRefresh();
      forumSidebarOpen = true;
      if (!applyPendingTopic(forum, true)) forumTopicId = jumpForPane(jumpTo, slot, peerId, null) ? null : preferredForumTopic(topics);
    }, (err) => {
      if (live()) forum = { ...scope, mode: "error", error: describeError(err) };
    });
  });

  // The native request may outlive the user's choice. Bound the wait for both
  // discovery and off-page hits, invalidating late results before releasing reads.
  $effect(() => {
    const request = pendingForumJump;
    const discovery = request === null && activeForum?.mode === "loading" ? activeForum : null;
    if (request === null && !discovery) return;
    const timer = setTimeout(() => {
      if (destroyed) return;
      const error = "Не удалось дождаться загрузки темы";
      if (discovery && activeForum === discovery) {
        ++forumGeneration;
        forum = { ...discovery, mode: "error", error };
      } else if (request !== null && pendingForumJump === request) {
        ++forumSearchJumpGeneration;
        pendingForumJump = null;
        showToast(error, "error");
      }
    }, 15_000);
    return () => clearTimeout(timer);
  });

  function openAllAfterForumError() {
    const scope = activeForum;
    if (scope?.mode !== "error") return;
    if (pendingTopicTarget) {
      cancelPrimaryJump();
      showToast("Переход к теме отменён");
    }
    forumTopicId = null;
    forum = { ...scope, mode: "ordinary" };
  }

  async function loadMoreForumTopics() {
    const scope = activeForum;
    if (scope?.mode !== "ready" || !scope.next || scope.paging) return;
    const live = currentForumRequest(scope);
    forum = { ...scope, paging: true, error: "" };
    try {
      const page = await forumApi.topics(scope.slot, scope.peerId, scope.next);
      if (!live() || activeForum?.mode !== "ready") return;
      if (!page) {
        forumTopicId = null;
        forumSidebarOpen = false;
        forum = { ...activeForum, mode: "ordinary", topics: [], next: null, paging: false };
        return;
      }
      const topics = mergeForumPage(scope.topics, activeForum.topics, page);
      forum = { ...activeForum, topics, next: page.next, paging: false };
      if ((forumTopicId === 0 && pendingForumJump === null) || (forumTopicId !== null && page.deletedIds.includes(forumTopicId))) {
        forumTopicId = preferredForumTopic(topics);
      }
    } catch (err) {
      if (live() && activeForum) forum = { ...activeForum, paging: false, error: describeError(err) };
    }
  }

  let forumRefreshInFlight = false;
  let forumRefreshRetries = 0;

  function queueForumRefresh(topicIds: number[]) {
    const scope = activeForum;
    if (scope?.mode !== "ready" && scope?.mode !== "loading") return;
    forumRefreshRetries = 0;
    if (topicIds.length === 0) forumRefreshAll = true;
    for (const id of topicIds) if (id > 0) forumRefreshIds.add(id);
    scheduleForumRefresh();
  }

  function scheduleForumRefresh(delay = 350) {
    if (forumRefreshTimer !== null || forumRefreshInFlight || activeForum?.mode !== "ready" ||
      (!forumRefreshAll && !forumRefreshIds.size)) return;
    forumRefreshTimer = setTimeout(runForumRefresh, delay);
  }

  // Serialize batches for this forum. A request for one topic must never cancel
  // the update of another. The native command accepts at most 100 IDs.
  async function runForumRefresh() {
    forumRefreshTimer = null;
    const scope = activeForum;
    if (scope?.mode !== "ready") return;
    const live = currentForumRequest(scope);
    const all = forumRefreshAll;
    const ids: number[] = [];
    for (const id of forumRefreshIds) {
      ids.push(id);
      forumRefreshIds.delete(id);
      if (!all && ids.length === 100) break;
    }
    forumRefreshAll = false;
    forumRefreshInFlight = true;
    let delay = 350;
    try {
      const page = await forumApi.topics(scope.slot, scope.peerId, null, all ? null : ids);
      const latest = activeForum;
      if (!live() || latest?.mode !== "ready") return;
      forumRefreshRetries = 0;
      if (!page) {
        forumTopicId = null;
        forumSidebarOpen = false;
        forum = { ...latest, mode: "ordinary", topics: [], next: null, paging: false };
        return;
      }
      if (all && ids.length) {
        // A reconnect refreshes the first page, not every loaded topic.
        const seen = new Set([...page.topics.map((row) => row.id), ...page.deletedIds]);
        for (const id of ids) if (!seen.has(id)) forumRefreshIds.add(id);
      }
      const topics = mergeForumPage(scope.topics, latest.topics, page, all);
      forum = { ...latest, topics };
      if ((forumTopicId === 0 && pendingForumJump === null) || (forumTopicId !== null && page.deletedIds.includes(forumTopicId))) {
        forumTopicId = preferredForumTopic(topics);
      }
    } catch {
      if (!live()) return;
      if (all) forumRefreshAll = true;
      for (const id of ids) forumRefreshIds.add(id);
      delay = 1500 * ++forumRefreshRetries;
    } finally {
      if (live()) {
        forumRefreshInFlight = false;
        if (forumRefreshRetries <= 2) scheduleForumRefresh(delay);
      }
    }
  }

  function updateForumFromEvent(event: UiEvent, hidden: boolean) {
    const scope = activeForum;
    if (!scope || scope.mode === "ordinary" || scope.mode === "error") return;
    if (event.type === "forumTopicsChanged" && event.peerId === scope.peerId) {
      queueForumRefresh(event.topicIds);
    } else if (event.type === "connection" && event.online) {
      queueForumRefresh([]);
    } else if (scope.mode === "loading") {
      if ((event.type === "message" || event.type === "edited") && event.message.peerId === scope.peerId && !hidden) {
        queueForumRefresh(event.type === "message" ? [event.topicId ?? GENERAL_TOPIC_ID] : []);
      } else if (event.type === "outgoingQueue" && event.peerId === scope.peerId) {
        queueForumRefresh([event.topicId ?? GENERAL_TOPIC_ID]);
      } else if (event.type === "deleted" && event.peerId === scope.peerId) {
        queueForumRefresh([]);
      }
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
    } else if (event.type === "outgoingQueue" && event.peerId === scope.peerId && event.messages.length) {
      const topicId = event.topicId ?? GENERAL_TOPIC_ID;
      const topic = scope.topics.find((t) => t.id === topicId);
      const latest = event.messages.reduce((a, b) => a.id > b.id ? a : b);
      if (!topic) queueForumRefresh([topicId]);
      else if (latest.id > topic.topMessageId) {
        const updated = { ...topic, topMessageId: latest.id, lastDate: latest.date, preview: latest.text };
        forum = { ...scope, topics: mergeForumTopics(scope.topics, [updated], []) };
      }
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
    cancelPrimaryJump();
    forumTopicId = topicId;
    if (compact) forumSidebarOpen = false;
  }

  async function openForumSearchHit(topicId: number, messageId: number | null) {
    const scope = activeForum;
    if (scope?.mode !== "ready" || topicId < GENERAL_TOPIC_ID || (messageId !== null && messageId <= 0)) return;
    const request = ++forumSearchJumpGeneration;
    pendingForumJump = request;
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
        forum = { ...current, topics: mergeForumPage(scope.topics, current.topics, page) };
      }
      if (!live()) return;
      forumTopicId = topicId;
      jumpTo = messageJump(scope.slot, scope.peerId, messageId, topicId);
      if (compact && jumpTo) forumSidebarOpen = false;
    } catch (err) {
      if (live()) showToast(describeError(err), "error");
    } finally {
      if (pendingForumJump === request) pendingForumJump = null;
    }
  }

  // Resizable chat list. `want` is what the user asked for; the shown width
  // is derived from it so a narrow window never loses the preference.
  const SIDEBAR_KEY = "project_alpha.sidebarWidth";
  const MIN_W = 280;
  const SIDE_RAIL_MIN_W = 340;
  const DEFAULT_W = 360;
  const SNAP_W = 200;
  const SNAP_COLLAPSE_W = 190;
  const SNAP_EXPAND_W = 216;
  const KEY_STEP = 16;

  let folders = $state.raw<Folder[]>([]);
  let folderManagerOpen = $state(false);
  let folderManagerEditId = $state<number | undefined>();
  let folderManagerModal = $state<ReturnType<typeof FolderManagerModalComponent>>();
  let foldersGen = 0;
  let folderRefreshStatus = $state<FolderRefreshStatus>("idle");
  let folderMembershipConfirmation = $state<{
    preview: FolderMembershipPreview;
    slot: string;
    selfId: number;
    folderTitle: string;
    mode: "add" | "move";
    sourceFolderId?: number;
    sourceFolderTitle?: string;
  } | null>(null);
  let folderMembershipUndo = $state<{
    slot: string;
    selfId: number;
    generation: number;
    steps: Array<{ token: string; folderId: number; peerIds: number[] }>;
    added: number;
    already: number;
    folderTitle: string;
    sourceFolderTitle?: string;
    retryable?: boolean;
  } | null>(null);
  // Track each in-flight undo request by identity and step tokens independently from the visible card.
  let activeFolderUndoRequests = $state.raw<ReadonlyArray<{ tokens: ReadonlySet<string> }>>([]);
  $effect(() => {
    void activeSlot;
    untrack(() => {
      folderMembershipConfirmation = null;
      folderMembershipUndo = null;
      activeFolderUndoRequests = [];
    });
  });

  async function loadFolders(userId = me.id, targetSlot = activeSlot) {
    const job = startAccountJob(targetSlot);
    if (destroyed || targetSlot !== activeSlot || !accountJobIsCurrent(job)) return;
    const gen = ++foldersGen;
    const live = () => !destroyed && gen === foldersGen && targetSlot === activeSlot && accountJobIsCurrent(job);
    if (folderRefreshStatus !== "idle") folderRefreshStatus = "refreshing";
    try {
      const list = await api.folders(userId, targetSlot);
      if (!live()) return;
      folders = applyFolderOrder(list, loadFolderOrder(targetSlot));
      folderRefreshStatus = "idle";
    } catch {
      // Optional ordinary refresh: keep existing tabs. A refresh following a
      // confirmed write is different: the displayed list may be out of date.
      if (live() && folderRefreshStatus !== "idle") folderRefreshStatus = "failed";
    }
  }

  function publishFolderSnapshot(next: Folder[]) {
    foldersGen++;
    folders = applyFolderOrder(next, loadFolderOrder(activeSlot));
    folderRefreshStatus = "idle";
  }

  function reconcileFolderWrite(confirmedOrder?: number[]) {
    // The local order is already persisted by the manager. Preserve the
    // current membership/title data until a read issued after the ACK arrives.
    if (confirmedOrder) folders = applyFolderOrder(folders, confirmedOrder);
    folderRefreshStatus = "refreshing";
    void loadFolders();
  }

  function retryFolderRefresh() {
    if (folderRefreshStatus !== "failed" || destroyed || surfaceLocked || switchingAccount) return;
    void loadFolders();
  }

  // Writes share a queue so a slower request cannot undo a later drag on the server.
  // Only the order is optimistic. A rollback must keep live folder edits and new tabs.
  let folderWriteQueue: Promise<void> = Promise.resolve();
  let folderWritePending = $state(false);

  function enqueueFolderWrite(write: () => Promise<void>) {
    folderWritePending = true;
    const queued = folderWriteQueue.catch(() => {}).then(write).finally(() => {
      if (folderWriteQueue === queued) folderWritePending = false;
    });
    folderWriteQueue = queued;
    return queued;
  }

  function folderMembershipJobIsLive(slot: string, job: ReturnType<typeof startAccountJob>) {
    return !destroyed && activeSlot === slot && accountJobIsCurrent(job);
  }

  function stageFolderMembershipConfirmation(
    preview: FolderMembershipPreview,
    slot: string,
    selfId: number,
    fallbackTitle: string,
    mode: "add" | "move" = "add",
    sourceFolderId?: number,
    sourceFolderTitle?: string,
  ) {
    const folderTitle = folders.find((candidate) => candidate.id === preview.folderId)?.title ?? fallbackTitle;
    folderMembershipConfirmation = { preview, slot, selfId, folderTitle, mode, sourceFolderId, sourceFolderTitle };
  }

  function exactIdSet(actual: number[], expected: number[]) {
    if (actual.length !== expected.length) return false;
    const actualSet = new Set(actual);
    return actualSet.size === actual.length && expected.length === new Set(expected).size && expected.every((id) => actualSet.has(id));
  }

  async function commitFolderMembership(
    preview: FolderMembershipPreview,
    slot: string,
    selfId: number,
    job: ReturnType<typeof startAccountJob>,
    confirmExclusions: boolean,
    retryConflict = true,
    mode: "add" | "move" = "add",
    sourceFolderId?: number,
    sourceFolderTitle?: string,
    createUndo = true,
  ): Promise<FolderMembershipResult | null> {
    if (!folderMembershipJobIsLive(slot, job)) return null;
    if (preview.slot !== slot || preview.selfId !== selfId || preview.folderId < 2 || new Set(preview.peerIds).size !== preview.peerIds.length) {
      showToast("Предпросмотр папки устарел. Повторите действие из списка.", "error");
      return null;
    }
    let result;
    try {
      result = await api.applyFolderMembership(preview.token, confirmExclusions, slot);
    } catch (err) {
      if (!folderMembershipJobIsLive(slot, job)) return null;
      const code = errorCode(err);
      if (retryConflict && (code === "FOLDER_CONFLICT" || code === "FOLDER_CONFIRM_EXCLUSIONS")) {
        const fresh = await api.prepareFolderMembership(selfId, {
          folderId: preview.folderId,
          peerIds: preview.peerIds,
          operation: "add",
        }, slot);
        if (!folderMembershipJobIsLive(slot, job)) return null;
        if (fresh.slot !== slot || fresh.selfId !== selfId || fresh.folderId !== preview.folderId || fresh.generation !== preview.generation || !exactIdSet(fresh.peerIds, preview.peerIds)) return null;
        if (fresh.excludedIds.length > 0) {
          stageFolderMembershipConfirmation(fresh, slot, selfId,
            folders.find((candidate) => candidate.id === preview.folderId)?.title ?? "папку", mode, sourceFolderId, sourceFolderTitle);
          return null;
        }
        return await commitFolderMembership(fresh, slot, selfId, job, false, false, mode, sourceFolderId, sourceFolderTitle, createUndo);
      }
      throw err;
    }
    if (!folderMembershipJobIsLive(slot, job)) return null;
    void loadFolders(selfId, slot);
    if (folderMembershipConfirmation?.preview.token === preview.token) {
      folderMembershipConfirmation = null;
    }
    if (result.slot !== slot || result.generation !== preview.generation || result.folderId !== preview.folderId) {
      showToast("Аккаунт изменился во время операции. Список папок перечитан.", "error");
      return null;
    }
    if (result.uncertain) {
      showToast("Не удалось подтвердить изменение папки. Проверьте её перед повтором.", "error");
      return null;
    }
    if (!exactIdSet(result.confirmedIds, preview.peerIds)) {
      showToast(`Сервер подтвердил другой состав чатов в папке «${sanitizeDisplayLabel(folders.find((candidate) => candidate.id === preview.folderId)?.title ?? "папке")}». Папки перечитаны.`, "error");
      return null;
    }
    const added = new Set(result.delta.map((change) => change.peerId)).size;
    const already = result.unchangedIds.length;
    if (createUndo && added > 0 && result.undoToken) {
      archiveUndo = null;
      folderMembershipUndo = {
        slot,
        selfId,
        generation: result.generation,
        steps: [{ token: result.undoToken, folderId: preview.folderId, peerIds: result.delta.map((change) => change.peerId) }],
        added,
        already,
        folderTitle: folders.find((candidate) => candidate.id === preview.folderId)?.title ?? "папку",
      };
    } else if (createUndo) {
      showToast(already > 0 ? `Уже в папке: ${already}` : "Изменения не требуются", "ok");
    }
    return result;
  }

  function addPeersToFolder(folderId: number, peerIds: number[]) {
    const targetSlot = activeSlot;
    const selfId = me.id;
    const job = startAccountJob(targetSlot);
    const fallbackTitle = folders.find((candidate) => candidate.id === folderId)?.title ?? "папку";
    void enqueueFolderWrite(async () => {
      if (!folderMembershipJobIsLive(targetSlot, job)) return;
      try {
        const preview = await api.prepareFolderMembership(selfId, {
          folderId,
          peerIds: [...new Set(peerIds)],
          operation: "add",
        }, targetSlot);
        if (!folderMembershipJobIsLive(targetSlot, job)) return;
        if (preview.slot !== targetSlot || preview.selfId !== selfId || preview.folderId !== folderId || !Number.isSafeInteger(preview.generation) || !exactIdSet(preview.peerIds, [...new Set(peerIds)])) return;
        if (preview.excludedIds.length > 0) {
          stageFolderMembershipConfirmation(preview, targetSlot, selfId, fallbackTitle);
          return;
        }
        await commitFolderMembership(preview, targetSlot, selfId, job, false);
      } catch (err) {
        if (folderMembershipJobIsLive(targetSlot, job)) showToast(describeError(err), "error");
      }
    });
  }

  async function finishFolderMove(
    preview: FolderMembershipPreview,
    sourceFolderId: number,
    sourceFolderTitle: string,
    slot: string,
    selfId: number,
    job: ReturnType<typeof startAccountJob>,
    confirmExclusions = false,
  ) {
    const targetResult = await commitFolderMembership(preview, slot, selfId, job, confirmExclusions, true, "move", sourceFolderId, sourceFolderTitle, false);
    if (!targetResult || !folderMembershipJobIsLive(slot, job)) return;
    const targetTitle = folders.find((candidate) => candidate.id === preview.folderId)?.title ?? "папку";
    const targetAdded = new Set(targetResult.delta.map((change) => change.peerId)).size;
    let targetUndo = targetResult.undoToken
      ? [{ token: targetResult.undoToken, folderId: preview.folderId, peerIds: targetResult.delta.map((change) => change.peerId) }]
      : [];
    try {
      const sourcePreview = await api.prepareFolderMembership(selfId, {
        folderId: sourceFolderId,
        peerIds: preview.peerIds,
        operation: "remove",
      }, slot);
      if (!folderMembershipJobIsLive(slot, job)) return;
      if (sourcePreview.slot !== slot || sourcePreview.generation !== preview.generation || sourcePreview.selfId !== selfId ||
          sourcePreview.folderId !== sourceFolderId || !exactIdSet(sourcePreview.peerIds, preview.peerIds)) {
        throw new Error("Предпросмотр исходной папки устарел");
      }
      const sourceResult = await api.applyFolderMembership(sourcePreview.token, false, slot);
      if (!folderMembershipJobIsLive(slot, job)) return;
      void loadFolders(selfId, slot);
      const safeTarget = isStreamerActive() ? "целевую папку" : `«${sanitizeDisplayLabel(targetTitle)}»`;
      const safeSource = isStreamerActive() ? "исходную папку" : `«${sanitizeDisplayLabel(sourceFolderTitle)}»`;
      if (sourceResult.slot !== slot || sourceResult.generation !== preview.generation || sourceResult.folderId !== sourceFolderId) {
        showToast("Аккаунт изменился при перемещении. Состав обеих папок перечитан.", "error");
        return;
      }
      const accountedIds = [...new Set([...sourceResult.confirmedIds, ...sourceResult.unchangedIds])];
      if (sourceResult.uncertain || !exactIdSet(accountedIds, preview.peerIds)) {
        if (targetUndo.length) {
          archiveUndo = null;
          folderMembershipUndo = {
            slot,
            selfId,
            generation: targetResult.generation,
            steps: targetUndo,
            added: targetAdded,
            already: targetResult.unchangedIds.length,
            folderTitle: targetTitle,
            sourceFolderTitle,
          };
        }
        showToast(`Добавление в ${safeTarget} подтверждено, а состав ${safeSource} требует проверки.`, "error");
        return;
      }
      const sourceRemoved = new Set(sourceResult.delta.map((change) => change.peerId)).size;
      const sourceUnchanged = sourceResult.unchangedIds.length;
      if (sourceResult.undoToken && sourceRemoved > 0) {
        targetUndo = [{ token: sourceResult.undoToken, folderId: sourceFolderId, peerIds: sourceResult.delta.map((change) => change.peerId) }, ...targetUndo];
      }
      if (targetUndo.length) {
        archiveUndo = null;
        folderMembershipUndo = {
          slot,
          selfId,
          generation: sourceResult.generation,
          steps: targetUndo,
          added: targetAdded,
          already: targetResult.unchangedIds.length,
          folderTitle: targetTitle,
          sourceFolderTitle,
        };
      }
      if (sourceUnchanged > 0 && sourceRemoved > 0) {
        showToast(`Перемещено в ${safeTarget}: ${sourceRemoved} из ${safeSource} (осталось без изменений: ${sourceUnchanged})`, "ok");
      } else if (sourceUnchanged > 0 && sourceRemoved === 0) {
        showToast(`Добавлено в ${safeTarget}: ${targetAdded}. В ${safeSource} без изменений: ${sourceUnchanged}`, "ok");
      } else {
        showToast(`Перемещено в ${safeTarget}: ${sourceRemoved || sourceResult.confirmedIds.length} чатов из ${safeSource}`, "ok");
      }
    } catch (err) {
      if (!folderMembershipJobIsLive(slot, job)) return;
      void loadFolders(selfId, slot);
      if (targetUndo.length) {
        archiveUndo = null;
        folderMembershipUndo = {
          slot,
          selfId,
          generation: targetResult.generation,
          steps: targetUndo,
          added: targetAdded,
          already: targetResult.unchangedIds.length,
          folderTitle: targetTitle,
          sourceFolderTitle,
        };
      }
      const safeTarget = isStreamerActive() ? "целевую папку" : `«${sanitizeDisplayLabel(targetTitle)}»`;
      const safeSource = isStreamerActive() ? "исходную папку" : `«${sanitizeDisplayLabel(sourceFolderTitle)}»`;
      const targetSummary = targetAdded > 0
        ? `Добавлено в ${safeTarget} (${targetAdded})`
        : `В ${safeTarget} чаты уже были`;
      showToast(`${targetSummary}, но остались в ${safeSource}: ${describeError(err)}`, "error");
    }
  }

  function movePeersToFolder(folderId: number, peerIds: number[], sourceFolderId: number) {
    if (sourceFolderId < 2 || folderId < 2 || sourceFolderId === folderId) return;
    const targetSlot = activeSlot;
    const selfId = me.id;
    const job = startAccountJob(targetSlot);
    const sourceTitle = folders.find((candidate) => candidate.id === sourceFolderId)?.title ?? "исходной папке";
    const fallbackTitle = folders.find((candidate) => candidate.id === folderId)?.title ?? "папку";
    void enqueueFolderWrite(async () => {
      if (!folderMembershipJobIsLive(targetSlot, job)) return;
      try {
        const ids = [...new Set(peerIds)];
        const preview = await api.prepareFolderMembership(selfId, { folderId, peerIds: ids, operation: "add" }, targetSlot);
        if (!folderMembershipJobIsLive(targetSlot, job)) return;
        if (preview.slot !== targetSlot || preview.selfId !== selfId || preview.folderId !== folderId || !Number.isSafeInteger(preview.generation) || !exactIdSet(preview.peerIds, ids)) return;
        if (preview.excludedIds.length > 0) {
          stageFolderMembershipConfirmation(preview, targetSlot, selfId, fallbackTitle, "move", sourceFolderId, sourceTitle);
          return;
        }
        await finishFolderMove(preview, sourceFolderId, sourceTitle, targetSlot, selfId, job);
      } catch (err) {
        if (folderMembershipJobIsLive(targetSlot, job)) showToast(describeError(err), "error");
      }
    });
  }

  async function confirmFolderMembership() {
    const pending = folderMembershipConfirmation;
    if (!pending || pending.slot !== activeSlot) return;
    const job = startAccountJob(pending.slot);
    await enqueueFolderWrite(async () => {
      if (!folderMembershipJobIsLive(pending.slot, job)) return;
      try {
        if (pending.mode === "move" && pending.sourceFolderId !== undefined && pending.sourceFolderTitle) {
          await finishFolderMove(pending.preview, pending.sourceFolderId, pending.sourceFolderTitle, pending.slot, pending.selfId, job, true);
        } else {
          await commitFolderMembership(pending.preview, pending.slot, pending.selfId, job, true);
        }
      } catch (err) {
        if (folderMembershipJobIsLive(pending.slot, job)) showToast(describeError(err), "error");
      }
    });
  }

  async function undoFolderMembership() {
    const pending = folderMembershipUndo;
    if (!pending || pending.slot !== activeSlot) return;
    const stepTokens = pending.steps.map((step) => step.token);
    if (activeFolderUndoRequests.some((entry) => stepTokens.some((token) => entry.tokens.has(token)))) return;
    const request = { tokens: new Set(stepTokens) };
    const targetSelfId = pending.selfId;
    activeFolderUndoRequests = [...activeFolderUndoRequests, request];
    const job = startAccountJob(pending.slot);
    try {
      await enqueueFolderWrite(async () => {
        if (!folderMembershipJobIsLive(pending.slot, job)) return;
        for (const step of pending.steps) {
          const result = await api.undoFolderMembership(step.token, pending.slot);
          if (!folderMembershipJobIsLive(pending.slot, job)) return;
          void loadFolders(targetSelfId, pending.slot);
          if (result.slot !== pending.slot || result.generation !== pending.generation || result.folderId !== step.folderId) {
            if (folderMembershipUndo?.steps[0]?.token === step.token) {
              folderMembershipUndo = null;
            }
            showToast("Аккаунт или папка изменились при отмене. Состав папок перечитан.", "error");
            return;
          }
          if (result.uncertain || !exactIdSet(result.confirmedIds, step.peerIds)) {
            if (folderMembershipUndo?.steps[0]?.token === step.token) {
              folderMembershipUndo = { ...folderMembershipUndo, retryable: true };
            }
            const sourceHint = pending.sourceFolderTitle
              ? ` перемещения из ${isStreamerActive() ? "исходной папки" : `«${sanitizeDisplayLabel(pending.sourceFolderTitle)}»`}`
              : "";
            showToast(`Не удалось подтвердить отмену${sourceHint}. Состав папок перечитан — можно повторить.`, "error");
            return;
          }
          if (folderMembershipUndo?.steps[0]?.token === step.token) {
            const remaining = folderMembershipUndo.steps.slice(1);
            folderMembershipUndo = remaining.length ? { ...folderMembershipUndo, steps: remaining, retryable: false } : null;
          }
        }
        showToast(pending.sourceFolderTitle ? "Перемещение отменено" : "Изменения в папке отменены", "ok");
      });
    } catch (err) {
      if (folderMembershipJobIsLive(pending.slot, job)) {
        void loadFolders(targetSelfId, pending.slot);
        if (folderMembershipUndo && request.tokens.has(folderMembershipUndo.steps[0]?.token ?? "")) {
          folderMembershipUndo = { ...folderMembershipUndo, retryable: true };
        }
        showToast(describeError(err), "error");
      }
    } finally {
      activeFolderUndoRequests = activeFolderUndoRequests.filter((entry) => entry !== request);
    }
  }

  let folderReorderSeq = 0;
  let confirmedFolderOrder: number[] | null = null;

  function handleReorderFolders(order: number[]) {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    const selfId = me.id;
    const seq = ++folderReorderSeq;
    confirmedFolderOrder ??= folders.map((f) => f.id);
    folders = applyFolderOrder(folders, order);
    saveFolderOrder(targetSlot, order);
    const live = () => !destroyed && activeSlot === targetSlot && accountJobIsCurrent(job);
    enqueueFolderWrite(async () => {
      if (!live()) return;
      try {
        await api.reorderFolders(selfId, order, targetSlot);
        if (!live()) return;
        // The endpoint returns a snapshot. Only the order was changed by this write.
        confirmedFolderOrder = order;
      } catch (err) {
        if (!live() || seq !== folderReorderSeq) return;
        const previous = confirmedFolderOrder ?? [];
        saveFolderOrder(targetSlot, previous);
        folders = applyFolderOrder(folders, previous);
        showToast(describeError(err), "error");
      } finally {
        if (live() && seq === folderReorderSeq) confirmedFolderOrder = null;
      }
    });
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
  let morphFrame: number | null = null;
  let morphTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelSidebarMorph() {
    if (morphFrame !== null) cancelAnimationFrame(morphFrame);
    if (morphTimer !== null) clearTimeout(morphTimer);
    morphFrame = null;
    morphTimer = null;
  }

  let lastCompact = loadWidth() < SNAP_W;

  // Wide windows keep the chat's profile as a third column, as Telegram
  // Desktop does; closing it there is remembered. Users can resize its width
  // or toggle a wider horizontal layout directly from the Info header.
  const DOCK_KEY = "project_alpha.infoDocked";
  const INFO_W_KEY = "project_alpha.infoWidth";
  const INFO_HORIZ_KEY = "project_alpha.infoHorizontal";
  const DOCK_MIN_WINDOW = 1360;
  const DOCK_W = 340;
  const INFO_HORIZ_W = 600;

  function loadDock(): boolean {
    try {
      return localStorage.getItem(DOCK_KEY) !== "0";
    } catch {
      return true;
    }
  }

  function loadInfoWidth(): number | null {
    try {
      const raw = Number(localStorage.getItem(INFO_W_KEY));
      if (Number.isFinite(raw) && raw >= INFO_MIN_W && raw <= INFO_MAX_W) return Math.round(raw);
    } catch {
      // ignore
    }
    return null;
  }

  function loadInfoHorizontal(): boolean {
    try {
      return localStorage.getItem(INFO_HORIZ_KEY) === "1";
    } catch {
      return false;
    }
  }

  let dockWanted = $state(loadDock());
  const savedInfoWidth = loadInfoWidth();
  let infoWidth = $state(savedInfoWidth ?? DOCK_W);
  let customInfoWidth = $state(savedInfoWidth !== null);
  let infoHorizontal = $state(loadInfoHorizontal());
  let infoResizing = $state(false);
  let infoDragStartX = 0;
  let infoDragStartW = DOCK_W;
  let preDragInfoWidth = DOCK_W;
  let preDragInfoHorizontal = false;

  function persistInfoWidth(w: number) {
    const clamped = Math.max(INFO_MIN_W, Math.min(INFO_MAX_W, Math.round(w)));
    infoWidth = clamped;
    customInfoWidth = true;
    try {
      localStorage.setItem(INFO_W_KEY, String(clamped));
    } catch {
      // ignore
    }
  }

  function toggleInfoHorizontal() {
    infoHorizontal = !(infoHorizontal || panelWidth >= 480);
    try {
      localStorage.setItem(INFO_HORIZ_KEY, infoHorizontal ? "1" : "0");
    } catch {
      // ignore
    }
    // A first-use sheet displays 560px even though the unsaved dock width
    // starts at 340px. Switching modes must commit the selected target.
    persistInfoWidth(infoHorizontal ? Math.max(infoWidth, INFO_HORIZ_W) : DOCK_W);
  }

  const wide = $derived(winW >= DOCK_MIN_WINDOW);
  // The account profile is a separate task from the current conversation.
  // Give it the same centered sheet on every window size.
  const ownProfileOverlay = $derived(infoId !== null && infoProfile);
  /** What the docked column shows, or null when there is none. */
  const dockId = $derived(
    !wide || ownProfileOverlay || !dockWanted
      ? null
      : (infoId ??
          (dockWanted && active && active.kind !== "saved" ? active.id : null)),
  );
  const panelPeerId = $derived(dockId ?? infoId);
  let infoPanel = $state<ReturnType<typeof InfoPanelComponent>>();
  let infoLayer = $state<HTMLDivElement>();
  let previousOwnProfileOverlay = false;

  $effect.pre(() => {
    const own = ownProfileOverlay;
    const leavingOwnProfile = previousOwnProfileOverlay && !own;
    previousOwnProfileOverlay = own;
    if (!leavingOwnProfile || !infoLayer) return;
    // The automatic dock can return in this same update. Keep the retiring
    // sheet in its old rectangle, independent of the new grid columns.
    const layer = infoLayer;
    const bounds = layer.getBoundingClientRect();
    const parent = layer.parentElement?.getBoundingClientRect();
    Object.assign(layer.style, {
      gridArea: "auto",
      inset: "auto",
      left: `${bounds.left - (parent?.left ?? 0)}px`,
      top: `${bounds.top - (parent?.top ?? 0)}px`,
      width: `${bounds.width}px`,
      height: `${bounds.height}px`,
      margin: "0",
      pointerEvents: "none",
    });
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && layer.contains(focused)) focused.blur();
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
  });

  function resizeWindow() {
    const width = window.innerWidth;
    if (wide && width < DOCK_MIN_WINDOW) {
      // Carry an active profile task into the overlay. A passive dock must
      // never cover the conversation just because the window became smaller.
      if (infoId === null && dockId !== null && infoPanel?.hasOpenContent()) infoId = dockId;
      infoResizing = false;
    } else if (!wide && width >= DOCK_MIN_WINDOW && dockWanted && !infoProfile && active?.kind !== "saved" && infoId === active?.id) {
      infoId = null;
    }
    winW = width;
    winH = window.innerHeight;
  }

  function resizeInfoOverlay(width: number) {
    persistInfoWidth(width);
    const horizontal = width >= 480;
    if (infoHorizontal === horizontal) return;
    infoHorizontal = horizontal;
    try {
      localStorage.setItem(INFO_HORIZ_KEY, horizontal ? "1" : "0");
    } catch {
      // The new width still applies for this session.
    }
  }

  function setDock(on: boolean) {
    dockWanted = on;
    try {
      localStorage.setItem(DOCK_KEY, on ? "1" : "0");
    } catch {
      // Not persisted; ignore.
    }
  }

  function setProfilePinned(peer: number, pinned: boolean) {
    if (!wide || ownProfileOverlay || panelPeerId !== peer || chatObscured) return;
    infoId = pinned && active?.id === peer && active.kind !== "saved" ? null : peer;
    setDock(pinned);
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

  function closeInfoPanel() {
    const wasDocked = dockId !== null;
    infoId = null;
    infoProfile = false;
    if (wasDocked) setDock(false);
  }

  const {
    sidebarCap, sidebarW, compact, floating, renderedSidebarW,
    maxDockW, effectiveDockW, splitVisible, maxSplitW,
  } = $derived(paneLayout({
    width: winW,
    sidebar: want,
    minimumSidebar: minSidebarW,
    snap: resizing ? (lastCompact ? SNAP_EXPAND_W : SNAP_COLLAPSE_W) : SNAP_W,
    forum: forumSidebarOpen && activeForum?.mode === "ready",
    infoWidth: dockId === null ? null : infoWidth,
    split: Boolean(active && splitDialog),
  }));
  const effectiveMaxSidebarW = $derived(sidebarCap < minSidebarW ? COMPACT_W : sidebarCap);
  const effectiveSplitW = $derived(Math.max(MIN_CHAT_W, Math.min(splitWidth, maxSplitW)));
  const panelWidth = $derived(dockId !== null ? effectiveDockW : customInfoWidth ? infoWidth : 560);

  function openMessageProfile(id: number) {
    if (!Number.isSafeInteger(id) || id === 0) return;
    infoProfile = false;
    infoId = id;
  }

  let dockDragFrame = 0;
  let pendingDockWidth: number | null = null;
  function flushDockDrag() {
    if (dockDragFrame) cancelAnimationFrame(dockDragFrame);
    dockDragFrame = 0;
    if (pendingDockWidth !== null) {
      if (pendingDockWidth !== effectiveDockW) {
        infoWidth = pendingDockWidth;
        infoHorizontal = pendingDockWidth >= 480;
      }
      pendingDockWidth = null;
    }
  }

  function dockDragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    infoResizing = true;
    infoDragStartX = event.clientX;
    infoDragStartW = effectiveDockW;
    preDragInfoWidth = infoWidth;
    preDragInfoHorizontal = infoHorizontal;
    pendingDockWidth = null;
  }

  function dockDragMove(event: PointerEvent) {
    if (!infoResizing) return;
    const dx = infoDragStartX - event.clientX;
    pendingDockWidth = Math.max(INFO_MIN_W, Math.min(maxDockW, Math.round(infoDragStartW + dx)));
    if (!dockDragFrame) dockDragFrame = requestAnimationFrame(flushDockDrag);
  }

  function dockDragEnd(event: PointerEvent) {
    if (!infoResizing) return;
    flushDockDrag();
    infoResizing = false;
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
    persistInfoWidth(infoWidth);
    try {
      localStorage.setItem(INFO_HORIZ_KEY, infoHorizontal ? "1" : "0");
    } catch {
      // ignore
    }
  }

  function dockDragCancel(event?: PointerEvent) {
    if (!infoResizing) return;
    if (dockDragFrame) cancelAnimationFrame(dockDragFrame);
    dockDragFrame = 0;
    pendingDockWidth = null;
    infoResizing = false;
    infoWidth = preDragInfoWidth;
    infoHorizontal = preDragInfoHorizontal;
    if (event?.currentTarget instanceof HTMLElement) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // ignore
      }
    }
  }


  $effect(() => {
    const currentCompact = compact;
    if (currentCompact !== lastCompact) {
      lastCompact = currentCompact;
      cancelSidebarMorph();
      const animate = isUiMotionAllowed();
      morphing = animate;
      if (!animate) return;
      // Time --dur-layout from the first painted frame. Rendering a long list
      // can otherwise eat the last frames of the staggered compact controls.
      morphFrame = requestAnimationFrame(() => {
        morphFrame = null;
        morphTimer = setTimeout(() => {
          morphTimer = null;
          morphing = false;
        }, uiMotionDuration(280));
      });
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
  let preDragWant = DEFAULT_W;
  let sidebarPointerId: number | null = null;
  let sidebarDragFrame = 0;
  let pendingSidebarWidth: number | null = null;

  function flushSidebarDrag() {
    if (sidebarDragFrame) cancelAnimationFrame(sidebarDragFrame);
    sidebarDragFrame = 0;
    if (pendingSidebarWidth !== null) want = pendingSidebarWidth;
    pendingSidebarWidth = null;
  }

  onDestroy(() => {
    if (sidebarDragFrame) cancelAnimationFrame(sidebarDragFrame);
    if (splitDragFrame) cancelAnimationFrame(splitDragFrame);
    if (dockDragFrame) cancelAnimationFrame(dockDragFrame);
  });

  function dragStart(event: PointerEvent) {
    if (event.button !== 0) return;
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    } catch {
      // Synthetic PointerEvents in unit tests may not have an active pointerId.
    }
    dragMoved = false;
    preDragWant = want;
    sidebarPointerId = event.pointerId;
    dragStartX = event.clientX;
    resizing = true;
  }

  function dragMove(event: PointerEvent) {
    if (!resizing || event.pointerId !== sidebarPointerId) return;
    if (!dragMoved && Math.abs(event.clientX - dragStartX) < 1) return;
    dragMoved = true;
    const inset = floating ? 8 : 0;
    pendingSidebarWidth = Math.round(event.clientX - inset);
    if (!sidebarDragFrame) sidebarDragFrame = requestAnimationFrame(flushSidebarDrag);
  }

  function dragCancel(event?: PointerEvent) {
    if (!resizing || (event && event.pointerId !== sidebarPointerId)) return;
    if (sidebarDragFrame) cancelAnimationFrame(sidebarDragFrame);
    sidebarDragFrame = 0;
    pendingSidebarWidth = null;
    want = preDragWant;
    resizing = false;
    dragMoved = false;
    sidebarPointerId = null;
    const target = event?.currentTarget;
    if (target instanceof HTMLElement) {
      if (event) {
        try {
          target.releasePointerCapture(event.pointerId);
        } catch {
          // ignore
        }
      }
      if (document.activeElement === target) target.blur();
    }
  }

  function dragEnd(event?: PointerEvent) {
    if (!resizing || (event && event.pointerId !== sidebarPointerId)) return;
    flushSidebarDrag();
    const didMove = dragMoved;
    const width = sidebarW;
    resizing = false;
    dragMoved = false;
    sidebarPointerId = null;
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

  // The startup cache can overlap a resync triggered by the event channel.
  const dialogPages = new Set<DialogPageChanges>();
  function beginDialogPage() {
    const changes = new DialogPageChanges();
    dialogPages.add(changes);
    return changes;
  }

  // Keep the immutable list itself while a page is in flight. Only index a
  // second list if live updates actually arrived before the response.
  function mergePage(page: Dialog[], snapshot: Dialog[], changes: DialogPageChanges, authoritative = false) {
    const byId = new Map<number, Dialog>();
    for (const row of dialogs) byId.set(row.id, row);
    const initial = snapshot === dialogs ? byId : new DialogUpdates(snapshot);
    const merged = new Map<number, Dialog>();
    for (const raw of page) {
      const row = applyPendingDialogFlags(raw, !authoritative);
      const result = changes.merge(
        row, merged.get(row.id) ?? byId.get(row.id), initial.get(row.id),
        outboxMutations.isDeleted(row.id, row.lastId),
      );
      merged.set(row.id, result);
      if (authoritative && !changes.hasMutedObservation(row.id)) {
        // The first accepted authoritative observation since a request began
        // fences its competing snapshot. A cache-only page cannot retire a
        // fresh profile read, and a live/profile/ACK observation in this page's
        // ledger has already superseded the page's raw mute value.
        profileMuteReads.delete(row.id);
        for (const other of dialogPages) {
          if (other !== changes) other.observeMuted(row.id, result.muted);
        }
      }
    }
    return { byId, merged, initial };
  }

  function upsertPage(byId: Map<number, Dialog>, merged: Map<number, Dialog>) {
    for (const row of merged.values()) byId.set(row.id, row);
    return byId.values();
  }

  async function loadPage(reset: boolean, job = startAccountJob(activeSlot)) {
    // Queued pages belong to the same visit, even after A → B → A.
    if (destroyed || !accountJobIsCurrent(job)) return;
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
    const changes = beginDialogPage();
    const snapshot = dialogs;
    if (!reset && resyncId === 0 && pendingResyncId === 0 && !cachedExhausted) {
      loading = true;
      error = "";
      const gen = ++pageGen;
      const slot = activeSlot;
      try {
        const more = await api.cachedDialogs(slot, cachedOffset, CACHED_DIALOGS_PAGE);
        if (gen !== pageGen || slot !== activeSlot) return;
        if (changes.overflow) {
          queueMicrotask(() => loadPage(false, job));
          return;
        }
        const { byId, merged } = mergePage(more, snapshot, changes);
        dialogs = pinOrder(upsertPage(byId, merged));
        cachedOffset += more.length;
        cachedExhausted = more.length < CACHED_DIALOGS_PAGE;
      } catch {
        if (gen === pageGen) cachedExhausted = true;
      } finally {
        dialogPages.delete(changes);
        if (gen === pageGen) loading = false;
        if (gen === pageGen && resetRequested) {
          resetRequested = false;
          queueMicrotask(() => loadPage(true, job));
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
      if (changes.overflow) {
        resetRequested = true;
        return;
      }
      // Pages UPSERT into the current list: pins and the old tail survive
      // until the full generation is done. Only its canonical snapshot may
      // replace the whole list, never a lone page 1 or a retry's last page.
      const { byId, merged, initial } = mergePage(page.dialogs, snapshot, changes, true);
      const previousDepth = dialogs.length;
      if (pendingResyncId !== 0 && page.resync_id === pendingResyncId) {
        for (const id of merged.keys()) pendingResyncIds.add(id);
        const all = upsertPage(byId, merged);
        if (page.done) {
          const kept: Dialog[] = [];
          for (const row of all) {
            if (pendingResyncIds.has(row.id) || row.id === activeId || row.lastDate >= pendingResyncStartedAt) kept.push(row);
          }
          resyncId = page.resync_id;
          pendingResyncId = 0;
          pendingResyncIds.clear();
          cachedExhausted = true;
          dialogs = pinOrder(kept);
        } else {
          dialogs = pinOrder(all);
        }
      } else if (page.resync_id !== resyncId) {
        if (page.start !== 0) {
          // A foreign tail cannot establish a complete generation, even when done.
          pendingResyncId = 0;
          pendingResyncIds.clear();
          dialogs = pinOrder(upsertPage(byId, merged));
        } else if (page.done) {
          // Single-page complete resync: safe to replace the list atomically.
          const cutoff = Math.floor(Date.now() / 1000) - 5;
          resyncId = page.resync_id;
          pendingResyncId = 0;
          pendingResyncIds.clear();
          cachedExhausted = true;
          for (const prev of dialogs) {
            if (!merged.has(prev.id) && (prev.id === activeId || prev.lastDate >= cutoff ||
                initial.get(prev.id)?.lastId !== prev.lastId)) merged.set(prev.id, prev);
          }
          dialogs = pinOrder(merged.values());
        } else {
          // Incomplete new generation: keep cached/saved dialogs visible until
          // `page.done === true` so a mid-sync disconnect never wipes the cache.
          pendingResyncId = page.resync_id;
          pendingResyncStartedAt = Math.floor(Date.now() / 1000);
          pendingResyncIds = new Set(merged.keys());
          if (snapshot !== dialogs) {
            for (const row of dialogs) {
              if (initial.get(row.id)?.lastId !== row.lastId) pendingResyncIds.add(row.id);
            }
          }
          dialogs = pinOrder(upsertPage(byId, merged));
          pendingDepth = Math.max(pendingDepth, previousDepth);
        }
      } else if (page.done && page.start === 0) {
        if (snapshot !== dialogs) {
          for (const row of dialogs) {
            if (!merged.has(row.id) && initial.get(row.id)?.lastId !== row.lastId) merged.set(row.id, row);
          }
        }
        dialogs = pinOrder(merged.values());
      } else {
        dialogs = pinOrder(upsertPage(byId, merged));
      }
      done = page.done;
      if (pendingDepth > 0) {
        const fetchedCount = pendingResyncId !== 0 ? pendingResyncIds.size : dialogs.length;
        if (page.done || fetchedCount >= pendingDepth) pendingDepth = 0;
        else queueMicrotask(() => loadPage(false, job));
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
      dialogPages.delete(changes);
      if (gen === pageGen) loading = false;
      if (gen === pageGen && resetRequested) {
        resetRequested = false;
        queueMicrotask(() => loadPage(true, job));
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

  function loadInitialCache(job: ReturnType<typeof startAccountJob>) {
    const changes = beginDialogPage();
    return api
      .cachedDialogs(job.slot, 0, CACHED_DIALOGS_PAGE)
      .then((cached) => {
        if (destroyed || !accountJobIsCurrent(job) || changes.overflow) return;
        if (resyncId === 0 && pendingResyncId === 0) {
          const byId = new Map<number, Dialog>();
          for (const row of cached) {
            byId.set(row.id, changes.merge(applyPendingDialogFlags(row), undefined, undefined,
              outboxMutations.isDeleted(row.id, row.lastId)));
          }
          for (const existing of dialogs) byId.set(existing.id, existing);
          dialogs = pinOrder(byId.values());
          cachedOffset = cached.length;
          cachedExhausted = cached.length < CACHED_DIALOGS_PAGE;
        }
      })
      .catch(() => {
        if (!destroyed && accountJobIsCurrent(job)) cachedExhausted = true;
      })
      .finally(() => dialogPages.delete(changes));
  }

  function start() {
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
    // Keep the bundled list off the initial dialog-list path. Chat and
    // InfoPanel still import it statically before handling a link.
    if (prefs.autoUpdateTrackingFilter) {
      filterTimer = setTimeout(() => {
        filterTimer = null;
        if (prefs.autoUpdateTrackingFilter) void refreshFilter(true);
      }, 5000);
    }

    const initSettingsJob = startAccountJob(activeSlot);
    void api
      .getSettings()
      .then((s) => {
        if (accountJobIsCurrent(initSettingsJob)) acceptSettings(s);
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

    void startDialogs();
  }

  // A subscription covers all slots for the lifetime of this view. Share a
  // pending registration across retries, but let a failed one be replaced.
  let subscribing: Promise<string> | null = null;
  function ensureEventSubscription(): Promise<string> {
    if (unsubscribeEvents) return Promise.resolve("");
    if (!subscribing) {
      let live = true;
      subscribing = api.subscribe((events) => {
        if (live) onevents(events);
      }).then((unsub) => {
        if (destroyed) unsub();
        else unsubscribeEvents = unsub;
        return "";
      }, (err) => {
        live = false;
        return describeError(err);
      }).finally(() => { subscribing = null; });
    }
    return subscribing;
  }

  // Rollback must work offline, including when logout interrupted startup.
  // Preserve an already loaded account's rows, paging position and drafts.
  async function startDialogs() {
    const startSlot = activeSlot;
    const job = startAccountJob(startSlot);
    const cachedPromise = cachedOffset || resyncId || pendingResyncId
      ? undefined : loadInitialCache(job);
    const sharedRegistration = subscribing !== null;
    let [subscriptionError] = await Promise.all([ensureEventSubscription(), cachedPromise]);
    if (destroyed || !accountJobIsCurrent(job)) return;
    // A registration started before rollback may have failed in the meantime.
    // Give this visit one attempt of its own, without duplicating a live stream.
    if (subscriptionError && sharedRegistration) {
      subscriptionError = await ensureEventSubscription();
      if (destroyed || !accountJobIsCurrent(job)) return;
    }
    await loadPage(true);
    if (destroyed || !accountJobIsCurrent(job)) return;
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
    const top: Dialog[] = [];
    for (const dialog of dialogs) {
      if (!dialog.archived) top.push(dialog);
      if (top.length === PREFETCH_CHATS) break;
    }
    if (top.length === 0) return;
    if (top.length > 1 && !(await waitPrefetch(PREFETCH_INITIAL_DELAY_MS, job))) return;
    for (let i = 0; i < top.length; i += 1) {
      if (destroyed || !prefs.prefetchChats || !pageVisible() || !accountJobIsCurrent(job)) return;
      if (i > 0 && !(await waitPrefetch(PREFETCH_STAGGER_MS, job))) return;
      if (destroyed || !prefs.prefetchChats || !pageVisible() || !accountJobIsCurrent(job)) return;
      const dialog = top[i];
      try {
        await runHistoryPrefetchFlight(
          { slot: job.slot, generation: job.epoch, peerId: dialog.id, limit: PREFETCH_PAGE },
          () => api.prefetchHistory(dialog.id, PREFETCH_PAGE, job.slot),
        );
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
        const target = findDialog(dialogs, entry.peerId) ?? localDialogFor(entry.peerId);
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
    if (event.defaultPrevented || (event.button !== 3 && event.button !== 4)) return;
    if (editorCovered || modalOpen() || stepNavHistory(event.button === 3 ? -1 : 1)) event.preventDefault();
  }

  // Only the most recent visit may publish its snapshot; a live status
  // received after that request also supersedes it, even for the same peer.
  let pendingOpenPresence: { peerId: number } | null = null;

  function open(dialog: Dialog, messageId?: number, topicId?: number) {
    if (topicId != null && (!isPossibleForum(dialog) || !Number.isSafeInteger(topicId) ||
        topicId < GENERAL_TOPIC_ID || topicId > 0x7fffffff ||
        (activeForum?.peerId === dialog.id && activeForum.mode === "ordinary"))) {
      showToast("Тема недоступна");
      return;
    }
    if (!findDialog(dialogs, dialog.id)) {
      if (dialog.kind === "channel" && localDialogFor(dialog.id)) {
        rememberLocalPreview(dialog);
      } else {
        dialogs = insertUnpinnedByDate(dialogs, applyPendingDialogFlags(dialog));
      }
    }
    if (parkedMainChat && (
      parkedMainChat.slot !== activeSlot ||
      parkedMainChat.dialog.id !== dialog.id ||
      (parkedMainChat.topic !== null && topicId == null) ||
      (topicId != null && parkedMainChat.topic?.id !== topicId)
    )) {
      parkedMainChat = null;
    }
    navGen++;
    cancelPrimaryJump();
    if (topicId != null) {
      pendingTopicTarget = { slot: activeSlot, peerId: dialog.id, topicId, messageId };
    } else {
      jumpTo = messageJump(activeSlot, dialog.id, messageId);
      if (jumpTo) forumTopicId = null;
    }
    if (dialog.id === splitPeerId) {
      splitChat?.flushDraft();
      splitPeerId = null;
    }
    activeId = dialog.id;
    if (pendingTopicTarget && activeForum?.mode === "ready") applyPendingTopic(activeForum);
    pushNavHistory(activeSlot, dialog.id);
    recordRecentChat(activeSlot, dialog.id);
    infoId = null;
    infoProfile = false;
    // The list's status may be minutes old; ask for the current one.
    pendingOpenPresence = null;
    if (dialog.kind === "user") {
      const job = startAccountJob(activeSlot);
      const request = { peerId: dialog.id };
      pendingOpenPresence = request;
      api.peerPresence(dialog.id, job.slot).then(
        (presence) => {
          if (presence && pendingOpenPresence === request && !destroyed && accountJobIsCurrent(job) &&
              (online || presence.kind !== "online")) {
            for (const changes of dialogPages) changes.observePresence(dialog.id, presence);
            patch(dialog.id, { presence });
          }
        },
        () => {},
      ).finally(() => { if (pendingOpenPresence === request) pendingOpenPresence = null; });
    }
  }

  function patch(id: number, change: Partial<Dialog>) {
    const at = dialogs.findIndex((row) => row.id === id);
    if (at < 0) return;
    const current = dialogs[at];
    if ((Object.keys(change) as (keyof Dialog)[]).every((key) => Object.is(current[key], change[key]))) return;
    const next = [...dialogs];
    patchIn(next, id, change, at);
    dialogs = next;
  }

  function onread(id: number) {
    patch(id, { unread: 0, unreadMark: false });
  }

  /** Bumped to rebuild the open chat (e.g. after its history was cleared). */
  /**
   * Forces Chat to remount when a cached history refresh or gap change invalidates
   * the currently mounted window.
   */
  let pendingDelete = $state.raw<{ kind: "clear" | "delete"; dialog: Dialog; job: ReturnType<typeof startAccountJob>; canRevoke: boolean } | null>(null);
  let pendingDeleteError = $state("");
  let forwarding = $state<{
    from: number;
    ids: number[];
    sourceChat?: ReturnType<typeof ChatComponent>;
    dropAuthor?: boolean;
    requireConfirmation?: boolean;
  } | null>(null);
  let forwardRequestInFlight = false;

  /** Bounded dedup set so replayed older incoming events never double-bump unread. */
  const recentDeliveries = new Map<string, "partial" | "complete">();
  // A short send acknowledgement may follow the corresponding live mutation.
  // Keep a bounded, account-local record for panes opened during that interval.
  const outboxMutations = new OutboxConfirmations();
  function currentOutboxEvent(event: UiEvent): UiEvent {
    outboxMutations.remember(event);
    if (event.type !== "outgoingQueue" || !event.messages.length) return event;
    const account = activeSlot;
    const { peerId, topicId } = event;
    const recovered = (message: Message) => {
      if (destroyed || activeSlot !== account) return;
      applyAccountEvents([{ account, event: { type: "outgoingQueue", peerId, topicId, messages: [message] } }]);
    };
    const messages = event.messages.flatMap((row) => {
      const current = outboxMutations.current(account, peerId, row, recovered);
      return current ? [current] : [];
    });
    return { ...event, messages };
  }

  const pendingDialogFlags = new SvelteMap<number, { archived?: boolean; muted?: boolean }>();
  function rememberPendingDialogFlags(id: number, observed: { archived?: boolean; muted?: boolean }) {
    const previous = pendingDialogFlags.get(id);
    pendingDialogFlags.delete(id);
    pendingDialogFlags.set(id, { ...previous, ...observed });
    // Read-only profiles may visit peers well beyond the resident dialog list.
    // Keep a bounded, account-local observation cache for those missing rows.
    if (pendingDialogFlags.size > 2000) {
      const oldest = pendingDialogFlags.keys().next().value;
      if (oldest !== undefined) pendingDialogFlags.delete(oldest);
    }
  }

  // Only jobs still in flight are retained. Identical concurrent user intents
  // share one result; a later live observation invalidates a delayed ACK.
  type MuteWrite = { muted: boolean; job: ReturnType<typeof startAccountJob>; promise: Promise<boolean | undefined> };
  const muteWrites = new Map<number, MuteWrite>();
  const profileMuteReads = new Map<number, symbol>();

  function observePeerMuted(id: number, muted: boolean) {
    for (const changes of dialogPages) changes.observeMuted(id, muted);
    if (findDialog(dialogs, id)) patch(id, { muted });
    else rememberPendingDialogFlags(id, { muted });
    patchStoryMeta(id, { muted });
  }

  // A freshly fetched profile outranks the cache, but not an intervening
  // authoritative page, local write or live event (even one with no row change).
  function beginProfileMuteRead(id: number): (muted?: boolean) => boolean | undefined {
    const job = startAccountJob(activeSlot);
    const token = Symbol();
    const writing = muteWrites.has(id);
    profileMuteReads.set(id, token);
    const owner = () => !destroyed && accountJobIsCurrent(job) && activeSlot === job.slot;
    return (muted) => {
      if (profileMuteReads.get(id) !== token) return owner() ? currentPeerMuted(id) : undefined;
      profileMuteReads.delete(id);
      if (!owner()) return undefined;
      if (typeof muted === "boolean" && !writing) observePeerMuted(id, muted);
      return currentPeerMuted(id);
    };
  }
  function currentPeerMuted(id: number) {
    return findDialog(dialogs, id)?.muted ?? pendingDialogFlags.get(id)?.muted;
  }
  // A read can precede the first row, including a peer on the next page.
  // Keep only the latest count per missing peer, up to the paging budget.
  const pendingInboxReads = new Map<number, number>();
  let locallyViewedByPeer = $state<Record<number, number>>({});

  function applyPendingDialogFlags(dialog: Dialog, applyMuted = true): Dialog {
    const pending = pendingDialogFlags.get(dialog.id);
    const unread = pendingInboxReads.get(dialog.id);
    if (unread !== undefined) {
      pendingInboxReads.delete(dialog.id);
      dialog = applyInboxRead(dialog, unread);
    }
    if (!pending) return dialog;
    pendingDialogFlags.delete(dialog.id);
    return {
      ...dialog,
      archived: pending.archived ?? dialog.archived,
      muted: applyMuted ? (pending.muted ?? dialog.muted) : dialog.muted,
    };
  }

  function markLocallyViewed(peerId: number, maxId: number) {
    if (maxId <= 0) return;
    if ((locallyViewedByPeer[peerId] ?? 0) < maxId) {
      locallyViewedByPeer = { ...locallyViewedByPeer, [peerId]: maxId };
      markLocallyViewedPeer(activeSlot, peerId, maxId);
    }
  }

  // Detach in-flight pages immediately. A failed logout keeps the rows but
  // must not have to wait for a previous visit's network request to finish.
  function invalidateDialogPages() {
    pageGen++;
    resetRequested = false;
    loading = false;
    dialogPages.clear();
  }

  /** Drops every account-owned overlay/job target along with the list. */
  function resetForAccountChange() {
    storiesGroups = [];
    activeStoryPeerId = null;
    activeStoryScope = "main";
    resolvedMentionCache = {};
    visibleDialogs = undefined;
    navHistory = [];
    navCursor = -1;
    recentDeliveries.clear();
    draftOwners.clear();
    outboxMutations.clear();
    previewRequests.clear();
    invalidateDialogPages();
    pendingInboxReads.clear();
    pendingDialogFlags.clear();
    muteWrites.clear();
    profileMuteReads.clear();
    pendingOpenPresence = null;
    locallyViewedByPeer = {};
    localChannelRows = [];
    localListLoaded = false;
    localPreviews = [];
    ++localListRevision;
    forumRefreshRetries = 0;
    cancelPrefetchWait();
    resyncId = 0;
    pendingResyncId = 0;
    pendingResyncIds.clear();
    pendingDepth = 0;
    cachedOffset = 0;
    cachedExhausted = false;
    done = false;
    void cleanerCancel();
    void floatingRound.closeFloatingSession("switch");
    // Picture URLs and sizes belong to the previous account's files: drop the
    // media/avatar caches (and revoke their object URLs) before anything from
    // the new account is fetched under the same keys.
    forgetMediaUrls();
    closeMenu();
    closeOverlays();
    pendingChatEvents = null;
    pendingSplitChatEvents = null;
    leavePrimaryChat();
    splitPeerId = null;
    dialogs = [];
    foldersGen++;
    folderRefreshStatus = "idle";
    folderReorderSeq++;
    confirmedFolderOrder = null;
    folderWriteQueue = Promise.resolve();
    folderWritePending = false;
    folders = [];
    // The timers belong to the account being left: a callback must not fire
    // into the state the next account is about to build.
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    typing = {};
    topicTyping = {};
    pendingDelete = null;
    forwarding = null;
    infoId = null;
    infoProfile = false;
  }

  async function togglePin(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    const nextPinned = !dialog.pinned;
    try {
      await api.pinDialog(dialog.id, nextPinned, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      const current = findDialog(dialogs, dialog.id) ?? dialog;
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

  function toggleFolderPin(folderId: number, dialog: Dialog, nextPinned: boolean) {
    const capturedSlot = activeSlot;
    const job = startAccountJob(capturedSlot);
    enqueueFolderWrite(async () => {
      if (destroyed || !accountJobIsCurrent(job)) return;
      const before = folders;
      const revision = foldersGen;
      const latest = before.find((f) => f.id === folderId);
      if (!latest) return;
      try {
        const saved = await api.saveFolder(me.id, {
          id: folderId,
          pinChange: { peerId: dialog.id, pinned: nextPinned },
        }, capturedSlot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        // A whole ACK may predate a newer refresh, even if its read is
        // still in flight. Reconcile from the server after the write;
        // never merge an old pin into a potentially reused folder ID.
        if (folders === before && foldersGen === revision) publishFolderSnapshot(saved);
        else reconcileFolderWrite();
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
      const current = findDialog(dialogs, dialog.id) ?? dialog;
      patch(dialog.id, { unread: Math.max(1, current.unread) });
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }

  function setPeerMuted(id: number, muted: boolean): Promise<boolean | undefined> {
    const previous = muteWrites.get(id);
    if (previous?.muted === muted && !destroyed && accountJobIsCurrent(previous.job)) return previous.promise;

    const job = startAccountJob(activeSlot);
    profileMuteReads.delete(id);
    const owner = () => !destroyed && accountJobIsCurrent(job) && activeSlot === job.slot;
    const current = () => owner() && muteWrites.get(id) === write;
    const write: MuteWrite = {
      muted, job,
      promise: Promise.resolve().then(async () => {
        try {
          if (!current()) return owner() ? currentPeerMuted(id) : undefined;
          await api.setMuted(id, muted, job.slot);
          if (!current()) return owner() ? currentPeerMuted(id) : undefined;
          // Even an ACK matching the visible value fences a pending page.
          observePeerMuted(id, muted);
          return muted;
        } catch (err) {
          if (current()) throw err;
          return owner() ? currentPeerMuted(id) : undefined;
        } finally {
          if (muteWrites.get(id) === write) muteWrites.delete(id);
        }
      }),
    };
    muteWrites.set(id, write);
    return write.promise;
  }

  async function toggleMute(dialog: Dialog) {
    // The row-menu label was built from this snapshot. If an ACK arrives
    // while the menu is open, still perform the action the user actually chose.
    try { await setPeerMuted(dialog.id, !dialog.muted); }
    catch (err) { showToast(describeError(err), "error"); }
  }

  // Keep Rust's suppression filter aligned with the latest visible messages.
  // A selection alone can be loading, scrolled up, hidden or covered by a modal.
  type ActiveViewTarget = { slot: string; primary: number | null; topic: number | null; split: number | null };
  const MAX_VIEW_RETRIES = 4;
  let lastView: ActiveViewTarget | undefined;
  let desiredView: ActiveViewTarget | undefined;
  let viewPublishSeq = 0;
  let viewRetryAttempt = 0;
  let viewRetryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearViewRetry() {
    if (viewRetryTimer !== null) {
      clearTimeout(viewRetryTimer);
      viewRetryTimer = null;
    }
  }

  function sendView(target: ActiveViewTarget, isRetry = false) {
    const seq = ++viewPublishSeq;
    const view = lastView = { ...target };
    if (!isRetry) viewRetryAttempt = 0;
    api.setActiveChat(view.primary, view.slot, view.topic, view.split).then(
      () => {
        if (seq === viewPublishSeq) viewRetryAttempt = 0;
      },
      () => {
        if (seq !== viewPublishSeq) return;
        lastView = undefined;
        if (destroyed || viewRetryAttempt >= MAX_VIEW_RETRIES || !desiredView) return;
        const delayMs = 250 * 2 ** viewRetryAttempt;
        viewRetryAttempt += 1;
        clearViewRetry();
        viewRetryTimer = setTimeout(() => {
          viewRetryTimer = null;
          if (!destroyed && desiredView) sendView(desiredView, true);
        }, delayMs);
      },
    );
  }

  function publishView(slot: string, primary: number | null, topic: number | null, split: number | null) {
    const next: ActiveViewTarget = { slot, primary, topic, split };
    const matchesDesired =
      desiredView?.slot === slot &&
      desiredView.primary === primary &&
      desiredView.topic === topic &&
      desiredView.split === split;
    desiredView = next;
    if (
      lastView?.slot === slot &&
      lastView.primary === primary &&
      lastView.topic === topic &&
      lastView.split === split &&
      viewRetryTimer === null
    ) {
      return;
    }
    if (matchesDesired && viewRetryTimer !== null) return;
    clearViewRetry();
    sendView(next, false);
  }
  $effect(() => {
    const slot = activeSlot;
    const primary = activeId;
    const topic = forumTopicId;
    const split = splitVisible ? splitDialog?.id ?? null : null;
    const ready = possibleForum === null || activeForum?.mode === "ready" || activeForum?.mode === "ordinary";
    const first = !chatObscured && ready && primary !== null ? chat?.notificationPane(primary, topic) : undefined;
    const second = !chatObscured && split !== null ? splitChat?.notificationPane(split, null) : undefined;
    return observeNotificationPanes(first, second, (showFirst, showSecond) => {
      if (!destroyed) publishView(slot, showFirst ? primary : null, showFirst ? topic : null, showSecond ? split : null);
    });
  });
  onDestroy(() => {
    clearViewRetry();
    clearHistoryFlights(activeSlot);
    const closingSlot = lastView?.slot ?? desiredView?.slot;
    if (closingSlot) {
      lastView = undefined;
      desiredView = undefined;
      viewPublishSeq++;
      api.setActiveChat(null, closingSlot, null, null).catch(() => {});
    }
  });
  // Presence changes never affect the archive, folder matches or tray count.
  // A shared revision lets Svelte skip all three walks without retaining old lists.
  const badgeRevisions = new WeakMap<Dialog[], object>();
  const badgeRevision = $derived.by(() => {
    let revision = badgeRevisions.get(dialogs);
    if (!revision) badgeRevisions.set(dialogs, revision = {});
    return revision;
  });
  const dialogSummary = $derived.by(() => {
    void badgeRevision;
    void prefs.zalgoFilter;
    return summarizeDialogs(untrack(() => dialogs), folders.length ? prefs.countMutedInFolders : null);
  });
  const unreadTotal = $derived(dialogSummary.unreadTotal);
  const otherUnreadCount = $derived(
    unreadTotal - (activeDialog && !activeDialog.muted && !activeDialog.archived ? activeDialog.unread : 0),
  );
  function openNextUnread() {
    const next = dialogs.find((d) => !d.muted && !d.archived && d.id !== active?.id && d.unread > 0);
    if (next) void openChat({ id: next.id });
  }
  $effect(() => {
    api.setUnread(unreadTotal, activeSlot).catch(() => {});
  });
  $effect(() => {
    const sound = prefs.customNotifySound;
    api.syncNotificationSound(sound === "mute", sound !== "mute" && sound !== "default").catch(() => {});
  });
  $effect(() => {
    api.syncCustomNotifications(prefs.customNotifications).catch(() => {});
  });
  $effect(() => {
    if (!isTauriRuntime()) return;
    const ghostOn = computeGhostModeState(privacy, activeSlot).activeCount > 0;
    const streamerOn = Boolean(prefs.streamerMode || privacy?.streamerMode);
    const list = accounts.length > 0
      ? accounts.map((a) => ({
          slot: a.slot,
          name: sanitizeDisplayLabel(a.name || a.username || a.slot),
          unread: a.slot === activeSlot ? unreadTotal : (a.unread ?? 0),
        }))
      : [{ slot: activeSlot, name: sanitizeDisplayLabel(me.name || me.username || activeSlot), unread: unreadTotal }];
    void syncTrayMenu(list, activeSlot, ghostOn, streamerOn).catch(() => {});
  });

  function patchStoryMeta(peerId: number, fields: { archived?: boolean; muted?: boolean }) {
    if (!storiesGroups.some((g) => g.peerId === peerId)) return;
    storiesGroups = storiesGroups.map((g) => (g.peerId === peerId ? { ...g, ...fields } : g));
  }

  const archiveOperations = createArchiveOperations();
  const manualArchiveUntil = new Map<string, number>();
  let archiveUndo = $state<{ receipt: ArchiveReceipt; label: string; retryable?: boolean } | null>(null);
  $effect(() => { void activeSlot; untrack(() => { archiveUndo = null; }); });

  async function archiveRequest(
    peerId: number,
    archived: boolean,
    expectedRevision?: number,
    eligible?: () => boolean,
    automatic = false,
    fallbackRead?: boolean,
  ) {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    const current = () => !destroyed && accountJobIsCurrent(job) && activeSlot === targetSlot;
    let reconciledArchived: boolean | undefined;
    return archiveOperations.set({ slot: targetSlot, peerId, archived, expectedRevision, eligible, current, automatic,
      read: () => reconciledArchived ?? dialogs.find(d => d.id === peerId)?.archived ?? fallbackRead,
      write: () => api.archiveDialog(peerId, archived, targetSlot),
      apply: () => { patch(peerId, { archived }); pendingDialogFlags.delete(peerId); patchStoryMeta(peerId, { archived }); },
      reconcile: async () => {
        const actual = await api.dialogArchiveState(peerId, targetSlot);
        if (typeof actual !== "boolean" || !current()) return false;
        reconciledArchived = actual;
        patch(peerId, { archived: actual });
        patchStoryMeta(peerId, { archived: actual });
        return true;
      },
    });
  }

  async function setArchiveState(dialog: Dialog, archived: boolean): Promise<boolean> {
    const targetSlot = activeSlot;
    const job = startAccountJob(targetSlot);
    archiveUndo = null;
    manualArchiveUntil.set(JSON.stringify([targetSlot, dialog.id]), Date.now() + 60_000);
    try {
      const result = await archiveRequest(dialog.id, archived);
      if (destroyed || !accountJobIsCurrent(job)) return false;
      if (result.status !== "applied") return result.status === "unchanged";
      const { receipt } = result;
      folderMembershipUndo = null;
      archiveUndo = { receipt, label: archived ? "Чат в архиве" : "Чат возвращён из архива" };
      return true;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
      return false;
    }
  }

  async function undoArchive() {
    const entry = archiveUndo;
    if (!entry || activeSlot !== entry.receipt.slot || !archiveOperations.isLatest(entry.receipt)) {
      archiveUndo = null;
      return;
    }
    const { receipt } = entry;
    const job = startAccountJob(activeSlot);
    const row = dialogs.find(d => d.id === receipt.peerId);
    if (row && row.archived !== receipt.archived) {
      archiveUndo = null;
      return;
    }
    archiveUndo = null;
    manualArchiveUntil.set(JSON.stringify([receipt.slot, receipt.peerId]), Date.now() + 60_000);
    try {
      await archiveRequest(receipt.peerId, receipt.before, receipt.revision, undefined, false, receipt.archived);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) {
        if (!archiveUndo) {
          const latestRevision = archiveOperations.revision(receipt.slot, receipt.peerId);
          archiveUndo = {
            ...entry,
            receipt: { ...receipt, revision: latestRevision },
            retryable: true,
          };
        }
        showToast(describeError(err), "error");
      }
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

  async function runAutoArchiveNow(manual = false): Promise<AutoArchiveResult> {
    const empty: AutoArchiveResult = { archivedIds: [], floodWaitSec: null };
    if (!manual && !prefs.autoArchiveEnabled) return empty;
    const targetSlot = activeSlot;
    if (autoArchiveBusySlots.has(targetSlot)) return { ...empty, busy: true };
    const waitMs = (autoArchiveFloodUntilBySlot.get(targetSlot) ?? 0) - Date.now();
    if (waitMs > 0) return { ...empty, floodWaitSec: Math.ceil(waitMs / 1000) };
    const controller = new AbortController();
    autoArchiveBusySlots.add(targetSlot);
    autoArchiveControllersBySlot.set(targetSlot, controller);
    const job = startAccountJob(targetSlot);
    try {
      const getLiveCfg = () => (manual ? { ...prefs, autoArchiveEnabled: true } : prefs);
      const sweepRevisions = new Map(dialogs.map(d => [d.id, archiveOperations.revision(targetSlot, d.id)]));
      const appliedIds = new Set<number>();
      const res = await runAutoArchiveSweep(
        dialogs,
        getLiveCfg(),
        async (dialogId) => {
          if (destroyed || activeSlot !== targetSlot || !accountJobIsCurrent(job)) {
            controller.abort();
            return;
          }
          const row = dialogs.find((dialog) => dialog.id === dialogId);
          if (!row || Date.now() < (manualArchiveUntil.get(JSON.stringify([targetSlot, dialogId])) ?? 0)) return;
          const result = await archiveRequest(
            dialogId,
            true,
            sweepRevisions.get(dialogId),
            () => {
              const live = dialogs.find((dialog) => dialog.id === dialogId);
              return Boolean(live && evaluateAutoArchive([live], getLiveCfg()).length);
            },
            true,
          );
          if (result.status === "applied") appliedIds.add(dialogId);
        },
        {
          signal: controller.signal,
          getLiveState: () =>
            destroyed || activeSlot !== targetSlot || !accountJobIsCurrent(job)
              ? { dialogs: [], cfg: { ...getLiveCfg(), autoArchiveEnabled: false } }
              : { dialogs, cfg: getLiveCfg() },
        },
      );
      res.archivedIds = res.archivedIds.filter(id => appliedIds.has(id));
      if (res.floodWaitSec !== null) {
        autoArchiveFloodUntilBySlot.set(targetSlot, Date.now() + res.floodWaitSec * 1000);
      }
      return res;
    } catch (err) {
      if (manual) throw err;
      return empty;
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

  function syncLocalChannels(refresh = false, changed = false): Promise<void> {
    const slot = activeSlot;
    const pending = syncLocalChannelsInFlight.get(slot);
    // Returning to this account starts a new visit, independent of any stalled request.
    const existing = pending && accountJobIsCurrent(pending.job) ? pending : undefined;
    if (!changed && existing && (!refresh || existing.refresh)) {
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
          if (res.newMessages > 0 && prefs.localChannelsNotify && !isStreamerActive()) {
            showToast(`Новые посты в локальных каналах: ${res.newMessages}`);
          }
        }
        const revision = localListRevision;
        const list = await api.listLocalChannels(slot);
        if (destroyed || !accountJobIsCurrent(job) || revision !== localListRevision || !Array.isArray(list)) return;
        updateLocalChannels(list);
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

  function canRevokeDialog(dialog: Dialog): boolean {
    return dialog.kind === "user" && Number.isSafeInteger(dialog.id) && dialog.id > 0 && dialog.id !== me.id;
  }

  function verifiedPanelDeletionPeer(id: number, slot: string) {
    return panelPeerId === id && activeSlot === slot ? infoPanel?.verifiedDeletionPeer(id, slot) : null;
  }

  function requestDialogDeletion(kind: "clear" | "delete", dialog: Dialog, verified?: Pick<Dialog, "id" | "kind" | "title">) {
    const job = startAccountJob(activeSlot);
    const liveDialog = findDialog(dialogs, dialog.id);
    if (!accountJobIsCurrent(job) || !liveDialog) return;
    const profilePeer = verifiedPanelDeletionPeer(dialog.id, job.slot);
    if (liveDialog.kind !== dialog.kind ||
        (verified && (verified.id !== liveDialog.id || verified.kind !== liveDialog.kind)) ||
        (profilePeer && profilePeer.kind !== liveDialog.kind)) {
      showToast("Тип чата изменился. Обновите список чатов перед удалением или выходом.", "error");
      return;
    }
    const currentProfile = profilePeer ?? verified;
    const target = currentProfile ? { ...liveDialog, title: currentProfile.title } : liveDialog;
    pendingDeleteError = "";
    pendingDelete = { kind, dialog: target, job, canRevoke: kind === "delete" && canRevokeDialog(target) };
  }

  async function confirmPending(revokeForEveryone = false) {
    const current = pendingDelete;
    if (!current) return;
    const { kind, dialog, job } = current;
    if (destroyed || !accountJobIsCurrent(job)) {
      pendingDelete = null;
      return;
    }
    const liveDialog = findDialog(dialogs, dialog.id);
    const profilePeer = verifiedPanelDeletionPeer(dialog.id, job.slot);
    // A profile may finish loading after the context menu opened its
    // confirmation. Never execute that stale intent or transform it into a
    // different operation.
    if (!liveDialog || liveDialog.kind !== dialog.kind || (profilePeer && profilePeer.kind !== dialog.kind) ||
        (revokeForEveryone && (!current.canRevoke || !canRevokeDialog(liveDialog)))) {
      pendingDeleteError = "Чат или доступные действия изменились. Закройте окно и откройте его заново.";
      return;
    }
    pendingDeleteError = "";
    try {
      if (kind === "clear") {
        await api.clearHistory(dialog.id, job.slot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        chatHistoryChanged(activeSlot, dialog.id, "cleared");
        if (dialog.id === activeId) cancelPrimaryJump();
        previewRequests.delete(dialog.id);
        patch(dialog.id, { ...emptyPreview, unread: 0, unreadMark: false, unreadReactions: 0 });
        if (dialog.id === activeId) chatEpoch += 1;
      } else {
        await api.deleteChat(
          dialog.id,
          job.slot,
          dialog.kind === "user" ? revokeForEveryone : undefined,
        );
        if (destroyed || !accountJobIsCurrent(job)) return;
        removeDeletedDialog(dialog.id);
      }
      if (pendingDelete === current) pendingDelete = null;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) {
        const reason = describeError(err);
        if (pendingDelete === current) pendingDeleteError = reason;
        else showToast(reason, "error");
      }
    }
  }

  function removeDeletedDialog(peerId: number) {
    chatHistoryChanged(activeSlot, peerId, "cleared");
    if (activeId === peerId) {
      const other = splitVisible ? splitDialog : null;
      if (other) open(other);
      else {
        splitPeerId = null;
        leavePrimaryChat();
      }
    } else if (splitPeerId === peerId) {
      splitPeerId = null;
    }
    if (infoId === peerId) infoId = null;
    dialogs = dialogs.filter((d) => d.id !== peerId);
    removeQuickChat(peerId);
  }

  async function forwardTo(
    target: Dialog,
    dropAuthor = false,
    targetSlot?: string,
    topicId?: number,
    dropCaption = false,
  ) {
    const pending = forwarding;
    if (!pending || forwardRequestInFlight) return false;
    forwardRequestInFlight = true;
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
      if (destroyed || !accountJobIsCurrent(job)) return false;
      const sent = result.rows;
      const last = sent[sent.length - 1];
      if (!isCross && last) showLatest(last);
      const forwardedIds = new Set(result.forwardedSourceIds ?? []);
      const remainingIds = pending.ids.filter((id) => !forwardedIds.has(id));
      if (forwardedIds.size > 0) {
        pending.sourceChat?.retainChatSelectionForIds(remainingIds);
        if (remainingIds.length > 0) forwarding = { ...pending, ids: remainingIds };
      }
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
        showToast(isStreamerActive() ? "Переслано на другой аккаунт" : `Переслано на другой аккаунт → «${dialogTitle(target)}»`);
      } else {
        showToast(isStreamerActive() ? "Сообщение переслано" : `Переслано в «${dialogTitle(target)}»`);
      }
      return remainingIds.length === 0 && result.skipped === 0 && !result.partialError;
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
      return false;
    } finally {
      forwardRequestInFlight = false;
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
        busyLabel: "Очистка…",
      };
    }
    if (dialog.kind === "group" || dialog.kind === "channel") {
      const noun = dialog.kind === "group" ? "группу" : "канал";
      return { title: `Покинуть ${noun}`, text: `Вы покинете «${name}».`, label: "Покинуть", busyLabel: "Выход…" };
    }
    return {
      title: "Удалить чат",
      text: `Чат «${name}» будет удалён. Это нельзя отменить.`,
      label: pendingDelete.canRevoke ? "Удалить у себя" : "Удалить",
      checkbox: pendingDelete.canRevoke ? "Также удалить у собеседника" : "",
      checkedLabel: pendingDelete.canRevoke ? "Удалить у всех" : "",
      busyLabel: "Удаление…",
    };
  });

  async function markRead(dialog: Dialog) {
    const job = startAccountJob(activeSlot);
    try {
      const before = findDialog(dialogs, dialog.id);
      await api.markRead(dialog.id, activeSlot);
      if (destroyed || !accountJobIsCurrent(job)) return;
      // Incoming deliveries or a newer device receipt supersede the old badge.
      const current = findDialog(dialogs, dialog.id);
      if (before && current && current.lastId === before.lastId && current.unread === before.unread &&
          current.unreadMark === before.unreadMark) onread(dialog.id);
    } catch (err) {
      if (!destroyed && accountJobIsCurrent(job)) showToast(describeError(err), "error");
    }
  }


  function previewTextOf(message: Message): string {
    return (message.text ? maskMessageSpoilers(message) : "") || (message.kind === "text" ? "Сообщение" : (kindLabel(message.kind) ?? "Медиа"));
  }

  /** Keep the list, alert sound and radar in sync with the actual reading position. */
  type BatchVisibility = { primary?: boolean; split?: boolean };
  function viewingLatest(peerId: number, topicId: number | null, cache?: BatchVisibility) {
    if (chatObscured || destroyed) return false;
    if (peerId === activeId && chat &&
        (possibleForum === null || activeForum?.mode === "ready" || activeForum?.mode === "ordinary") &&
        (activeForum?.mode !== "ready" || forumTopicId === null || (topicId ?? GENERAL_TOPIC_ID) === forumTopic?.id)) {
      if (cache) return cache.primary ??= chat.isViewingLatest(peerId, topicId);
      return chat.isViewingLatest(peerId, topicId);
    }
    if (!splitVisible || splitDialog?.id !== peerId || !splitChat) return false;
    if (cache) return cache.split ??= splitChat.isViewingLatest(peerId, topicId);
    return splitChat.isViewingLatest(peerId, topicId);
  }

  function mutedForDelivery(row: Dialog | undefined, event: UiEvent & { type: "message" }) {
    const peerId = event.message.peerId;
    return row?.muted ?? pendingDialogFlags.get(peerId)?.muted ?? event.muted ?? (peerId < 0);
  }

  /** Both single sends and live bursts use the same ordering and unread rules. */
  function showLatestIn(
    batch: DialogUpdates,
    message: Message,
    peer?: UiEvent & { type: "message" },
    seen = message.outgoing || viewingLatest(message.peerId, peer?.topicId ?? null),
  ) {
    if (message.deleted || outboxMutations.isDeleted(message.peerId, message.id)) return;
    const current = batch.get(message.peerId);
    if (!current && !peer) return;
    // A short update can precede the first dialog row. Alert and refresh
    // once, then let a later full update supply the title and unread count.
    const msgKey = `${activeSlot}:${message.peerId}:${message.id}`;
    const previous = recentDeliveries.get(msgKey);
    const partial = !current && !peer!.peer.title && peer!.peer.kind !== "saved";
    if (partial && previous) return false;
    recentDeliveries.set(msgKey, partial ? "partial" : "complete");
    if (recentDeliveries.size > 500) {
      const oldest = recentDeliveries.keys().next().value;
      if (oldest !== undefined) recentDeliveries.delete(oldest);
    }
    if (partial) {
      void loadPage(true);
      return true;
    }
    const alreadyCounted = previous === "complete";
    const pendingUnread = pendingInboxReads.get(message.peerId);
    pendingInboxReads.delete(message.peerId);
    const pendingFlags = pendingDialogFlags.get(message.peerId);
    if (pendingFlags) pendingDialogFlags.delete(message.peerId);
    const resolvedArchived = pendingFlags?.archived ?? peer?.archived ?? false;
    const resolvedMuted = pendingFlags?.muted ?? peer?.muted ?? false;
    if (!current && (typeof pendingFlags?.muted === "boolean" || typeof peer?.muted === "boolean")) {
      for (const changes of dialogPages) changes.observeMuted(message.peerId, resolvedMuted);
    }
    const base: Dialog = current ?? {
      id: message.peerId,
      kind: peer!.peer.kind,
      title: peer!.peer.title,
      photoId: peer!.peer.photoId,
      lastText: "",
      lastDate: 0,
      lastOutgoing: false,
      lastId: 0,
      unread: pendingUnread ?? 0,
      pinned: false,
      localPinOrder: 0,
      archived: resolvedArchived,
      readOutbox: 0,
      unreadReactions: 0,
      muted: resolvedMuted,
      contact: false,
      bot: false,
      presence: null,
    };
    if (current && message.id === current.lastId) return false;
    const isOlder =
      current !== undefined &&
      (message.date < current.lastDate ||
        (message.date === current.lastDate && message.id < current.lastId));
    if (isOlder) {
      if (!seen && !alreadyCounted && current && !message.outgoing) {
        batch.patch(message.peerId, { unread: current.unread + 1 });
      }
      return !previous;
    }
    batch.lift({
      ...base,
      lastText: previewTextOf(message),
      lastDate: message.date,
      lastOutgoing: message.outgoing,
      lastId: message.id,
      lastSenderId: message.senderId ?? undefined,
      lastReplySenderId: undefined,
      unread: seen || alreadyCounted ? base.unread : base.unread + 1,
    });
    return !previous;
  }

  function showLatest(message: Message) {
    const batch = new DialogUpdates(dialogs);
    showLatestIn(batch, message);
    const next = batch.rows();
    if (next !== dialogs) dialogs = next;
  }

  function onsent(message: Message) {
    showLatest(message);
    if (message.id > 0) chatHistoryChanged(activeSlot, message.peerId);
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
    const slot = activeSlot;
    let allActive = true;
    for (const { account, event } of envelopes) {
      if (account !== slot) allActive = false;
      if (event.type === "outgoingQueue" && event.messages.length > 0) {
        reconcileDeliveredP2pMessages(account, event.messages);
      }
    }
    if (!accountJobIsCurrent(startAccountJob(activeSlot))) return;
    applyAccountEvents(allActive && slot === activeSlot ? envelopes : envelopes.filter(({ account }) => account === activeSlot));
  }

  type RemovedPreview = Pick<Dialog, "lastId" | "unread"> & { invalidated?: boolean };

  function applyAccountEvents(mine: UiEventEnvelope[]) {
    if (mine.length === 0) return;
    const batch = new DialogUpdates(dialogs);
    const removed = new Map<number, RemovedPreview>();
    let archiveCandidates: Set<number> | undefined;
    const chatEvents: UiEvent[] = [];
    // The DOM does not change until the batch is published. At most one
    // visibility check per mounted pane, even for a large history burst.
    const visibility: BatchVisibility = {};
    let nextDrafts: Record<string, string> | undefined;
    let badgeStable = true;
    let nextHiddenPreviews: Map<number, number> | null = null;
    for (const envelope of mine) {
      const event = currentOutboxEvent(envelope.event);
      if (
        event.type !== "presence" &&
        event.type !== "typing" &&
        event.type !== "readOutbox" &&
        event.type !== "edited" &&
        event.type !== "draft" &&
        event.type !== "ephemeralMessage" &&
        event.type !== "ephemeralMessagesDeleted" &&
        event.type !== "outgoingQueue"
      ) {
        badgeStable = false;
      }
      if (event.type === "draft") {
        const topic = event.topicId ?? null;
        const key = forumDraftKey(activeSlot, event.peerId, topic);
        // Even unchanged drafts invalidate a late snapshot or pending upload.
        draftsChangedDuringLoad?.add(key);
        cancelCloudDraftTimer(key);
        if ((active?.id === event.peerId && (forumTopic?.id ?? null) === topic) ||
            (splitDialog?.id === event.peerId && topic === null)) continue;
        draftOwners.delete(key);
        const text = event.text.trim() ? event.text : "";
        if (((nextDrafts ?? drafts)[key] ?? "") === text && !draftsNeedSave) continue;
        nextDrafts ??= { ...drafts };
        if (text) nextDrafts[key] = text;
        else delete nextDrafts[key];
        continue;
      }
      // Ignore stale deliveries after a tombstone, including their sound and archive effects.
      if (event.type === "message" && (event.message.deleted ||
          outboxMutations.isDeleted(event.message.peerId, event.message.id))) continue;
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
      handleEvent(event, batch, chatEvents, hidden, removed, visibility);
      if (event.type === "message" || event.type === "edited") {
        if (event.message.id > 0) chatHistoryChanged(activeSlot, event.message.peerId);
      } else if (event.type === "deleted" && event.ids.length) {
        chatHistoryChanged(activeSlot, event.peerId, "removed");
      } else if (event.type === "outgoingQueue") {
        chatHistoryChanged(activeSlot, event.peerId);
      } else if (event.type === "resyncRequired") {
        chatHistoryChanged(activeSlot, null);
      }
      if (event.type === "message" && !hidden && !event.message.outgoing && prefs.autoArchiveEnabled) {
        (archiveCandidates ??= new Set()).add(event.message.peerId);
      }
      if (hidden && event.type === "message" &&
          batch.get(event.message.peerId)?.lastId === event.message.id) {
        nextHiddenPreviews ??= new Map(hiddenPreviewIds);
        nextHiddenPreviews.set(event.message.peerId, event.message.id);
        if (nextHiddenPreviews.size > 2000) {
          const oldest = nextHiddenPreviews.keys().next().value;
          if (oldest !== undefined) nextHiddenPreviews.delete(oldest);
        }
      }
      updateForumFromEvent(event, hidden);
    }
    if (nextDrafts) {
      drafts = nextDrafts;
      persistDrafts();
    }
    if (nextHiddenPreviews) hiddenPreviewIds = nextHiddenPreviews;
    const updated = batch.rows();
    if (updated !== dialogs) {
      if (badgeStable) badgeRevisions.set(updated, badgeRevision);
      dialogs = updated;
    }
    if (removed.size) void restoreDeletedPreviews(removed);
    // The sweep reads the published list, including peers first seen in this batch.
    if (archiveCandidates && Date.now() >= (autoArchiveFloodUntilBySlot.get(activeSlot) ?? 0)) {
      for (const id of archiveCandidates) {
        const candidate = batch.get(id);
        if (candidate && evaluateAutoArchive([candidate], prefs).length) {
          void runAutoArchiveNow(false);
          break;
        }
      }
    }
    // One chat batch: the open chat rebuilds its message list once, not per event.
    // While the lazy Chat chunk is still loading, preserve events in arrival order
    // per active chat key so nothing is dropped before mount.
    if (chatEvents.length) {
      // During a switch, bind:this can still reference the outgoing pane.
      // Hold arrivals for the selected key until its own instance is mounted.
      if (mainChatKey && chat?.mountedPaneKey === mainChatKey) {
        chat.receiveBatch(chatEvents);
      } else if (mainChatKey && active) {
        pendingChatEvents = queueChatEvents(
          pendingChatEvents, mainChatKey, active.id, forumTopic?.id ?? null, chatEvents,
        );
      }
      if (splitVisible && splitChatKey && splitChat?.mountedPaneKey === splitChatKey) {
        splitChat.receiveBatch(chatEvents);
      } else if (splitChatKey && splitDialog) {
        pendingSplitChatEvents = queueChatEvents(
          pendingSplitChatEvents, splitChatKey, splitDialog.id, null, chatEvents,
        );
      }
    }
  }

  // Keep only the latest preview lookup for each peer in this account visit.
  const previewRequests = new Map<number, RemovedPreview>();

  async function restoreDeletedPreviews(removed: Map<number, RemovedPreview>) {
    const job = startAccountJob(activeSlot);
    const peerIds = [...removed.keys()];
    for (const [id, request] of removed) previewRequests.set(id, request);
    try {
      for (let i = 0; i < peerIds.length; i += 500) {
        const ids = peerIds.slice(i, i + 500);
        const rows = await api.cachedDialogsById(ids, job.slot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        const changes = new DialogUpdates(dialogs);
        for (const row of rows) {
          const deleted = removed.get(row.id);
          if (!deleted || previewRequests.get(row.id) !== deleted || deleted.invalidated || row.lastId === deleted.lastId ||
              outboxMutations.isDeleted(row.id, row.lastId)) continue;
          const current = changes.get(row.id);
          if (current?.lastId !== 0) continue;
          // Deletion can reduce the badge, but must not undo a live read receipt.
          const unread = current.unread === deleted.unread ? Math.min(current.unread, row.unread) : current.unread;
          if (row.lastId <= 0) {
            changes.patch(row.id, { unread });
            continue;
          }
          changes.patch(row.id, {
            lastId: row.lastId, lastDate: row.lastDate, lastText: row.lastText, unread,
            lastOutgoing: row.lastOutgoing, lastSenderId: row.lastSenderId,
            lastReplySenderId: row.lastReplySenderId,
          });
        }
        const restored = changes.rows();
        if (restored !== dialogs) {
          // A predecessor may be much older than the deleted head. Reorder
          // a separate copy. Retries still query the indexed original order.
          dialogs = restored.slice().sort((a, b) => a.pinned || b.pinned
            ? Number(b.pinned) - Number(a.pinned) : b.lastDate - a.lastDate);
        }
        // Coalesce any deletions that arrived during this lookup. A fresh
        // request reads the committed predecessor even after a large burst.
        const retry = new Map<number, RemovedPreview>();
        for (const id of ids) {
          const request = removed.get(id)!;
          if (previewRequests.get(id) !== request) continue;
          previewRequests.delete(id);
          if (request.invalidated && changes.get(id)?.lastId === 0) {
            retry.set(id, { lastId: request.lastId, unread: request.unread });
          }
        }
        if (retry.size) void restoreDeletedPreviews(retry);
      }
    } catch {
      // An ordinary refresh can fill the gap. Never restore deleted text on error.
    } finally {
      for (const [id, request] of removed) if (previewRequests.get(id) === request) previewRequests.delete(id);
    }
  }

  function handleEvent(
    event: UiEvent,
    batch: DialogUpdates,
    chatEvents: UiEvent[],
    hiddenByModeration: boolean,
    removed: Map<number, RemovedPreview>,
    visibility: BatchVisibility,
  ) {
    if (event.type === "connection") {
      online = event.online;
      // Whatever happened while offline was missed: start from a fresh list.
      if (event.online) {
        loadPage(true);
        if (privacy?.hideBlockedMessages) void refreshBlockedPeers(activeSlot);
      }
    } else if (event.type === "outgoingQueue") {
      for (const row of event.messages) showLatestIn(batch, row);
      chatEvents.push(event);
    } else if (event.type === "resyncRequired") {
      // Server reported DifferenceTooLong (#013): reload dialogs and open chat head.
      loadPage(true);
      void loadFolders(me.id, activeSlot);
      chatEvents.push(event);
    } else if (event.type === "deleted") {
      floatingRound.handleDeletedMessages(activeSlot, event.peerId, event.ids);
      if (event.ids.length) {
        for (const changes of dialogPages) changes.remove(event.peerId, event.ids);
        const ids = new Set(event.ids);
        const clearHead = (row: Dialog) => {
          if (row.lastId > 0 && ids.has(row.lastId)) {
            removed.set(row.id, { lastId: row.lastId, unread: row.unread });
            batch.patch(row.id, emptyPreview);
          } else if (row.lastId === 0) {
            const request = previewRequests.get(row.id);
            if (request) request.invalidated = true;
          }
        };
        if (event.peerId === null) {
          for (const row of batch.rows()) if (!hasOwnMessageIds(row.id)) clearHead(row);
        } else {
          const row = batch.get(event.peerId);
          if (row) clearHead(row);
        }
      }
      chatEvents.push(event);
    } else if (event.type === "edited") {
      const row = event.message;
      const dialog = batch.get(row.peerId);
      if (dialog && dialog.lastId === row.id && !row.deleted && !outboxMutations.isDeleted(row.peerId, row.id)) {
        const lastText = previewTextOf(row);
        if (dialog.lastText !== lastText) batch.patch(row.peerId, { lastText });
      }
      chatEvents.push(event);
    } else if (event.type === "unreadMark") {
      const dialog = batch.get(event.peerId);
      if (dialog && Boolean(dialog.unreadMark) !== event.unreadMark) {
        batch.patch(event.peerId, { unreadMark: event.unreadMark });
      }
    } else if (event.type === "dialogArchived") {
      const dialog = batch.get(event.peerId);
      if (dialog) {
        pendingDialogFlags.delete(event.peerId);
        if (dialog.archived !== event.archived) {
          batch.patch(event.peerId, { archived: event.archived });
        }
      } else {
        rememberPendingDialogFlags(event.peerId, { archived: event.archived });
      }
      patchStoryMeta(event.peerId, { archived: event.archived });
    } else if (event.type === "dialogMuted") {
      profileMuteReads.delete(event.peerId);
      muteWrites.delete(event.peerId);
      for (const changes of dialogPages) changes.observeMuted(event.peerId, event.muted);
      const dialog = batch.get(event.peerId);
      if (dialog) {
        pendingDialogFlags.delete(event.peerId);
        if (dialog.muted !== event.muted) {
          batch.patch(event.peerId, { muted: event.muted });
        }
      } else {
        rememberPendingDialogFlags(event.peerId, { muted: event.muted });
      }
      patchStoryMeta(event.peerId, { muted: event.muted });
    } else if (event.type === "foldersChanged") {
      void loadFolders(me.id, activeSlot);
    } else if (event.type === "readOutbox") {
      const dialog = batch.get(event.peerId);
      if (dialog && event.maxId > dialog.readOutbox) {
        batch.patch(event.peerId, { readOutbox: event.maxId });
      }
      if (
        event.peerId > 0 &&
        event.peerId !== me.id &&
        (!dialog || (dialog.kind === "user" && !dialog.bot))
      ) {
        notifyPeerActivitySignal(activeSlot, event.peerId);
      }
      // Forward both sources to Chat. A dialog opened from search can be a
      // stub outside this list, and Chat uses the source for its read time.
      chatEvents.push(event);
    } else if (event.type === "readInbox") {
      // Read on another device: the badge drops to the server's remaining count.
      const dialog = batch.get(event.peerId);
      for (const changes of dialogPages) changes.readInbox(event.peerId, event.stillUnread);
      pendingInboxReads.delete(event.peerId);
      if (!dialog) {
        pendingInboxReads.set(event.peerId, event.stillUnread);
        if (pendingInboxReads.size > 2000) pendingInboxReads.delete(pendingInboxReads.keys().next().value!);
      } else if (dialog.unread !== event.stillUnread || (event.stillUnread === 0 && dialog.unreadMark)) {
        batch.patch(event.peerId, {
          unread: event.stillUnread,
          ...(event.stillUnread === 0 ? { unreadMark: false } : {}),
        });
      }
      // Same for the open chat's "new messages below" counter.
      chatEvents.push(event);
    } else if (event.type === "typing") {
      ontyping(event.peerId, event.userId, event.action, event.topicId);
      if (prefs.theLookerEnabled && event.userId > 0 && event.userId !== me?.id) {
        if (event.action === "cancel") {
          retractLookerEvent(activeSlot, event.userId, event.peerId);
        } else {
          const chatRow = batch.get(event.peerId);
          if (chatRow?.kind === "user" && !chatRow.bot && event.peerId === event.userId) {
            recordLookerEvent(activeSlot, event.userId, {
              peerId: event.peerId,
              chatTitle: dialogTitle(chatRow),
              action: event.action,
              at: Date.now(),
              topicId: event.topicId ?? undefined,
              direct: true,
            });
          } else if (chatRow && chatRow.kind !== "user") {
            recordLookerEvent(activeSlot, event.userId, {
              peerId: event.peerId,
              chatTitle: dialogTitle(chatRow),
              action: event.action,
              at: Date.now(),
              topicId: event.topicId ?? undefined,
            });
          }
        }
      }
    } else if (event.type === "presence") {
      if (!online && event.presence.kind === "online") {
        // Ignore a cached expiry delivered during reconnect/catch-up. It is
        // not proof that the peer is still online or when they were last seen.
        return;
      }
      if (pendingOpenPresence?.peerId === event.peerId) pendingOpenPresence = null;
      for (const changes of dialogPages) changes.observePresence(event.peerId, event.presence);
      const dialog = batch.get(event.peerId);
      if (
        prefs.theLookerEnabled && event.peerId > 0 && event.peerId !== me?.id &&
        dialog?.kind === "user" && !dialog.bot && event.presence.kind === "offline" &&
        event.presence.at > 0 && event.presence.at <= Math.floor(Date.now() / 1000)
      ) {
        recordLookerEvent(activeSlot, event.peerId, {
          peerId: event.peerId,
          chatTitle: dialogTitle(dialog),
          action: "status",
          at: event.presence.at * 1000,
          direct: true,
          source: "telegram-status",
          statusAt: event.presence.at * 1000,
        });
      }
      if (dialog) {
        const cur = dialog.presence;
        const next = event.presence;
        const same =
          cur === next ||
          (cur !== null && next !== null && cur.kind === next.kind && cur.at === next.at);
        if (!same) {
          batch.patch(event.peerId, { presence: next });
        }
      }
    } else if (event.type === "dialogPinned") {
      const target = batch.get(event.peerId);
      if (target) {
        const next = batch.rows();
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
        batch.replace(sorted);
      }
    } else if (event.type === "pinnedDialogs") {
      const next = batch.rows();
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
      batch.replace(sorted);
    } else {
      if (event.type === "reactions" && prefs.theLookerEnabled && !hiddenByModeration) {
        const chatRow = batch.get(event.peerId);
        if (chatRow && (chatRow.kind === "group" || chatRow.kind === "channel")) {
          recordLookerReactions(activeSlot, event.peerId, dialogTitle(chatRow), event.id, event.reactions, me.id);
        }
      }
      if (event.type === "message") {
        const viewingThisMessage = !event.message.outgoing &&
          viewingLatest(event.message.peerId, event.topicId ?? null, visibility);
        const firstDelivery = showLatestIn(batch, event.message, event, event.message.outgoing || viewingThisMessage);
        if (firstDelivery && !event.message.outgoing && !hiddenByModeration) {
          if (event.topicId === undefined) ontyping(event.message.peerId, 0, "cancel");
          ontyping(event.message.peerId, 0, "cancel", event.topicId ?? GENERAL_TOPIC_ID);
          const senderId = event.message.senderId ?? 0;
          if (senderId > 0 && senderId !== me.id && event.message.peerId === senderId) {
            notifyPeerActivitySignal(activeSlot, senderId);
          }
          if (
            prefs.theLookerEnabled &&
            senderId > 0 &&
            senderId !== me.id &&
            event.message.peerId !== senderId
          ) {
            const chatRow = batch.get(event.message.peerId);
            const title = chatRow ? dialogTitle(chatRow) : sanitizeDisplayLabel(event.peer.title);
            if (title) {
              recordLookerEvent(activeSlot, senderId, {
                peerId: event.message.peerId,
                chatTitle: title,
                action: "message",
                at: event.message.date * 1000,
                messageId: event.message.id,
                topicId: event.topicId ?? event.message.topicId ?? undefined,
              });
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
          if (!event.silent && !isStreamerActive() && prefs.customNotifySound !== "default" && prefs.customNotifySound !== "mute") {
            const ageSec = Math.abs(Date.now() / 1000 - event.message.date);
            if (ageSec <= 120) {
              const chatRow = batch.get(event.message.peerId);
              const isMuted = mutedForDelivery(chatRow, event);
              if (!isMuted && !viewingThisMessage) {
                playCustomNotifySound(prefs.customNotifySound);
              }
            }
          }
          if (!event.silent && !isStreamerActive() && prefs.keywordRadarEnabled && event.message.text) {
            const compiled = getCompiledKeywordRadar(
              prefs.keywordRadarWords,
              prefs.keywordRadarAutoSelf ? me.name : "",
              prefs.keywordRadarAutoSelf ? me.username : "",
            );
            const safeRadarText = maskMessageSpoilers(event.message);
            const matched = matchKeywordRadar(safeRadarText, compiled);
            if (matched) {
              const chatRow = batch.get(event.message.peerId);
              const title = chatRow ? dialogTitle(chatRow) : sanitizeDisplayLabel(event.peer.title) || "Чат";
              if (!viewingThisMessage) {
                const isMuted = mutedForDelivery(chatRow, event);
                const isSpoilerChat = coveredPeers.has(event.message.peerId);
                const baseTitle = isSpoilerChat ? `Радар · ${title}` : `Радар (${matched}) · ${title}`;
                const baseBody = isSpoilerChat ? "Новое сообщение" : stripZalgo(safeSpoilerPreview(event.message));
                if (pluginEngine.hasNotificationHooks) {
                  const eventSlot = activeSlot;
                  const eventPeerId = event.message.peerId;
                  const notifJob = startAccountJob(eventSlot);
                  void pluginEngine
                    .runNotification({
                      peerId: eventPeerId,
                      title: baseTitle,
                      body: baseBody,
                      muted: isMuted,
                      slot: eventSlot,
                    })
                    .then((res) => {
                      if (destroyed || activeSlot !== eventSlot || !accountJobIsCurrent(notifJob) || res.suppress) return;
                      if (isStreamerActive() || viewingLatest(eventPeerId, event.topicId ?? null)) return;
                      // Re-check spoiler-chat status right before notifying in case the user marked it while hooks ran.
                      const spoilerNow =
                        isSpoilerChat ||
                        coveredPeers.has(eventPeerId);
                      const maskedTitle = `Радар · ${title}`;
                      const maskedBody = "Новое сообщение";
                      const finalTitle = spoilerNow ? maskedTitle : (res.title ?? baseTitle);
                      const finalBody = spoilerNow ? maskedBody : (res.body ?? baseBody);
                      showToast(finalTitle, "ok", 3500);
                      if (isMuted && prefs.keywordRadarBreakMute) {
                        void api.showLocalNotification(finalTitle, finalBody, eventSlot, eventPeerId);
                      }
                    })
                    .catch(() => {
                      if (!destroyed && activeSlot === eventSlot && accountJobIsCurrent(notifJob) &&
                          !isStreamerActive() && !viewingLatest(eventPeerId, event.topicId ?? null)) {
                        const spoilerNow =
                          isSpoilerChat ||
                          coveredPeers.has(eventPeerId);
                        const finalTitle = spoilerNow ? `Радар · ${title}` : baseTitle;
                        const finalBody = spoilerNow ? "Новое сообщение" : baseBody;
                        showToast(finalTitle, "ok", 3500);
                        if (isMuted && prefs.keywordRadarBreakMute) {
                          void api.showLocalNotification(finalTitle, finalBody, eventSlot, eventPeerId);
                        }
                      }
                    });
                } else {
                  showToast(baseTitle, "ok", 3500);
                  if (isMuted && prefs.keywordRadarBreakMute) {
                    void api.showLocalNotification(baseTitle, baseBody, activeSlot, event.message.peerId);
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
    closeMenu();
    closeHoldDescription();
    drawer = false;
    cancelDrawerHold();
    settings = false;
    saver = false;
    closeContacts(false);
    folderManagerModal?.cancelExternalNavigation();
    closeHiddenUnlockModal();
    folderManagerOpen = false;
    folderManagerEditId = undefined;
    groupMentionsOpen = false;
    cleanerOpen = false;
    cleanerPeerId = null;
    cleanerOnlyPeerId = null;
    localChannelsOpen = false;
    mirrorOpen = false;
    pluginsOpen = false;
    channelFeedOpen = false;
    downloadCenterOpen = false;
    quickSwitcherOpen = false;
    confirmSignOut = false;
    confirmLogout = null;
    const ret = overlayInvoker;
    overlayInvoker = null;
    if (ret?.isConnected) void tick().then(() => {
      if (!destroyed && ret.isConnected && !drawer && !modalOpen()) ret.focus({ preventScroll: true });
    });
  }

  function stepDialog(delta: -1 | 1) {
    const list = visibleDialogs ?? dialogs.filter((dialog) => !dialog.archived);
    if (list.length === 0) return;
    const at = list.findIndex((dialog) => dialog.id === activeId);
    const next = at < 0 ? 0 : (at + delta + list.length) % list.length;
    open(list[next]);
  }

  let savedNavigationPending: Promise<void> | null = null;
  function openSaved(): Promise<void> {
    if (savedNavigationPending) return savedNavigationPending;
    const job = startAccountJob(activeSlot);
    const permitted = () => !destroyed && !surfaceLocked && !switchingAccount && accountJobIsCurrent(job);
    const completion = (async () => {
      const confirmed = await new Promise<boolean>(resolve => {
        if (folderManagerOpen && folderManagerModal?.requestCloseWith?.(
          () => resolve(true), () => resolve(false),
        )) {
          drawer = false;
          quickSwitcherOpen = false;
        } else resolve(true);
      });
      if (!confirmed || !permitted()) return;
      closeOverlays();
      const saved = dialogs.find((dialog) => dialog.kind === "saved");
      if (saved) open(saved);
      else await openChat({ id: me.id, title: "Избранное", kind: "saved" });
      // Commit the navigation before the next queued native action.
      await tick();
    })().finally(() => {
      if (savedNavigationPending === completion) savedNavigationPending = null;
    });
    savedNavigationPending = completion;
    return completion;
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
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (document.querySelector('[data-command-capturing="true"]')) return;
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
    const targetEl = event.target instanceof HTMLElement ? event.target : null;
    const isTypingTarget = Boolean(
      targetEl &&
      (targetEl.tagName === "INPUT" ||
        targetEl.tagName === "TEXTAREA" ||
        targetEl.tagName === "SELECT" ||
        targetEl.isContentEditable),
    );
    const hasCommandModifier = event.ctrlKey || event.metaKey || event.altKey;
    const commandEnvContext: Context = isTypingTarget ? "composer" : "navigation";
    const resolvedCommand =
      !isTypingTarget || hasCommandModifier
        ? resolveKey(
            event,
            { context: commandEnvContext, blocked: false, capabilities: commandCapabilities },
            prefs.commandOverrides,
          )
        : null;
    if (resolvedCommand?.id === "app.lock" && passcodeState.enabled && !event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      appLocked = true;
      return;
    }
    if (resolvedCommand?.id === "privacy.toggle" && !event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      toggleStreamerMode();
      return;
    }
    // PluginDlpModal owns Escape and navigation shortcuts while a DLP prompt is active.
    if (activeDlpPrompt) return;
    if (editorCovered && !overlayAboveDrawerOpen(maskedPanel)) {
      if (event.key === "Tab") trapFocusInContainer(event, maskedPanel);
      if (event.key === "Escape") {
        event.preventDefault();
        maskedPanel?.focus({ preventScroll: true });
      }
      event.stopImmediatePropagation();
      return;
    }
    if (contactsOpen && !ContactsLazy.current && contactsFallbackEl &&
        !overlayAboveDrawerOpen(contactsFallbackEl)) {
      if (event.key === "Tab") {
        trapFocusInContainer(event, contactsFallbackEl);
        event.stopImmediatePropagation();
        return;
      }
      if (event.key === "Escape" && !event.repeat) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeContacts();
        return;
      }
    }
    if (
      quickSwitcherOpen &&
      !QuickSwitcherModalLazy.current &&
      quickSwitcherFallbackEl &&
      !overlayAboveDrawerOpen(quickSwitcherFallbackEl)
    ) {
      if (event.key === "Tab") {
        trapFocusInContainer(event, quickSwitcherFallbackEl);
        event.stopImmediatePropagation();
        return;
      }
      if (event.key === "Escape" && !event.repeat) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeQuickSwitcherFallback();
        return;
      }
    }
    if (drawer && navigateDrawer(event)) {
      event.stopImmediatePropagation();
      return;
    }
    if (resolvedCommand) {
      if (resolvedCommand.id === "quick-switcher.toggle" && !event.repeat) {
        if (
          !quickSwitcherOpen &&
          (confirmLogout || overlayAboveDrawerOpen() || (modalOpen() && !drawer))
        ) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (quickSwitcherOpen) {
          if (QuickSwitcherModalLazy.current) quickSwitcherOpen = false;
          else closeQuickSwitcherFallback();
        } else {
          drawer = false;
          overlayInvoker = null;
          openQuickSwitcher();
        }
        return;
      }
      if (resolvedCommand.id === "chat.next" && !modalOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        stepDialog(1);
        return;
      }
      if (resolvedCommand.id === "chat.previous" && !modalOpen()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        stepDialog(-1);
        return;
      }
      if (resolvedCommand.id.startsWith("chat.quick.") && !modalOpen()) {
        const idx = Number.parseInt(resolvedCommand.id.slice("chat.quick.".length), 10) - 1;
        const target = prefs.quickChatsBarEnabled ? quickChatDialogs[idx] : undefined;
        if (target) {
          event.preventDefault();
          event.stopImmediatePropagation();
          open(target);
          return;
        }
      }
    }
    // Preserve layout-independent "/" shortcut when quick-switcher.toggle inherits its default binding.
    if (
      prefs.commandOverrides["quick-switcher.toggle"] === undefined &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.repeat &&
      event.key === "/"
    ) {
      if (
        !quickSwitcherOpen &&
        (confirmLogout || overlayAboveDrawerOpen() || (modalOpen() && !drawer))
      ) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (quickSwitcherOpen) {
        if (QuickSwitcherModalLazy.current) quickSwitcherOpen = false;
        else closeQuickSwitcherFallback();
      } else {
        drawer = false;
        overlayInvoker = null;
        openQuickSwitcher();
      }
      return;
    }
    // Preserve default key-based fallbacks for synthetic events that omit `event.code`
    // (only when the command inherits its default binding, never when overridden or disabled).
    if (!event.code && event.key !== "AltGraph" && !modalOpen()) {
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key === "Tab") {
        const id = event.shiftKey ? "chat.previous" : "chat.next";
        if (prefs.commandOverrides[id] === undefined) {
          event.preventDefault();
          event.stopImmediatePropagation();
          stepDialog(event.shiftKey ? -1 : 1);
          return;
        }
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        /^[1-9]$/.test(event.key)
      ) {
        const idx = Number.parseInt(event.key, 10) - 1;
        const target = prefs.quickChatsBarEnabled ? quickChatDialogs[idx] : undefined;
        if (target && prefs.commandOverrides[`chat.quick.${idx + 1}`] === undefined) {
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
        const id = event.key === "ArrowUp" ? "chat.previous" : "chat.next";
        if (prefs.commandOverrides[id] === undefined) {
          event.preventDefault();
          event.stopImmediatePropagation();
          stepDialog(event.key === "ArrowUp" ? -1 : 1);
          return;
        }
      }
    }
    if (event.key !== "Escape" || event.repeat) return;
    if (resizing || splitDragging || infoResizing) {
      event.preventDefault();
      event.stopImmediatePropagation();
      dragCancel();
      splitDragCancel();
      dockDragCancel();
      return;
    }
    if (
      (quickSwitcherOpen && QuickSwitcherModalLazy.current) ||
      contactsOpen ||
      groupMentionsOpen ||
      cleanerOpen ||
      localChannelsOpen ||
      mirrorOpen ||
      pluginsOpen ||
      channelFeedOpen ||
      downloadCenterOpen ||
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
    // Settings consumes the key inside search, nested questions and descriptions.
    // Keep a way out while the lazy component is still loading.
    if ((settings || saver) && SettingsModalLazy.current) return;
    if (drawer || settings || saver) {
      // stopImmediate (not stopPropagation): other window-capture listeners
      // would otherwise peel a second layer with the same key.
      event.stopImmediatePropagation();
      closeOverlays();
      return;
    }
    if (dialogList?.handleEscape?.(event)) return;
    if (layerOpen()) return;
    if (dockId !== null && infoPanel?.handleDockFocusedEscape(infoId !== null)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (infoId !== null) {
      // A docked profile is closed here; the overlay panel closes itself, so
      // in that case the key must keep propagating to its own handler.
      if (dockId !== null) {
        event.stopPropagation();
        infoId = null;
      }
      return;
    }
    // This handler consumes the key: no layer below may also react to it.
    event.stopPropagation();
    if (splitVisible) {
      event.preventDefault();
      event.stopImmediatePropagation();
      splitPeerId = null;
      return;
    }
    const hadActive = activeId !== null;
    splitPeerId = null;
    leavePrimaryChat(true);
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

  let switchingAccount = $state(false);
  let addingAccount = $state(false);
  const chatObscured = $derived(
    isStreamerActive() || surfaceLocked || switchingAccount || drawer || settings || saver ||
    localChannelsOpen || channelFeedOpen || downloadCenterOpen || folderManagerOpen || pluginsOpen ||
    contactsOpen || groupMentionsOpen || cleanerOpen || mirrorOpen || quickSwitcherOpen ||
    forwarding !== null || Boolean(activeDlpPrompt),
  );
  const commandCapabilities = $derived<Readonly<Record<string, boolean>>>({
    "history.back": false,
    "history.forward": false,
    "quick-switcher.toggle": true,
    "app.lock": Boolean(passcodeState.enabled),
    "privacy.toggle": true,
    ...Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [
        `chat.quick.${i + 1}`,
        Boolean(prefs.quickChatsBarEnabled && quickChatDialogs[i]),
      ]),
    ),
    "link.copy": true,
    "message.reply": true,
    "message.copy": true,
    "message.forward": true,
    "message.pin": true,
    "message.delete": true,
    "message.select": true,
  });

  async function acceptAccountState(next: UiState, maskGen: number) {
    // Adopting a temporary login can change its slot. An unfinished login
    // has no active slot and must not start any account-scoped requests.
    const nextSlot = next.stage === "ready" ? String(next.me.id) : "";
    activateAccount(nextSlot);
    if (nextSlot) activeSlot = nextSlot;
    resetForAccountChange();
    onstate(next);
    await tick();
    // App normally remounts Main. Only a surviving view needs to resume.
    if (destroyed || maskGen !== securityMaskGen || next.stage !== "ready") return;
    resumeAccountPlugins();
    loadAccounts();
    loadPage(true);
    void loadFolders(next.me.id, activeSlot);
    void refreshStories(activeSlot);
  }

  /** Switching replaces every list and the profile, so the app starts over. */
  async function switchAccount(account: AccountInfo) {
    if (switchingAccount) return;
    if (account.slot === activeSlot) {
      if (drawer) closeOverlays();
      return;
    }
    switchingAccount = true;
    const previousSlot = activeSlot;
    // Immutable rows can be newer than the disk cache. Retain the reference
    // only for rollback, never across a completed switch or security reset.
    const previousDialogs = dialogs;
    const previousStories = storiesGroups;
    const maskGen = securityMaskGen;
    // Preserve both composers before invalidating their account jobs. The
    // destructive logout and wipe paths deliberately skip this flush.
    chat?.flushDraft();
    splitChat?.flushDraft();
    // Invalidate while the backend switch is still awaiting its lock or
    // network state. Old confirmations cannot start under the new active slot,
    // and no old job may publish into the cleared list during the transition.
    stopAccountPlugins();
    activateAccount("");
    resetForAccountChange();
    try {
      const next = await api.accountsSwitch(account.slot);
      if (destroyed || maskGen !== securityMaskGen) return;
      await acceptAccountState(next, maskGen);
    } catch (err) {
      if (destroyed || maskGen !== securityMaskGen) return;
      if (activeSlot === previousSlot) {
        activateAccount(previousSlot);
        resetForAccountChange();
        resumeAccountPlugins();
        dialogs = previousDialogs;
        storiesGroups = previousStories;
        if (!previousStories.length) void refreshStories(previousSlot);
        void startDialogs();
      }
      showToast(describeError(err), "error");
    } finally {
      switchingAccount = false;
    }
  }

  async function addAccount() {
    if (switchingAccount) return;
    switchingAccount = addingAccount = true;
    const maskGen = securityMaskGen;
    const job = startAccountJob(activeSlot);
    try {
      chat?.flushDraft();
      splitChat?.flushDraft();
      stopAccountPlugins();
      const next = await api.accountsAdd();
      if (destroyed || maskGen !== securityMaskGen || !accountJobIsCurrent(job)) return;
      if (next.stage === "ready" && String(next.me.id) === activeSlot) {
        onstate(next);
        resumeAccountPlugins();
        loadAccounts();
        return;
      }
      // Until the new login opens, the previous account remains usable.
      // Capture edits made while waiting before invalidating its jobs.
      chat?.flushDraft();
      splitChat?.flushDraft();
      await acceptAccountState(next, maskGen);
    } catch (err) {
      if (destroyed || maskGen !== securityMaskGen || !accountJobIsCurrent(job)) return;
      resumeAccountPlugins();
      showToast(describeError(err), "error");
    } finally {
      addingAccount = switchingAccount = false;
    }
  }

  /** Drawer logout asks first: the session and cache erase cannot be undone. */
  function askLogout(account: AccountInfo) {
    if (switchingAccount) return;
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
      stopAccountPlugins();
      activateAccount("");
      invalidateDialogPages();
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
          resumeAccountPlugins();
          void loadFolders(next.me.id, activeSlot);
          void refreshStories(activeSlot);
        }
      } else {
        forgetMediaUrls(account.slot);
        if (roundPlayback.session?.slot === account.slot) {
          void floatingRound.closeFloatingSession("switch");
        }
      }
      if (!destroyed) loadAccounts();
    } catch (err) {
      if (!backendCommitted && isActive && !destroyed) {
        activateAccount(activeSlot);
        resumeAccountPlugins();
        chat?.resumeAfterFailedLogout();
        splitChat?.resumeAfterFailedLogout();
        if (!storiesGroups.length) void refreshStories(activeSlot);
        void loadAccounts();
        void startDialogs();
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

{#snippet chatLoading()}
  <div class="forum-discovery">
    {#if ChatLazy.error}
      <p role="alert">Не удалось загрузить чат</p>
      <button type="button" onclick={() => void ChatLazy.load()}>Повторить</button>
    {:else}
      <p role="status">Загрузка чата…</p>
    {/if}
  </div>
{/snippet}

<svelte:window onkeydowncapture={onescape} onmouseup={onMouseHistoryNav} onresize={resizeWindow} />

<div
  class="layout"
  class:floating
  class:resizing={resizing || infoResizing || splitDragging}
  class:split-visible={splitVisible}
  class:morphing
  class:compact-mode={compact}
  use:holdDescriptionScope
  inert={surfaceLocked || editorCovered || drawer}
  aria-hidden={surfaceLocked || editorCovered || drawer ? "true" : undefined}
  style:--pill-dock-h={prefs.showPillStack && pillDockH > 0 ? `${pillDockH + 20}px` : "0px"}
  style:grid-template-columns="{renderedSidebarW}px 1fr{dockId !== null ? ` ${effectiveDockW}px` : ''}"
>
  <aside class="glass-panel-static">
    {#if active && activeForum?.mode === "ready" && forumSidebarOpen && ForumSidebarLazy.current}
      {@const ForumSidebar = ForumSidebarLazy.current}
      <ForumSidebar
        topics={activeForum.topics}
        peerId={active.id}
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
      bind:this={dialogList}
      bind:showArchive
      bind:folderId
      bind:visibleDialogs
      {compact}
      {morphing}
      dialogs={displayDialogs}
      summary={dialogSummary}
      {unlimitedPins}
      {activeId}
      {locallyViewedByPeer}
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
      onaddtofolder={addPeersToFolder}
      onmovetofolder={movePeersToFolder}
      onunread={markUnread}
      onarchive={setArchiveState}
      onmute={toggleMute}
      onclear={(dialog) => requestDialogDeletion("clear", dialog)}
      ondelete={(dialog) => requestDialogDeletion("delete", dialog)}
      onclean={(dialog) => {
        cleanerPeerId = dialog.id;
        cleanerOnlyPeerId = dialog.id;
        cleanerOpen = true;
      }}
      onmanagefolders={() => { folderManagerEditId = undefined; folderManagerOpen = true; }}
      oneditfolder={(folderId) => {
        folderManagerEditId = folderId;
        folderManagerOpen = true;
      }}
      onreorderfolders={handleReorderFolders}
      {privacy}
      {securityStatus}
      {ghostQuickBusy}
      onquickToggleGhost={() => void quickToggleGhostForActive()}
      {coveredPeers}
      pendingSpoiler={(pid) => chatPreferences.pending("spoiler", activeSlot, pid)}
      ontoggleSpoilerChat={(pid, en) => void chatPreferences.set("spoiler", activeSlot, pid, en)}
      onheaderHoldUnlock={() => void handleHeaderHoldUnlock()}
      stories={storiesGroups}
      onopenstory={(pid, scope = "main") => {
        if (isStreamerActive()) return;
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
      onpointercancel={dragCancel}
      ondblclick={resetWidth}
      onkeydown={handleKey}
    ></div>
    {/if}
  </aside>
  <section>
    {#if !folderManagerOpen}
      <FolderRefreshNotice status={folderRefreshStatus} onretry={retryFolderRefresh} />
    {/if}
    {#if prefs.quickChatsBarEnabled && quickChatDialogs.length > 0}
      {#key activeSlot}
        <QuickChatsDock
          dialogs={quickChatDialogs}
          {activeId}
          splitId={splitVisible ? splitDialog?.id ?? null : null}
          slot={activeSlot}
          showNames={prefs.quickChatsBarShowNames}
          streamerMode={isStreamerActive()}
          onopen={open}
          onopensplit={openSplitChat}
          onremove={removeQuickChat}
          onreorder={reorderQuickChats}
        />
      {/key}
    {/if}
    <div class="stage-panes">
    <div class="primary-pane">
    {#if mainChatDialog}
      <div class="primary-chat-host" class:hidden={!mainChatVisible} inert={!mainChatVisible} aria-hidden={!mainChatVisible ? "true" : undefined}>
      {#key mainChatKey}
        {@const mountedSlot = activeSlot}
        {@const mountedPeer = mainChatDialog.id}
        {@const mountedTopic = mainChatTopic?.id ?? null}
        {@const renderedDialog = mainChatTopic ? { ...mainChatDialog, readOutbox: mainChatTopic.readOutboxMaxId } : mainChatDialog}
        {#if ChatLazy.current}
        {@const Chat = ChatLazy.current}
        <Chat
          bind:this={chat}
          readBlocked={chatObscured || localChannelsOpen || channelFeedOpen || pendingForumJump !== null || !mainChatVisible}
          suspended={!mainChatVisible}
          localChannel={!findDialog(dialogs, mainChatDialog.id)}
          savedLocalChannel={savedLocally(mainChatDialog)}
          {getLocalListRevision}
          onlocalchannelchange={localChannelChanged}
          paneKey={mainChatKey}
          dialog={renderedDialog}
          forumTopic={mainChatTopic}
          onforum={mainChatVisible && activeForum?.mode === "ready" ? () => (forumSidebarOpen = !forumSidebarOpen) : undefined}
          onforumresult={mainChatVisible && activeForum?.mode === "ready" ? openForumSearchHit : undefined}
          onforumread={forumRead}
          slot={mountedSlot}
          appSettings={privacy}
          commandOverrides={prefs.commandOverrides}
          {chatPreferences}
          selfName={me.name}
          selfUsername={me.username}
          {mentionLookup}
          {now}
          typing={mainChatTopic
            ? topicTyping[`${mainChatDialog.id}:${mainChatTopic.id}`] ?? (mainChatTopic.id === GENERAL_TOPIC_ID ? typing[mainChatDialog.id] : null) ?? null
            : typing[mainChatDialog.id] ?? null}
          {otherUnreadCount}
          onnextunread={openNextUnread}
          {onread}
          onlocalview={markLocallyViewed}
          {onsent}
          oninfo={toggleInfo}
          onclean={() => {
            cleanerPeerId = mainChatDialog.id;
            cleanerOnlyPeerId = mainChatDialog.id;
            cleanerOpen = true;
          }}
          onforward={(ids, dropAuthor, requireConfirmation) => {
            if (accounts.length === 0) void loadAccounts();
            forwarding = { from: mainChatDialog.id, ids, sourceChat: chat, dropAuthor, requireConfirmation };
          }}
          onopensettings={(tab) => {
            closeOverlays();
            settingsInitialTab = tab;
            settings = true;
          }}
          onopenchat={openChat}
          onopenprofile={openMessageProfile}
          initialDraft={drafts[forumDraftKey(mountedSlot, mountedPeer, mountedTopic)] ?? ""}
          jumpTo={jumpForPane(jumpTo, mountedSlot, mountedPeer, mountedTopic)}
          onjumped={(finished) => { if (jumpTo === finished) jumpTo = null; }}
          ondraft={(text, update) =>
            // The immutable payload names the chat that produced the text.
            // During unmount the selection may already point at another chat.
            saveDraft(update?.slot ?? mountedSlot, update?.peerId ?? mountedPeer, update?.text ?? text, update?.topicId ?? mountedTopic, update)}
          onacceptdraft={acceptClosedDraft}
        />
        {:else}
        {@render chatLoading()}
        {/if}
      {/key}
      </div>
    {/if}
    {#if !mainChatVisible}
      {#if active && possibleForum !== null && (!activeForum || activeForum.mode === "loading" || activeForum.mode === "error")}
        <div class="forum-discovery">
          {#if activeForum?.mode === "error"}
            <p role="alert">{isStreamerActive() ? "Не удалось загрузить темы" : activeForum.error}</p>
            <button type="button" onclick={() => (forumRetry += 1)}>Повторить</button>
            <button type="button" onclick={openAllAfterForumError}>Все сообщения</button>
          {:else}
            <p role="status">Загрузка чата…</p>
          {/if}
        </div>
      {:else if activeForum?.mode === "ready" && forumTopicId !== null && !forumTopic}
        <div class="forum-discovery">
          <p role="status">{pendingForumJump !== null ? "Загрузка темы…" : "Нет доступных тем"}</p>
          <button type="button" onclick={() => (forumSidebarOpen = true)}>Темы форума</button>
        </div>
      {:else}
        {#if !active}
          {#if visualTransition.prevChatBg}
            {#key visualTransition.seq}
              <div class="atm-crossfade" style:background={visualTransition.prevChatBg} aria-hidden="true"></div>
            {/key}
          {/if}
          <div class="empty-stage">
            <div class="empty-card glass-panel-static">
              <div class="empty-mark" aria-hidden="true"><Logo size={58} /></div>
              <h2 class="empty-title">{startGreeting(me, isStreamerActive())}</h2>
              <div class="empty-actions">
                <button
                  type="button"
                  class="empty-action primary"
                  aria-keyshortcuts="Control+/ Control+Shift+K"
                  use:squish={{ dragPull: true, scale: 0.95 }}
                  onclick={openQuickSwitcher}
                >
                  <Icon name="command" size={20} tone="solid" />
                  <span>Быстрый переход</span>
                  <kbd aria-hidden="true">Ctrl+/</kbd>
                </button>
                <button
                  type="button"
                  class="empty-action"
                  use:squish={{ dragPull: true, scale: 0.95 }}
                  onclick={openSaved}
                >
                  <Icon name="bookmark" size={20} tone="solid" />
                  <span>Избранное</span>
                  <Icon name="chevron-right" size={15} tone="solid" animate={false} />
                </button>
                <button
                  type="button"
                  class="empty-action"
                  aria-label="Открыть настройки"
                  use:squish={{ dragPull: true, scale: 0.95 }}
                  onclick={() => openOverlay("settings")}
                >
                  <Icon name="settings" size={20} tone="solid" />
                  <span>Настройки</span>
                  <Icon name="chevron-right" size={15} tone="solid" animate={false} />
                </button>
              </div>
            </div>
          </div>
        {/if}
      {/if}
    {/if}
    </div>
    {#if splitVisible && splitDialog}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
      <div
        class="split-grip"
        style:width={`${SPLIT_GRIP_W}px`}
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
        onpointercancel={splitDragCancel}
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
          <span class="split-pane-label">
            <Icon name="layers" size={13} />
            <span>{isStreamerActive() ? screenLabel(splitDialog.id) : sanitizeDisplayLabel(splitDialog.title)}</span>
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
          {#key splitChatKey}
            {@const mountedSlot = activeSlot}
            {@const mountedPeer = splitDialog.id}
            {#if ChatLazy.current}
            {@const Chat = ChatLazy.current}
            <Chat
              bind:this={splitChat}
              readBlocked={chatObscured || localChannelsOpen || channelFeedOpen || !splitVisible}
              localChannel={!splitJoined}
              savedLocalChannel={savedLocally(splitDialog)}
              {getLocalListRevision}
              onlocalchannelchange={localChannelChanged}
              paneKey={splitChatKey}
              dialog={splitDialog}
              slot={activeSlot}
              appSettings={privacy}
              {chatPreferences}
              selfName={me.name}
              selfUsername={me.username}
              {mentionLookup}
              {now}
              typing={typing[splitDialog.id] ?? null}
              {otherUnreadCount}
              onnextunread={openNextUnread}
              {onread}
              onlocalview={markLocallyViewed}
              {onsent}
              oninfo={() => ((infoId = splitDialog.id), (infoProfile = false))}
              onclean={() => {
                cleanerPeerId = splitDialog.id;
                cleanerOnlyPeerId = splitDialog.id;
                cleanerOpen = true;
              }}
              onforward={(ids, dropAuthor, requireConfirmation) => {
                if (accounts.length === 0) void loadAccounts();
                forwarding = { from: splitDialog.id, ids, sourceChat: splitChat, dropAuthor, requireConfirmation };
              }}
              onopensettings={(tab) => {
                closeOverlays();
                settingsInitialTab = tab;
                settings = true;
              }}
              onopenchat={openChat}
              onopenprofile={openMessageProfile}
              initialDraft={drafts[forumDraftKey(activeSlot, splitDialog.id, null)] ?? ""}
              jumpTo={null}
              onjumped={() => {}}
              ondraft={(text, update) =>
                saveDraft(update?.slot ?? mountedSlot, update?.peerId ?? mountedPeer, update?.text ?? text, update?.topicId ?? null, update)}
              onacceptdraft={acceptClosedDraft}
            />
            {:else}
            {@render chatLoading()}
            {/if}
          {/key}
        </div>
      </div>
    {/if}
    </div>
  </section>
  {#key ownProfileOverlay}
  {#if panelPeerId !== null && InfoPanelLazy.current}
    {@const InfoPanel = InfoPanelLazy.current}
    {@const targetInfoId = panelPeerId}
    {@const profileDialog = findDialog(dialogs, targetInfoId)}
    <div bind:this={infoLayer} class:dock={dockId !== null} class:glass-panel-static={dockId !== null} class:resizing={infoResizing}
      class:profile-layer={dockId === null}
      style:inset-inline-end={dockId === null && splitVisible ? `${effectiveSplitW + SPLIT_GRIP_W}px` : undefined}>
      {#if dockId !== null}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
        <div
          class="dock-grip"
          role="separator"
          aria-orientation="vertical"
          aria-label="Ширина панели информации"
          title="Потяните, чтобы изменить ширину (двойной клик — сбросить)"
          aria-valuenow={effectiveDockW}
          aria-valuemin={INFO_MIN_W}
          aria-valuemax={maxDockW}
          tabindex="0"
          onpointerdown={dockDragStart}
          onpointermove={dockDragMove}
          onpointerup={dockDragEnd}
          onpointercancel={dockDragCancel}
          ondblclick={() => {
            infoHorizontal = false;
            persistInfoWidth(DOCK_W);
            try {
              localStorage.setItem(INFO_HORIZ_KEY, "0");
            } catch {
              // ignore
            }
          }}
          onkeydown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              const next = Math.min(maxDockW, effectiveDockW + 24);
              persistInfoWidth(next);
              infoHorizontal = next >= 480;
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              const next = Math.max(INFO_MIN_W, effectiveDockW - 24);
              persistInfoWidth(next);
              infoHorizontal = next >= 480;
            } else if (e.key === "Home") {
              e.preventDefault();
              persistInfoWidth(INFO_MIN_W);
              infoHorizontal = false;
            } else if (e.key === "End") {
              e.preventDefault();
              persistInfoWidth(maxDockW);
              infoHorizontal = maxDockW >= 480;
            } else {
              return;
            }
            try {
              localStorage.setItem(INFO_HORIZ_KEY, infoHorizontal ? "1" : "0");
            } catch {
              // ignore
            }
          }}
        ></div>
      {/if}
      {#key `${activeSlot}:${targetInfoId}`}
        <InfoPanel
          bind:this={infoPanel}
          peerId={targetInfoId}
          summary={activeDialog?.id === targetInfoId ? activeDialog : profileDialog}
          slot={activeSlot}
          {privacy}
          {now}
          profile={infoId !== null && infoProfile}
          docked={dockId !== null}
          canpin={wide && !ownProfileOverlay && !chatObscured}
          onpinchange={(pinned) => setProfilePinned(targetInfoId, pinned)}
          horizontal={infoHorizontal || panelWidth >= 480}
          {panelWidth}
          ontogglehorizontal={toggleInfoHorizontal}
          onresizewidth={resizeInfoOverlay}
          onclose={closeInfoPanel}
          ondeletechat={profileDialog ? (verified) => {
            if (!chatObscured && panelPeerId === targetInfoId && verified.id === targetInfoId) {
              requestDialogDeletion("delete", profileDialog, verified);
            }
          } : undefined}
          {beginProfileMuteRead}
          getMuted={currentPeerMuted}
          setMuted={setPeerMuted}
          onmessagechat={openProfileConversation}
          onopenchat={openChat}
        />
      {/key}
    </div>
  {/if}
  {/key}
</div>

<div
  class="app-overlays-root"
  use:holdDescriptionScope
  inert={surfaceLocked}
  aria-hidden={surfaceLocked ? "true" : undefined}
>
{#if pendingDelete && pendingTexts}
  {#key pendingDelete}
    <Confirm
      title={pendingTexts.title}
      text={pendingTexts.text}
      checkbox={pendingTexts.checkbox ?? ""}
      checkboxChecked={false}
      checkedConfirmLabel={pendingTexts.checkedLabel ?? ""}
      confirmLabel={pendingTexts.label}
      busyLabel={pendingTexts.busyLabel}
      error={pendingDeleteError}
      onconfirm={(checked) => confirmPending(Boolean(pendingTexts?.checkbox && checked))}
      oncancel={() => (pendingDelete = null)}
    />
  {/key}
{/if}

{#if folderMembershipConfirmation}
  <Confirm
    title={isStreamerActive()
      ? folderMembershipConfirmation.mode === "move" ? "Подтвердите перемещение между папками" : "Подтвердите добавление в папку"
      : folderMembershipConfirmation.mode === "move"
        ? `Переместить чаты из «${sanitizeDisplayLabel(folderMembershipConfirmation.sourceFolderTitle ?? "папки")}» в «${sanitizeDisplayLabel(folderMembershipConfirmation.folderTitle)}»?`
        : `Добавить чаты в «${sanitizeDisplayLabel(folderMembershipConfirmation.folderTitle)}»?`}
    text={isStreamerActive()
      ? `В целевой папке вручную исключено ${folderMembershipConfirmation.preview.excludedIds.length} выбранных чатов. Снять исключения и ${folderMembershipConfirmation.mode === "move" ? "переместить" : "добавить"} чаты?`
      : `В папке «${sanitizeDisplayLabel(folderMembershipConfirmation.folderTitle)}» вручную исключено ${folderMembershipConfirmation.preview.excludedIds.length} выбранных чатов. Снять эти исключения и ${folderMembershipConfirmation.mode === "move" ? "переместить" : "добавить"} их?`}
    confirmLabel={folderMembershipConfirmation.mode === "move" ? "Снять исключения и переместить" : "Снять исключения и добавить"}
    tone="primary"
    onconfirm={() => confirmFolderMembership()}
    oncancel={() => (folderMembershipConfirmation = null)}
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
    requireConfirmation={Boolean(forwarding.requireConfirmation)}
    onpick={forwardTo}
    onclose={() => (forwarding = null)}
  />
{/if}

<Toast />
{#if archiveUndo}
  {#key archiveUndo.receipt.revision + ':' + archiveUndo.receipt.peerId + ':' + (archiveUndo.retryable ? 'retry' : 'new')}
    <ArchiveUndo
      id={archiveUndo.receipt.revision + ':' + archiveUndo.receipt.peerId + ':' + (archiveUndo.retryable ? 'retry' : 'new')}
      label={archiveUndo.label}
      actionLabel={archiveUndo.retryable ? "Повторить" : "Отменить"}
      dismissLabel="Закрыть уведомление об архиве"
      onundo={() => void undoArchive()}
      ondismiss={() => { archiveUndo = null; }}
    />
  {/key}
{/if}
{#if folderMembershipUndo}
  {#key folderMembershipUndo.steps.map((step) => step.token).join(":") + ':' + (folderMembershipUndo.retryable ? 'retry' : 'new')}
  <ArchiveUndo
    id={folderMembershipUndo.steps.map((step) => step.token).join(":") + ':' + (folderMembershipUndo.retryable ? 'retry' : 'new')}
    label={folderMembershipUndo.sourceFolderTitle
      ? `Перемещено из ${isStreamerActive() ? "исходной папки" : `«${sanitizeDisplayLabel(folderMembershipUndo.sourceFolderTitle)}»`} в ${isStreamerActive() ? "папку" : `«${sanitizeDisplayLabel(folderMembershipUndo.folderTitle)}»`}: ${folderMembershipUndo.added}. Уже в целевой: ${folderMembershipUndo.already}.`
      : `Добавлено в ${isStreamerActive() ? "папку" : `«${sanitizeDisplayLabel(folderMembershipUndo.folderTitle)}»`}: ${folderMembershipUndo.added}. Уже здесь: ${folderMembershipUndo.already}.`}
    busy={activeFolderUndoRequests.some((entry) => entry.tokens.has(folderMembershipUndo!.steps[0]?.token ?? ""))}
    actionLabel={folderMembershipUndo.retryable ? "Повторить" : "Отменить"}
    dismissLabel="Закрыть уведомление о папке"
    onundo={() => void undoFolderMembership()}
    ondismiss={() => (folderMembershipUndo = null)}
  />
  {/key}
{/if}
<CurrencyPopover />

{#if editorCovered}
  <div
    class="masked-modal modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby="masked-title"
    aria-describedby="masked-hint"
    tabindex="-1"
    bind:this={maskedPanel}
  >
    <div class="masked-card glass-panel-static">
      <Icon name="eye-off" size={32} />
      <h2 id="masked-title">Окно скрыто</h2>
      <p id="masked-hint">Вернуться к окну можно кнопкой ниже или сочетанием Ctrl+Shift+P.</p>
      <button type="button" disabled={pendingStreamerMode === false} onclick={() => toggleStreamerMode(false)} use:squish>
        Выключить режим стримера
      </button>
    </div>
  </div>
{:else if isStreamerActive()}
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

{#if !isStreamerActive() && activeStoryPeerId !== null && StoriesViewerModalLazy.current}
  {@const StoriesViewerModal = StoriesViewerModalLazy.current}
  {@const resolveViewerStories = prepareStories(storiesGroups, now)}
  {@const viewerStories = resolveViewerStories(dialogs)}
  <StoriesViewerModal
    groups={visibleStoryGroups(viewerStories, activeStoryScope === "archive")}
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
  <div
    class="pill-stack-dock"
    bind:clientHeight={pillDockH}
    inert={drawer}
    aria-hidden={drawer ? "true" : undefined}
  >
    <PillStack {privacy} slot={activeSlot} onopenplugins={() => (pluginsOpen = true)} />
  </div>
{/if}

{#if drawer}
  {@const hideProfile = isStreamerActive()}
  <div class="backdrop" onclick={closeOverlays} role="presentation"
    transition:profileBackdropTransition use:watchSheetMotion
    onintrostart={startSheetIntro} onoutrostart={startSheetOutro}></div>
  <div class="drawer glass-panel-static glass-sheet" role="dialog" aria-modal="true" aria-label="Меню"
    transition:accountMenuTransition use:watchSheetMotion
    onintrostart={startSheetIntro} onoutrostart={startSheetOutro}>
    <nav class="drawer-inner" aria-label="Меню" tabindex="-1" bind:this={drawerEl}>
    <div
      class="drawer-body"
      class:can-scroll-top={drawerCanScrollTop}
      class:can-scroll-bottom={drawerCanScrollBottom}
      bind:this={drawerBodyEl}
      onscroll={syncDrawerScroll}
    >
      <div class="profile-head">
        {#if hideProfile}
          <span class="profile-avatar masked" aria-hidden="true"><Icon name="eye-off" size={23} /></span>
          <span class="name">Профиль скрыт</span>
        {:else}
          {@const displayName = drawerDisplayName(me, "Мой профиль")}
          <button
            type="button"
            class="profile-avatar"
            aria-label="Открыть мой профиль"
            title="Открыть мой профиль"
            onclick={openOwnProfileFromDrawer}
          >
            <Avatar peerId={me.id} photoId={me.photoId} title={displayName} size={50} slot={activeSlot} />
          </button>
          <span class="name" dir="auto">{displayName}</span>
        {/if}
        <div class="profile-actions">
          <button type="button" class="drawer-close" aria-label="Закрыть меню" title="Закрыть меню · Esc" use:squish={{ scale: 0.92 }} onclick={closeOverlays}>
            <Icon name="close" size={17} tone="solid" />
          </button>
        </div>
        {#if !hideProfile}
          <div class="profile-details">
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
            {#if Number.isSafeInteger(me.id) && me.id > 0}
              <button
                type="button"
                class="drawer-id-pill"
                title="Скопировать ID профиля"
                aria-label="Копировать ID"
                onclick={(e) => void copyDrawerId(e)}
              ><Icon name="copy" size={13} tone="solid" /><span>Копировать ID</span></button>
            {/if}
            {#if me.username}
              <button
                type="button"
                class="drawer-qr"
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
              ><Icon name="qr-code" size={15} tone="solid" />QR</button>
            {/if}
          </div>
        {/if}
        <button
          type="button"
          class="theme-pill"
          role="switch"
          aria-checked={theme === "dark"}
          aria-label={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}
          title={theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}
          use:squish={{ scale: 0.97 }}
          onclick={toggleTheme}
        >
          <ThemeGlyph {theme} size={17} />
          <span class="theme-label">{theme === "dark" ? "Включить светлую тему" : "Включить тёмную тему"}</span>
        </button>
      </div>

      <div class="accounts" role="group" aria-label="Аккаунты" aria-busy={switchingAccount}>
        <div class="accounts-bar">
          {#if accounts.length}
            <button
              type="button"
              class="accounts-toggle"
              aria-expanded={drawerAccountsOpen}
              aria-controls={drawerAccountsOpen ? "drawer-accounts-list" : undefined}
              onclick={() => setDrawerAccounts(!drawerAccountsOpen)}
            >
              <span>Аккаунты</span>
              {#if drawerAccountsUnread > 0 && !hideProfile}
                <span class="account-unread" aria-label={`Непрочитанных в других аккаунтах: ${drawerAccountsUnread}`}>
                  {drawerAccountsUnread > 999 ? "999+" : drawerAccountsUnread}
                </span>
              {:else if accounts.length > 1}
                <span class="account-count">{accounts.length}</span>
              {/if}
              <span class="drawer-chevron" aria-hidden="true"><Icon name="chevron-down" size={14} /></span>
            </button>
          {/if}
          <button
            type="button"
            class="add-account"
            disabled={switchingAccount}
            aria-label="Добавить аккаунт"
            title="Добавить аккаунт"
            onclick={addAccount}
          >
            <Icon name={addingAccount ? "loading-ring" : "plus"} size={16} strokeWidth={2.1} />
            <span>{accounts.length ? "Добавить" : "Добавить аккаунт"}</span>
          </button>
        </div>
        {#if drawerAccountsOpen && accounts.length}
          <div class="accounts-list" id="drawer-accounts-list">
            {#each accounts as account, index (account.slot)}
              {@const activeAccount = account.slot === activeSlot}
              {@const fallback = `Аккаунт ${index + 1}`}
              {@const accLabel = hideProfile ? fallback : drawerDisplayName(account, fallback)}
              {@const accountTitle = activeAccount ? "Текущий аккаунт" : accLabel}
              {@const unread = hideProfile ? 0 : activeAccount ? unreadTotal : account.unread}
              <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
              <div
                class="account"
                class:active={activeAccount}
                class:offline={!activeAccount && !account.online}
                role="group"
                title={accLabel}
                aria-label={accLabel}
                oncontextmenu={(event) =>
                  switchingAccount ? event.preventDefault() : openMenu(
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
                <button
                  type="button"
                  class="account-switch"
                  aria-label={unread > 0 ? `${accountTitle}, непрочитанных ${unread}` : accountTitle}
                  disabled={switchingAccount}
                  aria-current={activeAccount ? "true" : undefined}
                  onclick={() => switchAccount(account)}
                >
                  {#if activeAccount || hideProfile}
                    <span class="account-placeholder" aria-hidden="true">
                      <Icon name={activeAccount ? "check-circle" : "user"} size={18} />
                    </span>
                  {:else}
                    <Avatar peerId={account.userId} photoId={account.photoId} title={accLabel} size={30} slot={account.slot} />
                  {/if}
                  <span id={`drawer-account-${index}`} class="account-name" dir="auto">{accountTitle}</span>
                  {#if unread > 0}
                    <span class="account-unread">{unread > 999 ? "999+" : unread}</span>
                  {/if}
                </button>
                <button
                  type="button"
                  class="account-leave"
                  disabled={switchingAccount}
                  aria-label="Выйти из аккаунта"
                  aria-describedby={`drawer-account-${index}`}
                  title={`Выйти из аккаунта: ${accLabel}`}
                  onpointerdown={(event) => event.stopPropagation()}
                  onclick={(event) => {
                    event.stopPropagation();
                    askLogout(account);
                  }}
                ><Icon name="leave" size={16} tone="solid" /></button>
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="drawer-nav" role="group" aria-label="Навигация" bind:this={drawerNavEl}>
        <div class="drawer-shortcuts">
          <button type="button" class="drawer-nav-item shortcut-profile" onclick={openOwnProfileFromDrawer}>
            <Icon name="user" size={21} strokeWidth={1.8} class="menu-ico" />
            <span>Мой профиль</span>
          </button>
          <button type="button" class="drawer-nav-item shortcut-bookmark" onclick={openSaved}>
            <Icon name="bookmark" size={21} strokeWidth={1.8} class="menu-ico" />
            <span>Избранное</span>
          </button>
        </div>
        <button
          type="button"
          class="drawer-nav-item"
          onclick={() => {
            closeOverlays();
            showArchive = true;
          }}
        >
          <Icon name="archive" size={20} strokeWidth={1.8} class="menu-ico" />
          <span>Архив</span>
        </button>
        <button
          type="button"
          class="drawer-nav-item"
          use:squish={{ scale: 0.97 }}
          onclick={() => {
            closeOverlays();
            openContacts();
          }}
        >
          <Icon name="users" size={20} strokeWidth={1.8} class="menu-ico" />
          <span>Контакты</span>
        </button>
        <button
          type="button"
          class="drawer-nav-item"
          use:squish={{ scale: 0.97 }}
          onclick={() => {
            closeOverlays();
            openQuickSwitcher();
          }}
        >
          <Icon name="search" size={20} strokeWidth={1.8} class="menu-ico" />
          <span>Быстрый переход</span>
          <kbd aria-hidden="true">Ctrl+/</kbd>
        </button>
        <button
          type="button"
          class="drawer-nav-item"
          use:squish={{ scale: 0.97 }}
          onclick={() => {
            closeOverlays();
            downloadCenterOpen = true;
          }}
        >
          <Icon name="download" size={20} strokeWidth={1.8} class="menu-ico" />
          <span>{activeDownloadsCount > 0 ? `Загрузки (${activeDownloadsCount})` : "Загрузки"}</span>
        </button>
        <button
          type="button"
          class="drawer-nav-item drawer-more-toggle"
          aria-expanded={drawerMoreOpen}
          aria-controls={drawerMoreOpen ? "drawer-more-group" : undefined}
          use:squish={{ scale: 0.97 }}
          onclick={() => setDrawerMore(!drawerMoreOpen)}
        >
          <Icon name="more" size={20} strokeWidth={2.8} class="menu-ico" tone="solid" />
          <span>Дополнительные функции</span>
          {#if pluginEngine.activeCount > 0 && !pluginEngine.safeMode}
            <span class="drawer-more-badge">{pluginEngine.activeCount}</span>
          {/if}
          <span class="drawer-chevron" aria-hidden="true"><Icon name="chevron-down" size={16} /></span>
        </button>
        {#if drawerMoreOpen}
          <div id="drawer-more-group" class="drawer-more-group" role="group" aria-label="Дополнительные разделы">
            <button
              type="button"
              class="drawer-nav-item"
              onclick={() => {
                drawer = false;
                overlayInvoker = null;
                folderManagerEditId = undefined;
                folderManagerOpen = true;
              }}
            >
              <Icon name="folder" size={19} strokeWidth={1.8} class="menu-ico" />
              <span>Папки</span>
            </button>
            <button
              type="button"
              class="drawer-nav-item"
              onclick={() => {
                closeOverlays();
                channelFeedOpen = true;
              }}
            >
              <Icon name="layers" size={19} strokeWidth={1.8} class="menu-ico" />
              <span>Лента каналов</span>
            </button>
            <button
              type="button"
              class="drawer-nav-item"
              onclick={() => {
                closeOverlays();
                pluginsOpen = true;
              }}
            >
              <Icon name="puzzle" size={19} strokeWidth={1.8} class="menu-ico" />
              <span>Плагины{#if pluginEngine.activeCount > 0 && !pluginEngine.safeMode} ({pluginEngine.activeCount}){/if}</span>
            </button>
            {#if passcodeState.enabled}
              <button
                type="button"
                class="drawer-nav-item"
                onclick={() => {
                  closeOverlays();
                  appLocked = true;
                }}
              >
                <Icon name="shield" size={19} strokeWidth={1.8} class="menu-ico" />
                <span>Заблокировать</span>
              </button>
            {/if}
            {#each pluginEngine.getMenuItems("drawer") as pItem (`${pItem.pluginId}:${pItem.id}`)}
              <button
                type="button"
                class="drawer-nav-item"
                onclick={async () => {
                  const job = startAccountJob(activeSlot);
                  const current = () => !destroyed && !appLocked && activeSlot === job.slot && accountJobIsCurrent(job);
                  closeOverlays();
                  if (!current()) return;
                  try {
                    const res = await pluginEngine.invokeMenuItem(pItem.pluginId, pItem.id, { slot: job.slot, location: "drawer" });
                    if (!current()) return;
                    let copied = true;
                    if (res?.copyText) {
                      try {
                        await navigator.clipboard.writeText(res.copyText);
                      } catch {
                        copied = false;
                        if (current()) showToast("Не удалось скопировать в буфер обмена", "error");
                      }
                    }
                    if (res?.toast && copied && current()) showToast(res.toast);
                  } catch (err) {
                    if (current()) {
                      showToast(describeError(err), "error");
                    }
                  }
                }}
              >
                <Icon name="sparkle" size={19} strokeWidth={1.8} class="menu-ico" />
                <span>{pItem.label}</span>
              </button>
            {/each}
          </div>
        {/if}
      </div>

      <div class="drawer-updater">
        <SidebarUpdateCard
          state={updater.state}
          motion={prefs.highQuality && isProgressMotionAllowed()}
          hasConsumedCompletion={(token) => updater.hasConsumedCompletion(token)}
          onCompletionConsumed={(token) => updater.markCompletionConsumed(token)}
          onDownload={() => void updater.startDownload(true)}
          onCancel={() => void updater.cancelDownload()}
          onPostpone={() => updater.postponeInstall()}
          onSkip={() => updater.skipCurrentUpdate()}
          onInstall={() => void updater.installNow()}
          onRetry={() => void updater.retry()}
          onOpenWhatsNew={(ver, notes) => {
            whatsNewIsInstalled = false;
            whatsNewRelease = buildPreviewChangelogEntry(ver, notes);
          }}
        />
      </div>
    </div>
    <div class="drawer-footer">
      <div class="drawer-footer-actions">
        <button
          type="button"
          class="settings-btn"
          onclick={() => {
            openOverlay("settings");
          }}
        >
          <Icon name="settings" size={20} strokeWidth={1.8} class="menu-ico" />
          <span>Настройки</span>
        </button>
        <button
          type="button"
          class="saver-icon-btn"
          aria-label="Экономия памяти"
          title="Экономия памяти"
          onclick={() => {
            openOverlay("saver");
          }}
        >
          <Icon name="cpu" size={20} strokeWidth={1.8} class="menu-ico" />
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
      ><Logo size={15} /> project_alpha {formatDisplayVersion(version)}</button>
    </div>
    </nav>
  </div>
{/if}

{#if contactsOpen && ContactsLazy.current}
  {@const Contacts = ContactsLazy.current}
  <Contacts {now} slot={activeSlot} onpick={openContact} onclose={() => closeContacts()} />
{:else if contactsOpen}
  <div class="qs-fallback-backdrop" onclick={() => closeContacts()} role="presentation">
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
    <div
      class="modal qs-fallback-card glass-panel-static glass-sheet"
      role="dialog"
      aria-modal="true"
      aria-label="Контакты"
      tabindex="-1"
      bind:this={contactsFallbackEl}
      onclick={(event) => event.stopPropagation()}
    >
      <p role="status">Загрузка контактов…</p>
      <div class="whats-new-err-actions">
        <button type="button" onclick={() => closeContacts()}>Отмена</button>
      </div>
    </div>
  </div>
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
    onresetwidth={resetWidth}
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
    autostartBusy={autostartLoading || autostartSaving}
    bind:cacheBytes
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
    onrefreshFilter={() => void refreshFilter()}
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
      cleanerOnlyPeerId = null;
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
    onprivacyUpdated={acceptSettings}
    onsecurityUpdated={async (st, meta) => {
      securityStatus = st;
      const wiped = meta?.wipedSlots ?? [];
      if ((st.hasPin && !st.revealed) || wiped.length > 0) {
        await syncAfterSecurityChange(wiped);
      } else {
        await loadAccounts();
      }
    }}
    commandOverrides={prefs.commandOverrides}
    commandContext="navigation"
    {commandCapabilities}
    onCommandOverridesChange={(next: Overrides) => saveCommandOverrides(next)}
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
    onlyPeerId={cleanerOnlyPeerId}
    slot={activeSlot}
    onclose={() => {
      cleanerOpen = false;
      cleanerPeerId = null;
      cleanerOnlyPeerId = null;
    }}
    ondeleted={removeDeletedDialog}
  />
{/if}

{#if LocalChannelsModalLazy.current}
  {@const LocalChannelsModal = LocalChannelsModalLazy.current}
  <LocalChannelsModal
    open={localChannelsOpen}
    accountSlot={activeSlot}
    sharedRows={localChannelRows}
    {getLocalListRevision}
    onopenchannel={(peerId, row) => {
      localChannelsOpen = false;
      open(findDialog(dialogs, peerId) ?? localChannelDialog(row));
    }}
    onchanged={updateLocalChannels}
    onremoved={applyLocalRemoval}
    oninvalidated={() => void syncLocalChannels(false, true)}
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
  <div
    class="whats-new-err-backdrop"
    use:whatsNewDialog={{ onEscape: () => (whatsNewRelease = null) }}
    role="dialog"
    aria-modal="true"
    aria-label="Ошибка загрузки окна «Что нового»"
  >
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
    spoilerChatIds={coveredPeers}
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
      openContacts(quickSwitcherInvoker);
    }}
    onopencleaner={() => {
      quickSwitcherOpen = false;
      cleanerPeerId = null;
      cleanerOnlyPeerId = null;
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
{:else if quickSwitcherOpen}
  <div class="qs-fallback-backdrop" onclick={closeQuickSwitcherFallback} role="presentation">
    <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
    <div
      class="modal qs-fallback-card glass-panel-static glass-sheet"
      role="dialog"
      aria-modal="true"
      aria-label="Быстрый переход"
      tabindex="-1"
      bind:this={quickSwitcherFallbackEl}
      onclick={(event) => event.stopPropagation()}
    >
      {#if QuickSwitcherModalLazy.error}
        <p role="alert">Не удалось загрузить быстрый переход.</p>
        <div class="whats-new-err-actions">
          <button type="button" onclick={() => void QuickSwitcherModalLazy.load()}>Повторить</button>
          <button type="button" onclick={closeQuickSwitcherFallback}>Закрыть</button>
        </div>
      {:else}
        <p role="status">Загрузка быстрого перехода…</p>
        <div class="whats-new-err-actions">
          <button type="button" onclick={closeQuickSwitcherFallback}>Закрыть</button>
        </div>
      {/if}
    </div>
  </div>
{/if}

{#if channelFeedOpen && ChannelFeedModalLazy.current}
  {@const ChannelFeedModal = ChannelFeedModalLazy.current}
  <ChannelFeedModal
    accountSlot={activeSlot}
    {dialogs}
    onlocalchannels={updateLocalChannels}
    onlocalread={(row) => applyLocalRead(row.peerId, row.subscriptionId, row.readThroughId, row.unreadCount)}
    onmarkread={(pid, slot, snapshot) => {
      if (slot !== activeSlot) return;
      const current = findDialog(dialogs, pid);
      // A delivery while the request was in flight owns its new unread count.
      if (current && current.lastId === snapshot.lastId && current.unread === snapshot.unread &&
        current.unreadMark === snapshot.unreadMark) onread(pid);
    }}
    onopenpost={(post: FeedPost) => {
      channelFeedOpen = false;
      if (post.isLocal && !localDialogFor(post.peerId) && !findDialog(dialogs, post.peerId)) {
        // The light-weight local list may still be loading when a post is opened.
        rememberLocalPreview({
          id: post.peerId, kind: "channel", title: post.peerTitle, photoId: post.peerPhotoId,
          lastText: maskMessageSpoilers(post.message), lastId: post.message.id, lastDate: post.message.date, lastOutgoing: false,
          unread: 0, pinned: false, localPinOrder: 0, archived: false, readOutbox: 0,
          unreadReactions: 0, muted: false, contact: false, bot: false, presence: null,
        });
      }
      openFound({
        message: post.message,
        peer: { kind: "channel", title: post.peerTitle, photoId: post.peerPhotoId },
      });
    }}
    onclose={() => (channelFeedOpen = false)}
  />
{/if}

{#if downloadCenterOpen && DownloadCenterModalLazy.current}
  {@const DownloadCenterModal = DownloadCenterModalLazy.current}
  <DownloadCenterModal
    slot={activeSlot}
    onclose={() => (downloadCenterOpen = false)}
    onopenfile={(item: DownloadItem) => {
      if (!item.localPath) {
        showToast("Файл ещё не сохранён на диск.", "error");
        return;
      }
      void api.openDownloadedFile(item.localPath).catch((err) => {
        showToast(describeError(err), "error");
      });
    }}
    onrevealfile={(item: DownloadItem) => {
      if (!item.localPath) {
        showToast("Путь к файлу недоступен.", "error");
        return;
      }
      void revealItemInDir(item.localPath).catch((err) => {
        showToast(describeError(err), "error");
      });
    }}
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
    bind:this={folderManagerModal}
    {folders}
    initialFolderId={folderManagerEditId}
    waitingForWrite={folderWritePending}
    getFolderRevision={() => foldersGen}
    onrefreshneeded={(order) => {
      if (folderManagerOpen && !switchingAccount && !securityCurtain && !passcodePending) reconcileFolderWrite(order);
    }}
    refreshStatus={folderRefreshStatus}
    onretryrefresh={retryFolderRefresh}
    {dialogs}
    selfId={me.id}
    slot={activeSlot}
    onupdated={(next?: Folder[]) => {
      if (!folderManagerOpen || switchingAccount || securityCurtain || passcodePending) return;
      if (Array.isArray(next)) publishFolderSnapshot(next);
      else void loadFolders();
    }}
    onclose={() => { folderManagerOpen = false; folderManagerEditId = undefined; }}
  />
{/if}
</div>

{#if securityCurtain || passcodePending}
  <div class="security-curtain" role="status" aria-live="polite">
    <div class="hidden-pin-card glass-panel-static">
      <h3>{securityCurtain ? "Переключение режима скрытия" : "Проверка блокировки"}</h3>
      {#if securityCurtain && securityCurtainError}
        <p class="hidden-pin-err" role="alert">{securityCurtainError}</p>
        <div class="hidden-pin-actions">
          <button type="button" onclick={() => void retrySecurityMask()}>Повторить</button>
        </div>
      {:else}
        <p class="dim">{securityCurtain ? "Закрытие скрытого профиля…" : "Проверка кода-пароля…"}</p>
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
    position: relative;
    height: 100%;
    display: grid;
    grid-template-columns: 336px 1fr;
    /* Keep the dock's height queries stable while the chat and rail animate.
       An implicit auto row measures both at zero height on each intrinsic pass. */
    grid-template-rows: minmax(0, 1fr);
    --dur-layout: calc(280ms * var(--anim-speed-scale, 1));
    background: var(--bg);
    transition:
      padding var(--dur-layout) cubic-bezier(0.22, 1, 0.36, 1),
      gap var(--dur-layout) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .layout.floating {
    padding: 8px;
    gap: 8px;
  }

  /* Do not animate through a transiently clipped primary chat on split. */
  .layout.split-visible {
    transition: none;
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
      border-radius var(--dur-layout) cubic-bezier(0.22, 1, 0.36, 1),
      border-color var(--dur-layout) ease,
      box-shadow var(--dur-layout) ease;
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
    transition: opacity var(--dur-layout) ease;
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
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    border: 0;
    border-inline-end: 1px solid var(--border);
    border-radius: 0;
  }

  .layout.floating aside > :global(:first-child) {
    border-radius: inherit;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) :is(.layout, aside, section),
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) aside::after {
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
    top: 50%;
    width: 3px;
    height: 48px;
    transform: translate(-50%, -50%);
    border-radius: 999px;
    background: var(--control-border, var(--text-dim));
    opacity: 0.35;
    pointer-events: none;
    transition: opacity var(--dur-ui) var(--ease-ui), transform var(--dur-ui) var(--ease-ui), background-color var(--dur-ui) var(--ease-ui), height var(--dur-ui) var(--ease-ui);
  }

  .layout.resizing .grip::after {
    height: 64px;
    background: var(--accent);
    opacity: 0.85;
  }

  @media (hover: hover) {
    .grip:hover::after {
      height: 64px;
      background: var(--accent);
      opacity: 0.78;
    }
  }

  .grip:focus-visible {
    outline: none;
  }

  .grip:focus-visible::after {
    height: 68px;
    background: var(--focus-ring, var(--accent));
    transform: translate(-50%, -50%) scaleX(1.33);
    opacity: 0.95;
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
      border-radius var(--dur-layout) cubic-bezier(0.22, 1, 0.36, 1),
      border-color var(--dur-layout) ease;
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

  .primary-chat-host {
    position: absolute;
    inset: 0;
  }

  .primary-chat-host.hidden {
    display: none;
  }

  .split-grip {
    flex-shrink: 0;
    touch-action: none;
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
    transition: width var(--dur-ui) var(--ease-ui), background-color var(--dur-ui) var(--ease-ui);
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
    min-height: max(32px, 1.5em);
    padding: 0 8px 0 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    border-bottom: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-raised) 78%, transparent);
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

  .split-pane-label > span {
    overflow: hidden;
    text-overflow: ellipsis;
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

  /* Anchor profile sheets to the chat's grid area. A conversation profile
     becomes column three when there is room, keeping its media and scroll. */
  .profile-layer {
    position: absolute;
    grid-column: 2;
    grid-row: 1;
    inset: 0;
    z-index: var(--z-panel, 25);
    overflow: hidden;
  }
  .layout.floating .profile-layer {
    margin: 1px;
    border-radius: calc(var(--radius-sheet, 20px) - 1px);
  }

  .dock {
    position: relative;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }

  .dock-grip {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 8px;
    z-index: 8;
    cursor: col-resize;
    touch-action: none;
    background: transparent;
  }

  .dock-grip::after {
    content: "";
    position: absolute;
    left: 2px;
    top: 24px;
    bottom: 24px;
    width: 2px;
    border-radius: 999px;
    background: var(--accent);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--dur-ui) var(--ease-ui), width var(--dur-ui) var(--ease-ui);
  }

  .dock-grip:hover::after,
  .dock.resizing .dock-grip::after,
  .dock-grip:focus-visible::after {
    opacity: 0.72;
  }

  .dock-grip:focus-visible {
    outline: none;
  }

  .layout:not(.floating) .dock {
    --surface-shadow: 0 0 transparent;
    background-image: none;
    box-shadow: none;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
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
    padding: clamp(10px, 4%, 24px);
    container: empty-stage / inline-size;
  }

  .empty-card {
    width: min(396px, 100%);
    min-width: 0;
    overflow: hidden;
    padding: clamp(14px, 5cqi, 24px);
    border-radius: var(--radius-sheet, 22px);
    background: var(--readable-surface-bg, var(--glass-panel-solid));
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 12px;
  }

  .empty-title {
    max-width: 100%;
    min-width: 0;
    margin: 0 0 6px;
    line-height: 1.25;
    text-wrap: balance;
    font-size: calc(21px * var(--text-scale, var(--scale, 1)));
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

  .empty-mark {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    gap: 14px;
  }

  .empty-mark::before,
  .empty-mark::after {
    content: "";
    width: 22%;
    height: 1px;
    background: linear-gradient(to right, transparent, color-mix(in srgb, var(--accent) 45%, transparent));
  }

  .empty-mark::after {
    transform: scaleX(-1);
  }

  .empty-actions {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    width: 100%;
    gap: 6px;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    container: empty-actions / inline-size;
  }

  .empty-action {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 46px;
    padding: 10px 14px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--control-border, var(--hairline));
    background: color-mix(in srgb, var(--bg-input) 56%, transparent);
    color: var(--text);
    font: inherit;
    font-weight: 500;
    line-height: 1.35;
    cursor: pointer;
    text-align: start;
    transition: background-color var(--dur-ui) var(--ease-ui), border-color var(--dur-ui) var(--ease-ui);
  }

  .empty-action > span {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .empty-action :global(.ox-icon) {
    flex: none;
    color: var(--text-dim);
    transition: color var(--dur-ui) var(--ease-ui);
  }

  .empty-action.primary {
    min-height: 50px;
    margin-bottom: 4px;
    background-color: color-mix(in srgb, var(--accent) 16%, var(--bg-input));
    border-color: color-mix(in srgb, var(--accent) 52%, transparent);
    font-weight: 600;
  }

  .empty-action kbd {
    padding: 2px 7px;
    border: 1px solid var(--field-border);
    border-radius: 6px;
    background: color-mix(in srgb, var(--glass-panel-solid) 68%, transparent);
    color: var(--text-dim-glass);
    font: inherit;
    font-size: 0.85em;
    white-space: nowrap;
  }

  .empty-action:is(:hover, :focus-visible) {
    background-color: color-mix(in srgb, var(--accent) 12%, var(--bg-hover));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .empty-action.primary:is(:hover, :focus-visible) {
    background-color: color-mix(in srgb, var(--accent) 24%, var(--bg-input));
  }

  .empty-action.primary :global(.ox-icon),
  .empty-action:is(:hover, :focus-visible) :global(.ox-icon) {
    color: var(--accent);
  }

  @container empty-actions (max-width: 19em) {
    .empty-action {
      gap: 8px;
      padding-inline: 10px;
    }

    .empty-action kbd {
      display: none;
    }
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-drawer, 30);
    background: var(--scrim);
    animation: none;
  }

  .drawer {
    position: fixed;
    inset: 12px auto 12px 12px;
    margin: auto 0;
    z-index: calc(var(--z-drawer, 30) + 1);
    width: min(clamp(332px, calc(315px * var(--text-scale, 1)), 396px), calc(100% - 24px));
    max-height: calc(100% - 24px);
    height: fit-content;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: var(--radius-sheet);
    color: var(--text);
    font-size: var(--fs-md);
    line-height: 1.3;
    overflow-wrap: anywhere;
    container: menu / inline-size;
    transform-origin: left center;
    animation: none;
  }

  .drawer:global([data-sheet-exiting]), .backdrop:global([data-sheet-exiting]) { pointer-events: none; }

  .drawer:focus,
  .drawer-inner:focus {
    outline: none;
  }

  .drawer-inner {
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1 1 auto;
    overflow: hidden;
  }

  .drawer-body.can-scroll-top {
    box-shadow: inset 0 10px 10px -10px rgb(0 0 0 / 38%);
  }

  .drawer-body.can-scroll-bottom {
    box-shadow: inset 0 -10px 10px -10px rgb(0 0 0 / 38%);
  }

  .drawer-body.can-scroll-top.can-scroll-bottom {
    box-shadow:
      inset 0 10px 10px -10px rgb(0 0 0 / 38%),
      inset 0 -10px 10px -10px rgb(0 0 0 / 38%);
  }

  @media (max-height: 500px) {
    .profile-head {
      padding: 8px 10px 8px 14px;
    }
    .drawer-nav-item {
      min-height: 34px;
    }
  }

  .drawer-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: thin;
    overscroll-behavior: contain;
    scroll-padding-block: 6px;
  }

  .drawer-updater:not(:empty) {
    padding: 4px 10px 8px;
  }

  .drawer button {
    min-width: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font-weight: 500;
    text-align: start;
    overflow-wrap: anywhere;
  }

  .drawer button:focus-visible {
    outline-offset: -2px;
  }

  .drawer button:hover:where(:enabled),
  .drawer button:focus-visible {
    background-color: var(--hover-quiet);
  }

  .drawer button:active:enabled {
    background-color: var(--hover-quiet-active);
  }

  .profile-head {
    position: relative;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 0 10px;
    padding: 14px 12px 12px 17px;
    background:
      radial-gradient(ellipse at 4% 0, color-mix(in srgb, var(--accent) 18%, transparent), transparent 78%),
      linear-gradient(110deg, var(--cat-blue-bg), transparent 85%);
  }

  :global(:root[data-icon-pack="hellas"]) .profile-head {
    padding-bottom: 21px;
  }

  :global(:root[data-icon-pack="hellas"]) .profile-head::after {
    content: "";
    position: absolute;
    inset: auto 14px 4px;
    height: 8px;
    background: linear-gradient(to right, transparent, var(--cat-amber-fg) 17% 83%, transparent);
    mask: url("../assets/hellas-meander.svg") center / 14px 8px repeat-x;
    opacity: 0.55;
    pointer-events: none;
  }

  .drawer .profile-avatar {
    grid-row: span 2;
    display: grid;
    place-items: center;
    width: 54px;
    height: 54px;
    border-radius: 50%;
    background: var(--cat-blue-bg);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 60%, transparent), 0 3px 10px rgb(0 0 0 / 12%);
  }

  .drawer .profile-avatar:is(:hover, :focus-visible):enabled {
    outline-offset: 2px;
    box-shadow: 0 0 0 2px var(--accent), 0 4px 14px var(--cat-blue-bg);
  }

  .profile-head .name {
    min-width: 0;
    font-size: var(--fs-lg);
    font-weight: 650;
    line-height: 1.2;
    text-wrap: pretty;
  }

  .profile-details,
  .profile-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .profile-details {
    grid-column: 2 / -1;
    flex-wrap: wrap;
    gap: 3px 5px;
  }

  .drawer .theme-pill {
    grid-column: 1 / -1;
    justify-content: flex-start;
    width: 100%;
    min-height: 32px;
    margin-top: 8px;
    padding: 5px 10px;
    gap: 8px;
    border-radius: var(--radius-control, 12px);
    background-color: var(--hover-quiet);
    color: var(--text);
    font-size: var(--fs-sm);
    font-weight: 500;
  }

  .drawer .drawer-close,
  .drawer .account-leave {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    color: var(--text-dim-glass);
  }

  .drawer .theme-pill:hover:enabled {
    background-color: var(--hover-quiet-active);
  }

  .drawer .drawer-phone-btn,
  .drawer .drawer-id-pill,
  .drawer .drawer-qr {
    min-height: 24px;
    max-width: 100%;
    border-radius: var(--radius-xs);
    color: var(--text-dim-glass);
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    gap: 4px;
    padding-inline: 5px;
  }

  .drawer .drawer-phone-btn {
    flex-basis: 100%;
    justify-content: flex-start;
    margin-left: -4px;
    font-size: var(--fs-sm);
  }

  .drawer-phone-btn.blurred {
    filter: blur(5px);
    user-select: none;
  }

  .drawer .drawer-id-pill,
  .drawer .drawer-qr {
    background-color: var(--hover-quiet);
  }

  .drawer .drawer-qr {
    color: color-mix(in srgb, var(--cat-blue-fg) 85%, var(--text));
    font-weight: 600;
  }

  .drawer .profile-details button:hover:enabled {
    background-color: var(--hover-quiet-active);
    color: var(--text);
  }

  .accounts {
    margin: 0 10px;
    padding-block: 4px;
    border-bottom: 1px solid var(--hairline);
  }

  .accounts-bar,
  .account,
  .drawer-footer-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .accounts-bar {
    flex-wrap: wrap;
  }

  .drawer .accounts-toggle,
  .drawer .add-account {
    min-height: 34px;
    gap: 5px;
    padding: 4px 9px;
    font-size: var(--fs-sm);
    font-weight: 600;
    color: var(--text-dim-glass);
  }

  .drawer .add-account {
    margin-inline-start: auto;
    color: var(--cat-blue-fg);
  }

  .drawer-chevron {
    display: inline-flex;
    flex: none;
    color: var(--text-dim-glass);
    transition: transform var(--dur-reveal) var(--ease-out-expo);
  }

  [aria-expanded="true"] .drawer-chevron {
    transform: rotate(180deg);
  }

  .accounts-list {
    display: grid;
    gap: 2px;
    max-height: clamp(92px, 26vh, 198px);
    overflow: auto;
    scrollbar-width: thin;
    scroll-padding-block: 4px;
    padding: 2px 0 4px;
  }

  .account {
    min-width: 0;
    border-radius: var(--radius-control);
  }

  .account.active {
    background: var(--cat-blue-bg);
    box-shadow: inset 3px 0 0 var(--accent);
  }

  .drawer .account-switch {
    justify-content: flex-start;
    flex: 1;
    gap: 9px;
    min-height: 40px;
    padding: 4px 7px;
    font-size: var(--fs-sm);
    font-weight: 600;
  }

  .account-name {
    min-width: 0;
    text-align: start;
  }

  .account-placeholder {
    display: grid;
    place-items: center;
    flex: 0 0 30px;
    height: 30px;
    color: var(--cat-blue-fg);
  }

  .account-unread,
  .account-count,
  .drawer-more-badge {
    flex: none;
    padding: 2px 6px;
    border-radius: var(--radius-pill);
    background: var(--hover-quiet);
    color: var(--text-dim-glass);
    font-size: var(--fs-xs);
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  .account-unread {
    color: var(--accent-text);
    background: var(--accent);
    font-weight: 650;
  }

  .account-switch .account-unread {
    margin-inline-start: auto;
  }

  .drawer .account-leave:hover {
    background: var(--danger);
    color: var(--danger-text);
  }

  .drawer-nav {
    display: grid;
    gap: 1px;
    padding: 8px 10px;
  }

  .drawer .drawer-nav-item,
  .drawer .settings-btn,
  .drawer .saver-icon-btn {
    justify-content: flex-start;
    min-height: 40px;
    padding: 7px 11px;
    gap: 13px;
  }

  .drawer :global(.menu-ico) {
    flex: none;
    color: var(--text-dim-glass);
    transition: color var(--dur-ui) var(--ease-ui);
  }

  .drawer button:is(:hover, :focus-visible) :global(.menu-ico) {
    color: var(--cat-blue-fg);
  }

  .drawer .drawer-nav-item kbd {
    margin-inline-start: auto;
    border: 1px solid var(--hairline);
    border-radius: var(--radius-xs);
    padding: 2px 5px;
    font-family: inherit;
    font-size: var(--fs-xs);
    color: var(--text-dim-glass);
    white-space: nowrap;
  }

  .drawer-shortcuts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
    margin-bottom: 5px;
  }

  .drawer-shortcuts .drawer-nav-item {
    flex-direction: column;
    justify-content: center;
    min-height: 62px;
    gap: 5px;
    padding: 9px;
    text-align: center;
    text-wrap: balance;
    font-size: var(--fs-sm);
    font-weight: 600;
    background-color: var(--shortcut-bg);
    border-radius: var(--radius-card);
  }

  .drawer-shortcuts .shortcut-profile {
    --shortcut-bg: var(--cat-blue-bg);
    --shortcut-fg: var(--cat-blue-fg);
  }

  .drawer-shortcuts .shortcut-bookmark {
    --shortcut-bg: var(--cat-violet-bg);
    --shortcut-fg: var(--cat-violet-fg);
  }

  .drawer .drawer-shortcuts .drawer-nav-item :global(.menu-ico) {
    color: var(--shortcut-fg);
  }

  .drawer-shortcuts .drawer-nav-item:is(:hover, :focus-visible):enabled {
    background-color: color-mix(in srgb, var(--shortcut-fg) 12%, var(--shortcut-bg));
  }

  .drawer .drawer-more-toggle .drawer-chevron {
    margin-inline-start: auto;
  }

  .drawer-more-group {
    display: grid;
    margin: 2px 0 2px 20px;
    padding-left: 7px;
    border-left: 1px solid var(--hairline);
  }

  .drawer-more-group .drawer-nav-item {
    font-size: var(--fs-sm);
    min-height: 36px;
  }

  .drawer-footer {
    position: relative;
    z-index: 1;
    flex: none;
    padding: 6px 10px;
    border-top: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--bg-input) 23%, transparent);
  }

  .drawer .settings-btn {
    flex: 1;
    font-weight: 600;
  }

  .drawer .saver-icon-btn {
    justify-content: center;
    width: 40px;
    padding: 0;
    flex: none;
  }

  .drawer .version {
    width: 100%;
    min-height: 28px;
    gap: 7px;
    padding: 4px 8px;
    font-size: var(--fs-xs);
    color: var(--text-dim-glass);
    text-align: center;
    flex-wrap: wrap;
  }

  .drawer .version:hover {
    color: var(--text);
  }

  /* Use the actual text size so a narrow window and larger type reflow together. */
  @container menu (max-width: 18em) {
    .profile-head { padding-inline: 10px; gap: 4px 8px; }
    .profile-head .name { grid-column: 1 / -1; grid-row: 2; }
    .drawer .profile-avatar { grid-row: 1; }
    .profile-actions { grid-column: 3; grid-row: 1; }
    .profile-details { grid-column: 1 / -1; }
    .drawer-nav-item kbd { display: none; }
    .accounts-bar { gap: 0; }
    .drawer .accounts-toggle,
    .drawer .add-account { gap: 3px; padding-inline: 4px; }
    .drawer-shortcuts { grid-template-columns: 1fr; }
    .drawer-shortcuts .drawer-nav-item { flex-direction: row; min-height: 40px; gap: 8px; }
  }

  @media (max-height: 510px) {
    .drawer-footer {
    position: relative;
    z-index: 1; padding-block: 3px; }
    .drawer-nav { padding-block: 5px; }
    .drawer .drawer-nav-item { min-height: 36px; padding-block: 5px; }
    .drawer-shortcuts .drawer-nav-item { flex-direction: row; }
  }

  .drawer-more-group,
  .accounts-list {
    animation: drawer-sections-in var(--dur-reveal) var(--ease-out-expo) backwards;
  }

  @keyframes drawer-sections-in {
    from { opacity: 0; transform: translateY(-5px); }
  }

  :global(:root:is([data-reduced-motion="true"], [data-bg-idle="true"], [data-eco="true"], [data-hq="false"])) :is(.backdrop, .drawer, .accounts-list, .drawer-more-group) {
    animation-duration: 0s !important;
  }

  :global(:root:is([data-reduced-motion="true"], [data-bg-idle="true"], [data-eco="true"], [data-hq="false"])) .drawer :is(button, .drawer-chevron, :global(.menu-ico)),
  :global(:root:is([data-eco="true"], [data-bg-idle="true"])) :is(.grip, .split-grip, .dock-grip)::after,
  :global(:root[data-reduced-motion="true"]) .grip::after,
  :global(:root[data-reduced-motion="true"]) .empty-action,
  :global(:root[data-reduced-motion="true"]) .empty-action :global(.ox-icon),
  :global(:root[data-reduced-motion="true"]) section,
  :global(:root[data-reduced-motion="true"]) .forum-discovery button {
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .drawer,
    .accounts-list,
    .drawer-more-group {
      animation-duration: 0s !important;
    }

    .grip::after,
    .empty-action,
    .empty-action :global(.ox-icon),
    .drawer button,
    .drawer .drawer-chevron,
    .drawer :global(.menu-ico),
    section,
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
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
  }

  :global(:root[data-eco="true"]) .hidden-pin-backdrop,
  :global(:root[data-hq="false"]) .hidden-pin-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .hidden-pin-backdrop {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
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

  .masked-modal {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-confirm, 79) - 1);
    display: grid;
    place-items: center;
    background: rgb(0 0 0 / 38%);
    outline: none;
  }
  .masked-card {
    display: grid;
    justify-items: center;
    gap: 12px;
    width: min(392px, calc(100vw - 28px));
    max-height: calc(100dvh - 28px);
    padding: 22px;
    border-radius: 22px;
    text-align: center;
    color: var(--text);
    background-color: var(--bg-raised);
    box-shadow: var(--glass-shadow);
    overflow: auto;
    overflow-wrap: anywhere;
    text-wrap: balance;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }
  .masked-card :global(svg) { color: var(--accent); }
  .masked-card h2 { margin: 0; font-size: 1.24em; }
  .masked-card p { margin: 0; line-height: 1.4; text-wrap: pretty; }
  .masked-card button {
    padding: 10px 14px;
    border-radius: 13px;
    font: inherit;
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, var(--bg));
    cursor: pointer;
  }
  .masked-card button:hover { background: color-mix(in srgb, var(--accent) 21%, var(--bg)); }
  .masked-card button:focus-visible { outline: 2px solid var(--focus-ring, var(--accent)); outline-offset: 2px; }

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
    background: rgb(8 12 20 / 56%);
    backdrop-filter: blur(10px);
  }

  .whats-new-err-card {
    max-width: min(340px, calc(100% - 24px));
    max-height: calc(100dvh - 24px);
    overflow-y: auto;
    overflow-wrap: anywhere;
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
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }

  .qs-fallback-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: min(12vh, 96px) 16px 24px;
    background: var(--scrim);
  }

  .qs-fallback-card {
    width: min(400px, 100%);
    max-height: calc(100dvh - 48px);
    overflow-y: auto;
    overflow-wrap: anywhere;
    padding: 18px 20px;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .qs-fallback-card p {
    margin: 0;
    font-size: var(--fs-md);
  }
</style>
