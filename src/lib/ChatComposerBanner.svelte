<script lang="ts">
  import Icon from "./Icon.svelte";
  import MessageImage from "./MessageImage.svelte";
  import { canReplaceMessageMedia } from "./mediaEditing";
  import { normalizeProgress, progressMotion } from "./progressMotion";
  import { describeError, type Message } from "./ipc";
  import type { QueueEntry } from "./outbox";

  export type ComposerUploadEntry = {
    token: string;
    name: string;
    size: number;
    done: number;
  };

  export type ComposerFailedEntry<TPayload = unknown> = {
    id: number;
    error: string;
    payload: TPayload;
  };

  let {
    editing = null,
    replyTo = null,
    senderOf,
    snippetOf,
    oncancelcompose,
    outgoingQueue = [],
    queueAction = null,
    onqueueaction,
    failedOutgoing = [],
    retrying = {},
    outgoingLabel,
    outgoingRetryLabel = () => "Повторить",
    onretryoutgoing,
    ondismissoutgoing = undefined,
    uploads = [],
    slot = undefined,
    onreplacemedia = undefined,
    replacingMedia = false,
  }: {
    editing?: Message | null;
    replyTo?: Message | null;
    senderOf: (msg: Message) => string;
    snippetOf: (msg: Message) => string;
    oncancelcompose: () => void;
    outgoingQueue?: readonly QueueEntry[];
    queueAction?: number | null;
    onqueueaction: (entry: QueueEntry, cancel: boolean) => void;
    failedOutgoing?: readonly ComposerFailedEntry<any>[];
    retrying?: Readonly<Record<number, boolean>>;
    outgoingLabel: (payload: any) => string;
    outgoingRetryLabel?: (payload: any) => string;
    onretryoutgoing: (failure: ComposerFailedEntry<any>) => void;
    ondismissoutgoing?: (failure: ComposerFailedEntry<any>) => void;
    uploads?: readonly ComposerUploadEntry[];
    slot?: string;
    onreplacemedia?: () => void;
    replacingMedia?: boolean;
  } = $props();

  const queueHasError = $derived(outgoingQueue.some((entry) => !entry.sending && entry.error !== null));
  const uploadsSummary = $derived.by(() => {
    let totalSize = 0;
    let totalDone = 0;
    let knownSize = false;
    for (const u of uploads) {
      if (u.size > 0) {
        knownSize = true;
        totalSize += u.size;
        totalDone += Math.min(u.size, Math.max(0, u.done));
      }
    }
    const ratio = knownSize ? normalizeProgress(totalDone, totalSize) : 0.3;
    const pct = knownSize ? Math.min(100, Math.floor(ratio * 100)) : 0;
    const state: "indeterminate" | "running" | "complete" = !knownSize
      ? "indeterminate"
      : ratio >= 1
        ? "complete"
        : "running";
    return { knownSize, ratio, pct, state };
  });
</script>

