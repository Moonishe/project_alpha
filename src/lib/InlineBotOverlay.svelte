<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api, describeError, type InlineBotPage, type InlineBotResult } from "./ipc";
  import { overlayAboveDrawerOpen } from "./overlay";
  import { PanelPlayerPool } from "./panelPlayerPool.svelte";
  import { inlineBotSuggestions, parseInlineBotQuery, rememberInlineBot } from "./inlineBotQuery";
  import InlineBotTile from "./InlineBotTile.svelte";

  let { text, slot, peerId, disabled = false, onreplace, onselect, onopenchat, onopenwebview }: {
    text: string; slot: string; peerId: number; disabled?: boolean;
    onreplace: (value: string) => void;
    onselect: (queryId: string, result: InlineBotResult, username: string) => Promise<void>;
    onopenchat: (id: number) => void; onopenwebview: (url: string) => void;
  } = $props();
  type Entry = { queryId: string; result: InlineBotResult };
  // Bounds empty-page cursor chains from inline bots even when every offset is unique.
  const MAX_RESULT_PAGES = 32;
  const requestKey = `inline-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  let sequence = 0, live = true, requested = false;
  let root = $state<HTMLElement>(), scroller = $state<HTMLDivElement>();
  let pool = $state.raw<PanelPlayerPool | null>(null);
  let entries = $state.raw<Entry[]>([]);
  let page = $state.raw<InlineBotPage | null>(null);
  let selected = $state(0), loading = $state(false), choosing = $state(false), error = $state("");
  let dismissed = $state<string | null>(null);
  let loadedOffsets = new Set<string>();
  const parsed = $derived(parseInlineBotQuery(text));
  const open = $derived(!disabled && parsed !== null && dismissed !== text);
  const suggestions = $derived(parsed?.query === null ? inlineBotSuggestions(slot, parsed.username) : []);
  const busy = $derived(loading || choosing);

  function cancel(account: string): void { if (requested) { requested = false; void api.cancelInlineBotQuery(account, requestKey, ++sequence).catch(() => {}); } }
  function dismiss(): void { dismissed = text; cancel(slot); pool?.close(); }
  async function load(offset = ""): Promise<void> {
    const parsedNow = parsed;
    if (!open || parsedNow?.query == null || loading || loadedOffsets.has(offset)) return;
    const account = slot, peer = peerId, expected = text, serial = ++sequence;
    loading = true; requested = true; error = "";
    try {
      const next = await api.queryInlineBot(account, parsedNow.username, peer, parsedNow.query, offset, requestKey, serial);
      if (!live || serial !== sequence || account !== slot || peer !== peerId || expected !== text || !open) return;
      loadedOffsets.add(offset);
      const existing = offset ? entries : [];
      const seen = new Set(existing.map(e => e.result.id));
      entries = [...existing, ...next.results.filter(result => !seen.has(result.id)).map(result => ({ queryId: next.queryId, result }))].slice(0, 300);
      const nextOffset = next.nextOffset;
      const cursorLoop = nextOffset !== null && loadedOffsets.has(nextOffset);
      const pageLimitReached = loadedOffsets.size >= MAX_RESULT_PAGES;
      page = cursorLoop || pageLimitReached ? { ...next, nextOffset: null } : next;
      rememberInlineBot(account, parsedNow.username);
    } catch (cause) {
      if (live && serial === sequence && expected === text) error = describeError(cause);
    } finally { if (live && serial === sequence) { loading = false; requested = false; } }
  }
  $effect(() => {
    const account = slot, peer = peerId, value = text, enabled = open, query = parsed?.query;
    void peer; void value;
    entries = []; page = null; selected = 0; error = ""; loading = false; loadedOffsets = new Set();
    if (!enabled || query == null) return;
    const timer = setTimeout(() => { void load(); }, 220);
    return () => { clearTimeout(timer); cancel(account); };
  });
  $effect(() => {
    if (!open || !scroller) return;
    const players = new PanelPlayerPool(slot, { root: scroller });
    pool = players;
    return () => { players.dispose(); if (pool === players) pool = null; };
  });
  async function choose(index: number): Promise<void> {
    if (busy || !open) return;
    if (parsed?.query === null) { const name = suggestions[index]; if (name) onreplace(`@${name} `); return; }
    const entry = entries[index], username = parsed?.username;
    if (!entry || !username) return;
    const account = slot, peer = peerId, expected = text;
    choosing = true;
    try { await onselect(entry.queryId, entry.result, username); if (live && slot === account && peerId === peer && text === expected) dismiss(); }
    catch (cause) { if (live && slot === account && peerId === peer && text === expected) error = describeError(cause); }
    finally { if (live) choosing = false; }
  }
  async function switchPm(): Promise<void> {
    const action = page?.switchPm, username = parsed?.username, account = slot, peer = peerId, expected = text;
    if (!action || !username || choosing) return;
    choosing = true;
    try { const id = await api.startInlineBot(account, username, action.value); if (live && slot === account && peerId === peer && text === expected && open) { dismiss(); onopenchat(id); } }
    catch (cause) { if (live && slot === account && peerId === peer && text === expected && open) error = describeError(cause); }
    finally { if (live) choosing = false; }
  }
  export function handleKey(event: KeyboardEvent): boolean {
    if (!open || event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === "Escape") { if (overlayAboveDrawerOpen(root)) return false; event.preventDefault(); event.stopPropagation(); dismiss(); return true; }
    if (event.key === "Enter" && event.shiftKey) return false;
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Enter"].includes(event.key)) return false;
    if (!page?.gallery && ["ArrowLeft", "ArrowRight"].includes(event.key)) return false;
    const count = parsed?.query === null ? suggestions.length : entries.length;
    if (!count) return false;
    if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); void choose(selected); return true; }
    const columns = page?.gallery ? Math.max(1, Math.floor((scroller?.clientWidth || 360) / 110)) : 1;
    const delta = event.key === "ArrowUp" ? -columns : event.key === "ArrowDown" ? columns : event.key === "ArrowLeft" ? -1 : 1;
    selected = ((selected + delta) % count + count) % count;
    event.preventDefault(); event.stopPropagation();
    void tick().then(() => root?.querySelectorAll<HTMLButtonElement>("[data-inline-item]")[selected]?.scrollIntoView?.({ block: "nearest" }));
    return true;
  }
  function scroll(): void { if (page?.nextOffset && entries.length < 300 && scroller && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 120) void load(page.nextOffset); }
  onDestroy(() => { live = false; cancel(slot); pool?.dispose(); });
</script>

{#if open}
  <div bind:this={root} role="dialog" aria-modal="false" tabindex="-1" class="inline-bot-overlay" aria-label="Результаты inline-бота" onkeydown={handleKey}>
    <header><strong>{parsed?.username ? `@${parsed.username}` : "Inline-боты"}</strong><span>{parsed?.query === null ? "Выберите бота" : "↑ ↓ — выбрать · Enter — отправить"}</span><button type="button" class="inline-close ui-hit-target" aria-label="Закрыть inline-поиск" onclick={dismiss}>×</button></header>
    {#if page?.switchPm}<button class="inline-switch ui-hit-target" type="button" disabled={choosing} onclick={() => void switchPm()}>{page.switchPm.text}</button>{/if}
    {#if page?.switchWebview}<button class="inline-switch ui-hit-target" type="button" onclick={() => { const url = page?.switchWebview?.value; if (url && /^https:\/\//i.test(url)) { dismiss(); onopenwebview(url); } }}>{page.switchWebview.text}</button>{/if}
    <div bind:this={scroller} class="inline-results" class:gallery={page?.gallery} onscroll={scroll} aria-busy={busy}>
      {#if parsed?.query === null}
        {#each suggestions as name, index (name)}<button data-inline-item type="button" class:selected={selected === index} onfocus={() => selected = index} onclick={() => void choose(index)}>@{name}<span>Поиск и отправка в этом чате</span></button>{/each}
        {#if !suggestions.length}<p class="inline-status">Введите имя бота и пробел</p>{/if}
      {:else}
        {#each entries as entry, index (`${entry.queryId}:${entry.result.id}`)}<div data-inline-item><InlineBotTile {slot} {peerId} queryId={entry.queryId} result={entry.result} {pool} selected={selected === index} gallery={page?.gallery} disabled={choosing} onfocus={() => selected = index} onclick={() => void choose(index)} /></div>{/each}
      {/if}
    </div>
    {#if error}<p class="inline-status" role="alert">{error}</p><button type="button" class="inline-switch ui-hit-target" onclick={() => void load(page?.nextOffset ?? "")}>Повторить</button>
    {:else if loading}<p class="inline-status" role="status">Поиск…</p>
    {:else if parsed?.query !== null && page && !entries.length}<p class="inline-status" role="status">Ничего не найдено</p>{/if}
    {#if page?.nextOffset && entries.length < 300}<button class="inline-switch ui-hit-target" type="button" disabled={busy} onclick={() => void load(page!.nextOffset!)}>Показать ещё</button>{/if}
  </div>
{/if}

<style>
  .inline-bot-overlay { position: relative; z-index: var(--z-picker, 40); width: 100%; max-height: min(430px, 52vh); overflow: hidden; display: flex; flex-direction: column; margin-bottom: 8px; border: 1px solid var(--border); border-radius: 14px; color: var(--text); background: var(--bg-raised); box-shadow: var(--glass-shadow); animation: inline-bot-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards; }
  @keyframes inline-bot-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .inline-bot-overlay { animation-duration: 0s !important; }
  @media (prefers-reduced-motion: reduce) { .inline-bot-overlay { animation-duration: 0s !important; } }
  header { display: flex; align-items: center; gap: 10px; min-height: 38px; padding: 6px 12px; border-bottom: 1px solid var(--border); }
  header strong { font-size: 13px; } header > span { margin-left: auto; color: var(--text-dim); font-size: 11px; }
  .inline-close { width: 28px; height: 28px; color: var(--text-dim); font-size: 22px; background: transparent; border: 0; cursor: pointer; }
  .inline-results { min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 5px; }
  .inline-results.gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 100px), 1fr)); gap: 3px; }
  .inline-results > button { display: flex; align-items: center; gap: 12px; width: 100%; min-height: 42px; padding: 8px 11px; border: 1px solid transparent; border-radius: 8px; color: var(--text); background: transparent; text-align: left; cursor: pointer; }
  .inline-results > button > span { color: var(--text-dim); font-size: 12px; }
  .inline-results > button:hover, .inline-results > button.selected { background: var(--bg-hover); border-color: var(--accent); }
  .inline-switch { padding: 9px 12px; color: var(--accent); background: transparent; border: 0; border-top: 1px solid var(--border); font-size: 12px; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .inline-status { margin: 0; padding: 11px 14px; color: var(--text-dim); font-size: 12px; }
  @media (max-width: 500px) { header > span { display: none; } .inline-close { margin-left: auto; } .inline-results > button { flex-wrap: wrap; gap: 4px 12px; } }
</style>
