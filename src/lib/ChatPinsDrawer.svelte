<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { LocalMessagePin, Message } from "./ipc";
  import type { PinSource } from "./messagePins";

  let {
    mergedPins,
    localPinsCount,
    localPinById,
    serverPinById,
    byId,
    loading = false,
    loadingMore = false,
    serverPinnedComplete = true,
    snippetOf,
    onclearlocal,
    onjump,
    onunpinlocal,
    onunpinserver,
    onloadmore,
  }: {
    mergedPins: readonly PinSource[];
    localPinsCount: number;
    localPinById: ReadonlyMap<number, LocalMessagePin>;
    serverPinById: ReadonlyMap<number, Message>;
    byId: ReadonlyMap<number, Message>;
    loading?: boolean;
    loadingMore?: boolean;
    serverPinnedComplete?: boolean;
    snippetOf: (msg: Message) => string;
    onclearlocal: () => void;
    onjump: (messageId: number) => void;
    onunpinlocal: (messageId: number) => void;
    onunpinserver: (msg: Message) => void;
    onloadmore: () => void;
  } = $props();
</script>

<div class="pins-drawer glass-panel-static" role="region" aria-label="Закреплённые сообщения">
  <span class="pins-loading-a11y-status" role="status" aria-live="polite" aria-atomic="true">
    {loading && mergedPins.length === 0 ? "Загрузка…" : ""}
  </span>
  <div class="pins-drawer-head">
    <span class="pins-drawer-title">Закреплённые сообщения ({mergedPins.length})</span>
    {#if localPinsCount > 0}
      <button
        type="button"
        class="pins-clear-btn"
        onclick={onclearlocal}
      >
        Очистить мои закрепы в этом чате
      </button>
    {/if}
  </div>
  {#if loading && mergedPins.length === 0}
    <p class="pins-drawer-empty" aria-hidden="true">Загрузка…</p>
  {:else if mergedPins.length === 0}
    <p class="pins-drawer-empty">Нет закреплённых сообщений</p>
  {:else}
    <div class="pins-drawer-list">
      {#each mergedPins as entry (entry.messageId)}
        {@const localPin = localPinById.get(entry.messageId)}
        {@const serverMsg = serverPinById.get(entry.messageId)}
        {@const msg = serverMsg ?? localPin?.message ?? byId.get(entry.messageId) ?? null}
        <div class="pins-drawer-row">
          <button
            type="button"
            class="pins-drawer-jump"
            onclick={() => onjump(entry.messageId)}
          >
            <span class="pins-drawer-badges">
              {#if entry.local}
                <span class="pin-badge local"><Icon name="pin-personal" size={12} tone="solid" />У себя</span>
              {/if}
              {#if entry.server === true}
                <span class="pin-badge server"><Icon name="pin-shared" size={12} tone="solid" />Общий</span>
              {/if}
            </span>
            <span class="pins-drawer-text">
              {msg ? snippetOf(msg) : "Сообщение недоступно"}
            </span>
          </button>
          <div class="pins-drawer-actions">
            {#if entry.local}
              <button
                type="button"
                class="pins-row-btn"
                onclick={() => onunpinlocal(entry.messageId)}
              >
                Открепить у себя
              </button>
            {/if}
            {#if entry.server === true && serverMsg}
              <button
                type="button"
                class="pins-row-btn"
                onclick={() => onunpinserver(serverMsg)}
              >
                Открепить у всех
              </button>
            {/if}
          </div>
        </div>
      {/each}
    </div>
    {#if !serverPinnedComplete}
      <button
        type="button"
        class="pins-more-btn"
        disabled={loadingMore}
        onclick={onloadmore}
      >
        {loadingMore ? "Загрузка…" : "Загрузить ещё"}
      </button>
    {/if}
  {/if}
</div>

<style>
  .pins-loading-a11y-status {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }

  .pins-drawer {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
    max-height: min(320px, calc(100dvh - 190px));
    overflow-y: auto;
    padding: 10px var(--space-3, 12px);
    border-radius: var(--radius-md, 14px);
    border: 1px solid var(--hairline);
    animation: pins-drawer-in 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    animation-duration: calc(200ms * var(--anim-speed-scale, 1));
  }

  @keyframes pins-drawer-in {
    from {
      opacity: 0;
      transform: translateY(-6px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .pins-drawer-head {
    position: sticky;
    top: -10px;
    z-index: 2;
    margin: -10px calc(var(--space-3, 12px) * -1) 0;
    padding: 10px var(--space-3, 12px) 8px;
    background: var(--glass-panel-solid, var(--bg-raised));
    border-bottom: 1px solid var(--hairline);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    flex-wrap: wrap;
  }

  .pins-drawer-title {
    font-size: var(--fs-xs);
    font-weight: 600;
    color: var(--text-dim);
  }

  .pins-clear-btn {
    padding: 3px 9px;
    border: 1px solid color-mix(in srgb, var(--danger, #e5484d) 28%, transparent);
    border-radius: var(--radius-pill, 9999px);
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    color: var(--danger, #e5484d);
    font-size: var(--fs-xs);
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  .pins-clear-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--danger, #e5484d) 22%, transparent);
    border-color: color-mix(in srgb, var(--danger, #e5484d) 44%, transparent);
  }

  .pins-clear-btn:active:not(:disabled) {
    transform: scale(0.96);
  }

  .pins-drawer-empty {
    margin: var(--space-1, 4px) 0;
    font-size: var(--fs-sm);
    color: var(--text-dim);
  }

  .pins-drawer-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .pins-drawer-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    padding: 6px var(--space-2, 8px);
    border: 1px solid var(--hairline);
    border-radius: var(--radius-control, 10px);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .pins-drawer-row:has(.pins-drawer-jump:hover) {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 32%, var(--hairline));
  }

  .pins-drawer-jump {
    flex: 1 1 180px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }

  .pins-drawer-jump:focus-visible,
  .pins-clear-btn:focus-visible,
  .pins-row-btn:focus-visible,
  .pins-more-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .pins-drawer-badges {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-1, 4px);
  }

  .pin-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: var(--radius-pill, 9999px);
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .pin-badge.local {
    background: var(--hover-quiet, var(--bg-hover));
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text);
  }

  .pin-badge.server {
    background: color-mix(in srgb, currentColor 10%, transparent);
    color: var(--text-dim);
  }

  .pins-drawer-text {
    width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    font-size: var(--fs-sm);
  }

  .pins-drawer-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    max-width: 100%;
    gap: 6px;
    flex: none;
  }

  .pins-row-btn,
  .pins-more-btn {
    padding: 4px 9px;
    border: 1px solid var(--field-border);
    border-radius: var(--radius-control, 10px);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text-dim);
    font-size: var(--fs-xs);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .pins-row-btn:hover,
  .pins-more-btn:hover:not(:disabled) {
    color: var(--text);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--field-border));
    background: var(--bg-hover);
  }

  :global(:root[data-reduced-motion="true"]) .pins-drawer,
  :global(:root[data-reduced-motion="true"]) .pins-clear-btn,
  :global(:root[data-reduced-motion="true"]) .pins-drawer-row,
  :global(:root[data-reduced-motion="true"]) .pins-row-btn,
  :global(:root[data-reduced-motion="true"]) .pins-more-btn {
    animation: none !important;
    transition: none !important;
  }

  :global(:root[data-reduced-motion="true"]) .pins-clear-btn:active {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .pins-drawer,
    .pins-clear-btn,
    .pins-drawer-row,
    .pins-row-btn,
    .pins-more-btn {
      animation: none !important;
      transition: none !important;
    }

    .pins-clear-btn:active {
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .pins-drawer {
    animation: none !important;
  }
</style>
