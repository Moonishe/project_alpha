<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { InlineButton } from "./ipc";

  let {
    rows,
    busyKey = null,
    onpress,
  }: {
    rows: InlineButton[][];
    busyKey?: string | null;
    onpress: (btn: InlineButton, key: string) => void;
  } = $props();
</script>

<div class="inline-kb" role="group" aria-label="Кнопки бота">
  {#each rows as row, rIdx (rIdx)}
    <div
      class="inline-kb-row"
      style:grid-template-columns={row.length <= 1
        ? "minmax(0, 1fr)"
        : `repeat(auto-fit, minmax(min(112px, 100%), 1fr))`}
    >
      {#each row as btn, bIdx (bIdx)}
        {@const key = `${rIdx}:${bIdx}`}
        <button
          type="button"
          class="inline-kb-btn glass-surface"
          disabled={btn.kind === "other" || busyKey === key}
          aria-busy={busyKey === key}
          onclick={(e) => {
            e.stopPropagation();
            onpress(btn, key);
          }}
        >
          <span class="inline-kb-label" title={btn.text}>{btn.text}</span>
          {#if btn.kind === "url" || btn.kind === "webApp"}
            <span class="inline-kb-badge"><Icon name="external" size={12} tone="solid" /></span>
          {:else if btn.kind === "copy"}
            <span class="inline-kb-badge"><Icon name="copy" size={12} tone="solid" /></span>
          {:else if btn.kind === "switchInline"}
            <span class="inline-kb-badge"><Icon name="at" size={12} tone="solid" /></span>
          {/if}
        </button>
      {/each}
    </div>
  {/each}
</div>

<style>
  .inline-kb {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-top: 4px;
    width: 100%;
    max-width: 100%;
  }

  .inline-kb-row {
    display: grid;
    gap: 4px;
  }

  .inline-kb-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-height: 32px;
    padding: 5px 10px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--contour-edge, currentColor) 75%, transparent);
    background: color-mix(in srgb, var(--glass-bg, rgb(255 255 255 / 12%)) 88%, transparent);
    color: var(--text);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    overflow: hidden;
    transition: background 140ms ease, transform 120ms ease;
  }

  .inline-kb-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 18%, var(--glass-bg, transparent));
  }

  .inline-kb-btn:active:not(:disabled) {
    transform: scale(0.98);
  }
  :global(:root[data-reduced-motion="true"]) .inline-kb-btn:active:not(:disabled) {
    transform: none;
  }

  .inline-kb-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .inline-kb-btn[aria-busy="true"] {
    cursor: wait;
  }

  .inline-kb-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .inline-kb-badge {
    opacity: 0.72;
    flex-shrink: 0;
  }

  @media (prefers-reduced-motion: reduce) {
    .inline-kb-btn {
      transition: none;
    }
    .inline-kb-btn:active:not(:disabled) {
      transform: none;
    }
  }
</style>
