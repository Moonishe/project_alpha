<script module lang="ts">
  const GENITIVE_MONTHS = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
  ] as const;

  const NOMINATIVE_MONTHS = [
    "Январь",
    "Февраль",
    "Март",
    "Апрель",
    "Май",
    "Июнь",
    "Июль",
    "Август",
    "Сентябрь",
    "Октябрь",
    "Ноябрь",
    "Декабрь",
  ] as const;

  // The picker returns canonical paths. Windows settings may use a different
  // case, separator or dot segments for that same folder.
  function pathKey(path: string): string {
    if (/^[A-Za-z]:[\\/]/.test(path)) {
      const parts: string[] = [];
      // Keep the drive separate so even repeated ".." stops at its root.
      for (const part of path.slice(3).split(/[\\/]+/)) {
        if (!part || part === ".") continue;
        if (part === "..") parts.pop();
        else parts.push(part);
      }
      return [path.slice(0, 2), ...parts].join("/").toLowerCase();
    }
    return path.replace(/\/+$/, "");
  }

  /** Formats a media timestamp for the floating scroll date pill in Russian. */
  export function formatRussianDatePill(modifiedMs: number, nowMs = Date.now()): string {
    if (!Number.isFinite(modifiedMs) || modifiedMs <= 0) return "";
    const d = new Date(modifiedMs);
    const now = new Date(nowMs);
    if (Number.isNaN(d.getTime()) || Number.isNaN(now.getTime())) return "";

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((todayStart - targetStart) / 86_400_000);

    if (diffDays === 0) return "Сегодня";
    if (diffDays === 1) return "Вчера";
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getDate()} ${GENITIVE_MONTHS[d.getMonth()]}`;
    }
    return `${NOMINATIVE_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  }
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";
  import { api, formatFileSize, type LocalMediaFolder, type LocalMediaItem } from "./ipc";
  import { saveSettings, settings } from "./settings.svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { mediaKeyBlocked } from "./mediaOverlay";
  import { floatingWindow } from "./floatingWindow";
  import { overscroll, squish } from "./liquidGlass";

  let {
    onpick,
    onbrowse,
    onclose,
  }: {
    onpick: (files: File[]) => void;
    onbrowse: () => void;
    onclose: () => void;
  } = $props();

  type MediaFilter = "all" | "images" | "videos";
  const FILTER_OPTIONS: readonly { id: MediaFilter; label: string; icon: IconName }[] = [
    { id: "all", label: "Все", icon: "camera" },
    { id: "images", label: "Фото", icon: "image" },
    { id: "videos", label: "Видео", icon: "video" },
  ];

  const MAX_THUMB_CONCURRENCY = 2;
  const MAX_THUMB_CACHE = 64;
  const MAX_SUBMIT_CONCURRENCY = 2;
  const MAX_SUBMIT_BATCH_BYTES = 128 * 1024 * 1024;
  const EAGER_THUMB_COUNT = 12;

  let box = $state<HTMLDivElement>();
  let gridViewport = $state<HTMLDivElement>();
  let customFolderInput = $state<HTMLInputElement>();
  let invoker: HTMLElement | null = null;

  let folders = $state<LocalMediaFolder[]>([]);
  let activeFolderId = $state<string>("all");
  let mediaFilter = $state<MediaFilter>("all");
  let items = $state<LocalMediaItem[]>([]);
  let loading = $state(true);
  let errorMsg = $state("");
  let submitError = $state("");
  let submitting = $state(false);

  let addingFolder = $state(false);
  let customFolderDraft = $state("");

  let selectedPaths = $state<string[]>([]);
  let knownItems = new Map<string, LocalMediaItem>();

  let thumbUrls = $state<Record<string, string>>({});
  const thumbOrder: string[] = [];
  const requestedThumbs = new Set<string>();
  const failedThumbs = new Set<string>();
  const thumbQueue: LocalMediaItem[] = [];
  let activeThumbReads = 0;

  let scrollDateLabel = $state("");
  let datePillVisible = $state(false);
  let datePillTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollRaf = 0;
  let scrollPending = false;

  let unmounted = false;
  let loadGen = 0;
  let thumbGen = 0;
  let observer: IntersectionObserver | null = null;

  const selectedItems = $derived(
    selectedPaths
      .map((p) => knownItems.get(p) ?? items.find((item) => item.path === p))
      .filter((item): item is LocalMediaItem => Boolean(item)),
  );

  const selectedBytes = $derived(
    selectedItems.reduce((sum, item) => sum + (Number.isFinite(item.size) ? item.size : 0), 0),
  );

  const selectionIndexByPath = $derived.by(() => {
    const map = new Map<string, number>();
    selectedPaths.forEach((path, idx) => map.set(path, idx + 1));
    return map;
  });

  function clearDatePillTimer() {
    if (datePillTimer !== null) {
      clearTimeout(datePillTimer);
      datePillTimer = null;
    }
  }

  function revokeIfBlob(url: string | undefined) {
    if (url && url.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore invalid object URLs.
      }
    }
  }

  function clearThumbs() {
    thumbGen += 1;
    thumbQueue.length = 0;
    thumbOrder.length = 0;
    requestedThumbs.clear();
    failedThumbs.clear();
    for (const url of Object.values(thumbUrls)) revokeIfBlob(url);
    thumbUrls = {};
  }

  function disconnectObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function handleThumbError(path: string, url: string) {
    if (thumbUrls[path] !== url) return;
    revokeIfBlob(url);
    failedThumbs.add(path);
    requestedThumbs.delete(path);
    const nextMap = { ...thumbUrls };
    delete nextMap[path];
    thumbUrls = nextMap;
    const idx = thumbOrder.indexOf(path);
    if (idx !== -1) thumbOrder.splice(idx, 1);
  }

  function pumpThumbQueue() {
    while (activeThumbReads < MAX_THUMB_CONCURRENCY && thumbQueue.length > 0) {
      const next = thumbQueue.shift()!;
      if (next.isVideo || thumbUrls[next.path] || failedThumbs.has(next.path)) continue;
      const gen = thumbGen;
      activeThumbReads += 1;
      void (async () => {
        try {
          const url = await api.localMediaThumb(next.path);
          if (unmounted || gen !== thumbGen) {
            revokeIfBlob(url ?? undefined);
            return;
          }
          if (!url) {
            failedThumbs.add(next.path);
            requestedThumbs.delete(next.path);
            return;
          }
          const nextMap = { ...thumbUrls, [next.path]: url };
          thumbOrder.push(next.path);
          while (thumbOrder.length > MAX_THUMB_CACHE) {
            const evictPath = thumbOrder.shift()!;
            if (evictPath === next.path) continue;
            revokeIfBlob(nextMap[evictPath]);
            delete nextMap[evictPath];
            requestedThumbs.delete(evictPath);
          }
          thumbUrls = nextMap;
        } catch {
          if (!unmounted && gen === thumbGen) {
            failedThumbs.add(next.path);
            requestedThumbs.delete(next.path);
          }
        } finally {
          activeThumbReads -= 1;
          pumpThumbQueue();
        }
      })();
    }
  }

  function enqueueThumb(item: LocalMediaItem) {
    if (item.isVideo) return;
    if (thumbUrls[item.path] || requestedThumbs.has(item.path) || failedThumbs.has(item.path)) {
      return;
    }
    requestedThumbs.add(item.path);
    thumbQueue.push(item);
    pumpThumbQueue();
  }

  function setupThumbLoading(currentItems: LocalMediaItem[]) {
    disconnectObserver();
    const initialBatch = currentItems.filter((item) => !item.isVideo).slice(0, EAGER_THUMB_COUNT);
    for (const item of initialBatch) {
      enqueueThumb(item);
    }

    if (!gridViewport || currentItems.length === 0) return;

    if (typeof IntersectionObserver !== "function") {
      for (const item of currentItems) {
        if (!item.isVideo) enqueueThumb(item);
      }
      return;
    }

    const byPath = new Map(currentItems.map((item) => [item.path, item]));
    const generation = thumbGen;
    observer = new IntersectionObserver(
      (entries) => {
        if (unmounted || generation !== thumbGen) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const path = (entry.target as HTMLElement).dataset.thumbPath;
          if (!path) continue;
          const item = byPath.get(path);
          if (item) enqueueThumb(item);
        }
      },
      {
        root: gridViewport,
        rootMargin: "160px",
      },
    );

    const nodes = gridViewport.querySelectorAll<HTMLElement>("[data-thumb-path]");
    nodes.forEach((node) => observer?.observe(node));
  }

  function resolveFolderPaths(folderList: LocalMediaFolder[], folderId: string): string[] {
    if (folderId !== "all") {
      const found = folderList.find((f) => f.id === folderId);
      if (found) return [found.path];
    }
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const folder of folderList) {
      if (!folder.path || seen.has(folder.path)) continue;
      seen.add(folder.path);
      paths.push(folder.path);
    }
    return paths;
  }

  async function loadMedia() {
    const gen = ++loadGen;
    loading = true;
    errorMsg = "";
    datePillVisible = false;
    scrollDateLabel = "";
    clearDatePillTimer();
    clearThumbs();
    disconnectObserver();
    const keepSelected = new Set(selectedPaths);
    for (const key of knownItems.keys()) {
      if (!keepSelected.has(key)) knownItems.delete(key);
    }

    const paths = resolveFolderPaths(folders, activeFolderId);
    if (paths.length === 0) {
      items = [];
      loading = false;
      return;
    }

    try {
      const result = await api.listLocalMedia(paths, mediaFilter);
      if (unmounted || gen !== loadGen) return;
      const seenItemPaths = new Set<string>();
      const uniqueItems: LocalMediaItem[] = [];
      for (const item of result) {
        if (seenItemPaths.has(item.path)) continue;
        seenItemPaths.add(item.path);
        uniqueItems.push(item);
        knownItems.set(item.path, item);
      }
      items = uniqueItems;
      loading = false;
      await tick();
      if (unmounted || gen !== loadGen) return;
      setupThumbLoading(uniqueItems);
    } catch (err) {
      if (unmounted || gen !== loadGen) return;
      items = [];
      loading = false;
      errorMsg = err instanceof Error ? err.message : "Не удалось загрузить локальные медиа";
    }
  }

  let folderGen = 0;

  async function reloadFolders(preferPath?: string) {
    const fGen = ++folderGen;
    // Retire the previous folder immediately, before the new list resolves.
    loadGen += 1;
    disconnectObserver();
    clearThumbs();
    loading = true;
    errorMsg = "";
    try {
      const nextFolders = await api.listLocalMediaFolders(settings.photoPickerCustomFolders);
      if (unmounted || fGen !== folderGen) return;
      folders = nextFolders;

      if (preferPath) {
        const key = pathKey(preferPath);
        const matched = nextFolders.find((f) => pathKey(f.path) === key);
        if (matched) activeFolderId = matched.id;
      } else if (activeFolderId !== "all" && !nextFolders.some((f) => f.id === activeFolderId)) {
        activeFolderId = "all";
      }

      await loadMedia();
    } catch (err) {
      if (unmounted || fGen !== folderGen) return;
      folders = [];
      items = [];
      loading = false;
      errorMsg = err instanceof Error ? err.message : "Не удалось загрузить список папок";
    }
  }

  function selectFolder(id: string) {
    if (activeFolderId === id) return;
    activeFolderId = id;
    if (gridViewport) gridViewport.scrollTop = 0;
    void loadMedia();
  }

  function setFilter(next: MediaFilter) {
    if (mediaFilter === next) return;
    mediaFilter = next;
    if (gridViewport) gridViewport.scrollTop = 0;
    void loadMedia();
  }

  function folderTabId(id: string): string {
    return `photo-picker-folder-tab-${encodeURIComponent(id)}`;
  }

  function handleFolderTabsKeydown(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const tablist = event.currentTarget as HTMLElement;
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)')];
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || tabs.length === 0) return;

    let next = index;
    if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else next = tabs.length - 1;

    const folderId = tabs[next].dataset.folderId;
    if (!folderId) return;
    event.preventDefault();
    selectFolder(folderId);
    tabs[next].focus();
  }

  function handleFilterKeydown(event: KeyboardEvent) {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const group = event.currentTarget as HTMLElement;
    const radios = [...group.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)')];
    const index = radios.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || radios.length === 0) return;

    let next = index;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + radios.length) % radios.length;
    else if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % radios.length;
    else if (event.key === "Home") next = 0;
    else next = radios.length - 1;

    event.preventDefault();
    setFilter(FILTER_OPTIONS[next].id);
    radios[next].focus();
  }

  async function submitAddCustomFolder(event?: Event) {
    event?.preventDefault();
    const trimmed = customFolderDraft.trim();
    if (!trimmed) return;
    const key = pathKey(trimmed);
    const duplicate = settings.photoPickerCustomFolders.some((p) => pathKey(p) === key);
    if (!duplicate) {
      settings.photoPickerCustomFolders = [...settings.photoPickerCustomFolders, trimmed];
      saveSettings();
    }
    customFolderDraft = "";
    addingFolder = false;
    await reloadFolders(trimmed);
  }

  async function removeCustomFolder(folderPath: string) {
    const active = folders.find((f) => f.id === activeFolderId);
    const key = pathKey(folderPath);
    settings.photoPickerCustomFolders = settings.photoPickerCustomFolders.filter(
      (p) => pathKey(p) !== key,
    );
    // The scanner reads one directory level. Remove only that folder's files
    // and invalidate any confirmation that is still reading those bytes.
    const kept = selectedPaths.filter((path) => {
      const file = pathKey(path);
      return file.slice(0, file.lastIndexOf("/")) !== key;
    });
    if (kept.length !== selectedPaths.length) {
      selectedPaths = kept;
      submitError = "";
    }
    saveSettings();
    if (active && pathKey(active.path) === key) {
      activeFolderId = "all";
    }
    await reloadFolders();
  }

  function toggleAddFolderForm() {
    addingFolder = !addingFolder;
    if (addingFolder) {
      void tick().then(() => customFolderInput?.focus());
    }
  }

  function toggleSelect(item: LocalMediaItem) {
    knownItems.set(item.path, item);
    if (selectedPaths.includes(item.path)) {
      selectedPaths = selectedPaths.filter((p) => p !== item.path);
    } else {
      selectedPaths = [...selectedPaths, item.path];
    }
  }

  function handleTileDblClick(item: LocalMediaItem) {
    knownItems.set(item.path, item);
    if (!selectedPaths.includes(item.path)) {
      selectedPaths = [...selectedPaths, item.path];
    }
    void submitSelection();
  }

  async function submitSelection() {
    // Every change replaces selectedPaths. Even a clear followed by the same
    // selection must invalidate bytes read for the previous confirmation.
    const selection = selectedPaths;
    const current = () => !unmounted && selectedPaths === selection;
    const targets = [...selectedItems];
    if (targets.length === 0 || submitting) return;
    const estimatedBytes = targets.reduce((sum, item) => sum + Math.max(0, item.size || 0), 0);
    if (estimatedBytes > MAX_SUBMIT_BATCH_BYTES) {
      submitError = `Выбрано слишком много данных (${formatFileSize(estimatedBytes)}). Максимум за один раз — ${formatFileSize(MAX_SUBMIT_BATCH_BYTES)}.`;
      return;
    }
    submitting = true;
    submitError = "";
    try {
      const files = new Array<File>(targets.length);
      let cursor = 0;
      let totalBytes = 0;
      let hasFailed = false;
      let failed: unknown = undefined;
      const worker = async () => {
        while (current() && !hasFailed && cursor < targets.length) {
          const idx = cursor++;
          const item = targets[idx];
          try {
            const buf = await api.readLocalMediaBytes(item.path);
            if (!current() || hasFailed) return;
            totalBytes += buf.byteLength;
            if (totalBytes > MAX_SUBMIT_BATCH_BYTES) {
              hasFailed = true;
              failed = new Error(
                `Выбрано слишком много данных (>${formatFileSize(MAX_SUBMIT_BATCH_BYTES)}). Уменьшите выборку.`,
              );
              return;
            }
            files[idx] = new File([buf], item.name, {
              type: item.mime || "application/octet-stream",
              lastModified: item.modifiedMs || Date.now(),
            });
          } catch (err) {
            hasFailed = true;
            failed = err;
            return;
          }
        }
      };
      const workerCount = Math.min(MAX_SUBMIT_CONCURRENCY, targets.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (!current()) return;
      if (hasFailed) throw failed ?? new Error("Не удалось прочитать выбранные файлы");
      onpick(files);
    } catch (err) {
      if (!current()) return;
      submitError = err instanceof Error ? err.message : "Не удалось прочитать выбранные файлы";
    } finally {
      if (!unmounted) submitting = false;
    }
  }

  function updateDatePillOnScroll() {
    if (!settings.photoPickerDatePill || !gridViewport || items.length === 0) return;

    const viewportRect = gridViewport.getBoundingClientRect();
    let topIdx: number | null = null;

    if (viewportRect.height > 0) {
      const tiles = gridViewport.querySelectorAll<HTMLElement>("[data-item-idx]");
      for (const tile of tiles) {
        const rect = tile.getBoundingClientRect();
        if (rect.height <= 0) continue;
        if (rect.bottom > viewportRect.top + 4) {
          const idx = Number(tile.dataset.itemIdx);
          if (Number.isInteger(idx) && idx >= 0 && idx < items.length) {
            topIdx = idx;
            break;
          }
        }
      }
    }

    if (topIdx === null) {
      const maxScroll = Math.max(0, gridViewport.scrollHeight - gridViewport.clientHeight);
      if (maxScroll > 0 && gridViewport.scrollTop > 0) {
        const ratio = Math.min(1, Math.max(0, gridViewport.scrollTop / maxScroll));
        topIdx = Math.min(items.length - 1, Math.floor(ratio * items.length));
      } else {
        topIdx = 0;
      }
    }

    const label = formatRussianDatePill(items[topIdx]?.modifiedMs ?? 0);
    if (!label) return;
    scrollDateLabel = label;
    datePillVisible = true;
    clearDatePillTimer();
    datePillTimer = setTimeout(() => {
      datePillVisible = false;
      datePillTimer = null;
    }, 1100);
  }

  function onGridScroll() {
    if (!settings.photoPickerDatePill || !gridViewport || items.length === 0) return;
    if (!scrollRaf) {
      updateDatePillOnScroll();
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        if (!unmounted && scrollPending) {
          scrollPending = false;
          updateDatePillOnScroll();
        }
      });
    } else {
      scrollPending = true;
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if ((event.key !== "Escape" && event.key !== "Tab") || mediaKeyBlocked(event, box)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    void reloadFolders();
    return () => {
      unmounted = true;
      loadGen += 1;
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
      clearDatePillTimer();
      disconnectObserver();
      clearThumbs();
      knownItems.clear();
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) invoker.focus();
    };
  });
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="photo-picker">
  <div class="backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="pp-box glass-panel-static"
    role="dialog"
    aria-modal="true"
    aria-label="Выбор медиа"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "photo-picker", minWidth: 520, minHeight: 440 }}
  >
    <header class="pp-head">
      <div class="pp-title-wrap">
        <h2>Медиа</h2>
        <span class="pp-count">{items.length}</span>
      </div>
      <div class="pp-head-controls">
        <div class="pp-filter-seg" role="radiogroup" aria-label="Фильтр медиа" tabindex="-1" onkeydown={handleFilterKeydown}>
          {#each FILTER_OPTIONS as opt (opt.id)}
            <button
              type="button"
              role="radio"
              aria-checked={mediaFilter === opt.id}
              tabindex={mediaFilter === opt.id ? 0 : -1}
              class="pp-seg-btn"
              class:active={mediaFilter === opt.id}
              onclick={() => setFilter(opt.id)}
              use:squish={{ dragPull: true, scale: 0.94 }}
            ><Icon name={opt.icon} size={14} />{opt.label}</button>
          {/each}
        </div>
        <button
          type="button"
          class="ghost pp-browse"
          onclick={onbrowse}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >Обзор файлов…</button>
        <button
          type="button"
          class="sheet-close-btn"
          aria-label="Закрыть"
          onclick={onclose}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    <div class="pp-folder-bar">
      <div class="pp-folders" role="tablist" aria-label="Папки медиа" tabindex="-1" onkeydown={handleFolderTabsKeydown}>
      <button
        type="button"
        role="tab"
        id={folderTabId("all")}
        data-folder-id="all"
        aria-controls="photo-picker-folder-panel"
        aria-selected={activeFolderId === "all"}
        tabindex={activeFolderId === "all" ? 0 : -1}
        class="pp-folder-chip"
        class:active={activeFolderId === "all"}
        onclick={() => selectFolder("all")}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >Все</button>

      {#each folders as folder (folder.id)}
        {#if folder.kind === "custom"}
          <button
            type="button"
            role="tab"
            id={folderTabId(folder.id)}
            data-folder-id={folder.id}
            aria-controls="photo-picker-folder-panel"
            aria-selected={activeFolderId === folder.id}
            tabindex={activeFolderId === folder.id ? 0 : -1}
            class="pp-folder-chip"
            class:active={activeFolderId === folder.id}
            onclick={() => selectFolder(folder.id)}
            use:squish={{ dragPull: true, scale: 0.94 }}
          >
            <span>{folder.name}</span>
            <span class="pp-folder-count">{folder.count}</span>
          </button>
        {:else}
          <button
            type="button"
            role="tab"
            id={folderTabId(folder.id)}
            data-folder-id={folder.id}
            aria-controls="photo-picker-folder-panel"
            aria-selected={activeFolderId === folder.id}
            tabindex={activeFolderId === folder.id ? 0 : -1}
            class="pp-folder-chip"
            class:active={activeFolderId === folder.id}
            onclick={() => selectFolder(folder.id)}
            use:squish={{ dragPull: true, scale: 0.94 }}
          >
            <span>{folder.name}</span>
            <span class="pp-folder-count">{folder.count}</span>
          </button>
        {/if}
      {/each}

      </div>

      <div class="pp-folder-actions" role="group" aria-label="Управление папками медиа">
      {#each folders.filter((folder) => folder.kind === "custom") as folder (folder.id)}
        <button
          type="button"
          class="pp-folder-remove"
          aria-label={`Удалить папку ${folder.name}`}
          title="Удалить папку"
          onclick={() => void removeCustomFolder(folder.path)}
        ><Icon name="close" size={14} tone="solid" /></button>
      {/each}
      <button
        type="button"
        class="pp-add-folder-btn"
        aria-expanded={addingFolder}
        onclick={toggleAddFolderForm}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >+ Папка</button>
      </div>
    </div>

    {#if addingFolder}
      <form class="pp-add-folder-form" onsubmit={(e) => void submitAddCustomFolder(e)}>
        <input
          type="text"
          bind:this={customFolderInput}
          bind:value={customFolderDraft}
          placeholder="Путь к папке, например C:\Photos"
          aria-label="Путь к папке"
        />
        <button
          type="submit"
          class="primary pp-add-folder-submit"
          disabled={!customFolderDraft.trim()}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >Добавить</button>
      </form>
    {/if}

    <div class="pp-grid-area">
      {#if settings.photoPickerDatePill && scrollDateLabel && datePillVisible}
        <div class="pp-date-pill" aria-live="polite">{scrollDateLabel}</div>
      {/if}

      <div
        id="photo-picker-folder-panel"
        class="pp-grid-scroll"
        role="tabpanel"
        aria-labelledby={folderTabId(activeFolderId)}
        tabindex="0"
        bind:this={gridViewport}
        onscroll={onGridScroll}
      >
        {#if loading}
          <div class="pp-state">Загрузка медиа…</div>
        {:else if errorMsg}
          <div class="pp-state pp-state-error">
            <span>{errorMsg}</span>
            <button
              type="button"
              class="ghost"
              onclick={() => void reloadFolders()}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >Повторить</button>
          </div>
        {:else if items.length === 0}
          <div class="pp-state">
            <span>В этой папке нет подходящих медиафайлов</span>
            <button
              type="button"
              class="ghost"
              onclick={onbrowse}
              use:squish={{ dragPull: true, scale: 0.94 }}
            >Обзор файлов…</button>
          </div>
        {:else}
          <div class="pp-grid" use:overscroll={{ scroller: gridViewport }}>
            {#each items as item, idx (item.path)}
              {@const selOrder = selectionIndexByPath.get(item.path) ?? 0}
              {@const thumb = thumbUrls[item.path]}
              <button
                type="button"
                class="pp-tile"
                class:selected={selOrder > 0}
                class:video={item.isVideo}
                data-item-idx={idx}
                data-thumb-path={item.isVideo ? undefined : item.path}
                aria-pressed={selOrder > 0}
                aria-label={item.name}
                onclick={() => toggleSelect(item)}
                ondblclick={() => handleTileDblClick(item)}
              >
                {#if item.isVideo}
                  <span class="pp-video-preview" aria-hidden="true">
                    <Icon name="video" size={24} tone="solid" />
                    <span class="pp-video-play">
                      <Icon name="play" size={12} tone="solid" />
                    </span>
                  </span>
                {:else if thumb}
                  <img
                    src={thumb}
                    alt=""
                    decoding="async"
                    loading="lazy"
                    onerror={() => handleThumbError(item.path, thumb)}
                  />
                {:else}
                  <span class="pp-image-placeholder" aria-hidden="true">
                    <Icon name="image" size={22} tone="muted" />
                  </span>
                {/if}

                <span class="pp-order-pill" class:selected={selOrder > 0} aria-hidden="true">
                  {#if selOrder > 0}
                    {selOrder}
                  {/if}
                </span>

                <span class="pp-info-pill" aria-hidden="true">
                  {item.ext.toUpperCase()} · {formatFileSize(item.size)}
                </span>
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </div>

    {#if submitError}
      <div class="pp-submit-error" role="alert">{submitError}</div>
    {/if}

    <footer class="pp-foot">
      <div class="pp-foot-left">
        {#if selectedItems.length > 0}
          <span class="pp-sel-summary">
            Выбрано: {selectedItems.length} · {formatFileSize(selectedBytes)}
          </span>
          <button
            type="button"
            class="ghost pp-clear-sel"
            onclick={() => (selectedPaths = [])}
            use:squish={{ dragPull: true, scale: 0.94 }}
          >Сбросить</button>
        {/if}
      </div>
      <div class="pp-foot-right">
        <button
          type="button"
          class="ghost"
          onclick={onclose}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >Отмена</button>
        <button
          type="button"
          class="primary"
          disabled={selectedItems.length === 0 || submitting}
          onclick={() => void submitSelection()}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          {submitting
            ? "Загрузка…"
            : selectedItems.length > 0
              ? `Выбрать (${selectedItems.length})`
              : "Выбрать"}
        </button>
      </div>
    </footer>
  </div>
</div>

<style>
  .photo-picker {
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
    animation: pp-backdrop-in 170ms ease both;
  }

  .pp-box {
    position: relative;
    width: min(640px, 100%);
    height: min(560px, 100%);
    max-height: 100%;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 18px 20px;
    border-radius: var(--radius-sheet, 22px);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    overflow-x: clip;
    overflow-y: auto;
    animation: pp-box-in 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes pp-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes pp-box-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .pp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    flex: none;
  }

  .pp-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .pp-title-wrap h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .pp-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    min-height: 22px;
    height: auto;
    padding: 1px 7px;
    line-height: 1.2;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-input) 82%, transparent);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .pp-head-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
  }

  .pp-filter-seg {
    display: inline-grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    min-width: 0;
    max-width: 100%;
    gap: 2px;
    padding: 3px;
    border-radius: 11px;
    background: color-mix(in srgb, var(--bg-input) 80%, transparent);
    border: 1px solid var(--contour-edge);
  }

  .pp-seg-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    min-width: 0;
    padding: 4px 10px;
    white-space: normal;
    overflow-wrap: anywhere;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .pp-seg-btn:hover:not(.active) {
    color: var(--text);
    background: color-mix(in srgb, var(--bg-hover) 60%, transparent);
  }

  .pp-seg-btn.active {
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .pp-browse {
    padding: 6px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    border-radius: var(--radius-control, 12px);
  }

  .pp-folders {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
    scrollbar-width: thin;
  }

  .pp-folder-bar {
    flex: none;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .pp-folder-actions {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }

  .pp-folder-chip,
  .pp-add-folder-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .pp-folder-chip:hover:not(.active),
  .pp-add-folder-btn:hover {
    color: var(--text);
    background: var(--bg-hover);
  }

  .pp-folder-chip.active {
    background: color-mix(in srgb, var(--accent) 22%, var(--bg-input));
    border-color: var(--accent);
    color: var(--text);
    font-weight: 600;
  }

  .pp-folder-remove {
    flex: none;
    width: 26px;
    height: 26px;
    min-width: 26px;
    min-height: 26px;
    padding: 0;
    margin-right: 1px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .pp-folder-remove:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .pp-folder-chip:focus-visible,
  .pp-folder-remove:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .pp-folder-count {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    opacity: 0.72;
    font-variant-numeric: tabular-nums;
  }

  .pp-add-folder-btn {
    border-style: dashed;
  }

  .pp-add-folder-form {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .pp-add-folder-form input {
    flex: 1;
    min-width: 0;
    padding: 7px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .pp-add-folder-form input:focus {
    border-color: var(--accent);
  }

  .pp-add-folder-submit {
    flex: none;
    padding: 7px 12px;
    border-radius: var(--radius-control, 12px);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .pp-grid-area {
    position: relative;
    flex: 1;
    min-height: min(160px, 30dvh);
    display: flex;
    flex-direction: column;
    border-radius: 14px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-input) 58%, transparent);
    overflow: hidden;
  }

  .pp-date-pill {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 4;
    pointer-events: none;
    padding: 4px 12px;
    border-radius: 999px;
    background: rgb(12 16 26 / 84%);
    color: #f4f7fb;
    border: 1px solid rgb(255 255 255 / 18%);
    box-shadow: 0 4px 14px rgb(0 0 0 / 28%);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }

  .pp-grid-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
  }

  .pp-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(112px, 100%), 1fr));
    gap: 8px;
    padding: 10px;
  }

  .pp-tile {
    position: relative;
    aspect-ratio: 1;
    padding: 0;
    border: 1.5px solid rgb(255 255 255 / 10%);
    border-radius: 12px;
    overflow: hidden;
    background: rgb(14 18 28 / 72%);
    color: #f4f7fb;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: transform 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    content-visibility: auto;
    contain-intrinsic-size: auto 110px;
  }

  .pp-tile:hover {
    border-color: rgb(255 255 255 / 32%);
  }

  .pp-tile:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .pp-tile.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 45%, transparent);
  }

  .pp-tile img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    pointer-events: none;
  }

  .pp-image-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    background: color-mix(in srgb, var(--bg-input) 85%, transparent);
    color: var(--text-dim);
  }

  .pp-video-preview {
    position: relative;
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background:
      radial-gradient(circle at 30% 25%, rgb(255 255 255 / 12%), transparent 60%),
      linear-gradient(155deg, rgb(22 28 42 / 94%), rgb(10 14 22 / 96%));
    color: #f4f7fb;
  }

  .pp-video-play {
    position: absolute;
    bottom: 8px;
    right: 8px;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgb(10 14 22 / 78%);
    border: 1px solid rgb(255 255 255 / 22%);
  }

  .pp-order-pill {
    position: absolute;
    top: 6px;
    right: 6px;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 22px;
    min-height: 22px;
    height: auto;
    padding: 1px 5px;
    border-radius: 999px;
    border: 1.5px solid rgb(255 255 255 / 82%);
    background: rgb(10 14 22 / 46%);
    color: var(--accent-text, #fff);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    line-height: 1.2;
    text-align: center;
    font-variant-numeric: tabular-nums;
    pointer-events: none;
    transition: background-color 140ms ease, border-color 140ms ease, transform 140ms ease;
  }

  .pp-order-pill.selected {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .pp-info-pill {
    position: absolute;
    left: 6px;
    bottom: 6px;
    z-index: 2;
    max-width: calc(100% - 12px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    pointer-events: none;
    padding: 2px 6px;
    border-radius: 999px;
    background: rgb(10 14 22 / 78%);
    color: #f4f7fb;
    border: 1px solid rgb(255 255 255 / 16%);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  .pp-state {
    min-height: 220px;
    padding: 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    text-align: center;
    color: var(--text-dim);
  }

  .pp-state-error {
    color: var(--danger);
  }

  .pp-submit-error {
    flex: none;
    color: var(--danger);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .pp-foot {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .pp-foot-left,
  .pp-foot-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    min-width: 0;
    max-width: 100%;
    gap: 8px;
  }

  .pp-sel-summary {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .pp-clear-sel {
    padding: 5px 9px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    border-radius: var(--radius-control, 12px);
  }

  .pp-foot-right button {
    border-radius: var(--radius-control, 12px);
  }

  .primary {
    background: var(--accent);
    color: var(--accent-text);
  }

  .primary:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .pp-filter-seg {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .pp-seg-btn:hover:not(.active) {
    color: var(--text);
    background: rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .pp-seg-btn.active {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 1px 3px rgb(15 23 42 / 10%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .pp-folder-chip,
  :global(:root[data-theme="light"]) .pp-add-folder-btn {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .pp-folder-chip.active {
    background: color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 92%));
    border-color: var(--accent);
  }

  :global(:root[data-theme="light"]) .pp-folder-chip:hover:not(.active),
  :global(:root[data-theme="light"]) .pp-add-folder-btn:hover,
  :global(:root[data-theme="light"]) .pp-folder-remove:hover {
    background: rgb(255 255 255 / 96%);
    border-color: rgb(15 23 42 / 22%);
  }

  :global(:root[data-theme="light"]) .pp-grid-area {
    background: rgb(15 23 42 / 4%);
    border-color: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .pp-tile {
    border-color: rgb(15 23 42 / 12%);
    background: rgb(241 245 249 / 92%);
  }

  :global(:root[data-theme="light"]) .pp-tile:hover {
    border-color: rgb(15 23 42 / 34%);
  }

  :global(:root[data-theme="light"]) .pp-tile.selected {
    border-color: var(--accent);
  }

  :global(:root[data-theme="light"]) .primary:hover:not(:disabled) {
    filter: brightness(0.95);
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .backdrop,
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .pp-box {
    animation: none;
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) :is(
    .pp-seg-btn,
    .pp-folder-chip,
    .pp-add-folder-btn,
    .pp-folder-remove,
    .pp-tile,
    .pp-order-pill
  ) {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .pp-box {
      animation: none;
    }

    .pp-seg-btn,
    .pp-folder-chip,
    .pp-add-folder-btn,
    .pp-folder-remove,
    .pp-tile,
    .pp-order-pill {
      transition: none;
    }
  }
</style>
