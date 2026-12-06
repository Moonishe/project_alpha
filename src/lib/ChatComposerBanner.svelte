<script lang="ts">
  import Icon from "./Icon.svelte";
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
    onretryoutgoing,
    uploads = [],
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
    onretryoutgoing: (failure: ComposerFailedEntry<any>) => void;
    uploads?: readonly ComposerUploadEntry[];
  } = $props();
</script>

{#if editing || replyTo}
  {@const target = (editing ?? replyTo)!}
  <div class="compose-bar glass-surface">
    <span class="cb-accent" aria-hidden="true"></span>
    <div class="cb-body">
      <span class="cb-title">{editing ? "Редактирование" : `Ответ: ${senderOf(target)}`}</span>
      <span class="cb-text">{snippetOf(target)}</span>
    </div>
    <button class="cb-x" onclick={oncancelcompose} aria-label="Отменить"><Icon name="close" size={14} /></button>
  </div>
{/if}

{#if outgoingQueue.length > 0}
  <section class="outgoing-queue" aria-label="Очередь отправки">
    {#each outgoingQueue as entry (entry.id)}
      {@const status = entry.sending ? "Отправляется" : entry.error
        ? describeError({ code: entry.error, message: entry.error }) : "Ожидает отправки"}
      <div class="failed-job glass-surface" class:queue-error={entry.error !== null}>
        <span class="failed-name" title={entry.label}>{entry.label}</span>
        <span class="failed-error" role="status" title={status}>{status}</span>
        <span class="outgoing-actions">
          {#if entry.error}
            <button
              class="ghost"
              disabled={queueAction !== null || entry.sending}
              onclick={() => onqueueaction(entry, false)}
            >Повторить</button>
          {/if}
          <button
            class="ghost"
            aria-label="Отменить отправку"
            title="Отменить отправку"
            disabled={queueAction !== null || entry.sending}
            onclick={() => onqueueaction(entry, true)}
          ><Icon name="close" size={14} /></button>
        </span>
      </div>
    {/each}
  </section>
{/if}

{#each failedOutgoing as failure (failure.id)}
  <div class="failed-job glass-surface" role="alert">
    <span class="failed-name">Не отправлено: {outgoingLabel(failure.payload)}</span>
    <span class="failed-error">{failure.error}</span>
    <button class="ghost" disabled={Boolean(retrying[failure.id])} onclick={() => onretryoutgoing(failure)}>
      {retrying[failure.id] ? "Повтор…" : "Повторить"}
    </button>
  </div>
{/each}

{#each uploads as upload (upload.token)}
  <div class="upload glass-surface">
    <span class="up-name">Отправка: {upload.name}</span>
    <span class="up-bar"><span style:transform="scaleX({upload.size > 0 ? Math.min(1, upload.done / upload.size) : 0})"></span></span>
    <span class="up-pct">{upload.size > 0 ? Math.min(100, Math.floor((upload.done / upload.size) * 100)) : 0}%</span>
  </div>
{/each}

<style>
  .compose-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) 10px var(--space-2, 8px) var(--space-3, 12px);
    border-radius: 18px;
    border: 1px solid var(--hairline);
    animation: bar-slide-up 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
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
  .failed-job .ghost:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .failed-job {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: var(--radius-md, 14px);
    border: 1px solid var(--hairline);
    color: var(--danger);
    font-size: var(--fs-xs);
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
  }

  .failed-job .ghost {
    flex: none;
    color: var(--text);
  }

  .outgoing-queue {
    container-type: inline-size;
    display: grid;
    gap: var(--space-1, 4px);
    max-height: min(172px, 30vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .outgoing-queue .failed-job {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) auto;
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

  @container (max-width: 390px) {
    .outgoing-queue .failed-job {
      grid-template-columns: minmax(0, 1fr) auto;
      grid-template-areas: "label actions" "status actions";
      gap: 2px var(--space-2, 8px);
    }

    .outgoing-queue .failed-name { grid-area: label; }
    .outgoing-queue .failed-error { grid-area: status; }
    .outgoing-actions { grid-area: actions; align-self: center; }
  }

  .upload {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: var(--space-2, 8px) var(--space-3, 12px);
    border-radius: var(--radius-md, 14px);
    border: 1px solid var(--hairline);
    font-size: var(--fs-sm);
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
    border-radius: 2px;
    background: var(--bg-input);
    overflow: hidden;
  }

  .up-bar span {
    display: block;
    width: 100%;
    height: 100%;
    transform-origin: left;
    background: var(--accent);
    transition: transform 0.2s ease-out;
  }

  .up-pct {
    width: 38px;
    color: var(--text-dim);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  @media (prefers-reduced-motion: reduce) {
    .compose-bar,
    .cb-x,
    .up-bar span {
      animation: none !important;
      transition: none !important;
    }
  }

  :global(:root[data-eco="true"]) .compose-bar {
    animation: none !important;
  }

  :global(:root[data-eco="true"]) .up-bar span {
    transition: none;
  }
</style>
