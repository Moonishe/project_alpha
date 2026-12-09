<script lang="ts">
  import { onDestroy } from "svelte";
  import Icon from "./Icon.svelte";
  import {
    acceptKeyOffer,
    decryptInvisibleInk,
    decryptTimeCapsule,
    hasPeerKey,
    hasPendingKeyReply,
    isOwnKeyOffer,
    markKeyOfferReplySent,
    type P2pEnvelope,
  } from "./p2pCrypto";
  import { describeError } from "./ipc";

  let {
    slot,
    peerId,
    envelope,
    outgoing = false,
    onreplykey,
  }: {
    slot: string;
    peerId: number;
    envelope: P2pEnvelope;
    outgoing?: boolean;
    onreplykey?: (offerText: string) => void | Promise<void>;
  } = $props();

  let revealedText = $state<string | null>(null);
  let keyAccepted = $state(false);
  let busy = $state(false);
  let errMsg = $state("");
  let nowMs = $state(Date.now());
  let tickTimer: ReturnType<typeof setInterval> | null = null;

  const isOwnKey = $derived(
    envelope.kind === "key" && (outgoing || isOwnKeyOffer(slot, peerId, envelope.pubKey)),
  );
  const alreadyPaired = $derived(hasPeerKey(slot, peerId));
  let pendingReplyRetry = $state(false);
  const needsReplySend = $derived(
    envelope.kind === "key" &&
      !isOwnKey &&
      (pendingReplyRetry || hasPendingKeyReply(slot, peerId, envelope.pubKey)),
  );
  const remainingSec = $derived(
    envelope.kind === "capsule"
      ? Math.max(0, envelope.unlockAt - Math.floor(nowMs / 1000))
      : 0,
  );

  let envGen = 0;
  let alive = true;

  $effect(() => {
    void slot;
    void peerId;
    void envelope;
    envGen += 1;
    nowMs = Date.now();
    busy = false;
    revealedText = null;
    errMsg = "";
    keyAccepted = false;
    pendingReplyRetry = false;
  });

  $effect(() => {
    const kind = envelope.kind;
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (kind === "capsule" && envelope.unlockAt * 1000 > Date.now()) {
      tickTimer = setInterval(() => {
        const now = Date.now();
        nowMs = now;
        if (envelope.unlockAt * 1000 <= now && tickTimer !== null) {
          clearInterval(tickTimer);
          tickTimer = null;
        }
      }, 1000);
    }
    return () => {
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    };
  });

  onDestroy(() => {
    alive = false;
    envGen += 1;
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  });

  function formatRemaining(sec: number): string {
    if (sec <= 0) return "Готово к открытию";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h} ч ${m} мин`;
    if (m > 0) return `${m} мин ${s} с`;
    return `${s} с`;
  }

  async function handleAcceptKey() {
    if (envelope.kind !== "key" || busy) return;
    const gen = envGen;
    const reqSlot = slot;
    const reqPeerId = peerId;
    const reqPubKey = envelope.pubKey;
    busy = true;
    errMsg = "";
    try {
      const { replyOffer } = await acceptKeyOffer(reqSlot, reqPeerId, reqPubKey);
      if (!alive || gen !== envGen) return;
      if (replyOffer && onreplykey) {
        pendingReplyRetry = true;
        await onreplykey(replyOffer);
        if (!alive || gen !== envGen) return;
        markKeyOfferReplySent(reqSlot, reqPeerId, reqPubKey);
        pendingReplyRetry = false;
      } else if (!replyOffer) {
        pendingReplyRetry = false;
      }
      keyAccepted = true;
    } catch (err) {
      if (alive && gen === envGen) errMsg = describeError(err);
    } finally {
      if (alive && gen === envGen) busy = false;
    }
  }

  async function handleToggleInk() {
    if (envelope.kind !== "ink" || busy) return;
    if (revealedText !== null) {
      revealedText = null;
      return;
    }
    const gen = envGen;
    busy = true;
    errMsg = "";
    try {
      const decrypted = await decryptInvisibleInk(slot, peerId, envelope);
      if (alive && gen === envGen) revealedText = decrypted;
    } catch (err) {
      if (alive && gen === envGen) errMsg = describeError(err);
    } finally {
      if (alive && gen === envGen) busy = false;
    }
  }

  async function handleOpenCapsule() {
    if (envelope.kind !== "capsule" || busy) return;
    if (revealedText !== null) {
      revealedText = null;
      return;
    }
    const gen = envGen;
    busy = true;
    errMsg = "";
    try {
      const res = await decryptTimeCapsule(slot, peerId, envelope, Date.now());
      if (!alive || gen !== envGen) return;
      if (res.locked) {
        nowMs = Date.now();
      } else {
        revealedText = res.text;
      }
    } catch (err) {
      if (alive && gen === envGen) errMsg = describeError(err);
    } finally {
      if (gen === envGen) busy = false;
    }
  }
</script>

<div class="p2p-card" class:outgoing>
  {#if envelope.kind === "key"}
    <div class="p2p-head">
      <Icon name="shield" size={14} />
      <span>P2P-ключ обмена (ECDH P-256)</span>
    </div>
    {#if isOwnKey}
      <p class="p2p-note">
        {alreadyPaired ? "Ключ отправлен · пара активна" : "Ожидание ответного ключа собеседника"}
      </p>
    {:else if needsReplySend}
      <p class="p2p-note">Ключ собеседника принят, но ответный ключ ещё не отправлен</p>
      <button type="button" class="p2p-btn primary" onclick={handleAcceptKey} disabled={busy}>
        {busy ? "Отправка…" : "Повторить отправку ключа"}
      </button>
    {:else if keyAccepted || alreadyPaired}
      <p class="p2p-note">Общий P2P-ключ установлен</p>
      <button type="button" class="p2p-btn" onclick={handleAcceptKey} disabled={busy}>
        {busy ? "…" : "Обновить ключ"}
      </button>
    {:else}
      <p class="p2p-note">Примите ключ, чтобы читать «невидимые чернила» и капсулы времени</p>
      <button type="button" class="p2p-btn primary" onclick={handleAcceptKey} disabled={busy}>
        {busy ? "Обмен…" : "Принять ключ"}
      </button>
    {/if}
  {:else if envelope.kind === "ink"}
    <div class="p2p-head">
      <Icon name="eye" size={14} />
      <span>Невидимые чернила</span>
    </div>
    {#if revealedText !== null}
      <p class="p2p-plain">{revealedText}</p>
      <button type="button" class="p2p-btn" onclick={handleToggleInk}>Скрыть</button>
    {:else}
      <p class="p2p-note">Текст зашифрован локальным P2P-ключом</p>
      <button type="button" class="p2p-btn primary" onclick={handleToggleInk} disabled={busy}>
        {busy ? "…" : "Проявить"}
      </button>
    {/if}
  {:else}
    <div class="p2p-head">
      <Icon name="clock" size={14} />
      <span>Капсула времени</span>
    </div>
    {#if revealedText !== null}
      <p class="p2p-plain">{revealedText}</p>
      <button type="button" class="p2p-btn" onclick={handleOpenCapsule}>Скрыть</button>
    {:else if remainingSec > 0}
      <p class="p2p-note">Откроется через: {formatRemaining(remainingSec)}</p>
    {:else}
      <p class="p2p-note">Время вышло · можно открыть капсулу</p>
      <button type="button" class="p2p-btn primary" onclick={handleOpenCapsule} disabled={busy}>
        {busy ? "…" : "Открыть капсулу"}
      </button>
    {/if}
  {/if}
  {#if errMsg}
    <p class="p2p-err">{errMsg}</p>
  {/if}
</div>

<style>
  .p2p-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 4px 2px 4px 10px;
    border-radius: var(--radius-xs, 6px);
    border: none;
    border-left: 2.5px solid color-mix(in srgb, var(--accent) 68%, transparent);
    background: color-mix(in srgb, var(--accent) 6%, transparent);
    min-width: min(210px, 100%);
    max-width: 340px;
  }

  .p2p-card.outgoing {
    border-left-color: rgb(255 255 255 / 58%);
    background: rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .p2p-card.outgoing {
    border-left-color: rgb(7 28 48 / 55%);
    background: rgb(255 255 255 / 20%);
  }

  .p2p-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .p2p-note {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    opacity: 0.82;
    line-height: 1.35;
  }

  .p2p-plain {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.42;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .p2p-btn {
    align-self: flex-start;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, currentColor 24%, transparent);
    background: rgb(255 255 255 / 8%);
    color: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  .p2p-btn.primary {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .p2p-card.outgoing .p2p-btn.primary {
    background: color-mix(in srgb, currentColor 16%, transparent);
    border-color: color-mix(in srgb, currentColor 46%, transparent);
  }

  .p2p-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 16%);
  }

  .p2p-btn:active:not(:disabled) {
    transform: scale(0.96);
  }

  .p2p-btn:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  :global(:root[data-theme="light"]) .p2p-btn:not(.primary) {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .p2p-btn:hover:not(:disabled) {
    background: rgb(15 23 42 / 10%);
  }

  :global(:root[data-reduced-motion="true"]) .p2p-btn,
  :global(:root[data-reduced-motion="true"]) .p2p-btn:active:not(:disabled) {
    transition: none;
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .p2p-btn,
    .p2p-btn:active:not(:disabled) {
      transition: none;
      transform: none;
    }
  }

  .p2p-err {
    margin: 0;
    padding: 6px 8px;
    border: 1px solid var(--danger-border);
    border-radius: var(--radius-xs, 6px);
    background: var(--bg-raised);
    color: var(--danger);
    font-size: var(--fs-xs, calc(11.5px * var(--text-scale, var(--scale, 1))));
    overflow-wrap: anywhere;
  }
</style>
