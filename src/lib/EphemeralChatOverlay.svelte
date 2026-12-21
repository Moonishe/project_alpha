<script lang="ts">
  import Icon from "./Icon.svelte";
  import { blockedPeersFor } from "./moderation.svelte";
  import { acceptEphemeralEvent, ephemeralFor } from "./welcomeMessages.svelte";

  let { slot, peerId, topicId, hideBlocked }: { slot: string; peerId: number; topicId: number | null; hideBlocked: boolean } = $props();
  const messages = $derived.by(() => {
    const items = ephemeralFor(slot, peerId, topicId);
    if (!hideBlocked) return items;
    const blocked = blockedPeersFor(slot);
    return items.filter((item) => !blocked.has(item.senderId));
  });
</script>

{#if messages.length > 0}
  <div class="private-overlays" role="region" aria-label="Сообщения только для вас" aria-live="polite">
    {#each messages as message (message.id)}
      <article class="card glass-surface">
        <div class="head">
          <span>Только для вас</span>
          <button type="button" class="dismiss" aria-label="Скрыть сообщение" onclick={() =>
            acceptEphemeralEvent(slot, { type: "ephemeralMessagesDeleted", peerId, ids: [message.id] })}>
            <Icon name="close" size={14} />
          </button>
        </div>
        {#if message.text}<p>{message.text}</p>{/if}
        {#if message.hasMedia || message.hasRichContent}
          <span class="attachment">{message.hasMedia ? "Вложение" : "Форматированный текст"}</span>
        {/if}
      </article>
    {/each}
  </div>
{/if}

<style>
  .private-overlays {
    display: flex; flex-direction: column; align-items: flex-start; gap: 6px;
    max-height: min(26vh, 220px); overflow: auto; padding: 6px 12px; flex-shrink: 0;
  }
  .card { width: min(100%, 470px); border-radius: 12px; padding: 6px 10px 8px; overflow-wrap: anywhere; animation: ephem-card-in var(--dur-ui, 155ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards; }
  @keyframes ephem-card-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .card { animation-duration: 0s !important; }
  @media (prefers-reduced-motion: reduce) { .card { animation-duration: 0s !important; } }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; color: var(--text-dim); font-size: calc(12px * var(--text-scale, var(--scale, 1))); }
  .dismiss { border: 0; background: none; color: inherit; border-radius: 6px; cursor: pointer; display: grid; place-items: center; min-width: 24px; min-height: 24px; }
  .dismiss:hover { background: var(--bg-hover); }
  p { margin: 0; color: var(--text); white-space: pre-wrap; }
  .attachment { display: block; color: var(--text-dim); font-size: calc(12px * var(--text-scale, var(--scale, 1))); }
</style>
