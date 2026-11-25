<script lang="ts">
  import { onDestroy } from "svelte";
  import { api, formatDay, formatTime, type LocalChannelRow } from "./ipc";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";

  let {
    open,
    accountSlot,
    onopenchannel,
    onchanged,
    onclose,
  }: {
    open: boolean;
    accountSlot: number;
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
  onDestroy(() => {
    alive = false;
  });

  function totalUnread(list: LocalChannelRow[]): number {
    return list.reduce((sum, ch) => sum + Math.max(0, ch.unreadCount), 0);
  }

  async function loadChannels() {
    const reqSlot = slotKey;
    loading = true;
    errorText = "";
    try {
      const list = await api.listLocalChannels(reqSlot);
      if (!alive || slotKey !== reqSlot) return;
      channels = list;
      softWarning = list.length > 30;
      onchanged?.(totalUnread(list));
    } catch (err) {
      if (!alive || slotKey !== reqSlot) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && slotKey === reqSlot) loading = false;
    }
  }

  $effect(() => {
    if (open) {
      void loadChannels();
    }
  });

  async function handleAdd(event: Event) {
    event.preventDefault();
    const raw = input.trim();
    if (!raw || adding) return;
    const reqSlot = slotKey;
    adding = true;
    errorText = "";
    noticeText = "";
    try {
      const res = await api.addLocalChannel(raw, reqSlot);
      if (!alive || slotKey !== reqSlot) return;
      input = "";
      if (res.softWarning) softWarning = true;
      await loadChannels();
    } catch (err) {
      if (!alive || slotKey !== reqSlot) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive) adding = false;
    }
  }

  async function handleRefresh() {
    if (refreshing) return;
    const reqSlot = slotKey;
    refreshing = true;
    errorText = "";
    noticeText = "";
    try {
      const res = await api.refreshLocalChannels(reqSlot);
      if (!alive || slotKey !== reqSlot) return;
      if (res.floodWaitSec !== null) {
        noticeText = `FLOOD_WAIT: обновлено ${res.refreshed}, пауза ${res.floodWaitSec} с`;
      } else {
        noticeText = `Обновлено каналов: ${res.refreshed}, новых постов: ${res.newMessages}`;
      }
      await loadChannels();
    } catch (err) {
      if (!alive || slotKey !== reqSlot) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive) refreshing = false;
    }
  }

  async function handleOpen(ch: LocalChannelRow) {
    const reqSlot = slotKey;
    try {
      if (ch.unreadCount > 0) {
        await api.markLocalChannelRead(ch.peerId, reqSlot);
        if (!alive || slotKey !== reqSlot) return;
        channels = channels.map((item) =>
          item.peerId === ch.peerId ? { ...item, unreadCount: 0 } : item,
        );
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
    errorText = "";
    try {
      await api.removeLocalChannel(peerId, reqSlot);
      if (!alive || slotKey !== reqSlot) return;
      channels = channels.filter((ch) => ch.peerId !== peerId);
      softWarning = channels.length > 30;
      onchanged?.(totalUnread(channels));
    } catch (err) {
      if (!alive || slotKey !== reqSlot) return;
      errorText = err instanceof Error ? err.message : String(err);
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#if open}
  <div class="local-modal">
    <div class="backdrop" onclick={onclose} role="presentation"></div>
    <div
      class="panel glass-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Локальные каналы"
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
            class="close-btn"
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
            Добавьте публичный канал по @username — его посты будут обновляться локально без подписки.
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
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }

  .warn-badge {
    padding: 2px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, #f59e0b 20%, transparent);
    border: 1px solid color-mix(in srgb, #f59e0b 45%, transparent);
    color: #f59e0b;
    font-size: 11px;
    font-weight: 600;
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .refresh-btn {
    padding: 6px 10px;
    font-size: 12.5px;
    white-space: nowrap;
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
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

  .close-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .panel :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.close-btn):not(.chip):not(.pill):not(.del-btn):not(.ox-fw-zoom-btn):not(.ox-fw-zoom-val)) {
    border-radius: var(--radius-control, 12px);
  }

  .add-form {
    display: flex;
    gap: 8px;
  }

  .add-form input {
    flex: 1;
    min-width: 0;
    padding: 9px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
  }

  .primary {
    background: var(--accent);
    color: var(--accent-text);
  }

  .notice {
    padding: 8px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--text);
    font-size: 12.5px;
  }

  .error {
    padding: 8px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    color: var(--danger, #e5484d);
    font-size: 12.5px;
  }

  .list {
    flex: 1;
    min-height: 120px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .empty {
    padding: 24px 12px;
    text-align: center;
    color: var(--text-dim);
    font-size: 13px;
    line-height: 1.45;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 6px;
    border-radius: 12px;
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
    padding: 4px 6px 4px 4px;
  }

  .row-main {
    flex: 1;
    min-width: 0;
    padding: 6px 8px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .row-main:hover {
    background: var(--bg-hover);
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
    font-size: 13.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row-date {
    flex: none;
    font-size: 11px;
    color: var(--text-dim);
  }

  .row-preview {
    min-width: 0;
    font-size: 12.5px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .unread-badge {
    flex: none;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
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
</style>
