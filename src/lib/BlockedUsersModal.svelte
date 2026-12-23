<script lang="ts">
  import { onMount, tick } from "svelte";
  import Icon from "./Icon.svelte";
  import { describeError } from "./ipc";
  import { squish } from "./liquidGlass";
  import { loadBlockedPeerDetails, setPeerBlocked, type BlockedPeerDetail } from "./moderation.svelte";
  import { showToast } from "./notify.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { saveSettings, settings as prefs } from "./settings.svelte";
  import { safeInitial, sanitizeDisplayLabel } from "./textSanitize";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let {
    slot,
    onclose,
  }: {
    slot: string;
    onclose: () => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let searchInput = $state<HTMLInputElement>();
  let invoker: HTMLElement | null = null;
  let loading = $state(true);
  let errorText = $state("");
  let query = $state("");
  let items = $state<BlockedPeerDetail[]>([]);
  let busyId = $state<number | null>(null);
  let destroyed = false;
  let loadGen = 0;

  const hiddenBotCount = $derived(items.filter((p) => p.isBot).length);
  const nonBotItems = $derived(
    prefs.hideBotsInBlacklist ? items.filter((p) => !p.isBot) : items,
  );
  const normalizedQuery = $derived(query.trim().replace(/^@/, "").toLowerCase());
  const visibleItems = $derived(
    normalizedQuery
      ? nonBotItems.filter(
          (p) =>
            p.name.toLowerCase().includes(normalizedQuery) ||
            (p.username?.toLowerCase().includes(normalizedQuery) ?? false) ||
            String(p.id).includes(normalizedQuery),
        )
      : nonBotItems,
  );

  const PRIORITY_OVERLAY_SELECTOR =
    ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!document.querySelector(PRIORITY_OVERLAY_SELECTOR)) box?.focus();
    return () => {
      destroyed = true;
      const active = document.activeElement;
      if (
        invoker?.isConnected &&
        (!active || active === document.body || box?.contains(active)) &&
        !document.querySelector(PRIORITY_OVERLAY_SELECTOR)
      ) {
        invoker.focus();
      }
    };
  });

  // Reload whenever the active account slot changes so Account A's blacklist
  // can never remain visible or unblock users inside Account B.
  $effect(() => {
    const activeSlot = slot;
    query = "";
    items = [];
    busyId = null;
    void loadList(activeSlot);
  });

  async function loadList(reqSlot = slot) {
    const gen = ++loadGen;
    loading = true;
    errorText = "";
    try {
      const next = await loadBlockedPeerDetails(reqSlot);
      if (!destroyed && gen === loadGen && slot === reqSlot) items = next;
    } catch (err) {
      if (!destroyed && gen === loadGen && slot === reqSlot) errorText = describeError(err);
    } finally {
      if (!destroyed && gen === loadGen && slot === reqSlot) loading = false;
    }
  }

  async function unblock(peer: BlockedPeerDetail) {
    if (busyId !== null) return;
    const reqSlot = slot;
    const gen = loadGen;
    const prevIndex = visibleItems.findIndex((p) => p.id === peer.id);
    const activeBefore = document.activeElement;
    const shouldRestoreFocus =
      !activeBefore || activeBefore === document.body || (box?.contains(activeBefore) ?? false);
    let unblocked = false;
    busyId = peer.id;
    try {
      await setPeerBlocked(reqSlot, peer.id, false);
      if (!destroyed && gen === loadGen && slot === reqSlot) {
        items = items.filter((p) => p.id !== peer.id);
        unblocked = true;
        showToast("Пользователь разблокирован");
      }
    } catch (err) {
      if (!destroyed && gen === loadGen && slot === reqSlot) showToast(describeError(err), "error");
    } finally {
      if (!destroyed && gen === loadGen && slot === reqSlot) {
        busyId = null;
        if (unblocked && shouldRestoreFocus) {
          await tick();
          if (
            destroyed ||
            gen !== loadGen ||
            slot !== reqSlot ||
            masked ||
            document.querySelector(PRIORITY_OVERLAY_SELECTOR) ||
            overlayAboveDrawerOpen(box)
          ) {
            return;
          }
          const activeNow = document.activeElement;
          if (activeNow && activeNow !== document.body && !box?.contains(activeNow)) return;
          const remaining = visibleItems;
          const neighbor = remaining[Math.min(Math.max(prevIndex, 0), remaining.length - 1)];
          const targetBtn =
            (neighbor
              ? box?.querySelector<HTMLButtonElement>(
                  `.bu-row[data-peer-id="${neighbor.id}"] .bu-unblock-btn:not(:disabled)`,
                )
              : null) ??
            box?.querySelector<HTMLButtonElement>(".bu-unblock-btn:not(:disabled)") ??
            searchInput ??
            box;
          targetBtn?.focus({ preventScroll: true });
        }
      }
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen(box)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      if (overlayAboveDrawerOpen(box)) return;
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="bu-overlay">
  <div class="backdrop modal-backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel-static bu-modal"
    role="dialog"
    aria-modal="true"
    aria-label="Чёрный список"
    tabindex="-1"
    bind:this={box}
  >
    <header class="bu-head">
      <div class="bu-title-row">
        <h2>Чёрный список</h2>
        {#if !masked}<span class="bu-count-pill">{nonBotItems.length}</span>{/if}
      </div>
      <button
        type="button"
        class="sheet-close-btn"
        onclick={onclose}
        aria-label="Закрыть"
        use:squish={{ scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    {#if masked}
      <p class="dim">Чёрный список скрыт в режиме стримера</p>
    {:else}
    <div class="bu-toolbar">
      <input
        type="search"
        class="bu-search"
        placeholder="Поиск по имени, @username или ID"
        bind:this={searchInput}
        bind:value={query}
      />
      <label class="bu-bot-toggle">
        <span>Скрывать ботов</span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={prefs.hideBotsInBlacklist}
          onchange={(e) => {
            prefs.hideBotsInBlacklist = e.currentTarget.checked;
            saveSettings();
          }}
        />
        <span class="os-switch" class:on={prefs.hideBotsInBlacklist} aria-hidden="true"></span>
      </label>
    </div>

    {#if prefs.hideBotsInBlacklist && hiddenBotCount > 0}
      <div class="bu-hidden-banner">
        <span>Скрыто ботов: {hiddenBotCount}</span>
        <button
          type="button"
          class="bu-link-btn"
          onclick={() => {
            prefs.hideBotsInBlacklist = false;
            saveSettings();
          }}
        >
          Показать
        </button>
      </div>
    {/if}

    <div class="bu-list">
      {#if loading}
        <p class="bu-empty">Загрузка чёрного списка…</p>
      {:else if errorText}
        <div class="bu-error">
          <p>{errorText}</p>
          <button type="button" class="bu-btn" onclick={() => void loadList()}>Повторить</button>
        </div>
      {:else if visibleItems.length === 0}
        <p class="bu-empty">
          {#if normalizedQuery}
            Ничего не найдено
          {:else if items.length > 0 && prefs.hideBotsInBlacklist}
            В чёрном списке только скрытые боты ({hiddenBotCount})
          {:else}
            Чёрный список пуст
          {/if}
        </p>
      {:else}
        {#each visibleItems as peer (peer.id)}
          {@const label = sanitizeDisplayLabel(peer.name) || `ID ${peer.id}`}
          <div class="bu-row" data-peer-id={peer.id}>
            <div class="bu-avatar" class:bot={peer.isBot} aria-hidden="true">
              {peer.isBot ? "🤖" : safeInitial(label)}
            </div>
            <div class="bu-info">
              <div class="bu-name-line">
                <span class="bu-name">{label}</span>
                {#if peer.isBot}
                  <span class="bu-bot-badge">BOT</span>
                {/if}
              </div>
              <span class="bu-sub">
                {peer.username ? `@${peer.username}` : `ID ${peer.id}`}
              </span>
            </div>
            <button
              type="button"
              class="bu-unblock-btn"
              disabled={busyId !== null || peer.canUnblock === false}
              aria-label={busyId === peer.id
                ? `Разблокировка ${label}`
                : peer.canUnblock === false
                  ? `Разблокировка недоступна для ${label}`
                  : `Разблокировать ${label}`}
              title={peer.canUnblock === false ? "Невозможно разблокировать: нет данных о пользователе" : undefined}
              onclick={() => void unblock(peer)}
              use:squish={{ scale: 0.96 }}
            >
              {busyId === peer.id ? "…" : peer.canUnblock === false ? "Недоступно" : "Разблокировать"}
            </button>
          </div>
        {/each}
      {/if}
    </div>
    {/if}
  </div>
</div>

<style>
  .bu-overlay {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-modal, 50) + 10);
    display: grid;
    place-items: center;
    padding: 16px;
  }

  .bu-modal {
    position: relative;
    width: min(460px, 100%);
    max-height: min(560px, calc(100dvh - 32px));
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: var(--space-5, 20px);
    overflow: hidden;
    border-radius: var(--radius-sheet, 20px);
    outline: none;
  }

  .bu-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .bu-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .bu-title-row h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .bu-count-pill {
    padding: 2px 8px;
    border-radius: 999px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
  }

  .bu-toolbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .bu-search {
    flex: 1 1 180px;
    min-width: 0;
    height: 34px;
    padding: 0 12px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .bu-bot-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    cursor: pointer;
    user-select: none;
  }

  .bu-hidden-banner {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    border-radius: 10px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }

  .bu-link-btn {
    border: none;
    background: transparent;
    color: var(--accent);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    padding: 2px 6px;
  }

  .bu-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-right: 2px;
  }

  .bu-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--bg-input) 70%, transparent);
  }

  .bu-avatar {
    width: 34px;
    height: 34px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    flex: none;
    font-size: 14px;
    font-weight: 600;
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: var(--text);
  }

  .bu-avatar.bot {
    background: color-mix(in srgb, var(--text-dim) 18%, transparent);
  }

  .bu-info {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .bu-name-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .bu-name {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .bu-bot-badge {
    flex: none;
    padding: 1px 5px;
    border-radius: 5px;
    font-size: calc(10px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent);
  }

  .bu-sub {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .bu-unblock-btn,
  .bu-btn {
    flex: none;
    height: 30px;
    padding: 0 11px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }

  .bu-unblock-btn:hover:not(:disabled),
  .bu-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-input));
    border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  }

  .bu-unblock-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .bu-empty,
  .bu-error {
    margin: 24px auto;
    text-align: center;
    font-size: 13px;
    color: var(--text-dim);
  }

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
