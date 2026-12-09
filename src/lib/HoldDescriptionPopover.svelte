<script lang="ts">
  import Icon from "./Icon.svelte";
  import { liquidGlass } from "./liquidGlass";
  import { closeHoldDescription, holdDescriptionState } from "./holdDescriptionState.svelte";
  import { computeHoldPopoverLayout, type HoldDescriptionPayload } from "./holdDescription";

  let {
    item,
    ondismiss,
  }: {
    item?: HoldDescriptionPayload | null;
    ondismiss?: () => void;
  } = $props();

  const isControlled = $derived(item !== undefined);
  const held = $derived(isControlled ? (item ?? null) : holdDescriptionState.current);

  let popoverEl = $state<HTMLDivElement>();
  let measuredW = $state(0);
  let measuredH = $state(0);

  function dismiss() {
    if (ondismiss) {
      ondismiss();
    } else {
      closeHoldDescription();
    }
  }

  $effect(() => {
    const el = popoverEl;
    const currentItem = held;
    measuredW = 0;
    measuredH = 0;
    if (!el || !currentItem) return;

    const syncSize = () => {
      if (el.offsetWidth > 0) measuredW = Math.ceil(el.offsetWidth);
      if (el.offsetHeight > 0) measuredH = Math.ceil(el.offsetHeight);
    };
    syncSize();

    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  });

  const layout = $derived.by(() => {
    if (!held) return null;
    const winW = typeof window !== "undefined" ? window.innerWidth : 1024;
    const winH = typeof window !== "undefined" ? window.innerHeight : 768;
    return computeHoldPopoverLayout(held, measuredW, measuredH, winW, winH);
  });

  function onWindowKeydown(event: KeyboardEvent) {
    if (!held || document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      dismiss();
    }
  }

  function onDocPointerDown(event: PointerEvent) {
    if (!held) return;
    const target = event.target as Node | null;
    if (target && popoverEl?.contains(target)) return;
    dismiss();
  }

  function onDocUserScroll(event: Event) {
    if (!held) return;
    const target = event.target as Node | null;
    if (target && popoverEl?.contains(target)) return;
    dismiss();
  }
</script>

<svelte:window
  onkeydowncapture={onWindowKeydown}
  onresize={() => held && dismiss()}
  onblur={() => held && dismiss()}
/>
<svelte:document
  onpointerdowncapture={onDocPointerDown}
  onwheelcapture={onDocUserScroll}
  ontouchmovecapture={onDocUserScroll}
/>

{#if held && layout}
  <div
    bind:this={popoverEl}
    class="hold-desc-popover global-hold-desc glass-surface"
    role="status"
    data-placement={layout.placement}
    style="left:{layout.left}px;top:{layout.top}px;max-width:{layout.maxW}px;max-height:{layout.maxH}px"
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
        onclick={dismiss}
      >
        <Icon name="close" size={14} tone="solid" />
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
    box-sizing: border-box;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 11px 13px;
    border-radius: var(--radius-md, 14px);
    color: var(--text);
    background-color: var(--glass-bg-elevated, var(--bg-raised));
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0 rgb(255 255 255 / 14%);
    animation: global-hold-in-below 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    animation-duration: calc(160ms * var(--anim-speed-scale, 1));
  }

  .global-hold-desc[data-placement="above"] {
    animation-name: global-hold-in-above;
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
    overflow-wrap: anywhere;
  }

  .hold-desc-close {
    width: 26px;
    height: 26px;
    margin-left: auto;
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
    overflow-wrap: anywhere;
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

  @keyframes global-hold-in-below {
    from {
      opacity: 0;
      transform: translate3d(0, -5px, 0) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  @keyframes global-hold-in-above {
    from {
      opacity: 0;
      transform: translate3d(0, 5px, 0) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"])) .global-hold-desc {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .global-hold-desc {
      animation: none;
    }
  }
</style>
