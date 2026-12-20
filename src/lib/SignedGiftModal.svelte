<script lang="ts">
  import { invoke } from "@tauri-apps/api/core";
  import { onMount } from "svelte";
  import { accountJobIsCurrent, describeError, errorCode, startAccountJob } from "./ipc";
  import { showToast } from "./notify.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { squish } from "./liquidGlass";
  import Icon from "./Icon.svelte";

  function formatStars(raw: string): string {
    try {
      return BigInt(raw).toLocaleString("ru-RU");
    } catch {
      return raw;
    }
  }

  let { slot, recipientId, recipientName, onclose }: {
    slot: string;
    recipientId: number;
    recipientName: string;
    onclose: () => void;
  } = $props();

  type Quote = { token: string; slug: string; stars: string; expiresInSeconds: number };
  type BoundQuote = Quote & { slot: string; recipientId: number };
  let giftLink = $state("");
  let comment = $state("");
  let quote = $state<BoundQuote | null>(null);
  let expiresAt = 0;
  let busy = $state(false);
  let uncertain = $state(false);
  let error = $state("");
  let quoteStatus = $state("");
  let panel = $state<HTMLElement>();
  let field = $state<HTMLInputElement>();
  let changed = false;
  let ctxGen = 0;
  let visit: ReturnType<typeof startAccountJob>;
  let alertEl = $state<HTMLElement>();

  $effect(() => {
    if (error && alertEl) alertEl.scrollIntoView?.({ block: "nearest" });
  });

  function visitIsCurrent() {
    if (!changed && slot === visit.slot && accountJobIsCurrent(visit)) return true;
    quote = null;
    error = "Аккаунт изменился. Откройте подарок заново.";
    return false;
  }

  // Invalidate any quote or in-flight request whenever slot or recipientId changes
  // so a quote bound to recipient A can never be confirmed for recipient B.
  $effect(() => {
    visit = startAccountJob(slot);
    void recipientId;
    ctxGen += 1;
    giftLink = "";
    comment = "";
    quote = null;
    expiresAt = 0;
    busy = false;
    uncertain = false;
    error = "";
    quoteStatus = "";
  });

  const PRIORITY_OVERLAY_SELECTOR =
    ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!document.querySelector(PRIORITY_OVERLAY_SELECTOR)) field?.focus();
    return () => {
      changed = true;
      const active = document.activeElement;
      if (
        invoker?.isConnected &&
        (!active || active === document.body || panel?.contains(active)) &&
        !document.querySelector(PRIORITY_OVERLAY_SELECTOR)
      ) {
        invoker.focus();
      }
    };
  });

  async function getQuote(event: SubmitEvent) {
    event.preventDefault();
    if (busy || uncertain || quote || !giftLink.trim() || !visitIsCurrent()) return;
    const reqSlot = slot;
    const reqRecipientId = recipientId;
    const reqGen = ctxGen;
    const job = visit;
    busy = true;
    panel?.focus({ preventScroll: true });
    error = "";
    quoteStatus = "";
    try {
      const current = await invoke<Quote>("quote_signed_gift", {
        slot: reqSlot,
        recipientId: reqRecipientId,
        giftLink,
        comment,
      });
      if (changed || reqGen !== ctxGen || slot !== reqSlot || recipientId !== reqRecipientId || !accountJobIsCurrent(job)) return;
      expiresAt = Date.now() + current.expiresInSeconds * 1000;
      quote = { ...current, slot: reqSlot, recipientId: reqRecipientId };
      quoteStatus = `Цена подарка ${current.slug}: ${formatStars(current.stars)} ★. Доступна кнопка подтверждения оплаты.`;
    } catch (err) {
      if (!changed && reqGen === ctxGen && slot === reqSlot && recipientId === reqRecipientId && accountJobIsCurrent(job)) {
        error = describeError(err);
      }
    } finally {
      if (!changed && reqGen === ctxGen) busy = false;
    }
  }

  async function confirm() {
    if (busy || uncertain || !quote || !visitIsCurrent()) return;
    if (quote.slot !== slot || quote.recipientId !== recipientId) {
      quote = null;
      error = "Получатель изменился. Запросите цену заново.";
      return;
    }
    if (Date.now() >= expiresAt) {
      quote = null;
      error = "Цена устарела. Запросите её ещё раз.";
      return;
    }
    const reqSlot = slot;
    const reqRecipientId = recipientId;
    const reqGen = ctxGen;
    const reqToken = quote.token;
    const job = visit;
    busy = true;
    panel?.focus({ preventScroll: true });
    error = "";
    quoteStatus = "";
    try {
      await invoke("confirm_signed_gift", { slot: reqSlot, token: reqToken });
      if (!changed && reqGen === ctxGen && slot === reqSlot && recipientId === reqRecipientId && accountJobIsCurrent(job)) {
        showToast("Подарок отправлен", "ok");
        onclose();
      }
    } catch (err) {
      if (!changed && reqGen === ctxGen && slot === reqSlot && recipientId === reqRecipientId) {
        quote = null;
        if (accountJobIsCurrent(job)) {
          const code = errorCode(err);
          uncertain =
            code === "GIFT_PAYMENT_UNCERTAIN" ||
            code === "GIFT_PAYMENT_VERIFICATION" ||
            code === "GIFT_PAYMENT_VERIFICATION_NEEDED";
          error = describeError(err);
        }
      }
    } finally {
      if (!changed && reqGen === ctxGen) busy = false;
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (overlayAboveDrawerOpen(panel)) return;
    if (event.key === "Escape" && !event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!busy) onclose();
    } else if (event.key === "Tab") trapFocusInContainer(event, panel);
  }
