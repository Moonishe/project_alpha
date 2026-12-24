<script lang="ts">
  import type { Message, WebPreview } from "./ipc";
  import { isWebPreviewConcealed, type LinkOpenRequest } from "./linkGuard";

  let { preview, message, outgoing, masked, scope, onlink }: {
    preview: WebPreview;
    message: Pick<Message, "id" | "text" | "entities">;
    outgoing: boolean;
    masked: boolean;
    scope: string;
    onlink: (request: LinkOpenRequest) => void;
  } = $props();

  const concealed = $derived(isWebPreviewConcealed(message.text, message.entities, preview.url));
  // A virtual row may be recycled or edited after reveal. Grant reveal for
  // this exact card and account/chat only, and never persist it.
  const revision = $derived(concealed
    ? JSON.stringify([scope, message.id, message.text, message.entities, preview])
    : "");
  let revealedRevision = $state<string>();
  const hidden = $derived(concealed && (masked || revision !== revealedRevision));

  $effect(() => {
    void revision;
    void masked;
    revealedRevision = undefined;
  });

  function activate() {
    if (masked) return;
    if (hidden) {
      // The first deliberate activation reveals only the metadata; never
      // opens or fetches the concealed destination.
      revealedRevision = revision;
      return;
    }
    onlink({ href: preview.url, label: preview.title || preview.site || preview.url });
  }
</script>

<button type="button" class="web" class:outgoing disabled={masked} aria-expanded={concealed ? !hidden : undefined} onclick={activate}>
  {#if hidden}
    <span class="web-title">Показать скрытое превью ссылки</span>
  {:else}
    {#if preview.site}<span class="web-site">{preview.site}</span>{/if}
    {#if preview.title}<span class="web-title">{preview.title}</span>{/if}
    {#if preview.description}<span class="web-desc">{preview.description}</span>{/if}
  {/if}
</button>

<style>
  .web {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    margin: 6px 0 2px;
    padding: 6px 10px;
    border: none;
    border-left: 3px solid var(--link);
    border-radius: 6px 10px 10px 6px;
    background: color-mix(in srgb, var(--link) 7%, transparent);
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .web.outgoing {
    border-left-color: color-mix(in srgb, var(--text) 65%, transparent);
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }

  .web.outgoing .web-site,
  .web.outgoing .web-title,
  .web.outgoing .web-desc {
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .web.outgoing {
    border-left-color: rgb(7 28 48 / 72%);
    background: rgb(255 255 255 / 22%);
    color: #071c30;
  }

  :global(:root[data-theme="light"]) .web.outgoing .web-site,
  :global(:root[data-theme="light"]) .web.outgoing .web-title,
  :global(:root[data-theme="light"]) .web.outgoing .web-desc {
    color: #071c30;
  }

  .web-site {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    color: var(--link);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .web-title {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    font-weight: 600;
  }

  .web-desc {
    max-width: 100%;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    white-space: pre-wrap;
  }
</style>
