<script lang="ts">
  import { formatFileSize, type InlineButton } from "./ipc";
  import type { LinkOpenRequest } from "./linkGuard";
  import type { RichDocument, RichInline, RichMessage, RichMessageBlock } from "./richMessage";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import Icon from "./Icon.svelte";
  import RichText from "./RichText.svelte";

  let { rich, busyKey = null, onbutton, ondocument, onload, onlink, onmention, onmentionid }: {
    rich: RichMessage;
    busyKey?: string | null;
    onbutton: (button: InlineButton, key: string) => void;
    ondocument?: (document: RichDocument) => void;
    onload?: () => Promise<RichMessage | null>;
    onlink: (request: string | LinkOpenRequest) => void;
    onmention: (username: string) => void;
    onmentionid: (peerId: number) => void;
  } = $props();

  let full = $state<RichMessage | null>(null);
  let loading = $state(false);
  let loadError = $state("");
  let loadGen = 0;
  const visible = $derived(full ?? rich);

  $effect(() => {
    void rich;
    loadGen += 1;
    full = null;
    loadError = "";
    loading = false;
  });

  async function load(event: MouseEvent) {
    event.stopPropagation();
    if (!onload || loading) return;
    loading = true;
    loadError = "";
    const gen = loadGen;
    try {
      const loaded = await onload();
      if (gen !== loadGen) return;
      full = loaded;
    } catch (err) {
      if (gen !== loadGen) return;
      loadError = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === loadGen) loading = false;
    }
  }
</script>

{#snippet action(button: InlineButton, key: string)}
  <button
    type="button"
    class="rich-action"
    disabled={button.kind === "other" || busyKey === key}
    aria-busy={busyKey === key}
    onclick={(event) => {
      event.stopPropagation();
      onbutton(button, key);
    }}
  >{sanitizeDisplayLabel(button.text)}</button>
{/snippet}

{#snippet inline(content: RichInline[], key: string)}
  {#each content as segment, index (index)}
    {#if segment.kind === "text"}
      <RichText text={segment.text} entities={segment.entities} {onlink} {onmention} {onmentionid} />
    {:else}
      {@render action(segment.button, `${key}:${index}`)}
    {/if}
  {/each}
{/snippet}

{#snippet blocks(content: RichMessageBlock[], key: string)}
  {#each content as block, index (index)}
    {@const blockKey = `${key}:${index}`}
    {#if block.kind === "text"}
      {#if block.style === "heading"}
        <h4>{@render inline(block.content, blockKey)}</h4>
      {:else if block.style === "quote"}
        <blockquote>{@render inline(block.content, blockKey)}</blockquote>
      {:else if block.style === "code"}
        <div class="code-block">{@render inline(block.content, blockKey)}</div>
      {:else}
        <div class="paragraph">{@render inline(block.content, blockKey)}</div>
      {/if}
    {:else if block.kind === "divider"}
      <hr />
    {:else if block.kind === "buttons"}
      <div class="button-row">
        {#each block.buttons as button, buttonIndex (buttonIndex)}
          {@render action(button, `${blockKey}:${buttonIndex}`)}
        {/each}
      </div>
    {:else if block.kind === "document"}
      <div class="document">
        <button
          type="button"
          class="rich-action document-action"
          disabled={!ondocument}
          title={ondocument ? undefined : "Файл защищён от сохранения"}
          onclick={(event) => {
            event.stopPropagation();
            ondocument?.(block.document);
          }}
        >
          <Icon name="file" size={17} />
          <span>{sanitizeDisplayLabel(block.document.name)}</span>
          {#if block.document.size > 0}<small>{formatFileSize(block.document.size)}</small>{/if}
        </button>
        {#if block.document.caption.length}
          <div class="paragraph">{@render inline(block.document.caption, blockKey)}</div>
        {/if}
      </div>
    {:else if block.kind === "list"}
      <svelte:element this={block.ordered ? "ol" : "ul"} start={block.ordered ? block.start : undefined}>
        {#each block.items as item, itemIndex (itemIndex)}
          <li>{@render blocks(item, `${blockKey}:${itemIndex}`)}</li>
        {/each}
      </svelte:element>
    {:else if block.kind === "details"}
      <details open={block.open}>
        <summary>{@render inline(block.title, blockKey)}</summary>
        {@render blocks(block.blocks, `${blockKey}:details`)}
      </details>
    {:else}
      <span class="unsupported">Этот блок пока не поддерживается</span>
    {/if}
  {/each}
{/snippet}

<div class="rich-message" dir={visible.rtl ? "rtl" : "auto"}>
  {@render blocks(visible.blocks, "rich")}
  {#if visible.partial && onload}
    <button type="button" class="rich-action" disabled={loading} onclick={load}>
      {loading ? "Загрузка…" : "Показать полностью"}
    </button>
  {/if}
  {#if loadError}
    <p class="error" role="alert">{loadError}</p>
  {/if}
</div>

<style>
  .rich-message {
    display: grid;
    gap: 6px;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  h4, blockquote, .paragraph, .code-block { margin: 0; }
  h4 { font-size: 1.14em; font-weight: 650; }
  blockquote {
    border-inline-start: 2px solid var(--accent, currentColor);
    padding-inline-start: 8px;
  }
  .code-block {
    font-family: var(--font-mono, "Cascadia Mono", Consolas, monospace);
    font-size: 0.92em;
    white-space: pre-wrap;
    padding: 8px 10px;
    border-radius: var(--radius-xs, 8px);
    background: color-mix(in srgb, currentColor 8%, transparent);
    border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
  }
  hr { border: 0; border-top: 1px solid var(--contour-edge, currentColor); width: 100%; margin: 3px 0; }
  li { padding-inline-start: 2px; }
  .rich-message :is(ul, ol) { margin: 0; padding-inline-start: 22px; }
  .button-row { display: flex; flex-wrap: wrap; gap: 4px; }
  summary { cursor: pointer; }
  .rich-action {
    font: inherit;
    max-width: 100%;
    padding: 3px 8px;
    border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
    border-radius: 8px;
    background: color-mix(in srgb, currentColor 8%, transparent);
    color: inherit;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }
  .rich-action:hover:not(:disabled) {
    background: color-mix(in srgb, currentColor 15%, transparent);
    border-color: color-mix(in srgb, currentColor 36%, transparent);
  }
  .rich-action:active:not(:disabled) { transform: scale(0.97); }
  .rich-action:focus-visible { outline: 2px solid var(--focus-ring, var(--accent)); outline-offset: 2px; }
  .rich-action:disabled { opacity: 0.62; cursor: default; }
  :global(:root[data-reduced-motion="true"]) .rich-action:active:not(:disabled) { transform: none; }
  @media (prefers-reduced-motion: reduce) {
    .rich-action:active:not(:disabled) { transform: none; }
  }
  .document-action { display: flex; align-items: center; gap: 6px; text-align: start; min-width: 0; }
  .document-action > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .document-action small { flex: none; }
  .document-action small, .unsupported { opacity: 0.75; }
</style>
