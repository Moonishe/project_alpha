<script lang="ts">
  import { api, describeError, type LinkPreviewOptions, type WebPreview } from "./ipc";
  let { slot, options, onchange }: { slot: string; options: LinkPreviewOptions; onchange: (options: LinkPreviewOptions) => void } = $props();
  let preview = $state<WebPreview | null>(null);
  let loading = $state(false);
  let error = $state("");
  const previewUrl = $derived(options.url);
  const previewDisabled = $derived(options.disabled);
  const previewSlot = $derived(slot);
  const fallbackHost = $derived.by(() => {
    try { return new URL(options.url).hostname || options.url; }
    catch { return options.url; }
  });
  $effect(() => {
    const url = previewUrl;
    const account = previewSlot;
    preview = null;
    error = "";
    if (previewDisabled) { loading = false; return; }
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { loading = false; error = "Некорректная ссылка"; return; }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname || parsed.username || parsed.password) {
      loading = false;
      error = "Некорректная ссылка";
      return;
    }
    let live = true;
    loading = true;
    const timer = setTimeout(() => {
      void api.linkPreview(url, account).then((value) => {
        if (live) preview = value;
      }, (err) => { if (live) error = describeError(err); }).finally(() => { if (live) loading = false; });
    }, 400);
    return () => { live = false; clearTimeout(timer); };
  });
  function change(patch: Partial<LinkPreviewOptions>) { onchange({ ...options, ...patch }); }
</script>

<div class="link-preview-bar" aria-label="Превью ссылки">
  <div class="preview-copy" title={error || options.url}>
    <strong>{options.disabled ? "Превью скрыто" : preview?.title || preview?.site || fallbackHost}</strong>
    <span aria-live="polite">{error || (loading ? "Загрузка превью…" : preview?.description || options.url)}</span>
  </div>
  <div class="preview-controls">
    <button type="button" aria-pressed={options.disabled} onclick={() => change({ disabled: !options.disabled })}>{options.disabled ? "Показать" : "Скрыть"}</button>
    {#if !options.disabled}
      <button type="button" aria-pressed={options.aboveText} onclick={() => change({ aboveText: !options.aboveText })}>{options.aboveText ? "Над текстом" : "Под текстом"}</button>
      <select aria-label="Размер медиа в превью" value={options.mediaSize} onchange={(event) => change({ mediaSize: event.currentTarget.value })}>
        <option value="auto">Авто</option><option value="large">Крупное</option><option value="small">Компактное</option>
      </select>
    {/if}
  </div>
</div>

<style>
  .link-preview-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin: 0 8px 6px; padding: 8px 12px; border-inline-start: 3px solid var(--accent); border-radius: 10px; background: var(--bg-raised); color: var(--text); min-width: 0; animation: link-preview-in var(--dur-ui, 155ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards; }
  @keyframes link-preview-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .link-preview-bar { animation-duration: 0s !important; }
  @media (prefers-reduced-motion: reduce) { .link-preview-bar { animation-duration: 0s !important; } }
  .preview-copy { display: grid; flex: 1 1 140px; min-width: 0; gap: 2px; font-size: 12px; }
  .preview-copy strong, .preview-copy span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .preview-copy span { color: var(--text-dim); }
  .preview-controls { display: flex; flex-wrap: wrap; gap: 6px; }
  button, select { font: inherit; font-size: 11px; color: var(--text); background: var(--bg-input); border: 1px solid var(--border); border-radius: 7px; padding: 5px 7px; min-height: 30px; cursor: pointer; }
  button[aria-pressed="true"] { color: var(--accent); }
  button:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
