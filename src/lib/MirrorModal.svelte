<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { api, type Dialog, type Message } from "./ipc";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";

  let {
    dialogs,
    accountSlot,
    onclose,
  }: {
    dialogs: Dialog[];
    accountSlot: number;
    onclose: () => void;
  } = $props();

  const DEDUP_CAP = 5000;

  let sourcePeerId = $state<number>(0);
  let targetPeerId = $state<number>(0);
  let dropAuthor = $state(true);
  let batchSize = $state(25);
  let delaySec = $state(3);
  let dateFrom = $state("");
  let dateTo = $state("");

  let filterText = $state(true);
  let filterPhoto = $state(true);
  let filterVideo = $state(true);
  let filterDocument = $state(true);
  let filterVoiceRound = $state(true);
  let filterStickerGif = $state(true);

  let running = $state(false);
  let statusText = $state("");
  let errorText = $state("");
  let floodWaitLeft = $state(0);
  let copiedCount = $state(0);
  let scannedCount = $state(0);
  let dedupCount = $state(0);
  let abortController: AbortController | null = null;

  const slotKey = $derived(String(accountSlot));

  function dedupStorageKey(src: number, dst: number): string {
    return `oxigram:mirror:${slotKey}:${src}->${dst}`;
  }

  function loadDedupSet(src: number, dst: number): Set<number> {
    try {
      const raw = localStorage.getItem(dedupStorageKey(src, dst));
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return new Set();
      return new Set(arr.filter((n): n is number => typeof n === "number"));
    } catch {
      return new Set();
    }
  }

  function saveDedupSet(src: number, dst: number, set: Set<number>) {
    try {
      const arr = Array.from(set);
      const trimmed = arr.length > DEDUP_CAP ? arr.slice(arr.length - DEDUP_CAP) : arr;
      localStorage.setItem(dedupStorageKey(src, dst), JSON.stringify(trimmed));
      dedupCount = trimmed.length;
    } catch {
      // Ignore storage quota errors.
    }
  }

  $effect(() => {
    dedupCount = loadDedupSet(sourcePeerId, targetPeerId).size;
  });

  function clearHistory() {
    try {
      localStorage.removeItem(dedupStorageKey(sourcePeerId, targetPeerId));
    } catch {
      // Ignore.
    }
    dedupCount = 0;
    statusText = "История дубликатов очищена";
  }

  function matchesKind(msg: Message): boolean {
    if (msg.deleted) return false;
    const k = msg.kind.toLowerCase();
    if (k === "text" || k === "" || k === "poll") return filterText;
    if (k === "photo") return filterPhoto;
    if (k === "video") return filterVideo;
    if (k === "voice" || k === "round") return filterVoiceRound;
    if (k === "sticker" || k === "gif") return filterStickerGif;
    return filterDocument;
  }

  function matchesDateRange(msg: Message): boolean {
    if (dateFrom) {
      const fromTs = Math.floor(new Date(`${dateFrom}T00:00:00`).getTime() / 1000);
      if (Number.isFinite(fromTs) && msg.date < fromTs) return false;
    }
    if (dateTo) {
      const toTs = Math.floor(new Date(`${dateTo}T23:59:59`).getTime() / 1000);
      if (Number.isFinite(toTs) && msg.date > toTs) return false;
    }
    return true;
  }

  function parseFloodWaitSec(err: unknown): number | null {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    const m = msg.match(/FLOOD_WAIT[_\s:]*(\d+)/i);
    if (!m) return null;
    const sec = Number(m[1]);
    return Number.isFinite(sec) && sec > 0 ? sec : 1;
  }

  async function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function startMirror() {
    if (running) return;
    if (!sourcePeerId || !targetPeerId || sourcePeerId === targetPeerId) {
      errorText = "Выберите разные чаты для источника и назначения";
      return;
    }

    errorText = "";
    statusText = "Загрузка истории…";
    copiedCount = 0;
    scannedCount = 0;
    floodWaitLeft = 0;
    running = true;

    const controller = new AbortController();
    abortController = controller;
    const { signal } = controller;

    const dedup = loadDedupSet(sourcePeerId, targetPeerId);
    const clampedBatch = Math.max(10, Math.min(100, Math.round(batchSize)));
    const clampedDelayMs = Math.max(1, Math.min(60, Math.round(delaySec))) * 1000;

    try {
      let beforeId: number | null = null;
      const toForward: number[] = [];

      while (!signal.aborted) {
        const page = await api.history(sourcePeerId, beforeId, 100, slotKey);
        if (page.length === 0) break;
        scannedCount += page.length;
        statusText = `Сканирование: ${scannedCount} сообщ. (к копированию: ${toForward.length})`;

        for (const msg of page) {
          if (!dedup.has(msg.id) && matchesKind(msg) && matchesDateRange(msg)) {
            toForward.push(msg.id);
          }
        }

        const oldest = page[page.length - 1];
        if (!oldest || oldest.id === beforeId) break;
        if (dateFrom) {
          const fromTs = Math.floor(new Date(`${dateFrom}T00:00:00`).getTime() / 1000);
          if (Number.isFinite(fromTs) && oldest.date < fromTs) break;
        }
        beforeId = oldest.id;
        if (page.length < 100) break;
      }

      // Forward oldest -> newest to preserve chronological order in target chat.
      toForward.reverse();

      if (toForward.length === 0 && !signal.aborted) {
        statusText = "Новых сообщений для копирования не найдено";
        running = false;
        return;
      }

      for (let i = 0; i < toForward.length && !signal.aborted; i += clampedBatch) {
        const chunk = toForward.slice(i, i + clampedBatch);
        let sent = false;

        while (!sent && !signal.aborted) {
          try {
            statusText = `Копирование ${copiedCount} / ${toForward.length}…`;
            await api.forwardMessages(sourcePeerId, chunk, targetPeerId, dropAuthor, slotKey);
            sent = true;
            for (const id of chunk) dedup.add(id);
            saveDedupSet(sourcePeerId, targetPeerId, dedup);
            copiedCount += chunk.length;
          } catch (err) {
            const flood = parseFloodWaitSec(err);
            if (flood !== null) {
              for (let s = flood + 1; s > 0 && !signal.aborted; s -= 1) {
                floodWaitLeft = s;
                statusText = `FLOOD_WAIT: пауза ${s} с…`;
                const ok = await sleepAbortable(1000, signal);
                if (!ok) break;
              }
              floodWaitLeft = 0;
            } else {
              throw err;
            }
          }
        }

        if (i + clampedBatch < toForward.length && !signal.aborted) {
          const ok = await sleepAbortable(clampedDelayMs, signal);
          if (!ok) break;
        }
      }

      if (!signal.aborted) {
        statusText = `Готово: скопировано ${copiedCount} сообщ.`;
      } else {
        statusText = `Остановлено (скопировано ${copiedCount})`;
      }
    } catch (err) {
      errorText = err instanceof Error ? err.message : String(err);
      statusText = "Ошибка копирования";
    } finally {
      running = false;
      abortController = null;
      floodWaitLeft = 0;
    }
  }

  function stopMirror() {
    abortController?.abort();
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (running) stopMirror();
      onclose();
    }
  }

  onMount(() => {
    if (sourcePeerId === 0 && dialogs.length > 0) {
      sourcePeerId = dialogs[0].id;
    }
    if (targetPeerId === 0 && dialogs.length > 0) {
      targetPeerId = dialogs[1]?.id ?? dialogs[0].id;
    }
  });

  onDestroy(() => {
    abortController?.abort();
  });

  const progressPct = $derived(
    scannedCount > 0 && copiedCount > 0 ? Math.min(100, Math.round((copiedCount / Math.max(copiedCount, 1)) * 100)) : 0,
  );
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="mirror-modal">
  <div class="backdrop" onclick={() => { if (!running) onclose(); }} role="presentation"></div>
  <div
    class="panel glass-panel"
    role="dialog"
    aria-modal="true"
    aria-label="Зеркалирование чатов"
    use:floatingWindow={{ key: "mirror", minWidth: 420, minHeight: 360 }}
  >
    <header class="head">
      <h2>Зеркалирование чатов</h2>
      <button
        type="button"
        class="close-btn"
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => { stopMirror(); onclose(); }}
        aria-label="Закрыть"
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="grid">
      <label class="field">
        <span>Источник</span>
        <select bind:value={sourcePeerId} disabled={running}>
          {#each dialogs as d (d.id)}
            <option value={d.id}>{d.title || d.id}</option>
          {/each}
        </select>
      </label>

      <label class="field">
        <span>Назначение</span>
        <select bind:value={targetPeerId} disabled={running}>
          {#each dialogs as d (d.id)}
            <option value={d.id}>{d.title || d.id}</option>
          {/each}
        </select>
      </label>
    </div>

    <label class="check">
      <input type="checkbox" bind:checked={dropAuthor} disabled={running} />
      Скрыть автора (пересылать без ссылки на отправителя)
    </label>

    <div class="grid">
      <label class="field">
        <span>Размер пакета ({batchSize})</span>
        <input type="range" min="10" max="100" step="5" bind:value={batchSize} disabled={running} />
      </label>
      <label class="field">
        <span>Задержка ({delaySec} с)</span>
        <input type="range" min="1" max="60" step="1" bind:value={delaySec} disabled={running} />
      </label>
    </div>

    <div class="grid">
      <label class="field">
        <span>С даты</span>
        <input type="date" bind:value={dateFrom} disabled={running} />
      </label>
      <label class="field">
        <span>По дату</span>
        <input type="date" bind:value={dateTo} disabled={running} />
      </label>
    </div>

    <div class="filters">
      <span class="filters-title">Типы сообщений:</span>
      <div class="filter-chips">
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterText} disabled={running} /> Текст</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterPhoto} disabled={running} /> Фото</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterVideo} disabled={running} /> Видео</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterVoiceRound} disabled={running} /> Голос/Кружки</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterStickerGif} disabled={running} /> Стикеры/GIF</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" bind:checked={filterDocument} disabled={running} /> Файлы</label>
      </div>
    </div>

    {#if running || statusText || errorText}
      <div class="status-box">
        {#if running}
          <div class="progress-track">
            <div class="progress-fill" class:indeterminate={copiedCount === 0} style:width="{progressPct}%"></div>
          </div>
        {/if}
        {#if statusText}
          <div class="status-line">{statusText}</div>
        {/if}
        {#if floodWaitLeft > 0}
          <div class="flood-line">Ожидание лимита Telegram: {floodWaitLeft} с</div>
        {/if}
        {#if errorText}
          <div class="error-line">{errorText}</div>
        {/if}
      </div>
    {/if}

    <footer class="actions">
      <button
        type="button"
        class="ghost"
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={clearHistory}
        disabled={running || dedupCount === 0}
      >
        Очистить историю ({dedupCount})
      </button>
      {#if running}
        <button type="button" class="danger" use:squish={{ dragPull: true, scale: 0.94 }} onclick={stopMirror}>Стоп</button>
      {:else}
        <button type="button" class="primary" use:squish={{ dragPull: true, scale: 0.94 }} onclick={startMirror}>Начать</button>
      {/if}
    </footer>
  </div>
</div>

<style>
  .mirror-modal {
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
    width: min(500px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 20px;
    border-radius: var(--radius-sheet, 22px);
  }

  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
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

  .panel :is(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, button:not(.close-btn):not(.chip):not(.pill):not(.ox-fw-zoom-btn):not(.ox-fw-zoom-val)) {
    border-radius: var(--radius-control, 12px);
  }

  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    font-size: 12.5px;
    color: var(--text-dim);
  }

  select,
  input[type="date"] {
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
  }

  input[type="range"] {
    accent-color: var(--accent);
    margin: 4px 0;
  }

  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13.5px;
    cursor: pointer;
  }

  .filters {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .filters-title {
    font-size: 12.5px;
    color: var(--text-dim);
  }

  .filter-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .chip-check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    font-size: 12px;
    cursor: pointer;
  }

  .status-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
    font-size: 12.5px;
  }

  .progress-track {
    height: 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 12%, transparent);
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 180ms ease;
  }

  .progress-fill.indeterminate {
    width: 40% !important;
    animation: mirror-indet 1.2s ease-in-out infinite;
  }

  .flood-line {
    color: var(--accent);
    font-weight: 500;
  }

  .error-line {
    color: var(--danger, #e5484d);
  }

  .actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 2px;
  }

  .primary {
    background: var(--accent);
    color: var(--accent-text);
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  @keyframes mirror-indet {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(260%);
    }
  }
</style>
