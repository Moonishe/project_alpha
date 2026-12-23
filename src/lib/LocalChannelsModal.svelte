<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { screenMask } from "./streamer";
  import { api, describeError, formatCount, formatDay, formatTime, type LocalChannelRow } from "./ipc";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

  let {
    open,
    accountSlot,
    sharedRows,
    getLocalListRevision,
    onopenchannel,
    onchanged,
    onremoved,
    oninvalidated,
    onclose,
  }: {
    open: boolean;
    accountSlot: string | number;
    sharedRows?: LocalChannelRow[];
    getLocalListRevision?: () => number;
    onopenchannel: (peerId: number, channel: LocalChannelRow) => void;
    onchanged?: (channels: LocalChannelRow[]) => void;
    onremoved?: (channel: LocalChannelRow) => void;
    oninvalidated?: () => void;
    onclose: () => void;
  } = $props();

  const idPrefix = $props.id();
  const mask = screenMask();
  const masked = $derived(mask.enabled());
  let standaloneRows = $state.raw<LocalChannelRow[]>([]);
  let removingPeer = $state<number | null>(null);
  let listError = $state("");
  let loading = $state(false);
  let refreshing = $state(false);
  let adding = $state(false);
  let input = $state("");
  let errorText = $state("");
  let noticeText = $state("");

  const busy = $derived(adding || refreshing || removingPeer !== null);
  const slotKey = $derived(String(accountSlot));
  let alive = true;
  let loadSeq = 0;
  let opSeq = 0;
  let visit = 0;
  let loadedForSlot = $state("");
  // Once loaded, follow changes made in either chat pane while the panel is open.
  const channels = $derived(loadedForSlot === slotKey ? sharedRows ?? standaloneRows : []);
  onDestroy(() => {
    alive = false;
    restoreFocus();
  });

  function errorMessage(err: unknown) {
    return err instanceof Error ? err.message : describeError(err);
  }

  $effect(() => {
    void slotKey;
    ++visit;
  });

  // A close/reopen or A → B → A switch starts a new visit.
  $effect(() => {
    void slotKey;
    void open;
    ++opSeq;
    ++loadSeq;
    adding = false;
    refreshing = false;
    removingPeer = null;
    loading = false;
    input = "";
    standaloneRows = [];
    loadedForSlot = "";
    errorText = listError = noticeText = "";
  });

  async function loadChannels(): Promise<void> {
    const reqSlot = slotKey;
    const seq = ++loadSeq;
    const revision = getLocalListRevision?.();
    loading = true;
    listError = "";
    try {
      const list = await api.listLocalChannels(reqSlot);
      if (!alive || slotKey !== reqSlot || seq !== loadSeq) return;
      // A competing update may precede or follow a write from this panel.
      // Re-read the store instead of publishing a snapshot of uncertain age.
      if (revision !== getLocalListRevision?.()) return loadChannels();
      if (!Array.isArray(list)) throw new Error("Не удалось загрузить локальные каналы");
      if (!sharedRows) standaloneRows = list;
      loadedForSlot = reqSlot;
      onchanged?.(list);
    } catch (err) {
      if (!alive || slotKey !== reqSlot || seq !== loadSeq) return;
      listError = errorMessage(err);
    } finally {
      if (alive && slotKey === reqSlot && seq === loadSeq) loading = false;
    }
  }

  // A successful write can outlive its panel. Refresh the current snapshot
  // without replaying the previous panel's notice or clearing a new draft.
  async function refreshAfterWrite(slot: string, account: number) {
    if (!alive || slot !== slotKey || account !== visit) return;
    if (open) await loadChannels();
    if (alive && !open && slot === slotKey && account === visit) oninvalidated?.();
  }

  let panelEl = $state<HTMLDivElement>();
  let invokerEl: HTMLElement | null = null;
  let wasOpen = false;

  function restoreFocus() {
    const ret = invokerEl;
    invokerEl = null;
    if (ret?.isConnected) void tick().then(() => {
      if (document.activeElement === document.body && ret.isConnected) ret.focus();
    });
  }

  $effect(() => {
    if (open) {
      if (!wasOpen) {
        wasOpen = true;
        invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        void tick().then(() => {
          if (alive && open && panelEl && !panelEl.contains(document.activeElement) && !overlayAboveDrawerOpen(panelEl.parentElement)) {
            panelEl.focus();
          }
        });
      }
      void loadChannels();
    } else if (wasOpen) {
      wasOpen = false;
      restoreFocus();
    }
  });

  async function handleAdd(event: Event) {
    event.preventDefault();
    const raw = input.trim();
    if (!open || masked || !raw || busy) return;
    const reqSlot = slotKey;
    const op = ++opSeq;
    const account = visit;
    adding = true;
    errorText = "";
    noticeText = "";
    try {
      await api.addLocalChannel(raw, reqSlot);
      if (alive && slotKey === reqSlot && op === opSeq) input = "";
      await refreshAfterWrite(reqSlot, account);
    } catch (err) {
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      errorText = errorMessage(err);
    } finally {
      if (alive && op === opSeq) adding = false;
    }
  }

  async function handleRefresh() {
    if (!open || masked || busy) return;
    const reqSlot = slotKey;
    const op = ++opSeq;
    const account = visit;
    refreshing = true;
    errorText = "";
    noticeText = "";
    try {
      const res = await api.refreshLocalChannels(reqSlot);
      if (alive && slotKey === reqSlot && op === opSeq) {
        if (res.floodWaitSec !== null) {
          noticeText = `Обновлено каналов — ${res.refreshed}. Повторите через ${res.floodWaitSec} с.`;
        } else {
          noticeText = `Обновлено каналов — ${res.refreshed}. Новых постов — ${res.newMessages}.`;
        }
      }
      await refreshAfterWrite(reqSlot, account);
    } catch (err) {
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      errorText = errorMessage(err);
    } finally {
      if (alive && op === opSeq) refreshing = false;
    }
  }

  function handleOpen(ch: LocalChannelRow) {
    if (!open || loadedForSlot !== slotKey || removingPeer === ch.peerId) return;
    // Only the visible history can acknowledge a local read.
    onopenchannel(ch.peerId, ch);
  }

  async function handleRemove(channel: LocalChannelRow) {
    const { peerId, subscriptionId } = channel;
    const reqSlot = slotKey;
    if (!open || masked || busy || loadedForSlot !== reqSlot) return;
    const op = ++opSeq;
    const account = visit;
    removingPeer = peerId;
    errorText = noticeText = "";
    try {
      const removed = await api.removeLocalChannel(peerId, subscriptionId, reqSlot);
      if (removed && alive && slotKey === reqSlot && op === opSeq) {
        if (!sharedRows) standaloneRows = channels.filter((ch) => ch.peerId !== peerId || ch.subscriptionId !== subscriptionId);
        // Main may already hold a newer list. Only report the exact removal.
        onremoved?.(channel);
      }
      await refreshAfterWrite(reqSlot, account);
    } catch (err) {
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      errorText = errorMessage(err);
    } finally {
      if (alive && op === opSeq) removingPeer = null;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (!open || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      (event.key !== "Escape" && event.key !== "Tab") || panelEl?.closest("[inert]") ||
      overlayAboveDrawerOpen(panelEl?.parentElement)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panelEl);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#if open}
  <div class="local-modal">
    <div class="backdrop" onclick={onclose} role="presentation"></div>
    <div
      class="panel glass-panel-static"
      role="dialog"
      aria-modal="true"
      aria-label="Локальные каналы"
      tabindex="-1"
      bind:this={panelEl}
      use:floatingWindow={{ key: "local-channels", minWidth: 400, minHeight: 320 }}
    >
      <header class="head">
        <div class="title-wrap">
          <h2>Локальные каналы</h2>
          {#if channels.length > 30}
            <span class="warn-badge" title="Большое число каналов замедляет фоновое обновление">
              Всего {formatCount(channels.length)}
            </span>
          {/if}
        </div>
        <div class="head-actions">
          {#if !masked}
            <button
              type="button"
              class="ghost refresh-btn"
              aria-label={refreshing ? "Обновление…" : "Обновить сейчас"}
              title="Обновить сейчас"
              use:squish={{ dragPull: true, scale: 0.94 }}
              onclick={handleRefresh}
              disabled={busy}
            >
              <Icon name="refresh" size={17} />
              <span>{refreshing ? "Обновление…" : "Обновить сейчас"}</span>
            </button>
          {/if}
          <button
            type="button"
            class="sheet-close-btn"
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={onclose}
            aria-label="Закрыть"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>

      {#if !masked}
        <form class="add-form" onsubmit={handleAdd}>
          <input
            type="text"
            bind:value={input}
            aria-label="Имя или ссылка на канал"
            placeholder="@имя или ссылка"
            disabled={adding}
          />
          <button
            type="submit"
            class="primary"
            use:squish={{ dragPull: true, scale: 0.94 }}
            aria-label="Добавить канал"
            title="Добавить канал"
            disabled={busy || !input.trim()}
          >
            <Icon name="plus" size={18} />
            <span>{adding ? "…" : "Добавить"}</span>
          </button>
        </form>
      {/if}

      {#if listError || (errorText && !masked)}
        <div class="error" role="alert">
          {masked ? "Не удалось загрузить каналы" : listError || errorText}
          {#if listError}
            <button type="button" class="ghost" onclick={() => void loadChannels()}>Повторить</button>
          {/if}
        </div>
      {:else if noticeText && !masked}
        <div class="notice" role="status">{noticeText}</div>
      {/if}

      <div class="list">
        <span class="loading-a11y-status" role="status" aria-live="polite" aria-atomic="true">
          {loading && channels.length === 0 ? "Загрузка…" : ""}
        </span>
        {#if loading && channels.length === 0}
          <div class="empty" aria-hidden="true">Загрузка…</div>
        {:else if channels.length === 0 && !listError}
          <div class="empty">
            {masked ? "Нет локальных каналов" : "Добавьте публичный канал по @username. Его посты будут обновляться локально без подписки."}
          </div>
        {:else}
          {#each channels as ch, index (ch.peerId)}
            <div class="row">
              <button type="button" class="row-main" use:squish={{ dragPull: true, scale: 0.94 }} disabled={removingPeer === ch.peerId} onclick={() => handleOpen(ch)}>
                <div class="row-top">
                  <span id={`${idPrefix}-title-${index}`} class="row-title" title={masked ? undefined : ch.title}>{masked ? mask.label(ch.peerId) : ch.title || `@${ch.username}`}</span>
                  {#if !masked && ch.lastDate > 0}
                    <span class="row-date">{formatDay(ch.lastDate)} {formatTime(ch.lastDate)}</span>
                  {/if}
                </div>
                <div class="row-sub">
                  <span class="row-preview">{masked ? "Содержимое скрыто" : ch.lastText || `@${ch.username}`}</span>
                  {#if ch.unreadCount > 0}
                    <span class="unread-badge">{formatCount(ch.unreadCount)}</span>
                  {/if}
                </div>
              </button>
              {#if !masked}
                <button
                  type="button"
                  class="del-btn"
                  use:squish={{ dragPull: true, scale: 0.94 }}
                  disabled={busy}
                  onclick={() => void handleRemove(ch)}
                  aria-label="Удалить канал"
                  aria-describedby={`${idPrefix}-title-${index}`}
                  title="Удалить из локальных каналов"
                >
                  <Icon name="close" size={14} />
                </button>
              {/if}
            </div>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .loading-a11y-status {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }

  .local-modal {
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

  .panel {
    position: relative;
    width: min(540px, 100%);
    container: local-channels / inline-size;
    max-height: calc(100dvh - 32px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px;
    border-radius: var(--radius-sheet, 22px);
    overflow: hidden;
  }

  .head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .title-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  h2 {
    margin: 0;
    line-height: 1.15;
    overflow-wrap: anywhere;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .warn-badge {
    white-space: nowrap;
    padding: 2px 8px;
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--warning-bg, #f59e0b) 72%, transparent);
    border: 1px solid color-mix(in srgb, var(--warning-border, #f59e0b) 76%, rgb(255 255 255 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 14%);
    color: var(--warning-fg, #fbbf24);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .refresh-btn,
  .add-form button {
    min-width: 36px;
    min-height: 36px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: var(--fs-sm);
  }
  .refresh-btn {
    padding: 6px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }

  .panel :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.sheet-close-btn):not(.chip):not(.pill):not(.del-btn)) {
    border-radius: var(--radius-control, 12px);
  }

  .add-form {
    flex: none;
    display: flex;
    gap: 8px;
  }

  .add-form input {
    text-overflow: ellipsis;
    flex: 1;
    min-width: 0;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(var(--glass-rgb, 16 22 34) / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
  }

  .add-form input:focus {
    border-color: var(--accent);
  }

  .primary {
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%);
    color: var(--accent-text);
  }

  .notice, .error {
    overflow: auto;
    max-height: 20dvh;
    overflow-wrap: anywhere;
  }
  .notice {
    flex: none;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid color-mix(in srgb, var(--accent) 28%, rgb(255 255 255 / 10%));
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .error {
    flex: none;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 30%, rgb(255 255 255 / 10%));
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--danger, #e5484d);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .empty {
    padding: 24px 12px;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
  }

  .row {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 2px 10px rgb(0 0 0 / 14%);
    padding: 4px 8px 4px 4px;
    transition: border-color var(--dur-ui) var(--ease-ui), background var(--dur-ui) var(--ease-ui);
  }

  .row-main {
    flex: 1;
    min-width: 0;
    padding: 6px 8px;
    border: none;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: background var(--dur-ui) var(--ease-ui);
  }

  .row-main:hover {
    background: rgb(255 255 255 / 6%);
  }

  .row-top,
  .row-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .row-title {
    font-weight: 600;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-date {
    flex: none;
    max-width: 100%;
    overflow-wrap: anywhere;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .row-preview {
    min-width: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .unread-badge {
    flex: none;
    min-width: 18px;
    min-height: max(18px, 1.35em);
    white-space: nowrap;
    padding: 0 6px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 10%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%);
    color: var(--accent-text);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .del-btn {
    flex: none;
    width: 34px;
    height: 34px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill, 9999px);
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }

  .del-btn:hover {
    background: color-mix(in srgb, var(--danger, #e5484d) 16%, transparent);
    color: var(--danger, #e5484d);
  }

  :global(:root[data-theme="light"]) .add-form input {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .notice {
    border-color: color-mix(in srgb, var(--accent) 32%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 75%);
  }

  :global(:root[data-theme="light"]) .error {
    border-color: color-mix(in srgb, var(--danger, #e5484d) 34%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 75%);
  }

  :global(:root[data-theme="light"]) .row {
    background: linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .row-main:hover {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .warn-badge {
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 75%);
  }

  @media (max-width: 500px), (max-height: 540px) {
    .local-modal { padding: 8px; }
    .panel { max-height: calc(100dvh - 16px); padding: 12px; gap: 8px; }
  }
  @container local-channels (max-width: 31em) {
    .refresh-btn span, .add-form button span { display: none; }
    .refresh-btn, .add-form button { padding: 6px 10px; }
    .row-top { flex-direction: column; align-items: stretch; gap: 2px; }
    .head { gap: 6px; }
    .title-wrap { gap: 4px 8px; }
  }
  @container local-channels (max-width: 16em) {
    .head { align-items: flex-start; }
    .head-actions { gap: 4px; }
    .warn-badge { font-size: var(--fs-xs); }
    .row { gap: 0; padding-right: 4px; }
    .row-sub { flex-wrap: wrap; gap: 4px 8px; }
    .row-preview { flex: 1 1 5em; }
  }
  .row-main:focus-visible, .del-btn:focus-visible { outline-offset: -2px; }
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) :is(.row, .row-main) {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .row,
    .row-main,
    button {
      transition: none;
    }
  }
</style>
