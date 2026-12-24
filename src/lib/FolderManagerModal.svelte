<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { cubicOut } from "svelte/easing";
  import type { TransitionConfig } from "svelte/transition";
  import Avatar from "./Avatar.svelte";
  import Confirm from "./Confirm.svelte";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  import VirtualList from "./VirtualList.svelte";
  import { settings } from "./settings.svelte";
  import { normalizeListQuery, normalizedDialogTitle } from "./listSearch";
  import { focusVirtualRow } from "./focusVirtualRow";
  import Icon from "./Icon.svelte";
  import { folderIcon, FOLDER_ICON_PRESETS } from "./folderIcons";
  import { floatingWindow } from "./floatingWindow";
  import { applyFolderOrder, loadFolderOrder, moveFolderInOrder, saveFolderOrder, type FolderRefreshStatus } from "./folderOrder";
  import FolderRefreshNotice from "./FolderRefreshNotice.svelte";
  import {
    api,
    describeError,
    dialogTitle,
    folderMatcher,
    type Dialog,
    type Folder,
    type FolderEditInput,
    type FoundChat,
  } from "./ipc";
  import { overscroll, squish } from "./liquidGlass";
  import { subscribeMotionPolicy } from "./liquidGlass/motionPolicy";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { isUiMotionAllowed, uiMotionDuration } from "./uiMotion";

  const EMOJI_PRESETS = [
    ...FOLDER_ICON_PRESETS.map(({ emoji }) => emoji),
    "💬", "👥", "🤖", "⭐", "🎮", "🎵", "🔥", "📚", "🔒",
  ];

  let {
    folders,
    dialogs,
    selfId,
    slot,
    initialFolderId,
    waitingForWrite = false,
    getFolderRevision,
    onrefreshneeded,
    refreshStatus = "idle",
    onretryrefresh = () => {},
    onupdated,
    onclose,
  }: {
    folders: Folder[];
    dialogs: Dialog[];
    selfId: number;
    slot: string;
    initialFolderId?: number;
    waitingForWrite?: boolean;
    getFolderRevision?: () => number;
    onrefreshneeded?: (confirmedOrder?: number[]) => void;
    refreshStatus?: FolderRefreshStatus;
    onretryrefresh?: () => void;
    onupdated: (next: Folder[]) => void;
    onclose: () => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let folderListEl = $state<HTMLDivElement>();
  let titleInputEl = $state<HTMLInputElement>();
  let invoker: HTMLElement | null = null;

  // svelte-ignore state_referenced_locally
  let loadedSlot = slot;
  let slotGen = 0;
  let dragSlot = "";
  // svelte-ignore state_referenced_locally
  let orderIds = $state<number[]>(loadFolderOrder(slot));

  $effect(() => {
    if (slot !== loadedSlot) {
      stopDrag(false);
      cancelVisualMotions();
      slotGen += 1;
      loadedSlot = slot;
      orderIds = loadFolderOrder(slot);
      if (view === "edit") cancelEdit();
      confirmDeleteId = null;
      confirmDiscard = null;
      cancelExternalNavigation();
      initialEditFolder = null;
      orphanedDraft = false;
      extraDialogs = [];
      cachedSearchActive = false;
      orderAnnouncement = "";
      writing = false;
      errorText = "";
    }
  });

  const orderedFolders = $derived(applyFolderOrder(folders, orderIds));

  let view = $state<"list" | "edit">("list");
  let orderAnnouncement = $state("");
  let canScrollTop = $state(false);
  let canScrollBottom = $state(false);
  let savingOrder = $state(false);

  function syncFolderScroll() {
    const el = folderListEl;
    if (!el) {
      canScrollTop = false;
      canScrollBottom = false;
      return;
    }
    canScrollTop = el.scrollTop > 2;
    canScrollBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
  }

  $effect(() => {
    void orderedFolders.length;
    void folderListEl;
    void tick().then(syncFolderScroll);
  });
  let editingFolderId = $state<number | null>(null);
  let initialEditFolder = $state<Folder | null>(null);
  let confirmDeleteId = $state<number | null>(null);
  let confirmDiscard = $state<"list" | "close" | "action" | null>(null);
  let pendingDiscardAction = $state<{ proceed: () => void; cancel: () => void } | null>(null);
  let orphanedDraft = $state(false);
  let initialDraftSnapshot = $state("");
  let writing = $state(false);
  let exiting = $state(false);
  const busy = $derived(writing || waitingForWrite || exiting);
  // An earlier sidebar drag can roll back while this dialog is already open.
  $effect(() => {
    if (!waitingForWrite) orderIds = loadFolderOrder(slot);
  });
  let errorText = $state("");

  // Create / edit form state.
  let draftTitle = $state("");
  let draftEmoticon = $state<string | null>("📁");
  let draftContacts = $state(false);
  let draftNonContacts = $state(false);
  let draftGroups = $state(false);
  let draftChannels = $state(false);
  let draftBots = $state(false);
  let draftExcludeMuted = $state(false);
  let draftExcludeRead = $state(false);
  let draftExcludeArchived = $state(false);
  let draftInclude = $state<number[]>([]);
  let draftPinnedPeers = $state<number[]>([]);
  let draftExclude = $state<number[]>([]);
  let dialogQuery = $state("");
  const deleteLabel = $derived(masked ? "Папка" : folderLabel(folders.find((folder) => folder.id === editingFolderId) ?? { title: draftTitle }));

  let dialogSearch = $state<HTMLInputElement>();
  let pickerList = $state<HTMLDivElement>();
  let extraDialogs = $state<Dialog[]>([]);
  let cachedSearchActive = $state(false);
  let remoteSearchState = $state<"idle" | "loading" | "ready" | "error">("idle");
  let searchGen = 0;
  let resolveGen = 0;
  let currentSearch = $state<{ query: string; slot: string; generation: number } | null>(null);
  let remoteSearchMatches = $state<{ query: string; slot: string; generation: number; ids: number[] } | null>(null);
  const pickerRowHeight = $derived(Math.max(48, Math.ceil(24 * settings.textScalePct / 100) + 20));
  const normalizedDialogQuery = $derived(normalizeListQuery(dialogQuery));
  const remoteSearchMatchedIds = $derived.by(() => {
    const current = currentSearch;
    const result = remoteSearchMatches;
    if (!current || !result || current.query !== result.query || current.slot !== result.slot || current.generation !== result.generation) {
      return new Set<number>();
    }
    return new Set(result.ids);
  });
  const allKnownDialogs = $derived.by(() => {
    if (extraDialogs.length === 0) return dialogs;
    const seen = new Set(dialogs.map((d) => d.id));
    const extras = extraDialogs.filter((d) => !seen.has(d.id));
    return extras.length ? [...dialogs, ...extras] : dialogs;
  });
  const knownDialogIds = $derived(new Set(allKnownDialogs.map((d) => d.id)));
  const filteredDialogs = $derived(
    normalizedDialogQuery
      ? allKnownDialogs.filter((d) =>
          normalizedDialogTitle(d).includes(normalizedDialogQuery) || remoteSearchMatchedIds.has(d.id),
        )
      : allKnownDialogs,
  );
  const includedSet = $derived(new Set([...draftInclude, ...draftPinnedPeers]));
  const excludedSet = $derived(new Set(draftExclude));
  const unloadedIncluded = $derived([...includedSet].filter((id) => !knownDialogIds.has(id)));
  const unloadedExcluded = $derived(draftExclude.filter((id) => !knownDialogIds.has(id)));
  const titleCharCount = $derived(Array.from(draftTitle.trim()).length);

  function draftSnapshot(): string {
    return JSON.stringify([
      draftTitle,
      draftEmoticon,
      draftContacts,
      draftNonContacts,
      draftGroups,
      draftChannels,
      draftBots,
      draftExcludeMuted,
      draftExcludeRead,
      draftExcludeArchived,
      [...includedSet].sort((a, b) => a - b),
      [...draftExclude].sort((a, b) => a - b),
    ]);
  }
  const isDraftDirty = $derived(view === "edit" && draftSnapshot() !== initialDraftSnapshot);
  const targetMissing = $derived(editingFolderId !== null && !folders.some(f => f.id === editingFolderId));
  // Once an authoritative list omitted the target, a later reuse of that
  // numeric ID does not make the old editing session valid again.
  $effect(() => {
    if (slot === loadedSlot && view === "edit" && targetMissing && !orphanedDraft) {
      orphanedDraft = true;
      if (!writing && confirmDeleteId !== null) void cancelDelete();
    }
  });

  function useDraftAsNewFolder() {
    if (busy || !orphanedDraft) return;
    editingFolderId = null;
    initialEditFolder = null;
    initialDraftSnapshot = ""; // creating a copy is an unsaved operation
    orphanedDraft = false;
    confirmDeleteId = null;
    errorText = "";
    void tick().then(() => titleInputEl?.focus());
  }

  function mergeExtraDialogs(found: Dialog[]) {
    if (!found.length) return;
    const map = new Map(extraDialogs.map((d) => [d.id, d]));
    let changed = false;
    for (const d of found) {
      if (!map.has(d.id)) {
        map.set(d.id, d);
        changed = true;
      }
    }
    if (changed) extraDialogs = [...map.values()];
  }

  function foundChatDialog(chat: FoundChat): Dialog {
    return {
      id: chat.id,
      kind: chat.kind,
      title: chat.title,
      lastText: "",
      lastDate: 0,
      lastOutgoing: false,
      lastId: 0,
      unread: 0,
      pinned: false,
      localPinOrder: 0,
      archived: false,
      photoId: chat.photoId,
      readOutbox: 0,
      unreadReactions: 0,
      muted: false,
      contact: false,
      bot: false,
      presence: null,
    };
  }

  $effect(() => {
    const q = dialogQuery.trim();
    const curSlot = slot;
    const curSlotGen = slotGen;
    const gen = ++searchGen;
    currentSearch = q ? { query: q, slot: curSlot, generation: gen } : null;
    remoteSearchMatches = null;
    if (view !== "edit" || !q) {
      cachedSearchActive = false;
      remoteSearchState = "idle";
      return;
    }
    void api.searchCachedDialogs(q, curSlot, 150)
      .then((found) => {
        if (modalDestroyed || gen !== searchGen || curSlot !== slot || curSlotGen !== slotGen) return;
        if (!Array.isArray(found)) return;
        cachedSearchActive = true;
        mergeExtraDialogs(found);
      })
      .catch(() => {
        if (!modalDestroyed && gen === searchGen) cachedSearchActive = false;
      });

    const timer = setTimeout(() => {
      if (modalDestroyed || gen !== searchGen || curSlot !== slot || curSlotGen !== slotGen) return;
      remoteSearchState = "loading";
      void api.searchPeople(q, curSlot).then(
        (found) => {
          if (modalDestroyed || gen !== searchGen || curSlot !== slot || curSlotGen !== slotGen) return;
          if (Array.isArray(found)) {
            remoteSearchMatches = { query: q, slot: curSlot, generation: gen, ids: found.map((chat) => chat.id) };
            mergeExtraDialogs(found.map(foundChatDialog));
          }
          remoteSearchState = "ready";
        },
        () => {
          if (!modalDestroyed && gen === searchGen && curSlot === slot && curSlotGen === slotGen) {
            remoteSearchState = "error";
          }
        },
      );
    }, 350);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (view !== "edit") return;
    const missing = [...new Set([...unloadedIncluded, ...unloadedExcluded])];
    if (!missing.length) return;
    const curSlot = slot;
    const curSlotGen = slotGen;
    const gen = ++resolveGen;
    void api.cachedDialogsById(missing, curSlot)
      .then((found) => {
        if (modalDestroyed || gen !== resolveGen || curSlot !== slot || curSlotGen !== slotGen) return;
        if (Array.isArray(found)) mergeExtraDialogs(found);
      })
      .catch(() => {});
  });

  function updateDraftTitle(event: Event) {
    if ((event as InputEvent).isComposing) return;
    const input = event.currentTarget as HTMLInputElement;
    draftTitle = Array.from(input.value).slice(0, 12).join("");
    input.value = draftTitle;
    if (errorText) errorText = "";
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    if (initialFolderId !== undefined) {
      const folder = folders.find(item => item.id === initialFolderId);
      if (folder) void startEdit(folder);
    }
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  let modalDestroyed = false;
  onDestroy(() => {
    modalDestroyed = true;
    cancelExternalNavigation();
    stopDrag(false);
    cancelVisualMotions();
  });

  const motionEase = "cubic-bezier(0.16, 1, 0.3, 1)";
  const visualMotions = new Map<HTMLElement, Animation>();
  let contentMounted = false;
  let modeMotionGen = 0;
  let lastMotionFocus: HTMLElement | null = null;

  // A hidden surface and standalone DOM tests have no geometry to animate.
  function canAnimate(node: HTMLElement): boolean {
    return isUiMotionAllowed() && node.offsetWidth > 0 && node.offsetHeight > 0;
  }

  function folderSurfaceTransition(node: HTMLElement, { backdrop = false } = {}) {
    // A single reversible timeline preserves progress if the sheet reopens
    // during its exit. Preferences are read again for each direction.
    return ({ direction }: { direction: "in" | "out" } = { direction: "in" }): TransitionConfig => {
      if (!node.offsetWidth || !node.offsetHeight) return { duration: 0 };
      const { eco, bgIdle } = document.documentElement.dataset;
      if (eco === "true" || bgIdle === "true") return { duration: 0 };
      const spatial = isUiMotionAllowed();
      const exit = direction === "out";
      return {
        duration: uiMotionDuration(spatial ? (backdrop ? (exit ? 120 : 150) : (exit ? 140 : 220)) : (exit ? 70 : 90)),
        easing: cubicOut,
        // Individual transform properties preserve floating-window positioning.
        css: (t) => `opacity: ${t};${!backdrop && spatial ? ` translate: 0 ${(1 - t) * 6}px; scale: ${0.99 + t * 0.01};` : ""}`,
      };
    };
  }

  function watchFolderMotion(node: HTMLElement) {
    const rememberFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && box?.contains(event.target)) lastMotionFocus = event.target;
    };
    const finishMotion = () => {
      if (isUiMotionAllowed()) return;
      cancelVisualMotions();
      for (const animation of node.getAnimations?.({ subtree: true }) ?? []) {
        if (animation.playState !== "running" && animation.playState !== "paused") continue;
        try { animation.finish(); } catch { /* Detached and cancelled effects have no work left. */ }
      }
    };
    node.addEventListener("focusin", rememberFocus);
    const unsubscribeMotion = subscribeMotionPolicy(finishMotion);
    return {
      destroy() {
        unsubscribeMotion();
        node.removeEventListener("focusin", rememberFocus);
        lastMotionFocus = null;
      },
    };
  }

  function cancelVisualMotions() {
    modeMotionGen += 1;
    for (const animation of visualMotions.values()) animation.cancel();
    visualMotions.clear();
  }

  function playVisualMotion(node: HTMLElement, frames: Keyframe[], duration: number) {
    visualMotions.get(node)?.cancel();
    visualMotions.delete(node);
    if (!canAnimate(node) || typeof node.animate !== "function") return;
    const animation = node.animate(frames, { duration: uiMotionDuration(duration), easing: motionEase });
    visualMotions.set(node, animation);
    animation.onfinish = animation.oncancel = () => {
      if (visualMotions.get(node) === animation) visualMotions.delete(node);
    };
  }

  function contentEntry(node: HTMLElement, direction: number) {
    // The sheet already animates its first render; only later view changes move.
    if (contentMounted) {
      playVisualMotion(node, [{ opacity: 0, translate: `${direction * 8}px 0` }, { opacity: 1, translate: "0 0" }], 160);
    }
    contentMounted = true;
    return { destroy: () => { visualMotions.get(node)?.cancel(); visualMotions.delete(node); } };
  }

  function motionPositions(selector: string): Map<HTMLElement, DOMRect> | null {
    if (!box || !canAnimate(box)) return null;
    const positions = new Map(Array.from(box.querySelectorAll<HTMLElement>(selector), (node) => [node, node.getBoundingClientRect()]));
    for (const node of positions.keys()) { visualMotions.get(node)?.cancel(); visualMotions.delete(node); }
    return positions;
  }

  function animatePositions(positions: Map<HTMLElement, DOMRect> | null, duration: number) {
    if (!positions || modalDestroyed || exiting) return;
    for (const [node, before] of positions) {
      if (!node.isConnected) continue;
      const after = node.getBoundingClientRect();
      const x = before.left - after.left, y = before.top - after.top;
      if (Math.abs(x) < 1 && Math.abs(y) < 1) continue;
      playVisualMotion(node, [{ translate: `${x}px ${y}px` }, { translate: "0 0" }], duration);
    }
  }

  function beginExit() {
    exiting = true;
    cancelExternalNavigation();
    slotGen += 1;
    writing = false;
    stopDrag(false);
    cancelVisualMotions();
  }

  function beginIntro() {
    const returning = exiting;
    exiting = false;
    if (!returning) return;
    void tick().then(() => {
      if (modalDestroyed || exiting || overlayAboveDrawerOpen()) return;
      const target = lastMotionFocus;
      (target?.isConnected && box?.contains(target) && !target.matches(":disabled") ? target : box)?.focus({ preventScroll: true });
    });
  }

  // All controls become disabled or inert during a write. Keep keyboard focus
  // on the dialog until the original control can receive it again.
  function beginWrite() {
    const previous = document.activeElement;
    if (!overlayAboveDrawerOpen()) box?.focus({ preventScroll: true });
    writing = true;
    errorText = "";
    return async (succeeded: boolean) => {
      writing = false;
      const navigation = pendingDiscardAction;
      if (navigation) {
        pendingDiscardAction = null;
        if (succeeded) {
          onclose();
          navigation.proceed();
          return;
        }
        // Keep the failed write's draft and error in place.
        navigation.cancel();
      }
      if (orphanedDraft && confirmDeleteId !== null) void cancelDelete();
      await tick();
      if (modalDestroyed || busy || document.activeElement !== box || overlayAboveDrawerOpen()) return;
      if (previous instanceof HTMLElement && box?.contains(previous) && !previous.matches(":disabled")) {
        previous.focus();
      }
    };
  }

  async function cancelDelete() {
    const id = confirmDeleteId;
    confirmDeleteId = null;
    await tick();
    if (modalDestroyed || overlayAboveDrawerOpen()) return;
    const trigger = box?.querySelector<HTMLButtonElement>(`[data-delete-id="${id}"]`);
    (trigger ?? box)?.focus();
  }

  function closeIfIdle() {
    if (writing || exiting || confirmDiscard !== null) return;
    if (view === "edit" && isDraftDirty) {
      cancelExternalNavigation();
      confirmDiscard = "close";
      return;
    }
    editingFolderId = null;
    initialEditFolder = null;
    onclose();
  }

  /** Settles every deferred navigation on confirmation, rejection or teardown. */
  export function cancelExternalNavigation() {
    const pending = pendingDiscardAction;
    pendingDiscardAction = null;
    if (confirmDiscard === "action") confirmDiscard = null;
    pending?.cancel();
  }

  export function requestCloseWith(next: () => void, cancel: () => void = () => {}): boolean {
    cancelExternalNavigation();
    if (writing) {
      pendingDiscardAction = { proceed: next, cancel };
      return true;
    }
    if (view === "edit" && isDraftDirty) {
      pendingDiscardAction = { proceed: next, cancel };
      confirmDiscard = "action";
      return true;
    }
    return false;
  }

  function requestCancelEdit() {
    if (busy || confirmDiscard !== null) return;
    if (isDraftDirty) {
      confirmDiscard = "list";
      return;
    }
    cancelEdit();
  }

  function resetPickerScroll() {
    const viewport = pickerList?.querySelector<HTMLElement>(".viewport");
    if (viewport) viewport.scrollTop = 0;
  }

  function navigatePicker(event: KeyboardEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>(".picker-row");
    const fromSearch = target === dialogSearch && event.key === "ArrowDown";
    if (!fromSearch && (!row || !pickerList?.contains(row))) return;
    const column = target.classList.contains("exclude-chip") ? 1 : 0;
    const viewport = pickerList?.querySelector<HTMLElement>(".viewport");
    if (!viewport || !filteredDialogs.length) return;
    const current = fromSearch ? -1 : filteredDialogs.findIndex(d => d.id === Number(row?.dataset.dialogId));
    if (!fromSearch && current < 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const next = current + (event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0);
    if (next < 0) {
      dialogSearch?.focus();
      return;
    }
    const dialog = filteredDialogs[next];
    if (!dialog) return;
    const to = event.key === "ArrowLeft" ? 0 : event.key === "ArrowRight" ? 1 : column;
    const selector = `.picker-row[data-dialog-id="${dialog.id}"] .picker-toggles button:nth-child(${to + 1})`;
    focusVirtualRow(viewport, selector, next, pickerRowHeight, next > current && !fromSearch ? "end" : "start");
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (exiting) {
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (confirmDiscard !== null) return;
    if (view === "edit" && !busy && event.key.startsWith("Arrow") && !overlayAboveDrawerOpen()) {
      navigatePicker(event);
      return;
    }
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (writing) {
        if (pendingDiscardAction) cancelExternalNavigation();
        return;
      }
      if (dragFolderId !== null) {
        stopDrag(false);
        return;
      }
      if (confirmDeleteId !== null) {
        void cancelDelete();
        return;
      }
      if (view === "edit") {
        if (dialogQuery && (event.target === dialogSearch || pickerList?.contains(document.activeElement))) {
          dialogQuery = "";
          resetPickerScroll();
          dialogSearch?.focus();
          return;
        }
        requestCancelEdit();
      } else {
        onclose();
      }
    } else if (event.key === "Tab") {
      if (overlayAboveDrawerOpen()) return;
      trapFocusInContainer(event, box);
    }
  }

  function pluralChats(count: number): string {
    const tens = count % 100;
    const ones = count % 10;
    if (tens >= 11 && tens <= 14) return "чатов";
    if (ones === 1) return "чат";
    if (ones >= 2 && ones <= 4) return "чата";
    return "чатов";
  }

  function folderChatCount(folder: Folder): number {
    const matches = folderMatcher(folder);
    let count = 0;
    for (const dialog of dialogs) if (matches(dialog)) count++;
    return count;
  }

  function folderLabel(folder: Pick<Folder, "title">): string {
    return sanitizeDisplayLabel(folder.title) || "Без названия";
  }

  function folderFilterTags(folder: Folder): string[] {
    const tags: string[] = [];
    if (folder.contacts) tags.push("Контакты");
    if (folder.nonContacts) tags.push("Не контакты");
    if (folder.groups) tags.push("Группы");
    if (folder.channels) tags.push("Каналы");
    if (folder.bots) tags.push("Боты");
    if (folder.excludeMuted) tags.push("Без тихих");
    if (folder.excludeRead) tags.push("Непроч.");
    if (folder.excludeArchived) tags.push("Без архива");
    return tags;
  }

  function resetDraft() {
    draftTitle = "";
    draftEmoticon = "📁";
    draftContacts = false;
    draftNonContacts = false;
    draftGroups = false;
    draftChannels = false;
    draftBots = false;
    draftExcludeMuted = false;
    draftExcludeRead = false;
    draftExcludeArchived = false;
    draftInclude = [];
    draftPinnedPeers = [];
    draftExclude = [];
    dialogQuery = "";
    errorText = "";
  }

  async function startCreate() {
    stopDrag(false);
    editingFolderId = null;
    initialEditFolder = null;
    orphanedDraft = false;
    confirmDeleteId = null;
    cancelExternalNavigation();
    confirmDiscard = null;
    resetDraft();
    initialDraftSnapshot = draftSnapshot();
    view = "edit";
    await tick();
    titleInputEl?.focus();
  }

  async function startEdit(folder: Folder) {
    stopDrag(false);
    editingFolderId = folder.id;
    orphanedDraft = false;
    initialEditFolder = {
      ...folder,
      include: [...folder.include],
      pinnedPeers: [...(folder.pinnedPeers ?? [])],
      exclude: [...folder.exclude],
    };
    confirmDeleteId = null;
    cancelExternalNavigation();
    confirmDiscard = null;
    draftTitle = sanitizeDisplayLabel(folder.title);
    draftEmoticon = folder.emoticon && folder.emoticon.trim() ? folder.emoticon : null;
    draftContacts = folder.contacts;
    draftNonContacts = folder.nonContacts;
    draftGroups = folder.groups;
    draftChannels = folder.channels;
    draftBots = folder.bots;
    draftExcludeMuted = folder.excludeMuted;
    draftExcludeRead = folder.excludeRead;
    draftExcludeArchived = folder.excludeArchived;
    draftInclude = [...folder.include];
    draftPinnedPeers = [...(folder.pinnedPeers ?? [])];
    draftExclude = [...folder.exclude];
    dialogQuery = "";
    errorText = "";
    initialDraftSnapshot = draftSnapshot();
    view = "edit";
    await tick();
    titleInputEl?.focus();
  }

  function cancelEdit() {
    const id = editingFolderId;
    view = "list";
    editingFolderId = null;
    initialEditFolder = null;
    orphanedDraft = false;
    confirmDeleteId = null;
    cancelExternalNavigation();
    confirmDiscard = null;
    errorText = "";
    void tick().then(() => {
      if (modalDestroyed || overlayAboveDrawerOpen()) return;
      const trigger = id === null ? ".primary-pill-btn" : `[data-edit-id="${id}"]`;
      (box?.querySelector<HTMLButtonElement>(trigger) ?? box)?.focus();
    });
  }

  function toggleIncludePeer(peerId: number) {
    if (includedSet.has(peerId)) {
      draftInclude = draftInclude.filter((id) => id !== peerId);
      draftPinnedPeers = draftPinnedPeers.filter((id) => id !== peerId);
    } else {
      draftInclude = [...draftInclude, peerId];
      draftExclude = draftExclude.filter((id) => id !== peerId);
    }
  }

  function toggleExcludePeer(peerId: number) {
    if (excludedSet.has(peerId)) {
      draftExclude = draftExclude.filter((id) => id !== peerId);
    } else {
      draftExclude = [...draftExclude, peerId];
      draftInclude = draftInclude.filter((id) => id !== peerId);
      draftPinnedPeers = draftPinnedPeers.filter((id) => id !== peerId);
    }
  }

  let dragFolderId = $state<number | null>(null);
  let dragActive = $state(false);
  let dragStartIndex = $state(-1);
  let dragTargetIndex = $state(-1);
  let dragOffsetY = $state(0);
  let dragItemStep = $state(58);

  let dragStartClientY = 0;
  let dragLastClientY = 0;
  let dragStartScrollTop = 0;
  let dragRowCenters: number[] = [];
  let dragScrollRaf = 0;
  let dragListenersActive = false;
  let dragPointerId: number | null = null;
  let dragHandleEl: HTMLElement | null = null;
  let previousUserSelect: string | null = null;

  function onOrderKey(event: KeyboardEvent, folderId: number) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || busy) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    event.stopPropagation();
    void moveFolder(folderId, event.key === "ArrowUp" ? -1 : 1);
  }

  async function requestDelete() {
    if (busy || editingFolderId === null || orphanedDraft || targetMissing) return;
    confirmDeleteId = editingFolderId;
    await tick();
    if (!modalDestroyed && !overlayAboveDrawerOpen()) {
      box?.querySelector<HTMLButtonElement>("[data-cancel-delete]")?.focus();
    }
  }

  async function commitFolderOrder(nextOrder: number[], animateRows = false): Promise<boolean> {
    if (busy) return false;
    const opSlot = slot;
    const reqGen = slotGen;
    const live = () => !modalDestroyed && slot === opSlot && slotGen === reqGen;
    const before = folders;
    const revision = getFolderRevision?.();
    const prevOrder = orderIds;
    const positions = animateRows ? motionPositions(".folder-card") : null;
    orderIds = nextOrder;
    savingOrder = true;
    const finishWrite = beginWrite();
    let succeeded = false;
    try {
      if (positions) {
        await tick();
        if (!live()) return false;
        animatePositions(positions, 180);
      }
      const next = await api.reorderFolders(selfId, nextOrder, opSlot);
      if (!live()) return false;
      saveFolderOrder(opSlot, nextOrder);
      if (folders === before && getFolderRevision?.() === revision) onupdated(next);
      else if (onrefreshneeded) onrefreshneeded(nextOrder);
      else onupdated(applyFolderOrder(folders, nextOrder));
      succeeded = true;
      return true;
    } catch (err) {
      if (!live()) return false;
      const rollbackPositions = animateRows ? motionPositions(".folder-card") : null;
      orderIds = prevOrder;
      errorText = describeError(err);
      if (rollbackPositions) {
        await tick();
        if (live()) animatePositions(rollbackPositions, 180);
      }
      return false;
    } finally {
      savingOrder = false;
      if (live()) await finishWrite(succeeded);
    }
  }

  async function moveFolder(folderId: number, delta: -1 | 1) {
    if (busy) return;
    const opSlot = slot;
    const reqGen = slotGen;
    const ids = orderedFolders.map((f) => f.id);
    const fromIndex = ids.indexOf(folderId);
    const targetIndex = fromIndex + delta;
    if (fromIndex < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
    const nextOrder = moveFolderInOrder(ids, folderId, targetIndex);
    if (!await commitFolderOrder(nextOrder, true)) return;
    if (modalDestroyed || slot !== opSlot || slotGen !== reqGen) return;
    const index = orderedFolders.findIndex((folder) => folder.id === folderId);
    orderAnnouncement = `Позиция ${index + 1} из ${orderedFolders.length}`;
    if (document.activeElement === box && !overlayAboveDrawerOpen()) {
      box?.querySelector<HTMLButtonElement>(`[data-folder-id="${folderId}"] .drag-handle`)?.focus();
    }
  }

  function computeDragTargetIndex(dy: number): number {
    const count = orderedFolders.length;
    if (count <= 1) return 0;
    const hasMeasured =
      dragRowCenters.length === count &&
      dragRowCenters.some((c, idx) => idx > 0 && Math.abs(c - dragRowCenters[0]) > 1);
    if (hasMeasured) {
      const draggedCenter = dragRowCenters[dragStartIndex] + dy;
      if (dy >= 0) {
        let target = dragStartIndex;
        for (let i = dragStartIndex + 1; i < count; i += 1) {
          if (draggedCenter >= dragRowCenters[i]) target = i;
        }
        return target;
      }
      let target = dragStartIndex;
      for (let i = dragStartIndex - 1; i >= 0; i -= 1) {
        if (draggedCenter <= dragRowCenters[i]) target = i;
      }
      return target;
    }
    return Math.max(0, Math.min(count - 1, dragStartIndex + Math.round(dy / Math.max(24, dragItemStep))));
  }

  function updateDragPosition(clientY: number) {
    dragLastClientY = clientY;
    const scrollDelta = (folderListEl?.scrollTop ?? 0) - dragStartScrollTop;
    const dy = clientY - dragStartClientY + scrollDelta;
    if (!dragActive) {
      if (Math.abs(dy) < 4) return;
      dragActive = true;
      if (typeof document !== "undefined") {
        previousUserSelect = document.body.style.userSelect;
        document.body.style.userSelect = "none";
      }
    }
    dragOffsetY = dy;
    dragTargetIndex = computeDragTargetIndex(dy);
  }

  function tickAutoScroll() {
    dragScrollRaf = 0;
    if (!dragActive || !folderListEl) return;
    const rect = folderListEl.getBoundingClientRect();
    const edge = 36;
    let delta = 0;
    if (dragLastClientY < rect.top + edge) {
      delta = -Math.max(2, Math.round(((rect.top + edge - dragLastClientY) / edge) * 9));
    } else if (dragLastClientY > rect.bottom - edge) {
      delta = Math.max(2, Math.round(((dragLastClientY - (rect.bottom - edge)) / edge) * 9));
    }
    if (delta !== 0) {
      const prevTop = folderListEl.scrollTop;
      folderListEl.scrollTop += delta;
      if (folderListEl.scrollTop !== prevTop) {
        updateDragPosition(dragLastClientY);
        dragScrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    }
  }

  function onDragPointerMove(event: PointerEvent) {
    if (event.pointerId !== dragPointerId) return;
    updateDragPosition(event.clientY);
    if (dragActive && folderListEl && dragScrollRaf === 0) {
      const rect = folderListEl.getBoundingClientRect();
      if (event.clientY < rect.top + 36 || event.clientY > rect.bottom - 36) {
        dragScrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    }
  }

  function onDragPointerUp(event: PointerEvent) {
    if (event.pointerId !== dragPointerId) return;
    stopDrag(true);
  }

  function onDragPointerCancel(event: Event) {
    if (event instanceof PointerEvent && event.pointerId !== dragPointerId) return;
    stopDrag(false);
  }

  function stopDrag(commit: boolean) {
    if (dragScrollRaf) {
      cancelAnimationFrame(dragScrollRaf);
      dragScrollRaf = 0;
    }
    if (dragListenersActive && typeof window !== "undefined") {
      window.removeEventListener("pointermove", onDragPointerMove);
      window.removeEventListener("pointerup", onDragPointerUp);
      window.removeEventListener("pointercancel", onDragPointerCancel);
      window.removeEventListener("blur", onDragPointerCancel);
      dragListenersActive = false;
    }
    if (typeof document !== "undefined" && previousUserSelect !== null) {
      document.body.style.userSelect = previousUserSelect;
      previousUserSelect = null;
    }
    const currentIds = orderedFolders.map((f) => f.id);
    const shouldCommit =
      commit &&
      dragActive &&
      dragSlot === slot &&
      dragFolderId !== null &&
      dragStartIndex >= 0 &&
      dragTargetIndex >= 0 &&
      dragTargetIndex !== dragStartIndex &&
      currentIds[dragStartIndex] === dragFolderId;
    const movingId = dragFolderId;
    const targetIdx = dragTargetIndex;

    const capturedPointerId = dragPointerId;
    const capturedHandle = dragHandleEl;
    if (capturedHandle && capturedPointerId !== null && typeof capturedHandle.releasePointerCapture === "function") {
      try {
        if (capturedHandle.hasPointerCapture?.(capturedPointerId)) {
          capturedHandle.releasePointerCapture(capturedPointerId);
        }
      } catch {
        // Synthetic pointers may not hold native capture.
      }
    }

    dragFolderId = null;
    dragPointerId = null;
    dragHandleEl = null;
    dragSlot = "";
    dragActive = false;
    dragStartIndex = -1;
    dragTargetIndex = -1;
    dragOffsetY = 0;
    dragRowCenters = [];

    if (shouldCommit && movingId !== null) {
      const nextOrder = moveFolderInOrder(currentIds, movingId, targetIdx);
      void commitFolderOrder(nextOrder);
    }
  }

  function startFolderDrag(event: PointerEvent, folderId: number, index: number) {
    if (event.button !== 0 || event.isPrimary === false || busy || orderedFolders.length < 2) return;

    stopDrag(false);
    cancelVisualMotions();
    const handle = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (handle && typeof handle.setPointerCapture === "function") {
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failure for synthetic events.
      }
    }
    const cards = folderListEl ? [...folderListEl.querySelectorAll<HTMLElement>(".folder-card")] : [];
    const scrollTop = folderListEl?.scrollTop ?? 0;
    dragRowCenters = cards.map((card) => {
      const rect = card.getBoundingClientRect();
      return rect.top + rect.height / 2 + scrollTop;
    });
    if (cards.length >= 2) {
      const r0 = cards[0].getBoundingClientRect();
      const r1 = cards[1].getBoundingClientRect();
      const draggedHeight = cards[index]?.getBoundingClientRect().height || r0.height;
      const measuredGap = r1.top - r0.bottom;
      const gap = measuredGap >= 0 && measuredGap <= 24 ? measuredGap : 8;
      const measuredStep = draggedHeight > 0 ? draggedHeight + gap : r1.top - r0.top;
      dragItemStep = measuredStep > 10 ? measuredStep : Math.max(48, (draggedHeight || 50) + 8);
    } else if (cards.length === 1) {
      const h = cards[0].getBoundingClientRect().height;
      dragItemStep = h > 0 ? h + 8 : 58;
    } else {
      dragItemStep = 58;
    }

    dragFolderId = folderId;
    dragPointerId = event.pointerId;
    dragHandleEl = handle;
    dragSlot = slot;
    dragStartIndex = index;
    dragTargetIndex = index;
    dragOffsetY = 0;
    dragStartClientY = event.clientY;
    dragLastClientY = event.clientY;
    dragStartScrollTop = scrollTop;

    if (typeof window !== "undefined") {
      window.addEventListener("pointermove", onDragPointerMove);
      window.addEventListener("pointerup", onDragPointerUp);
      window.addEventListener("pointercancel", onDragPointerCancel);
      window.addEventListener("blur", onDragPointerCancel);
      dragListenersActive = true;
    }
  }

  function cardShiftY(index: number): number {
    if (!dragActive || dragStartIndex < 0 || dragTargetIndex < 0) return 0;
    if (dragStartIndex < dragTargetIndex && index > dragStartIndex && index <= dragTargetIndex) {
      return -dragItemStep;
    }
    if (dragStartIndex > dragTargetIndex && index >= dragTargetIndex && index < dragStartIndex) {
      return dragItemStep;
    }
    return 0;
  }

  // Full responses may have been produced before a newer refresh was started
  // or displayed. Keep the current list/order and reconcile with a fresh read.
  function publishFolderWrite(next: Folder[], before: Folder[], revision: number | undefined, deletedId?: number) {
    if (folders !== before || getFolderRevision?.() !== revision) {
      onrefreshneeded?.();
      return;
    }
    const nextOrder = deletedId === undefined
      ? applyFolderOrder(next, orderIds).map(f => f.id)
      : orderIds.filter(id => id !== deletedId);
    orderIds = nextOrder;
    saveFolderOrder(slot, nextOrder);
    onupdated(next);
  }

  async function confirmDelete(folderId: number) {
    if (busy || orphanedDraft || targetMissing) return;
    const reqSlot = slot;
    const reqGen = slotGen;
    const before = folders;
    const revision = getFolderRevision?.();
    const finishWrite = beginWrite();
    let succeeded = false;
    try {
      const next = await api.deleteFolder(selfId, folderId, reqSlot);
      if (modalDestroyed || slot !== reqSlot || slotGen !== reqGen) return;
      confirmDeleteId = null;
      publishFolderWrite(next, before, revision, folderId);
      succeeded = true;
      view = "list";
      editingFolderId = null;
    } catch (err) {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) {
        errorText = describeError(err);
      }
    } finally {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) await finishWrite(succeeded);
    }
  }

  /**
   * Patches only the fields changed since `startEdit` onto the latest live
   * folder state so concurrent pin saves or remote renames are never clobbered.
   */
  function mergeFolderDraftWithLive(live: Folder, initial: Folder, draft: FolderEditInput): FolderEditInput {
    const initialTitle = Array.from(sanitizeDisplayLabel(initial.title).trim()).slice(0, 12).join("");
    const initialEmoticon = initial.emoticon && initial.emoticon.trim() ? initial.emoticon : null;
    const initInc = new Set([...initial.include, ...(initial.pinnedPeers ?? [])]);
    const draftInc = new Set([...draft.include, ...draft.pinnedPeers]);
    const initExc = new Set(initial.exclude);
    const draftExc = new Set(draft.exclude);
    const addedInc = [...draftInc].filter((id) => !initInc.has(id));
    const removedInc = [...initInc].filter((id) => !draftInc.has(id));
    const addedExc = [...draftExc].filter((id) => !initExc.has(id));
    const removedExc = [...initExc].filter((id) => !draftExc.has(id));

    let nextPinned = [...(live.pinnedPeers ?? [])];
    let nextInclude = [...live.include];
    let nextExclude = [...live.exclude];
    if (addedInc.length || removedInc.length || addedExc.length || removedExc.length) {
      const dropFromInc = new Set([...removedInc, ...addedExc]);
      const dropFromExc = new Set([...removedExc, ...addedInc]);
      nextPinned = nextPinned.filter((id) => !dropFromInc.has(id));
      const pinnedSet = new Set(nextPinned);
      nextInclude = [...nextPinned, ...nextInclude.filter((id) => !dropFromInc.has(id) && !pinnedSet.has(id))];
      for (const id of addedInc) if (!nextInclude.includes(id)) nextInclude.push(id);
      nextExclude = nextExclude.filter((id) => !dropFromExc.has(id));
      for (const id of addedExc) if (!nextExclude.includes(id)) nextExclude.push(id);
    }

    return {
      id: live.id,
      title: draft.title !== initialTitle ? draft.title : live.title,
      emoticon: draft.emoticon !== initialEmoticon ? draft.emoticon : (live.emoticon ?? null),
      contacts: draft.contacts !== initial.contacts ? draft.contacts : live.contacts,
      nonContacts: draft.nonContacts !== initial.nonContacts ? draft.nonContacts : live.nonContacts,
      groups: draft.groups !== initial.groups ? draft.groups : live.groups,
      channels: draft.channels !== initial.channels ? draft.channels : live.channels,
      bots: draft.bots !== initial.bots ? draft.bots : live.bots,
      excludeMuted: draft.excludeMuted !== initial.excludeMuted ? draft.excludeMuted : live.excludeMuted,
      excludeRead: draft.excludeRead !== initial.excludeRead ? draft.excludeRead : live.excludeRead,
      excludeArchived: draft.excludeArchived !== initial.excludeArchived ? draft.excludeArchived : live.excludeArchived,
      include: nextInclude,
      pinnedPeers: nextPinned,
      exclude: nextExclude,
    };
  }

  async function saveFolder(event: SubmitEvent) {
    event.preventDefault();
    if (busy || orphanedDraft || targetMissing || confirmDeleteId !== null || confirmDiscard !== null) return;
    const trimmed = Array.from(draftTitle.trim()).slice(0, 12).join("");
    if (!trimmed) {
      errorText = "Название папки не может быть пустым";
      return;
    }

    const draftInput: FolderEditInput = {
      id: editingFolderId,
      title: trimmed,
      emoticon: draftEmoticon,
      contacts: draftContacts,
      nonContacts: draftNonContacts,
      groups: draftGroups,
      channels: draftChannels,
      bots: draftBots,
      excludeMuted: draftExcludeMuted,
      excludeRead: draftExcludeRead,
      excludeArchived: draftExcludeArchived,
      include: [...draftInclude],
      pinnedPeers: [...draftPinnedPeers],
      exclude: [...draftExclude],
    };
    const liveFolder = editingFolderId !== null ? folders.find((f) => f.id === editingFolderId) : undefined;
    const input = liveFolder && initialEditFolder && initialEditFolder.id === liveFolder.id
      ? mergeFolderDraftWithLive(liveFolder, initialEditFolder, draftInput)
      : draftInput;

    const reqSlot = slot;
    const reqGen = slotGen;
    const before = folders;
    const revision = getFolderRevision?.();
    const finishWrite = beginWrite();
    let succeeded = false;
    try {
      const next = await api.saveFolder(selfId, input, reqSlot);
      if (modalDestroyed || slot !== reqSlot || slotGen !== reqGen) return;
      publishFolderWrite(next, before, revision);
      succeeded = true;
      view = "list";
      editingFolderId = null;
      initialEditFolder = null;
    } catch (err) {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) {
        errorText = describeError(err);
      }
    } finally {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) await finishWrite(succeeded);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="fm-overlay" use:watchFolderMotion>
  <div class="backdrop modal-backdrop" onclick={closeIfIdle} role="presentation"
    transition:folderSurfaceTransition|global={{ backdrop: true }}></div>
  <div
    class="modal glass-panel-static glass-sheet fm-modal folder-manager"
    role="dialog"
    aria-modal="true"
    aria-hidden={exiting ? "true" : undefined}
    aria-label={view === "list"
      ? "Папки чатов"
      : editingFolderId === null
        ? "Новая папка"
        : "Редактировать папку"}
    tabindex="-1"
    bind:this={box}
    transition:folderSurfaceTransition|global
    onintrostart={beginIntro}
    onoutrostart={beginExit}
    use:floatingWindow={{ key: "folder-manager", minWidth: 320, minHeight: 360 }}
  >
    <header class="modal-head">
      <div class="head-left">
        {#if view === "edit"}
          <button
            type="button"
            class="icon-pill-btn"
            onclick={requestCancelEdit}
            disabled={busy}
            aria-label="Назад к списку папок"
            use:squish={{ scale: 0.96 }}
          >
            <Icon name="back" size={16} />
          </button>
        {/if}
        <h2>
          {#if view === "list"}
            Папки чатов
          {:else if editingFolderId === null}
            Новая папка
          {:else}
            <span class="edit-caption">Редактировать папку</span><span class="short-caption">Папка</span>
          {/if}
        </h2>
      </div>
      <div class="head-actions">
        {#if view === "list"}
          <button
            type="button"
            class="primary-pill-btn"
            title="Новая папка"
            aria-label="Новая папка"
            disabled={busy}
            onclick={startCreate}
            use:squish={{ dragPull: true, scale: 0.95 }}
          >
            <span class="wide-label">+ Новая папка</span>
            <span class="action-glyph" aria-hidden="true"><Icon name="plus" size={19} tone="solid" /></span>
          </button>
        {/if}
        <button
          type="button"
          class="sheet-close-btn"
          onclick={closeIfIdle}
          disabled={writing}
          aria-label="Закрыть"
          use:squish={{ scale: 0.96 }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    {#if writing && pendingDiscardAction && confirmDiscard === null}
      <div class="navigation-banner">
        <p role="status">Переход после завершения текущей операции.</p>
        <button type="button" class="ghost" onclick={cancelExternalNavigation}>Отменить переход</button>
      </div>
    {/if}
    {#if orphanedDraft && view === "edit"}
      <div class="error-banner orphaned-draft">
        <p role="status">Исходная папка больше недоступна. Настройки черновика можно сохранить как новую папку.</p>
        <button type="button" class="ghost" disabled={busy} onclick={useDraftAsNewFolder}>Использовать черновик для новой папки</button>
      </div>
    {/if}
    <FolderRefreshNotice status={refreshStatus} onretry={onretryrefresh} />
    {#if busy && view === "list"}
      <p class="saving-banner" role="status">{savingOrder ? "Сохраняем порядок…" : "Сохраняем изменения…"}</p>
    {:else if errorText}
      <p class="error-banner" role="alert">{errorText}</p>
    {/if}

    {#if view === "list"}
      <div class="list-view" use:contentEntry={-1}>
      <div class="list-toolbar">
        <p class="dim list-hint" id="folder-order-hint">
          {orderedFolders.length > 1
            ? "Откройте папку для настройки или перетащите её за значок (Alt + ↑ / ↓)"
            : "Откройте папку, чтобы настроить её чаты и правила"}
        </p>
      </div>
      <span class="sr-only" aria-live="polite">{orderAnnouncement}</span>
      <div
        class="folder-list"
        class:can-scroll-top={canScrollTop}
        class:can-scroll-bottom={canScrollBottom}
        bind:this={folderListEl}
        onscroll={syncFolderScroll}
      >
        <div class="folder-list-inner" use:overscroll={{ scroller: folderListEl }}>
          {#each orderedFolders as folder, index (folder.id)}
            {@const title = masked ? `Папка ${index + 1}` : folderLabel(folder)}
            {@const count = folderChatCount(folder)}
            {@const tags = folderFilterTags(folder)}
            {@const name = folderIcon(folder)}
            {@const isDragging = dragActive && dragFolderId === folder.id}
            {@const shiftY = isDragging ? dragOffsetY : cardShiftY(index)}
            <div
              class="folder-card"
              class:draggable={orderedFolders.length > 1 && !busy}
              class:dragging={isDragging}
              class:drag-shifting={dragActive && !isDragging}
              data-folder-id={folder.id}
              style:transform={shiftY !== 0
                ? `translate3d(0, ${shiftY}px, 0)${isDragging ? " scale(1.015)" : ""}`
                : isDragging
                  ? "scale(1.015)"
                  : undefined}
            >
              {#if orderedFolders.length > 1}
                <button type="button" class="ghost drag-handle" disabled={busy}
                  aria-label={`Порядок папки «${title}»`}
                  aria-describedby="folder-order-hint"
                  title="Перетащите, чтобы изменить порядок"
                  onkeydown={(event) => onOrderKey(event, folder.id)}
                  onpointerdown={(event) => startFolderDrag(event, folder.id, index)}
                  onlostpointercapture={onDragPointerCancel}>
                  <Icon name="grip" size={18} tone="solid" />
                </button>
              {/if}
              <button type="button" class="ghost folder-main" data-edit-id={folder.id} title={title}
                disabled={busy} aria-label={`Изменить папку «${title}»`}
                onclick={() => startEdit(folder)}>
                <span class="folder-emoji" aria-hidden="true">
                  {#if name}<Icon {name} size={18} tone="solid" />{:else}{folder.emoticon}{/if}
                </span>
                <span class="folder-info">
                  <strong class="folder-title">{title}</strong>
                  <span class="folder-subline">
                    <span class="dim folder-count">{count} {pluralChats(count)}</span>
                    {#each tags.slice(0, 2) as tag (tag)}
                      <span class="folder-tag">{tag}</span>
                    {/each}
                    {#if tags.length > 2}
                      <span class="folder-tag" title={tags.slice(2).join(", ")}>+{tags.length - 2}</span>
                    {/if}
                  </span>
                </span>
                <span class="row-chevron" aria-hidden="true"><Icon name="chevron-right" size={18} /></span>
              </button>

              {#if orderedFolders.length > 1}
                <div class="folder-actions">
                  <button
                    type="button"
                    class="ghost move-btn"
                    title="Переместить вверх"
                    aria-label={`Переместить папку «${title}» вверх`}
                    disabled={busy || index === 0}
                    onclick={() => moveFolder(folder.id, -1)}
                    use:squish={{ scale: 0.96 }}
                  >
                    <span class="move-ico" aria-hidden="true">
                      <Icon name="chevron-up" size={14} />
                    </span>
                  </button>
                  <button
                    type="button"
                    class="ghost move-btn"
                    title="Переместить вниз"
                    aria-label={`Переместить папку «${title}» вниз`}
                    disabled={busy || index === orderedFolders.length - 1}
                    onclick={() => moveFolder(folder.id, 1)}
                    use:squish={{ scale: 0.96 }}
                  >
                    <span class="move-ico" aria-hidden="true">
                      <Icon name="chevron-down" size={14} />
                    </span>
                  </button>
                </div>
              {/if}
            </div>
          {:else}
            <div class="empty-card">
              <Icon name="folder" size={32} />
              <strong>Разложите чаты по папкам</strong>
              <p class="dim empty-note">Создайте папку для работы, друзей или любимых каналов.</p>
            </div>
          {/each}
        </div>
      </div>

      <footer class="modal-foot">
        <button
          type="button"
          class="ghost"
          onclick={closeIfIdle}
          disabled={writing}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          Закрыть
        </button>
      </footer>
      </div>
    {:else}
      <form class="editor-form" onsubmit={saveFolder} use:contentEntry={1}>
        <div class="editor-scroll" inert={busy || confirmDeleteId !== null}>
          <div class="section-card">
            <div class="field-head">
              <label class="group-title" for="folder-title-input">Название</label>
              <span class="dim char-count">{titleCharCount}/12</span>
            </div>
            <input
              id="folder-title-input"
              type="text"
              class="glass-input"
              placeholder="Название папки"
              bind:this={titleInputEl}
              bind:value={draftTitle}
              oninput={updateDraftTitle}
              oncompositionend={updateDraftTitle}
              autocomplete="off"
            />

            <span class="group-title">Значок</span>
            <div class="emoji-bar" role="group" aria-label="Значок папки">
              {#if draftEmoticon && !EMOJI_PRESETS.includes(draftEmoticon)}
                <button
                  type="button"
                  class="emoji-pill on"
                  aria-pressed="true"
                  onclick={() => (draftEmoticon = draftEmoticon)}
                  use:squish={{ scale: 0.96 }}
                >
                  {draftEmoticon}
                </button>
              {/if}
              {#each EMOJI_PRESETS as emoji (emoji)}
                {@const preset = FOLDER_ICON_PRESETS.find((item) => item.emoji === emoji)}
                <button
                  type="button"
                  class="emoji-pill"
                  class:on={draftEmoticon === emoji}
                  aria-label={preset ? `Значок: ${preset.label}` : emoji}
                  title={preset?.label}
                  aria-pressed={draftEmoticon === emoji}
                  onclick={() => (draftEmoticon = emoji)}
                  use:squish={{ scale: 0.96 }}
                >
                  {#if preset}<Icon name={preset.icon} size={18} tone="solid" />{:else}{emoji}{/if}
                </button>
              {/each}
              <button
                type="button"
                class="emoji-pill emoji-none"
                class:on={draftEmoticon === null}
                aria-pressed={draftEmoticon === null}
                onclick={() => (draftEmoticon = null)}
                use:squish={{ scale: 0.96 }}
              >
                Авто
              </button>
            </div>
          </div>

          <div class="section-card">
            <span class="group-title">Типы чатов</span>
            <div class="chip-row">
              <button
                type="button"
                class="chip-pill"
                class:on={draftContacts}
                aria-pressed={draftContacts}
                onclick={() => (draftContacts = !draftContacts)}
                use:squish={{ scale: 0.96 }}
              >
                Контакты
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftNonContacts}
                aria-pressed={draftNonContacts}
                onclick={() => (draftNonContacts = !draftNonContacts)}
                use:squish={{ scale: 0.96 }}
              >
                Не контакты
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftGroups}
                aria-pressed={draftGroups}
                onclick={() => (draftGroups = !draftGroups)}
                use:squish={{ scale: 0.96 }}
              >
                Группы
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftChannels}
                aria-pressed={draftChannels}
                onclick={() => (draftChannels = !draftChannels)}
                use:squish={{ scale: 0.96 }}
              >
                Каналы
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftBots}
                aria-pressed={draftBots}
                onclick={() => (draftBots = !draftBots)}
                use:squish={{ scale: 0.96 }}
              >
                Боты
              </button>
            </div>

            <span class="group-title">Исключить</span>
            <div class="chip-row">
              <button
                type="button"
                class="chip-pill"
                class:on={draftExcludeMuted}
                aria-pressed={draftExcludeMuted}
                onclick={() => (draftExcludeMuted = !draftExcludeMuted)}
                use:squish={{ scale: 0.96 }}
              >
                Без звука
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftExcludeRead}
                aria-pressed={draftExcludeRead}
                onclick={() => (draftExcludeRead = !draftExcludeRead)}
                use:squish={{ scale: 0.96 }}
              >
                Прочитанные
              </button>
              <button
                type="button"
                class="chip-pill"
                class:on={draftExcludeArchived}
                aria-pressed={draftExcludeArchived}
                onclick={() => (draftExcludeArchived = !draftExcludeArchived)}
                use:squish={{ scale: 0.96 }}
              >
                Архив
              </button>
            </div>
          </div>

          <div class="section-card picker-card">
            <div class="field-head">
              <span class="group-title">Чаты вручную</span>
              <span class="dim picker-stats">
                Включено: {includedSet.size} · Исключено: {draftExclude.length}
              </span>
            </div>

            <div class="search-wrap">
              <span class="search-ico" aria-hidden="true">
                <Icon name="search" size={14} strokeWidth={1.9} />
              </span>
              <input
                type="text"
                role="searchbox"
                class="glass-input search-input"
                placeholder="Поиск чатов…"
                aria-label="Поиск чатов"
                bind:value={dialogQuery}
                bind:this={dialogSearch}
                oninput={resetPickerScroll}
                onkeydown={(event) => {
                  if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) event.preventDefault();
                }}
              />
            </div>

            <p class="dim picker-scope">
              {#if remoteSearchState === "loading"}
                Ищем также в Telegram…
              {:else if remoteSearchState === "error"}
                Telegram сейчас недоступен; доступны загруженные чаты и локальный кэш
              {:else if remoteSearchState === "ready"}
                Поиск среди загруженных чатов, локального кэша и Telegram
              {:else if cachedSearchActive}
                Поиск среди загруженных чатов ({dialogs.length}) и локального кэша
              {:else}
                Поиск по загруженным чатам ({dialogs.length})
              {/if}
            </p>

            {#if unloadedIncluded.length > 0 || unloadedExcluded.length > 0}
              <div class="unloaded-selections" role="group" aria-label="Выбранные чаты вне загруженного списка">
                <span class="dim unloaded-title">Вне загруженного списка:</span>
                <div class="unloaded-chips">
                  {#each unloadedIncluded as peerId (peerId)}
                    <button
                      type="button"
                      class="chip-pill compact-chip on"
                      aria-label={`Убрать чат #${peerId} из включённых`}
                      onclick={() => toggleIncludePeer(peerId)}
                    >
                      +{masked ? mask.label(peerId) : `ID ${peerId}`} ×
                    </button>
                  {/each}
                  {#each unloadedExcluded as peerId (peerId)}
                    <button
                      type="button"
                      class="chip-pill compact-chip exclude-chip on"
                      aria-label={`Убрать чат #${peerId} из исключённых`}
                      onclick={() => toggleExcludePeer(peerId)}
                    >
                      −{masked ? mask.label(peerId) : `ID ${peerId}`} ×
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            <div class="picker-list" bind:this={pickerList} style:height="{Math.min(220, Math.max(120, filteredDialogs.length * pickerRowHeight))}px">
              {#if filteredDialogs.length}
                <VirtualList items={filteredDialogs} rowHeight={pickerRowHeight} key={(dialog) => dialog.id}>
                  {#snippet row(dialog)}
                    {@const title = masked ? mask.label(dialog.id) : dialogTitle(dialog)}
                    {@const isIncluded = includedSet.has(dialog.id)}
                    {@const isExcluded = excludedSet.has(dialog.id)}
                    <div class="picker-row" data-dialog-id={dialog.id}>
                      <div class="picker-peer">
                        <Avatar
                          peerId={dialog.id}
                          photoId={dialog.photoId}
                          {title}
                          saved={dialog.kind === "saved"}
                          size={28}
                          {slot}
                        />
                        <span class="picker-name" {title}>{title}</span>
                      </div>
                      <div class="picker-toggles">
                        <button
                          type="button"
                          class="chip-pill compact-chip"
                          class:on={isIncluded}
                          aria-pressed={isIncluded}
                          title={isIncluded ? "Убрать из включённых" : "Включить чат"}
                          aria-label={`Включить чат «${title}»`}
                          onclick={() => toggleIncludePeer(dialog.id)}
                          use:squish={{ scale: 0.96 }}
                        >
                          <span class="wide-label">{isIncluded ? "Включён" : "+ Включить"}</span>
                          <span class="action-glyph" aria-hidden="true"><Icon name="plus" size={18} tone="solid" /></span>
                        </button>
                        <button
                          type="button"
                          class="chip-pill compact-chip exclude-chip"
                          class:on={isExcluded}
                          aria-pressed={isExcluded}
                          title={isExcluded ? "Убрать из исключённых" : "Исключить чат"}
                          aria-label={`Исключить чат «${title}»`}
                          onclick={() => toggleExcludePeer(dialog.id)}
                          use:squish={{ scale: 0.96 }}
                        >
                          <span class="wide-label">{isExcluded ? "Исключён" : "− Исключить"}</span>
                          <span class="action-glyph" aria-hidden="true"><Icon name="minus" size={18} tone="solid" /></span>
                        </button>
                      </div>
                    </div>
                  {/snippet}
                </VirtualList>
              {:else}
                <p class="dim empty-note">
                  {#if normalizedDialogQuery}
                    {cachedSearchActive
                      ? "В загруженных и сохранённых чатах ничего не найдено"
                      : `В загруженных чатах (${dialogs.length}) ничего не найдено. Прокрутите основной список, чтобы загрузить остальные.`}
                  {:else}
                    Загруженных чатов пока нет
                  {/if}
                </p>
              {/if}
            </div>
          </div>
        </div>

        <footer class="modal-foot" class:confirming-delete={confirmDeleteId !== null}>
          {#if confirmDeleteId !== null}
            <div class="delete-explanation">
              <strong>Удалить «{deleteLabel}»?</strong>
              <span class="dim">Чаты и сообщения останутся на месте.</span>
            </div>
            <button type="button" class="ghost" disabled={busy} data-cancel-delete onclick={cancelDelete}>Отмена</button>
            <button type="button" class="danger" disabled={busy || orphanedDraft || targetMissing}
              aria-label={`Подтвердить удаление папки «${deleteLabel}»`}
              onclick={() => confirmDelete(confirmDeleteId!)}>{busy ? "Удаление…" : "Удалить"}</button>
          {:else}
          {#if editingFolderId !== null}
            <button type="button" class="ghost danger-text delete-folder-btn" data-delete-id={editingFolderId} title="Удалить папку"
              disabled={busy || orphanedDraft || targetMissing} aria-label={`Удалить папку «${deleteLabel}»`}
              onclick={requestDelete}>
              <Icon name="delete" size={16} /><span>Удалить папку</span>
            </button>
          {/if}
          <button
            type="button"
            class="ghost"
            disabled={busy}
            onclick={requestCancelEdit}
            use:squish={{ scale: 0.96 }}
          >
            Отмена
          </button>
          <button
            type="submit"
            disabled={busy || orphanedDraft || targetMissing}
            use:squish={{ dragPull: true, scale: 0.95 }}
          >
            {busy ? "Сохранение…" : "Сохранить"}
          </button>
          {/if}
        </footer>
      </form>
    {/if}
  </div>
</div>

{#if confirmDiscard !== null}
  <Confirm
    title="Отменить изменения папки?"
    text="Несохранённые изменения правил и списка чатов будут потеряны."
    confirmLabel="Не сохранять"
    onconfirm={() => {
      const scope = confirmDiscard;
      const nextAction = pendingDiscardAction;
      confirmDiscard = null;
      pendingDiscardAction = null;
      if (scope === "action") {
        editingFolderId = null;
        initialEditFolder = null;
        view = "list";
        onclose();
        nextAction?.proceed();
      } else if (scope === "close") {
        editingFolderId = null;
        initialEditFolder = null;
        onclose();
      } else {
        cancelEdit();
      }
    }}
    oncancel={() => {
      confirmDiscard = null;
      cancelExternalNavigation();
    }}
  />
{/if}

<style>
  .fm-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
    animation: none;
  }

  .fm-modal {
    container: folder-editor / inline-size;
    position: relative;
    z-index: 1;
    width: min(calc(560px * var(--ui-scale, 1)), 94vw);
    max-height: min(calc(720px * var(--ui-scale, 1)), 88vh);
    display: flex;
    flex-direction: column;
    gap: 0;
    padding: 0;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    animation: none;
    transform-origin: center;
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
    flex: none;
  }

  .head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .icon-pill-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgb(255 255 255 / 10%);
    border-radius: var(--radius-pill, 9999px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 64%, rgb(12 16 24 / 58%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
    color: var(--text-dim);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .icon-pill-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 11%) 0%, rgb(255 255 255 / 3%) 100%),
      color-mix(in srgb, var(--bg-hover) 78%, rgb(18 23 34 / 70%));
    border-color: rgb(255 255 255 / 20%);
    color: var(--text);
  }

  .saving-banner {
    position: absolute;
    inset-inline-start: 20px;
    inset-inline-end: 130px;
    inset-block-end: 20px;
    z-index: 1;
    margin: 0;
    font-size: calc(12px * var(--text-scale, 1));
    line-height: 1.4;
    pointer-events: none;
    color: var(--text-secondary, var(--text));
  }

  .navigation-banner,
  .orphaned-draft {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .navigation-banner {
    margin: 10px 20px 0;
    padding: 8px 12px;
    color: var(--text-secondary, var(--text));
    font-size: calc(13px * var(--text-scale, 1));
  }
  .navigation-banner p,
  .orphaned-draft p {
    margin: 0;
  }
  .navigation-banner button,
  .orphaned-draft button {
    max-width: 100%;
    white-space: normal;
    text-align: start;
    overflow-wrap: anywhere;
  }

  .error-banner {
    flex: none;
    margin: 10px 20px 0;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid color-mix(in srgb, var(--danger) 48%, transparent);
    background: color-mix(in srgb, var(--danger) 14%, transparent);
    color: var(--danger);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .primary-pill-btn {
    border-radius: var(--radius-control, 12px);
    padding: 6px 12px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    white-space: nowrap;
  }

  .folder-list {
    container-type: inline-size;
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    padding: 0 20px 16px;
  }

  .folder-list.can-scroll-top {
    box-shadow: inset 0 10px 10px -10px rgb(0 0 0 / 38%);
  }

  .folder-list.can-scroll-bottom {
    box-shadow: inset 0 -10px 10px -10px rgb(0 0 0 / 38%);
  }

  .folder-list.can-scroll-top.can-scroll-bottom {
    box-shadow:
      inset 0 10px 10px -10px rgb(0 0 0 / 38%),
      inset 0 -10px 10px -10px rgb(0 0 0 / 38%);
  }

  .folder-list-inner {
    display: flex;
    flex-direction: column;
    gap: 0;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-raised);
  }

  .section-card,
  .empty-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  .folder-card {
    display: flex;
    position: relative;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    flex-wrap: nowrap;
    padding: 0 8px;
    border-bottom: 1px solid var(--contour-edge);
    background: var(--bg-raised);
    touch-action: pan-y;
    border-radius: inherit;
  }

  .folder-card:not(:first-child):not(:last-child) { border-radius: 0; }
  .folder-card:first-child:not(:last-child) { border-end-start-radius: 0; border-end-end-radius: 0; }
  .folder-card:last-child:not(:first-child) { border-start-start-radius: 0; border-start-end-radius: 0; }
  .folder-card:last-child { border-bottom-color: transparent; }

  .folder-card.draggable {
    cursor: grab;
    user-select: none;
  }

  .folder-card.drag-shifting {
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo);
    will-change: transform;
  }

  .folder-card.dragging {
    z-index: 20;
    cursor: grabbing;
    transition: none;
    will-change: transform;
    border-color: color-mix(in srgb, var(--accent) 56%, rgb(255 255 255 / 26%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 18%),
      0 14px 30px rgb(0 0 0 / 34%);
  }

  .drag-handle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 40px;
    min-width: 36px;
    padding: 0;
    border: 1px solid transparent;
    background: transparent;
    box-shadow: none;
    flex: none;
    touch-action: none;
    color: var(--text-dim);
    opacity: 0.55;
    transition: opacity 140ms ease, color 140ms ease;
  }

  .folder-card.draggable:hover .drag-handle,
  .folder-card.dragging .drag-handle {
    opacity: 0.95;
    color: var(--text);
  }

  .folder-main {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 auto;
    min-height: 68px;
    padding: 10px 4px;
    text-align: start;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    box-shadow: none;
    color: var(--text);
    cursor: pointer;
    transition: background-color calc(120ms * var(--anim-speed-scale, 1)) var(--ease-ui),
      border-color calc(120ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }

  .folder-main:disabled { opacity: 1; cursor: default; }
  .folder-main:focus-visible { background: var(--bg-hover); border-color: var(--focus-ring); }
  .folder-main:focus-visible, .drag-handle:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
  .row-chevron { display: inline-flex; flex: none; color: var(--text-dim); }

  @media (hover: hover) {
    .folder-main:not(:disabled):hover { background: var(--bg-hover); }
  }

  .folder-emoji {
    font-size: 20px;
    line-height: 1;
    flex: none;
    width: 36px;
    height: 36px;
    display: grid;
    place-items: center;
    border-radius: var(--radius-control, 12px);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    color: var(--accent);
  }

  .folder-info {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .folder-title {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .folder-subline {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
  }

  .folder-count {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    flex: none;
    white-space: nowrap;
  }

  .folder-tag {
    display: inline-flex;
    align-items: center;
    padding: 0;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .folder-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: nowrap;
    flex: none;
  }

  .move-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    min-width: 32px;
    height: 36px;
    padding: 0;
    flex: none;
    border-radius: var(--radius-control, 12px);
  }

  .move-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
    border-color: transparent;
  }

  .danger-text {
    color: var(--danger);
  }

  .empty-note {
    margin: 0;
    padding: 12px;
    text-align: center;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .picker-scope {
    margin: 0;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
  }

  .unloaded-selections {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-input) 68%, transparent);
  }

  .unloaded-title {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .unloaded-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .empty-card { align-items: center; text-align: center; padding: 28px 20px; border: 0; background: transparent; box-shadow: none; }
  .empty-card .empty-note { padding: 0; }
  .list-toolbar { display: flex; align-items: center; gap: 16px; padding: 12px 20px; }
  .list-hint { min-width: 0; flex: 1; margin: 0; font-size: calc(12px * var(--text-scale, 1)); line-height: 1.45; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

  .editor-form {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .list-view {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .editor-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 14px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .group-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .char-count,
  .picker-stats {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
  }

  .glass-input {
    width: 100%;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    min-width: 0;
  }

  .glass-input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .emoji-bar,
  .chip-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .emoji-pill,
  .chip-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .emoji-pill {
    min-width: 34px;
    height: 30px;
    padding: 0 8px;
    font-size: 15px;
  }

  .emoji-none {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .emoji-pill:hover,
  .chip-pill:hover {
    border-color: rgb(255 255 255 / 22%);
  }

  .emoji-pill.on,
  .chip-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%);
    color: var(--text);
    font-weight: 600;
  }

  .exclude-chip.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 10%) 0%, rgb(255 255 255 / 2%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--danger) 24%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--danger) 55%, rgb(255 255 255 / 24%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
  }

  .search-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }

  .search-ico {
    position: absolute;
    inset-inline-start: 10px;
    display: inline-flex;
    color: var(--text-dim);
    pointer-events: none;
  }

  .search-input {
    padding-inline-start: 30px;
  }

  .picker-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: none;
    container: folder-picker / inline-size;
    min-height: 120px;
    max-height: 220px;
    overflow: hidden;
    overscroll-behavior: contain;
    padding-inline-end: 2px;
  }

  .picker-row {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 6px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid transparent;
    transition: background 120ms ease, border-color 120ms ease;
    min-width: 0;
  }

  .picker-row:hover {
    background: rgb(255 255 255 / 4.5%);
    border-color: rgb(255 255 255 / 8%);
  }

  .picker-peer {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }

  .picker-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .picker-toggles {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }

  .compact-chip {
    padding: 4px 8px;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .action-glyph, .short-caption { display: none; }

  .picker-card .field-head { flex-wrap: wrap; }

  @container folder-editor (max-width: 25em) {
    .edit-caption, .primary-pill-btn .wide-label { display: none; }
    .folder-subline .folder-tag, .delete-folder-btn span { display: none; }
    .delete-folder-btn { padding-inline: 10px; }
    .short-caption { display: inline; }
    .modal-head { gap: 8px; padding: 12px; }
    .head-actions { gap: 6px; }
    .primary-pill-btn { width: 36px; height: 36px; padding: 0; }
    .primary-pill-btn .action-glyph { display: grid; place-items: center; }
  }

  @container folder-editor (max-width: 20em) {
    .folder-list, .editor-scroll, .list-toolbar { padding-inline: 12px; }
    .fm-modal .modal-foot { padding-inline: 12px; gap: 6px; }
  }

  @container folder-picker (max-width: 30em) {
    .compact-chip { width: 34px; height: 34px; padding: 0; }
    .compact-chip .wide-label { display: none; }
    .compact-chip .action-glyph { display: grid; place-items: center; }
    .compact-chip.on { color: var(--accent); border-color: currentColor; }
    .compact-chip.exclude-chip.on { color: var(--danger); }
  }

  .modal-foot {
    flex: none;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 20px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  .modal-foot button {
    border-radius: var(--radius-control, 12px);
  }

  .delete-folder-btn { display: inline-flex; align-items: center; gap: 6px; margin-inline-end: auto; }
  .confirming-delete { flex-wrap: wrap; }
  .delete-explanation { flex: 1 1 100%; display: flex; flex-direction: column; gap: 4px; padding-block-end: 8px; line-height: 1.4; }
  .delete-explanation span { font-size: calc(12px * var(--text-scale, 1)); }

  :global(:root[data-theme="light"]) .icon-pill-btn {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 90%);
  }

  :global(:root[data-theme="light"]) .icon-pill-btn:hover {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .section-card,
  :global(:root[data-theme="light"]) .empty-card {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .folder-card.dragging {
    border-color: color-mix(in srgb, var(--accent) 62%, rgb(15 23 42 / 14%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 14px 28px rgb(15 23 42 / 16%);
  }

  :global(:root[data-theme="light"]) .glass-input,
  :global(:root[data-theme="light"]) .emoji-pill,
  :global(:root[data-theme="light"]) .chip-pill {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .emoji-pill:hover,
  :global(:root[data-theme="light"]) .chip-pill:hover {
    border-color: rgb(15 23 42 / 24%);
  }

  :global(:root[data-theme="light"]) .emoji-pill.on,
  :global(:root[data-theme="light"]) .chip-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .exclude-chip.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--danger) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--danger) 55%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
  }

  :global(:root[data-theme="light"]) .picker-row:hover {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-reduced-motion="true"]) .backdrop,
  :global(:root[data-reduced-motion="true"]) .fm-modal,
  :global(:root[data-reduced-motion="true"]) .fm-modal * {
    animation: none !important;
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .fm-modal {
      animation: none !important;
    }
    .icon-pill-btn,
    .emoji-pill,
    .chip-pill,
    .picker-row,
    .folder-card,
    .folder-card.drag-shifting,
    button {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .fm-modal {
      border: 2px solid CanvasText;
      background: Canvas;
      color: CanvasText;
      box-shadow: none;
    }
    .folder-card {
      border-bottom: 1px solid CanvasText;
      background: Canvas;
    }
    .folder-card.dragging {
      border: 2px solid Highlight;
    }
    .drag-handle,
    .folder-main,
    .chip-pill,
    .icon-pill-btn,
    .sheet-close-btn {
      border-color: ButtonText;
    }
    .chip-pill.on {
      border: 2px solid Highlight;
      background: Highlight;
      color: HighlightText;
    }
    .drag-handle:focus-visible,
    .folder-main:focus-visible,
    button:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
  }
</style>
