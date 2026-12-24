<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { cubicOut } from "svelte/easing";
  import Icon from "./Icon.svelte";
  import { accountJobIsCurrent, api, avatarUrl, startAccountJob, type ProfilePhoto, type PeerInfo } from "./ipc";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { portalToOverlays, shouldAnimateViewer, viewerBackdropTransition, viewerChromeTransition, viewerMediaTransition } from "./portal";
  import { screenMask } from "./streamer";
  import { uiMotionDuration } from "./uiMotion";

  let { peerId, photoId, title, slot, kind = "user", onclose }: {
    peerId: number;
    photoId: string;
    title: string;
    slot: string;
    kind?: PeerInfo["kind"];
    onclose: () => void;
  } = $props();

  type Slide = ProfilePhoto & { cursor: number | null };
  const mask = screenMask();
  const dateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  let root: HTMLDivElement;
  let stage = $state<HTMLButtonElement>()!;
  let closing = $state(false);
  let photos = $state.raw<Slide[]>([]);
  let index = $state(0);
  let total = $state(1);
  let next = $state<number | null>(null);
  let loadingPage = $state(false);
  let pageError = $state(false);
  let imageError = $state(false);
  let loadingImage = $state(false);
  let src = $state("");
  let preview = $state("");
  let direction = $state(0);
  let zoom = $state(1);
  let x = $state(0);
  let y = $state(0);
  let dragging = $state(false);
  let ignoreClick = false;
  const selected = $derived(photos[index]);
  const available = $derived(next === null ? photos.length : Math.max(photos.length, total));
  const visibleUrl = $derived(src || (selected?.id === photoId ? preview : ""));
  const canNext = $derived(index < photos.length - 1 || next !== null);
  const showNext = $derived(canNext && (photos.length > 1 || (!loadingPage && !pageError)));
  const waitingForNext = $derived(loadingPage && index + 1 >= photos.length);

  // Keep keyboard focus inside the viewer when a control disappears or becomes disabled.
  $effect.pre(() => {
    const canGoBack = index > 0;
    const canAdvance = showNext && !waitingForNext;
    const canRetry = pageError || imageError;
    const canZoomOut = zoom > 1, canZoomIn = zoom < 5;
    const button = document.activeElement;
    if (closing || !root || !(button instanceof HTMLButtonElement) || !root.contains(button)) return;
    if ((!canGoBack && button.matches(".prev")) || (!canAdvance && button.matches(".next")) ||
        (!canRetry && button.matches(".retry")) || (!canZoomOut && button.matches(".zoom-out")) ||
        (!canZoomIn && button.matches(".zoom-in"))) {
      root.focus({ preventScroll: true });
    }
  });
  let loadMore: (advance?: boolean) => void = () => {};
  let select: (newIndex: number, refresh?: boolean) => void = () => {};

  function close() {
    if (closing) return;
    closing = true;
    onclose();
  }

  $effect(() => {
    const owner = peerId, currentId = photoId, job = startAccountJob(slot);
    if (mask.enabled() || !accountJobIsCurrent(job)) {
      untrack(close);
      return;
    }
    let alive = true;
    let request = 0;
    const current = () => alive && !closing && accountJobIsCurrent(job) && !mask.enabled();
    const urls = new Map<string, Promise<string | null>>();
    const visited = new Set<number>();
    const initial: Slide = { id: currentId, date: null, cursor: null };
    let largePreview = false;
    photos = [initial];
    index = 0;
    total = 1;
    next = 0;
    loadingImage = loadingPage = pageError = imageError = false;
    src = preview = "";
    direction = 0;
    resetZoom();

    // The direct avatar and the original from history can share an ID but differ in size.
    const imageKey = (photo: Slide) => photo.cursor === null ? "avatar:" + photo.id : photo.id;
    function imageUrl(photo: Slide, refresh = false) {
      const key = imageKey(photo);
      let result = refresh ? undefined : urls.get(key);
      if (!result) {
        result = api.profilePhoto(owner, job.slot, photo.id, photo.cursor).catch(() => null);
        urls.set(key, result);
      }
      return result;
    }

    select = async (newIndex, refresh = false) => {
      const photo = photos[newIndex];
      if (!photo || !current()) return;
      const token = ++request;
      direction = Math.sign(newIndex - index);
      if (newIndex !== index) resetZoom();
      index = newIndex;
      src = "";
      imageError = false;
      loadingImage = true;
      const url = await imageUrl(photo, refresh);
      if (!current() || request !== token) return;
      if (url) src = url;
      else {
        urls.delete(imageKey(photo));
        imageError = true;
      }
      loadingImage = false;
      if (index > 0 && index >= photos.length - 2 && next !== null && !pageError) loadMore();
    };

    // Give fast history a head start. A slow response shouldn't leave a tiny thumbnail onscreen.
    const fallbackTimer = setTimeout(async () => {
      if (!current() || request || !loadingPage) return;
      const url = await imageUrl(initial);
      if (current() && url) {
        largePreview = true;
        preview = url;
      }
    }, 250);

    loadMore = async (advance = false) => {
      if (loadingPage || next === null || !current()) return;
      const cursor = next;
      const from = index;
      loadingPage = true;
      pageError = false;
      try {
        const page = await api.profilePhotos(owner, job.slot, cursor);
        if (!current()) return;
        const list = new Map(photos.map((photo) => [photo.id, photo]));
        for (const photo of page.photos) {
          if (!list.has(photo.id) || list.get(photo.id)?.cursor === null) list.set(photo.id, { ...photo, cursor });
        }
        visited.add(cursor);
        photos = [...list.values()];
        next = page.nextCursor !== null && !visited.has(page.nextCursor) ? page.nextCursor : null;
        total = page.total + (photos[0]?.cursor === null ? 1 : 0);
      } catch {
        if (current()) pageError = true;
      } finally {
        if (cursor === 0) clearTimeout(fallbackTimer);
        if (current()) {
          loadingPage = false;
          if (advance && index === from && index + 1 < photos.length) select(index + 1);
          else if (cursor === 0 && index === 0) select(0);
        }
      }
    };
    untrack(() => {
      void avatarUrl(owner, currentId, job.slot).then((url) => {
        if (current() && !largePreview) preview = url;
      }).catch(() => {});
      loadMore();
    });
    return () => {
      alive = false;
      clearTimeout(fallbackTimer);
    };
  });

  function navigate(step: number) {
    if (index + step >= photos.length) loadMore(true);
    else if (index + step >= 0) select(index + step);
  }

  function resetZoom() {
    zoom = 1;
    x = y = 0;
  }

  function pan(dx: number, dy: number) {
    const side = Math.min(stage.clientWidth, stage.clientHeight) * zoom;
    const maxX = Math.max(0, (side - stage.clientWidth) / 2);
    const maxY = Math.max(0, (side - stage.clientHeight) / 2);
    x = Math.max(-maxX, Math.min(maxX, dx));
    y = Math.max(-maxY, Math.min(maxY, dy));
  }

  function scale(value: number, px = 0, py = 0) {
    const before = zoom;
    zoom = Math.max(1, Math.min(5, value));
    pan(px - (px - x) * zoom / before, py - (py - y) * zoom / before);
  }

  function wheel(event: WheelEvent) {
    event.preventDefault();
    const rect = stage.getBoundingClientRect();
    const factor = event.deltaMode ? 0.1 : 0.003;
    scale(zoom * Math.exp(-event.deltaY * factor), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  }

  type Point = { x: number; y: number };
  const pointers = new Map<number, Point>();
  let start: Point = { x: 0, y: 0 };
  let origin: Point = { x: 0, y: 0 };
  let pinch = 0;
  function distance() {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  function pointerDown(event: PointerEvent) {
    if (event.button !== 0 || pointers.size >= 2) return;
    const point = { x: event.clientX, y: event.clientY };
    pointers.set(event.pointerId, point);
    stage.setPointerCapture?.(event.pointerId);
    if (pointers.size === 2) {
      pinch = distance() / zoom;
      ignoreClick = true;
      dragging = true;
    } else {
      start = point;
      origin = { x, y };
      ignoreClick = false;
    }
  }
  function pointerMove(event: PointerEvent) {
    if (!pointers.has(event.pointerId)) return;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      if (pinch > 0) scale(distance() / pinch);
      return;
    }
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.hypot(dx, dy) < 6 && !dragging) return;
    dragging = ignoreClick = true;
    if (zoom > 1) pan(origin.x + dx, origin.y + dy);
    else x = Math.max(-80, Math.min(80, dx * 0.4));
  }
  function pointerEnd(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return;
    if (pointers.size) {
      start = [...pointers.values()][0];
      origin = { x, y };
      return;
    }
    dragging = false;
    if (zoom === 1) {
      x = 0;
      const dx = event.clientX - start.x, dy = event.clientY - start.y;
      if (event.type === "pointerup" && !pinch && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
        ignoreClick = true;
        navigate(dx < 0 ? 1 : -1);
      }
    }
    pinch = 0;
  }

  function onKey(event: KeyboardEvent) {
    if (closing || event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || overlayAboveDrawerOpen(root)) return;
    if (trapFocusInContainer(event, root)) return;
    switch (event.key) {
      case "Escape": close(); break;
      case "ArrowLeft": navigate(-1); break;
      case "ArrowRight": navigate(1); break;
      case "Home": select(0); break;
      case "+": case "=": scale(zoom + 0.5); break;
      case "-": scale(zoom - 0.5); break;
      case "0": resetZoom(); break;
      default: return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  onMount(() => {
    const opener = document.activeElement;
    const node = root;
    node.focus({ preventScroll: true });
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (opener instanceof HTMLElement && opener.isConnected && !opener.closest("[inert]") &&
          (document.activeElement === document.body || node.contains(document.activeElement))) {
        opener.focus({ preventScroll: true });
      }
    };
  });

  function slideIn(_node: Element, sign: number) {
    if (!sign || !shouldAnimateViewer()) return { duration: 0 };
    return {
      duration: uiMotionDuration(160), easing: cubicOut,
      css: (t: number) => `opacity: ${t}; transform: translateX(${(1 - t) * 26 * sign}px)`,
    };
  }
</script>

<svelte:window onresize={() => { if (stage) pan(x, y); }} />

<div
  class="viewer profile-photo-viewer"
  class:closing
  use:portalToOverlays
  role="dialog"
  aria-label={`Фотография ${kind === "group" ? "группы" : kind === "channel" ? "канала" : "профиля"} ${title}`}
  aria-modal="true"
  tabindex="-1"
  bind:this={root}
  onoutrostart={() => { closing = true; }}
  inert={closing}
  in:viewerBackdropTransition|global={{ duration: 170 }}
  out:viewerBackdropTransition|global={{ exit: true, duration: 130 }}
>
  <button class="backdrop" aria-label="Закрыть просмотр" tabindex="-1" onclick={close}></button>
  {#if !mask.enabled()}
    <header in:viewerChromeTransition|global>
      <div class="caption" aria-live="polite" aria-atomic="true">
        <strong>{title}</strong>
        <div class="metadata">
          {#if available > 1}<span>{index + 1} из {available}</span>{/if}
          {#if selected?.date}
            <time datetime={new Date(selected.date * 1_000).toISOString()}>{dateFormat.format(selected.date * 1_000)}</time>
          {:else if !loadingPage}
            <span>Дата неизвестна</span>
          {/if}
        </div>
      </div>
      <button class="control" aria-label="Закрыть" title="Закрыть (Esc)" onclick={close}><Icon name="close" size={22} /></button>
    </header>
    <button
      bind:this={stage}
      class="stage"
      class:zoomed={zoom > 1}
      class:dragging
      aria-label={zoom === 1 ? "Закрыть фотографию" : "Вернуть исходный масштаб"}
      aria-busy={loadingImage || (loadingPage && !visibleUrl)}
      tabindex="-1"
      onclick={(event) => {
        if (ignoreClick && event.detail) { ignoreClick = false; return; }
        if (zoom > 1) resetZoom(); else close();
      }}
      onpointerdown={pointerDown}
      onpointermove={pointerMove}
      onpointerup={pointerEnd}
      onpointercancel={pointerEnd}
      onlostpointercapture={pointerEnd}
      onwheel={wheel}
      in:viewerMediaTransition|global={{ duration: 200 }}
    >
      {#key selected?.id}
        {#if visibleUrl}
          <span class="slide" in:slideIn={direction}>
            <img src={visibleUrl} alt="Фотография профиля {title}" draggable="false"
              style:transform="translate3d({x}px, {y}px, 0) scale({zoom})"
              onerror={(event) => {
                if (event.currentTarget.getAttribute("src") !== visibleUrl) return;
                if (src) { src = ""; imageError = true; } else preview = "";
              }} />
          </span>
        {:else if !imageError}
          <span class="loading" role="status">Загрузка…</span>
        {/if}
      {/key}
    </button>
    {#if index > 0}
      <button class="control prev" aria-label="Предыдущая фотография" title="Предыдущая (←)" onclick={() => navigate(-1)}>
        <Icon name="chevron-left" size={24} />
      </button>
    {/if}
    {#if showNext}
      <button class="control next" aria-label="Следующая фотография" title="Следующая (→)" disabled={waitingForNext} onclick={() => navigate(1)}>
        <Icon name="chevron-right" size={24} />
      </button>
    {/if}
    <footer in:viewerChromeTransition|global={{ y: 6 }}>
      {#if pageError || imageError}
        <button class="retry" onclick={() => { if (pageError) loadMore(); else select(index, true); }}>
          <Icon name="refresh" size={17} />
          {pageError ? "Повторить загрузку истории" : visibleUrl ? "Загрузить в полном размере" : "Повторить загрузку фото"}
        </button>
      {/if}
      <div class="toolbar">
        <button class="control zoom-out" aria-label="Уменьшить" title="Уменьшить (−)" disabled={zoom <= 1} onclick={() => scale(zoom - 0.5)}><Icon name="minus" size={18} /></button>
        <button class="reset" aria-label="Сбросить масштаб" title="Сбросить масштаб (0)" onclick={resetZoom}>{Math.round(zoom * 100)}%</button>
        <button class="control zoom-in" aria-label="Увеличить" title="Увеличить (+)" disabled={zoom >= 5} onclick={() => scale(zoom + 0.5)}><Icon name="plus" size={18} /></button>
      </div>
    </footer>
  {/if}
</div>

<style>
  .profile-photo-viewer {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer, 60);
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    grid-template-columns: minmax(0, 1fr);
    background: rgb(5 9 15 / 94%);
    color: white;
    outline: none;
    overflow: hidden;
    user-select: none;
    overscroll-behavior: contain;
    font-variant-numeric: tabular-nums;
    -webkit-app-region: no-drag;
  }
  .profile-photo-viewer.closing { pointer-events: none; }
  button {
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    color: inherit;
    background: transparent;
    cursor: pointer;
  }
  button:focus-visible { outline: 2px solid white; outline-offset: 2px; }
  .backdrop { position: absolute; inset: 0; cursor: zoom-out; }
  header, footer {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px clamp(12px, 3vw, 30px);
    pointer-events: none;
  }
  header { justify-content: space-between; }
  header button, footer button, .toolbar { pointer-events: auto; }
  .caption { min-width: 0; }
  .caption strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 16px; }
  .metadata { display: flex; flex-wrap: wrap; column-gap: 12px; row-gap: 2px; min-height: 16px; margin-top: 3px; color: #d1d8e3; font-size: 13px; }
  .stage {
    position: relative;
    min-width: 0;
    min-height: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    touch-action: none;
    cursor: zoom-out;
  }
  .stage.zoomed { cursor: grab; }
  .stage.dragging { cursor: grabbing; }
  .slide, img { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  img { object-fit: contain; transition: transform var(--dur-ui, 150ms) var(--ease-ui, ease); }
  .dragging img { transition: none; }
  .loading { color: #d1d8e3; font-size: 14px; }
  .control, .toolbar, .retry {
    flex: none;
    border-radius: 999px;
    background: rgb(34 41 52 / 87%);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 12%);
  }
  .control, .reset, .retry { transition: background-color var(--dur-ui, 150ms) var(--ease-ui, ease); }
  .control { width: 42px; height: 42px; }
  .prev, .next { position: absolute; top: calc(50% - 21px); }
  .prev { left: clamp(8px, 2.8vw, 32px); }
  .next { right: clamp(8px, 2.8vw, 32px); }
  footer { justify-content: center; flex-direction: column; }
  .retry, .toolbar { display: flex; align-items: center; }
  .retry { max-width: 100%; gap: 8px; padding: 8px 14px; font-size: 13px; }
  .toolbar .control { background: transparent; box-shadow: none; }
  .reset { border-radius: 12px; min-width: 62px; min-height: 32px; font-weight: 600; font-size: 14px; }
  button:disabled { opacity: 0.4; cursor: default; }
  .control:enabled:hover, .retry:hover, .reset:hover { background: #475464; }
  @media (max-height: 460px) {
    header, footer { padding-block: 5px; }
    .control { width: 36px; height: 36px; }
  }
  @media (prefers-reduced-motion: reduce) { img, button { transition: none; } }
  :global([data-reduced-motion="true"]) img, :global([data-eco="true"]) img, :global([data-bg-idle="true"]) img { transition: none; }
</style>
