<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { liquidGlass, squish } from "./liquidGlass";

  let {
    title,
    text = "",
    checkbox = "",
    confirmLabel,
    tone = "danger",
    onconfirm,
    oncancel,
  }: {
    title: string;
    text?: string;
    /** Label of an optional checkbox (checked by default). */
    checkbox?: string;
    confirmLabel: string;
    tone?: "danger" | "primary";
    onconfirm: (checked: boolean) => void | Promise<void>;
    oncancel: () => void;
  } = $props();

  let checked = $state(true);
  let busy = $state(false);
  let box = $state<HTMLDivElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let invoker: HTMLElement | null = null;

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelButton?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function cancel() {
    if (!busy) oncancel();
  }

  function confirm() {
    if (busy) return;
    busy = true;
    try {
      const result = onconfirm(checked);
      if (result && typeof result.then === "function") {
        // Rejections belong to the caller's operation handling; the dialog
        // must still become actionable again instead of staying latched busy.
        void Promise.resolve(result).then(
          () => (busy = false),
          () => (busy = false),
        );
      } else {
        busy = false;
      }
    } catch (error) {
      busy = false;
      throw error;
    }
  }

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === box || !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="confirm">
  <button type="button" class="backdrop" onclick={cancel} disabled={busy} tabindex="-1" aria-hidden="true"></button>
  <div
    class="box glass-panel"
    role="alertdialog"
    aria-modal="true"
    aria-label={title}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "confirm", minWidth: 300, minHeight: 160 }}
    use:liquidGlass={{ radius: 22, tier: "panel" }}
  >
    <header class="confirm-head">
      <h2>{title}</h2>
      <button
        type="button"
        class="close-btn"
        aria-label="Закрыть"
        tabindex="-1"
        disabled={busy}
        onclick={cancel}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    {#if text}<p>{text}</p>{/if}
    {#if checkbox}
      <label class="check"><input type="checkbox" bind:checked disabled={busy} /> {checkbox}</label>
    {/if}
    <div class="actions">
      <button
        type="button"
        class="ghost"
        bind:this={cancelButton}
        onclick={cancel}
        disabled={busy}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >Отмена</button>
      <button
        type="button"
        class={tone === "primary" ? "primary" : "danger"}
        onclick={confirm}
        disabled={busy}
        aria-busy={busy}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >{confirmLabel}</button>
    </div>
  </div>
</div>

<style>
  .confirm {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    cursor: default;
    animation: confirm-backdrop-in 170ms ease both;
  }

  .box {
    position: relative;
    width: min(400px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 22px 24px;
    border-radius: var(--radius-sheet, 22px);
    animation: confirm-box-in 210ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes confirm-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes confirm-box-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.97);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .confirm-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .close-btn:hover:not(:disabled) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 10%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 76%, rgb(16 21 30 / 68%));
    border-color: rgb(255 255 255 / 16%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .close-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 86%);
    border-color: rgb(15 23 42 / 14%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 95%), 0 2px 6px rgb(15 23 42 / 8%);
    color: var(--text);
  }

  .box :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.close-btn):not(.chip):not(.pill)) {
    border-radius: var(--radius-control, 12px);
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  p {
    margin: 0;
    color: var(--text-dim);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
  }

  .check input {
    width: auto;
    padding: 0;
    margin: 0;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  .primary {
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 26%),
      0 2px 10px color-mix(in srgb, var(--accent) 26%, transparent);
    color: var(--accent-text);
  }

  @media (prefers-reduced-motion: reduce) {
    .box,
    button {
      animation: none;
      transition: none;
    }
  }
</style>
