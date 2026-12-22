<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";

  export interface SavedSourceItem {
    peerId: number;
    title: string;
    kind: string;
    hiddenAuthor: boolean;
    topMessageId: number;
    lastDate: number;
    lastText: string;
    unreadCount: number;
    pinned: boolean;
    tags: string[];
  }

  export interface SavedSourcesPage {
    items: SavedSourceItem[];
    nextCursor: string | null;
    hasMore: boolean;
    availableTags: string[];
  }

  let {
    slot,
    loadPage,
    onselectsource,
    onclose,
  }: {
    slot: string;
    loadPage: (cursor: string | null, tag: string | null) => Promise<SavedSourcesPage>;
    onselectsource: (item: SavedSourceItem) => void;
    onclose: () => void;
  } = $props();

  let dialogEl = $state<HTMLElement>();
  let listEl = $state<HTMLElement>();
  let invoker: HTMLElement | null = null;

  let items = $state<SavedSourceItem[]>([]);
  let availableTags = $state<string[]>([]);
  let selectedTag = $state<string | null>(null);
  let nextCursor = $state<string | null>(null);
  let hasMore = $state(false);
  let loading = $state(false);
  let loadingMore = $state(false);
  let loadError = $state<string | null>(null);
  let loadMoreError = $state<string | null>(null);
  let canScrollTop = $state(false);
  let canScrollBottom = $state(false);

  let requestSeq = 0;
  let lastSlot = "";
  let destroyed = false;
  const loadedCursors = new Set<string>();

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
    requestSeq += 1;
    restoreInvoker();
  });

  function syncScroll() {
    const el = listEl;
    if (!el) {
      canScrollTop = false;
      canScrollBottom = false;
      return;
    }
    canScrollTop = el.scrollTop > 2;
    canScrollBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
  }

  function formatError(err: unknown): string {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    return "Не удалось загрузить источники Избранного.";
  }

  function formatDate(unixSeconds: number): string {
    if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
    try {
      return new Date(unixSeconds * 1000).toLocaleString("ru-RU", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  function mergeItems(existing: SavedSourceItem[], incoming: SavedSourceItem[]): SavedSourceItem[] {
    const out = [...existing];
    const seen = new Set(existing.map((i) => `${i.peerId}:${i.topMessageId}`));
    for (const item of incoming) {
      const key = `${item.peerId}:${item.topMessageId}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }

  async function fetchFirstPage(tag: string | null) {
    const reqId = ++requestSeq;
    const reqSlot = slot;
    loading = true;
    loadingMore = false;
    loadError = null;
    loadMoreError = null;
    items = [];
    nextCursor = null;
    hasMore = false;
    loadedCursors.clear();

    try {
      const page = await loadPage(null, tag);
      if (destroyed || reqId !== requestSeq || reqSlot !== slot) return;
      items = page.items;
      availableTags = page.availableTags;
      nextCursor = page.nextCursor;
      hasMore = page.hasMore && Boolean(page.nextCursor);
      if (page.nextCursor) loadedCursors.add(page.nextCursor);
    } catch (err) {
      if (destroyed || reqId !== requestSeq || reqSlot !== slot) return;
      loadError = formatError(err);
    } finally {
      if (!destroyed && reqId === requestSeq && reqSlot === slot) {
        loading = false;
        void tick().then(syncScroll);
      }
    }
  }

  async function fetchNextPage() {
    if (loading || loadingMore || !hasMore || !nextCursor) return;
    const reqId = ++requestSeq;
    const reqSlot = slot;
    const cursor = nextCursor;
    const tag = selectedTag;
    loadingMore = true;
    loadMoreError = null;

    try {
      const page = await loadPage(cursor, tag);
      if (destroyed || reqId !== requestSeq || reqSlot !== slot) return;
      items = mergeItems(items, page.items);
      if (page.availableTags.length) availableTags = page.availableTags;
      const repeatedCursor = page.nextCursor !== null && loadedCursors.has(page.nextCursor);
      if (page.nextCursor && !repeatedCursor) loadedCursors.add(page.nextCursor);
      nextCursor = repeatedCursor ? null : page.nextCursor;
      hasMore = !repeatedCursor && page.hasMore && Boolean(page.nextCursor);
    } catch (err) {
      if (destroyed || reqId !== requestSeq || reqSlot !== slot) return;
      loadMoreError = formatError(err);
    } finally {
      if (!destroyed && reqId === requestSeq && reqSlot === slot) {
        loadingMore = false;
        void tick().then(syncScroll);
      }
    }
  }

  function selectTag(tag: string | null) {
    if (selectedTag === tag && !loadError) return;
    selectedTag = tag;
    void fetchFirstPage(tag);
  }

  $effect(() => {
    const currentSlot = slot;
    if (currentSlot !== lastSlot) {
      lastSlot = currentSlot;
      selectedTag = null;
      availableTags = [];
      void fetchFirstPage(null);
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (overlayAboveDrawerOpen(dialogEl)) return;
      event.preventDefault();
      event.stopPropagation();
      onclose();
      return;
    }
    if (event.key === "Tab") {
      trapFocusInContainer(event, dialogEl);
    }
  }
</script>

<div
  class="ss-backdrop"
  use:portalToBody
  role="presentation"
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
>
  <div
    bind:this={dialogEl}
    class="modal saved-sources-modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby="ss-title"
    tabindex="-1"
    onkeydown={handleKeydown}
  >
    <header class="ss-head">
      <div class="ss-head-copy">
        <h2 id="ss-title">Источники Избранного</h2>
        <p class="ss-sub">Фильтрация по тегам и переход к пересланным веткам</p>
      </div>
      <button type="button" class="ss-close" aria-label="Закрыть источники Избранного" onclick={onclose}>×</button>
    </header>

    <div class="ss-tags" role="group" aria-label="Теги Избранного">
      <button
        type="button"
        class="ss-chip"
        class:is-active={selectedTag === null}
        aria-pressed={selectedTag === null}
        onclick={() => selectTag(null)}
      >
        Все
      </button>
      {#each availableTags as tag (tag)}
        <button
          type="button"
          class="ss-chip"
          class:is-active={selectedTag === tag}
          aria-pressed={selectedTag === tag}
          title={sanitizeDisplayLabel(tag)}
          onclick={() => selectTag(tag)}
        >
          <span class="ss-chip-label">{sanitizeDisplayLabel(tag)}</span>
        </button>
      {/each}
    </div>

    <div
      bind:this={listEl}
      class="ss-body"
      class:can-scroll-top={canScrollTop}
      class:can-scroll-bottom={canScrollBottom}
      onscroll={syncScroll}
    >
      {#if loading}
        <div class="ss-state" role="status">Загружаем источники…</div>
      {:else if loadError}
        <div class="ss-state ss-error" role="alert">
          <p>{loadError}</p>
          <button type="button" class="ss-btn ss-btn-primary" onclick={() => fetchFirstPage(selectedTag)}>
            Повторить
          </button>
        </div>
      {:else if items.length === 0}
        <div class="ss-state" role="status">
          {#if hasMore}
            <p>
              {selectedTag
                ? "В просмотренных источниках по этому тегу совпадений пока нет."
                : "В просмотренной части списка источников совпадений пока нет."}
            </p>
            {#if loadMoreError}
              <div class="ss-more-error" role="alert">
                <span>{loadMoreError}</span>
              </div>
            {/if}
            <button type="button" class="ss-btn ss-btn-primary" disabled={loadingMore} onclick={fetchNextPage}>
              {loadingMore ? "Ищем…" : "Искать дальше"}
            </button>
          {:else}
            {selectedTag ? "По выбранному тегу источников пока нет." : "Источники в Избранном пока отсутствуют."}
          {/if}
        </div>
      {:else}
        <ul class="ss-list">
          {#each items as item (`${item.peerId}:${item.topMessageId}`)}
            <li class="ss-item">
              <button type="button" class="ss-row" onclick={() => onselectsource(item)}>
                <div class="ss-row-top">
                  <span class="ss-title-text" title={sanitizeDisplayLabel(item.title)}>
                    {sanitizeDisplayLabel(item.title) || "Без названия"}
                  </span>
                  {#if item.lastDate > 0}
                    <span class="ss-date">{formatDate(item.lastDate)}</span>
                  {/if}
                </div>

                <div class="ss-badges">
                  {#if item.hiddenAuthor}
                    <span class="ss-badge ss-badge-hidden">Скрытый автор</span>
                  {/if}
                  {#if item.pinned}
                    <span class="ss-badge">Закреплено</span>
                  {/if}
                  {#if item.unreadCount > 0}
                    <span class="ss-badge ss-badge-unread">{item.unreadCount}</span>
                  {/if}
                  {#each item.tags as tag (tag)}
                    <span class="ss-badge ss-badge-tag">{sanitizeDisplayLabel(tag)}</span>
                  {/each}
                </div>

                {#if item.lastText}
                  <p class="ss-preview">{sanitizeDisplayLabel(item.lastText)}</p>
                {/if}
              </button>
            </li>
          {/each}
        </ul>

        {#if loadMoreError}
          <div class="ss-more-error" role="alert">
            <span>{loadMoreError}</span>
            <button type="button" class="ss-btn" onclick={fetchNextPage}>Повторить</button>
          </div>
        {/if}

        {#if hasMore}
          <div class="ss-more">
            <button type="button" class="ss-btn ss-btn-primary" disabled={loadingMore} onclick={fetchNextPage}>
              {loadingMore ? "Загружаем…" : "Загрузить ещё"}
            </button>
          </div>
        {/if}
      {/if}
    </div>
  </div>
</div>

<style>
  .ss-backdrop {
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

  .saved-sources-modal {
    display: flex;
    flex-direction: column;
    width: min(540px, 100%);
    max-height: min(640px, calc(100vh - 32px));
    background: var(--bg-raised);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 20px);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
    pointer-events: auto;
  }

  .ss-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid var(--border);
  }

  .ss-head-copy {
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
  }

  .ss-sub {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--text-dim);
  }

  .ss-close {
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

  .ss-close:hover {
    background: var(--bg-hover);
  }

  .ss-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    max-width: 100%;
    padding: 10px 16px;
    border-bottom: 1px solid var(--border);
  }

  .ss-chip {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    max-width: 100%;
    min-height: 30px;
    padding: 4px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease, border-color var(--dur-ui, 155ms) ease;
  }

  .ss-chip:hover {
    background: var(--bg-hover);
  }

  .ss-chip.is-active {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  .ss-chip-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ss-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px 16px;
    scrollbar-width: thin;
  }

  .ss-body.can-scroll-top {
    box-shadow: inset 0 10px 10px -10px rgb(0 0 0 / 35%);
  }

  .ss-body.can-scroll-bottom {
    box-shadow: inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .ss-body.can-scroll-top.can-scroll-bottom {
    box-shadow:
      inset 0 10px 10px -10px rgb(0 0 0 / 35%),
      inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .ss-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .ss-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 14px);
    background: var(--bg-input);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .ss-row:hover {
    background: var(--bg-hover);
  }

  .ss-row-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .ss-title-text {
    min-width: 0;
    font-size: 14px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ss-date {
    flex: 0 0 auto;
    font-size: 11px;
    color: var(--text-dim);
  }

  .ss-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .ss-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    font-size: 11px;
    color: var(--text-dim);
    background: var(--bg-raised);
  }

  .ss-badge-hidden {
    color: var(--text);
    font-weight: 600;
  }

  .ss-badge-unread {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
    font-weight: 600;
  }

  .ss-preview {
    margin: 0;
    font-size: 12px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ss-state {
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

  .ss-state p {
    margin: 0;
  }

  .ss-error {
    color: var(--danger);
  }

  .ss-more-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding: 8px 12px;
    border: 1px solid var(--danger);
    border-radius: var(--radius-sm, 10px);
    font-size: 12px;
    color: var(--danger);
  }

  .ss-more {
    display: flex;
    justify-content: center;
    margin-top: 12px;
  }

  .ss-btn {
    min-height: 32px;
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .ss-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .ss-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .ss-btn-primary {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  button:focus-visible,
  .saved-sources-modal:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @media (max-width: 420px) {
    .ss-backdrop {
      padding: 8px;
    }

    .ss-head {
      padding: 12px 14px 10px;
    }

    .ss-tags {
      padding: 8px 12px;
    }

    .ss-body {
      padding: 10px 12px 12px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .ss-close,
    .ss-chip,
    .ss-row,
    .ss-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .saved-sources-modal,
    .ss-row,
    .ss-chip,
    .ss-badge,
    .ss-btn,
    .ss-close {
      border-color: ButtonText;
    }

    .ss-chip.is-active,
    .ss-btn-primary,
    .ss-badge-unread {
      background: Highlight;
      color: HighlightText;
      border-color: Highlight;
    }

    button:focus-visible,
    .saved-sources-modal:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
