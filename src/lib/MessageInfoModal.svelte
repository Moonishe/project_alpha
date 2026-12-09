<script lang="ts">
  import { onMount } from "svelte";
  import { convertFileSrc } from "@tauri-apps/api/core";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { overlayAboveDrawerOpen } from "./overlay";
  import { formatTechnicalDetailRows } from "./messageDetails";
  import {
    inspectImageHeaderMetadata,
    MAX_HEADER_READ_BYTES,
    type ImageHeaderInspection,
  } from "./metadataStrip";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import {
    formatCount,
    formatDay,
    formatDuration,
    formatFileSize,
    formatTime,
    kindLabel,
    type LastSeen,
    type Message,
    type MessageReactionEntry,
    type MessageTechnicalDetails,
    type ReadParticipant,
  } from "./ipc";

  export type MessageInfoViewState = {
    message: Message;
    readAt: number | null;
    lastSeen: LastSeen | null;
    participants: ReadParticipant[];
    reactions: MessageReactionEntry[];
    reactionsTotal: number;
    reactionsNextOffset: string | null;
    reactionsLoadingMore: boolean;
    reactionsError: string;
    reactionsPartial: boolean;
    loadingExtra: boolean;
    techOpen: boolean;
    techLoading: boolean;
    techError: string;
    techDetails: MessageTechnicalDetails | null;
    exportBusy: boolean;
  };

  let {
    info,
    peerId,
    dialogKind,
    readOutboxMax,
    deletedAtLabel,
    resolvePeerTitle,
    onclose,
    oncopy,
    onloadmorereactions,
    ontoggletech,
    oncopyjson,
    boxEl = $bindable<HTMLDivElement | undefined>(),
  }: {
    info: MessageInfoViewState;
    peerId: number;
    dialogKind: string;
    readOutboxMax: number;
    deletedAtLabel: string;
    resolvePeerTitle: (id: number) => string;
    onclose: () => void;
    oncopy: (text: string, toast: string, event?: MouseEvent) => void;
    onloadmorereactions: () => void;
    ontoggletech: () => void;
    oncopyjson: (event?: MouseEvent) => void;
    boxEl?: HTMLDivElement;
  } = $props();

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    boxEl?.focus();
    return () => {
      headerAbort?.abort();
      headerAbort = null;
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function handleKeydown(event: KeyboardEvent) {
    if (overlayAboveDrawerOpen(boxEl)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
      return;
    }
    if (event.key !== "Tab" || !boxEl) return;
    const focusables = [
      ...boxEl.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (focusables.length === 0) {
      event.preventDefault();
      boxEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === boxEl || !boxEl.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !boxEl.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  const infoMsg = $derived(info.message);
  let headerInspectBusy = $state(false);
  let headerInspectError = $state("");
  let headerInspectTruncated = $state(false);
  let headerInspect = $state<ImageHeaderInspection | null>(null);
  let inspectedKey = $state<string | null>(null);
  let headerAbort: AbortController | null = null;

  const inspectIdentity = $derived(`${infoMsg.peerId}:${infoMsg.id}:${infoMsg.mediaPath ?? ""}`);

  $effect(() => {
    if (inspectedKey !== inspectIdentity) {
      headerAbort?.abort();
      headerAbort = null;
      inspectedKey = inspectIdentity;
      headerInspect = null;
      headerInspectError = "";
      headerInspectTruncated = false;
      headerInspectBusy = false;
    }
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
    const key = inspectIdentity;
    headerAbort?.abort();
    const ctrl = new AbortController();
    headerAbort = ctrl;
    headerInspectBusy = true;
    headerInspectError = "";
    headerInspectTruncated = false;
    try {
      const url = convertFileSrc(infoMsg.mediaPath);
      const resp = await fetch(url, { signal: ctrl.signal });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      let buf: Uint8Array;
      let truncated = false;
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        let reachedEof = false;
        try {
          while (total < MAX_HEADER_READ_BYTES) {
            const { done, value } = await reader.read();
            if (done) {
              reachedEof = true;
              break;
            }
            if (!value || value.byteLength === 0) continue;
            const remain = MAX_HEADER_READ_BYTES - total;
            if (value.byteLength > remain) {
              chunks.push(value.subarray(0, remain));
              total += remain;
              truncated = true;
              break;
            }
            chunks.push(value);
            total += value.byteLength;
          }
          if (!reachedEof) {
            truncated = true;
            await reader.cancel().catch(() => {});
          }
        } finally {
          reader.releaseLock();
        }
        buf = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          buf.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        const rawCl = resp.headers.get("content-length");
        const cl = rawCl !== null && /^\d+$/.test(rawCl.trim()) ? Number(rawCl.trim()) : NaN;
        if (!Number.isFinite(cl) || cl <= 0 || cl > MAX_HEADER_READ_BYTES) {
          throw new Error("FILE_TOO_LARGE_FOR_HEADER_READ");
        }
        buf = new Uint8Array(await resp.arrayBuffer());
        if (buf.byteLength > MAX_HEADER_READ_BYTES) {
          buf = buf.subarray(0, MAX_HEADER_READ_BYTES);
          truncated = true;
        }
      }
      if (ctrl.signal.aborted || inspectedKey !== key) return;
      headerInspectTruncated = truncated;
      headerInspect = inspectImageHeaderMetadata(buf);
    } catch (err) {
      if (ctrl.signal.aborted || inspectedKey !== key) return;
      headerInspectError =
        err instanceof Error && err.message === "FILE_TOO_LARGE_FOR_HEADER_READ"
          ? "Файл слишком велик для безопасного чтения заголовков"
          : "Локальный файл недоступен для чтения заголовков";
    } finally {
      if (headerAbort === ctrl) headerAbort = null;
      if (inspectedKey === key) headerInspectBusy = false;
    }
  }
  const exactDateLabel = $derived(
    `${formatDay(infoMsg.date)} ${formatTime(infoMsg.date)} (${infoMsg.date})`,
  );
  const reactionsHeader = $derived.by(() => {
    const loaded = info.reactions.length;
    const total = Math.max(info.reactionsTotal, loaded);
    if (total > loaded) return `Реакции (${loaded} / ${total})`;
    return `Реакции (${loaded})`;
  });
</script>

<svelte:window onkeydowncapture={handleKeydown} />

<div
  class="revisions"
  role="dialog"
  aria-modal="true"
  aria-label="Информация о сообщении"
  tabindex="-1"
>
  <button
    class="revisions-backdrop"
    type="button"
    tabindex="-1"
    aria-label="Закрыть"
    onclick={onclose}
  ></button>
  <div
    class="revisions-box glass-panel-static"
    tabindex="-1"
    bind:this={boxEl}
    use:floatingWindow={{ key: "message-info", minWidth: 350, minHeight: 300 }}
  >
    <header class="revisions-head" data-window-drag>
      <h2>Информация о сообщении</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    <div class="msg-info">
      <div class="msg-info-row">
        <span>Автор</span>
        <button
          type="button"
          class="msg-info-copy"
          title="Нажмите, чтобы скопировать"
          onclick={(e) =>
            oncopy(
              infoMsg.senderName || (infoMsg.outgoing ? "Вы" : "—"),
              "Автор скопирован",
              e,
            )}
        ><b>{sanitizeDisplayLabel(infoMsg.senderName) || (infoMsg.outgoing ? "Вы" : "—")}</b></button>
      </div>
      <div class="msg-info-row"><span>Отправлено</span><button
          type="button"
          class="msg-info-copy"
          title="Нажмите, чтобы скопировать дату"
          onclick={(e) => oncopy(exactDateLabel, "Дата скопирована", e)}
        ><b>{formatDay(infoMsg.date)} · {formatTime(infoMsg.date)}</b></button></div>
      <div class="msg-info-row"><span>Тип</span><b>{kindLabel(infoMsg.kind) ?? "Текст"}</b></div>
      {#if infoMsg.edited}
        <div class="msg-info-row"><span>Изменено</span><b>да</b></div>
      {/if}
      {#if infoMsg.fwdName}
        <div class="msg-info-row"><span>Переслано от</span><b>{sanitizeDisplayLabel(infoMsg.fwdName)}</b></div>
      {/if}
      {#if infoMsg.fwdDate && infoMsg.fwdDate > 0}
        <div class="msg-info-row"><span>Дата оригинала</span><b>{formatDay(infoMsg.fwdDate)} · {formatTime(infoMsg.fwdDate)}</b></div>
      {/if}
      {#if infoMsg.forwards && infoMsg.forwards > 0}
        <div class="msg-info-row"><span>Пересылки</span><b>{formatCount(infoMsg.forwards)}</b></div>
      {/if}
      {#if infoMsg.deletedAt && infoMsg.deletedAt > 0}
        <div class="msg-info-row"><span>{deletedAtLabel}</span><b>{formatDay(infoMsg.deletedAt)} · {formatTime(infoMsg.deletedAt)}</b></div>
      {/if}
      {#if infoMsg.poll}
        <div class="msg-info-row">
          <span>Опрос</span>
          <b>{infoMsg.poll.quiz ? "Викторина" : "Опрос"}{infoMsg.poll.closed ? " · завершён" : ""} · вариантов: {infoMsg.poll.answers.length} · голосов: {formatCount(infoMsg.poll.totalVoters)}</b>
        </div>
      {/if}
      {#if infoMsg.outgoing && dialogKind === "user"}
        <div class="msg-info-row">
          <span>Статус прочтения</span>
          <b>
            {#if info.readAt != null}
              Прочитано {formatDay(info.readAt)} · {formatTime(info.readAt)}
            {:else if infoMsg.id <= readOutboxMax}
              Прочитано
            {:else if info.lastSeen?.kind === "online"}
              Не прочитано (сейчас в сети)
            {:else if info.lastSeen && info.lastSeen.at > infoMsg.date}
              Не прочитано (хотя был(а) в сети в {formatTime(info.lastSeen.at)})
            {:else}
              Не прочитано
            {/if}
          </b>
        </div>
      {/if}

      {#if info.loadingExtra}
        <div class="msg-info-loading">Загрузка сведений…</div>
      {/if}

      {#if infoMsg.outgoing && dialogKind === "group" && info.participants.length > 0}
        <div class="msg-info-section">
          <div class="msg-info-title">Прочитали ({info.participants.length})</div>
          {#each info.participants as p (p.userId)}
            <div class="msg-info-item">
              <span class="msg-info-item-main">
                <Avatar peerId={p.userId} photoId={p.photoId} title={p.name} size={20} />
                <span>{sanitizeDisplayLabel(p.name)}</span>
              </span>
              <span class="msg-info-item-time">{formatDay(p.date)} · {formatTime(p.date)}</span>
            </div>
          {/each}
        </div>
      {/if}

      {#if info.reactions.length > 0 || info.reactionsTotal > 0}
        <div class="msg-info-section">
          <div class="msg-info-title">
            {reactionsHeader}{#if info.reactionsPartial} · частично{/if}
          </div>
          {#each info.reactions as r (`${r.peerId}:${r.emoji}`)}
            <div class="msg-info-item">
              <span class="msg-info-item-main">
                <span>{#if r.emoji}{r.emoji}{:else}<Icon name="sparkle" size={14} />{/if}</span>
                <span>{sanitizeDisplayLabel(r.name || resolvePeerTitle(r.peerId))}</span>
              </span>
              <span class="msg-info-item-time">{formatTime(r.date)}</span>
            </div>
          {/each}
          {#if info.reactionsError}
            <p class="revisions-note">{info.reactionsError}</p>
          {/if}
          {#if info.reactionsNextOffset !== null}
            <button
              type="button"
              class="ghost msg-info-more"
              disabled={info.reactionsLoadingMore}
              onclick={onloadmorereactions}
            >
              {info.reactionsLoadingMore ? "Загрузка…" : "Загрузить ещё"}
            </button>
          {/if}
        </div>
      {/if}

      <div class="msg-info-section">
        <div class="msg-info-actions">
          <button
            type="button"
            class="ghost"
            aria-expanded={info.techOpen}
            onclick={ontoggletech}
          >
            Технические детали
          </button>
          {#if !infoMsg.exportProtected}
            <button
              type="button"
              class="ghost"
              disabled={info.exportBusy}
              onclick={(e) => oncopyjson(e)}
            >
              {info.exportBusy ? "Экспорт…" : "Скопировать JSON"}
            </button>
          {/if}
        </div>
        {#if info.techOpen}
          <div class="tech-details-box">
            <div class="msg-info-row">
              <span>ID сообщения</span>
              <button
                type="button"
                class="msg-info-copy"
                title="Скопировать ID сообщения"
                onclick={(e) => oncopy(String(infoMsg.id), "ID сообщения скопирован", e)}
              ><b>{infoMsg.id}</b></button>
            </div>
            <div class="msg-info-row">
              <span>ID чата</span>
              <button
                type="button"
                class="msg-info-copy"
                title="Скопировать ID чата"
                onclick={(e) => oncopy(String(peerId), "ID чата скопирован", e)}
              ><b>{peerId}</b></button>
            </div>
            {#if infoMsg.senderId}
              <div class="msg-info-row">
                <span>ID автора</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Скопировать ID автора"
                  onclick={(e) => oncopy(String(infoMsg.senderId), "ID автора скопирован", e)}
                ><b>{infoMsg.senderId}</b></button>
              </div>
            {/if}
            <div class="msg-info-row">
              <span>Точное время</span>
              <button
                type="button"
                class="msg-info-copy"
                title="Скопировать время отправки"
                onclick={(e) => oncopy(exactDateLabel, "Точное время скопировано", e)}
              ><b>{exactDateLabel}</b></button>
            </div>
            {#if infoMsg.fileName}
              <div class="msg-info-row">
                <span>Файл</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Скопировать имя файла"
                  onclick={(e) => oncopy(infoMsg.fileName, "Имя файла скопировано", e)}
                ><b>{infoMsg.fileName}</b></button>
              </div>
            {/if}
            {#if infoMsg.fileSize > 0}
              <div class="msg-info-row">
                <span>Размер</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Скопировать размер"
                  onclick={(e) => oncopy(formatFileSize(infoMsg.fileSize), "Размер скопирован", e)}
                ><b>{formatFileSize(infoMsg.fileSize)}</b></button>
              </div>
            {/if}
            {#if resolutionDetail}
              <div class="msg-info-row"><span>Разрешение</span><b>{resolutionDetail}</b></div>
            {/if}
            {#if infoMsg.duration > 0}
              <div class="msg-info-row"><span>Длительность</span><b>{formatDuration(infoMsg.duration)}{bitrateDetail ? ` · ${bitrateDetail}` : ""}</b></div>
            {/if}
            {#if infoMsg.mediaPath}
              <div class="msg-info-row">
                <span>Локальный путь</span>
                <button
                  type="button"
                  class="msg-info-copy"
                  title="Скопировать путь"
                  onclick={(e) => infoMsg.mediaPath && oncopy(infoMsg.mediaPath, "Путь скопирован", e)}
                ><b>{infoMsg.mediaPath}</b></button>
              </div>
              {#if infoMsg.kind === "photo" || infoMsg.kind === "file" || infoMsg.kind === "sticker"}
                <div class="msg-info-row">
                  <span>Заголовки файла</span>
                  <button
                    type="button"
                    class="msg-info-copy"
                    disabled={headerInspectBusy}
                    onclick={() => void inspectCachedMediaHeader()}
                  ><b>{headerInspectBusy ? "Анализ…" : headerInspect ? "Обновить EXIF" : "Проверить EXIF / контейнер"}</b></button>
                </div>
                {#if headerInspectError}
                  <div class="msg-info-error">{headerInspectError}</div>
                {:else if headerInspect}
                  <div class="msg-info-row">
                    <span>Контейнер</span>
                    <b>{headerInspect.format.toUpperCase()}{headerInspect.width && headerInspect.height ? ` · ${headerInspect.width} × ${headerInspect.height}` : ""}</b>
                  </div>
                  <div class="msg-info-row">
                    <span>Метаданные</span>
                    <b>{headerInspect.metadataTags.length > 0 ? headerInspect.metadataTags.join(", ") : headerInspectTruncated ? "В первых 512 КБ не найдены" : "Чисто (EXIF/XMP не найдены)"}</b>
                  </div>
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
                <div class="msg-info-row">
                  <span>{row.label}</span>
                  <button
                    type="button"
                    class="msg-info-copy"
                    title="Скопировать"
                    onclick={(e) => oncopy(row.value, `${row.label} скопировано`, e)}
                  ><b>{row.value}</b></button>
                </div>
              {/each}
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .revisions {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: grid;
    place-items: center;
    padding: 20px;
  }
  .revisions-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    background: var(--scrim);
    cursor: default;
  }
  .revisions-box {
    position: relative;
    z-index: 1;
    width: min(460px, 100%);
    max-height: min(78vh, 660px);
    border-radius: var(--radius-sheet, 20px);
    padding: 14px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    outline: none;
  }
  .revisions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    cursor: grab;
  }
  .revisions-head h2 {
    margin: 0;
    font-size: var(--fs-md, 15px);
    font-weight: 600;
  }
  .revisions-note {
    margin: 2px 0 0;
    font-size: var(--fs-xs, 12px);
    color: var(--text-dim);
  }
  .msg-info {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    user-select: text;
  }
  .msg-info-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 4px 14px;
    font-size: var(--fs-sm);
  }
  .msg-info-row span {
    color: var(--text-dim);
    flex: 0 1 auto;
  }
  .msg-info-row b {
    font-weight: 600;
    text-align: right;
    word-break: break-word;
    user-select: text;
    margin-left: auto;
  }
  .msg-info-copy {
    padding: 2px 6px;
    margin: -2px -6px;
    border: none;
    border-radius: var(--radius-xs, 6px);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: right;
    cursor: pointer;
    user-select: text;
    transition: background-color 140ms ease, color 140ms ease;
  }
  .msg-info-copy:hover {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
  }
  .msg-info-copy:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .msg-info-loading {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    opacity: 0.85;
  }
  .msg-info-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
    padding-top: 8px;
    border-top: 1px solid var(--hairline, var(--border));
  }
  .msg-info-title {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }
  .msg-info-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }
  .msg-info-item-main {
    flex: 1 1 auto;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .msg-info-item-main > span:last-child {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .msg-info-item-time {
    flex: 0 0 auto;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }
  .msg-info-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .msg-info-more {
    align-self: flex-start;
    margin-top: 2px;
  }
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
    .revisions-backdrop,
    .revisions-box,
    button {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
