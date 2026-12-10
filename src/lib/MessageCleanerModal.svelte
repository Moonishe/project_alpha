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
  import { squish } from "./liquidGlass";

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
  let runningSlot: string | undefined = undefined;
  let purgeGen = 0;
  let confirmPurge = $state(false);
  let pendingDeleteDialog = $state<Dialog | null>(null);
  let progress = $state<CleanerProgress | null>(null);
  let currentIndex = $state(0);
  let totalBatch = $state(0);
  let statusText = $state("");
  let errorText = $state("");
  const busy = $derived(running || scanning || deleting);

  // svelte-ignore state_referenced_locally
  let prevSlot = slot;
  $effect(() => {
    if (slot === prevSlot) return;
    const oldSlot = prevSlot;
    prevSlot = slot;
    if (running) {
      void cleanerCancel(runningSlot ?? oldSlot);
    }
    purgeGen += 1;
    running = false;
    cancelling = false;
    runningSlot = undefined;
    scanning = false;
    deleting = false;
    selectedIds = new Set();
    counts = {};
    statusText = "";
    errorText = "";
    confirmPurge = false;
    pendingDeleteDialog = null;
    progress = null;
  });

  const filteredDialogs = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return dialogs;
    return dialogs.filter((d) => dialogTitle(d).toLocaleLowerCase().includes(needle));
  });

  const selectedDialogs = $derived(dialogs.filter((d) => selectedIds.has(d.id)));
  const singleSelected = $derived(selectedDialogs.length === 1 ? selectedDialogs[0] : null);
  const canDeleteSingle = $derived(
    singleSelected ? canDeleteOrLeaveDialog(singleSelected, counts[singleSelected.id]) : false,
  );
  const hasChannelOrGroupSelected = $derived(
    selectedDialogs.some((d) => d.kind === "channel" || d.kind === "group"),
  );

  function canDeleteOrLeaveDialog(dialog: Dialog, ownCount: number | undefined): boolean {
    if (dialog.kind === "group" || dialog.kind === "channel") return true;
    if (dialog.kind === "saved") return false;
    return dialog.lastId <= 0 && !dialog.lastText.trim() && ownCount === 0;
  }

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
      if (running) void cleanerCancel(runningSlot ?? slot);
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
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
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
    if (busy || selectedDialogs.length === 0) return;
    const job = startAccountJob(slot ?? "");
    scanning = true;
    errorText = "";
    statusText = "";
    try {
      const updated = { ...counts };
      let sum = 0;
      for (const dialog of selectedDialogs) {
        const count = await cleanerCountOwn(dialog.id, slot);
        if (destroyed || !accountJobIsCurrent(job)) return;
        updated[dialog.id] = count;
        sum += count;
      }
      counts = updated;
      statusText = `Найдено своих сообщений: ${sum}.`;
    } catch (err) {
      if (destroyed || !accountJobIsCurrent(job)) return;
      errorText = describeError(err);
    } finally {
      if (destroyed || !accountJobIsCurrent(job)) return;
      scanning = false;
    }
  }

  async function startPurge() {
    confirmPurge = false;
    if (busy || selectedDialogs.length === 0) return;
    const runSlot = slot;
    const runGen = ++purgeGen;
    const job = startAccountJob(runSlot ?? "");
    running = true;
    runningSlot = runSlot;
    cancelling = false;
    errorText = "";
    statusText = "";
    const targets = [...selectedDialogs];
    totalBatch = targets.length;
    const deletedByChat = new Map<number, number>();
    const sumDeleted = () => [...deletedByChat.values()].reduce((a, b) => a + b, 0);
    let outcome: "running" | "done" | "cancelled" | "partial" = "running";
    const updateOutcomeStatus = () => {
      const sum = sumDeleted();
      if (outcome === "done") {
        statusText = `Готово. Удалено сообщений: ${sum}.`;
      } else if (outcome === "cancelled") {
        statusText = `Остановлено. Удалено сообщений: ${sum}.`;
      } else if (outcome === "partial" && sum > 0) {
        statusText = `Частично удалено сообщений: ${sum}.`;
      }
    };

    try {
      for (let i = 0; i < targets.length; i++) {
        if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
        currentIndex = i + 1;
        progress = null;
        const dialog = targets[i];
        let wasCancelled = false;
        await cleanerPurgeOwn(
          dialog.id,
          revoke,
          (p) => {
            if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
            progress = p;
            deletedByChat.set(p.peerId, Math.max(deletedByChat.get(p.peerId) ?? 0, p.deleted));
            if (p.deleted > 0) delete counts[p.peerId];
            if (p.cancelled) wasCancelled = true;
            if (p.error) errorText = p.error;
            if (outcome !== "running") updateOutcomeStatus();
          },
          runSlot,
        );
        if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
        if (wasCancelled || (cancelling && i < targets.length - 1)) {
          outcome = "cancelled";
          updateOutcomeStatus();
          return;
        }
      }
      outcome = "done";
      updateOutcomeStatus();
    } catch (err) {
      if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
      outcome = "partial";
      updateOutcomeStatus();
      errorText = describeError(err);
    } finally {
      if (!destroyed && runGen === purgeGen) {
        running = false;
        cancelling = false;
        runningSlot = undefined;
      }
    }
  }

  async function stopPurge() {
    if (!running || cancelling) return;
    cancelling = true;
    const cancelSlot = runningSlot ?? slot;
    const runGen = purgeGen;
    try {
      await cleanerCancel(cancelSlot);
    } catch (err) {
      if (!destroyed && runGen === purgeGen) {
        cancelling = false;
        errorText = describeError(err);
      }
    }
  }

  async function confirmDeleteChat() {
    const target = pendingDeleteDialog;
    pendingDeleteDialog = null;
    if (!target || busy || !canDeleteOrLeaveDialog(target, counts[target.id])) return;
    const delSlot = slot;
    if (!delSlot) {
      errorText = "Аккаунт не выбран.";
      return;
    }
    const job = startAccountJob(delSlot);
    const runGen = purgeGen;
    deleting = true;
    errorText = "";
    try {
      await api.deleteChat(target.id, delSlot);
      if (destroyed || runGen !== purgeGen || slot !== delSlot || !accountJobIsCurrent(job)) return;
      const next = new Set(selectedIds);
      next.delete(target.id);
      selectedIds = next;
      const { [target.id]: _, ...rest } = counts;
      counts = rest;
      statusText =
        target.kind === "group" || target.kind === "channel"
          ? `Вы покинули «${dialogTitle(target)}».`
          : `Чат «${dialogTitle(target)}» удалён.`;
      ondeleted?.(target.id);
    } catch (err) {
      if (!destroyed && runGen === purgeGen && slot === delSlot && accountJobIsCurrent(job)) {
        errorText = describeError(err);
      }
    } finally {
      if (!destroyed && runGen === purgeGen && slot === delSlot) deleting = false;
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="cleaner-overlay">
  <div class="backdrop" onclick={() => !busy && onclose()} role="presentation"></div>
  <div
    class="modal glass-panel-static cleaner-modal"
    role="dialog"
    aria-modal="true"
    aria-label="Очистка сообщений"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "cleaner", minWidth: 420, minHeight: 360 }}
  >
    <header class="modal-head">
      <h2>Очистка сообщений</h2>
      <button
        type="button"
        class="sheet-close-btn"
        disabled={busy}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={onclose}
        aria-label="Закрыть"
      >
        <Icon name="close" size={16} />
      </button>
    </header>

  <div class="cleaner-body">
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
          disabled={busy}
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
      disabled={busy || selectedDialogs.length === 0}
      use:squish={{ dragPull: true, scale: 0.94 }}
      onclick={scanSelected}
    >
      {scanning ? "Подсчёт…" : "Подсчитать свои"}
    </button>
  </div>

  <label class="revoke-row">
    <span class="revoke-copy">Удалить также у собеседника (если возможно)</span>
    <input type="checkbox" class="sr-only-input" bind:checked={revoke} disabled={running} />
    <span class="os-switch" class:on={revoke} aria-hidden="true"></span>
  </label>
  {#if !revoke && hasChannelOrGroupSelected}
    <p class="dim revoke-hint">В каналах и супергруппах сообщения можно удалить только для всех.</p>
  {/if}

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
    <p class="status-note" aria-live="polite">{statusText}</p>
  {/if}
  {#if errorText}
    <p class="error" role="alert">{errorText}</p>
  {/if}

  {#if singleSelected && canDeleteSingle}
    <div class="leave-bar">
      <button
        type="button"
        class="ghost small-btn danger-btn"
        disabled={busy}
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
  </div>

  <footer class="actions">
    {#if running}
      <button type="button" class="danger" disabled={cancelling} use:squish={{ dragPull: true, scale: 0.94 }} onclick={stopPurge}>
        {cancelling ? "Остановка…" : "Остановить"}
      </button>
    {:else}
      <button type="button" class="ghost" disabled={busy} use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclose}>Закрыть</button>
      <button
        type="button"
        class="danger"
        disabled={busy || selectedDialogs.length === 0}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => (confirmPurge = true)}
      >
        Удалить мои сообщения
      </button>
    {/if}
  </footer>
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
    text={pendingDeleteDialog.kind === "group" || pendingDeleteDialog.kind === "channel"
      ? `Вы покинете «${dialogTitle(pendingDeleteDialog)}», и чат будет удалён из списка.`
      : `Чат «${dialogTitle(pendingDeleteDialog)}» и его история будут удалены у вас. Это нельзя отменить.`}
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
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 0;
    padding: 0;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
  }

  .modal-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  .cleaner-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 20px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .cleaner-modal :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.sheet-close-btn):not(.chip):not(.pill)) {
    border-radius: var(--radius-control, 12px);
  }

  .cleaner-body > :not(.dialog-list) {
    flex: none;
  }

  .search {
    height: 36px;
    padding: 0 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    flex: 1 1 auto;
    min-height: 64px;
    max-height: 260px;
    overflow-y: auto;
    overscroll-behavior: contain;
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
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    cursor: pointer;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    transition: background 140ms ease, border-color 140ms ease;
    content-visibility: auto;
    contain-intrinsic-size: auto 42px;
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

  .dialog-row input[type="checkbox"] {
    flex: none;
    width: 16px;
    height: 16px;
    accent-color: var(--accent);
    cursor: pointer;
  }

  .revoke-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .revoke-copy {
    flex: 1;
    min-width: 0;
  }

  .revoke-row .os-switch {
    flex: none;
  }

  .revoke-hint {
    margin: -4px 0 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .progress-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .progress-track {
    width: 100%;
    height: 6px;
    border-radius: var(--radius-pill, 9999px);
    border: 0.5px solid rgb(255 255 255 / 12%);
    background: rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 24%);
    overflow: hidden;
  }

  .progress-fill {
    width: 100%;
    height: 100%;
    border-radius: var(--radius-pill, 9999px);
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
    flex: none;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    padding: 12px 20px 16px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 70%, transparent);
  }

  :global(:root[data-reduced-motion="true"]) .dialog-row,
  :global(:root[data-reduced-motion="true"]) .progress-fill {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .dialog-row,
    .progress-fill {
      transition: none;
    }
  }
</style>
