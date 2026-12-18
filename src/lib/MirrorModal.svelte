<script module lang="ts">
  import { SvelteSet } from "svelte/reactivity";

  // The modal may be reopened for the same pair while the previous IPC
  // request is still being acknowledged. Keep only the pending pair keys.
  const forwarding = new SvelteSet<string>();
</script>

<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { parseFloodWaitSec, sleepAbortable } from "./autoArchiver";
  import { accountJobIsCurrent, api, describeError, dialogTitle, startAccountJob, type Dialog, type HistoryPage, type Message } from "./ipc";
  import Confirm from "./Confirm.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { MirrorDedupStore } from "./mirrorDedup";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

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

  type MirrorReviewPlan = {
    key: string;
    slot: string;
    visit: ReturnType<typeof startAccountJob>;
    sourcePeerId: number;
    targetPeerId: number;
    sourceTitle: string;
    targetTitle: string;
    dropAuthor: boolean;
    dateRange: string;
    typesLabel: string;
    toForward: number[];
    scannedCount: number;
    clampedBatch: number;
    clampedDelayMs: number;
  };

  let running = $state(false);
  let statusText = $state("");
  let errorText = $state("");
  let floodWaitLeft = $state(0);
  let copiedCount = $state(0);
  let skippedCount = $state(0);
  let scannedCount = $state(0);
  let dedupCount = $state(0);
  let batchTotal = $state(0);
  let storageError = $state("");
  let clearKey = $state<string | null>(null);
  let reviewPlan = $state.raw<MirrorReviewPlan | null>(null);
  let reviewEl = $state<HTMLDivElement>();
  let statusEl = $state<HTMLDivElement>();
  let stopping = $state(false);
  // Retain uncommitted confirmations only in this dialog, by slot and peer pair.
  const unsaved = new Map<string, MirrorDedupStore>();
  let abortController: AbortController | null = null;
  let panelEl = $state<HTMLDivElement>();
  let invokerEl: HTMLElement | null = null;

  const slotKey = $derived(String(accountSlot));

  const sourceDialog = $derived(dialogs.find(d => d.id === sourcePeerId) ?? null);
  const targetDialog = $derived(dialogs.find(d => d.id === targetPeerId) ?? null);
  const sourceAvailable = $derived(sourceDialog !== null);
  const targetAvailable = $derived(targetDialog !== null);
  const activeKey = $derived(`project_alpha:mirror:${slotKey}:${sourcePeerId}->${targetPeerId}`);

  let initializedSlot: string | undefined;
  $effect(() => {
    const current = slotKey;
    if (current === initializedSlot) return;
    initializedSlot = current;
    abortController?.abort();
    abortController = null;
    running = false;
    stopping = false;
    floodWaitLeft = 0;
    reviewPlan = null;
    sourcePeerId = 0;
    targetPeerId = 0;
  });

  function loadHistory(key: string): MirrorDedupStore | null {
    const pending = unsaved.get(key);
    if (pending) return pending;
    try {
      const store = MirrorDedupStore.read(localStorage.getItem(key));
      storageError = store ? "" : "История копирования повреждена. Проверьте её перед повторным запуском.";
      return store;
    } catch {
      storageError = "Не удалось открыть историю копирования. Повторите попытку.";
      return null;
    }
  }

  function saveHistory(key: string, store: MirrorDedupStore): boolean {
    const current = key === activeKey;
    if (current) dedupCount = store.size;
    try {
      localStorage.setItem(key, store.serialize());
      unsaved.delete(key);
      if (current) storageError = "";
      return true;
    } catch {
      unsaved.set(key, store);
      if (current) storageError = "Не удалось сохранить историю копирования. Освободите место и повторите запуск до закрытия окна, чтобы избежать повторов.";
      return false;
    }
  }

  $effect(() => {
    const key = activeKey;
    clearKey = null;
    statusText = "";
    errorText = "";
    storageError = "";
    dedupCount = loadHistory(key)?.size ?? 0;
    if (unsaved.has(key)) untrack(() => saveHistory(key, unsaved.get(key)!));
  });

  $effect(() => {
    if (masked) {
      clearKey = null;
      reviewPlan = null;
    }
  });

  $effect(() => {
    void activeKey;
    void sourceAvailable;
    void targetAvailable;
    void dropAuthor;
    void batchSize;
    void delaySec;
    void dateFrom;
    void dateTo;
    void filterText;
    void filterPhoto;
    void filterVideo;
    void filterVoiceRound;
    void filterStickerGif;
    void filterDocument;
    void clearKey;
    reviewPlan = null;
  });

  function clearHistory() {
    const key = clearKey;
    clearKey = null;
    if (running || masked || !key || key !== activeKey || forwarding.has(key)) return;
    statusText = "";
    errorText = "";
    try {
      localStorage.removeItem(key);
    } catch {
      storageError = "Не удалось очистить историю копирования. Повторите попытку.";
      return;
    }
    unsaved.delete(key);
    storageError = "";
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

  function selectedTypesSummary(): string {
    const labels: string[] = [];
    if (filterText) labels.push("Текст");
    if (filterPhoto) labels.push("Фото");
    if (filterVideo) labels.push("Видео");
    if (filterVoiceRound) labels.push("Голос/Кружки");
    if (filterStickerGif) labels.push("Стикеры/GIF");
    if (filterDocument) labels.push("Файлы");
    return labels.length === 6 ? "Все типы" : labels.join(", ");
  }

  function dateRangeSummary(from: string, to: string): string {
    if (from && to) return `${from} — ${to}`;
    if (from) return `С ${from}`;
    if (to) return `По ${to}`;
    return "За всё время";
  }

  async function prepareMirror() {
    if (running || masked || clearKey || forwarding.has(activeKey)) return;
    errorText = "";
    statusText = "";
    reviewPlan = null;
    if (!sourcePeerId || !targetPeerId || !sourceDialog || !targetDialog || sourcePeerId === targetPeerId) {
      errorText = "Выберите разные чаты для источника и назначения";
      return;
    }
    const fromTs = dateFrom ? new Date(dateFrom + "T00:00:00").getTime() / 1000 : -Infinity;
    const toTs = dateTo ? new Date(dateTo + "T23:59:59").getTime() / 1000 : Infinity;
    if (panelEl?.querySelector<HTMLInputElement>('input[type="date"]:invalid')) {
      errorText = "Проверьте, что даты указаны полностью.";
      return;
    }
    if (!(fromTs <= toTs)) {
      errorText = "Дата начала должна быть не позже даты окончания.";
      return;
    }
    if (!filterText && !filterPhoto && !filterVideo && !filterVoiceRound && !filterStickerGif && !filterDocument) {
      errorText = "Выберите хотя бы один тип сообщений.";
      return;
    }
    // Keep the explicit IPC slot and track the visit independently. Switching
    // away and back to the same account must invalidate a pending scan.
    const visit = startAccountJob();
    if (!slotKey.trim() || !accountJobIsCurrent(visit)) {
      errorText = "Дождитесь загрузки аккаунта.";
      return;
    }
    const key = activeKey;
    const dedup = loadHistory(key);
    if (!dedup || (unsaved.has(key) && !saveHistory(key, dedup))) return;
    statusText = "Загрузка истории…";
    copiedCount = 0;
    skippedCount = 0;
    scannedCount = 0;
    batchTotal = 0;
    floodWaitLeft = 0;
    running = true;
    stopping = false;
    const runSlot = slotKey;
    const runSrc = sourcePeerId;
    const runDst = targetPeerId;
    const runSrcTitle = dialogTitle(sourceDialog);
    const runDstTitle = dialogTitle(targetDialog);
    const runDropAuthor = dropAuthor;
    const runDateRange = dateRangeSummary(dateFrom, dateTo);
    const runTypesLabel = selectedTypesSummary();
    const controller = new AbortController();
    abortController = controller;
    const { signal } = controller;
    const isCurrentRun = () => abortController === controller && activeKey === key &&
      sourceAvailable && targetAvailable && accountJobIsCurrent(visit);
    const clampedBatch = Math.max(10, Math.min(100, Math.round(batchSize)));
    const clampedDelayMs = Math.max(1, Math.min(60, Math.round(delaySec))) * 1000;

    try {
      let beforeId: number | null = null;
      const pending = new Set<number>();
      while (!signal.aborted && isCurrentRun()) {
        const { messages: page, nextBeforeId }: HistoryPage = await api.historyPage(
          runSrc, beforeId, 100, runSlot,
        );
        if (signal.aborted || !isCurrentRun()) break;
        scannedCount += page.length;
        for (const msg of page) {
          if (msg.peerId === runSrc && Number.isSafeInteger(msg.id) && msg.id > 0 &&
              msg.date >= fromTs && msg.date <= toTs && !dedup.has(msg.id) && matchesKind(msg)) {
            pending.add(msg.id);
          }
        }
        statusText = `Просмотрено ${scannedCount}, выбрано ${pending.size}`;
        if (nextBeforeId === null || !Number.isSafeInteger(nextBeforeId) || nextBeforeId <= 0 ||
            (beforeId !== null && nextBeforeId >= beforeId)) break;
        if (dateFrom && page.length && page.every(msg => msg.peerId === runSrc && msg.date < fromTs)) break;
        beforeId = nextBeforeId;
      }
      if (!isCurrentRun() || signal.aborted) return;
      // Overlapping pages and cache/server substitutions can repeat or reorder ids.
      const toForward = [...pending].sort((a, b) => a - b);
      pending.clear();
      batchTotal = toForward.length;
      if (toForward.length === 0) {
        statusText = "Новых сообщений для копирования не найдено";
        return;
      }
      reviewPlan = {
        key,
        slot: runSlot,
        visit,
        sourcePeerId: runSrc,
        targetPeerId: runDst,
        sourceTitle: runSrcTitle,
        targetTitle: runDstTitle,
        dropAuthor: runDropAuthor,
        dateRange: runDateRange,
        typesLabel: runTypesLabel,
        toForward,
        scannedCount,
        clampedBatch,
        clampedDelayMs,
      };
      statusText = `Готово к проверке: выбрано ${toForward.length} из ${scannedCount} сообщ. Подтвердите запуск копирования.`;
      void tick().then(() => {
        if (reviewEl && !masked && !overlayAboveDrawerOpen(panelEl)) {
          reviewEl.focus({ preventScroll: true });
        }
      });
    } catch (err) {
      if (isCurrentRun()) {
        errorText = err instanceof Error ? err.message : describeError(err);
        statusText = "Ошибка загрузки истории";
      }
    } finally {
      if (abortController === controller) {
        if (!isCurrentRun()) {
          reviewPlan = null;
          statusText = "";
          errorText = "Аккаунт или выбранные чаты изменились. Проверьте их перед повторным запуском.";
        }
        running = false;
        stopping = false;
        abortController = null;
        floodWaitLeft = 0;
      }
    }
  }

  async function confirmTransfer() {
    const plan = reviewPlan;
    if (!plan || running || masked || clearKey || forwarding.has(plan.key)) return;
    errorText = "";
    statusText = "";
    if (
      plan.key !== activeKey ||
      plan.slot !== slotKey ||
      !sourceAvailable ||
      !targetAvailable ||
      !accountJobIsCurrent(plan.visit)
    ) {
      reviewPlan = null;
      errorText = "Аккаунт или выбранные чаты изменились. Проверьте их перед повторным запуском.";
      return;
    }
    const key = plan.key;
    const dedup = loadHistory(key);
    if (!dedup || (unsaved.has(key) && !saveHistory(key, dedup))) return;
    const toForward = plan.toForward.filter((id) => !dedup.has(id));
    reviewPlan = null;
    if (toForward.length === 0) {
      statusText = "Новых сообщений для копирования не найдено";
      return;
    }

    copiedCount = 0;
    skippedCount = 0;
    batchTotal = toForward.length;
    floodWaitLeft = 0;
    running = true;
    stopping = false;
    const runSlot = plan.slot;
    const runSrc = plan.sourcePeerId;
    const runDst = plan.targetPeerId;
    const runDropAuthor = plan.dropAuthor;
    const { visit, clampedBatch, clampedDelayMs } = plan;
    const controller = new AbortController();
    abortController = controller;
    const { signal } = controller;
    const isCurrentRun = () => abortController === controller && activeKey === key &&
      sourceAvailable && targetAvailable && accountJobIsCurrent(visit);

    try {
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
            forwarding.add(key);
            let res;
            try {
              res = await api.forwardMessages(runSrc, chunk, runDst, runDropAuthor, runSlot);
            } finally {
              forwarding.delete(key);
            }
            sent = true;
            // Legacy responses with a short echo do not identify which messages
            // were delivered. Never mark the whole batch on ambiguous success.
            const hasIds = Array.isArray(res?.forwardedSourceIds);
            const legacyComplete = !hasIds && !res?.skipped && !res?.partialError && res?.rows?.length === chunk.length;
            const confirmedIds = hasIds
              ? [...new Set(res.forwardedSourceIds.filter(id => chunkSet.has(id)))]
              : legacyComplete ? chunk : [];
            // Persist confirmations under the original profile even if a new
            // profile became active while Telegram was acknowledging the send.
            if (confirmedIds.length) dedup.addMany(confirmedIds);
            const saved = !confirmedIds.length || saveHistory(key, dedup);
            if (!isCurrentRun()) break;
            copiedCount += confirmedIds.length;
            skippedCount += chunk.length - confirmedIds.length;
            if (!saved || res?.partialError || (!hasIds && !legacyComplete)) {
              statusText = `Остановлено. Скопировано ${copiedCount} из ${batchTotal}.`;
              errorText = res?.partialError || (!hasIds && !legacyComplete
                ? "Получено неполное подтверждение. Проверьте чат перед повторным запуском." : "");
              return;
            }
          } catch (err) {
            const flood = parseFloodWaitSec(err);
            if (flood !== null) {
              for (let s = flood + 1; s > 0 && !signal.aborted && isCurrentRun(); s -= 1) {
                floodWaitLeft = s;
                statusText = "Копирование приостановлено по запросу Telegram.";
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
        errorText = err instanceof Error ? err.message : describeError(err);
        statusText = copiedCount > 0 ? `Копирование прервано. Скопировано ${copiedCount} из ${batchTotal}.` : "Ошибка копирования";
      }
    } finally {
      if (abortController === controller) {
        if (!isCurrentRun()) {
          statusText = "";
          errorText = "Аккаунт или выбранные чаты изменились. Проверьте их перед повторным запуском.";
        }
        running = false;
        stopping = false;
        abortController = null;
        floodWaitLeft = 0;
      }
    }
  }

  function stopMirror() {
    if (!abortController || stopping) return;
    stopping = true;
    abortController.abort();
    if (forwarding.has(activeKey)) {
      statusText = "Ожидаем подтверждения последней отправки…";
      return;
    }
    // History is read-only. A late reply must not hold the dialog open or
    // touch counters in a subsequent run.
    abortController = null;
    running = false;
    floodWaitLeft = 0;
    statusText = `Остановлено (скопировано ${copiedCount})`;
  }

  $effect(() => {
    if (!statusEl || masked || !(running || statusText || errorText || storageError)) return;
    if (!overlayAboveDrawerOpen(panelEl)) statusEl.scrollIntoView({ block: "nearest" });
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key !== "Tab" && (event.key !== "Escape" || event.repeat)) return;
    if (clearKey || overlayAboveDrawerOpen(panelEl)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (running) {
        stopMirror();
        return;
      }
      if (reviewPlan) {
        reviewPlan = null;
        statusText = "";
        return;
      }
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, panelEl);
    }
  }

  onMount(() => {
    invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      if (panelEl && !overlayAboveDrawerOpen(panelEl) && !panelEl.contains(document.activeElement)) {
        panelEl.focus();
      }
    });
  });

  onDestroy(() => {
    abortController?.abort();
    abortController = null;
    const ret = invokerEl;
    invokerEl = null;
    if (ret?.isConnected) void tick().then(() => {
      if (ret.isConnected && !ret.closest("[inert], [hidden]") && !overlayAboveDrawerOpen(ret)) ret.focus();
    });
  });

  const progressPct = $derived(
    batchTotal > 0 ? Math.min(100, Math.round((copiedCount + skippedCount) * 100 / batchTotal)) : 0,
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

    <div class="mirror-body">
    {#if masked}
      <p class="dim">Список чатов скрыт в режиме стримера</p>
    {:else}
    <div class="grid">
      <label class="field">
        <span>Источник</span>
        <select class="os-select" bind:value={sourcePeerId} disabled={running}>
          {#if !sourceAvailable}<option value={sourcePeerId} disabled>Выберите чат</option>{/if}
          {#each dialogs as d (d.id)}
            <option value={d.id}>{dialogTitle(d)}</option>
          {/each}
        </select>
      </label>

      <label class="field">
        <span>Назначение</span>
        <select class="os-select" bind:value={targetPeerId} disabled={running}>
          {#if !targetAvailable}<option value={targetPeerId} disabled>Выберите чат</option>{/if}
          {#each dialogs as d (d.id)}
            <option value={d.id}>{dialogTitle(d)}</option>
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
        <input type="range" class="os-range" min="10" max="100" step="5" bind:value={batchSize} disabled={running} use:rangeFill={batchSize} />
      </label>
      <label class="field">
        <span>Задержка ({delaySec} с)</span>
        <input type="range" class="os-range" min="1" max="60" step="1" bind:value={delaySec} disabled={running} use:rangeFill={delaySec} aria-valuetext="{delaySec} с" />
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

    {/if}
    {#if !masked && !running && reviewPlan}
      <div class="review-box" role="region" aria-label="Проверка перед копированием" tabindex="-1" bind:this={reviewEl}>
        <h3 class="review-title">Проверьте параметры перед отправкой</h3>
        <dl class="review-list">
          <div><dt>Аккаунт</dt><dd>{reviewPlan.slot}</dd></div>
          <div><dt>Источник</dt><dd>{reviewPlan.sourceTitle}</dd></div>
          <div><dt>Назначение</dt><dd>{reviewPlan.targetTitle}</dd></div>
          <div><dt>Сообщений</dt><dd>{reviewPlan.toForward.length} (просмотрено {reviewPlan.scannedCount})</dd></div>
          <div><dt>Период</dt><dd>{reviewPlan.dateRange}</dd></div>
          <div><dt>Типы</dt><dd>{reviewPlan.typesLabel}</dd></div>
          <div><dt>Авторство</dt><dd>{reviewPlan.dropAuthor ? "Скрыть автора" : "Сохранить автора"}</dd></div>
        </dl>
      </div>
    {/if}
    {#if !masked && !running && forwarding.has(activeKey)}
      <div class="status-box" role="status">Ожидаем подтверждения предыдущей отправки…</div>
    {:else if running || (!masked && (statusText || errorText || storageError))}
      <div class="status-box" bind:this={statusEl}>
        {#if running}
          <div class="progress-track">
            <div class="progress-fill" class:indeterminate={batchTotal === 0} style:transform="scaleX({progressPct / 100})"></div>
          </div>
        {/if}
        {#if !masked && statusText}
          <div class="status-line" role="status">{statusText}</div>
        {:else if masked && running}
          <div class="status-line" role="status">{stopping ? "Остановка…" : "Копирование продолжается"}</div>
        {/if}
        {#if !masked && floodWaitLeft > 0}
          <div class="flood-line">Ожидание лимита Telegram: {floodWaitLeft} с</div>
        {/if}
        {#if !masked && (storageError || errorText)}
          <div class="error-line" role="alert">{storageError || errorText}</div>
        {/if}
      </div>
    {/if}
    </div>
    <footer class="actions">
      {#if !masked}
      <button
        type="button"
        class="ghost"
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={() => (clearKey = activeKey)}
        disabled={running || forwarding.has(activeKey) || (!dedupCount && !storageError) || !sourceAvailable || !targetAvailable}
      >
        Очистить историю ({dedupCount})
      </button>
      {/if}
      {#if running}
        <button type="button" class="danger" use:squish={{ dragPull: true, scale: 0.94 }} onclick={stopMirror} disabled={stopping}>{stopping ? "Остановка…" : "Стоп"}</button>
      {:else if !masked && reviewPlan}
        <div class="review-actions">
          <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => { reviewPlan = null; statusText = ""; }}>Отмена</button>
          <button type="button" class="primary" use:squish={{ dragPull: true, scale: 0.94 }}
            disabled={forwarding.has(activeKey)} onclick={confirmTransfer}>
            Копировать {reviewPlan.toForward.length} сообщ. в «{reviewPlan.targetTitle}»
          </button>
        </div>
      {:else if !masked}
        <button type="button" class="primary" use:squish={{ dragPull: true, scale: 0.94 }}
          disabled={forwarding.has(activeKey)} onclick={prepareMirror}>Подготовить</button>
      {/if}
    </footer>
  </div>
</div>

{#if clearKey && !masked}
  <Confirm
    title="Очистить историю копирования?"
    text="Сообщения в чатах останутся. При следующем запуске они могут быть скопированы повторно."
    confirmLabel="Очистить"
    onconfirm={clearHistory}
    oncancel={() => (clearKey = null)}
  />
{/if}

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
    width: min(540px, 100%);
    max-height: calc(100dvh - 32px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    outline: none;
    container: mirror / inline-size;
    border-radius: var(--radius-sheet, 22px);
  }

  .mirror-body {
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: grid;
    grid-auto-rows: max-content;
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 14px 18px;
    overflow-wrap: anywhere;
  }
  .head {
    flex: none;
    padding: 14px 18px;
    border-bottom: 1px solid var(--contour-edge);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: var(--fs-lg);
    overflow-wrap: anywhere;
    line-height: 1.2;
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

  @container mirror (max-width: 25em) {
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

  .review-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid color-mix(in srgb, var(--accent) 44%, var(--contour-edge));
    background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised));
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    outline: none;
  }

  .review-box:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  .review-title {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .review-list {
    margin: 0;
    display: grid;
    gap: 4px;
  }

  .review-list > div {
    display: grid;
    grid-template-columns: minmax(84px, auto) minmax(0, 1fr);
    gap: 8px;
    align-items: baseline;
  }

  .review-list dt {
    color: var(--text-dim);
  }

  .review-list dd {
    margin: 0;
    color: var(--text);
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .review-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    margin-left: auto;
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
    transform-origin: left;
    transition: transform 180ms ease;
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
    flex: none;
    padding: 12px 18px;
    border-top: 1px solid var(--contour-edge);
  }
  .actions:empty { display: none; }
  .actions button { font-size: var(--fs-sm); overflow-wrap: anywhere; }
  @container mirror (max-width: 27em) {
    .head { padding: 10px 12px; }
    h2 { font-size: var(--fs-md); }
    .actions { padding: 9px 12px; }
    .actions button { padding: 7px 10px; font-size: var(--fs-xs); }
    .mirror-body { padding: 12px; }
  }
  .chip-check:has(:focus-visible), .check:has(:focus-visible) {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }
  .chip-check:has(:checked)::before {
    content: "";
    width: 0.65em;
    height: 0.35em;
    border: solid currentColor;
    border-width: 0 0 2px 2px;
    transform: translateY(-0.1em) rotate(-45deg);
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

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-bg-idle="true"], [data-reduced-motion="true"])) .progress-fill.indeterminate {
    animation: none;
    transform: none !important;
  }
  :global(:root[data-reduced-motion="true"]) :is(.progress-fill, .chip-check) { transition: none; }

  @media (prefers-reduced-motion: reduce) {
    .progress-fill.indeterminate {
      animation: none;
      transform: none !important;
    }
    .chip-check,
    .progress-fill,
    button {
      transition: none;
    }
  }
</style>
