<script lang="ts">
  import { onDestroy } from "svelte";
  import { convertFileSrc } from "@tauri-apps/api/core";
  import type { MessageInfoViewState } from "./MessageInfoModal.svelte";
  import { formatDuration, formatFileSize } from "./ipc";
  import { formatTechnicalDetailRows } from "./messageDetails";
  import {
    inspectImageHeaderMetadata,
    MAX_HEADER_READ_BYTES,
    type ImageHeaderInspection,
  } from "./metadataStrip";

  let { info, peerId, exactDateLabel, oncopy }: {
    info: MessageInfoViewState;
    peerId: number;
    exactDateLabel: string;
    oncopy: (text: string, toast: string, event?: MouseEvent) => void;
  } = $props();

  const infoMsg = $derived(info.message);
  let headerInspectBusy = $state(false);
  let headerInspectError = $state("");
  let headerInspectTruncated = $state(false);
  let headerInspect = $state<ImageHeaderInspection | null>(null);
  let headerAbort: AbortController | null = null;

  onDestroy(() => {
    headerAbort?.abort();
    headerAbort = null;
  });

  function formatAspectRatio(w: number, h: number): string {
    if (w <= 0 || h <= 0) return "";
    let a = Math.round(w);
    let b = Math.round(h);
    while (b !== 0) {
      const t = a % b;
      a = b;
      b = t;
    }
    const rw = Math.round(w / a);
    const rh = Math.round(h / a);
    if (rw <= 32 && rh <= 32) return `${rw}:${rh}`;
    return `${(w / h).toFixed(2)}:1`;
  }

  function formatBitrate(bytes: number, sec: number): string {
    if (bytes <= 0 || sec <= 0) return "";
    const kbps = (bytes * 8) / sec / 1000;
    if (kbps >= 1000) return `~${(kbps / 1000).toFixed(2)} Мбит/с`;
    return `~${Math.max(1, Math.round(kbps))} Кбит/с`;
  }

  const resolutionDetail = $derived.by(() => {
    if (infoMsg.imageW <= 0 || infoMsg.imageH <= 0) return "";
    const mp = (infoMsg.imageW * infoMsg.imageH) / 1_000_000;
    const mpLabel = mp >= 0.1 ? `${mp.toFixed(1)} Мп` : "";
    const ratio = formatAspectRatio(infoMsg.imageW, infoMsg.imageH);
    return [`${infoMsg.imageW} × ${infoMsg.imageH}`, mpLabel, ratio].filter(Boolean).join(" · ");
  });

  const bitrateDetail = $derived(formatBitrate(infoMsg.fileSize, infoMsg.duration));

  async function inspectCachedMediaHeader() {
    if (!infoMsg.mediaPath || headerInspectBusy) return;
    const ctrl = new AbortController();
    headerAbort = ctrl;
    headerInspectBusy = true;
    headerInspect = null;
    headerInspectError = "";
    headerInspectTruncated = false;
    try {
      const url = convertFileSrc(infoMsg.mediaPath);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: { Range: `bytes=0-${MAX_HEADER_READ_BYTES - 1}` },
      });
      if (ctrl.signal.aborted) {
        void resp.body?.cancel().catch(() => {});
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const declaredLength = Number(resp.headers.get("content-length"));
      const length = Number.isSafeInteger(declaredLength) && declaredLength > 0 ? declaredLength : 0;
      const range = resp.headers.get("content-range");
      const parts = range?.match(/^bytes 0-(\d+)\/(\d+|\*)$/i);
      if (range && !parts) throw new Error("INVALID_HEADER_RANGE");
      const fileSize = resp.status === 206 ? Number(parts?.[2]) : length;
      let buf: Uint8Array;
      let truncated = false;
      if (resp.body?.getReader) {
        const reader = resp.body.getReader();
        // The asset handler may ignore Range. Keep a single bounded prefix,
        // even when the stream returns a large chunk or many tiny chunks.
        const size = Math.min(length || MAX_HEADER_READ_BYTES, MAX_HEADER_READ_BYTES);
        const prefix = new Uint8Array(size);
        let total = 0;
        let reachedEof = false;
        try {
          while (total < size) {
            const { done, value } = await reader.read();
            if (ctrl.signal.aborted) return;
            if (done) {
              reachedEof = true;
              break;
            }
            if (!value.byteLength) continue;
            const count = Math.min(size - total, value.byteLength);
            prefix.set(value.subarray(0, count), total);
            total += count;
            if (count < value.byteLength) {
              truncated = true;
              break;
            }
          }
        } finally {
          if (!reachedEof) {
            if (!fileSize) truncated = true;
            void reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }
        buf = prefix.subarray(0, total);
      } else {
        if (!length || length > MAX_HEADER_READ_BYTES) {
          throw new Error("FILE_TOO_LARGE_FOR_HEADER_READ");
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        truncated = bytes.length > MAX_HEADER_READ_BYTES;
        buf = bytes.subarray(0, MAX_HEADER_READ_BYTES);
      }
      truncated ||= fileSize > buf.length || (resp.status === 206 && !Number.isFinite(fileSize));
      if (ctrl.signal.aborted) return;
      headerInspectTruncated = truncated;
      headerInspect = inspectImageHeaderMetadata(buf);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      headerInspectError =
        err instanceof Error && err.message === "FILE_TOO_LARGE_FOR_HEADER_READ"
          ? "Файл слишком велик для безопасного чтения заголовков"
          : "Локальный файл недоступен для чтения заголовков";
    } finally {
      if (headerAbort === ctrl) {
        headerAbort = null;
        headerInspectBusy = false;
      }
    }
  }
</script>

{#snippet copyRow(label: string, value: string, title: string, toast: string)}
  <div class="msg-info-row">
    <span>{label}</span>
    <button type="button" class="msg-info-copy" {title} onclick={(e) => oncopy(value, toast, e)}><b>{value}</b></button>
  </div>
{/snippet}

{#if info.techOpen}
  <div class="tech-details-box">
    {@render copyRow("ID сообщения", String(infoMsg.id), "Скопировать ID сообщения", "ID сообщения скопирован")}
    {@render copyRow("ID чата", String(peerId), "Скопировать ID чата", "ID чата скопирован")}
    {#if infoMsg.senderId}
      {@render copyRow("ID автора", String(infoMsg.senderId), "Скопировать ID автора", "ID автора скопирован")}
    {/if}
    {@render copyRow("Точное время", exactDateLabel, "Скопировать время отправки", "Точное время скопировано")}
    {#if infoMsg.fileName}
      {@render copyRow("Файл", infoMsg.fileName, "Скопировать имя файла", "Имя файла скопировано")}
    {/if}
    {#if infoMsg.fileSize > 0}
      {@render copyRow("Размер", formatFileSize(infoMsg.fileSize), "Скопировать размер", "Размер скопирован")}
    {/if}
    {#if resolutionDetail}
      <div class="msg-info-row"><span>Разрешение</span><b>{resolutionDetail}</b></div>
    {/if}
    {#if infoMsg.duration > 0}
      <div class="msg-info-row"><span>Длительность</span><b>{formatDuration(infoMsg.duration)}{bitrateDetail ? ` · ${bitrateDetail}` : ""}</b></div>
    {/if}
    {#if infoMsg.mediaPath}
      {@render copyRow("Локальный путь", infoMsg.mediaPath, "Скопировать путь", "Путь скопирован")}
      {#if infoMsg.kind === "photo" || infoMsg.kind === "file" || infoMsg.kind === "sticker"}
        <div class="msg-info-row">
          <span>Заголовки файла</span>
          <button
            type="button"
            class="msg-info-copy"
            title="Проверить до 512 КБ в начале локального файла JPEG, PNG или WebP"
            disabled={headerInspectBusy}
            onclick={() => void inspectCachedMediaHeader()}
          ><b>{headerInspectBusy ? "Анализ…" : headerInspect ? "Обновить EXIF" : "Проверить EXIF / контейнер"}</b></button>
        </div>
        {#if headerInspectError}
          <div class="msg-info-error">{headerInspectError}</div>
        {:else if headerInspect?.format === "unknown"}
          <p class="revisions-note">Формат не распознан. Проверка доступна для JPEG, PNG и WebP.</p>
        {:else if headerInspect}
          <div class="msg-info-row">
            <span>Контейнер</span>
            <b>{headerInspect.format.toUpperCase()}{headerInspect.width && headerInspect.height ? ` · ${headerInspect.width} × ${headerInspect.height}` : ""}</b>
          </div>
          <div class="msg-info-row">
            <span>Метаданные</span>
            <b>{headerInspect.metadataTags.length > 0 ? headerInspect.metadataTags.join(", ") : "В заголовках теги не найдены"}</b>
          </div>
          {#if headerInspectTruncated}
            <p class="revisions-note">Проверена только начальная часть файла. Дальше могут быть другие метаданные.</p>
          {/if}
          {#if headerInspect.hasGpsTag}
            <div class="msg-info-row"><span>Геометка GPS</span><b>Обнаружен тег GPS (координаты скрыты)</b></div>
          {/if}
          {#if headerInspect.cameraHint}
            <div class="msg-info-row"><span>Камера</span><b>{headerInspect.cameraHint}</b></div>
          {/if}
          {#if headerInspect.softwareHint}
            <div class="msg-info-row"><span>ПО</span><b>{headerInspect.softwareHint}</b></div>
          {/if}
          {#if headerInspect.dateHint}
            <div class="msg-info-row"><span>Дата съёмки</span><b>{headerInspect.dateHint}</b></div>
          {/if}
        {/if}
      {/if}
    {/if}

    {#if info.techLoading}
      <p class="revisions-note">Загрузка серверных деталей…</p>
    {:else if info.techError}
      <p class="revisions-note">{info.techError}</p>
    {:else if info.techDetails}
      {@const techRows = formatTechnicalDetailRows(info.techDetails)}
      {#each techRows as row (row.label)}
        {@render copyRow(row.label, row.value, "Скопировать", `${row.label} скопировано`)}
      {/each}
    {/if}
  </div>
{/if}

<style>
  .tech-details-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 10px;
    border-radius: var(--radius-sm, 10px);
    background: color-mix(in srgb, var(--bg-input) 58%, transparent);
    border: 1px solid var(--hairline, var(--border));
  }
  @media (prefers-reduced-motion: reduce) {
    button {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
