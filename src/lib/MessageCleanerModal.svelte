<script lang="ts">
  import { onMount } from "svelte";
  import {
    api,
    cleanerCancel,
    cleanerCountOwn,
    cleanerPurgeOwn,
    describeError,
    dialogTitle,
    startAccountJob,
    accountJobIsCurrent,
    type CleanerProgress,
    type Dialog,
  } from "./ipc";
  import Avatar from "./Avatar.svelte";
  import Confirm from "./Confirm.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { liquidGlass, squish } from "./liquidGlass";

  let {
    dialogs,
    initialPeerId = null,
    slot = undefined,
    onclose,
    ondeleted,
  }: {
    dialogs: Dialog[];
    initialPeerId?: number | null;
    slot?: string;
    onclose: () => void;
    ondeleted?: (peerId: number) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;

  let query = $state("");
  // svelte-ignore state_referenced_locally
  let selectedIds = $state<Set<number>>(
    initialPeerId != null && dialogs.some((d) => d.id === initialPeerId)
      ? new Set([initialPeerId])
      : new Set(),
  );
  let counts = $state<Record<number, number>>({});
  let revoke = $state(true);
  let scanning = $state(false);
  let running = $state(false);
  let cancelling = $state(false);
  let deleting = $state(false);
  let destroyed = false;
  let confirmPurge = $state(false);
  let pendingDeleteDialog = $state<Dialog | null>(null);
  let progress = $state<CleanerProgress | null>(null);
  let currentIndex = $state(0);
  let totalBatch = $state(0);
  let statusText = $state("");
  let errorText = $state("");
  const busy = $derived(running || scanning || deleting);

  const filteredDialogs = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return dialogs;
    return dialogs.filter((d) => dialogTitle(d).toLocaleLowerCase().includes(needle));
  });

  const selectedDialogs = $derived(dialogs.filter((d) => selectedIds.has(d.id)));
  const singleSelected = $derived(selectedDialogs.length === 1 ? selectedDialogs[0] : null);

  const progressRatio = $derived.by(() => {
    if (!progress) return 0;
    if (progress.total > 0) {
      return Math.max(0, Math.min(1, progress.scanned / progress.total));
    }
    if (totalBatch > 0 && currentIndex > 0) {
      return Math.max(0, Math.min(1, currentIndex / totalBatch));
    }
    return progress.done ? 1 : 0;
  });

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    return () => {
      destroyed = true;
      if (running) void cleanerCancel();
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === box || !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (confirmPurge || pendingDeleteDialog) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!busy) onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  function togglePeer(peerId: number) {
    if (busy) return;
    const next = new Set(selectedIds);
    if (next.has(peerId)) next.delete(peerId);
    else next.add(peerId);
    selectedIds = next;
  }

  async function scanSelected() {
    if (scanning || running || selectedDialogs.length === 0) return;
    scanning = true;
    errorText = "";
    statusText = "";
    try {
      const updated = { ...counts };
      let sum = 0;
      for (const dialog of selectedDialogs) {
        const count = await cleanerCountOwn(dialog.id, slot);
        updated[dialog.id] = count;
        sum += count;
      }
      counts = updated;
      statusText = `Найдено в кэше: ${sum} своих сообщений.`;
    } catch (err) {
      errorText = describeError(err);
    } finally {
      scanning = false;
    }
  }

  async function startPurge() {
    confirmPurge = false;
    if (busy || selectedDialogs.length === 0) return;
    const job = startAccountJob(slot ?? "");
    running = true;
    cancelling = false;
    errorText = "";
    statusText = "";
    const targets = [...selectedDialogs];
    totalBatch = targets.length;
    let totalDeleted = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        if (destroyed || !accountJobIsCurrent(job)) return;
        currentIndex = i + 1;
        const dialog = targets[i];
        let chatDeleted = 0;
        let wasCancelled = false;
        await cleanerPurgeOwn(
          dialog.id,
          revoke,
          (p) => {
            if (destroyed || !accountJobIsCurrent(job)) return;
            progress = p;
            chatDeleted = p.deleted;
            if (p.cancelled) wasCancelled = true;
            if (p.error) errorText = p.error;
          },
          slot,
        );
        totalDeleted += chatDeleted;
        if (destroyed || !accountJobIsCurrent(job)) return;
        if (wasCancelled || cancelling) {
          statusText = `Остановлено. Удалено сообщений: ${totalDeleted}.`;
          return;
        }
      }
      statusText = `Готово. Удалено сообщений: ${totalDeleted}.`;
    } catch (err) {
      if (destroyed) return;
      if (totalDeleted > 0) {
        statusText = `Частично удалено сообщений: ${totalDeleted}.`;
      }
      errorText = describeError(err);
    } finally {
      if (!destroyed) {
        running = false;
        cancelling = false;
      }
    }
  }

  async function stopPurge() {
    if (!running || cancelling) return;
    cancelling = true;
    try {
      await cleanerCancel();
    } catch (err) {
      errorText = describeError(err);
    }
  }

  async function confirmDeleteChat() {
    const target = pendingDeleteDialog;
    pendingDeleteDialog = null;
    if (!target || busy) return;
    deleting = true;
    errorText = "";
    try {
      await api.deleteChat(target.id, slot);
      if (destroyed) return;
      const next = new Set(selectedIds);
      next.delete(target.id);
      selectedIds = next;
      statusText =
        target.kind === "group" || target.kind === "channel"
          ? `Вы покинули «${dialogTitle(target)}».`
          : `Чат «${dialogTitle(target)}» удалён.`;
      ondeleted?.(target.id);
    } catch (err) {
      if (!destroyed) errorText = describeError(err);
    } finally {
      if (!destroyed) deleting = false;
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="cleaner-overlay">
  <div class="backdrop" onclick={() => !busy && onclose()} role="presentation"></div>
  <div
    class="modal glass-panel cleaner-modal"
    role="dialog"
    aria-modal="true"
    aria-label="Очистка сообщений"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "cleaner", minWidth: 420, minHeight: 360 }}
    use:liquidGlass={{ radius: 22, tier: "panel" }}
  >
    <header class="modal-head">
      <h2>Очистка сообщений</h2>
      <button
        type="button"
        class="close-btn"
        disabled={busy}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={onclose}
        aria-label="Закрыть"
      >
        <Icon name="close" size={16} />
      </button>
    </header>

  <input
    class="search"
    type="search"
    bind:value={query}
    placeholder="Поиск чата…"
    aria-label="Поиск чата"
    spellcheck="false"
    disabled={busy}
  />

  <div class="dialog-list" role="group" aria-label="Выбор чатов">
    {#each filteredDialogs as dialog (dialog.id)}
      {@const checked = selectedIds.has(dialog.id)}
      <label class="dialog-row" class:checked>
        <input
          type="checkbox"
          {checked}
          disabled={running || scanning}
          onchange={() => togglePeer(dialog.id)}
        />
        <Avatar
          peerId={dialog.id}
          photoId={dialog.photoId}
          title={dialogTitle(dialog)}
          saved={dialog.kind === "saved"}
          size={32}
        />
        <span class="row-title">{dialogTitle(dialog)}</span>
        {#if counts[dialog.id] !== undefined}
          <span class="dim row-count">{counts[dialog.id]}</span>
        {/if}
      </label>
    {:else}
      <p class="dim empty-note">Чаты не найдены</p>
    {/each}
  </div>

  <div class="summary-bar">
    <span class="dim">Выбрано чатов: {selectedDialogs.length}</span>
    <button
      type="button"
      class="ghost small-btn"
      disabled={running || scanning || selectedDialogs.length === 0}
      use:squish={{ dragPull: true, scale: 0.94 }}
      onclick={scanSelected}
    >
      {scanning ? "Подсчёт…" : "Подсчитать свои"}
    </button>
  </div>

  <label class="revoke-row">
    <input type="checkbox" bind:checked={revoke} disabled={running} />
    <span>Удалить также у собеседника (если возможно)</span>
  </label>

  {#if progress || running}
    <div class="progress-wrap">
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill" style:transform="scaleX({progressRatio})"></div>
      </div>
      {#if progress}
        <span class="dim progress-text">
          Чат {currentIndex}/{totalBatch} · просмотрено {progress.scanned}
          {progress.total > 0 ? ` из ${progress.total}` : ""}, удалено {progress.deleted}
        </span>
      {/if}
    </div>
  {/if}

  {#if statusText}
    <p class="status-note">{statusText}</p>
  {/if}
  {#if errorText}
    <p class="error" role="alert">{errorText}</p>
  {/if}

  {#if singleSelected}
    <div class="leave-bar">
      <button
        type="button"
        class="ghost small-btn danger-btn"
        disabled={running}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => (pendingDeleteDialog = singleSelected)}
      >
        {singleSelected.kind === "group"
          ? "Покинуть группу"
          : singleSelected.kind === "channel"
            ? "Покинуть канал"
            : "Удалить пустой чат"}
      </button>
    </div>
  {/if}

  <div class="actions">
    {#if running}
      <button type="button" class="danger" disabled={cancelling} use:squish={{ dragPull: true, scale: 0.94 }} onclick={stopPurge}>
        {cancelling ? "Остановка…" : "Остановить"}
      </button>
    {:else}
      <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclose}>Закрыть</button>
      <button
        type="button"
        class="danger"
        disabled={selectedDialogs.length === 0 || scanning}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => (confirmPurge = true)}
      >
        Удалить мои сообщения
      </button>
    {/if}
  </div>
  </div>
</div>

{#if confirmPurge}
  <Confirm
    title="Удалить свои сообщения?"
    text={`Будут удалены ваши сообщения в выбранных чатах (${selectedDialogs.length}). Это действие нельзя отменить.`}
    confirmLabel="Удалить"
    onconfirm={startPurge}
    oncancel={() => (confirmPurge = false)}
  />
{/if}

{#if pendingDeleteDialog}
  <Confirm
    title={pendingDeleteDialog.kind === "group"
      ? "Покинуть группу?"
      : pendingDeleteDialog.kind === "channel"
        ? "Покинуть канал?"
        : "Удалить чат?"}
    text={`Чат «${dialogTitle(pendingDeleteDialog)}» будет удалён из списка.`}
    confirmLabel={pendingDeleteDialog.kind === "group" || pendingDeleteDialog.kind === "channel"
      ? "Покинуть"
      : "Удалить"}
    onconfirm={confirmDeleteChat}
    oncancel={() => (pendingDeleteDialog = null)}
  />
{/if}

<style>
  .cleaner-overlay {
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
  }

  .cleaner-modal {
    position: relative;
    z-index: 1;
    width: min(460px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .close-btn:hover:not(:disabled) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 10%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 76%, rgb(16 21 30 / 68%));
    border-color: rgb(255 255 255 / 16%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--text);
  }

  .cleaner-modal :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.close-btn):not(.chip):not(.pill)) {
    border-radius: var(--radius-control, 12px);
  }

  .search {
    height: 36px;
    padding: 0 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
  }

  .search:focus {
    border-color: var(--accent);
  }

  .dialog-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    max-height: 200px;
    overflow-y: auto;
    border: 1px solid rgb(255 255 255 / 11%);
    border-radius: 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
  }

  .dialog-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border: 1px solid transparent;
    border-radius: 10px;
    cursor: pointer;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    transition: background 140ms ease, border-color 140ms ease;
  }

  .dialog-row:hover {
    background: rgb(255 255 255 / 6%);
  }

  .dialog-row.checked {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(255 255 255 / 16%));
  }

  .row-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-count {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
  }

  .empty-note {
    margin: 0;
    padding: 16px;
    text-align: center;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .summary-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .small-btn {
    padding: 6px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .revoke-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .progress-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .progress-track {
    width: 100%;
    height: 6px;
    border-radius: var(--radius-pill);
    border: 0.5px solid rgb(255 255 255 / 12%);
    background: rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 24%);
    overflow: hidden;
  }

  .progress-fill {
    width: 100%;
    height: 100%;
    border-radius: var(--radius-pill);
    background: var(--accent);
    transform-origin: left;
    transition: transform 140ms ease-out;
  }

  .progress-text,
  .status-note {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .leave-bar {
    display: flex;
    justify-content: flex-start;
  }

  .danger-btn {
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--danger) 38%, rgb(255 255 255 / 12%));
  }

  .danger-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--danger) 20%, transparent);
  }

  :global(:root[data-theme="light"]) .close-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 86%);
    border-color: rgb(15 23 42 / 14%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 95%), 0 2px 6px rgb(15 23 42 / 8%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .search {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .dialog-list {
    background: linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .dialog-row:hover {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .dialog-row.checked {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    border-color: color-mix(in srgb, var(--accent) 46%, rgb(15 23 42 / 14%));
  }

  :global(:root[data-theme="light"]) .progress-track {
    border-color: rgb(15 23 42 / 10%);
    background: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .danger-btn {
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 10%, transparent);
    border-color: color-mix(in srgb, var(--danger) 34%, rgb(15 23 42 / 10%));
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  @media (prefers-reduced-motion: reduce) {
    .progress-fill {
      transition: none;
    }
  }
</style>
