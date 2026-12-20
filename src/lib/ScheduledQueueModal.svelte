<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";

  export interface ScheduledMessageItem {
    id: number;
    peerId: number;
    date: number;
    text: string;
    kind: string;
    fileName: string | null;
  }

  let {
    slot,
    peerId,
    loadQueue,
    onsendnow,
    onreschedule,
    ondelete,
    onclose,
  }: {
    slot: string;
    peerId: number;
    loadQueue: () => Promise<ScheduledMessageItem[]>;
    onsendnow: (id: number) => Promise<void>;
    onreschedule: (id: number, scheduleDate: number) => Promise<ScheduledMessageItem>;
    ondelete: (id: number) => Promise<void>;
    onclose: () => void;
  } = $props();

  let dialogEl = $state<HTMLElement>();
  let bodyEl = $state<HTMLElement>();
  let invoker: HTMLElement | null = null;

  let items = $state<ScheduledMessageItem[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let actionError = $state<string | null>(null);
  let busyIds = $state<Set<number>>(new Set());
  let editingId = $state<number | null>(null);
  let editDateValue = $state("");
  let editError = $state<string | null>(null);
  let canScrollTop = $state(false);
  let canScrollBottom = $state(false);

  let loadSeq = 0;
  let lastScope = "";
  let destroyed = false;

  const sortedItems = $derived(
    [...items].sort((a, b) => (a.date - b.date) || (a.id - b.id)),
  );

  function portalToBody(node: HTMLElement): { destroy: () => void } {
    if (typeof document === "undefined") return { destroy() {} };
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentNode === document.body) {
          document.body.removeChild(node);
        }
      },
    };
  }

  function restoreInvoker() {
    if (invoker?.isConnected) {
      invoker.focus({ preventScroll: true });
    }
    invoker = null;
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      if (dialogEl && !overlayAboveDrawerOpen(dialogEl)) {
        dialogEl.focus({ preventScroll: true });
      }
      syncScroll();
    });
  });

  onDestroy(() => {
    destroyed = true;
    loadSeq += 1;
    restoreInvoker();
  });

  function syncScroll() {
    const el = bodyEl;
    if (!el) {
      canScrollTop = false;
      canScrollBottom = false;
      return;
    }
    canScrollTop = el.scrollTop > 2;
    canScrollBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
  }

  function scopeKey(): string {
    return `${slot}:${peerId}`;
  }

  function formatError(err: unknown, fallback: string): string {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    return fallback;
  }

  function formatDate(unixSeconds: number): string {
    if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
    try {
      return new Date(unixSeconds * 1000).toLocaleString("ru-RU", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  function toLocalInputValue(unixSeconds: number): string {
    const d = new Date(unixSeconds * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function setBusy(id: number, busy: boolean) {
    const next = new Set(busyIds);
    if (busy) next.add(id);
    else next.delete(id);
    busyIds = next;
  }

  async function refreshQueue() {
    const reqId = ++loadSeq;
    const reqScope = scopeKey();
    loading = true;
    loadError = null;
    actionError = null;
    editingId = null;
    editError = null;

    try {
      const list = await loadQueue();
      if (destroyed || reqId !== loadSeq || reqScope !== scopeKey()) return;
      items = list;
    } catch (err) {
      if (destroyed || reqId !== loadSeq || reqScope !== scopeKey()) return;
      loadError = formatError(err, "Не удалось загрузить отложенные сообщения.");
    } finally {
      if (!destroyed && reqId === loadSeq && reqScope === scopeKey()) {
        loading = false;
        void tick().then(syncScroll);
      }
    }
  }

  async function handleSendNow(id: number) {
    if (busyIds.has(id)) return;
    const reqScope = scopeKey();
    setBusy(id, true);
    actionError = null;

    try {
      await onsendnow(id);
      if (destroyed || reqScope !== scopeKey()) return;
      items = items.filter((item) => item.id !== id);
      if (editingId === id) editingId = null;
    } catch (err) {
      if (destroyed || reqScope !== scopeKey()) return;
      actionError = formatError(err, "Не удалось отправить сообщение сейчас.");
    } finally {
      if (!destroyed && reqScope === scopeKey()) {
        setBusy(id, false);
        void tick().then(syncScroll);
      }
    }
  }

  async function handleDelete(id: number) {
    if (busyIds.has(id)) return;
    const reqScope = scopeKey();
    setBusy(id, true);
    actionError = null;

    try {
      await ondelete(id);
      if (destroyed || reqScope !== scopeKey()) return;
      items = items.filter((item) => item.id !== id);
      if (editingId === id) editingId = null;
    } catch (err) {
      if (destroyed || reqScope !== scopeKey()) return;
      actionError = formatError(err, "Не удалось удалить отложенное сообщение.");
    } finally {
      if (!destroyed && reqScope === scopeKey()) {
        setBusy(id, false);
        void tick().then(syncScroll);
      }
    }
  }

  function startReschedule(item: ScheduledMessageItem) {
    editingId = item.id;
    editDateValue = toLocalInputValue(item.date);
    editError = null;
    actionError = null;
  }

  function cancelReschedule() {
    editingId = null;
    editError = null;
  }

  async function submitReschedule(id: number) {
    if (busyIds.has(id)) return;
    const parsedMs = Date.parse(editDateValue);
    if (!Number.isFinite(parsedMs)) {
      editError = "Укажите корректную дату и время.";
      return;
    }
    const targetUnix = Math.floor(parsedMs / 1000);
    const nowUnix = Math.floor(Date.now() / 1000);
    if (targetUnix <= nowUnix) {
      editError = "Нельзя перенести сообщение на прошедшее время.";
      return;
    }

    const reqScope = scopeKey();
    setBusy(id, true);
    editError = null;
    actionError = null;

    try {
      const updated = await onreschedule(id, targetUnix);
      if (destroyed || reqScope !== scopeKey()) return;
      items = items.map((item) => (item.id === id ? updated : item));
      editingId = null;
    } catch (err) {
      if (destroyed || reqScope !== scopeKey()) return;
      editError = formatError(err, "Не удалось перенести сообщение.");
    } finally {
      if (!destroyed && reqScope === scopeKey()) {
        setBusy(id, false);
        void tick().then(syncScroll);
      }
    }
  }

  $effect(() => {
    const scope = scopeKey();
    if (scope !== lastScope) {
      lastScope = scope;
      busyIds = new Set();
      void refreshQueue();
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (overlayAboveDrawerOpen(dialogEl)) return;
      event.preventDefault();
      event.stopPropagation();
      if (editingId !== null) {
        cancelReschedule();
        return;
      }
      onclose();
      return;
    }
    if (event.key === "Tab") {
      trapFocusInContainer(event, dialogEl);
    }
  }
</script>

<div
  class="sq-backdrop"
  use:portalToBody
  role="presentation"
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
>
  <div
    bind:this={dialogEl}
    class="modal scheduled-queue-modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby="sq-title"
    tabindex="-1"
    onkeydown={handleKeydown}
  >
    <header class="sq-head">
      <div class="sq-head-copy">
        <h2 id="sq-title">Отложенные сообщения</h2>
        <p class="sq-sub">
          {loading ? "Загрузка…" : `Всего в очереди: ${sortedItems.length}`}
        </p>
      </div>
      <button type="button" class="sq-close" aria-label="Закрыть отложенные сообщения" onclick={onclose}>×</button>
    </header>

    <div
      bind:this={bodyEl}
      class="sq-body"
      class:can-scroll-top={canScrollTop}
      class:can-scroll-bottom={canScrollBottom}
      onscroll={syncScroll}
    >
      {#if actionError}
        <div class="sq-banner-error" role="alert">{actionError}</div>
      {/if}

      {#if loading}
        <div class="sq-state" role="status">Загружаем очередь…</div>
      {:else if loadError}
        <div class="sq-state sq-error" role="alert">
          <p>{loadError}</p>
          <button type="button" class="sq-btn sq-btn-primary" onclick={refreshQueue}>Повторить</button>
        </div>
      {:else if sortedItems.length === 0}
        <div class="sq-state" role="status">Отложенных сообщений пока нет.</div>
      {:else}
        <ul class="sq-list">
          {#each sortedItems as item (item.id)}
            {@const isBusy = busyIds.has(item.id)}
            <li class="sq-card" data-scheduled-id={item.id}>
              <div class="sq-card-head">
                <span class="sq-date">{formatDate(item.date)}</span>
                <span class="sq-badge">{sanitizeDisplayLabel(item.kind) || "text"}</span>
              </div>

              {#if item.fileName}
                <p class="sq-file">{sanitizeDisplayLabel(item.fileName)}</p>
              {/if}

              {#if item.text}
                <p class="sq-text">{sanitizeDisplayLabel(item.text)}</p>
              {/if}

              {#if editingId === item.id}
                <div class="sq-editor">
                  <input
                    type="datetime-local"
                    class="sq-input"
                    aria-label="Новое время отправки"
                    bind:value={editDateValue}
                    disabled={isBusy}
                  />
                  {#if editError}
                    <p class="sq-edit-error" role="alert">{editError}</p>
                  {/if}
                  <div class="sq-actions">
                    <button
                      type="button"
                      class="sq-btn sq-btn-primary"
                      disabled={isBusy}
                      onclick={() => submitReschedule(item.id)}
                    >
                      {isBusy ? "Сохраняем…" : "Сохранить время"}
                    </button>
                    <button type="button" class="sq-btn" disabled={isBusy} onclick={cancelReschedule}>
                      Отмена
                    </button>
                  </div>
                </div>
              {:else}
                <div class="sq-actions">
                  <button
                    type="button"
                    class="sq-btn sq-btn-primary"
                    disabled={isBusy}
                    onclick={() => handleSendNow(item.id)}
                  >
                    Отправить сейчас
                  </button>
                  <button
                    type="button"
                    class="sq-btn"
                    disabled={isBusy}
                    onclick={() => startReschedule(item)}
                  >
                    Перенести
                  </button>
                  <button
                    type="button"
                    class="sq-btn sq-btn-danger"
                    disabled={isBusy}
                    onclick={() => handleDelete(item.id)}
                  >
                    Удалить
                  </button>
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </div>
</div>

<style>
  .sq-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgb(0 0 0 / 48%);
    pointer-events: auto;
  }

  .scheduled-queue-modal {
    display: flex;
    flex-direction: column;
    width: min(560px, 100%);
    max-height: min(660px, calc(100vh - 32px));
    background: var(--bg-raised);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 20px);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
    pointer-events: auto;
  }

  .sq-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid var(--border);
  }

  .sq-head-copy {
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
  }

  .sq-sub {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--text-dim);
  }

  .sq-close {
    flex: 0 0 auto;
    min-width: 32px;
    min-height: 32px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .sq-close:hover {
    background: var(--bg-hover);
  }

  .sq-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px 16px;
    scrollbar-width: thin;
  }

  .sq-body.can-scroll-top {
    box-shadow: inset 0 10px 10px -10px rgb(0 0 0 / 35%);
  }

  .sq-body.can-scroll-bottom {
    box-shadow: inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .sq-body.can-scroll-top.can-scroll-bottom {
    box-shadow:
      inset 0 10px 10px -10px rgb(0 0 0 / 35%),
      inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .sq-banner-error {
    margin-bottom: 10px;
    padding: 8px 12px;
    border: 1px solid var(--danger);
    border-radius: var(--radius-sm, 10px);
    font-size: 12px;
    color: var(--danger);
  }

  .sq-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .sq-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 14px);
    background: var(--bg-input);
  }

  .sq-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .sq-date {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
  }

  .sq-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-raised);
    color: var(--text-dim);
    font-size: 11px;
  }

  .sq-file {
    margin: 0;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }

  .sq-text {
    margin: 0;
    font-size: 13px;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .sq-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 4px;
  }

  .sq-input {
    width: 100%;
    min-width: 0;
    min-height: 34px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-raised);
    color: var(--text);
    font-size: 13px;
  }

  .sq-edit-error {
    margin: 0;
    font-size: 12px;
    color: var(--danger);
  }

  .sq-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 2px;
  }

  .sq-btn {
    min-height: 32px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-raised);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .sq-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .sq-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .sq-btn-primary {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  .sq-btn-danger {
    color: var(--danger);
    border-color: var(--danger);
  }

  .sq-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 28px 16px;
    text-align: center;
    font-size: 13px;
    color: var(--text-dim);
  }

  .sq-state p {
    margin: 0;
  }

  .sq-error {
    color: var(--danger);
  }

  button:focus-visible,
  input:focus-visible,
  .scheduled-queue-modal:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @media (max-width: 420px) {
    .sq-backdrop {
      padding: 8px;
    }

    .sq-head {
      padding: 12px 14px 10px;
    }

    .sq-body {
      padding: 10px 12px 12px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .sq-close,
    .sq-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .scheduled-queue-modal,
    .sq-card,
    .sq-badge,
    .sq-input,
    .sq-btn,
    .sq-close {
      border-color: ButtonText;
    }

    .sq-btn-primary {
      background: Highlight;
      color: HighlightText;
      border-color: Highlight;
    }

    button:focus-visible,
    input:focus-visible,
    .scheduled-queue-modal:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
