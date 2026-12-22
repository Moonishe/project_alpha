<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { downloadRegistry, type DownloadItem, type DownloadRegistry } from "./downloadRegistry.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { formatBytesRu } from "./updater.svelte";

  type TabId = "active" | "completed" | "failed";

  let {
    slot,
    open = true,
    initialTab = "active",
    registry = downloadRegistry,
    onclose,
    onopenfile,
    onrevealfile,
  }: {
    slot: string;
    open?: boolean;
    initialTab?: TabId;
    registry?: DownloadRegistry;
    onclose: () => void;
    onopenfile?: (item: DownloadItem) => void;
    onrevealfile?: (item: DownloadItem) => void;
  } = $props();

  let activeTab = $state<TabId>("active");
  let lastInitialTab: TabId | undefined;
  let dialogEl = $state<HTMLElement>();
  let invoker: HTMLElement | null = null;
  let wasOpen = false;

  function restoreInvoker() {
    if (invoker?.isConnected) {
      invoker.focus({ preventScroll: true });
    }
    invoker = null;
  }

  onMount(() => {
    if (open) {
      wasOpen = true;
      invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        if (open && dialogEl && !overlayAboveDrawerOpen(dialogEl)) dialogEl.focus({ preventScroll: true });
      });
    }
  });

  $effect(() => {
    const isOpen = open;
    if (isOpen && !wasOpen) {
      wasOpen = true;
      invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        if (open && dialogEl && !overlayAboveDrawerOpen(dialogEl)) dialogEl.focus({ preventScroll: true });
      });
    } else if (!isOpen && wasOpen) {
      wasOpen = false;
      restoreInvoker();
    }
  });

  onDestroy(() => {
    if (wasOpen) {
      wasOpen = false;
      restoreInvoker();
    }
  });

  $effect(() => {
    if (initialTab !== lastInitialTab) {
      lastInitialTab = initialTab;
      activeTab = initialTab;
    }
  });

  function formatTabCount(count: number): string {
    return count > 999 ? "999+" : String(count);
  }

  const activeList = $derived(registry.activeItems(slot));
  const completedList = $derived(registry.completedItems(slot));
  const failedList = $derived(registry.failedItems(slot));

  const tabs = $derived<ReadonlyArray<{ id: TabId; label: string; count: number; items: readonly DownloadItem[]; emptyText: string }>>([
    { id: "active", label: "Сейчас", count: activeList.length, items: activeList, emptyText: "Нет активных загрузок" },
    { id: "completed", label: "Готовые", count: completedList.length, items: completedList, emptyText: "Нет завершённых загрузок" },
    { id: "failed", label: "Ошибки", count: failedList.length, items: failedList, emptyText: "Ошибок загрузок нет" },
  ]);

  const currentTab = $derived(tabs.find((tab) => tab.id === activeTab) ?? tabs[0]);

  function handleKeydown(event: KeyboardEvent) {
    if (!open || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (overlayAboveDrawerOpen(dialogEl)) return;
    if (event.key === "Tab") {
      trapFocusInContainer(event, dialogEl);
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    onclose();
  }

  function handleTabKeydown(event: KeyboardEvent, index: number) {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    activeTab = tabs[nextIndex].id;
    const buttons = dialogEl?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  }

  function sizeLabel(item: DownloadItem): string {
    if (item.status === "active") {
      if (item.totalBytes !== null && item.totalBytes > 0) {
        return `${formatBytesRu(item.loadedBytes)} / ${formatBytesRu(item.totalBytes)}`;
      }
      return formatBytesRu(item.loadedBytes);
    }
    if (item.totalBytes !== null && item.totalBytes > 0) {
      return formatBytesRu(item.totalBytes);
    }
    if (item.loadedBytes > 0) {
      return formatBytesRu(item.loadedBytes);
    }
    return "Размер неизвестен";
  }

  function displayName(item: DownloadItem): string {
    return sanitizeDisplayLabel(item.fileName) || "Файл";
  }
</script>

<svelte:window onkeydown={handleKeydown} />

{#if open}
  <div class="dl-backdrop" role="presentation" onclick={(event) => { if (event.target === event.currentTarget) onclose(); }}>
    <div
      bind:this={dialogEl}
      class="modal dl-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dl-center-title"
      tabindex="-1"
    >
      <header class="dl-head">
        <div>
          <h2 id="dl-center-title">Центр загрузок</h2>
          <p class="dl-sub">Удаление записи из списка не удаляет файл с диска.</p>
        </div>
        <button type="button" class="dl-close ui-hit-target" aria-label="Закрыть центр загрузок" onclick={onclose}>×</button>
      </header>

      <div class="dl-tabs" role="tablist" aria-label="Разделы загрузок">
        {#each tabs as tab, index (tab.id)}
          <button
            type="button"
            role="tab"
            id={`dl-tab-${tab.id}`}
            aria-selected={activeTab === tab.id}
            aria-controls={`dl-panel-${tab.id}`}
            tabindex={activeTab === tab.id ? 0 : -1}
            class="dl-tab ui-hit-target"
            class:is-active={activeTab === tab.id}
            onclick={() => (activeTab = tab.id)}
            onkeydown={(event) => handleTabKeydown(event, index)}
          >
            <span>{tab.label}</span>
            <span class="dl-count">{formatTabCount(tab.count)}</span>
          </button>
        {/each}
      </div>

      <div
        class="dl-panel"
        role="tabpanel"
        id={`dl-panel-${currentTab.id}`}
        aria-labelledby={`dl-tab-${currentTab.id}`}
      >
        {#if currentTab.items.length === 0}
          <div class="dl-empty" role="status">{currentTab.emptyText}</div>
        {:else}
          <ul class="dl-list">
            {#each currentTab.items as item (item.id)}
              <li class="dl-item" data-download-id={item.id} data-download-status={item.status}>
                <div class="dl-item-head">
                  <span class="dl-name" title={displayName(item)}>{displayName(item)}</span>
                  <span class="dl-size">{sizeLabel(item)}</span>
                </div>

                {#if item.status === "active"}
                  <div class="dl-progress-row">
                    <div
                      class="dl-progress-track"
                      role="progressbar"
                      aria-label={`Прогресс загрузки: ${displayName(item)}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.progress}
                    >
                      <div class="dl-progress-fill" style={`width: ${item.progress}%`}></div>
                    </div>
                    <span class="dl-pct">{item.progress}%</span>
                  </div>
                  {#if item.consumers.size > 1}
                    <p class="dl-meta">Потребителей: {item.consumers.size}</p>
                  {/if}
                {:else if item.status === "completed"}
                  <p class="dl-meta dl-ok">Готово · файл сохранён на диске</p>
                {:else if item.status === "cancelled"}
                  <p class="dl-meta dl-err">Отменено</p>
                {:else}
                  <p class="dl-meta dl-err" role="alert">{item.error ?? "Ошибка загрузки"}</p>
                {/if}

                <div class="dl-actions">
                  {#if item.status === "active"}
                    <button
                      type="button"
                      class="dl-btn dl-btn-danger ui-hit-target"
                      onclick={() => registry.cancelDownload(slot, item.id)}
                    >
                      Отменить
                    </button>
                  {:else if item.status === "completed"}
                    {#if onopenfile}
                      <button type="button" class="dl-btn dl-btn-primary ui-hit-target" onclick={() => onopenfile(item)}>
                        Открыть
                      </button>
                    {/if}
                    {#if onrevealfile}
                      <button type="button" class="dl-btn ui-hit-target" onclick={() => onrevealfile(item)}>
                        Показать в папке
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="dl-btn ui-hit-target"
                      aria-label={`Убрать из списка «${displayName(item)}» (файл на диске сохранится)`}
                      onclick={() => registry.removeRecord(slot, item.id)}
                    >
                      Убрать из списка
                    </button>
                  {:else}
                    <button
                      type="button"
                      class="dl-btn dl-btn-primary ui-hit-target"
                      onclick={() => registry.retryDownload(slot, item.id)}
                    >
                      Повторить
                    </button>
                    <button
                      type="button"
                      class="dl-btn ui-hit-target"
                      aria-label={`Убрать запись «${displayName(item)}»`}
                      onclick={() => registry.removeRecord(slot, item.id)}
                    >
                      Убрать
                    </button>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .dl-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgb(0 0 0 / 48%);
  }

  .dl-modal {
    display: flex;
    flex-direction: column;
    width: min(520px, 100%);
    max-height: min(640px, calc(100vh - 32px));
    background: var(--bg-raised);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 20px);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
  }

  .dl-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid var(--border);
  }

  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
  }

  .dl-sub {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--text-dim);
  }

  .dl-close {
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

  .dl-close:hover {
    background: var(--bg-hover);
  }

  .dl-tabs {
    display: flex;
    gap: 4px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    scrollbar-width: none;
  }

  .dl-tab {
    flex: 1 1 0;
    min-width: 0;
    min-height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    font-size: 13px;
    white-space: nowrap;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease, color var(--dur-ui, 155ms) ease, border-color var(--dur-ui, 155ms) ease;
  }

  .dl-tab:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .dl-tab.is-active {
    background: var(--bg-active);
    border-color: var(--border);
    color: var(--text);
  }

  .dl-count {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    padding: 1px 5px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .dl-panel {
    flex: 1 1 auto;
    min-height: 180px;
    overflow-y: auto;
    padding: 14px 20px 20px;
  }

  .dl-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 140px;
    color: var(--text-dim);
    font-size: 13px;
    text-align: center;
  }

  .dl-list {
    display: grid;
    gap: 10px;
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .dl-item {
    display: grid;
    gap: 8px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 14px);
    background: var(--bg-input);
  }

  .dl-item-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
  }

  .dl-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .dl-size {
    flex: 0 0 auto;
    font-size: 12px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .dl-progress-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .dl-progress-track {
    flex: 1 1 auto;
    height: 6px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg);
    overflow: hidden;
  }

  .dl-progress-fill {
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
    transition: width var(--dur-ui, 155ms) ease;
  }

  .dl-pct {
    flex: 0 0 auto;
    min-width: 34px;
    text-align: right;
    font-size: 12px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .dl-meta {
    margin: 0;
    font-size: 12px;
    color: var(--text-dim);
  }

  .dl-ok {
    color: var(--ok);
  }

  .dl-err {
    color: var(--danger);
  }

  .dl-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .dl-btn {
    padding: 5px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-raised);
    color: var(--text);
    font-size: 12px;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease, border-color var(--dur-ui, 155ms) ease;
  }

  .dl-btn:hover {
    background: var(--bg-hover);
  }

  .dl-btn-primary {
    background: var(--accent);
    border-color: transparent;
    color: var(--accent-text);
  }

  .dl-btn-primary:hover {
    filter: brightness(1.06);
  }

  .dl-btn-danger {
    background: var(--danger-bg);
    border-color: var(--danger-border);
    color: var(--danger);
  }

  button:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }

  @media (prefers-reduced-motion: reduce) {
    .dl-close,
    .dl-tab,
    .dl-progress-fill,
    .dl-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .dl-modal {
      border: 2px solid CanvasText;
      background: Canvas;
      color: CanvasText;
      box-shadow: none;
    }
    .dl-item {
      border: 1px solid CanvasText;
      background: Canvas;
    }
    .dl-tab {
      border: 1px solid ButtonText;
    }
    .dl-tab.is-active {
      border: 2px solid Highlight;
      background: Highlight;
      color: HighlightText;
    }
    .dl-tab.is-active .dl-count {
      background: HighlightText;
      color: Highlight;
    }
    .dl-progress-track {
      border: 1px solid CanvasText;
      background: Canvas;
    }
    .dl-progress-fill {
      background: Highlight;
    }
    .dl-btn,
    .dl-close {
      border: 1px solid ButtonText;
      background: ButtonFace;
      color: ButtonText;
    }
    button:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
  }
</style>
