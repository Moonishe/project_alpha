<script lang="ts">
  import { onMount } from "svelte";

  let {
    title,
    text = "",
    checkbox = "",
    confirmLabel,
    onconfirm,
    oncancel,
  }: {
    title: string;
    text?: string;
    /** Label of an optional checkbox (checked by default). */
    checkbox?: string;
    confirmLabel: string;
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
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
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
    const outside = !box.contains(active);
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
  <button class="backdrop" aria-label="Отмена" onclick={cancel} disabled={busy}></button>
  <div class="box" role="alertdialog" aria-modal="true" aria-label={title} tabindex="-1" bind:this={box}>
    <h2>{title}</h2>
    {#if text}<p>{text}</p>{/if}
    {#if checkbox}
      <label class="check"><input type="checkbox" bind:checked disabled={busy} /> {checkbox}</label>
    {/if}
    <div class="actions">
      <button class="ghost" bind:this={cancelButton} onclick={cancel} disabled={busy}>Отмена</button>
      <button class="danger" onclick={confirm} disabled={busy} aria-busy={busy}>{confirmLabel}</button>
    </div>
  </div>
</div>

<style>
  .confirm {
    position: fixed;
    inset: 0;
    z-index: 35;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    border: none;
    border-radius: 0;
    background: rgb(0 0 0 / 45%);
  }

  .box {
    position: relative;
    width: min(400px, calc(100% - 32px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 22px;
    border-radius: 12px;
    background: var(--bg-raised);
    box-shadow: 0 10px 40px rgb(0 0 0 / 50%);
  }

  h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
  }

  p {
    margin: 0;
    color: var(--text-dim);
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

  @media (prefers-reduced-motion: reduce) {
    .box,
    button {
      animation: none;
      transition: none;
    }
  }
</style>
