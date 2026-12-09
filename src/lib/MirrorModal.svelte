<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { parseFloodWaitSec, sleepAbortable } from "./autoArchiver";
  import { api, type Dialog, type Message } from "./ipc";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { MirrorDedupStore } from "./mirrorDedup";
  import { trapFocusInContainer } from "./overlay";

  let {
    dialogs,
    accountSlot,
    onclose,
  }: {
    dialogs: Dialog[];
    accountSlot: string | number;
    onclose: () => void;
  } = $props();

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
  let skippedCount = $state(0);
  let scannedCount = $state(0);
  let dedupCount = $state(0);
  let abortController: AbortController | null = null;
  let panelEl = $state<HTMLDivElement>();
  let invokerEl: HTMLElement | null = null;

  const slotKey = $derived(String(accountSlot));

  // svelte-ignore state_referenced_locally
  let prevSlotKey = String(accountSlot);
  $effect(() => {
    const current = slotKey;
    if (current === prevSlotKey) return;
    prevSlotKey = current;
    if (running) stopMirror();
    sourcePeerId = dialogs[0]?.id ?? 0;
    targetPeerId = dialogs[1]?.id ?? dialogs[0]?.id ?? 0;
    statusText = "";
    errorText = "";
    copiedCount = 0;
    skippedCount = 0;
    scannedCount = 0;
  });

  function dedupStorageKey(src: number, dst: number, slot = slotKey): string {
    return `project_alpha:mirror:${slot}:${src}->${dst}`;
  }

  function loadDedupStore(src: number, dst: number, slot = slotKey): MirrorDedupStore {
    try {
      const raw = localStorage.getItem(dedupStorageKey(src, dst, slot));
      return MirrorDedupStore.parse(raw);
    } catch {
      return new MirrorDedupStore();
    }
  }

  function saveDedupStore(src: number, dst: number, store: MirrorDedupStore, slot = slotKey) {
    try {
      localStorage.setItem(dedupStorageKey(src, dst, slot), store.serialize());
      if (slot === slotKey && src === sourcePeerId && dst === targetPeerId) {
        dedupCount = store.size;
      }
    } catch {
      // Ignore storage quota errors.
    }
  }

  $effect(() => {
    dedupCount = loadDedupStore(sourcePeerId, targetPeerId).size;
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

  async function startMirror() {
    if (running) return;
    if (!sourcePeerId || !targetPeerId || sourcePeerId === targetPeerId) {
      errorText = "Выберите разные чаты для источника и назначения";
      return;
    }

    errorText = "";
    statusText = "Загрузка истории…";
    copiedCount = 0;
    skippedCount = 0;
    scannedCount = 0;
    floodWaitLeft = 0;
    running = true;

    const runSlot = slotKey;
    const runSrc = sourcePeerId;
    const runDst = targetPeerId;
    const runDropAuthor = dropAuthor;
    const controller = new AbortController();
    abortController = controller;
    const { signal } = controller;
    const isCurrentRun = () => abortController === controller && slotKey === runSlot;

    const dedup = loadDedupStore(runSrc, runDst, runSlot);
    const clampedBatch = Math.max(10, Math.min(100, Math.round(batchSize)));
    const clampedDelayMs = Math.max(1, Math.min(60, Math.round(delaySec))) * 1000;

    try {
      let beforeId: number | null = null;
      const toForward: number[] = [];

      while (!signal.aborted) {
        const page = await api.history(runSrc, beforeId, 100, runSlot);
        if (signal.aborted || !isCurrentRun()) break;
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

      if (toForward.length === 0 && !signal.aborted && isCurrentRun()) {
        statusText = "Новых сообщений для копирования не найдено";
        return;
      }

      for (let i = 0; i < toForward.length && !signal.aborted && isCurrentRun(); i += clampedBatch) {
        const chunk = toForward.slice(i, i + clampedBatch);
        const chunkSet = new Set(chunk);
        let sent = false;

        while (!sent && !signal.aborted && isCurrentRun()) {
          try {
            statusText =
              skippedCount > 0
                ? `Копирование ${copiedCount} / ${toForward.length} (пропущено ${skippedCount})…`
                : `Копирование ${copiedCount} / ${toForward.length}…`;
            const res = await api.forwardMessages(runSrc, chunk, runDst, runDropAuthor, runSlot);
            sent = true;
            let confirmedIds: number[];
            if (Array.isArray(res?.forwardedSourceIds)) {
              confirmedIds = res.forwardedSourceIds.filter((id) => chunkSet.has(id));
            } else if ((res?.skipped ?? 0) === 0 && (res?.rows?.length ?? 0) > 0) {
              confirmedIds = chunk;
            } else {
              confirmedIds = [];
            }
            const batchSkipped = Math.max(
              res?.skipped ?? 0,
              Math.max(0, chunk.length - confirmedIds.length),
            );
            if (confirmedIds.length > 0) {
              dedup.addMany(confirmedIds);
              // Persist strictly under the captured runSlot/runSrc/runDst even if the user switched slots mid-flight.
              saveDedupStore(runSrc, runDst, dedup, runSlot);
            }
            if (!isCurrentRun()) break;
            copiedCount += confirmedIds.length;
            skippedCount += batchSkipped;
          } catch (err) {
            const flood = parseFloodWaitSec(err);
            if (flood !== null) {
              for (let s = flood + 1; s > 0 && !signal.aborted && isCurrentRun(); s -= 1) {
                floodWaitLeft = s;
                statusText = `FLOOD_WAIT: пауза ${s} с…`;
                const ok = await sleepAbortable(1000, signal);
                if (!ok) break;
              }
              if (isCurrentRun()) floodWaitLeft = 0;
            } else {
              throw err;
            }
          }
        }

        if (i + clampedBatch < toForward.length && !signal.aborted && isCurrentRun()) {
          const ok = await sleepAbortable(clampedDelayMs, signal);
          if (!ok) break;
        }
      }

      if (isCurrentRun()) {
        if (!signal.aborted) {
          statusText =
            skippedCount > 0
              ? `Готово: скопировано ${copiedCount} сообщ. (пропущено ${skippedCount})`
              : `Готово: скопировано ${copiedCount} сообщ.`;
        } else {
          statusText =
            skippedCount > 0
              ? `Остановлено (скопировано ${copiedCount}, пропущено ${skippedCount})`
              : `Остановлено (скопировано ${copiedCount})`;
        }
      }
    } catch (err) {
      if (isCurrentRun()) {
        errorText = err instanceof Error ? err.message : String(err);
        statusText = "Ошибка копирования";
      }
    } finally {
      if (abortController === controller) {
        running = false;
        abortController = null;
        floodWaitLeft = 0;
      }
    }
  }

  function stopMirror() {
    abortController?.abort();
  }

  function onkeydown(event: KeyboardEvent) {
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (running) {
        stopMirror();
        return;
      }
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panelEl);
    }
  }

  onMount(() => {
    invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (sourcePeerId === 0 && dialogs.length > 0) {
      sourcePeerId = dialogs[0].id;
    }
    if (targetPeerId === 0 && dialogs.length > 0) {
      targetPeerId = dialogs[1]?.id ?? dialogs[0].id;
    }
    void tick().then(() => {
      if (panelEl && !panelEl.contains(document.activeElement)) {
        panelEl.focus();
      }
    });
  });

  onDestroy(() => {
    abortController?.abort();
    const ret = invokerEl;
    invokerEl = null;
    if (ret?.isConnected) void tick().then(() => ret.focus());
  });

  const progressPct = $derived(
    scannedCount > 0 && copiedCount > 0 ? Math.min(100, Math.round((copiedCount / Math.max(scannedCount, 1)) * 100)) : 0,
  );
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="mirror-modal">
  <div class="backdrop" onclick={() => { if (!running) onclose(); }} role="presentation"></div>
  <div
    class="panel glass-panel-static"
    role="dialog"
    aria-modal="true"
    aria-label="Зеркалирование чатов"
    tabindex="-1"
    bind:this={panelEl}
    use:floatingWindow={{ key: "mirror", minWidth: 420, minHeight: 360 }}
  >
    <header class="head">
      <h2>Зеркалирование чатов</h2>
      <button
        type="button"
        class="sheet-close-btn"
        use:squish={{ dragPull: true, scale: 0.94 }}
        disabled={running}
        onclick={() => { if (!running) onclose(); }}
        aria-label="Закрыть"
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="grid">
      <label class="field">
        <span>Источник</span>
        <select class="os-select" bind:value={sourcePeerId} disabled={running}>
          {#each dialogs as d (d.id)}
            <option value={d.id}>{d.title || d.id}</option>
          {/each}
        </select>
      </label>

      <label class="field">
        <span>Назначение</span>
        <select class="os-select" bind:value={targetPeerId} disabled={running}>
          {#each dialogs as d (d.id)}
            <option value={d.id}>{d.title || d.id}</option>
          {/each}
        </select>
      </label>
    </div>

    <label class="check">
      <span class="check-copy">Скрыть автора</span>
      <input type="checkbox" class="sr-only-input" bind:checked={dropAuthor} disabled={running} />
      <span class="os-switch compact" class:on={dropAuthor} aria-hidden="true"></span>
    </label>

    <div class="grid">
      <label class="field">
        <span>Размер пакета ({batchSize})</span>
        <input type="range" class="os-range" min="10" max="100" step="5" bind:value={batchSize} disabled={running} />
      </label>
      <label class="field">
        <span>Задержка ({delaySec} с)</span>
        <input type="range" class="os-range" min="1" max="60" step="1" bind:value={delaySec} disabled={running} />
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
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterText} disabled={running} /> Текст</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterPhoto} disabled={running} /> Фото</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterVideo} disabled={running} /> Видео</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterVoiceRound} disabled={running} /> Голос/Кружки</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterStickerGif} disabled={running} /> Стикеры/GIF</label>
        <label class="chip-check" use:squish={{ dragPull: true, scale: 0.94 }}><input type="checkbox" class="sr-only-input" bind:checked={filterDocument} disabled={running} /> Файлы</label>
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
    gap: 12px;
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
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .panel :is(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, button:not(.sheet-close-btn):not(.chip):not(.pill)) {
    border-radius: var(--radius-control, 12px);
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .os-select {
    max-width: 100%;
    width: 100%;
  }

  input[type="date"] {
    max-width: 100%;
    padding: 8px 10px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    font: inherit;
  }

  select:focus-visible,
  input[type="date"]:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  input[type="range"] {
    accent-color: var(--accent);
    margin: 4px 0;
  }

  .check {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .check-copy {
    flex: 1;
    min-width: 0;
  }

  .check .os-switch {
    flex: none;
  }

  @media (max-width: 480px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .filters {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .filters-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .filter-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .chip-check {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 12px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .chip-check:hover {
    border-color: rgb(255 255 255 / 20%);
  }

  .chip-check:has(:checked) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%);
    color: var(--text);
  }

  .status-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .progress-track {
    height: 6px;
    border-radius: var(--radius-pill, 9999px);
    border: 0.5px solid rgb(255 255 255 / 12%);
    background: rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 24%);
    overflow: hidden;
  }

  .progress-fill {
    height: 100%;
    border-radius: var(--radius-pill, 9999px);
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
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 2px;
  }

  .primary {
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%);
    color: var(--accent-text);
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  :global(:root[data-theme="light"]) select,
  :global(:root[data-theme="light"]) input[type="date"],
  :global(:root[data-theme="light"]) .chip-check {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .chip-check:hover {
    border-color: rgb(15 23 42 / 24%);
  }

  :global(:root[data-theme="light"]) .chip-check:has(:checked) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .status-box {
    background: linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .progress-track {
    border-color: rgb(15 23 42 / 10%);
    background: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 10%);
  }

  @keyframes mirror-indet {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(260%);
    }
  }

  :global(:root[data-eco="true"]) .progress-fill.indeterminate {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .progress-fill.indeterminate {
      animation: none;
    }
    .chip-check,
    .progress-fill,
    button {
      transition: none;
    }
  }
</style>
