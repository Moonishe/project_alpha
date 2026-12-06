<script lang="ts">
  import { liquidGlass } from "./liquidGlass";
  import { closeHoldDescription, holdDescriptionState } from "./holdDescriptionState.svelte";
  import type { HoldDescriptionPayload } from "./holdDescription";

  let popoverEl = $state<HTMLDivElement>();
  let measuredH = $state(128);
  const held = $derived(holdDescriptionState.current);

  $effect(() => {
    const el = popoverEl;
    void held;
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    if (h > 0) measuredH = Math.ceil(h);
  });

  function popoverStyle(item: HoldDescriptionPayload): string {
    const winW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const winH = typeof window !== "undefined" ? window.innerHeight : 768;
    const maxW = Math.min(340, Math.max(220, winW - 24));
    const estH = Math.min(measuredH || 128, Math.max(80, winH - 24));
    const left = Math.max(12, Math.min(winW - maxW - 12, item.rect.left));
    const placeAbove = item.rect.bottom + estH + 14 > winH && item.rect.top - estH - 14 > 8;
    const rawTop = placeAbove ? item.rect.top - estH - 8 : item.rect.bottom + 8;
    const top = Math.max(12, Math.min(winH - estH - 12, rawTop));
    return `left:${Math.round(left)}px;top:${Math.round(top)}px;max-width:${Math.round(maxW)}px`;
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (!held) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeHoldDescription();
    }
  }

  function onDocPointerDown(event: PointerEvent) {
    if (!held) return;
    const target = event.target as Node | null;
    if (target && popoverEl?.contains(target)) return;
    closeHoldDescription();
  }

  function onDocScroll(event: Event) {
    if (!held) return;
    const target = event.target as Node | null;
    if (target && popoverEl?.contains(target)) return;
    closeHoldDescription();
  }
</script>

<svelte:window
  onkeydowncapture={onWindowKeydown}
  onresize={() => held && closeHoldDescription()}
  onblur={() => held && closeHoldDescription()}
/>
<svelte:document
  onpointerdowncapture={onDocPointerDown}
  onscrollcapture={onDocScroll}
/>

{#if held}
  <div
    bind:this={popoverEl}
    class="hold-desc-popover global-hold-desc glass-surface"
    role="status"
    style={popoverStyle(held)}
    use:liquidGlass={{ radius: 16, tier: "menu", chromatic: true }}
  >
    <div class="hold-desc-head">
      {#if held.title}
        <strong class="hold-desc-title">{held.title}</strong>
      {/if}
      <button
        type="button"
        class="hold-desc-close"
        aria-label="Закрыть описание"
        onclick={closeHoldDescription}
      >
        ×
      </button>
    </div>
    <p class="hold-desc-body">{held.text}</p>
  </div>
{/if}

<style>
  .global-hold-desc {
    position: fixed;
    z-index: var(--z-menu, 70);
    isolation: isolate;
    max-height: calc(100vh - 24px);
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 11px 13px;
    border-radius: var(--radius-md, 14px);
    color: var(--text);
    background: var(--glass-bg-elevated, var(--bg-raised));
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0 rgb(255 255 255 / 14%);
    animation: global-hold-in 150ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .hold-desc-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
  }

  .hold-desc-title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.3;
  }

  .hold-desc-close {
    width: 26px;
    height: 26px;
    padding: 0;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgb(255 255 255 / 14%);
    border-radius: 999px;
    background: rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    cursor: pointer;
  }

  .hold-desc-close:hover {
    background: rgb(255 255 255 / 16%);
    color: var(--text);
  }

  .hold-desc-body {
    margin: 0;
    font-size: var(--fs-sm);
    color: color-mix(in srgb, var(--text) 84%, var(--text-dim));
    line-height: 1.45;
  }

  :global(:root[data-theme="light"]) .global-hold-desc {
    box-shadow:
      0 12px 30px rgb(15 23 42 / 14%),
      inset 0 1px 0 rgb(255 255 255 / 70%);
  }

  :global(:root[data-theme="light"]) .hold-desc-close {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .hold-desc-close:hover {
    background: rgb(15 23 42 / 12%);
  }

  @keyframes global-hold-in {
    from {
      opacity: 0;
      transform: translateY(4px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .global-hold-desc {
      animation: none;
    }
  }
</style>
