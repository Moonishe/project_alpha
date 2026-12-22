<script lang="ts">
  import { onMount, tick } from "svelte";
  import { formatFileSize } from "./ipc";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import {
    PDF_MAX_ZOOM,
    PDF_MIN_ZOOM,
    PDF_ZOOM_STEP,
    clampPdfPage,
    clampPdfZoom,
    createLocalPdfObjectUrl,
    inspectLocalPdfBytes,
    inspectLocalPdfBytesAsync,
    revokeLocalPdfObjectUrl,
    validateLocalPdfSource,
    type LocalPdfInspection,
  } from "./pdfLocal";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import Icon from "./Icon.svelte";

  let {
    bytes = null,
    blobUrl = null,
    fileName = "document.pdf",
    onclose,
    onsavecopy,
  }: {
    bytes?: Uint8Array | null;
    blobUrl?: string | null;
    fileName?: string;
    onclose: () => void;
    onsavecopy?: (bytes: Uint8Array | null, fileName: string) => void | Promise<void>;
  } = $props();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let viewMode = $state<"preview" | "text">("preview");
  let currentPage = $state(1);
  let zoom = $state(100);
  let ownedUrl = $state<string | null>(null);
  let validationError = $state("");
  let inspection = $state<Extract<LocalPdfInspection, { ok: true }> | null>(null);
  let iframeFailed = $state(false);
  let saving = $state(false);
  let saveError = $state("");
  let parseSeq = 0;

  const pdfViewerSupported = $derived(
    typeof navigator !== "undefined" && navigator.pdfViewerEnabled === true,
  );
  const canEmbedPdf = $derived(pdfViewerSupported && !iframeFailed);

  function portalToBody(node: HTMLElement): { destroy: () => void } {
    if (typeof document === "undefined") return { destroy() {} };
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentNode === document.body) {
          document.body.removeChild(node);
        }
      },
    };
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      box?.focus({ preventScroll: true });
    });
    return () => {
      if (invoker?.isConnected) {
        invoker.focus({ preventScroll: true });
      }
      invoker = null;
    };
  });

  const titleId = "local-pdf-viewer-title";
  const modePanelId = "local-pdf-viewer-mode-panel";
  const safeTitle = $derived(sanitizeDisplayLabel(fileName || "document.pdf") || "document.pdf");
  const pageCount = $derived(inspection?.pageCount ?? 1);
  // Validate caller-provided blobUrl synchronously so an external URL can never
  // reach <iframe src> even for a single render frame before $effect runs.
  const externalUrlCheck = $derived(
    bytes === null && blobUrl !== null && blobUrl !== undefined ? validateLocalPdfSource(blobUrl) : null,
  );
  const effectiveError = $derived(
    validationError || (externalUrlCheck && !externalUrlCheck.ok ? externalUrlCheck.error : ""),
  );
  const activeUrl = $derived(
    effectiveError
      ? null
      : ownedUrl ?? (externalUrlCheck && externalUrlCheck.ok ? externalUrlCheck.url : null),
  );
  const iframeSrc = $derived(activeUrl ? `${activeUrl}#page=${currentPage}&zoom=${zoom}` : null);
  const currentPageText = $derived(inspection?.pages[currentPage - 1] ?? "");

  $effect(() => {
    const rawBytes = bytes;
    const rawUrl = blobUrl;
    const seq = ++parseSeq;
    let created: string | null = null;
    validationError = "";
    inspection = null;
    iframeFailed = false;
    currentPage = 1;
    saveError = "";

    if (rawBytes !== null && rawBytes !== undefined) {
      const parsed = inspectLocalPdfBytes(rawBytes);
      if (!parsed.ok) {
        ownedUrl = null;
        validationError = parsed.error;
        return;
      }
      inspection = parsed;
      try {
        created = createLocalPdfObjectUrl(rawBytes);
        ownedUrl = created;
      } catch (err) {
        ownedUrl = null;
        validationError = err instanceof Error ? err.message : String(err);
      }
      viewMode = pdfViewerSupported ? "preview" : "text";
      void inspectLocalPdfBytesAsync(rawBytes).then((asyncParsed) => {
        if (seq !== parseSeq || !asyncParsed.ok) return;
        inspection = asyncParsed;
      });
    } else if (rawUrl !== null && rawUrl !== undefined) {
      const check = validateLocalPdfSource(rawUrl);
      if (!check.ok) {
        ownedUrl = null;
        validationError = check.error;
        return;
      }
      ownedUrl = null;
      viewMode = pdfViewerSupported ? "preview" : "text";
    } else {
      ownedUrl = null;
      validationError = "Нет локального PDF-документа для отображения";
    }

    return () => {
      if (created) {
        revokeLocalPdfObjectUrl(created);
      }
      ownedUrl = null;
    };
  });

  function setPage(next: number) {
    currentPage = clampPdfPage(next, pageCount);
  }

  function setZoom(next: number) {
    zoom = clampPdfZoom(next);
  }

  function handleModeTabKeydown(event: KeyboardEvent) {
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

    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (overlayAboveDrawerOpen(box)) return;
    if (event.key === "Tab" && box) {
      trapFocusInContainer(event, box);
      return;
    }
    if (event.key !== "Escape" || event.repeat) return;
    event.preventDefault();
    event.stopPropagation();
    onclose();
  }

  async function handleSaveCopy() {
    if (!onsavecopy || saving) return;
    saving = true;
    saveError = "";
    try {
      await onsavecopy(bytes ?? null, safeTitle);
    } catch (err) {
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      saving = false;
    }
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="local-pdf-backdrop" use:portalToBody role="presentation" onclick={(event) => { if (event.target === event.currentTarget) onclose(); }}>
  <div
    bind:this={box}
    class="local-pdf-modal modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby={titleId}
    tabindex="-1"
  >
    <header class="pdf-header">
      <div class="pdf-meta">
        <span class="pdf-badge" aria-hidden="true">PDF</span>
        <div class="pdf-title-wrap">
          <h2 id={titleId} class="pdf-title">{safeTitle}</h2>
          {#if inspection}
            <p class="pdf-subtitle">
              v{inspection.version} · {inspection.pageCount} стр. · {formatFileSize(inspection.sizeBytes)}
              {#if inspection.title} · {sanitizeDisplayLabel(inspection.title)}{/if}
              {#if inspection.author} · {sanitizeDisplayLabel(inspection.author)}{/if}
              {#if inspection.truncated} · скан ограничен{/if}
            </p>
          {:else if !effectiveError}
            <p class="pdf-subtitle">Локальный просмотр · без внешней отправки</p>
          {/if}
        </div>
      </div>

      <div class="pdf-header-actions">
        {#if !effectiveError && (canEmbedPdf || inspection)}
          <div class="pdf-mode-group" role="tablist" aria-label="Режим просмотра PDF" tabindex="-1" onkeydown={handleModeTabKeydown}>
            {#if canEmbedPdf}
              <button
                type="button"
                role="tab"
                id="local-pdf-preview-tab"
                aria-controls={modePanelId}
                class="pdf-btn"
                class:active={viewMode === "preview"}
                aria-selected={viewMode === "preview"}
                tabindex={viewMode === "preview" ? 0 : -1}
                onclick={() => (viewMode = "preview")}
              >Предпросмотр</button>
            {/if}
            {#if inspection}
              <button
                type="button"
                role="tab"
                id="local-pdf-text-tab"
                aria-controls={modePanelId}
                class="pdf-btn"
                class:active={viewMode === "text"}
                aria-selected={viewMode === "text"}
                tabindex={viewMode === "text" ? 0 : -1}
                onclick={() => (viewMode = "text")}
              >Текст</button>
            {/if}
          </div>
        {/if}

        {#if onsavecopy}
          <button
            type="button"
            class="pdf-btn pdf-btn-primary"
            disabled={Boolean(effectiveError) || saving}
            onclick={() => void handleSaveCopy()}
          >{saving ? "Сохранение…" : "Сохранить копию"}</button>
        {/if}

        <button
          type="button"
          class="pdf-icon-btn"
          aria-label="Закрыть просмотр PDF"
          onclick={onclose}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    {#if !effectiveError}
      <div class="pdf-toolbar" role="toolbar" aria-label="Навигация и масштаб PDF">
        <div class="pdf-group">
          <button
            type="button"
            class="pdf-btn"
            aria-label="Предыдущая страница"
            disabled={currentPage <= 1}
            onclick={() => setPage(currentPage - 1)}
          >Назад</button>
          <label class="pdf-page-label">
            <input
              type="number"
              class="pdf-page-input"
              aria-label="Номер страницы"
              min={1}
              max={pageCount}
              value={currentPage}
              onchange={(event) => {
                setPage(Number(event.currentTarget.value));
                event.currentTarget.value = String(currentPage);
              }}
            />
            <span>из {pageCount}</span>
          </label>
          <button
            type="button"
            class="pdf-btn"
            aria-label="Следующая страница"
            disabled={currentPage >= pageCount}
            onclick={() => setPage(currentPage + 1)}
          >Далее</button>
        </div>

        <div class="pdf-group">
          <button
            type="button"
            class="pdf-btn"
            aria-label="Уменьшить масштаб"
            disabled={zoom <= PDF_MIN_ZOOM}
            onclick={() => setZoom(zoom - PDF_ZOOM_STEP)}
          >−</button>
          <button
            type="button"
            class="pdf-btn pdf-zoom-readout"
            aria-label="Сбросить масштаб к 100%"
            onclick={() => setZoom(100)}
          >{zoom}%</button>
          <button
            type="button"
            class="pdf-btn"
            aria-label="Увеличить масштаб"
            disabled={zoom >= PDF_MAX_ZOOM}
            onclick={() => setZoom(zoom + PDF_ZOOM_STEP)}
          >+</button>
        </div>
      </div>
    {/if}

    {#if saveError}
      <div class="pdf-error-inline" role="alert">{saveError}</div>
    {/if}

    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      id={modePanelId}
      class="pdf-body"
      role={!effectiveError && (canEmbedPdf || inspection) ? "tabpanel" : undefined}
      aria-labelledby={!effectiveError && (viewMode === "text" ? inspection : canEmbedPdf)
        ? viewMode === "text" ? "local-pdf-text-tab" : "local-pdf-preview-tab"
        : undefined}
      tabindex={!effectiveError && (canEmbedPdf || inspection) ? 0 : undefined}
    >
      {#if effectiveError}
        <div class="pdf-error" role="alert">
          <p class="pdf-error-title">Не удалось открыть PDF</p>
          <p class="pdf-error-detail">{effectiveError}</p>
        </div>
      {:else if viewMode === "text" || !canEmbedPdf}
        <div class="pdf-text-pane" data-page={currentPage} style:font-size={`${Math.round(14 * (zoom / 100))}px`}>
          {#if !canEmbedPdf}
            <p class="pdf-fallback-note" role="status">Встроенный просмотр PDF недоступен в этом окне — показан извлечённый локально текст.</p>
          {/if}
          {#if currentPageText}
            <pre class="pdf-text-content">{currentPageText}</pre>
          {:else}
            <p class="pdf-text-empty">На странице {currentPage} нет извлекаемого текстового слоя (вероятно, это скан или изображение).</p>
          {/if}
        </div>
      {:else if iframeSrc}
        <iframe
          class="pdf-frame"
          title={`Локальный PDF: ${safeTitle}`}
          src={iframeSrc}
          onerror={() => { iframeFailed = true; viewMode = inspection ? "text" : "preview"; }}
        ></iframe>
      {:else}
        <div class="pdf-text-pane">
          <p class="pdf-text-empty">Встроенный предпросмотр недоступен — переключитесь в режим «Текст».</p>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .local-pdf-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer);
    pointer-events: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: rgb(0 0 0 / 58%);
  }

  .local-pdf-modal {
    pointer-events: auto;
    display: flex;
    flex-direction: column;
    width: min(980px, 100%);
    height: min(86vh, 820px);
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--bg-raised);
    color: var(--text);
    box-shadow: 0 24px 64px rgb(0 0 0 / 48%);
  }

  .pdf-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 12px 16px;
    border-bottom: 1px solid var(--hairline);
    background: var(--bg-raised);
  }

  .pdf-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
  }

  .pdf-badge {
    flex: none;
    padding: 4px 8px;
    border-radius: 8px;
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
  }

  .pdf-title-wrap {
    min-width: 0;
  }

  .pdf-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pdf-subtitle {
    margin: 2px 0 0;
    font-size: 12px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pdf-header-actions,
  .pdf-mode-group,
  .pdf-group {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .pdf-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 8px 16px;
    border-bottom: 1px solid var(--hairline);
    background: var(--bg-input);
  }

  .pdf-btn,
  .pdf-icon-btn {
    font: inherit;
    font-size: 12px;
    padding: 5px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-raised);
    color: var(--text);
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .pdf-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
  }

  .pdf-btn:hover:not(:disabled),
  .pdf-icon-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .pdf-btn.active,
  .pdf-btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .pdf-btn:disabled,
  .pdf-icon-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .pdf-btn:focus-visible,
  .pdf-icon-btn:focus-visible,
  .pdf-page-input:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }

  .pdf-page-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--text-dim);
  }

  .pdf-page-input {
    width: 56px;
    padding: 4px 6px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-raised);
    color: var(--text);
    font: inherit;
    text-align: center;
  }

  .pdf-zoom-readout {
    min-width: 54px;
    font-variant-numeric: tabular-nums;
  }

  .pdf-body {
    flex: 1;
    min-height: 0;
    display: flex;
    background: var(--bg-input);
    overflow: hidden;
  }

  .pdf-frame {
    width: 100%;
    height: 100%;
    border: 0;
    background: var(--bg-raised);
  }

  .pdf-text-pane {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 20px 24px;
    background: var(--bg-raised);
  }

  .pdf-text-content {
    margin: 0;
    font: inherit;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--text);
  }

  .pdf-text-empty {
    margin: 0;
    color: var(--text-dim);
    font-size: 14px;
  }

  .pdf-fallback-note {
    margin: 0 0 12px;
    padding: 8px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 12.5px;
  }

  .pdf-error {
    margin: auto;
    max-width: 440px;
    padding: 20px 24px;
    border-radius: 12px;
    border: 1px solid var(--danger-border);
    background: var(--danger-bg);
    text-align: center;
  }

  .pdf-error-title {
    margin: 0 0 6px;
    font-weight: 600;
    color: var(--danger);
  }

  .pdf-error-detail {
    margin: 0;
    font-size: 13px;
    color: var(--text);
  }

  .pdf-error-inline {
    padding: 8px 16px;
    border-bottom: 1px solid var(--danger-border);
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 12px;
  }

  :global(:root[data-reduced-motion="true"]) .pdf-btn,
  :global(:root[data-reduced-motion="true"]) .pdf-icon-btn {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .pdf-btn,
    .pdf-icon-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .local-pdf-modal,
    .pdf-btn,
    .pdf-icon-btn,
    .pdf-page-input,
    .pdf-fallback-note,
    .pdf-error {
      border-color: CanvasText;
    }

    .pdf-btn.active,
    .pdf-btn-primary {
      background: Highlight;
      border-color: Highlight;
      color: HighlightText;
    }

    .pdf-btn:focus-visible,
    .pdf-icon-btn:focus-visible,
    .pdf-page-input:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
