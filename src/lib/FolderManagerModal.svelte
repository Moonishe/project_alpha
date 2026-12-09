<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { folderIcon, FOLDER_ICON_PRESETS } from "./folderIcons";
  import { floatingWindow } from "./floatingWindow";
  import { applyFolderOrder, loadFolderOrder, moveFolderInOrder, saveFolderOrder } from "./folderOrder";
  import {
    api,
    describeError,
    dialogTitle,
    inFolder,
    type Dialog,
    type Folder,
    type SaveFolderInput,
  } from "./ipc";
  import { overscroll, squish } from "./liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";

  const EMOJI_PRESETS = [
    ...FOLDER_ICON_PRESETS.map(({ emoji }) => emoji),
    "💬", "👥", "🤖", "⭐", "🎮", "🎵", "🔥", "📚", "🔒",
  ];

  let {
    folders,
    dialogs,
    selfId,
    slot,
    onupdated,
    onclose,
  }: {
    folders: Folder[];
    dialogs: Dialog[];
    selfId: number;
    slot: string;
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
      slotGen += 1;
      loadedSlot = slot;
      orderIds = loadFolderOrder(slot);
      if (view === "edit") cancelEdit();
      confirmDeleteId = null;
      busy = false;
      errorText = "";
    }
  });

  const orderedFolders = $derived(applyFolderOrder(folders, orderIds));

  let view = $state<"list" | "edit">("list");
  let editingFolderId = $state<number | null>(null);
  let confirmDeleteId = $state<number | null>(null);
  let busy = $state(false);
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

  const normalizedDialogQuery = $derived(dialogQuery.trim().toLowerCase());
  const filteredDialogs = $derived(
    normalizedDialogQuery
      ? dialogs.filter((d) => dialogTitle(d).toLowerCase().includes(normalizedDialogQuery))
      : dialogs,
  );
  const includedSet = $derived(new Set(draftInclude));
  const excludedSet = $derived(new Set(draftExclude));
  const titleCharCount = $derived(Array.from(draftTitle.trim()).length);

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
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  let modalDestroyed = false;
  onDestroy(() => {
    modalDestroyed = true;
    stopDrag(false);
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (dragActive) {
        stopDrag(false);
        return;
      }
      if (confirmDeleteId !== null) {
        confirmDeleteId = null;
        return;
      }
      if (busy) return;
      if (view === "edit") {
        cancelEdit();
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
    return dialogs.filter((d) => inFolder(d, folder)).length;
  }

  function folderLabel(folder: Folder): string {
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
    confirmDeleteId = null;
    resetDraft();
    view = "edit";
    await tick();
    titleInputEl?.focus();
  }

  async function startEdit(folder: Folder) {
    stopDrag(false);
    editingFolderId = folder.id;
    confirmDeleteId = null;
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
    draftPinnedPeers = [...folder.pinnedPeers];
    draftExclude = [...folder.exclude];
    dialogQuery = "";
    errorText = "";
    view = "edit";
    await tick();
    titleInputEl?.focus();
  }

  function cancelEdit() {
    view = "list";
    editingFolderId = null;
    errorText = "";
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

  async function commitFolderOrder(nextOrder: number[]) {
    if (busy) return;
    const opSlot = slot;
    const prevOrder = orderIds;
    orderIds = nextOrder;
    saveFolderOrder(opSlot, nextOrder);
    busy = true;
    errorText = "";
    try {
      const next = await api.reorderFolders(selfId, nextOrder, opSlot);
      if (slot !== opSlot) return;
      onupdated(next);
    } catch (err) {
      if (slot !== opSlot) return;
      orderIds = prevOrder;
      saveFolderOrder(opSlot, prevOrder);
      errorText = describeError(err);
    } finally {
      busy = false;
    }
  }

  async function moveFolder(folderId: number, delta: -1 | 1) {
    if (busy) return;
    const ids = orderedFolders.map((f) => f.id);
    const fromIndex = ids.indexOf(folderId);
    const targetIndex = fromIndex + delta;
    if (fromIndex < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
    const nextOrder = moveFolderInOrder(ids, folderId, targetIndex);
    await commitFolderOrder(nextOrder);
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
    updateDragPosition(event.clientY);
    if (dragActive && folderListEl && dragScrollRaf === 0) {
      const rect = folderListEl.getBoundingClientRect();
      if (event.clientY < rect.top + 36 || event.clientY > rect.bottom - 36) {
        dragScrollRaf = requestAnimationFrame(tickAutoScroll);
      }
    }
  }

  function onDragPointerUp() {
    stopDrag(true);
  }

  function onDragPointerCancel() {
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
    if (typeof document !== "undefined") {
      document.body.style.userSelect = "";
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

    dragFolderId = null;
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
    if (event.button !== 0 || busy || confirmDeleteId !== null || orderedFolders.length < 2) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, a, select, textarea")) return;

    stopDrag(false);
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

  async function confirmDelete(folderId: number) {
    if (busy) return;
    const reqSlot = slot;
    const reqGen = slotGen;
    busy = true;
    errorText = "";
    try {
      const next = await api.deleteFolder(selfId, folderId, reqSlot);
      if (modalDestroyed || slot !== reqSlot || slotGen !== reqGen) return;
      const nextOrder = orderIds.filter((id) => id !== folderId);
      orderIds = nextOrder;
      saveFolderOrder(reqSlot, nextOrder);
      confirmDeleteId = null;
      onupdated(next);
    } catch (err) {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) {
        errorText = describeError(err);
      }
    } finally {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) busy = false;
    }
  }

  async function saveFolder(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = Array.from(draftTitle.trim()).slice(0, 12).join("");
    if (!trimmed) {
      errorText = "Название папки не может быть пустым";
      return;
    }

    const input: SaveFolderInput = {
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

    const reqSlot = slot;
    const reqGen = slotGen;
    busy = true;
    errorText = "";
    try {
      const next = await api.saveFolder(selfId, input, reqSlot);
      if (modalDestroyed || slot !== reqSlot || slotGen !== reqGen) return;
      const nextOrder = applyFolderOrder(next, orderIds).map((f) => f.id);
      orderIds = nextOrder;
      saveFolderOrder(reqSlot, nextOrder);
      onupdated(next);
      view = "list";
      editingFolderId = null;
    } catch (err) {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) {
        errorText = describeError(err);
      }
    } finally {
      if (!modalDestroyed && slot === reqSlot && slotGen === reqGen) busy = false;
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="fm-overlay">
  <div class="backdrop modal-backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel-static fm-modal"
    role="dialog"
    aria-modal="true"
    aria-label={view === "list"
      ? "Папки чатов"
      : editingFolderId === null
        ? "Новая папка"
        : "Редактировать папку"}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "folder-manager", minWidth: 460, minHeight: 420 }}
  >
    <header class="modal-head">
      <div class="head-left">
        {#if view === "edit"}
          <button
            type="button"
            class="icon-pill-btn"
            onclick={cancelEdit}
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
            Редактировать папку
          {/if}
        </h2>
      </div>
      <div class="head-actions">
        {#if view === "list"}
          <button
            type="button"
            class="primary-pill-btn"
            disabled={busy}
            onclick={startCreate}
            use:squish={{ dragPull: true, scale: 0.95 }}
          >
            + Новая папка
          </button>
        {/if}
        <button
          type="button"
          class="sheet-close-btn"
          onclick={onclose}
          aria-label="Закрыть"
          use:squish={{ scale: 0.96 }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    {#if errorText}
      <p class="error-banner" role="alert">{errorText}</p>
    {/if}

    {#if view === "list"}
      <div class="folder-list" bind:this={folderListEl}>
        <div class="folder-list-inner" use:overscroll={{ scroller: folderListEl }}>
          {#each orderedFolders as folder, index (folder.id)}
            {@const title = folderLabel(folder)}
            {@const count = folderChatCount(folder)}
            {@const tags = folderFilterTags(folder)}
            {@const name = folderIcon(folder)}
            {@const isDragging = dragActive && dragFolderId === folder.id}
            {@const shiftY = isDragging ? dragOffsetY : cardShiftY(index)}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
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
              onpointerdown={(event) => startFolderDrag(event, folder.id, index)}
            >
              <div class="folder-main">
                {#if orderedFolders.length > 1}
                  <span class="drag-handle" aria-hidden="true" title="Перетащите для изменения порядка">
                    <Icon name="grip" size={18} tone="solid" />
                  </span>
                {/if}
                <span class="folder-emoji" aria-hidden="true">
                  {#if name}<Icon {name} size={18} tone="solid" />{:else}{folder.emoticon}{/if}
                </span>
                <div class="folder-info">
                  <strong class="folder-title">{title}</strong>
                  <div class="folder-subline">
                    <span class="dim folder-count">{count} {pluralChats(count)}</span>
                    {#each tags.slice(0, 2) as tag (tag)}
                      <span class="folder-tag">{tag}</span>
                    {/each}
                    {#if tags.length > 2}
                      <span class="folder-tag">+{tags.length - 2}</span>
                    {/if}
                  </div>
                </div>
              </div>

              <div class="folder-actions">
                {#if confirmDeleteId === folder.id}
                  <button
                    type="button"
                    class="danger small-btn"
                    disabled={busy}
                    aria-label={`Подтвердить удаление папки «${title}»`}
                    onclick={() => confirmDelete(folder.id)}
                    use:squish={{ scale: 0.96 }}
                  >
                    Подтвердить
                  </button>
                  <button
                    type="button"
                    class="ghost small-btn"
                    disabled={busy}
                    onclick={() => (confirmDeleteId = null)}
                    use:squish={{ scale: 0.96 }}
                  >
                    Отмена
                  </button>
                {:else}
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
                  <button
                    type="button"
                    class="ghost small-btn"
                    disabled={busy}
                    aria-label={`Изменить папку «${title}»`}
                    onclick={() => startEdit(folder)}
                    use:squish={{ scale: 0.96 }}
                  >
                    Изменить
                  </button>
                  <button
                    type="button"
                    class="ghost small-btn danger-text"
                    disabled={busy}
                    aria-label={`Удалить папку «${title}»`}
                    onclick={() => {
                      stopDrag(false);
                      confirmDeleteId = folder.id;
                    }}
                    use:squish={{ scale: 0.96 }}
                  >
                    Удалить
                  </button>
                {/if}
              </div>
            </div>
          {:else}
            <div class="empty-card">
              <p class="dim empty-note">Папок пока нет.</p>
            </div>
          {/each}
        </div>
      </div>

      <footer class="modal-foot">
        <button
          type="button"
          class="ghost"
          onclick={onclose}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          Закрыть
        </button>
      </footer>
    {:else}
      <form class="editor-form" onsubmit={saveFolder}>
        <div class="editor-scroll">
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
                Включено: {draftInclude.length} · Исключено: {draftExclude.length}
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
              />
            </div>

            <div class="picker-list">
              {#each filteredDialogs as dialog (dialog.id)}
                {@const title = dialogTitle(dialog)}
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
                    <span class="picker-name">{title}</span>
                  </div>
                  <div class="picker-toggles">
                    <button
                      type="button"
                      class="chip-pill compact-chip"
                      class:on={isIncluded}
                      aria-pressed={isIncluded}
                      aria-label={`Включить чат «${title}»`}
                      onclick={() => toggleIncludePeer(dialog.id)}
                      use:squish={{ scale: 0.96 }}
                    >
                      {isIncluded ? "Включён" : "+ Включить"}
                    </button>
                    <button
                      type="button"
                      class="chip-pill compact-chip exclude-chip"
                      class:on={isExcluded}
                      aria-pressed={isExcluded}
                      aria-label={`Исключить чат «${title}»`}
                      onclick={() => toggleExcludePeer(dialog.id)}
                      use:squish={{ scale: 0.96 }}
                    >
                      {isExcluded ? "Исключён" : "− Исключить"}
                    </button>
                  </div>
                </div>
              {:else}
                <p class="dim empty-note">Подходящих чатов не найдено</p>
              {/each}
            </div>
          </div>
        </div>

        <footer class="modal-foot">
          <button
            type="button"
            class="ghost"
            disabled={busy}
            onclick={cancelEdit}
            use:squish={{ scale: 0.96 }}
          >
            Отмена
          </button>
          <button
            type="submit"
            disabled={busy}
            use:squish={{ dragPull: true, scale: 0.95 }}
          >
            {busy ? "Сохранение…" : "Сохранить"}
          </button>
        </footer>
      </form>
    {/if}
  </div>
</div>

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
    animation: fm-backdrop-in 170ms ease both;
    animation-duration: calc(170ms * var(--anim-speed-scale, 1));
  }

  .fm-modal {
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
    animation: fm-modal-in 220ms var(--ease-out-expo) both;
    animation-duration: calc(220ms * var(--anim-speed-scale, 1));
  }

  @keyframes fm-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes fm-modal-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.975);
    }
    to {
      opacity: 1;
      transform: none;
    }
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
    padding: 12px 20px;
  }

  .folder-list-inner {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .folder-card,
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
    position: relative;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: nowrap;
    padding: 10px 12px;
    touch-action: pan-y;
    transition: box-shadow 160ms ease, border-color 160ms ease, background 160ms ease;
  }

  .folder-card.draggable {
    cursor: grab;
    user-select: none;
  }

  .folder-card.drag-shifting {
    transition: transform 190ms cubic-bezier(0.22, 1, 0.36, 1);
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
    width: 28px;
    height: 28px;
    min-width: 28px;
    min-height: 28px;
    margin-inline: -4px;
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
  }

  .folder-emoji {
    font-size: 20px;
    line-height: 1;
    flex: none;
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
    padding: 1px 6px;
    border-radius: var(--radius-pill, 9999px);
    background: rgb(255 255 255 / 7%);
    border: 1px solid rgb(255 255 255 / 10%);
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

  @container (max-width: 440px) {
    .folder-card {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }

    .folder-actions {
      justify-content: flex-end;
      flex-wrap: wrap;
    }
  }

  .move-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    min-width: 28px;
    height: 28px;
    padding: 0;
    flex: none;
    border-radius: var(--radius-control, 12px);
  }

  .move-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .small-btn {
    padding: 5px 9px;
    border-radius: var(--radius-control, 12px);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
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

  .editor-form {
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
    left: 10px;
    display: inline-flex;
    color: var(--text-dim);
    pointer-events: none;
  }

  .search-input {
    padding-left: 30px;
  }

  .picker-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-height: 120px;
    max-height: 220px;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding-right: 2px;
  }

  .picker-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid transparent;
    transition: background 120ms ease, border-color 120ms ease;
    content-visibility: auto;
    contain-intrinsic-size: auto 44px;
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

  :global(:root[data-theme="light"]) .folder-tag {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }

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

  :global(:root[data-theme="light"]) .folder-card,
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
</style>
