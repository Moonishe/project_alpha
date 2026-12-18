<script lang="ts">
  import { onMount } from "svelte";
  import { api, type InstantViewArticle, type InlineButton } from "./ipc";
  import type { LinkOpenRequest } from "./linkGuard";
  import { showToast } from "./notify.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { squish } from "./liquidGlass/spring";
  import Icon from "./Icon.svelte";
  import RichMessageBlocks from "./RichMessageBlocks.svelte";

  let {
    url,
    slot,
    onclose,
    onlink,
    onmention,
    onmentionid,
  }: {
    url: string;
    slot: string;
    onclose: () => void;
    onlink: (request: string | LinkOpenRequest) => void;
    onmention?: (username: string) => void;
    onmentionid?: (peerId: number) => void;
  } = $props();

  let box = $state<HTMLElement>();
  let article = $state<InstantViewArticle | null>(null);
  let loading = $state(true);
  let error = $state("");
  let copied = $state(false);
  let copyStatus = $state("");
  let copyError = $state("");
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let copyErrorTimer: ReturnType<typeof setTimeout> | null = null;
  let loadSeq = 0;

  async function fetchArticle(targetUrl: string, targetSlot: string) {
    const seq = ++loadSeq;
    loading = true;
    error = "";
    article = null;
    try {
      const res = await api.loadInstantView(targetUrl, targetSlot);
      if (seq !== loadSeq) return;
      if (!res) {
        error = "Instant View недоступен для этой ссылки";
        return;
      }
      article = res;
    } catch (err) {
      if (seq !== loadSeq) return;
      error = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  $effect(() => {
    void fetchArticle(url, slot);
  });

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".lock-overlay, .security-curtain")) return;
      if (overlayAboveDrawerOpen(box)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onclose();
        return;
      }
      if (e.key === "Tab") {
        trapFocusInContainer(e, box);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      ivDestroyed = true;
      window.removeEventListener("keydown", onKey, true);
      if (copiedTimer) clearTimeout(copiedTimer);
      if (copyErrorTimer) clearTimeout(copyErrorTimer);
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  let ivDestroyed = false;

  async function copyText(value: string) {
    if (copyErrorTimer) {
      clearTimeout(copyErrorTimer);
      copyErrorTimer = null;
    }
    copyError = "";
    try {
      await navigator.clipboard.writeText(value);
      if (ivDestroyed) return;
      copied = true;
      copyStatus = "Скопировано в буфер обмена";
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        if (ivDestroyed) return;
        copied = false;
        copyStatus = "";
        copiedTimer = null;
      }, 1500);
    } catch {
      if (ivDestroyed) return;
      copied = false;
      copyStatus = "";
      copyError = "Не удалось скопировать в буфер обмена. Попробуйте ещё раз.";
      showToast(copyError, "error");
      copyErrorTimer = setTimeout(() => {
        if (ivDestroyed) return;
        copyError = "";
        copyErrorTimer = null;
      }, 5000);
    }
  }

  function copyUrl() {
    void copyText(article?.url ?? url);
  }

  function handleInlineButton(button: InlineButton) {
    if (button.kind === "url" && button.data) {
      onlink(button.data);
    } else if (button.kind === "copy" && button.data) {
      void copyText(button.data);
    }
  }
</script>

