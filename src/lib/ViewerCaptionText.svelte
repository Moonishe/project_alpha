<script lang="ts">
  import { untrack } from "svelte";
  import { maskMessageSpoilers, type SpoilerMaskableText } from "./spoilerPreview";

  let { message, masked }: { message: SpoilerMaskableText & { id: number; peerId: number }; masked: boolean } = $props();
  const safe = $derived(maskMessageSpoilers(message));
  const key = $derived(JSON.stringify([message.peerId, message.id, message.text, safe]));
  let revealed = $state<string | null>(null);
  const showing = $derived(!masked && revealed === key);
  $effect(() => {
    void key;
    if (masked || untrack(() => revealed !== key)) revealed = null;
  });
</script>

{showing ? message.text : safe}{#if safe !== message.text}
  <button type="button" class="caption-reveal" disabled={masked} aria-pressed={showing}
    onclick={() => { if (!masked) revealed = showing ? null : key; }}>
    {showing ? "Скрыть спойлер" : "Показать спойлер"}
  </button>
{/if}

<style>
  .caption-reveal {
    display: block;
    margin-top: 6px;
    min-height: 28px;
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
