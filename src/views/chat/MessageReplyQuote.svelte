<script lang="ts">
  import type { QuotePreview } from "../../lib/ipc";

  let {
    replyId,
    referenced,
    outgoing = false,
    media = false,
    senderOf,
    snippetOf,
    onopen,
  }: {
    replyId: number;
    referenced: QuotePreview | null | undefined;
    outgoing?: boolean;
    media?: boolean;
    senderOf: (message: Pick<QuotePreview, "outgoing" | "senderName">) => string;
    snippetOf: (message: Pick<QuotePreview, "text" | "kind">) => string;
    onopen: (messageId: number) => void;
  } = $props();
</script>

<button type="button" class="quote" class:outgoing class:media onclick={() => onopen(replyId)}>
  {#if referenced}<span class="q-name">{senderOf(referenced)}</span>{/if}
  <span class="q-text">{referenced ? snippetOf(referenced) : "Сообщение"}</span>
</button>

<style>
  .quote {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    padding: 5px 10px;
    border: none;
    border-left: 3px solid var(--accent);
    border-radius: 6px 10px 10px 6px;
    background: rgb(255 255 255 / 6%);
    color: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 400;
    line-height: 1.3;
    text-align: left;
  }

  .quote.outgoing {
    border-left-color: rgb(255 255 255 / 65%);
    background: rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) .quote {
    border-left-color: var(--accent);
    background: rgb(0 0 0 / 4%);
  }

  :global(:root[data-theme="light"]) .quote.outgoing {
    border-left-color: rgb(7 28 48 / 72%);
    background: rgb(255 255 255 / 18%);
  }

  .q-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--accent);
    font-weight: 600;
  }

  .quote.outgoing .q-name {
    color: #fff;
  }

  :global(:root[data-theme="light"]) .quote.outgoing .q-name {
    color: #071c30;
  }

  .q-text {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    color: var(--text-dim);
  }

  .quote.outgoing .q-text {
    color: rgb(255 255 255 / 75%);
  }

  :global(:root[data-theme="light"]) .quote.outgoing .q-text {
    color: #092540;
  }

  .quote.media {
    margin-inline: 7px;
    contain: inline-size;
  }
</style>
