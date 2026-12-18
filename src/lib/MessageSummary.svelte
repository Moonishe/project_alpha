<script lang="ts">
  import { untrack } from "svelte";
  import { api, describeError, type AiTextResult } from "./ipc";
  import RichText from "./RichText.svelte";
  import type { LinkOpenRequest } from "./linkGuard";
  let { slot, peerId, messageId, revision, requested = false, cache, onrequest, onhide, oncopy, onlink, onmention, onmentionid }: {
    slot: string; peerId: number; messageId: number; revision: string; requested?: boolean;
    onhide: () => void; oncopy: (text: string) => void;
    onlink: (request: string | LinkOpenRequest) => void; onmention: (name: string) => void; onmentionid: (id: number) => void;
    cache: { generation: number; values: Map<string, AiTextResult>; pending: Map<string, Promise<AiTextResult>> };
    onrequest: () => void;
  } = $props();
  let result = $state<AiTextResult | null>(null);
  let loading = $state(false);
  let error = $state("");
  let epoch = 0;
  const requestKey = () => JSON.stringify([slot, peerId, messageId, revision]);
  async function load() {
    if (loading) return;
    const request = ++epoch;
    const cacheGeneration = cache.generation;
    const key = requestKey();
    loading = true; error = "";
    const cached = cache.values.get(key);
    if (cached) { result = cached; loading = false; return; }
    let pending = cache.pending.get(key);
    if (!pending) {
      pending = api.summarizeMessage(peerId, messageId, slot);
      cache.pending.set(key, pending);
    }
    try {
      const value = await pending;
      if (cache.generation === cacheGeneration) {
        cache.values.delete(key);
        cache.values.set(key, value);
        while (cache.values.size > 64) cache.values.delete(cache.values.keys().next().value!);
        if (request === epoch) result = value;
      }
    }
    catch (err) { if (request === epoch) error = describeError(err); }
    finally {
      if (cache.pending.get(key) === pending) cache.pending.delete(key);
      if (request === epoch) loading = false;
    }
  }
  $effect(() => {
    const key = requestKey();
    const cached = cache.values.get(key) ?? null;
    epoch++; result = cached; loading = false; error = "";
    if (requested && !cached) untrack(() => { void load(); });
    return () => { epoch++; };
  });
  function requestSummary() { onrequest(); void load(); }
  function hide() { epoch++; cache.values.delete(requestKey()); result = null; error = ""; loading = false; onhide(); }
</script>
<div class="message-summary">
  {#if result}
    <div class="summary-heading"><strong>Краткий пересказ · Telegram</strong><button type="button" onclick={hide}>Скрыть</button></div>
    <div class="summary-text"><RichText text={result.text} entities={result.entities} {onlink} {onmention} {onmentionid} {slot} /></div>
    <button type="button" onclick={() => oncopy(result!.text)}>Копировать пересказ</button>
  {:else}
    <button type="button" disabled={loading} onclick={requestSummary}>{loading ? "Telegram готовит пересказ…" : "Кратко пересказать"}</button>
  {/if}
  {#if error}<span role="status">{error}</span>{/if}
</div>
<style>
  .message-summary { margin-block: 8px 2px; padding-block-start: 7px; border-block-start: 1px solid var(--border); font-size: 12px; }
  .summary-heading { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .summary-heading strong { font-size: 11px; color: var(--text-dim); font-weight: 500; }
  .summary-text { margin-block: 6px; font-size: var(--message-font-size, 14px); }
  button { font: inherit; color: var(--accent); background: transparent; border: 0; padding: 5px 2px; cursor: pointer; }
  button:disabled { color: var(--text-dim); cursor: default; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
  [role="status"] { display: block; color: var(--text-dim); overflow-wrap: anywhere; }
</style>