<div class="iv-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) onclose(); }}>
  <div
    class="iv-modal glass-panel-static"
    bind:this={box}
    role="dialog"
    aria-modal="true"
    aria-labelledby="iv-title"
    tabindex="-1"
  >
    <header class="iv-head">
      <div class="iv-meta">
        <span class="iv-badge">
          <Icon name="zap" size={13} />
          Instant View
        </span>
        <span class="iv-site" id="iv-title">
          {article?.siteName || article?.displayUrl || url}
        </span>
      </div>
      <div class="iv-actions">
        <button type="button" class="iv-icon-btn" title="Копировать ссылку" aria-label="Копировать ссылку" onclick={copyUrl} use:squish>
          <Icon name={copied ? "check-circle" : "copy"} size={16} />
        </button>
        <button type="button" class="iv-icon-btn" title="Открыть в браузере" aria-label="Открыть в браузере" onclick={() => onlink(article?.url ?? url)} use:squish>
          <Icon name="external" size={16} />
        </button>
        <button type="button" class="sheet-close-btn" title="Закрыть" aria-label="Закрыть" onclick={onclose} use:squish>
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>

    <span class="sr-only" role="status" aria-live="polite">{copyStatus}</span>
    {#if copyError}
      <div class="iv-copy-error" role="alert">{copyError}</div>
    {/if}

    <div class="iv-body">
      {#if loading}
        <div class="iv-state">
          <Icon name="loading-ring" size={24} />
          <span>Загружаю Instant View…</span>
        </div>
      {:else if error}
        <div class="iv-state iv-error">
          <Icon name="alert-circle" size={24} />
          <p>{error}</p>
          <div class="iv-error-actions">
            <button type="button" class="iv-btn" onclick={() => fetchArticle(url, slot)} use:squish>
              Повторить
            </button>
            <button type="button" class="iv-btn iv-btn-primary" onclick={() => onlink(url)} use:squish>
              Открыть ссылку
            </button>
          </div>
        </div>
      {:else if article}
        <article class="iv-article">
          {#if article.title}
            <h1 class="iv-h1">{article.title}</h1>
          {/if}
          {#if article.author || article.views !== null}
            <div class="iv-byline">
              {#if article.author}<span>{article.author}</span>{/if}
              {#if article.views !== null}
                <span class="iv-views"><Icon name="eye" size={13} /> {article.views.toLocaleString("ru-RU")}</span>
              {/if}
            </div>
          {/if}
          {#if article.description}
            <p class="iv-lead">{article.description}</p>
          {/if}
          <div class="iv-blocks">
            <RichMessageBlocks
              rich={article.content}
              onbutton={handleInlineButton}
              {onlink}
              onmention={(u) => onmention?.(u)}
              onmentionid={(id) => onmentionid?.(id)}
            />
          </div>
        </article>
      {/if}
    </div>
  </div>
</div>

<style>
  .iv-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: var(--scrim);
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
    overscroll-behavior: contain;
    animation: iv-fade-in calc(180ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .iv-modal {
    width: min(760px, 94vw);
    max-height: min(86vh, 920px);
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-sheet, 20px);
    color: var(--text);
    overflow: hidden;
    outline: none;
    animation: iv-pop-in calc(240ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .iv-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--hairline);
    flex: none;
  }

  .iv-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .iv-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    flex: none;
  }

  .iv-site {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .iv-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }

  .iv-icon-btn {
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: var(--radius-control, 10px);
    background: transparent;
    color: var(--text-dim);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .iv-icon-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .iv-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 24px 28px 32px;
  }

  .iv-copy-error {
    flex: none;
    padding: 8px 16px;
    border-bottom: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .iv-state {
    min-height: 220px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    text-align: center;
    color: var(--text-dim);
  }

  .iv-error p {
    margin: 0;
    max-width: 420px;
    color: var(--text);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }

  .iv-error-actions {
    display: flex;
    gap: 8px;
    margin-top: 6px;
  }

  .iv-btn {
    padding: 8px 14px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid var(--hairline);
    background: var(--bg-hover);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .iv-btn-primary {
    border-color: transparent;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .iv-article {
    max-width: 65ch;
    margin: 0 auto;
    line-height: 1.62;
  }

  .iv-h1 {
    margin: 0 0 10px;
    font-size: calc(24px * var(--text-scale, var(--scale, 1)));
    line-height: 1.25;
    font-weight: 700;
    overflow-wrap: anywhere;
  }

  .iv-byline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    margin-bottom: 14px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .iv-byline span {
    overflow-wrap: anywhere;
  }

  .iv-views {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }

  .iv-lead {
    margin: 0 0 18px;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    color: color-mix(in srgb, var(--text) 84%, var(--text-dim));
    overflow-wrap: anywhere;
  }

  .iv-blocks {
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
  }

  @keyframes iv-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes iv-pop-in {
    from { opacity: 0; transform: translate3d(0, 12px, 0) scale(0.97); }
    to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
  }

  :global(:root[data-reduced-motion="true"]) .iv-backdrop,
  :global(:root[data-reduced-motion="true"]) .iv-modal,
  :global(:root[data-eco="true"]) .iv-backdrop,
  :global(:root[data-eco="true"]) .iv-modal {
    animation: none;
  }

  :global(:root[data-eco="true"]) .iv-backdrop,
  :global(:root[data-hq="false"]) .iv-backdrop {
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .iv-backdrop { backdrop-filter: none; }
  }

  @media (prefers-reduced-motion: reduce) {
    .iv-backdrop, .iv-modal { animation: none; }
  }
</style>
