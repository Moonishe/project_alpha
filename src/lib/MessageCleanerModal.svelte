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
    getCurrentAccountSlot,
    type AccountJob,
    type CleanerProgress,
    type Dialog,
  } from "./ipc";
  import Avatar from "./Avatar.svelte";
  import Confirm from "./Confirm.svelte";
  import VirtualList from "./VirtualList.svelte";
  import { focusVirtualRow } from "./focusVirtualRow";
  import { settings } from "./settings.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let {
    dialogs,
    initialPeerId = null,
    onlyPeerId = null,
    slot = getCurrentAccountSlot(),
    onclose,
    ondeleted,
  }: {
    dialogs: Dialog[];
    initialPeerId?: number | null;
    onlyPeerId?: number | null;
    slot?: string;
    onclose: () => void;
    ondeleted?: (peerId: number) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;

  let query = $state("");
  let dialogSearch = $state<HTMLInputElement>();
  let dialogList = $state<HTMLDivElement>();
  let feedback = $state<HTMLDivElement>();
  const rowHeight = $derived(Math.max(48, Math.ceil(22 * settings.textScalePct / 100) + 16));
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
  // Capture the identity before opening a destructive confirmation. Returning
  // to the same slot after a failed switch still invalidates the old prompt.
  let confirmPurge = $state.raw<{
    job: AccountJob;
    peers: Map<number, Dialog["kind"]>;
    text: string;
    revoke: boolean;
  } | null>(null);
  let pendingDelete = $state.raw<{ job: AccountJob; dialog: Dialog } | null>(null);
  let stopRequested = false;
  let progress = $state<CleanerProgress | null>(null);
  let currentIndex = $state(0);
  let totalBatch = $state(0);
  let statusText = $state("");
  let errorText = $state("");
  const busy = $derived(running || scanning || deleting);
  const availableDialogs = $derived(onlyPeerId === null ? dialogs : dialogs.filter((dialog) => dialog.id === onlyPeerId));

  // svelte-ignore state_referenced_locally
  let prevSlot = slot;
  $effect(() => {
    if (slot === prevSlot) return;
    const oldSlot = prevSlot;
    prevSlot = slot;
    if (running) {
      void cleanerCancel(runningSlot ?? oldSlot).catch(() => {});
    }
    purgeGen += 1;
    running = false;
    cancelling = false;
    runningSlot = undefined;
    scanning = false;
    deleting = false;
    query = "";
    selectedIds = new Set();
    counts = {};
    statusText = "";
    errorText = "";
    confirmPurge = null;
    pendingDelete = null;
    progress = null;
  });

  $effect(() => {
    if (!masked) return;
    confirmPurge = null;
    pendingDelete = null;
  });

  const filteredDialogs = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return availableDialogs;
    return availableDialogs.filter((d) => dialogTitle(d).toLocaleLowerCase().includes(needle));
  });

  const peers = $derived(new Map(availableDialogs.map(d => [d.id, d.kind])));
  const selectedDialogs = $derived(availableDialogs.filter((d) => selectedIds.has(d.id)));
  $effect(() => {
    if (busy || selectedIds.size === selectedDialogs.length) return;
    if (statusText.startsWith("Найдено")) statusText = "";
    // A removed chat must not regain its checkmark or an old count on reappearance.
    for (const id of selectedIds) if (!peers.has(id)) delete counts[id];
    selectedIds = new Set(selectedDialogs.map(d => d.id));
  });
  $effect(() => {
    if (feedback && (errorText || statusText || running)) feedback.scrollIntoView?.({ block: "nearest" });
  });
  const singleSelected = $derived(selectedDialogs.length === 1 ? selectedDialogs[0] : null);
  const canDeleteSingle = $derived(
    singleSelected ? canDeleteOrLeaveDialog(singleSelected, counts[singleSelected.id]) : false,
  );
  function requiresRevokeForAll(dialog: Dialog): boolean {
    return dialog.kind === "channel" || (dialog.kind === "group" && dialog.id <= -1_000_000_000_001);
  }
  const hasChannelOrGroupSelected = $derived(
    selectedDialogs.some((d) => d.kind === "channel" || d.kind === "group"),
  );
  const unsupportedLocalDialogs = $derived(selectedDialogs.filter(requiresRevokeForAll));
  const localOnlyBlocked = $derived(!revoke && unsupportedLocalDialogs.length > 0);

  function removeIncompatibleLocalPeers() {
    if (busy || masked || unsupportedLocalDialogs.length === 0) return;
    purgeGen++;
    clearFeedback();
    const blockedIds = new Set(unsupportedLocalDialogs.map((d) => d.id));
    selectedIds = new Set([...selectedIds].filter((id) => !blockedIds.has(id)));
  }

  function canDeleteOrLeaveDialog(dialog: Dialog, ownCount: number | undefined): boolean {
    if (dialog.kind === "group" || dialog.kind === "channel") return true;
    if (dialog.kind === "saved") return false;
    return dialog.lastId <= 0 && !dialog.lastText.trim() && ownCount === 0;
  }

  const progressRatio = $derived.by(() => {
    if (!totalBatch || !currentIndex) return 0;
    const fraction = progress?.done ? 1 : progress && progress.total > 0
      ? Math.max(0, Math.min(1, progress.scanned / progress.total)) : 0;
    return (currentIndex - 1 + fraction) / totalBatch;
  });

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!overlayAboveDrawerOpen(box)) box?.focus({ preventScroll: true });
    return () => {
      destroyed = true;
      if (running) void cleanerCancel(runningSlot ?? slot).catch(() => {});
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) {
        if (!invoker.closest("[inert], [hidden]") && !overlayAboveDrawerOpen(box)) {
          invoker.focus({ preventScroll: true });
        }
      }
    };
  });

  function navigateRows(event: KeyboardEvent) {
    if (busy || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>(".dialog-row");
    const fromSearch = target === dialogSearch && event.key === "ArrowDown";
    const viewport = dialogList?.querySelector<HTMLElement>(".viewport");
    if (!viewport || (!fromSearch && !viewport.contains(row))) return;
    const current = fromSearch ? -1 : filteredDialogs.findIndex(d => d.id === Number(row?.dataset.dialogId));
    if (!fromSearch && current < 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const page = Math.max(1, Math.floor(viewport.clientHeight / rowHeight));
    const last = filteredDialogs.length - 1;
    let next: number;
    switch (event.key) {
      case "Home": next = 0; break;
      case "End": next = last; break;
      case "PageUp": next = Math.max(0, current - page); break;
      case "PageDown": next = Math.min(last, current + page); break;
      default: next = current + (event.key === "ArrowDown" ? 1 : -1);
    }
    if (next < 0) { dialogSearch?.focus(); return; }
    const dialog = filteredDialogs[next];
    if (!dialog) return;
    focusVirtualRow(viewport, `.dialog-row[data-dialog-id="${dialog.id}"] input`,
      next, rowHeight, next > current && !fromSearch ? "end" : "start");
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (!/^(Escape|Tab|ArrowDown|ArrowUp|Home|End|PageUp|PageDown)$/.test(event.key)) return;
    if (confirmPurge || pendingDelete || box?.closest("[inert]") || overlayAboveDrawerOpen(box)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (event.repeat) return;
      event.stopImmediatePropagation();
      if (scanning) stopScan();
      else if (!busy) onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    } else {
      navigateRows(event);
    }
  }

  function clearFeedback() {
    progress = null;
    statusText = "";
    errorText = "";
  }

  function togglePeer(peerId: number) {
    if (busy || masked || (onlyPeerId !== null && peerId !== onlyPeerId)) return;
    purgeGen++;
    clearFeedback();
    const next = new Set(selectedIds);
    if (next.has(peerId)) next.delete(peerId);
    else next.add(peerId);
    selectedIds = next;
  }

  function stopScan() {
    // cleaner_cancel only applies to deletions. Ignore this count and skip the queue.
    if (!scanning) return;
    purgeGen++;
    scanning = false;
    statusText = "Подсчёт остановлен.";
  }

  async function scanSelected() {
    if (busy || masked || selectedDialogs.length === 0) return;
    const scanSlot = slot;
    const scanGen = ++purgeGen;
    const job = startAccountJob(scanSlot);
    const live = () =>
      !destroyed && scanGen === purgeGen && slot === scanSlot && accountJobIsCurrent(job);
    if (!live()) {
      errorText = "Дождитесь загрузки аккаунта и повторите подсчёт.";
      return;
    }
    scanning = true;
    clearFeedback();
    const targets = selectedDialogs.map(({ id, kind }) => ({ id, kind }));
    for (const { id } of targets) delete counts[id];
    try {
      const updated = { ...counts };
      let sum = 0;
      for (const dialog of targets) {
        if (peers.get(dialog.id) !== dialog.kind) {
          errorText = "Выбор чатов изменился. Повторите подсчёт.";
          return;
        }
        const count = await cleanerCountOwn(dialog.id, scanSlot);
        if (!live()) return;
        updated[dialog.id] = count;
        sum += count;
      }
      if (targets.some(d => peers.get(d.id) !== d.kind)) {
        errorText = "Выбор чатов изменился. Повторите подсчёт.";
        return;
      }
      counts = updated;
      statusText = `Найдено своих сообщений: ${sum}.`;
    } catch (err) {
      if (!live()) return;
      errorText = describeError(err);
    } finally {
      if (!destroyed && scanGen === purgeGen && slot === scanSlot) scanning = false;
    }
  }

  function requestPurge() {
    if (busy || masked || !selectedDialogs.length) return;
    if (localOnlyBlocked) {
      errorText = "В каналах и супергруппах сообщения нельзя удалить только у себя. Включите удаление для всех или уберите их из выбора.";
      return;
    }
    const titles = selectedDialogs.slice(0, 3).map(d => "«" + dialogTitle(d) + "»").join(", ");
    const extra = selectedDialogs.length > 3 ? " и ещё " + (selectedDialogs.length - 3) : "";
    const scope = revoke
      ? unsupportedLocalDialogs.length > 0 && unsupportedLocalDialogs.length < selectedDialogs.length
        ? "у вас и у собеседников (в каналах и супергруппах — для всех)"
        : unsupportedLocalDialogs.length === selectedDialogs.length
          ? "для всех участников"
          : "у вас и, где возможно, у собеседников"
      : "только у вас";
    confirmPurge = {
      job: startAccountJob(slot),
      peers: new Map(selectedDialogs.map(d => [d.id, d.kind])),
      text: `Ваши сообщения будут удалены ${scope}. Отменить удаление нельзя. Выбрано чатов — ${selectedDialogs.length}. ${titles}${extra}.`,
      revoke,
    };
  }

  async function startPurge() {
    const confirmation = confirmPurge;
    confirmPurge = null;
    if (masked || !confirmation || busy) return;
    const { job, peers: confirmed } = confirmation;
    const runSlot = job.slot;
    if (slot !== runSlot || !accountJobIsCurrent(job)) {
      errorText = "Аккаунт изменился. Подтвердите удаление заново.";
      return;
    }
    if (!confirmed.size || confirmed.size !== selectedDialogs.length ||
        selectedDialogs.some(d => confirmed.get(d.id) !== d.kind) ||
        confirmation.revoke !== revoke) {
      errorText = "Выбор изменился. Проверьте чаты и подтвердите удаление заново.";
      return;
    }
    if (!confirmation.revoke && selectedDialogs.some(requiresRevokeForAll)) {
      errorText = "В каналах и супергруппах сообщения нельзя удалить только у себя. Включите удаление для всех или уберите их из выбора.";
      return;
    }
    const runGen = ++purgeGen;
    running = true;
    runningSlot = runSlot;
    stopRequested = false;
    cancelling = false;
    clearFeedback();
    const targets = selectedDialogs.map(({ id, kind }) => ({ id, kind }));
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
        const dialog = targets[i];
        if (peers.get(dialog.id) !== dialog.kind) {
          outcome = "partial";
          updateOutcomeStatus();
          errorText = "Выбор чатов изменился. Проверьте список перед продолжением.";
          return;
        }
        currentIndex = i + 1;
        progress = null;
        let peerError = false;
        let wasCancelled = false;
        await cleanerPurgeOwn(
          dialog.id,
          confirmation.revoke,
          (p) => {
            if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
            if (p.peerId !== dialog.id) return;
            if (i + 1 === currentIndex) progress = p;
            deletedByChat.set(p.peerId, Math.max(deletedByChat.get(p.peerId) ?? 0, p.deleted));
            if (p.deleted > 0) delete counts[p.peerId];
            if (p.cancelled) wasCancelled = true;
            if (p.error) {
              peerError = true;
              if (outcome === "running") errorText = p.error;
            }
            if (outcome !== "running") updateOutcomeStatus();
          },
          runSlot,
        );
        if (destroyed || runGen !== purgeGen || !accountJobIsCurrent(job)) return;
        if (peerError) {
          outcome = "partial";
          updateOutcomeStatus();
          return;
        }
        if (wasCancelled || (stopRequested && i < targets.length - 1)) {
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
    // A rejected cancel may let the current peer finish. Never start another.
    stopRequested = true;
    cancelling = true;
    const cancelSlot = runningSlot ?? slot;
    const runGen = purgeGen;
    try {
      await cleanerCancel(cancelSlot);
    } catch (err) {
      if (!destroyed && running && runGen === purgeGen) {
        cancelling = false;
        errorText = describeError(err);
      }
    }
  }

  async function confirmDeleteChat() {
    const confirmation = pendingDelete;
    pendingDelete = null;
    if (masked || !confirmation || busy) return;
    const { job, dialog } = confirmation;
    const delSlot = job.slot;
    if (slot !== delSlot || !accountJobIsCurrent(job)) {
      errorText = "Аккаунт изменился. Подтвердите действие заново.";
      return;
    }
    // A live message can replace the empty row while the prompt is open.
    const target = singleSelected;
    if (!target || target.id !== dialog.id || target.kind !== dialog.kind || !canDeleteSingle) {
      errorText = "Чат изменился. Проверьте его перед удалением.";
      return;
    }
    const runGen = ++purgeGen;
    deleting = true;
    clearFeedback();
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
  {#if masked}
    <p class="dim">Список чатов скрыт в режиме стримера</p>
  {:else}
  <input
    class="search"
    type="search"
    bind:this={dialogSearch}
    bind:value={query}
    oninput={() => {
      const viewport = dialogList?.querySelector<HTMLElement>(".viewport");
      if (viewport) viewport.scrollTop = 0;
    }}
    placeholder="Поиск чата…"
    aria-label="Поиск чата"
    spellcheck="false"
    disabled={busy}
  />

  <div class="dialog-list" role="group" aria-label="Выбор чатов" bind:this={dialogList}
    style:height="{Math.min(260, Math.max(64, filteredDialogs.length * rowHeight + 10))}px">
    {#if filteredDialogs.length}
      <VirtualList items={filteredDialogs} {rowHeight} key={(dialog) => dialog.id}>
        {#snippet row(dialog)}
          {@const checked = selectedIds.has(dialog.id)}
          {@const title = dialogTitle(dialog)}
          <label class="dialog-row" data-dialog-id={dialog.id} class:checked {title}>
            <input type="checkbox" {checked} disabled={busy || onlyPeerId !== null} onchange={() => togglePeer(dialog.id)} />
            <Avatar peerId={dialog.id} photoId={dialog.photoId} {title} {slot}
              saved={dialog.kind === "saved"} size={32} />
            <span class="row-title">{title}</span>
            {#if counts[dialog.id] !== undefined}
              <span class="dim row-count">{counts[dialog.id]}</span>
            {/if}
          </label>
        {/snippet}
      </VirtualList>
    {:else}
      <p class="dim empty-note">Чаты не найдены</p>
    {/if}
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
    <input type="checkbox" class="sr-only-input" bind:checked={revoke} disabled={busy} />
    <span class="os-switch" class:on={revoke} aria-hidden="true"></span>
  </label>
  {#if localOnlyBlocked}
    <div class="revoke-blocked" role="alert">
      <p class="revoke-hint error">
        В каналах и супергруппах сообщения можно удалить только для всех. Включите удаление у собеседника или уберите несовместимые чаты из выбора ({unsupportedLocalDialogs.length}).
      </p>
      <div class="revoke-blocked-actions">
        <button type="button" class="ghost small-btn" disabled={busy} onclick={() => { revoke = true; clearFeedback(); }}>
          Включить для всех
        </button>
        {#if unsupportedLocalDialogs.length < selectedDialogs.length}
          <button type="button" class="ghost small-btn" disabled={busy} onclick={removeIncompatibleLocalPeers}>
            Убрать каналы ({unsupportedLocalDialogs.length})
          </button>
        {/if}
      </div>
    </div>
  {:else if !revoke && hasChannelOrGroupSelected}
    <p class="dim revoke-hint">В каналах и супергруппах сообщения можно удалить только для всех.</p>
  {/if}

  {/if}
  {#if !masked && (statusText || errorText || running || progress)}
    <div class="feedback" bind:this={feedback}>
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
    </div>
  {/if}

  {#if !masked && singleSelected && canDeleteSingle}
    <div class="leave-bar">
      <button
        type="button"
        class="ghost small-btn danger-btn"
        disabled={busy}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => {
          if (singleSelected) pendingDelete = { job: startAccountJob(slot), dialog: singleSelected };
        }}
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
    {#if scanning}
      <button type="button" class="ghost" onclick={stopScan}>Остановить подсчёт</button>
    {:else if running}
      <button type="button" class="danger" disabled={cancelling} use:squish={{ dragPull: true, scale: 0.94 }} onclick={stopPurge}>
        {cancelling ? "Остановка…" : "Остановить"}
      </button>
    {:else}
      <button type="button" class="ghost" disabled={busy} use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclose}>Закрыть</button>
      {#if !masked}
      <button
        type="button"
        class="danger"
        disabled={busy || selectedDialogs.length === 0 || localOnlyBlocked}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={requestPurge}
      >
        Удалить мои сообщения
      </button>
      {/if}
    {/if}
  </footer>
  </div>
</div>

{#if confirmPurge}
  <Confirm
    title="Удалить свои сообщения?"
    text={confirmPurge.text}
    confirmLabel="Удалить"
    onconfirm={startPurge}
    oncancel={() => (confirmPurge = null)}
  />
{/if}

{#if pendingDelete}
  {@const pendingDeleteDialog = pendingDelete.dialog}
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
    oncancel={() => (pendingDelete = null)}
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
    container: cleaner / inline-size;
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
    height: max(36px, 1.8em);
    min-width: 0;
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
    min-height: max(64px, 3.4em);
    max-height: 260px;
    overflow: hidden;
    border: 1px solid rgb(255 255 255 / 11%);
    border-radius: 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
  }

  .dialog-list :global(.viewport) {
    overscroll-behavior-y: auto;
  }
  .dialog-row {
    display: flex;
    height: 100%;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    cursor: pointer;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    transition: background 140ms ease, border-color 140ms ease;
    min-width: 0;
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
    padding: 6px 8px;
    text-align: center;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .summary-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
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

  .revoke-blocked {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 9px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid color-mix(in srgb, var(--danger) 44%, var(--contour-edge));
    background: color-mix(in srgb, var(--danger) 10%, var(--bg-input));
  }

  .revoke-blocked .revoke-hint {
    margin: 0;
    color: var(--danger);
  }

  .revoke-blocked-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .feedback {
    display: grid;
    gap: 8px;
    overflow-wrap: anywhere;
  }
  .feedback .error {
    margin: 0;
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

  .revoke-row:has(:focus-visible) {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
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

  .actions button {
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.2;
  }
  @container cleaner (max-width: 26em) {
    .modal-head, .cleaner-body, .actions { padding: 10px 12px; }
    h2 { font-size: var(--fs-md); line-height: 1.2; }
    .actions button { flex: 1; font-size: var(--fs-xs); padding: 10px 8px; }
    .actions button.ghost:has(+ button) { display: none; }
    .dialog-row { gap: 7px; padding: 4px 6px; }
    .summary-bar :is(button, span) { font-size: var(--fs-xs); }
    .revoke-row { padding: 7px 9px; }
    .cleaner-body { gap: 9px; }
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
