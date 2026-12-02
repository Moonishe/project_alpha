<script lang="ts">
  import { onMount, tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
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

  const EMOJI_PRESETS = ["📁", "💬", "👥", "📢", "🤖", "⭐", "💼", "🎮", "🎵", "🔥", "📚", "🔒"] as const;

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
  // svelte-ignore state_referenced_locally
  let orderIds = $state<number[]>(loadFolderOrder(slot));

  $effect(() => {
    if (slot !== loadedSlot) {
      loadedSlot = slot;
      orderIds = loadFolderOrder(slot);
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

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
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
    editingFolderId = null;
    confirmDeleteId = null;
    resetDraft();
    view = "edit";
    await tick();
    titleInputEl?.focus();
  }

  async function startEdit(folder: Folder) {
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

  async function moveFolder(folderId: number, delta: -1 | 1) {
    if (busy) return;
    const ids = orderedFolders.map((f) => f.id);
    const fromIndex = ids.indexOf(folderId);
    const targetIndex = fromIndex + delta;
    if (fromIndex < 0 || targetIndex < 0 || targetIndex >= ids.length) return;

    const prevOrder = orderIds;
    const nextOrder = moveFolderInOrder(ids, folderId, targetIndex);
    orderIds = nextOrder;
    saveFolderOrder(slot, nextOrder);
    busy = true;
    errorText = "";
    try {
      const next = await api.reorderFolders(selfId, nextOrder, slot);
      onupdated(next);
    } catch (err) {
      orderIds = prevOrder;
      saveFolderOrder(slot, prevOrder);
      errorText = describeError(err);
    } finally {
      busy = false;
    }
  }

  async function confirmDelete(folderId: number) {
    if (busy) return;
    busy = true;
    errorText = "";
    try {
      const next = await api.deleteFolder(selfId, folderId, slot);
      const nextOrder = orderIds.filter((id) => id !== folderId);
      orderIds = nextOrder;
      saveFolderOrder(slot, nextOrder);
      confirmDeleteId = null;
      onupdated(next);
    } catch (err) {
      errorText = describeError(err);
    } finally {
      busy = false;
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

    const includeSet = new Set(draftInclude);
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
      pinnedPeers: draftPinnedPeers.filter((id) => includeSet.has(id)),
      exclude: [...draftExclude],
    };

    busy = true;
    errorText = "";
    try {
      const next = await api.saveFolder(selfId, input, slot);
      const nextOrder = applyFolderOrder(next, orderIds).map((f) => f.id);
      orderIds = nextOrder;
      saveFolderOrder(slot, nextOrder);
      onupdated(next);
      view = "list";
      editingFolderId = null;
    } catch (err) {
      errorText = describeError(err);
    } finally {
      busy = false;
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
            <div class="folder-card" data-folder-id={folder.id}>
              <div class="folder-main">
                <span class="folder-emoji" aria-hidden="true">{folder.emoticon || "📁"}</span>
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
                    <span class="move-ico up" aria-hidden="true">
                      <Icon name="chevron-right" size={14} />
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
                    <span class="move-ico down" aria-hidden="true">
                      <Icon name="chevron-right" size={14} />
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
                    onclick={() => (confirmDeleteId = folder.id)}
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
              maxlength="12"
              placeholder="Название папки"
              bind:this={titleInputEl}
              bind:value={draftTitle}
              oninput={() => {
                if (errorText) errorText = "";
              }}
              autocomplete="off"
            />

            <span class="group-title">Значок</span>
            <div class="emoji-bar" role="group" aria-label="Значок папки">
              {#if draftEmoticon && !(EMOJI_PRESETS as readonly string[]).includes(draftEmoticon)}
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
                <button
                  type="button"
                  class="emoji-pill"
                  class:on={draftEmoticon === emoji}
                  aria-pressed={draftEmoticon === emoji}
                  onclick={() => (draftEmoticon = emoji)}
                  use:squish={{ scale: 0.96 }}
                >
                  {emoji}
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
                Без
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
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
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
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: nowrap;
    padding: 10px 12px;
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

  .move-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 28px;
    height: 28px;
    padding: 0 6px;
    border-radius: var(--radius-control, 12px);
  }

  .move-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .move-ico.up {
    transform: rotate(-90deg);
  }

  .move-ico.down {
    transform: rotate(90deg);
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

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .fm-modal {
      animation: none !important;
    }
    .icon-pill-btn,
    .emoji-pill,
    .chip-pill,
    .picker-row,
    button {
      transition: none;
    }
  }
</style>
