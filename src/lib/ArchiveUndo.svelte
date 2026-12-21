<script lang="ts">
  import { onDestroy } from 'svelte';
  let {
    id,
    label,
    busy = false,
    actionLabel = "Отменить",
    dismissLabel = "Закрыть уведомление",
    onundo,
    ondismiss,
  }: {
    id?: string | number;
    label: string;
    busy?: boolean;
    actionLabel?: string;
    dismissLabel?: string;
    onundo: () => void;
    ondismiss: () => void;
  } = $props();
  const cardKey = $derived(id !== undefined ? String(id) : label);
  let remaining = 5000, started = Date.now();
  let hovered = false, focused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastCardKey: string | undefined;
  let wasBusy = false;
  function sync(reset = false) {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
      if (!reset) remaining = Math.max(0, remaining - (Date.now() - started));
    }
    if (reset) remaining = 5000;
    if (!hovered && !focused && !busy) {
      started = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        if (!busy) ondismiss();
      }, remaining);
    }
  }
  $effect(() => {
    const key = cardKey;
    const isBusy = busy;
    let reset = false;
    if (key !== lastCardKey) {
      lastCardKey = key;
      reset = true;
      wasBusy = isBusy;
    } else if (wasBusy && !isBusy) {
      // An undo attempt ended without dismissing (error/uncertain): give a fresh window to retry.
      reset = true;
      wasBusy = false;
    } else {
      wasBusy = isBusy;
    }
    sync(reset);
  });
  onDestroy(() => clearTimeout(timer));
</script>
<div class="archive-undo" role="status" aria-live="polite" onmouseenter={() => { hovered = true; sync(); }} onmouseleave={() => { hovered = false; sync(); }} onfocusin={() => { focused = true; sync(); }} onfocusout={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) { focused = false; sync(); } }}>
  <span>{label}</span><button type="button" disabled={busy} aria-busy={busy} onclick={onundo}>{busy ? "Отменяем…" : actionLabel}</button><button type="button" aria-label={dismissLabel} disabled={busy} onclick={ondismiss}>×</button>
</div>
<style>
  .archive-undo { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: var(--z-toast, 80); display: flex; align-items: center; gap: 12px; max-width: calc(100vw - 32px); padding: 12px 16px; border: 1px solid var(--border); border-radius: 16px; background: var(--bg-raised); color: var(--text); box-shadow: var(--glass-shadow); animation: archive-undo-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards; }
  @keyframes archive-undo-in { from { opacity: 0; transform: translate(-50%, 8px); } to { opacity: 1; transform: translate(-50%, 0); } }
  span { overflow-wrap: anywhere; } button { color: var(--accent); background: transparent; border: 0; cursor: pointer; min-height: 32px; } button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .archive-undo { animation-duration: 0s !important; }
  @media (prefers-reduced-motion: reduce) { .archive-undo { animation-duration: 0s !important; } }
  @media (forced-colors: active) {
    .archive-undo { border: 2px solid CanvasText; background: Canvas; color: CanvasText; box-shadow: none; forced-color-adjust: auto; }
    button { color: ButtonText; border: 1px solid ButtonText; }
    button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
  }
</style>
