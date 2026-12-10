<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import NetworkSettingsSection from "./NetworkSettingsSection.svelte";
  import { api, describeError, type AppSettings } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

  let {
    onclose,
    onupdated,
  }: {
    onclose: () => void;
    onupdated?: (next: AppSettings) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let loaded = $state<AppSettings | null>(null);
  let loadErr = $state("");
  let invoker: HTMLElement | null = null;

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    let alive = true;
    void api
      .getSettings()
      .then((res) => {
        if (alive && res && loaded === null) loaded = res;
      })
      .catch((err) => {
        if (alive) loadErr = describeError(err);
      });
    return () => {
      alive = false;
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    // Only intercept Escape/Tab when no higher overlay (confirm/lock/alertdialog/menu) sits above us.
    if (overlayAboveDrawerOpen(box)) return;
    if (document.querySelector('[role="alertdialog"][aria-modal="true"]')) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="net-backdrop" onclick={onclose} role="presentation"></div>
<div
  class="net-modal glass-panel-static"
  role="dialog"
  aria-modal="true"
  aria-labelledby="net-setup-title"
  tabindex="-1"
  bind:this={box}
  use:liquidGlass={{ radius: 22, tier: "panel" }}
>
  <div class="net-modal-head">
    <div class="net-modal-title-wrap">
      <span class="net-head-badge" aria-hidden="true">
        <Icon name="globe" size={18} />
      </span>
      <div class="net-modal-title-copy">
        <h2 id="net-setup-title">Сеть, прокси и WS-обход</h2>
        <p class="net-modal-sub">Выберите способ подключения к Telegram</p>
      </div>
    </div>
    <button
      type="button"
      class="net-close"
      aria-label="Закрыть"
      onclick={onclose}
      use:squish={{ scale: 0.92 }}
    >
      <Icon name="close" size={16} />
    </button>
  </div>
  <div class="net-modal-body">
    {#if loadErr}
      <p class="net-load-err" role="alert">{loadErr}</p>
    {/if}
    <NetworkSettingsSection
      privacy={loaded}
      onupdated={(next) => {
        loaded = next;
        onupdated?.(next);
      }}
    />
  </div>
</div>

<style>
  .net-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim, rgba(5, 10, 18, 0.52));
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    animation: net-backdrop-in calc(170ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease) both;
  }

  :global(:root[data-eco="true"]) .net-backdrop,
  :global(:root[data-hq="false"]) .net-backdrop {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  .net-modal {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: calc(var(--z-modal, 50) + 1);
    isolation: isolate;
    width: min(676px, calc(100vw - 28px));
    max-height: min(740px, calc(100vh - 36px));
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
    box-shadow: var(--glass-shadow);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    color: var(--text);
    animation: net-modal-in calc(var(--dur-modal, 220ms) * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes net-backdrop-in {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  @keyframes net-modal-in {
    from {
      opacity: 0;
      translate: 0 10px;
      scale: 0.964;
    }
    to {
      opacity: 1;
      translate: 0 0;
      scale: 1;
    }
  }

  .net-modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 14px;
    border-bottom: 1px solid var(--hairline);
    flex: none;
  }

  .net-modal-title-wrap {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }

  .net-head-badge {
    width: 36px;
    height: 36px;
    border-radius: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    background: var(--cat-cyan-bg, rgb(56 189 248 / 15%));
    color: var(--cat-cyan-fg, #7dd3fc);
    border: 1px solid color-mix(in srgb, var(--cat-cyan-fg, #7dd3fc) 22%, transparent);
  }

  .net-modal-title-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .net-modal-head h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.2;
  }

  .net-modal-sub {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.3;
  }

  .net-close {
    flex: none;
    width: 30px;
    height: 30px;
    padding: 0;
    border-radius: 50%;
    border: 1px solid color-mix(in srgb, var(--text) 12%, transparent);
    background: transparent;
    color: var(--text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition:
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      border-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      color var(--dur-ui, 155ms) var(--ease-ui, ease);
  }

  .net-close:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  }

  .net-modal-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 16px 20px 22px;
  }

  .net-load-err {
    margin: 0 0 10px;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  :global(:root[data-reduced-motion="true"]) .net-backdrop,
  :global(:root[data-reduced-motion="true"]) .net-modal {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
