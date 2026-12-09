<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";

  let {
    title,
    text = "",
    checkbox = "",
    secondCheckbox = "",
    secondChecked = false,
    confirmLabel,
    secondaryConfirmLabel = "",
    tone = "danger",
    onconfirm,
    onsecondaryconfirm = undefined,
    oncancel,
  }: {
    title: string;
    text?: string;
    /** Label of an optional checkbox (checked by default). */
    checkbox?: string;
    /** Label of an optional secondary checkbox. */
    secondCheckbox?: string;
    /** Initial state for the secondary checkbox. */
    secondChecked?: boolean;
    confirmLabel: string;
    /** Optional secondary confirm button (e.g. «Удалить у себя» alongside «Удалить у всех»). */
    secondaryConfirmLabel?: string;
    tone?: "danger" | "primary";
    onconfirm: (checked: boolean, secondChecked: boolean) => void | Promise<void>;
    onsecondaryconfirm?: (checked: boolean, secondChecked: boolean) => void | Promise<void>;
    oncancel: () => void;
  } = $props();

  let checked = $state(true);
  let secondState = $state(false);
  $effect(() => {
    secondState = secondChecked;
  });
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

  function runAction(handler: (c: boolean, s: boolean) => void | Promise<void>) {
    if (busy) return;
    busy = true;
    try {
      const result = handler(checked, secondState);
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

  function confirm() {
    runAction(onconfirm);
  }

  function secondaryConfirm() {
    if (onsecondaryconfirm) runAction(onsecondaryconfirm);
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
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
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
    class="box glass-panel-static"
    role="alertdialog"
    aria-modal="true"
    aria-label={title}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "confirm", minWidth: 300, minHeight: 160 }}
  >
    <header class="confirm-head">
      <h2>{title}</h2>
      <button
        type="button"
        class="sheet-close-btn"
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
      <label class="check">
        <span class="check-label">{checkbox}</span>
        <input type="checkbox" class="sr-only-input" bind:checked disabled={busy} />
        <span class="os-switch compact" class:on={checked} aria-hidden="true"></span>
      </label>
    {/if}
    {#if secondCheckbox}
      <label class="check">
        <span class="check-label">{secondCheckbox}</span>
        <input type="checkbox" class="sr-only-input" bind:checked={secondState} disabled={busy} />
        <span class="os-switch compact" class:on={secondState} aria-hidden="true"></span>
      </label>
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
      {#if secondaryConfirmLabel && onsecondaryconfirm}
        <button
          type="button"
          class="secondary-action"
          onclick={secondaryConfirm}
          disabled={busy}
          aria-busy={busy}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >{secondaryConfirmLabel}</button>
      {/if}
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
    z-index: var(--z-confirm, 79);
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
    gap: 12px;
    padding: 20px;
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

  .box :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.sheet-close-btn):not(.chip):not(.pill)) {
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
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .check-label {
    flex: 1;
    min-width: 0;
  }

  .check .os-switch {
    flex: none;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .secondary-action {
    border: 1px solid color-mix(in srgb, var(--danger) 36%, var(--contour-edge));
    background: color-mix(in srgb, var(--danger) 12%, var(--bg-input));
    color: var(--text);
  }

  .secondary-action:hover {
    background: color-mix(in srgb, var(--danger) 20%, var(--bg-input));
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  .primary {
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 12%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%);
    color: var(--accent-text);
  }

  :global(:root[data-reduced-motion="true"]) .backdrop,
  :global(:root[data-reduced-motion="true"]) .box,
  :global(:root[data-reduced-motion="true"]) button {
    animation: none;
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .box,
    button {
      animation: none;
      transition: none;
    }
  }
</style>
