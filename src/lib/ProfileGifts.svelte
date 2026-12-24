<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { api, formatCount, type ProfileGift, type ProfileGiftCollection, type ProfileRarity } from "./ipc";
  import { pageVisible } from "./viewport.svelte";
  import { getMotionPolicySnapshot, subscribeMotionPolicy, type MotionPolicySnapshot } from "./liquidGlass/motionPolicy";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import Icon from "./Icon.svelte";
  import GiftPlate from "./GiftPlate.svelte";
  import GiftAlbumIcon from "./GiftAlbumIcon.svelte";
  import type { GiftQr } from "./giftQr";

  let { slot, peerId, count, current, oncopy, copied, onprofileqr, onopensender }: {
    slot: string;
    peerId: number;
    count: number;
    current: () => boolean;
    oncopy: (value: string, key: string) => void;
    copied: string | null;
    onprofileqr?: (art: GiftQr) => void;
    onopensender?: (id: number) => void;
  } = $props();

  type Listing = {
    gifts: ProfileGift[];
    total: number | null;
    offset: string | null;
    loading: boolean;
    failed: boolean;
    visited: Set<string>;
  };
  const fresh = (): Listing => ({ gifts: [], total: null, offset: "", loading: false, failed: false, visited: new Set() });
  // Preserve the first page, scroll target and cursor when returning from an album.
  const listings = new Map<string, Listing>();
  let list = $state.raw<Listing>(fresh());
  let albums = $state.raw<ProfileGiftCollection[]>([]);
  let album = $state<number | null>(null);
  let byValue = $state(false);
  let albumsBusy = $state(false);
  let albumsFailed = $state(false);
  let albumsLoaded = false;
  let expanded = $state(false);
  let galleryExpandedByUser = false;
  let selected = $state.raw<ProfileGift | null>(null);
  let hovered = $state<string | null>(null);
  let allowMotion = $state(false);
  let alive = true;
  let backButton = $state<HTMLButtonElement>();
  let galleryToggle = $state<HTMLButtonElement>();
  let detailPlate = $state<ReturnType<typeof GiftPlate>>();
  let gallery = $state<HTMLDivElement>();
  let section = $state<HTMLElement>();
  let focusKey = "";
  let generation = 0;
  const VIRTUALIZE_THRESHOLD = 60;
  const OVERSCAN_ROWS = 2;
  let vCols = $state(3);
  let vGap = $state(10);
  let vRowHeight = $state(110);
  let vStart = $state(0);
  let vEnd = $state(0);
  let vScroller: HTMLElement | null = null;
  let vGalleryOffset = 0;
  let vVisibleStart = 0;
  let vVisibleEnd = 0;
  let vLastWidth = 0;
  let savedScrollTop = 0;
  let vRaf: number | null = null;

  const valid = () => alive && current();
  const hasMore = $derived(list.gifts.length > 3 || !!list.offset || (list.total ?? count) > 3);
  const canExpand = $derived(expanded || list.gifts.length > 0 || hasMore);
  const virtualized = $derived(expanded && !selected && list.gifts.length > VIRTUALIZE_THRESHOLD);
  const vTotalRows = $derived(Math.ceil(list.gifts.length / Math.max(1, vCols)));
  const vSafeStart = $derived(virtualized ? Math.max(0, Math.min(vStart, list.gifts.length)) : 0);
  const vSafeEnd = $derived(virtualized ? Math.max(vSafeStart, Math.min(vEnd || VIRTUALIZE_THRESHOLD, list.gifts.length)) : list.gifts.length);
  const vStartRow = $derived(virtualized ? Math.floor(vSafeStart / Math.max(1, vCols)) : 0);
  const vEndRow = $derived(virtualized ? Math.ceil(vSafeEnd / Math.max(1, vCols)) : vTotalRows);
  const vPadTop = $derived(virtualized ? vStartRow * vRowHeight : 0);
  const vPadBottom = $derived(virtualized ? Math.max(0, (vTotalRows - vEndRow) * vRowHeight) : 0);
  const shown = $derived(!expanded ? list.gifts.slice(0, 3) : virtualized ? list.gifts.slice(vSafeStart, vSafeEnd) : list.gifts);
  const selectedIndex = $derived(selected ? list.gifts.findIndex(g => g.key === selected?.key) : -1);
  const endOfPage = $derived(selectedIndex === list.gifts.length - 1);
  const date = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric" });
  const number = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
  const name = (gift: ProfileGift) => sanitizeDisplayLabel(gift.title) || "Подарок";
  const tag = (gift: ProfileGift) => gift.number ? " #" + gift.number : "";
  const senderName = (gift: ProfileGift) => gift.anonymous ? "" : sanitizeDisplayLabel(gift.sender || "").trim();
  function senderId(gift: ProfileGift) {
    const id = gift.senderId;
    return onopensender && senderName(gift) && id && id !== peerId && Number.isSafeInteger(id) ? id : null;
  }
  function openSender(gift: ProfileGift) {
    const id = senderId(gift);
    if (id != null && selected === gift && valid()) onopensender?.(id);
  }

  // The same poster can appear in several albums, the grid and the inspector.
  // Keep only a small set of local URLs for this mounted profile and coalesce IPC.
  const artwork = new Map<string, Promise<string | null>>();
  function loadArtwork(id: string, animation = false) {
    if (!valid()) return Promise.resolve(null);
    const key = [slot, peerId, Number(animation), id].join("/");
    const cached = artwork.get(key);
    if (cached) return cached;
    const request = api.profileArtwork(peerId, slot, id, animation).catch(() => null).then(url => {
      if (!url && artwork.get(key) === request) artwork.delete(key);
      return valid() ? url : null;
    });
    if (artwork.size >= 64) artwork.delete(artwork.keys().next().value!);
    artwork.set(key, request);
    return request;
  }

  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  function preview(key: string | null) {
    clearTimeout(hoverTimer);
    hovered = null;
    if (key && allowMotion) {
      hoverTimer = setTimeout(() => {
        if (valid() && allowMotion && pageVisible()) hovered = key;
      }, 90);
    }
  }
  const labels = { uncommon: "Необычный", rare: "Редкий", epic: "Эпический", legendary: "Легендарный" };
  const rarity = (value: ProfileRarity) => typeof value === "string" ? labels[value] :
    value.permille === 0 ? "< 0,1 %" : number.format(value.permille / 10) + " %";

  onMount(() => {
    const update = (policy: MotionPolicySnapshot) => {
      allowMotion = !policy.reducedMotion && !policy.eco && !policy.bgIdle;
    };
    update(getMotionPolicySnapshot());
    return subscribeMotionPolicy(update);
  });
  function findScroller(node: HTMLElement | undefined): HTMLElement | null {
    let cur = node?.parentElement ?? null;
    while (cur) {
      if (cur.classList.contains("profile-scroll") || cur.classList.contains("content")) return cur;
      const overflowY = typeof getComputedStyle === "function" ? getComputedStyle(cur).overflowY : "";
      if (overflowY === "auto" || overflowY === "scroll") return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function viewport() {
    const scroller = vScroller ?? findScroller(gallery);
    const viewH = scroller ? (scroller.clientHeight || scroller.getBoundingClientRect().height || 720) : (window.innerHeight || 720);
    const scrollerTop = scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;
    const rect = gallery?.getBoundingClientRect();
    const scrollTop = scroller ? scroller.scrollTop : (window.scrollY || 0);
    const relTop = rect ? rect.top - scrollerTop : 0;
    // Keep the last measured offset if the host is not yet laid out.
    if (rect && (rect.height > 0 || relTop !== 0)) vGalleryOffset = relTop + scrollTop;
    return { scroller, viewH, scrollTop };
  }

  function updateVirtualWindow(forceMetrics = false) {
    if (!gallery || !expanded || selected || list.gifts.length <= VIRTUALIZE_THRESHOLD) return;
    const measured = gallery.clientWidth || gallery.getBoundingClientRect().width;
    if (measured > 0) vLastWidth = measured;
    const width = measured || vLastWidth || 300;
    const narrow = width <= 240;
    const gap = narrow ? 4 : 10;
    const cols = narrow ? 3 : Math.max(1, Math.floor((width + gap) / 98));
    const colW = (width - gap * (cols - 1)) / cols;
    // Match the explicit virtual grid row height, including fractional widths.
    const rowHeight = Math.min(132, Math.max(30, colW)) + gap;
    if (forceMetrics || cols !== vCols) vCols = cols;
    if (forceMetrics || gap !== vGap) vGap = gap;
    if (forceMetrics || rowHeight !== vRowHeight) vRowHeight = rowHeight;

    const { viewH, scrollTop } = viewport();
    const relativeTop = scrollTop - vGalleryOffset;
    const totalRows = Math.ceil(list.gifts.length / cols);
    const firstVisibleRow = Math.max(0, Math.min(totalRows, Math.floor(relativeTop / rowHeight)));
    const lastVisibleRow = Math.max(firstVisibleRow, Math.min(totalRows, Math.ceil((relativeTop + viewH) / rowHeight)));
    // Prefer a complete on-screen row for keyboard re-entry, falling back
    // to partial rows when the viewport is too short to fit a whole tile.
    const firstFull = Math.max(firstVisibleRow, Math.ceil(relativeTop / rowHeight));
    const lastFull = Math.min(lastVisibleRow, Math.floor((relativeTop + viewH + gap) / rowHeight));
    vVisibleStart = Math.min(list.gifts.length, (firstFull < lastFull ? firstFull : firstVisibleRow) * cols);
    vVisibleEnd = Math.min(list.gifts.length, (firstFull < lastFull ? lastFull : lastVisibleRow) * cols);
    const startRow = Math.max(0, firstVisibleRow - OVERSCAN_ROWS);
    const endRow = Math.min(totalRows, lastVisibleRow + OVERSCAN_ROWS);
    const start = startRow * cols;
    const end = Math.min(list.gifts.length, endRow * cols);

    // Keep keyboard context without retaining all rows between the focused
    // tile and the viewport. The next key can re-enter at the visible edge.
    const focused = document.activeElement;
    if (focused instanceof HTMLButtonElement && gallery.contains(focused) && focused.dataset.giftKey) {
      const key = focused.dataset.giftKey;
      const index = Number(focused.dataset.giftIndex);
      let keepFocus = false;
      if (Number.isSafeInteger(index) && list.gifts[index]?.key === key) {
        keepFocus = index >= start && index < end;
      } else {
        // A late pin/page update can reorder gifts before the DOM catches up.
        // Look only in the upcoming rendered window, never the full collection.
        for (let i = start; i < end; i++) {
          if (list.gifts[i]?.key === key) { keepFocus = true; break; }
        }
      }
      if (!keepFocus) gallery.focus({ preventScroll: true });
    }
    vStart = start;
    vEnd = end;
  }

  function ensureIndexVisible(index: number) {
    if (index < 0 || index >= list.gifts.length || list.gifts.length <= VIRTUALIZE_THRESHOLD) return;
    updateVirtualWindow();
    const row = Math.floor(index / Math.max(1, vCols));
    const { scroller, viewH, scrollTop } = viewport();
    const targetTop = vGalleryOffset + row * vRowHeight;
    const targetBottom = targetTop + vRowHeight - vGap;
    const nextTop = targetTop < scrollTop ? targetTop
      : targetBottom > scrollTop + viewH ? targetBottom - viewH : scrollTop;
    if (nextTop !== scrollTop) {
      if (scroller) scroller.scrollTop = Math.max(0, nextTop);
      else window.scrollTo({ top: Math.max(0, nextTop), behavior: "instant" });
      // Read the actual scroll position after scrolling, not a window centred
      // on the target (which may already have been on screen).
      updateVirtualWindow();
    }
  }

  function focusGiftByKey(key: string, fallbackIndex = 0) {
    const tiles = [...(gallery?.querySelectorAll<HTMLButtonElement>(".gift-tile") ?? [])];
    const relativeIndex = virtualized ? fallbackIndex - vSafeStart : fallbackIndex;
    const match = tiles.find(el => el.dataset.giftKey === key) ?? tiles[Math.max(0, Math.min(relativeIndex, tiles.length - 1))];
    match?.focus({ preventScroll: true });
  }

  onDestroy(() => {
    alive = false;
    clearTimeout(hoverTimer);
    if (vRaf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(vRaf);
    listings.clear();
    artwork.clear();
  });
  $effect(() => {
    if (pageVisible()) untrack(() => { if (list.offset === "" && !list.failed) void loadPage(); });
  });
  $effect(() => {
    const node = gallery;
    const isVirt = virtualized;
    void list.gifts.length;
    if (!node || !isVirt) {
      vScroller = null;
      return;
    }
    const scroller = findScroller(node);
    vScroller = scroller;
    untrack(() => updateVirtualWindow(true));
    const schedule = () => {
      if (vRaf !== null) return;
      if (typeof requestAnimationFrame === "function") {
        vRaf = requestAnimationFrame(() => {
          vRaf = null;
          updateVirtualWindow();
        });
      } else {
        updateVirtualWindow();
      }
    };
    const onScroll = () => schedule();
    const target: EventTarget = scroller ?? window;
    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updateVirtualWindow(true));
      ro.observe(node);
      if (scroller) ro.observe(scroller);
    }
    return () => {
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      ro?.disconnect();
      if (vRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(vRaf);
        vRaf = null;
      }
    };
  });

  async function loadPage() {
    if (!valid() || list.loading || list.offset == null || list.visited.has(list.offset)) return;
    const from = list.offset;
    const visit = generation;
    list = { ...list, loading: true, failed: false };
    try {
      const page = await api.profileGifts(peerId, slot, from, album, byValue);
      if (!valid() || visit !== generation) return;
      list.visited.add(from);
      const merged = new Map(list.gifts.map(item => [item.key, item]));
      for (const item of page.gifts) merged.set(item.key, item);
      // A later page can repeat the selected gift with updated pin, label or sender.
      if (selected) selected = merged.get(selected.key) ?? selected;
      const gifts = [...merged.values()];
      if (!album && !byValue) gifts.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      // Remember a public model only after its own album loads. No extra page
      // requests just to decorate a tab, and an explicit Telegram icon wins.
      if (album && albums.some(a => a.id === album && !a.icon)) {
        const first = gifts.find(g => g.artwork);
        if (first) albums = albums.map(a => a.id === album ? { ...a, icon: first.artwork, animation: first.animation } : a);
      }
      const offset = page.nextOffset && !list.visited.has(page.nextOffset) ? page.nextOffset : null;
      list = { ...list, gifts, offset, loading: false, total: offset ? Math.max(gifts.length, page.total) : gifts.length };
    } catch {
      if (valid() && visit === generation) list = { ...list, loading: false, failed: true };
    }
  }

  async function loadAlbums() {
    if (!valid() || albumsBusy || albumsLoaded) return;
    albumsBusy = true;
    albumsFailed = false;
    try {
      const result = await api.profileGiftCollections(peerId, slot);
      if (valid()) {
        albums = result;
        albumsLoaded = true;
        albumsFailed = false;
      }
    } catch {
      if (valid()) albumsFailed = true;
    } finally {
      if (valid()) albumsBusy = false;
    }
  }

  function revealAlbum({ target }: FocusEvent) {
    if (target instanceof HTMLButtonElement) target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function changeView(nextAlbum: number | null, nextOrder: boolean) {
    if (!valid() || (album === nextAlbum && byValue === nextOrder)) return;
    const key = (id: number | null, order: boolean) => String(id ?? 0) + "/" + Number(order);
    const old = key(album, byValue);
    listings.set(old, { ...list, loading: false });
    // Bound the number of retained album pages, keeping the main gallery hot.
    if (listings.size > 8) {
      const oldest = [...listings.keys()].find(k => k !== "0/0");
      if (oldest) listings.delete(oldest);
    }
    generation++;
    album = nextAlbum;
    byValue = nextOrder;
    vStart = 0;
    vEnd = 0;
    savedScrollTop = 0;
    preview(null);
    list = listings.get(key(album, byValue)) ?? fresh();
    if (list.offset === "") void loadPage();
  }

  async function inspect(item: ProfileGift | null) {
    if (!valid()) return;
    if (item) {
      savedScrollTop = (vScroller ?? findScroller(gallery))?.scrollTop ?? 0;
      focusKey = item.key;
    }
    selected = item;
    preview(null);
    await tick();
    if (!valid() || selected?.key !== item?.key) return;
    if (item) {
      backButton?.focus({ preventScroll: true });
      section?.scrollIntoView?.({ block: "nearest" });
    } else {
      const scroller = findScroller(gallery);
      if (scroller && expanded && savedScrollTop > 0) scroller.scrollTop = savedScrollTop;
      if (virtualized) {
        const index = list.gifts.findIndex(g => g.key === focusKey);
        ensureIndexVisible(Math.max(index, 0));
        await tick();
        if (!valid() || selected !== null) return;
        focusGiftByKey(focusKey, Math.max(index, 0));
      } else {
        const index = shown.findIndex(g => g.key === focusKey);
        gallery?.querySelectorAll("button")[Math.max(index, 0)]?.focus();
      }
    }
  }
  export function closeDetail() {
    if (!selected || !valid()) return false;
    // The preview is compact, but inspection can reach the whole collection.
    // Reveal the actual tile before restoring focus, even after late pin updates.
    if (!expanded && selectedIndex >= 3) {
      expanded = true;
      void loadAlbums();
    }
    void inspect(null);
    return true;
  }
  export function collapseGallery() {
    if (!expanded || selected || !galleryExpandedByUser || !valid()) return false;
    toggleGallery();
    void tick().then(() => {
      if (valid() && !expanded) galleryToggle?.focus({ preventScroll: true });
    });
    return true;
  }
  async function step(delta: number) {
    if (!valid() || !selected) return;
    if (delta > 0 && endOfPage && list.offset) {
      if (list.loading) return;
      const from = selected.key;
      await loadPage();
      if (!valid() || selected?.key !== from) return;
    }
    const item = list.gifts[selectedIndex + delta];
    if (!valid() || !item) return;
    focusKey = item.key;
    selected = item;
    // The last/first arrow becomes disabled. Browsers otherwise move focus
    // to the body and Escape would reach the unrelated conversation.
    await tick();
    if (valid() && selected?.key === item.key && document.activeElement === document.body) {
      backButton?.focus({ preventScroll: true });
    }
  }
  function giftKeys(node: HTMLElement) {
    function navigate(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || !valid()) return;
      const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      const target = event.target;
      if (virtualized && target === gallery && (delta || event.key === "Tab")) {
        // After wheel/resize eviction, return to a visible tile rather than
        // letting Tab jump to a leading overscan row or an off-screen tile.
        updateVirtualWindow();
        const hasVisible = vVisibleStart < vVisibleEnd;
        if (!hasVisible && !delta) return;
        const index = hasVisible
          ? (delta < 0 ? vVisibleEnd - 1 : vVisibleStart)
          : Math.min(list.gifts.length - 1, vVisibleStart);
        const gift = list.gifts[index];
        if (!gift) return;
        if (!hasVisible) ensureIndexVisible(index);
        void tick().then(() => {
          if (valid() && virtualized && document.activeElement === gallery) focusGiftByKey(gift.key, index);
        });
        event.stopPropagation();
        event.preventDefault();
        return;
      }
      if (!delta || !(target instanceof HTMLButtonElement)) return;
      if (selected) void step(delta);
      else if (target.closest(".albums")) {
        const next = delta > 0 ? target.nextElementSibling : target.previousElementSibling;
        if (next instanceof HTMLButtonElement) next.focus();
      } else if (target.closest(".gallery")) {
        const giftKey = target.dataset.giftKey;
        if (virtualized && giftKey) {
          const idx = list.gifts.findIndex(g => g.key === giftKey);
          const nextGift = idx >= 0 ? list.gifts[idx + delta] : undefined;
          if (nextGift) {
            ensureIndexVisible(idx + delta);
            void tick().then(() => {
              if (valid() && !selected && (document.activeElement === target || document.activeElement === gallery)) {
                focusGiftByKey(nextGift.key, idx + delta);
              }
            });
          }
        } else {
          const next = delta > 0 ? target.nextElementSibling : target.previousElementSibling;
          if (next instanceof HTMLButtonElement) next.focus();
        }
      } else return;
      event.stopPropagation();
      event.preventDefault();
    }
    node.addEventListener("keydown", navigate);
    return { destroy: () => node.removeEventListener("keydown", navigate) };
  }
  function toggleGallery() {
    if (!valid()) return;
    preview(null);
    expanded = !expanded;
    galleryExpandedByUser = expanded;
    if (!expanded) { changeView(null, false); return; }
    void loadAlbums();
    if (list.gifts.length <= 3 && list.offset) void loadPage();
  }
</script>

{#snippet attribute(title: string, text: string | null, rate: ProfileRarity | null)}
  {#if text}
    <div><dt>{title}</dt><dd><bdi>{sanitizeDisplayLabel(text)}</bdi>
      {#if rate != null}<small class="rarity" data-tier={typeof rate === "string" ? rate : undefined}>{rarity(rate)}</small>{/if}
    </dd></div>
  {/if}
{/snippet}

{#if list.total !== 0 || list.offset || list.failed || expanded}
  <section class="profile-gifts" data-detail={selected ? "true" : undefined} aria-label="Подарки" bind:this={section} use:giftKeys>
    {#if selected}
      {@const item = selected}
      <div class="detail-head">
        <button type="button" class="back" aria-label="К подаркам" title="К подаркам" bind:this={backButton} onclick={closeDetail}>
          <Icon name="chevron-left" size={16} tone="solid" /> <span>К подаркам</span>
        </button>
        {#if list.gifts.length > 1 || list.offset}
          <div class="pager" aria-busy={list.loading}>
            <button type="button" aria-label="Предыдущий подарок" disabled={selectedIndex <= 0} onclick={() => step(-1)}><Icon name="chevron-left" size={16} tone="solid" /></button>
            <span>{selectedIndex + 1} / {formatCount(list.total ?? list.gifts.length)}</span>
            <button type="button" aria-label="Следующий подарок" disabled={endOfPage && !list.offset} onclick={() => step(1)}><Icon name="chevron-right" size={16} tone="solid" /></button>
          </div>
        {/if}
      </div>
      {#if endOfPage && list.failed}
        <div class="notice" role="status">Не удалось загрузить подарки <button type="button" onclick={() => step(1)}>Повторить</button></div>
      {:else if endOfPage && list.loading}
        <div class="notice" role="status">Загружаем подарки…</div>
      {/if}
      <div class="inspect">
        <div class="gift-summary">
          {#key item.key}
            <GiftPlate bind:this={detailPlate} {peerId} {slot} current={valid} {loadArtwork} gift={item} detail play {allowMotion} />
          {/key}
          <div class="metadata" aria-live="polite" aria-atomic="true">
            <h3 dir="auto">{name(item)}</h3>
            {#if item.number}<span class="collectible"><span>Коллекционный подарок</span> <bdi>#{item.number}</bdi></span>{/if}
            {#if item.stars}<span class="stars"><Icon name="star" size={14} tone="solid" filled />{item.stars} Stars</span>{/if}
          </div>
        </div>
        <dl>
          {#if item.anonymous || senderName(item)}
            <div class="sender"><dt>От кого</dt><dd>
              {#if item.anonymous}
                <span>Отправитель скрыт</span>
              {:else if senderId(item) != null}
                <button type="button" class="gift-sender" aria-label={"Открыть профиль дарителя " + senderName(item)} onclick={() => openSender(item)}>
                  <bdi>{senderName(item)}</bdi><Icon name="chevron-right" size={14} tone="solid" />
                </button>
              {:else}
                <bdi>{senderName(item)}</bdi>
              {/if}
            </dd></div>
          {/if}
          {#if item.date > 0}<div><dt>Получен</dt><dd><time datetime={new Date(item.date * 1000).toISOString()}>{date.format(item.date * 1000)}</time></dd></div>{/if}
          {@render attribute("Модель", item.model, item.modelRarity)}
          {@render attribute("Фон", item.backdrop, item.backdropRarity)}
          {@render attribute("Узор", item.symbol, item.symbolRarity)}
          {#if item.supply}
            <div><dt>Тираж</dt><dd>{item.issued ? number.format(item.issued) + " из " : ""}{number.format(item.supply)}</dd></div>
          {/if}
        </dl>
        {#if item.slug && /^[a-zA-Z0-9-]{1,120}$/.test(item.slug)}
          {@const key = "gift-" + item.key}
          <div class="gift-actions">
            {#if onprofileqr && item.number && item.number > 0}
              <button type="button" class="gift-qr" aria-haspopup="dialog" aria-label="QR-код профиля с подарком" title="QR-код профиля с подарком"
                onclick={() => { if (valid() && detailPlate) onprofileqr?.(detailPlate.qrArtwork()); }}>
                <Icon name="command" size={15} tone="solid" /> QR-код
              </button>
            {/if}
            <button type="button" class="copy" aria-label={copied === key ? "Ссылка скопирована" : "Скопировать ссылку"} onclick={() => { if (valid()) oncopy("https://t.me/nft/" + item.slug, key); }}>
              <Icon name={copied === key ? "check-circle" : "link"} size={15} tone="solid" />
              {copied === key ? "Ссылка скопирована" : "Скопировать ссылку"}
            </button>
          </div>
        {/if}
      </div>
    {:else}
      <div class="gift-list" class:preview={!expanded && shown.length > 0}>
        <div class="heading">
          <h3>Подарки <span>{formatCount(album ? (list.total ?? albums.find(a => a.id === album)?.count ?? 0) : list.total ?? count)}</span></h3>
          {#if canExpand}
            <button bind:this={galleryToggle} type="button" aria-expanded={expanded} onclick={toggleGallery} aria-label={expanded ? "Свернуть подарки" : hasMore ? "Все подарки" : "Коллекции подарков"}>
              {expanded ? "Свернуть" : hasMore ? "Все" : "Коллекции"} <Icon name={expanded ? "chevron-up" : "chevron-down"} size={14} tone="solid" />
            </button>
          {/if}
        </div>
        {#if expanded}
          <div class="controls">
            {#if albums.length}
              <div class="albums" role="group" aria-label="Коллекции подарков" onfocusin={revealAlbum}>
                <button type="button" aria-pressed={album === null} onclick={() => changeView(null, byValue)}>Все</button>
                {#each albums as a (a.id)}
                  {@const title = sanitizeDisplayLabel(a.title)}
                  <button type="button" {title} aria-pressed={album === a.id} onclick={() => changeView(a.id, byValue)}>
                    {#if a.icon}<GiftAlbumIcon item={a} {loadArtwork} current={valid} />{/if}
                    <bdi>{title}</bdi><span>{formatCount(a.count)}</span>
                  </button>
                {/each}
              </div>
            {:else if albumsBusy}
              <div class="albums-status" role="status">Загружаем коллекции…</div>
            {:else if albumsFailed}
              <div class="albums-status albums-error" role="alert">
                <span>Не удалось загрузить коллекции</span>
                <button type="button" class="albums-retry" onclick={() => void loadAlbums()}>Повторить</button>
              </div>
            {/if}
            <button class="sort" type="button" aria-label="Сортировать по стоимости" aria-pressed={byValue} onclick={() => changeView(album, !byValue)}>
              <Icon name={byValue ? "star" : "clock"} size={14} tone="solid" />{byValue ? "По стоимости" : "По дате"}
            </button>
          </div>
        {/if}
        <div class="gallery-shell" class:expanded aria-hidden={shown.length === 0 ? "true" : undefined}>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex (the virtual group is only programmatically focusable, never an extra tab stop) -->
          <div class="gallery" bind:this={gallery} class:expanded class:virtualized aria-busy={list.loading}
            role={virtualized ? "group" : undefined} aria-label={virtualized ? "Коллекция подарков" : undefined}
            tabindex={virtualized ? -1 : undefined}
            style:--preview-columns={!expanded ? Math.max(1, shown.length) : undefined}
            style:grid-template-columns={virtualized ? `repeat(${vCols}, minmax(0, 1fr))` : undefined}
            style:grid-auto-rows={virtualized ? `${vRowHeight - vGap}px` : undefined}
            style:gap={virtualized ? `${vGap}px` : undefined}
            style:padding-top={virtualized && vPadTop > 0 ? `${vPadTop}px` : undefined}
            style:padding-bottom={virtualized && vPadBottom > 0 ? `${vPadBottom}px` : undefined}>
            {#each shown as gift, index (gift.key)}
              <button type="button" class="gift-tile" data-gift-key={gift.key} data-gift-index={vSafeStart + index} title={name(gift) + tag(gift)}
                aria-label={name(gift) + tag(gift) + (gift.pinned ? ", закреплён" : "")}
                onpointerenter={(event) => { if (event.pointerType !== "touch") preview(gift.key); }} onpointerleave={() => preview(null)}
                onfocus={(event) => { if (event.currentTarget.matches(":focus-visible")) preview(gift.key); }} onblur={() => preview(null)}
                onclick={() => void inspect(gift)}>
                <GiftPlate {peerId} {slot} current={valid} {loadArtwork} {gift} {allowMotion} play={hovered === gift.key} />
              </button>
            {/each}
          </div>
        </div>
      </div>
      {#if list.failed}
        <div class="notice" role="status">Не удалось загрузить подарки <button type="button" onclick={loadPage}>Повторить</button></div>
      {:else if list.loading}
        <div class="notice" role="status">Загружаем подарки…</div>
      {:else if list.offset && expanded}
        <button type="button" class="more" onclick={loadPage}>Ещё подарки</button>
      {:else if !list.gifts.length && expanded}
        <div class="notice" role="status">В коллекции нет доступных подарков</div>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .profile-gifts {
    container-type: inline-size;
    margin: 0 var(--info-gutter, 12px) 8px;
    min-width: 0;
    padding: 12px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    background: color-mix(in srgb, var(--bg-input) 62%, transparent);
  }
  button {
    display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    cursor: pointer; padding: 0; border: 0; background: none; color: var(--accent);
    font: inherit; font-size: var(--fs-sm); font-weight: 600; border-radius: 8px;
    min-height: 30px; min-width: 0; overflow-wrap: anywhere;
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  button:not(.gift-tile):not(:disabled):hover { background: var(--bg-hover); }
  button:disabled { opacity: .45; cursor: default; }
  .heading, .stars, .notice, h3, .controls, .albums, .pager, .detail-head, .gift-actions { display: flex; align-items: center; }
  .heading, .detail-head { flex-wrap: wrap; justify-content: space-between; gap: 2px 6px; min-height: 30px; }
  h3 { font-size: var(--fs-md); font-weight: 600; color: var(--text); margin: 0; gap: 5px; min-width: 0; flex-wrap: wrap; overflow-wrap: anywhere; }
  h3 span, .pager { color: var(--text-dim); font-weight: 500; font-size: var(--fs-sm); }
  .pager { gap: 2px; font-variant-numeric: tabular-nums; margin-inline-start: auto; }
  .pager button { width: 30px; }
  .heading button, .back, .sort { padding: 0 5px; }
  .controls { gap: 1px 6px; justify-content: space-between; flex-wrap: wrap; margin: 1px 0 5px; }
  .albums { gap: 4px; overflow-x: auto; padding: 3px; scrollbar-width: thin; max-width: 100%; overscroll-behavior-inline: contain; }
  .albums button { flex: none; max-width: 95%; padding: 0 9px; border-radius: 999px; color: var(--text-dim); }
  .albums bdi { white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .albums button > span:last-child { font-size: var(--fs-xs); flex: none; white-space: nowrap; }
  .albums button[aria-pressed="true"], .copy { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
  .albums-status { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: var(--fs-xs); color: var(--text-dim); padding: 2px 3px; min-width: 0; }
  .albums-error { color: var(--danger, var(--text-dim)); }
  .albums-retry { min-height: 26px; padding: 0 6px; font-size: var(--fs-xs); }
  .sort { margin-left: auto; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(88px, 100%), 1fr)); gap: 10px; }
  .gallery.virtualized:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
  .gallery-shell { max-height: 150px; overflow: hidden; transition: max-height 240ms var(--ease-out-expo, ease-out); }
  .gallery-shell.expanded { max-height: none; overflow: visible; }
  .gift-tile {
    display: block; width: 100%; max-width: 132px; justify-self: center; border-radius: 14px;
    outline: 1px solid transparent;
    /* Feedback stays inside the tile: the compact gallery clips its edges. */
    outline-offset: -2px;
    scale: none;
    transition: transform calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), outline-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }
  @media (hover: hover) and (pointer: fine) {
    .gift-tile:not(:disabled):hover { outline-color: color-mix(in srgb, var(--accent) 54%, transparent); }
  }
  .gift-tile:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
  .gift-tile:not(:disabled):active { transform: scale(.98); transition-duration: var(--dur-press); }
  .preview { display: grid; gap: 10px; }
  .preview .heading { min-width: 0; gap: 8px; }
  /* Centre the compact preview as a single cluster: distributed 1fr tracks
     used to leave up to an entire tile's width between adjacent gifts. Keep
     the original poster size, but allow tracks to shrink evenly on phones. */
  .preview .gallery {
    grid-template-columns: repeat(var(--preview-columns, 3), minmax(0, 120px));
    justify-content: center;
    /* Add breathing room progressively once the preview can afford it;
       narrow cards preserve their established spacing and poster sizes. */
    gap: clamp(8px, calc(5.6cqi + clamp(0px, calc(6cqi - 22.8px), 10px)), 40px);
    max-width: 100%;
  }
  .preview .gift-tile { max-width: 120px; }
  .more { width: 100%; margin-top: 5px; }
  .profile-gifts[data-detail="true"] .inspect { animation: gift-detail-in 220ms var(--ease-out-expo, ease-out) both; }
  @keyframes gift-detail-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
  .gift-summary { display: grid; grid-template-columns: clamp(88px, 32cqi, 132px) minmax(0, 1fr); gap: 14px; align-items: center; margin: 12px 0; }
  .metadata { min-width: 0; display: grid; gap: 3px; overflow-wrap: anywhere; }
  .metadata h3 { display: block; font-size: var(--fs-lg); line-height: 1.2; }
  .metadata .stars { gap: 4px; color: var(--warning-fg, #fbbf24); }
  .notice, .metadata span, dl { color: var(--text-dim); font-size: var(--fs-sm); }
  .notice { flex-wrap: wrap; justify-content: center; gap: 6px; padding: 6px 0; }
  dl { margin: 0; padding: 0; }
  dl div { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2.2fr); align-items: center; gap: 5px; padding: 5px 0; overflow-wrap: anywhere; }
  dl .sender { padding-block: 2px; min-height: 32px; }
  dl div + div { border-top: 1px solid color-mix(in srgb, var(--text-dim) 13%, transparent); }
  dd { color: var(--text); text-align: right; margin: 0; display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: 4px; }
  .gift-sender { text-align: right; gap: 2px; padding-left: 5px; max-width: 100%; }
  .gift-sender bdi { min-width: 0; }
  .gift-actions { gap: 5px; flex-wrap: wrap; margin-top: 6px; }
  .gift-actions button { min-height: 34px; padding: 5px 7px; }
  .gift-qr { flex: 1 1 auto; border: 1px solid var(--contour-edge); }
  .copy { flex: 2 1 auto; }
  .rarity { --ink: var(--accent); display: inline-block; border-radius: 6px; padding: 2px 5px; color: var(--ink); background: color-mix(in srgb, var(--ink) 12%, transparent); font-size: var(--fs-xs); font-weight: 600; }
  .rarity[data-tier="uncommon"] { --ink: color-mix(in srgb, #14b587 64%, var(--text)); }
  .rarity[data-tier="epic"] { --ink: color-mix(in srgb, #9950ef 52%, var(--text)); }
  .rarity[data-tier="legendary"] { --ink: color-mix(in srgb, #dc810d 50%, var(--text)); }
  @container (max-width: 16em) {
    .preview .gallery { gap: 6px; }
  }
  @container (min-width: 12.5em) and (max-width: 16em) {
    .preview .heading h3 { font-size: var(--fs-sm); }
  }
  @container (width < 12.5em) {
    .preview { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
    .preview .heading { flex-direction: row; align-items: center; margin: 0; gap: 3px; }
    .preview .heading button { margin: 0; }
    .preview .gallery { gap: 5px; }
  }
  @container (max-width: 15em) {
    .gallery.expanded { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
    .pager { gap: 0; }
    .back { min-width: 30px; }
    .back span, .collectible > span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    dl div { display: flex; flex-wrap: wrap; gap: 1px 7px; }
    dt { flex: none; }
    dd { margin-inline-start: auto; min-width: 0; max-width: 100%; }
    .gift-sender { padding-left: 0; }
    .gift-summary { gap: 7px; }
    .metadata h3 { font-size: var(--fs-md); }
  }
  @container (max-width: 10.5em) {
    .gift-summary { grid-template-columns: 48px minmax(0, 1fr); gap: 5px; }
    .metadata h3 { font-size: var(--fs-sm); }
    dl div { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1px; }
    dt { font-size: var(--fs-xs); }
    dd { margin-inline-start: 0; justify-content: flex-start; text-align: left; }
    .gift-sender { text-align: left; }
    .preview .heading { justify-content: space-between; }
    .preview .heading button { padding-inline: 1px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .gift-tile, .gift-tile:is(:hover, :focus-visible, :active), .gift-tile:not(:disabled):active { transition: none; transform: none; }
    .gallery-shell, .profile-gifts[data-detail="true"] .inspect { transition: none; animation: none; }
  }
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .gift-tile { transition: none; transform: none; }
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .gallery-shell,
  :global(:root:is([data-eco="true"], [data-reduced-motion="true"], [data-bg-idle="true"])) .profile-gifts[data-detail="true"] .inspect { transition: none; animation: none; }
</style>