</script>

<svelte:window onkeydowncapture={keydown} />
<div class="modal gift-checkout" role="dialog" aria-modal="true" aria-label="Подписанный подарок" tabindex="-1" bind:this={panel}>
  <button class="gift-backdrop" type="button" tabindex="-1" aria-label="Закрыть" disabled={busy} onclick={onclose}></button>
  <form class="glass-panel-static" onsubmit={getQuote}>
    <header>
      <h2>Подписанный подарок</h2>
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" disabled={busy} onclick={onclose}><Icon name="close" size={16} /></button>
    </header>
    <span class="recipient">Получатель · {sanitizeDisplayLabel(recipientName)}</span>
    {#if quote}
      <section class="price" aria-label="К оплате">
        <span>{quote.slug}</span>
        <strong>{formatStars(quote.stars)} ★</strong>
      </section>
      {#if comment}<p class="comment">{comment}</p>{/if}
      <footer>
        <button type="button" disabled={busy} use:squish={{ scale: 0.95 }} onclick={() => { quote = null; quoteStatus = ""; }}>Изменить</button>
        <button type="button" class="primary" disabled={busy} use:squish={{ scale: 0.95 }} onclick={() => void confirm()}>
          {busy ? "Оплата…" : `Подтвердить оплату ${formatStars(quote.stars)} ★`}
        </button>
      </footer>
    {:else}
      <label>
        Ссылка на подарок
        <input bind:this={field} bind:value={giftLink} maxlength="150" placeholder="https://t.me/nft/…" disabled={busy || uncertain} />
      </label>
      <label>
        Комментарий к подарку
        <textarea bind:value={comment} maxlength="128" rows="3" disabled={busy || uncertain}></textarea>
      </label>
      <footer><button type="submit" class="primary" disabled={busy || uncertain || !giftLink.trim()}>{busy ? "Запрашиваем…" : "Узнать цену"}</button></footer>
    {/if}
    {#if error}<span class="error" role="alert" bind:this={alertEl}>{error}</span>{/if}
    <span class="sr-only" role="status" aria-live="polite" aria-atomic="true">{quoteStatus}</span>
  </form>
</div>

<style>
  .gift-checkout { position: fixed; inset: 0; z-index: calc(var(--z-modal, 50) + 12); display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; padding: 14px; overflow-wrap: anywhere; }
  .gift-backdrop { position: absolute; inset: 0; border: 0; border-radius: 0; background: var(--scrim, rgb(0 0 0 / 46%)); animation: ui-backdrop-in calc(170ms * var(--anim-speed-scale, 1)) ease both; }
  form { position: relative; z-index: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; width: min(100%, 410px); max-height: 100%; overflow: auto; overscroll-behavior: contain; padding: 16px; border-radius: var(--radius-sheet, 20px); color: var(--text); animation: ui-dialog-in calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both; }
  header, footer, .price { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; }
  footer > button.primary:only-child { margin-inline-start: auto; }
  header { flex-wrap: nowrap; }
  header .sheet-close-btn { flex: none; }
  h2 { margin: 0; font-size: calc(16px * var(--text-scale, var(--scale, 1))); }
  .recipient { color: var(--text-dim); font-size: calc(13px * var(--text-scale, var(--scale, 1))); }
  label { display: grid; gap: 5px; }
  input, textarea { min-width: 0; padding: 7px 10px; color: inherit; background: var(--field-bg, var(--bg-input)); border: 1px solid var(--contour-edge); border-radius: var(--radius-control, 10px); box-shadow: var(--field-inset); transition: border-color 140ms ease; }
  input:focus-visible, textarea:focus-visible { outline: 2px solid var(--focus-ring, var(--accent)); outline-offset: 1px; border-color: var(--accent); }
  button:not(.sheet-close-btn):not(.gift-backdrop) { min-width: 0; padding: 7px 12px; color: inherit; background: var(--field-bg, transparent); border: 1px solid var(--contour-edge); border-radius: var(--radius-control, 10px); cursor: pointer; transition: background-color 140ms ease, filter 140ms ease, opacity 140ms ease, transform 110ms ease; }
  button:not(.sheet-close-btn):not(.gift-backdrop):not(.primary):hover:not(:disabled) { background: var(--bg-hover); }
  button:not(.sheet-close-btn):not(.gift-backdrop):active:not(:disabled) { transform: scale(0.97); }
  button:not(.sheet-close-btn):not(.gift-backdrop):disabled { opacity: 0.5; cursor: default; }
  button.primary:not(:disabled) { background: var(--accent); border-color: transparent; color: var(--accent-text, #111); font-weight: 600; }
  button.primary:hover:not(:disabled) { background: var(--accent); filter: brightness(1.06); }
  .comment { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .error { color: var(--danger, #f49898); }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  :global(:root[data-reduced-motion="true"]) .gift-checkout,
  :global(:root[data-reduced-motion="true"]) .gift-backdrop,
  :global(:root[data-reduced-motion="true"]) form {
    animation: none !important;
    transition: none !important;
  }
  :global(:root[data-reduced-motion="true"]) button:not(.sheet-close-btn):not(.gift-backdrop):active:not(:disabled) {
    transform: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .gift-checkout,
    .gift-backdrop,
    form {
      animation: none !important;
      transition: none !important;
    }
    button:not(.sheet-close-btn):not(.gift-backdrop):active:not(:disabled) {
      transform: none;
    }
  }
</style>
