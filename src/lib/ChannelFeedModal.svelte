<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { api, formatDay, formatTime, type Dialog, type FeedPost, type LocalChannelRow } from "./ipc";
  import Icon from "./Icon.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { showToast } from "./notify.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { saveSettings, settings, type FeedCategory } from "./settings.svelte";
  import { sanitizeDisplayLabel, stripZalgo } from "./textSanitize";

  let {
    accountSlot,
    dialogs = [],
    onmarkread,
    onopenpost,
    onclose,
  }: {
    accountSlot: string;
    dialogs?: Dialog[];
    onmarkread?: (peerId: number, slot: string) => void;
    onopenpost: (post: FeedPost) => void;
    onclose: () => void;
  } = $props();

  const PAGE_SIZE = 40;

  let posts = $state<FeedPost[]>([]);
  let loading = $state(false);
  let loadingMore = $state(false);
  let refreshing = $state(false);
  let markingAllRead = $state(false);
  let errorText = $state("");
  let searchQuery = $state("");
  let selectedPeerId = $state<number | null>(null);
  let selectedCategoryId = $state<string | null>(null);
  let showHiddenManager = $state(false);
  let showCategoryCreator = $state(false);
  let newCatEmoji = $state("📰");
  let newCatName = $state("");
  let newCatPeers = $state<Set<number>>(new Set());
  let knownChannels = $state<Array<{ peerId: number; title: string; isLocal: boolean }>>([]);
  let localChannels = $state<LocalChannelRow[]>([]);
  let hasMore = $state(false);
  let generation = 0;

  let panelEl = $state<HTMLDivElement | null>(null);
  let invokerEl: HTMLElement | null = null;
  let alive = true;

  const joinedChannelIds = $derived(
    new Set(dialogs.filter((d) => d.kind === "channel").map((d) => d.id)),
  );

  function mergeKnownChannels(items: FeedPost[]) {
    const map = new Map<number, { peerId: number; title: string; isLocal: boolean }>();
    for (const c of knownChannels) map.set(c.peerId, c);
    for (const d of dialogs) {
      if (d.kind === "channel" && (settings.feedIncludeArchived || !d.archived)) {
        map.set(d.id, { peerId: d.id, title: d.title, isLocal: false });
      }
    }
    for (const p of items) {
      const joined = joinedChannelIds.has(p.peerId);
      if (!map.has(p.peerId)) {
        map.set(p.peerId, { peerId: p.peerId, title: p.peerTitle, isLocal: p.isLocal && !joined });
      } else if (joined) {
        const cur = map.get(p.peerId)!;
        if (cur.isLocal) map.set(p.peerId, { ...cur, isLocal: false });
      }
    }
    knownChannels = Array.from(map.values());
  }

  const hiddenSet = $derived(new Set(settings.feedHiddenPeers));
  const activeCategory = $derived(
    selectedCategoryId
      ? settings.feedCategories.find((c) => c.id === selectedCategoryId) ?? null
      : null,
  );
  const channelChips = $derived(knownChannels.filter((c) => !hiddenSet.has(c.peerId)));
  const hiddenChannels = $derived(knownChannels.filter((c) => hiddenSet.has(c.peerId)));

  const unreadFeedChannels = $derived.by(() => {
    const catPeers = activeCategory ? new Set(activeCategory.peerIds) : null;
    return dialogs.filter((d) => {
      if (d.kind !== "channel" || d.unread <= 0) return false;
      if (!settings.feedIncludeArchived && d.archived) return false;
      if (hiddenSet.has(d.id)) return false;
      if (catPeers && !catPeers.has(d.id)) return false;
      if (selectedPeerId !== null && d.id !== selectedPeerId) return false;
      return true;
    });
  });

  const unreadLocalChannels = $derived.by(() => {
    const catPeers = activeCategory ? new Set(activeCategory.peerIds) : null;
    return localChannels.filter((lc) => {
      if (lc.unreadCount <= 0) return false;
      if (joinedChannelIds.has(lc.peerId)) return false;
      if (hiddenSet.has(lc.peerId)) return false;
      if (catPeers && !catPeers.has(lc.peerId)) return false;
      if (selectedPeerId !== null && lc.peerId !== selectedPeerId) return false;
      return true;
    });
  });

  const totalUnread = $derived(
    unreadFeedChannels.reduce((acc, d) => acc + d.unread, 0) +
      unreadLocalChannels.reduce((acc, lc) => acc + lc.unreadCount, 0),
  );

  const visiblePosts = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    const catPeers = activeCategory ? new Set(activeCategory.peerIds) : null;
    return posts.filter((post) => {
      if (hiddenSet.has(post.peerId)) return false;
      if (catPeers && !catPeers.has(post.peerId)) return false;
      if (selectedPeerId !== null && post.peerId !== selectedPeerId) return false;
      if (!q) return true;
      return (
        post.peerTitle.toLowerCase().includes(q) ||
        post.message.text.toLowerCase().includes(q) ||
        post.message.fileName.toLowerCase().includes(q)
      );
    });
  });

  function hideChannel(peerId: number) {
    if (!settings.feedHiddenPeers.includes(peerId)) {
      settings.feedHiddenPeers = [...settings.feedHiddenPeers, peerId].slice(0, 500);
      saveSettings();
    }
    if (selectedPeerId === peerId) {
      selectedPeerId = null;
      void loadInitial();
    }
  }

  function unhideChannel(peerId: number) {
    settings.feedHiddenPeers = settings.feedHiddenPeers.filter((id) => id !== peerId);
    saveSettings();
  }

  function selectCategory(catId: string | null) {
    const hadPeer = selectedPeerId !== null;
    selectedCategoryId = catId;
    selectedPeerId = null;
    if (hadPeer) {
      void loadInitial();
    }
  }

  function createCategory() {
    const name = newCatName.trim().slice(0, 32);
    if (!name || newCatPeers.size === 0) return;
    const emoji = newCatEmoji.trim().slice(0, 8) || "📁";
    const cat: FeedCategory = {
      id: `cat-${Date.now().toString(36)}`,
      name,
      emoji,
      peerIds: [...newCatPeers].slice(0, 200),
    };
    settings.feedCategories = [...settings.feedCategories, cat].slice(0, 20);
    saveSettings();
    selectCategory(cat.id);
    newCatName = "";
    newCatPeers = new Set();
    showCategoryCreator = false;
  }

  function deleteCategory(id: string) {
    settings.feedCategories = settings.feedCategories.filter((c) => c.id !== id);
    saveSettings();
    if (selectedCategoryId === id) selectedCategoryId = null;
  }

  let markAllGen = 0;

  async function markAllFeedRead() {
    if (markingAllRead || (unreadFeedChannels.length === 0 && unreadLocalChannels.length === 0)) return;
    markingAllRead = true;
    const slotSnap = accountSlot;
    const opGen = ++markAllGen;
    let marked = 0;
    try {
      const targets = [...unreadFeedChannels];
      for (const ch of targets) {
        if (!alive || accountSlot !== slotSnap || opGen !== markAllGen) return;
        try {
          await api.markRead(ch.id, slotSnap);
          if (!alive || accountSlot !== slotSnap || opGen !== markAllGen) return;
          onmarkread?.(ch.id, slotSnap);
          marked += 1;
        } catch {
          // Continue marking remaining channels.
        }
      }
      const localTargets = [...unreadLocalChannels];
      for (const lc of localTargets) {
        if (!alive || accountSlot !== slotSnap || opGen !== markAllGen) return;
        try {
          await api.markLocalChannelRead(lc.peerId, slotSnap);
          if (!alive || accountSlot !== slotSnap || opGen !== markAllGen) return;
          localChannels = localChannels.map((item) =>
            item.peerId === lc.peerId ? { ...item, unreadCount: 0 } : item,
          );
          marked += 1;
        } catch {
          // Continue marking remaining local channels.
        }
      }
      if (alive && accountSlot === slotSnap && opGen === markAllGen && marked > 0) {
        showToast(`Прочитано каналов: ${marked}`, "ok");
      }
    } finally {
      if (alive && opGen === markAllGen) markingAllRead = false;
    }
  }

  async function loadInitial() {
    const reqGen = ++generation;
    const slotSnap = accountSlot;
    loading = true;
    loadingMore = false;
    errorText = "";
    try {
      const [page, locals] = await Promise.all([
        api.channelFeed({
          slot: slotSnap,
          limit: PAGE_SIZE,
          peerId: selectedPeerId,
          includeArchived: settings.feedIncludeArchived,
        }),
        api.listLocalChannels(slotSnap).catch(() => [] as LocalChannelRow[]),
      ]);
      if (!alive || reqGen !== generation || accountSlot !== slotSnap) return;
      const cleaned = page.map((p) =>
        p.message.stripped ? { ...p, message: { ...p.message, stripped: null } } : p,
      );
      posts = cleaned;
      localChannels = Array.isArray(locals) ? locals : [];
      mergeKnownChannels(cleaned);
      hasMore = page.length === PAGE_SIZE;
    } catch (err) {
      if (!alive || reqGen !== generation) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && reqGen === generation) loading = false;
    }
  }

  async function loadMore() {
    if (loading || loadingMore || !hasMore || posts.length === 0) return;
    const reqGen = ++generation;
    const slotSnap = accountSlot;
    const last = posts[posts.length - 1];
    loadingMore = true;
    errorText = "";
    try {
      const page = await api.channelFeed({
        slot: slotSnap,
        limit: PAGE_SIZE,
        beforeDate: last.message.date,
        beforeId: last.message.id,
        beforePeerId: last.peerId,
        peerId: selectedPeerId,
        includeArchived: settings.feedIncludeArchived,
      });
      if (!alive || reqGen !== generation || accountSlot !== slotSnap) return;
      const existingKeys = new Set(posts.map((p) => `${p.peerId}:${p.message.id}`));
      const fresh = page
        .filter((p) => !existingKeys.has(`${p.peerId}:${p.message.id}`))
        .map((p) => (p.message.stripped ? { ...p, message: { ...p.message, stripped: null } } : p));
      posts = [...posts, ...fresh];
      mergeKnownChannels(fresh);
      hasMore = page.length === PAGE_SIZE;
    } catch (err) {
      if (!alive || reqGen !== generation || accountSlot !== slotSnap) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && reqGen === generation && accountSlot === slotSnap) loadingMore = false;
    }
  }

  async function handleRefreshLocal() {
    if (refreshing) return;
    const slotSnap = accountSlot;
    refreshing = true;
    errorText = "";
    try {
      await api.refreshLocalChannels(slotSnap);
      if (!alive || accountSlot !== slotSnap) return;
      await loadInitial();
    } catch (err) {
      if (!alive || accountSlot !== slotSnap) return;
      errorText = err instanceof Error ? err.message : String(err);
    } finally {
      if (alive && accountSlot === slotSnap) refreshing = false;
    }
  }

  function mediaBadge(kind: string): string | null {
    switch (kind) {
      case "photo":
        return "Фото";
      case "video":
        return "Видео";
      case "round":
        return "Видеосообщение";
      case "voice":
        return "Голосовое";
      case "audio":
        return "Аудио";
      case "file":
        return "Файл";
      case "poll":
        return "Опрос";
      case "sticker":
        return "Стикер";
      default:
        return null;
    }
  }

  // Reload feed if the active account slot changes while the modal is open.
  // svelte-ignore state_referenced_locally
  let loadedSlot = accountSlot;
  $effect(() => {
    if (accountSlot !== loadedSlot) {
      loadedSlot = accountSlot;
      markAllGen += 1;
      markingAllRead = false;
      refreshing = false;
      loadingMore = false;
      posts = [];
      hasMore = false;
      knownChannels = [];
      localChannels = [];
      selectedPeerId = null;
      void loadInitial();
    }
  });

  onMount(() => {
    invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      if (alive && panelEl && !panelEl.contains(document.activeElement)) {
        panelEl.focus();
      }
    });
    void loadInitial();
  });

  onDestroy(() => {
    alive = false;
    generation += 1;
    const ret = invokerEl;
    invokerEl = null;
    if (ret?.isConnected) void tick().then(() => ret.focus());
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panelEl ?? undefined);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="channel-feed-wrap">
  <div class="backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal channel-feed-modal glass-panel"
    role="dialog"
    aria-modal="true"
    aria-label="Лента каналов"
    tabindex="-1"
    bind:this={panelEl}
    use:liquidGlass={{ radius: 22, tier: "panel" }}
  >
    <header class="feed-head">
      <div class="feed-title-wrap">
        <Icon name="sparkle" size={18} />
        <h2>Лента каналов</h2>
        {#if totalUnread > 0}
          <span class="feed-unread-pill" title="Непрочитанных сообщений в видимых каналах">{totalUnread}</span>
        {/if}
      </div>
      <div class="feed-head-actions">
        {#if totalUnread > 0}
          <button
            type="button"
            class="ghost small"
            use:squish={{ dragPull: true, scale: 0.95 }}
            disabled={markingAllRead}
            onclick={() => void markAllFeedRead()}
          >
            {markingAllRead ? "Отметка…" : "Прочитать все"}
          </button>
        {/if}
        <button
          type="button"
          class="ghost small"
          use:squish={{ dragPull: true, scale: 0.95 }}
          disabled={refreshing || loading}
          onclick={handleRefreshLocal}
        >
          {refreshing ? "Обновление…" : "Обновить локальные"}
        </button>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={onclose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    <div class="feed-controls">
      <div class="feed-search-bar">
        <label class="feed-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            class="os-input"
            placeholder="Поиск по ленте…"
            bind:value={searchQuery}
          />
        </label>
        <button
          type="button"
          class="feed-chip"
          class:on={settings.feedIncludeArchived}
          aria-pressed={settings.feedIncludeArchived}
          onclick={() => {
            settings.feedIncludeArchived = !settings.feedIncludeArchived;
            saveSettings();
            void loadInitial();
          }}
        >Архивные</button>
        <button
          type="button"
          class="feed-chip"
          class:on={showCategoryCreator}
          onclick={() => (showCategoryCreator = !showCategoryCreator)}
        >+ Категория</button>
        {#if settings.feedHiddenPeers.length > 0}
          <button
            type="button"
            class="feed-chip"
            class:on={showHiddenManager}
            onclick={() => (showHiddenManager = !showHiddenManager)}
          >Скрытые ({settings.feedHiddenPeers.length})</button>
        {/if}
      </div>

      {#if settings.feedCategories.length > 0}
        <div class="feed-chips" aria-label="Категории ленты">
          <button
            type="button"
            class="feed-chip"
            class:on={selectedCategoryId === null}
            onclick={() => selectCategory(null)}
          >Все категории</button>
          {#each settings.feedCategories as cat (cat.id)}
            <span class="feed-cat-wrap">
              <button
                type="button"
                class="feed-chip"
                class:on={selectedCategoryId === cat.id}
                onclick={() => selectCategory(cat.id)}
              >{cat.emoji} {cat.name}</button>
              <button
                type="button"
                class="feed-chip-x"
                aria-label={`Удалить категорию ${cat.name}`}
                onclick={() => deleteCategory(cat.id)}
              >×</button>
            </span>
          {/each}
        </div>
      {/if}

      {#if showCategoryCreator}
        <div class="feed-editor-box">
          <div class="feed-editor-row">
            <input
              type="text"
              class="os-input feed-emoji-in"
              maxlength="4"
              aria-label="Эмодзи категории"
              bind:value={newCatEmoji}
            />
            <input
              type="text"
              class="os-input"
              placeholder="Название категории (напр. Новости)"
              bind:value={newCatName}
            />
            <button
              type="button"
              class="ghost small"
              disabled={!newCatName.trim() || newCatPeers.size === 0}
              onclick={createCategory}
            >Создать</button>
          </div>
          <div class="feed-editor-peers">
            {#each knownChannels as ch (ch.peerId)}
              <label class="feed-peer-pick">
                <input
                  type="checkbox"
                  checked={newCatPeers.has(ch.peerId)}
                  onchange={(e) => {
                    const next = new Set(newCatPeers);
                    if (e.currentTarget.checked) next.add(ch.peerId);
                    else next.delete(ch.peerId);
                    newCatPeers = next;
                  }}
                />
                <span>{settings.zalgoFilter ? sanitizeDisplayLabel(ch.title) : ch.title}</span>
              </label>
            {/each}
          </div>
        </div>
      {/if}

      {#if showHiddenManager && settings.feedHiddenPeers.length > 0}
        <div class="feed-editor-box">
          <span class="feed-subnote">Скрытые каналы (нажмите, чтобы вернуть в ленту):</span>
          <div class="feed-chips">
            {#each settings.feedHiddenPeers as hid (hid)}
              {@const found = hiddenChannels.find((c) => c.peerId === hid)}
              <button
                type="button"
                class="feed-chip"
                onclick={() => unhideChannel(hid)}
              >
                {found ? (settings.zalgoFilter ? sanitizeDisplayLabel(found.title) : found.title) : `ID ${hid}`} ↺
              </button>
            {/each}
          </div>
        </div>
      {/if}

      {#if channelChips.length > 0}
        <div class="feed-chips" role="tablist" aria-label="Фильтр по каналу">
          <button
            type="button"
            class="feed-chip"
            class:on={selectedPeerId === null}
            onclick={() => {
              selectedPeerId = null;
              void loadInitial();
            }}
          >Все каналы</button>
          {#each channelChips as ch (ch.peerId)}
            <span class="feed-cat-wrap">
              <button
                type="button"
                class="feed-chip"
                class:on={selectedPeerId === ch.peerId}
                title="ЛКМ — фильтр, × — скрыть из ленты"
                onclick={() => {
                  selectedPeerId = ch.peerId;
                  void loadInitial();
                }}
              >
                {settings.zalgoFilter ? sanitizeDisplayLabel(ch.title) : ch.title}
                {#if ch.isLocal}<span class="chip-tag">лок.</span>{/if}
              </button>
              <button
                type="button"
                class="feed-chip-x"
                title="Скрыть канал из ленты"
                aria-label={`Скрыть ${ch.title} из ленты`}
                onclick={() => hideChannel(ch.peerId)}
              >×</button>
            </span>
          {/each}
        </div>
      {/if}
    </div>

    {#if errorText}
      <p class="feed-error" role="alert">{errorText}</p>
    {/if}

    <div class="feed-list">
      {#if loading && posts.length === 0}
        <p class="feed-empty">Загрузка ленты…</p>
      {:else if visiblePosts.length === 0}
        <p class="feed-empty">Постов в кэше пока нет. Откройте каналы или добавьте локальные.</p>
        {#if hasMore}
          <button
            type="button"
            class="ghost load-more-btn"
            disabled={loadingMore}
            onclick={loadMore}
          >
            {loadingMore ? "Загрузка…" : "Показать ещё"}
          </button>
        {/if}
      {:else}
        {#each visiblePosts as post (`${post.peerId}:${post.message.id}`)}
          {@const badge = mediaBadge(post.message.kind)}
          <button
            type="button"
            class="feed-card"
            onclick={() => {
              if (accountSlot === loadedSlot) onopenpost(post);
            }}
          >
            <div class="feed-card-top">
              <div class="feed-card-source">
                <strong>{settings.zalgoFilter ? sanitizeDisplayLabel(post.peerTitle) : post.peerTitle}</strong>
                {#if post.isLocal}
                  <span class="local-pill">Локальный</span>
                {/if}
              </div>
              <time class="feed-card-date">
                {formatDay(post.message.date)} · {formatTime(post.message.date)}
              </time>
            </div>
            {#if badge}
              <span class="media-badge">{badge}</span>
            {/if}
            <p class="feed-card-body">
              {(settings.zalgoFilter ? stripZalgo(post.message.text) : post.message.text) || post.message.fileName || "Медиасообщение"}
            </p>
            <div class="feed-card-foot">
              <span class="open-hint">Открыть пост</span>
              {#if (post.message.forwards ?? 0) > 0}
                <span class="forwards-meta">
                  <Icon name="forward" size={13} />
                  {post.message.forwards}
                </span>
              {/if}
            </div>
          </button>
        {/each}
        {#if hasMore}
          <button
            type="button"
            class="ghost load-more-btn"
            disabled={loadingMore}
            onclick={loadMore}
          >
            {loadingMore ? "Загрузка…" : "Показать ещё"}
          </button>
        {/if}
      {/if}
    </div>
  </div>
</div>

<style>
  .channel-feed-wrap {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    background: var(--scrim);
  }

  .channel-feed-modal {
    position: relative;
    z-index: 1;
    width: min(680px, 100%);
    max-height: min(84vh, 760px);
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: var(--space-5, 20px);
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge, var(--border));
    color: var(--text);
    overflow: hidden;
    outline: none;
  }

  .feed-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .feed-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .feed-title-wrap h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }

  .feed-head-actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .feed-controls {
    flex: 0 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .feed-search {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 12%);
    background: color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    color: var(--text-dim);
  }

  :global(:root[data-theme="light"]) .feed-search {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
  }

  .feed-search input {
    border: none;
    background: transparent;
    width: 100%;
    padding: 8px 0;
    color: var(--text);
    outline: none;
    font: inherit;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .feed-chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
  }

  .feed-chip {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, var(--border));
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .feed-chip.on {
    background: color-mix(in oklch, var(--accent) 22%, transparent);
    border-color: var(--accent);
  }

  .chip-tag {
    font-size: 10.5px;
    opacity: 0.72;
  }

  .feed-error {
    flex: none;
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #e5484d);
  }

  .feed-list {
    flex: 1;
    min-height: 160px;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-right: 4px;
  }

  .feed-empty {
    margin: 28px auto;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
  }

  .feed-card {
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border-radius: var(--radius-control, 14px);
    border: 1px solid rgb(255 255 255 / 11%);
    background: color-mix(in srgb, var(--bg-raised) 80%, rgb(var(--glass-rgb, 16 22 34) / 72%));
    color: var(--text);
    font: inherit;
    cursor: pointer;
    transition: border-color 140ms ease, background 140ms ease;
    content-visibility: auto;
    contain-intrinsic-size: auto 110px;
  }

  :global(:root[data-theme="light"]) .feed-card {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 10%);
  }

  .feed-card:hover {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised));
  }

  .feed-card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .feed-card-source {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .feed-card-source strong {
    font-weight: 650;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .local-pill,
  .media-badge {
    align-self: flex-start;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    background: color-mix(in oklch, var(--accent) 18%, transparent);
    color: var(--link);
  }

  .feed-card-date {
    flex-shrink: 0;
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .feed-card-body {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.42;
    display: -webkit-box;
    line-clamp: 4;
    -webkit-line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .feed-card-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .open-hint {
    color: var(--link);
    font-weight: 500;
  }

  .forwards-meta {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .load-more-btn {
    align-self: center;
    margin: 6px 0 4px;
  }
  .feed-unread-pill {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text, #fff);
  }
  .feed-search-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .feed-search-bar .feed-search {
    flex: 1;
    min-width: 180px;
  }
  .feed-cat-wrap {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }
  .feed-chip-x {
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    min-width: 26px;
    min-height: 26px;
    padding: 0 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    border-radius: 6px;
  }
  .feed-chip-x:hover {
    color: var(--danger, #ff7b7b);
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }
  .feed-editor-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--text) 5%, transparent);
    border: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
  }
  .feed-editor-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .feed-emoji-in {
    width: 48px;
    text-align: center;
  }
  .feed-editor-peers {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    max-height: 100px;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .feed-peer-pick {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }
  @media (prefers-reduced-motion: reduce) {
    .feed-card {
      transition: none;
    }
  }
  .feed-subnote {
    font-size: 12px;
    color: var(--text-dim);
  }
</style>
