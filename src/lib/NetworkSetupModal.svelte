<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import NetworkSettingsSection from "./NetworkSettingsSection.svelte";
  import { api, describeError, type AppSettings } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";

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
        if (alive && res) loaded = res;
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
    <h2 id="net-setup-title">Сеть, прокси и WS-обход</h2>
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
    width: min(620px, calc(100vw - 28px));
    max-height: min(680px, calc(100vh - 36px));
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    color: var(--text);
  }

  .net-modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 18px 12px;
    border-bottom: 1px solid var(--hairline);
    flex: none;
  }

  .net-modal-head h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .net-close {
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
  }

  .net-close:hover {
    background: var(--bg-hover);
  }

  .net-modal-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 4px 18px 18px;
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

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
