<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api, describeError, formatCount, formatDay, formatTime, type Dialog, type FeedPost, type LocalChannelRow, type RecommendedChannel } from "./ipc";
  import Icon, { type IconName } from "./Icon.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { showToast } from "./notify.svelte";
  import { normalizeListQuery } from "./listSearch";
  import { screenMask } from "./streamer";
  import { scrollStripWithWheel } from "./smoothScroll";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { saveSettingsOnly, settings, settingsStorage, type FeedCategory } from "./settings.svelte";
  import { maskMessageSpoilers } from "./spoilerPreview";
  import { sanitizeDisplayLabel, stripZalgo } from "./textSanitize";

  let {
    accountSlot,
    dialogs = [],
    onmarkread,
    onlocalchannels,
    onlocalread,
    onopenpost,
    onclose,
  }: {
    accountSlot: string;
    dialogs?: Dialog[];
    onmarkread?: (peerId: number, slot: string, snapshot: Dialog) => void;
    onlocalchannels?: (rows: LocalChannelRow[]) => void;
    onlocalread?: (snapshot: LocalChannelRow) => void;
    onopenpost: (post: FeedPost) => void;
    onclose: () => void;
  } = $props();

  const PAGE_SIZE = 40;
  const MAX_FILTER_SCAN_PAGES = 5;
  // Keep the feed bounded even when a user repeatedly asks for older pages.
  // The server cursor remains valid for a refresh, while this view avoids
  // retaining an unbounded number of rich message objects in the WebView.
  const MAX_RETAINED_POSTS = 800;

  const mask = screenMask();
  const masked = $derived(mask.enabled());
  let posts = $state.raw<FeedPost[]>([]);
  let listEl = $state<HTMLDivElement>();
  let retry = $state<"initial" | "more" | "refresh" | null>(null);
  let notice = $state("");
  const describe = (err: unknown) => err instanceof Error ? err.message : describeError(err);
  let loading = $state(false);
  let loadingMore = $state(false);
  let refreshing = $state(false);
  let markingAllRead = $state(false);
  let errorText = $state("");
  let searchQuery = $state("");
  let selectedPeerId = $state<number | null>(null);
  let selectedCategoryId = $state<string | null>(null);
  type Section = "hidden" | "editor" | "recommendations";
  let section = $state<Section | null>(null);
  let sectionButton: HTMLButtonElement | null = null;
  let nameInput = $state<HTMLInputElement>();
  function toggleSection(next: Section, trigger: HTMLButtonElement) {
    section = section === next ? null : next;
    sectionButton = trigger;
    if (section === "editor") void tick().then(() => {
      if (!masked && section === "editor") nameInput?.focus();
    });
  }
  let recLoading = $state(false);
  let recError = $state("");
  let recommendations = $state<RecommendedChannel[]>([]);
  let recSeq = 0;
  // svelte-ignore state_referenced_locally
  let loadedSlot = accountSlot;

  async function loadRecommendations() {
    if (masked || section !== "recommendations" || accountSlot !== loadedSlot) return;
    const seq = ++recSeq;
    const slot = accountSlot;
    recLoading = true;
    recError = "";
    try {
      const list = await api.channelRecommendations(recommendationPeer, slot);
      if (!alive || slot !== accountSlot || seq !== recSeq || masked) return;
      recommendations = [...new Map((list ?? []).map((ch) => [ch.id, ch])).values()];
    } catch (err) {
      if (!alive || slot !== accountSlot || seq !== recSeq || masked) return;
      recError = describe(err);
    } finally {
      if (alive && seq === recSeq) recLoading = false;
    }
  }

  $effect(() => {
    if (!masked && section === "recommendations" && accountSlot === loadedSlot) void loadRecommendations();
    else ++recSeq;
  });

  $effect(() => {
    if (masked) {
      ++markAllGen;
      markingAllRead = false;
    }
  });

  let newCatEmoji = $state("📰");
  let newCatName = $state("");
  let newCatPeers = $state<Set<number>>(new Set());
  type Source = { peerId: number; title: string; isLocal: boolean };
  let discovered = $state.raw<Source[]>([]);
  let localChannels = $state.raw<LocalChannelRow[]>([]);
  let hasMore = $state(false);
  let historyLimitReached = $state(false);
  let generation = 0;

  let wrapEl = $state<HTMLDivElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let invokerEl: HTMLElement | null = null;
  let alive = true;

  const joinedChannelIds = $derived(
    new Set(dialogs.filter((d) => d.kind === "channel").map((d) => d.id)),
  );

  function mergeKnownChannels(items: FeedPost[]) {
    const map = new Map(discovered.map((c) => [c.peerId, c]));
    for (const post of items) {
      map.set(post.peerId, { peerId: post.peerId, title: post.peerTitle, isLocal: post.isLocal });
    }
    discovered = Array.from(map.values());
  }

  const knownChannels = $derived.by(() => {
    const map = new Map<number, Source>();
    for (const d of dialogs) {
      if (d.kind === "channel" && (settings.feedIncludeArchived || !d.archived)) {
        map.set(d.id, { peerId: d.id, title: d.title, isLocal: false });
      }
    }
    for (const ch of localChannels) {
      if (!joinedChannelIds.has(ch.peerId)) map.set(ch.peerId, { peerId: ch.peerId, title: ch.title, isLocal: true });
    }
    for (const item of discovered) {
      if (!map.has(item.peerId) && !joinedChannelIds.has(item.peerId)) map.set(item.peerId, item);
    }
    return Array.from(map.values());
  });

  // Page merges and unread counters must not repeat a network request.
  const recommendationPeer = $derived(selectedPeerId !== null &&
    !knownChannels.find((c) => c.peerId === selectedPeerId)?.isLocal ? selectedPeerId : null);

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

  // Cards are previews, not consent to reveal a post's spoilers.
  function feedCardText(message: FeedPost["message"]): string {
    let text = maskMessageSpoilers(message);
    if (!text && message.kind === "todo") {
      const todo = message.todo;
      text = todo ? [
        maskMessageSpoilers({ text: todo.title, entities: todo.titleEntities }),
        ...todo.items.flatMap((item) => {
          const maskedItem = maskMessageSpoilers(item);
          return maskedItem.trim() ? [`${item.completed ? "☑ " : "☐ "}${maskedItem}`] : [];
        }),
      ].filter((line) => line.trim()).join("\n") : "Список дел";
      if (!text) text = "Список дел";
    }
    const display = settings.zalgoFilter ? stripZalgo(text) : text;
    return display || (message.kind === "todo" ? "Список дел" : message.fileName) || "Медиасообщение";
  }

  const postCardTexts = $derived.by(() => {
    void settings.zalgoFilter;
    const map = new Map<string, string>();
    for (const post of posts) {
      map.set(`${post.peerId}:${post.message.id}`, feedCardText(post.message));
    }
    return map;
  });

  function cachedFeedCardText(post: FeedPost): string {
    return postCardTexts.get(`${post.peerId}:${post.message.id}`) ?? feedCardText(post.message);
  }

  const visiblePosts = $derived.by(() => {
    const q = normalizeListQuery(searchQuery);
    const catPeers = activeCategory ? new Set(activeCategory.peerIds) : null;
    return posts.filter((post) => {
      if (hiddenSet.has(post.peerId)) return false;
      if (catPeers && !catPeers.has(post.peerId)) return false;
      if (selectedPeerId !== null && post.peerId !== selectedPeerId) return false;
      if (!q) return true;
      return (
        normalizeListQuery(post.peerTitle).includes(q) ||
        normalizeListQuery(cachedFeedCardText(post)).includes(q) ||
        (post.message.kind !== "todo" && normalizeListQuery(post.message.fileName).includes(q))
      );
    });
  });

  const hasActiveFilter = $derived(
    Boolean(
      searchQuery.trim() ||
        activeCategory ||
        selectedPeerId !== null ||
        (posts.length > 0 && settings.feedHiddenPeers.length > 0),
    ),
  );

  let saveFailed = $state(false);

  function saveFeedPreference<K extends "feedCategories" | "feedHiddenPeers" | "feedIncludeArchived">(
    key: K, value: (typeof settings)[K],
  ): boolean {
    const previous = settings[key];
    settings[key] = value;
    saveSettingsOnly();
    saveFailed = settingsStorage.failed;
    if (saveFailed) settings[key] = previous;
    return !saveFailed;
  }

  function hideChannel(peerId: number) {
    if (!settings.feedHiddenPeers.includes(peerId)) {
      if (settings.feedHiddenPeers.length >= 500) {
        showToast("Можно скрыть не больше 500 каналов");
        return;
      }
      if (!saveFeedPreference("feedHiddenPeers", [...settings.feedHiddenPeers, peerId])) return;
    }
    if (selectedPeerId === peerId) {
      selectedPeerId = null;
      void loadInitial();
    }
  }

  function unhideChannel(peerId: number) {
    if (saveFeedPreference("feedHiddenPeers", settings.feedHiddenPeers.filter((id) => id !== peerId)) &&
      settings.feedHiddenPeers.length === 0) section = null;
  }

  function selectCategory(catId: string | null) {
    const hadPeer = selectedPeerId !== null;
    selectedCategoryId = catId;
    selectedPeerId = null;
    if (listEl) listEl.scrollTop = 0;
    if (hadPeer) void loadInitial();
  }

  function selectChannel(peer: number | null) {
    if (selectedPeerId === peer) return;
    if (peer !== null && activeCategory && !activeCategory.peerIds.includes(peer)) selectedCategoryId = null;
    selectedPeerId = peer;
    void loadInitial();
  }

  function toggleArchive() {
    if (!saveFeedPreference("feedIncludeArchived", !settings.feedIncludeArchived)) return;
    if (!settings.feedIncludeArchived && dialogs.some((d) => d.id === selectedPeerId && d.archived)) {
      selectedPeerId = null;
    }
    discovered = [];
    void loadInitial();
  }

  function createCategory() {
    const name = [...newCatName.trim()].slice(0, 32).join("");
    if (masked || !name || !newCatPeers.size || newCatPeers.size > 200) return;
    if (settings.feedCategories.length >= 20) {
      showToast("Можно создать не больше 20 категорий");
      return;
    }
    const emoji = [...newCatEmoji.trim()].slice(0, 8).join("") || "📁";
    const cat: FeedCategory = {
      id: `cat-${Date.now().toString(36)}`,
      name,
      emoji,
      peerIds: [...newCatPeers].slice(0, 200),
    };
    if (!saveFeedPreference("feedCategories", [...settings.feedCategories, cat])) return;
    selectCategory(cat.id);
    newCatName = "";
    newCatPeers = new Set();
    section = null;
    sectionButton?.focus();
  }

  function deleteCategory(id: string) {
    if (!saveFeedPreference("feedCategories", settings.feedCategories.filter((c) => c.id !== id))) return;
    if (selectedCategoryId === id) selectedCategoryId = null;
  }

  let markAllGen = 0;
  let localLoadSeq = 0;
  let localLoad = $state<"loading" | "failed" | "ready">("loading");

  async function loadLocalChannels(slotSnap: string) {
    const seq = ++localLoadSeq;
    const current = () => alive && accountSlot === slotSnap && seq === localLoadSeq;
    localLoad = "loading";
    try {
      const list = await api.listLocalChannels(slotSnap);
      if (!current()) return;
      localChannels = Array.isArray(list) ? list : [];
      if (Array.isArray(list)) onlocalchannels?.(list);
      localLoad = "ready";
    } catch {
      if (current()) localLoad = "failed";
    }
  }

  async function markAllFeedRead() {
    if (masked || markingAllRead || refreshing || localLoad !== "ready" || !totalUnread) return;
    markingAllRead = true;
    notice = "";
    const slot = accountSlot;
    const op = ++markAllGen;
    const current = () => alive && !masked && slot === accountSlot && op === markAllGen;
    const targets = unreadFeedChannels;
    const locals = unreadLocalChannels;
    let marked = 0;
    let failed = 0;
    try {
      for (const ch of targets) {
        if (!current()) return;
        try {
          await api.markRead(ch.id, slot);
          if (!current()) return;
          onmarkread?.(ch.id, slot, ch);
          ++marked;
        } catch {
          ++failed;
        }
      }
      for (const lc of locals) {
        if (!current()) return;
        try {
          const applied = await api.markLocalChannelRead(lc.peerId, lc.subscriptionId, lc.readThroughId, slot);
          if (!current()) return;
          if (!applied) continue;
          ++localLoadSeq;
          localChannels = localChannels.map((item) =>
            item.peerId === lc.peerId && item.subscriptionId === lc.subscriptionId &&
            item.readThroughId === lc.readThroughId && item.unreadCount === lc.unreadCount
              ? { ...item, unreadCount: 0 } : item,
          );
          // Main may already have a newer subscription. Send only the read snapshot.
          onlocalread?.(lc);
          ++marked;
        } catch {
          ++failed;
        }
      }
      if (!current()) return;
      if (locals.length) void loadLocalChannels(slot);
      if (failed) notice = `Прочитано каналов: ${marked}. Не удалось отметить: ${failed}.`;
      else if (marked) showToast(`Прочитано каналов: ${marked}`, "ok");
    } finally {
      if (alive && op === markAllGen) markingAllRead = false;
    }
  }

  function uniquePosts(page: FeedPost[], previous: FeedPost[] = []) {
    const keys = new Set(previous.map((post) => post.peerId + ":" + post.message.id));
    const result: FeedPost[] = [];
    for (const post of page) {
      const key = post.peerId + ":" + post.message.id;
      if (keys.has(key)) continue;
      keys.add(key);
      result.push(post.message.stripped ? { ...post, message: { ...post.message, stripped: null } } : post);
    }
    return result;
  }

  async function loadInitial(includeLocal = false) {
    const reqGen = ++generation;
    const slot = accountSlot;
    loading = true;
    loadingMore = false;
    hasMore = false;
    historyLimitReached = false;
    errorText = "";
    retry = null;
    // A different filter needs its own page and cursor, even if this request fails.
    posts = [];
    if (listEl) listEl.scrollTop = 0;
    if (includeLocal) void loadLocalChannels(slot);
    try {
      const page = await api.channelFeed({ slot, limit: PAGE_SIZE, peerId: selectedPeerId,
        includeArchived: settings.feedIncludeArchived });
      if (!alive || reqGen !== generation || accountSlot !== slot) return;
      posts = uniquePosts(page ?? []);
      mergeKnownChannels(posts);
      hasMore = page?.length === PAGE_SIZE && posts.length < MAX_RETAINED_POSTS;
      historyLimitReached = posts.length >= MAX_RETAINED_POSTS;
    } catch (err) {
      if (!alive || reqGen !== generation || accountSlot !== slot) return;
      errorText = describe(err);
      retry = "initial";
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
    retry = null;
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
      const fresh = uniquePosts(page ?? [], posts);
      const retained = [...posts, ...fresh].slice(0, MAX_RETAINED_POSTS);
      posts = retained;
      mergeKnownChannels(fresh);
      historyLimitReached = posts.length >= MAX_RETAINED_POSTS;
      hasMore = !historyLimitReached && fresh.length > 0 && page.length === PAGE_SIZE;
    } catch (err) {
      if (!alive || reqGen !== generation || accountSlot !== slotSnap) return;
      errorText = describe(err);
      retry = "more";
    } finally {
      if (alive && reqGen === generation && accountSlot === slotSnap) loadingMore = false;
    }
  }

  async function searchOlderPosts() {
    if (loading || loadingMore || !hasMore || posts.length === 0) return;
    const slotSnap = accountSlot;
    const querySnap = searchQuery;
    const catSnap = selectedCategoryId;
    const peerSnap = selectedPeerId;
    for (let pageCount = 0; pageCount < MAX_FILTER_SCAN_PAGES; pageCount += 1) {
      if (
        !alive ||
        accountSlot !== slotSnap ||
        searchQuery !== querySnap ||
        selectedCategoryId !== catSnap ||
        selectedPeerId !== peerSnap ||
        !hasMore ||
        visiblePosts.length > 0 ||
        errorText
      ) {
        break;
      }
      await loadMore();
    }
  }

  let refreshSeq = 0;

  async function handleRefreshLocal() {
    if (refreshing || markingAllRead || masked) return;
    const slotSnap = accountSlot;
    const seq = ++refreshSeq;
    refreshing = true;
    errorText = "";
    try {
      const result = await api.refreshLocalChannels(slotSnap);
      if (!alive || accountSlot !== slotSnap || seq !== refreshSeq) return;
      notice = result?.floodWaitSec != null ? "Пауза перед следующим обновлением — " + result.floodWaitSec + " с" : "";
      await loadInitial(true);
    } catch (err) {
      if (!alive || accountSlot !== slotSnap || seq !== refreshSeq) return;
      errorText = describe(err);
      retry = "refresh";
    } finally {
      if (alive && accountSlot === slotSnap && seq === refreshSeq) refreshing = false;
    }
  }

  function mediaBadge(kind: string): { label: string; icon: IconName } | null {
    switch (kind) {
      case "photo":
        return { label: "Фото", icon: "image" };
      case "video":
        return { label: "Видео", icon: "video" };
      case "round":
        return { label: "Видеосообщение", icon: "video" };
      case "voice":
        return { label: "Голосовое", icon: "mic" };
      case "audio":
        return { label: "Аудио", icon: "music" };
      case "file":
        return { label: "Файл", icon: "file" };
      case "poll":
        return { label: "Опрос", icon: "poll" };
      case "sticker":
        return { label: "Стикер", icon: "sticker" };
      default:
        return null;
    }
  }

  // Reload feed if the active account slot changes while the modal is open.
  $effect(() => {
    if (accountSlot !== loadedSlot) {
      loadedSlot = accountSlot;
      markAllGen += 1;
      refreshSeq += 1;
      recSeq += 1;
      recommendations = [];
      recError = "";
      recLoading = false;
      section = null;
      sectionButton = null;
      notice = "";
      selectedCategoryId = null;
      searchQuery = "";
      newCatName = "";
      newCatEmoji = "📰";
      newCatPeers = new Set();
      saveFailed = false;
      markingAllRead = false;
      refreshing = false;
      loadingMore = false;
      posts = [];
      hasMore = false;
    historyLimitReached = false;
      discovered = [];
      localChannels = [];
      selectedPeerId = null;
      untrack(() => void loadInitial(true));
    }
  });

  onMount(() => {
    invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      if (alive && panelEl && !panelEl.contains(document.activeElement)) {
        panelEl.focus();
      }
    });
    void loadInitial(true);
  });

  onDestroy(() => {
    alive = false;
    generation += 1;
    const ret = invokerEl;
    invokerEl = null;
    if (ret?.isConnected) void tick().then(() => {
      if (document.activeElement === document.body && ret.isConnected) ret.focus();
    });
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      (event.key !== "Escape" && event.key !== "Tab") || panelEl?.closest("[inert]") ||
      overlayAboveDrawerOpen(wrapEl ?? panelEl?.parentElement)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (section && !masked) {
        section = null;
        sectionButton?.focus();
      } else onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panelEl ?? undefined);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="channel-feed-wrap channel-feed-modal" bind:this={wrapEl}>
  <div class="backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="channel-feed-panel glass-panel"
    role="dialog"
    aria-modal="true"
    aria-label="Лента каналов"
    tabindex="-1"
    bind:this={panelEl}
    use:liquidGlass={{ radius: 22, tier: "panel" }}
  >
    <header class="feed-head">
      <div class="feed-title-wrap">
        <Icon name="layers" size={18} />
        <h2>Лента каналов</h2>
        {#if !masked && localLoad === "ready" && totalUnread > 0}
          <span class="feed-unread-pill" title="Непрочитанных сообщений в видимых каналах">{formatCount(totalUnread)}</span>
        {/if}
      </div>
      <div class="feed-head-actions">
        {#if !masked && totalUnread > 0}
          <button
            type="button"
            class="ghost small feed-action ui-hit-target"
            use:squish={{ dragPull: true, scale: 0.95 }}
            title="Прочитать все"
            aria-label={markingAllRead ? "Отметка…" : "Прочитать все"}
            disabled={markingAllRead || refreshing || localLoad !== "ready"}
            aria-busy={markingAllRead}
            onclick={() => void markAllFeedRead()}
          >
            <Icon name={markingAllRead ? "loading-ring" : "read"} size={15} tone="solid" />
            <span>{markingAllRead ? "Отметка…" : "Прочитать все"}</span>
          </button>
        {/if}
        {#if !masked}
          <button
            type="button"
            class="ghost small feed-action ui-hit-target"
            title="Обновить локальные"
            aria-label={refreshing ? "Обновление…" : "Обновить локальные"}
            use:squish={{ dragPull: true, scale: 0.95 }}
            disabled={refreshing || loading || markingAllRead}
            aria-busy={refreshing}
            onclick={handleRefreshLocal}
          >
            <Icon name={refreshing ? "loading-ring" : "refresh"} size={15} tone="solid" />
            <span>{refreshing ? "Обновление…" : "Обновить локальные"}</span>
          </button>
        {/if}
      </div>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    {#if masked}
      <div class="feed-masked" role="status">
        <Icon name="eye-off" size={26} />
        <p>Публикации скрыты в режиме стримера</p>
      </div>
    {:else}
    <div class="feed-controls" class:expanded={section !== null}>
      <div class="feed-search-bar">
        <label class="feed-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            class="os-input"
            aria-label="Поиск по ленте"
            placeholder="Поиск по ленте…"
            bind:value={searchQuery}
          />
        </label>
        <button
          type="button"
          class="feed-chip"
          class:on={settings.feedIncludeArchived}
          aria-pressed={settings.feedIncludeArchived}
          onclick={toggleArchive}
          title="Включить архивные каналы"
          aria-label="Архивные"
        ><Icon name="archive" size={17} tone="solid" /><span>Архивные</span></button>
        <button
          type="button"
          class="feed-chip"
          class:on={section === "editor"}
          aria-expanded={section === "editor"}
          onclick={(e) => toggleSection("editor", e.currentTarget)}
          title="Создать категорию"
          aria-label="Категория"
        ><Icon name="plus" size={17} tone="solid" /><span>Категория</span></button>
        <button
          type="button"
          class="feed-chip"
          class:on={section === "recommendations"}
          aria-expanded={section === "recommendations"}
          onclick={(e) => toggleSection("recommendations", e.currentTarget)}
          title="Рекомендации"
          aria-label="Рекомендации"
        ><Icon name="sparkle" size={17} tone="solid" /><span>Рекомендации</span></button>
        {#if settings.feedHiddenPeers.length > 0}
          <button
            type="button"
            class="feed-chip"
            class:on={section === "hidden"}
            aria-expanded={section === "hidden"}
            onclick={(e) => toggleSection("hidden", e.currentTarget)}
            title="Скрытые каналы"
            aria-label="Скрытые ({settings.feedHiddenPeers.length})"
          ><Icon name="eye-off" size={17} tone="solid" /><span>Скрытые ({settings.feedHiddenPeers.length})</span></button>
        {/if}
      </div>

      {#if section === "recommendations"}
        <div class="feed-recs-panel" aria-label="Рекомендованные каналы">
          {#if recLoading}
            <span class="feed-recs-state"><Icon name="loading-ring" size={14} /> Загружаю похожие каналы…</span>
          {:else if recError}
            <span class="feed-recs-state">{recError}</span>
            <button type="button" class="feed-chip" onclick={() => void loadRecommendations()}>Повторить</button>
          {:else if recommendations.length === 0}
            <span class="feed-recs-state">Нет рекомендаций для выбранного канала.</span>
          {:else}
            <div class="feed-recs-grid">
              {#each recommendations as ch (ch.id)}
                <button
                  type="button"
                  class="feed-rec-card"
                  title={ch.username ? `@${ch.username}` : ch.title}
                  aria-label={ch.username ? "Скопировать ссылку на «" + ch.title + "»" : ch.title}
                  onclick={async () => {
                    if (masked) return;
                    if (!ch.username) return showToast(ch.title);
                    const seq = recSeq;
                    const current = () => alive && !masked && seq === recSeq;
                    try {
                      await navigator.clipboard.writeText("https://t.me/" + ch.username);
                      if (current()) showToast("Ссылка на канал скопирована");
                    } catch {
                      if (current()) showToast("Не удалось скопировать ссылку", "error");
                    }
                  }}
                >
                  <span class="feed-rec-title">{sanitizeDisplayLabel(ch.title)}</span>
                  <span class="feed-rec-meta">
                    {#if ch.username}@{ch.username}{/if}
                    {#if ch.participantsCount} · {ch.participantsCount.toLocaleString("ru-RU")}{/if}
                  </span>
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      {#if settings.feedCategories.length > 0}
        <div class="feed-chips" role="group" onwheel={scrollStripWithWheel} aria-label="Категории ленты">
          <button
            type="button"
            class="feed-chip"
            class:on={selectedCategoryId === null}
            aria-pressed={selectedCategoryId === null}
            onclick={() => selectCategory(null)}
          >Все категории</button>
          {#each settings.feedCategories as cat (cat.id)}
            <span class="feed-cat-wrap">
              <button
                type="button"
                class="feed-chip"
                class:on={selectedCategoryId === cat.id}
                title={`${cat.emoji} ${cat.name}`}
                aria-pressed={selectedCategoryId === cat.id}
                onclick={() => selectCategory(cat.id)}
              ><span class="feed-chip-label">{cat.emoji} {cat.name}</span></button>
              <button
                type="button"
                class="feed-chip-x"
                aria-label={`Удалить категорию ${cat.name}`}
                onclick={() => deleteCategory(cat.id)}
              ><Icon name="close" size={14} tone="solid" /></button>
            </span>
          {/each}
        </div>
      {/if}

      {#if section === "editor"}
        <div class="feed-editor-box">
          <form class="feed-editor-row" onsubmit={(e) => { e.preventDefault(); createCategory(); }}>
            <input
              type="text"
              class="os-input feed-emoji-in"
              maxlength="16"
              aria-label="Эмодзи категории"
              bind:value={newCatEmoji}
            />
            <input
              type="text"
              class="os-input"
              aria-label="Название категории"
              bind:this={nameInput}
              maxlength="64"
              placeholder="Название категории"
              bind:value={newCatName}
            />
            <button
              type="submit"
              class="ghost small"
              disabled={!newCatName.trim() || newCatPeers.size === 0 || newCatPeers.size > 200}
            >Создать</button>
          </form>
          {#if newCatPeers.size >= 200}<span class="feed-subnote">Выбрано 200 каналов из 200</span>{/if}
          <div class="feed-editor-peers">
            {#each knownChannels as ch (ch.peerId)}
              <label class="feed-peer-pick">
                <input
                  type="checkbox"
                  checked={newCatPeers.has(ch.peerId)}
                  disabled={!newCatPeers.has(ch.peerId) && newCatPeers.size >= 200}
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

      {#if section === "hidden" && settings.feedHiddenPeers.length > 0}
        <div class="feed-editor-box">
          <span class="feed-subnote">Скрытые каналы (нажмите, чтобы вернуть в ленту):</span>
          <div class="feed-chips" onwheel={scrollStripWithWheel}>
            {#each settings.feedHiddenPeers as hid (hid)}
              {@const found = hiddenChannels.find((c) => c.peerId === hid)}
              <button
                type="button"
                class="feed-chip"
                title="Вернуть канал в ленту"
                onclick={() => unhideChannel(hid)}
              >
                <Icon name="eye" size={14} tone="solid" />
                {found ? (settings.zalgoFilter ? sanitizeDisplayLabel(found.title) : found.title) : `ID ${hid}`}
              </button>
            {/each}
          </div>
        </div>
      {/if}

      {#if channelChips.length > 0}
        <div class="feed-chips" role="group" onwheel={scrollStripWithWheel} aria-label="Фильтр по каналу">
          <button
            type="button"
            class="feed-chip"
            class:on={selectedPeerId === null}
            aria-pressed={selectedPeerId === null}
            onclick={() => selectChannel(null)}
          >Все каналы</button>
          {#each channelChips as ch (ch.peerId)}
            <span class="feed-cat-wrap">
              <button
                type="button"
                class="feed-chip"
                class:on={selectedPeerId === ch.peerId}
                title="Фильтровать по каналу"
                aria-pressed={selectedPeerId === ch.peerId}
                onclick={() => selectChannel(ch.peerId)}
              >
                <span class="feed-chip-label" title={settings.zalgoFilter ? sanitizeDisplayLabel(ch.title) : ch.title}>{settings.zalgoFilter ? sanitizeDisplayLabel(ch.title) : ch.title}</span>
                {#if ch.isLocal}<span class="chip-tag">лок.</span>{/if}
              </button>
              <button
                type="button"
                class="feed-chip-x"
                title="Скрыть канал из ленты"
                aria-label={`Скрыть ${ch.title} из ленты`}
                onclick={() => hideChannel(ch.peerId)}
              ><Icon name="eye-off" size={14} tone="solid" /></button>
            </span>
          {/each}
        </div>
      {/if}
    </div>

    {#if saveFailed}
      <p class="feed-error" role="alert">Не удалось сохранить настройки ленты. Повторите попытку.</p>
    {/if}
    {#if errorText}
      <p class="feed-error" role="alert">
        {errorText}
        <button type="button" class="ghost small" onclick={() => retry === "more" ? loadMore() : retry === "refresh" ? handleRefreshLocal() : loadInitial()}>Повторить</button>
      </p>
    {:else if localLoad === "failed"}
      <p class="feed-error" role="alert">
        Не удалось загрузить локальные каналы.
        <button type="button" class="ghost small" onclick={() => void loadLocalChannels(accountSlot)}>Повторить</button>
      </p>
    {:else if notice}
      <p class="feed-error" role="status">{notice}</p>
    {/if}

    <div class="feed-list" bind:this={listEl} aria-busy={loading || loadingMore}>
      {#if loading && posts.length === 0}
        <p class="feed-empty" role="status">Загрузка ленты…</p>
      {:else if visiblePosts.length === 0}
        {#if !errorText}
          {#if loadingMore}
            <p class="feed-empty" role="status">
              {hasActiveFilter
                ? `Поиск в более ранних публикациях… (проверено ${posts.length})`
                : `Загрузка более ранних публикаций… (загружено ${posts.length})`}
            </p>
          {:else if hasMore}
            <p class="feed-empty" role="status">
              Среди {posts.length} загруженных публикаций совпадений нет. В кэше есть более ранние записи.
            </p>
          {:else}
            <p class="feed-empty" role="status">{hasActiveFilter
              ? "Нет публикаций по выбранным фильтрам."
              : "Постов в кэше пока нет. Откройте каналы или добавьте локальные."}</p>
          {/if}
        {/if}
        {#if hasMore && retry !== "more"}
          <button
            type="button"
            class="ghost load-more-btn"
            disabled={loadingMore}
            onclick={hasActiveFilter ? searchOlderPosts : loadMore}
          >
            {loadingMore ? "Загрузка…" : hasActiveFilter ? "Искать в более ранних" : "Показать ещё"}
          </button>
        {/if}
      {:else}
        {#each visiblePosts as post (`${post.peerId}:${post.message.id}`)}
          {@const badge = mediaBadge(post.message.kind)}
          {@const sourceTitle = settings.zalgoFilter ? sanitizeDisplayLabel(post.peerTitle) : post.peerTitle}
          <button
            type="button"
            class="feed-card"
            onclick={() => {
              if (!masked && accountSlot === loadedSlot) onopenpost(post);
            }}
          >
            <div class="feed-card-top">
              <div class="feed-card-source">
                <strong title={sourceTitle}>{sourceTitle}</strong>
                {#if post.isLocal}
                  <span class="local-pill">Локальный</span>
                {/if}
              </div>
              <time class="feed-card-date">
                {formatDay(post.message.date)} · {formatTime(post.message.date)}
              </time>
            </div>
            {#if badge}
              <span class="media-badge"><Icon name={badge.icon} size={12} />{badge.label}</span>
            {/if}
            <p class="feed-card-body">
              {cachedFeedCardText(post)}
            </p>
            <div class="feed-card-foot">
              <span class="open-hint">Открыть пост</span>
              {#if (post.message.forwards ?? 0) > 0}
                <span class="forwards-meta">
                  <Icon name="forward" size={13} />
                  {formatCount(post.message.forwards ?? 0)}
                </span>
              {/if}
            </div>
          </button>
        {/each}
        {#if hasMore && retry !== "more"}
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
    {/if}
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

  .channel-feed-panel {
    position: relative;
    z-index: 1;
    width: min(780px, 100%);
    height: min(84dvh, 760px, calc(100dvh - 40px));
    container: feed / inline-size;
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
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 12px;
  }

  .feed-masked {
    display: grid;
    justify-items: center;
    gap: 10px;
    margin: auto;
    color: var(--text-dim);
    text-align: center;
    max-width: 24em;
    overflow-wrap: anywhere;
  }
  .feed-masked p { margin: 0; text-wrap: balance; }
  .feed-title-wrap {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    gap: 8px;
  }

  .feed-title-wrap h2 {
    margin: 0;
    line-height: 1.15;
    overflow-wrap: anywhere;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }

  .feed-head-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 8px;
  }

  .feed-action {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }

  @media (max-width: 540px), (max-height: 560px) {
    .channel-feed-wrap { padding: 8px; }
    .channel-feed-panel { height: calc(100dvh - 16px); padding: 12px; gap: 8px; }
  }
  .feed-controls {
    flex: 0 1 auto;
    min-height: 0;
    max-height: 46%;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .feed-controls.expanded { max-height: 66%; }
  .feed-controls > * { flex: none; }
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

  .feed-search:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .feed-search input, .feed-editor-row input { text-overflow: ellipsis; }
  .feed-search input {
    border: none;
    background: transparent;
    width: 100%;
    min-width: 0;
    padding: 8px 0;
    color: var(--text);
    outline: none;
    font: inherit;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .feed-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding-bottom: 2px;
  }

  .feed-chip {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
    min-height: 32px;
    white-space: nowrap;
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

  .feed-chip-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .feed-chip.on {
    background: color-mix(in oklch, var(--accent) 22%, transparent);
    border-color: var(--accent);
  }

  .chip-tag {
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    opacity: 0.72;
  }

  .feed-error {
    flex: none;
    overflow-wrap: anywhere;
    max-height: 18%;
    overflow: auto;
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #e5484d);
  }

  .feed-list {
    flex: 1;
    min-height: min(22%, 96px);
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    scrollbar-width: thin;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-right: 4px;
  }

  .feed-error[role="status"] { color: var(--text-dim); }

  .feed-empty {
    margin: 28px auto;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
  }

  .feed-card {
    flex: none;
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
    transition: border-color var(--dur-ui) var(--ease-ui), background var(--dur-ui) var(--ease-ui);
    content-visibility: auto;
    contain-intrinsic-size: auto 110px;
  }

  :global(:where(:root[data-theme="light"])) .feed-card {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 10%);
  }

  .feed-card:hover {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised));
  }

  .feed-card:focus-visible,
  .feed-rec-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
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

  .media-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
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
    flex-wrap: wrap;
    gap: 4px 10px;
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
    min-width: min(130px, 100%);
  }
  .feed-cat-wrap {
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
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
    display: grid;
    grid-template-columns: 2.8em minmax(0, 1fr) auto;
    gap: 6px;
    align-items: center;
  }
  .feed-editor-row input {
    min-width: 0;
    width: 100%;
    font-size: var(--fs-sm);
  }
  .feed-emoji-in {
    padding-inline: 2px;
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
    min-width: 0;
    overflow-wrap: anywhere;
    cursor: pointer;
    align-items: center;
    gap: 5px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) :is(.feed-editor-box, .feed-recs-panel) {
      animation: feed-section-in var(--dur-ui) var(--ease-ui);
    }
  }
  @keyframes feed-section-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: none; }
  }
  .feed-chip:focus-visible, .feed-chip-x:focus-visible { outline-offset: -3px; }

  @media (forced-colors: active) {
    .feed-chip,
    .feed-chip-x,
    .feed-card {
      border-color: CanvasText;
    }

    .feed-chip.on {
      background: Highlight;
      border-color: Highlight;
      color: HighlightText;
    }

    .feed-chip:focus-visible,
    .feed-chip-x:focus-visible {
      outline: 2px solid Highlight;
    }
  }
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) :is(.feed-card, .feed-rec-card) {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .feed-card,
    .feed-rec-card {
      transition: none;
    }
  }
  .feed-subnote {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .feed-recs-panel {
    margin-top: 8px;
    padding: 10px;
    border-radius: var(--radius-control, 14px);
    background: color-mix(in srgb, var(--bg-input) 70%, transparent);
    border: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.08));
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .feed-recs-state {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .feed-recs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(170px, 100%), 1fr));
    gap: 6px;
    max-height: 156px;
    overflow-y: auto;
  }
  .feed-rec-card {
    display: flex;
    min-width: 0;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 8px 10px;
    border-radius: var(--radius-control, 11px);
    border: 1px solid var(--contour-edge, rgba(255, 255, 255, 0.08));
    background: color-mix(in srgb, var(--bg-raised, #182030) 65%, transparent);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: border-color var(--dur-ui) var(--ease-ui), background-color var(--dur-ui) var(--ease-ui);
  }
  .feed-rec-card:hover {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .feed-rec-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @container feed (max-width: 46em) {
    .feed-search-bar .feed-chip span { display: none; }
    .feed-search-bar .feed-chip { width: 36px; height: 36px; padding: 0; justify-content: center; }
  }
  @container feed (max-width: 39em) {
    .feed-head { gap: 6px; }
    .feed-head-actions { gap: 4px; }
    .feed-action span { display: none; }
    .feed-head .feed-action { min-width: 36px; min-height: 36px; padding: 6px; justify-content: center; }
    .feed-card-top { flex-direction: column; align-items: stretch; gap: 4px; }
    .feed-card-source { justify-content: space-between; }
    .feed-editor-row { grid-template-columns: 2.5em minmax(0, 1fr); }
    .feed-editor-row button { grid-column: 1 / -1; }
  }
  @container feed (max-width: 19em) {
    .feed-title-wrap > :global(svg) { display: none; }
    .feed-controls { gap: 6px; }
    .feed-search-bar { gap: 4px; }
    .feed-card-source { flex-wrap: wrap; }
    .feed-card-source strong { max-width: 100%; }
    .feed-card { padding: 10px; }
  }
  @container feed (max-width: 330px) {
    .feed-search-bar .feed-search { flex-basis: 100%; }
    .feed-title-wrap { flex-wrap: wrap; }
  }
  .feed-rec-meta {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
