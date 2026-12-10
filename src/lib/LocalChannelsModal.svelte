<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api, formatDay, formatTime, type LocalChannelRow } from "./ipc";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";

  let {
    open,
    accountSlot,
    onopenchannel,
    onchanged,
    onclose,
  }: {
    open: boolean;
    accountSlot: string | number;
    onopenchannel: (peerId: number) => void;
    onchanged?: (unreadTotal: number) => void;
    onclose: () => void;
  } = $props();

  let channels = $state<LocalChannelRow[]>([]);
  let loading = $state(false);
  let refreshing = $state(false);
  let adding = $state(false);
  let input = $state("");
  let errorText = $state("");
  let noticeText = $state("");
  let softWarning = $state(false);

  const slotKey = $derived(String(accountSlot));
  let alive = true;
  let loadSeq = 0;
  let opSeq = 0;
  let loadedForSlot = "";
  onDestroy(() => {
    alive = false;
  });

  function totalUnread(list: LocalChannelRow[]): number {
    return list.reduce((sum, ch) => sum + Math.max(0, ch.unreadCount), 0);
  }

  $effect(() => {
    void slotKey;
    opSeq += 1;
    adding = false;
    refreshing = false;
    channels = [];
    loadedForSlot = "";
    errorText = "";
    noticeText = "";
    softWarning = false;
  });

  async function loadChannels() {
    const reqSlot = slotKey;
    const seq = ++loadSeq;
    loading = true;
    errorText = "";
    try {
      const list = await api.listLocalChannels(reqSlot);
      if (!alive || slotKey !== reqSlot || seq !== loadSeq) return;
      channels = list;
      loadedForSlot = reqSlot;
      softWarning = list.length > 30;
      onchanged?.(totalUnread(list));
    } catch (err) {
      if (!alive || slotKey !== reqSlot || seq !== loadSeq) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && slotKey === reqSlot && seq === loadSeq) loading = false;
    }
  }

  let panelEl = $state<HTMLDivElement>();
  let invokerEl: HTMLElement | null = null;
  let wasOpen = false;

  $effect(() => {
    if (open) {
      if (!wasOpen) {
        wasOpen = true;
        invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        void tick().then(() => {
          if (open && panelEl && !panelEl.contains(document.activeElement)) {
            panelEl.focus();
          }
        });
      }
      void loadChannels();
    } else if (wasOpen) {
      wasOpen = false;
      const ret = invokerEl;
      invokerEl = null;
      if (ret?.isConnected) void tick().then(() => ret.focus());
    }
  });

  async function handleAdd(event: Event) {
    event.preventDefault();
    const raw = input.trim();
    if (!raw || adding) return;
    const reqSlot = slotKey;
    const op = ++opSeq;
    adding = true;
    errorText = "";
    noticeText = "";
    try {
      const res = await api.addLocalChannel(raw, reqSlot);
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      input = "";
      if (res.softWarning) softWarning = true;
      await loadChannels();
    } catch (err) {
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && op === opSeq) adding = false;
    }
  }

  async function handleRefresh() {
    if (refreshing) return;
    const reqSlot = slotKey;
    const op = ++opSeq;
    refreshing = true;
    errorText = "";
    noticeText = "";
    try {
      const res = await api.refreshLocalChannels(reqSlot);
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      if (res.floodWaitSec !== null) {
        noticeText = `FLOOD_WAIT: обновлено ${res.refreshed}, пауза ${res.floodWaitSec} с`;
      } else {
        noticeText = `Обновлено каналов: ${res.refreshed}, новых постов: ${res.newMessages}`;
      }
      await loadChannels();
    } catch (err) {
      if (!alive || slotKey !== reqSlot || op !== opSeq) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && op === opSeq) refreshing = false;
    }
  }

  async function handleOpen(ch: LocalChannelRow) {
    const reqSlot = slotKey;
    if (loadedForSlot !== reqSlot) return;
    try {
      if (ch.unreadCount > 0) {
        await api.markLocalChannelRead(ch.peerId, reqSlot);
        if (!alive || slotKey !== reqSlot) return;
        channels = channels.map((item) =>
          item.peerId === ch.peerId ? { ...item, unreadCount: 0 } : item,
        );
        void loadChannels();
        onchanged?.(totalUnread(channels));
      }
    } catch {
      if (!alive || slotKey !== reqSlot) return;
      // Opening the channel still proceeds.
    }
    if (!alive || slotKey !== reqSlot) return;
    onopenchannel(ch.peerId);
  }

  async function handleRemove(peerId: number, event: Event) {
    event.stopPropagation();
    const reqSlot = slotKey;
    if (loadedForSlot !== reqSlot) return;
    errorText = "";
    try {
      await api.removeLocalChannel(peerId, reqSlot);
      if (!alive || slotKey !== reqSlot) return;
      channels = channels.filter((ch) => ch.peerId !== peerId);
      softWarning = channels.length > 30;
      void loadChannels();
      onchanged?.(totalUnread(channels));
    } catch (err) {
      if (!alive || slotKey !== reqSlot) return;
      errorText = err instanceof Error ? err.message : String(err);
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (!open) return;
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
          {#if softWarning || channels.length > 30}
            <span class="warn-badge" title="Большое число каналов замедляет фоновое обновление">
              {channels.length} / 30+
            </span>
          {/if}
        </div>
        <div class="head-actions">
          <button
            type="button"
            class="ghost refresh-btn"
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={handleRefresh}
            disabled={refreshing}
          >
            {refreshing ? "Обновление…" : "Обновить сейчас"}
          </button>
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

      <form class="add-form" onsubmit={handleAdd}>
        <input
          type="text"
          bind:value={input}
          placeholder="@username или t.me/channel"
          disabled={adding}
        />
        <button
          type="submit"
          class="primary"
          use:squish={{ dragPull: true, scale: 0.94 }}
          disabled={adding || !input.trim()}
        >
          {adding ? "…" : "Добавить"}
        </button>
      </form>

      {#if noticeText}
        <div class="notice">{noticeText}</div>
      {/if}
      {#if errorText}
        <div class="error">{errorText}</div>
      {/if}

      <div class="list">
        {#if loading && channels.length === 0}
          <div class="empty">Загрузка…</div>
        {:else if channels.length === 0}
          <div class="empty">
            Добавьте публичный канал по @username. Его посты будут обновляться локально без подписки.
          </div>
        {:else}
          {#each channels as ch (ch.peerId)}
            <div class="row">
              <button type="button" class="row-main" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => void handleOpen(ch)}>
                <div class="row-top">
                  <span class="row-title">{ch.title || `@${ch.username}`}</span>
                  {#if ch.lastDate > 0}
                    <span class="row-date">{formatDay(ch.lastDate)} {formatTime(ch.lastDate)}</span>
                  {/if}
                </div>
                <div class="row-sub">
                  <span class="row-preview">{ch.lastText || `@${ch.username}`}</span>
                  {#if ch.unreadCount > 0}
                    <span class="unread-badge">{ch.unreadCount}</span>
                  {/if}
                </div>
              </button>
              <button
                type="button"
                class="del-btn"
                use:squish={{ dragPull: true, scale: 0.94 }}
                onclick={(e) => void handleRemove(ch.peerId, e)}
                aria-label="Удалить канал"
                title="Удалить"
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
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
    width: min(480px, 100%);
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
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .warn-badge {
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
    min-height: 120px;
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
    transition: border-color 140ms ease, background 140ms ease;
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
    transition: background 140ms ease;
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
    height: 18px;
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
    width: 28px;
    height: 28px;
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

  @media (prefers-reduced-motion: reduce) {
    .row,
    .row-main,
    button {
      transition: none;
    }
  }
</style>
