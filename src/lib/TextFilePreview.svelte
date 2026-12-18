<script module lang="ts">
  import { subscribeMediaInvalidation, type TextFilePreview } from "./ipc";

  const PREVIEW_CACHE_CAP = 32;
  let nextPreviewInstance = 0;
  const pendingPreviews = new Map<string, { result: Promise<TextFilePreview>; cancelled: boolean }>();
  const previewClearListeners = new Set<(slot: string | null) => void>();

  function invalidatePreviews(prefix: string) {
    for (const [key, request] of pendingPreviews) {
      if (!key.startsWith(prefix)) continue;
      request.cancelled = true;
      pendingPreviews.delete(key);
    }
    for (const key of previewCache.keys()) {
      if (key.startsWith(prefix)) previewCache.delete(key);
    }
  }
  const previewCache = new Map<string, TextFilePreview>();

  function getCachedPreview(key: string): TextFilePreview | undefined {
    const hit = previewCache.get(key);
    if (!hit) return undefined;
    previewCache.delete(key);
    previewCache.set(key, hit);
    return hit;
  }

  function setCachedPreview(key: string, value: TextFilePreview): void {
    if (previewCache.has(key)) previewCache.delete(key);
    previewCache.set(key, value);
    if (previewCache.size > PREVIEW_CACHE_CAP) {
      const oldest = previewCache.keys().next().value;
      if (oldest !== undefined) previewCache.delete(oldest);
    }
  }

  export function clearTextPreviewCache(slot?: string): void {
    invalidatePreviews(slot ? `${slot}:` : "");
    const target = slot ?? null;
    for (const listener of [...previewClearListeners]) {
      try {
        listener(target);
      } catch {
        // Keep notifying remaining instances.
      }
    }
  }

  subscribeMediaInvalidation((slot) => {
    clearTextPreviewCache(slot ?? undefined);
  });
</script>

