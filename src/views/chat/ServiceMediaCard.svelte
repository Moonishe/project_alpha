<script lang="ts">
  import type { Message } from "../../lib/ipc";
  import Icon from "../../lib/Icon.svelte";
  import MessageImage from "../../lib/MessageImage.svelte";

  let { message, slot, deleted = false, ephemeral = false, onopen, onjump }: {
    message: Message;
    slot: string;
    deleted?: boolean;
    ephemeral?: boolean;
    onopen?: (src: string) => void;
    onjump?: (id: number) => void;
  } = $props();

  const action = $derived(message.service);
  const icon = $derived.by(() => {
    switch (action?.kind) {
      case "call": return action.video ? "video" : "phone";
      case "photo_changed": case "photo_removed": return "camera";
      case "gift": return "gift";
      case "pin": return "pin";
      case "boost": return "sparkle";
      case "topic_created": return "topic";
      case "join": return "users";
      case "leave": return "leave";
      default: return "info";
    }
  });
  const preview = $derived(
    !deleted && (action?.kind === "photo_changed" || action?.kind === "gift") &&
    message.imageW > 0 && message.imageH > 0,
  );
  const pinTarget = $derived(action?.kind === "pin" && !deleted && (message.replyToId ?? 0) > 0 ? message.replyToId! : 0);
</script>

<div class="service-card" class:rich={Boolean(action)} class:deleted data-service-kind={action?.kind ?? "generic"}>
  {#if action}
    <span class="service-icon" aria-hidden="true"><Icon name={icon} size={20} /></span>
  {/if}
  {#if preview}
    <div class="service-preview" class:photo={action?.kind === "photo_changed"}>
      <MessageImage {message} {slot} cover targetWidth={112} {onopen} />
    </div>
  {/if}
  {#if action?.kind === "gift" && action.title}
    <strong class="service-title">{action.title}</strong>
  {/if}
  <p class="service-text">
    {message.text || "Служебное сообщение"}
    {#if deleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><Icon name="delete" size={11} /></span>{/if}
    {#if ephemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}
  </p>
  {#if pinTarget && onjump}
    <button class="service-action" onclick={() => onjump?.(pinTarget)}>К сообщению</button>
  {/if}
</div>

<style>
  .service-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    width: fit-content;
    max-width: min(340px, 100%);
    margin: 8px auto;
    padding: 6px 12px;
    border-radius: 16px;
    background: var(--pill-bg);
    color: var(--text);
    text-align: center;
    overflow-wrap: anywhere;
  }
  .service-card.rich {
    padding: 12px 16px;
    border: 1px solid var(--border);
    background: var(--bg-raised);
  }
  .service-icon {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    flex-shrink: 0;
    border-radius: 50%;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-raised));
  }
  .service-preview { width: 112px; height: 112px; border-radius: 14px; overflow: hidden; }
  .service-preview.photo { border-radius: 50%; }
  .service-title { font-size: 14px; line-height: 1.35; }
  .service-text { margin: 0; font-size: 12px; line-height: 1.45; }
  .service-card.deleted { opacity: .65; }
  .deleted-chip { display: inline-flex; vertical-align: middle; margin-inline-start: 4px; color: var(--text-dim); }
  .ephemeral-chip { display: inline-block; margin-inline-start: 4px; color: var(--text-dim); font-size: 10px; }
  .service-action {
    min-height: 32px;
    padding: 5px 12px;
    border: 0;
    border-radius: 9px;
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-raised));
    color: var(--accent);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .service-action:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