{#if editing || replyTo}
  {@const target = (editing ?? replyTo)!}
  <div class="compose-bar glass-surface">
    <span class="cb-accent" aria-hidden="true"></span>
    {#if editing && canReplaceMessageMedia(editing)}
      <div class="cb-media">
        {#if editing.imageW > 0 && editing.imageH > 0}
          <MessageImage message={editing} {slot} cover targetWidth={48} />
        {:else}
          <Icon name="file" size={24} />
        {/if}
      </div>
    {/if}
    <div class="cb-body">
      <span class="cb-title">{editing ? "Редактирование" : `Ответ: ${senderOf(target)}`}</span>
      <span class="cb-text">{snippetOf(target)}</span>
    </div>
    {#if editing && canReplaceMessageMedia(editing) && onreplacemedia}
      <button type="button" class="ghost cb-replace" disabled={replacingMedia} onclick={onreplacemedia}>
        {replacingMedia ? "Замена…" : "Заменить медиа"}
      </button>
    {/if}
    <button class="cb-x" onclick={oncancelcompose} aria-label="Отменить"><Icon name="close" size={14} /></button>
  </div>
{/if}

{#if outgoingQueue.length > 0}
  <section class="outgoing-queue" aria-label="Очередь отправки">
    <details>
      <summary class="queue-summary glass-surface" class:queue-error={queueHasError}>
        <span class="queue-glyph">
          <Icon name={queueHasError ? "alert-circle" : "clock"} size={17} tone="solid" />
        </span>
        <span>В очереди: {outgoingQueue.length}</span>
        {#if queueHasError}<span class="queue-error-label">Ошибка отправки</span>{/if}
        <span class="queue-chevron"><Icon name="chevron-down" size={14} tone="solid" /></span>
      </summary>
      <div class="queue-entries">
        {#each outgoingQueue as entry (entry.id)}
          {@const failed = !entry.sending && entry.error !== null}
          {@const corrupt = entry.error?.startsWith("CORRUPT_ROW")}
          {@const held = entry.error?.startsWith("PEER_PURGE_")}
          {@const status = entry.sending ? "Отправляется"
            : corrupt ? "Повреждённая запись. Удалите её из очереди."
            : held ? "Отправка остановлена из-за очистки чата."
            : entry.error
            ? describeError({ code: entry.error, message: entry.error }) : "Ожидает отправки"}
          <div class="failed-job glass-surface" class:queue-error={failed}>
            <span class="queue-glyph">
              <Icon name={failed ? "alert-circle" : entry.sending ? "send" : "clock"} size={16} tone="solid" />
            </span>
            <span class="failed-name" title={entry.label}>{entry.label}</span>
            <span class="failed-error" role="status" title={status}>{status}</span>
            <span class="outgoing-actions">
              {#if entry.error && !corrupt && !held}
                <button
                  type="button"
                  class="ghost queue-retry"
                  disabled={queueAction !== null || entry.sending}
                  onclick={() => onqueueaction(entry, false)}
                ><Icon name="refresh" size={14} tone="solid" />Повторить</button>
              {/if}
              <button
                type="button"
                class="ghost queue-cancel"
                aria-label="Отменить отправку"
                title="Отменить отправку"
                disabled={queueAction !== null || entry.sending}
                onclick={() => onqueueaction(entry, true)}
              ><Icon name="close" size={14} tone="solid" /></button>
            </span>
          </div>
        {/each}
      </div>
    </details>
  </section>
{/if}

{#if failedOutgoing.length > 0}
  <div class="failed-list">
    {#each failedOutgoing as failure (failure.id)}
      <div class="failed-job glass-surface" role="alert">
        <Icon name={retrying[failure.id] ? "clock" : "alert-circle"} size={16} tone="solid" />
        <span class="failed-name">Не отправлено: {outgoingLabel(failure.payload)}</span>
        <span class="failed-error">{failure.error}</span>
        <span class="outgoing-actions">
          <button
            type="button"
            class="ghost queue-retry"
            disabled={Boolean(retrying[failure.id])}
            onclick={() => onretryoutgoing(failure)}
          >
            <Icon name="refresh" size={14} tone="solid" />
            {retrying[failure.id] ? (outgoingRetryLabel(failure.payload) === "Продолжить" ? "Отправка…" : "Повтор…") : outgoingRetryLabel(failure.payload)}
          </button>
          {#if ondismissoutgoing}
            <button
              type="button"
              class="ghost queue-cancel"
              aria-label="Отменить попытку отправки"
              title="Отменить попытку отправки"
              disabled={Boolean(retrying[failure.id])}
              onclick={() => ondismissoutgoing(failure)}
            ><Icon name="close" size={14} tone="solid" /></button>
          {/if}
        </span>
      </div>
    {/each}
  </div>
{/if}

{#if uploads.length === 1}
  {@const upload = uploads[0]}
  {@const ratio = normalizeProgress(upload.done, upload.size)}
  {@const pct = upload.size > 0 ? Math.min(100, Math.floor(ratio * 100)) : 0}
  {@const state = upload.size <= 0 ? "indeterminate" : ratio >= 1 ? "complete" : "running"}
  <div class="upload glass-surface">
    <span class="up-name">Отправка: {upload.name}</span>
    <span
      class="up-bar glass-progress-track"
      role="progressbar"
      aria-label={`Отправка ${upload.name}`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={upload.size > 0 ? pct : undefined}
      style:--progress={upload.size > 0 ? ratio : 0.3}
      use:progressMotion={{ transferId: upload.token, state }}
    >
      <span class="glass-progress-fill" aria-hidden="true"></span>
      <span class="glass-progress-sheen" aria-hidden="true"></span>
    </span>
    <span class="up-pct">{upload.size > 0 ? `${pct}%` : "…"}</span>
  </div>
{:else if uploads.length > 1}
  <section class="upload-queue" aria-label="Отправка файлов">
    <details>
      <summary class="upload-summary glass-surface">
        <span class="up-summary-name">Отправка файлов: {uploads.length}</span>
        <span
          class="up-bar glass-progress-track"
          role="progressbar"
          aria-label={`Отправка файлов (${uploads.length})`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={uploadsSummary.knownSize ? uploadsSummary.pct : undefined}
          style:--progress={uploadsSummary.ratio}
          use:progressMotion={{ transferId: "uploads-batch", state: uploadsSummary.state }}
        >
          <span class="glass-progress-fill" aria-hidden="true"></span>
          <span class="glass-progress-sheen" aria-hidden="true"></span>
        </span>
        <span class="up-pct">{uploadsSummary.knownSize ? `${uploadsSummary.pct}%` : "…"}</span>
        <span class="queue-chevron"><Icon name="chevron-down" size={14} tone="solid" /></span>
      </summary>
      <div class="upload-entries">
        {#each uploads as upload (upload.token)}
          {@const ratio = normalizeProgress(upload.done, upload.size)}
          {@const pct = upload.size > 0 ? Math.min(100, Math.floor(ratio * 100)) : 0}
          {@const state = upload.size <= 0 ? "indeterminate" : ratio >= 1 ? "complete" : "running"}
          <div class="upload glass-surface">
            <span class="up-name" title={upload.name}>Отправка: {upload.name}</span>
            <span
              class="up-bar glass-progress-track"
              role="progressbar"
              aria-label={`Отправка ${upload.name}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={upload.size > 0 ? pct : undefined}
              style:--progress={upload.size > 0 ? ratio : 0.3}
              use:progressMotion={{ transferId: upload.token, state }}
            >
              <span class="glass-progress-fill" aria-hidden="true"></span>
              <span class="glass-progress-sheen" aria-hidden="true"></span>
            </span>
            <span class="up-pct">{upload.size > 0 ? `${pct}%` : "…"}</span>
          </div>
        {/each}
      </div>
    </details>
  </section>
{/if}

<style>
  .compose-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) 10px var(--space-2, 8px) var(--space-3, 12px);
    border-radius: 18px;
    animation: bar-slide-up 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    animation-duration: calc(200ms * var(--anim-speed-scale, 1));
  }

  @keyframes bar-slide-up {
    from {
      opacity: 0;
      transform: translateY(8px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .cb-accent {
    width: 3px;
    align-self: stretch;
    min-height: 28px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    flex: none;
  }

  .cb-media {
    flex: none;
    width: 42px;
    height: 42px;
    display: grid;
    place-items: center;
    overflow: hidden;
    border-radius: 9px;
    color: var(--text-dim);
    background: var(--bg-hover, color-mix(in srgb, var(--text) 6%, transparent));
  }

  .cb-media :global(img),
  .cb-media :global(video) {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .cb-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 1px 0;
    border: none;
    border-radius: 0;
    background: transparent;
    font-size: var(--fs-sm);
    line-height: 1.35;
  }

  .cb-title {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--accent);
    font-weight: 600;
  }

  .cb-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text-dim);
  }

  .cb-x {
    flex: none;
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font-weight: 400;
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .cb-x:hover {
    background: var(--hover-quiet, color-mix(in srgb, var(--text) 7%, transparent));
  }

  .cb-x:focus-visible,
  .queue-summary:focus-visible,
  .upload-summary:focus-visible,
  .failed-job .ghost:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .failed-list {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: min(172px, 30vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .failed-job {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: 18px;
    color: var(--danger);
    font-size: var(--fs-xs);
    animation: bar-slide-up calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .failed-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text);
  }

  .failed-error {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .failed-job .ghost {
    flex: none;
    color: var(--text);
  }

  .outgoing-queue {
    flex: none;
    container-type: inline-size;
  }

  .queue-summary {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    min-height: 36px;
    padding: 6px var(--space-3, 12px);
    border-radius: 18px;
    color: var(--text);
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    list-style: none;
    cursor: pointer;
  }

  .queue-summary::-webkit-details-marker { display: none; }
  .queue-summary:hover { border-color: var(--border); }
  .queue-glyph { color: var(--warning-fg); }
  .queue-error .queue-glyph,
  .queue-error-label { color: var(--danger); }
  .queue-chevron {
    margin-inline-start: auto;
    transition: transform calc(160ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease);
  }
  details[open] .queue-chevron { transform: rotate(180deg); }

  .queue-entries {
    display: grid;
    gap: var(--space-1, 4px);
    margin-top: var(--space-1, 4px);
    max-height: min(172px, 30vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  details[open] .queue-entries {
    animation: ccb-reveal-in calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes ccb-reveal-in {
    from {
      opacity: 0;
      transform: translate3d(0, -4px, 0);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
  }

  :global(:root[data-reduced-motion="true"]) .queue-chevron { transition: none; }
  :global(:root[data-reduced-motion="true"]) details[open] .queue-entries,
  :global(:root[data-reduced-motion="true"]) details[open] .upload-entries { animation: none; }

  @media (prefers-reduced-motion: reduce) {
    .queue-chevron { transition: none; }
    details[open] .queue-entries,
    details[open] .upload-entries { animation: none; }
  }

  .outgoing-queue .failed-job {
    display: grid;
    grid-template-columns: auto minmax(0, 1.3fr) minmax(0, 1fr) auto;
    gap: var(--space-2, 8px);
    color: var(--text-dim);
  }

  .outgoing-queue .failed-error {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .outgoing-queue .queue-error .failed-error {
    color: var(--danger);
  }

  .outgoing-actions {
    display: flex;
    gap: var(--space-1, 4px);
  }

  .queue-retry,
  .queue-cancel {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-height: 28px;
  }

  .queue-cancel {
    width: 28px;
    padding: 0;
  }

  @container (max-width: 390px) {
    .outgoing-queue .failed-job {
      grid-template-columns: auto minmax(0, 1fr) auto;
      grid-template-areas: "icon label actions" "icon status actions";
      gap: 2px var(--space-2, 8px);
    }

    .outgoing-queue .failed-job > .queue-glyph { grid-area: icon; align-self: center; }
    .outgoing-queue .failed-name { grid-area: label; }
    .outgoing-queue .failed-error { grid-area: status; }
    .outgoing-actions { grid-area: actions; align-self: center; }
  }

  .upload-queue {
    flex: none;
  }

  .upload-summary {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 36px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: 18px;
    color: var(--text);
    font-size: var(--fs-sm);
    font-variant-numeric: tabular-nums;
    list-style: none;
    cursor: pointer;
  }

  .upload-summary::-webkit-details-marker { display: none; }
  .upload-summary:hover { border-color: var(--border); }

  .up-summary-name {
    flex: none;
    white-space: nowrap;
  }

  .upload-entries {
    display: grid;
    gap: var(--space-1, 4px);
    margin-top: var(--space-1, 4px);
    max-height: min(172px, 30vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  details[open] .upload-entries {
    animation: ccb-reveal-in calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .upload {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: 18px;
    font-size: var(--fs-sm);
    animation: bar-slide-up calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .up-name {
    min-width: 0;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .up-bar {
    flex: 1;
    height: 4px;
    --glass-progress-track-color: var(--bg-input);
  }

  .up-pct {
    width: 38px;
    color: var(--text-dim);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  :global(:root[data-reduced-motion="true"]) .compose-bar,
  :global(:root[data-reduced-motion="true"]) .failed-job,
  :global(:root[data-reduced-motion="true"]) .upload,
  :global(:root[data-reduced-motion="true"]) .cb-x,
  :global(:root[data-reduced-motion="true"]) .up-bar span {
    animation: none !important;
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .compose-bar,
    .failed-job,
    .upload,
    .cb-x,
    .up-bar span {
      animation: none !important;
      transition: none !important;
    }
  }

  :global(:root[data-eco="true"]) .compose-bar,
  :global(:root[data-eco="true"]) .failed-job,
  :global(:root[data-eco="true"]) .upload {
    animation: none !important;
  }

  :global(:root[data-eco="true"]) .up-bar span {
    transition: none;
  }
</style>
