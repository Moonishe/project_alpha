<script lang="ts">
  import { onMount, untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

  let {
    title,
    text = "",
    checkbox = "",
    checkboxChecked = true,
    checkedConfirmLabel = "",
    busyLabel = "",
    error = "",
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
    /** Label of an optional checkbox (checked by default for existing callers). */
    checkbox?: string;
    checkboxChecked?: boolean;
    /** A single confirm changes label with this explicit scope checkbox. */
    checkedConfirmLabel?: string;
    busyLabel?: string;
    error?: string;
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

  let checked = $state(untrack(() => checkboxChecked));
  $effect(() => { checked = checkboxChecked; });
  const scopeChoice = $derived(Boolean(checkbox && checkedConfirmLabel));
  let secondState = $state(false);
  $effect(() => {
    secondState = secondChecked;
  });
  const descriptionId = $props.id();
  let body = $state<HTMLDivElement>();
  let busy = $state(false);
  const actionLabel = $derived(busy && busyLabel ? busyLabel : scopeChoice && checked ? checkedConfirmLabel : confirmLabel);
  let box = $state<HTMLDivElement>();
  let cancelButton = $state<HTMLButtonElement>();
  let invoker: HTMLElement | null = null;

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!overlayAboveDrawerOpen(box?.parentElement)) cancelButton?.focus({ preventScroll: true });
    return () => {
      if (invoker?.isConnected && !invoker.closest("[inert], [hidden]") && !overlayAboveDrawerOpen(box?.parentElement)) {
        invoker.focus({ preventScroll: true });
      }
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

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const scroll = ["Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown"].includes(event.key);
    if (!scroll && event.key !== "Escape" && event.key !== "Tab") return;
    if (event.key === "Escape" && event.repeat) return;
    if (!box || overlayAboveDrawerOpen(box.parentElement)) return;
    if (scroll) {
      if (!body || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (event.target instanceof HTMLElement && event.target.closest("h2")) return;
      const max = body.scrollHeight - body.clientHeight;
      if (max <= 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const step = event.key.startsWith("Page") ? Math.max(30, body.clientHeight - 36) : 36;
      if (event.key === "Home") body.scrollTop = 0;
      else if (event.key === "End") body.scrollTop = max;
      else body.scrollTop += event.key.endsWith("Up") ? -step : step;
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="confirm">
  <button type="button" class="backdrop" onclick={cancel} disabled={busy} tabindex="-1" aria-hidden="true"></button>
  <div
    class="box glass-panel-static"
    class:scope-box={scopeChoice}
    role="alertdialog"
    aria-modal="true"
    aria-label={title}
    aria-describedby={text ? descriptionId : undefined}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "confirm", minWidth: 300, minHeight: 160 }}
  >
    <header class="confirm-head">
      <h2 {title}>{title}</h2>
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
    {#if text || (checkbox && !scopeChoice) || secondCheckbox || error}
      <div class="confirm-body" bind:this={body}>
        {#if text}<p id={descriptionId}>{text}</p>{/if}
        {#if checkbox && !scopeChoice}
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
        {#if error}<p class="confirm-error" role="alert">{error}</p>{/if}
      </div>
    {/if}
    {#if scopeChoice}
      <label class="check scope-check">
        <input type="checkbox" class="scope-input" bind:checked disabled={busy} />
        <span class="check-label">{checkbox}</span>
      </label>
    {/if}
    <div class="actions" class:scope-actions={scopeChoice}>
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
      >{actionLabel}</button>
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
    container: confirm / inline-size;
    overflow-wrap: anywhere;
    overscroll-behavior: contain;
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
    flex: none;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .box :is(input:not([type="checkbox"]):not([type="radio"]), button:not(.sheet-close-btn):not(.chip):not(.pill)) {
    border-radius: var(--radius-control, 12px);
  }

  .confirm-body {
    flex: 0 1 auto;
    min-height: min(44px, 12dvh);
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 12px;
    scroll-padding-block: 6px;
  }
  .confirm-body > * { flex: none; }
  h2 {
    margin: 0;
    min-width: 0;
    /* A peer or plugin name can take up the entire window at 200%. */
    max-height: min(4lh, 31dvh);
    overflow-y: auto;
    line-height: 1.22;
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

  .scope-box h2 {
    overflow: visible;
    max-height: none;
  }

  .scope-check {
    flex: none;
    justify-content: flex-start;
    min-height: 44px;
    line-height: 1.35;
  }

  .scope-input {
    width: 18px;
    height: 18px;
    accent-color: var(--danger);
    cursor: inherit;
  }

  .scope-check:has(:disabled) { cursor: default; }
  .confirm-error { color: var(--danger); }

  .check .os-switch {
    flex: none;
  }

  .check:has(:focus-visible) {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: -2px;
  }
  .actions {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .scope-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: stretch;
  }

  .scope-actions button {
    min-height: 44px;
  }

  @container confirm (max-width: 220px) {
    .scope-actions { grid-template-columns: minmax(0, 1fr); }
  }

  .actions button {
    min-width: 0;
    white-space: normal;
    overflow-wrap: anywhere;
    line-height: 1.22;
  }
  @container confirm (max-width: 23em) {
    h2 { font-size: var(--fs-md); }
    .confirm-body { gap: 8px; font-size: var(--fs-xs); }
    .actions button { font-size: var(--fs-xs); padding: 9px 10px; }
  }
  @media (max-height: 520px) {
    .box { padding: 14px; gap: 10px; }
  }
  @media (max-height: 380px) {
    .scope-box { padding: 10px; gap: 6px; }
    .scope-check { padding: 6px 10px; }
    .scope-actions { margin-top: 0; }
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

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .backdrop,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .box,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) button {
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