<script lang="ts">
  import { onDestroy } from "svelte";
  import { tokenizeCodeBlock } from "./codeHighlight";
  import {
    accountJobIsCurrent,
    api,
    describeError,
    errorCode,
    formatFileSize,
    startAccountJob,
  } from "./ipc";
  import {
    DEFAULT_PREVIEW_CHARS,
    DEFAULT_PREVIEW_LINES,
    fileExtensionLower,
    slicePreviewLines,
  } from "./textPreview";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { settings } from "./settings.svelte";

  let {
    peerId,
    messageId,
    slot,
    fileName,
    fileSize = 0,
    edited = false,
    revision = 0,
    mediaPath = null,
  }: {
    peerId: number;
    messageId: number;
    slot: string;
    fileName: string;
    fileSize?: number;
    edited?: boolean;
    revision?: number;
    mediaPath?: string | null;
  } = $props();

  let preview = $state.raw<TextFilePreview | null>(null);
  let loading = $state(false);
  let error = $state("");
  let cacheBlocked = $state(false);
  let expanded = $state(false);
  let rootEl = $state<HTMLDivElement>();
  let requested = false;
  let observer: IntersectionObserver | null = null;
  let dwellTimer: ReturnType<typeof setTimeout> | null = null;
  let loadSeq = 0;
  const cacheState = $derived(messageCacheState(slot, peerId, messageId));
  // A local edit counter can restart on remount. Rust has the persistent version.
  const instance = ++nextPreviewInstance;
  const previewCacheKey = $derived(
    `${slot}:${peerId}:${messageId}:${fileName}:${fileSize}:${edited ? instance : 0}:${revision}:${mediaPath ?? ""}`,
  );

  function cleanupTrigger() {
    if (dwellTimer !== null) {
      clearTimeout(dwellTimer);
      dwellTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  async function loadPreview(explicit = false) {
    if (!explicit && !settings.autoloadImages) return;
    if (explicit) {
      if (!allowMessageCacheLoad(slot, peerId, messageId)) {
        cacheBlocked = true;
        error = "Загрузка заблокирована настройками кэша";
        return;
      }
    } else if (Boolean(cacheState)) {
      return;
    }
    if (loading || preview) return;
    cacheBlocked = false;
    const cacheKey = previewCacheKey;
    const cached = getCachedPreview(cacheKey);
    if (cached) {
      preview = cached;
      return;
    }
    const reqKey = cacheKey;
    const seq = ++loadSeq;
    requested = true;
    loading = true;
    error = "";
    const job = startAccountJob(slot);
    try {
      if (!accountJobIsCurrent(job)) return;
      const key = `${cacheKey}:${job.epoch}:${explicit}`;
      let request = pendingPreviews.get(key);
      if (!request) {
        request = { result: api.readTextPreview(peerId, messageId, slot, !explicit), cancelled: false };
        pendingPreviews.set(key, request);
        const release = () => {
          if (pendingPreviews.get(key) === request) pendingPreviews.delete(key);
        };
        void request.result.then(release, release);
      }
      const res = await request.result;
      if (request.cancelled) return;
      if (seq !== loadSeq || !accountJobIsCurrent(job) || reqKey !== previewCacheKey) return;
      if (!edited) setCachedPreview(reqKey, res);
      preview = res;
    } catch (err) {
      if (seq === loadSeq && accountJobIsCurrent(job) && reqKey === previewCacheKey) {
        if (!explicit && errorCode(err) === "AUTO_DOWNLOAD_BLOCKED") {
          error = "";
        } else {
          requested = false;
          error = describeError(err);
        }
      }
    } finally {
      if (seq === loadSeq && reqKey === previewCacheKey) {
        loading = false;
      }
    }
  }

  $effect(() => {
    const key = previewCacheKey;
    loadSeq += 1;
    const cached = getCachedPreview(key);
    preview = cached ?? null;
    loading = false;
    error = "";
    cacheBlocked = false;
    expanded = false;
    requested = Boolean(cached);
  });

  $effect(() => {
    if (cacheState !== "evicted") return;
    loadSeq += 1;
    const msgPrefix = `${slot}:${peerId}:${messageId}:`;
    invalidatePreviews(msgPrefix);
    preview = null;
    loading = false;
    error = "";
    cacheBlocked = false;
    expanded = false;
    requested = false;
  });

  $effect(() => {
    void previewCacheKey;
    if (!settings.autoloadImages || cacheState || requested || preview || !rootEl) return;
    if (typeof IntersectionObserver === "undefined") {
      return;
    }
    const targetObserver = new IntersectionObserver(
      (entries) => {
        if (observer !== targetObserver) return;
        const visible = entries.some((entry) => entry.isIntersecting);
        if (!visible) {
          if (dwellTimer !== null) {
            clearTimeout(dwellTimer);
            dwellTimer = null;
          }
          return;
        }
        if (dwellTimer !== null || requested) return;
        dwellTimer = setTimeout(() => {
          if (observer !== targetObserver) return;
          dwellTimer = null;
          cleanupTrigger();
          void loadPreview();
        }, 140);
      },
      { threshold: 0.05 },
    );
    observer = targetObserver;
    observer.observe(rootEl);

    return () => {
      cleanupTrigger();
    };
  });

  const onCacheCleared = (clearedSlot: string | null) => {
    if (clearedSlot !== null && clearedSlot !== slot) return;
    loadSeq += 1;
    preview = null;
    loading = false;
    error = "";
    cacheBlocked = false;
    expanded = false;
    requested = false;
  };
  previewClearListeners.add(onCacheCleared);

  onDestroy(() => {
    previewClearListeners.delete(onCacheCleared);
    loadSeq += 1;
    cleanupTrigger();
  });

  const sliced = $derived.by(() => {
    if (!preview) return null;
    if (expanded) {
      return {
        visible: preview.text,
        hasMore: true,
        totalLines: 0,
      };
    }
    return slicePreviewLines(preview.text, DEFAULT_PREVIEW_LINES, DEFAULT_PREVIEW_CHARS);
  });

  const tokens = $derived(
    sliced ? tokenizeCodeBlock(sliced.visible, preview?.ext || fileExtensionLower(fileName)) : [],
  );
  const canToggleExpand = $derived(
    Boolean(preview && (expanded || (sliced && sliced.hasMore) || preview.truncated)),
  );
</script>

<div class="text-file-preview" bind:this={rootEl}>
  {#if preview && sliced}
    <div class="tfp-head">
      <span class="tfp-meta">
        .{preview.ext || "txt"} · {formatFileSize(preview.totalBytes)}{preview.truncated ? " · 16 КБ" : ""}
      </span>
      {#if canToggleExpand}
        <button
          type="button"
          class="tfp-toggle"
          onclick={(e) => {
            e.stopPropagation();
            expanded = !expanded;
          }}
        >
          {expanded ? "Свернуть" : "Развернуть"}
        </button>
      {/if}
    </div>
    <pre class="tfp-code" class:expanded>{#each tokens as tok, i (i)}<span class="tok-{tok.kind}">{tok.text}</span>{/each}{#if preview.truncated && expanded}…{/if}</pre>
  {:else if loading}
    <div class="tfp-status">Загрузка предпросмотра {fileName}…</div>
  {:else if error}
    <div class="tfp-status tfp-err" role="alert">
      <div class="tfp-err-copy">
        <span class="tfp-err-title">Предпросмотр недоступен</span>
        <span class="tfp-err-reason">{error}</span>
        {#if cacheBlocked}
          <span class="tfp-err-hint">Разрешите загрузку в настройках кэша и повторите попытку.</span>
        {/if}
      </div>
      <button
        type="button"
        class="tfp-toggle"
        onclick={(e) => {
          e.stopPropagation();
          void loadPreview(true);
        }}
      >Повторить</button>
    </div>
  {:else}
    <button
      type="button"
      class="tfp-load-btn"
      disabled={cacheState === "pending"}
      onclick={(e) => {
        e.stopPropagation();
        void loadPreview(true);
      }}
    >Предпросмотр {fileName}</button>
  {/if}
</div>

<style>
  .text-file-preview {
    margin-top: 6px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 12%));
    background: color-mix(in srgb, var(--bg-input) 78%, transparent);
    overflow: hidden;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .tfp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 9px;
    border-bottom: 1px solid var(--contour-edge, rgb(255 255 255 / 10%));
    background: color-mix(in srgb, var(--bg-raised) 50%, transparent);
  }

  .tfp-meta {
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    text-transform: uppercase;
    letter-spacing: 0.02em;
  }

  .tfp-toggle,
  .tfp-load-btn {
    border: none;
    background: none;
    color: var(--accent);
    font: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    padding: 2px 4px;
  }

  .tfp-load-btn {
    display: block;
    width: 100%;
    padding: 6px 9px;
    text-align: left;
  }

  .tfp-status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 6px 9px;
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }

  .tfp-err-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1 1 160px;
    overflow-wrap: anywhere;
  }

  .tfp-err-title {
    color: var(--danger, var(--text));
    font-weight: 500;
  }

  .tfp-err-reason {
    color: var(--text);
  }

  .tfp-err-hint {
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
  }

  .tfp-code {
    margin: 0;
    padding: 8px 10px;
    max-height: 240px;
    overflow: auto;
    overscroll-behavior: contain;
    font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
    white-space: pre;
    overflow-x: auto;
    color: var(--text);
  }

  .tfp-code.expanded {
    max-height: 440px;
  }

  .tok-kw { color: #c084fc; }
  .tok-str { color: #4ade80; }
  .tok-num { color: #fb923c; }
  .tok-cmt { color: var(--text-dim); font-style: italic; }
  .tok-fn { color: #60a5fa; }
  :global(:root[data-theme="light"]) .tok-kw { color: #7e22ce; }
  :global(:root[data-theme="light"]) .tok-str { color: #15803d; }
  :global(:root[data-theme="light"]) .tok-num { color: #c2410c; }
  :global(:root[data-theme="light"]) .tok-fn { color: #1d4ed8; }
</style>
