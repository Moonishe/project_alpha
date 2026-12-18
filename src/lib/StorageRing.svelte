<script lang="ts">
  import { formatFileSize, type CacheBreakdown, type CacheCategory } from "./ipc";

  let { bytes, breakdown = null, failed = false, disabled = false, onclear }: {
    bytes: number | null;
    breakdown?: CacheBreakdown | null;
    failed?: boolean;
    disabled?: boolean;
    onclear?: (categories: CacheCategory[]) => Promise<void>;
  } = $props();

  const titleId = $props.id();
  const categories = [
    { key: "photosBytes", label: "Фото", tone: "blue", locked: false },
    { key: "videosBytes", label: "Видео", tone: "violet", locked: false },
    { key: "audioBytes", label: "Аудио", tone: "cyan", locked: false },
    { key: "stickersBytes", label: "Стикеры и GIF", tone: "emerald", locked: false },
    { key: "documentsBytes", label: "Документы и прочее", tone: "amber", locked: false },
    { key: "avatarsBytes", label: "Аватары", tone: "indigo", locked: false },
    { key: "dbBytes", label: "База сообщений", tone: "slate", locked: true },
    { key: "antiDeleteBytes", label: "Сохранённые удалённые медиа", tone: "rose", locked: true },
  ] as const;
  type CategoryKey = typeof categories[number]["key"];
  const clearable: Partial<Record<CategoryKey, CacheCategory>> = {
    photosBytes: "photos", videosBytes: "videos", audioBytes: "audio",
    stickersBytes: "stickers", documentsBytes: "documents", avatarsBytes: "avatars",
  };
  const nonnegative = (value: number | null | undefined) => Number.isFinite(value) ? Math.max(0, value ?? 0) : 0;
  let selected = $state<CategoryKey | null>(null);
  let preview = $state<CategoryKey | null>(null);
  let clearing = $state(false);
  let clearError = $state("");
  const segments = $derived.by(() => {
    const total = categories.reduce((sum, category) => sum + nonnegative(breakdown?.[category.key]), 0);
    let offset = 0;
    return categories.map((category) => {
      const value = nonnegative(breakdown?.[category.key]);
      const percent = total > 0 ? value / total * 100 : 0;
      const segment = { ...category, value, percent, offset };
      offset += percent;
      return segment;
    });
  });
  const total = $derived(breakdown ? segments.reduce((sum, segment) => sum + segment.value, 0) : nonnegative(bytes));
  const active = $derived(segments.find((segment) => segment.key === (preview ?? selected)));
  const selection = $derived(segments.find((segment) => segment.key === selected));
  const selectedCategory = $derived(selected ? clearable[selected] : undefined);
  const loading = $derived(!breakdown && bytes === null && !failed);
  const centerValue = $derived(loading ? "Считаем…" : formatFileSize(active?.value ?? total));
  const percentLabel = (value: number) => `${value > 0 && value < 0.1 ? "< 0,1" : value.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;

  async function clearSelection() {
    if (!onclear || !selectedCategory || !selection?.value || clearing || disabled) return;
    clearing = true;
    clearError = "";
    try { await onclear([selectedCategory]); }
    catch { clearError = "Не удалось очистить категорию. Попробуйте ещё раз."; }
    finally { clearing = false; }
  }
</script>

<section class="storage-ring" aria-labelledby={titleId}>
  <div class="ring-summary">
    <h3 id={titleId}>Память на диске</h3>
    <div class="ring-wrap">
      <svg class="ring" viewBox="0 0 128 128" role="img" aria-label={`Память на диске: ${centerValue}${active ? `, ${active.label}, ${percentLabel(active.percent)}` : ""}`}>
        <circle class="ring-track" cx="64" cy="64" r="53" />
        {#if breakdown}
          {#each segments.filter((segment) => segment.value > 0) as segment (segment.key)}
            <circle class="ring-segment tone-{segment.tone}" class:dimmed={active && active.key !== segment.key}
              cx="64" cy="64" r="53" pathLength="100"
              data-category={segment.key}
              role="presentation"
              onmouseenter={() => preview = segment.key} onmouseleave={() => preview = null}
              stroke-dasharray={`${segment.percent} ${100 - segment.percent}`}
              stroke-dashoffset={-segment.offset} />
          {/each}
        {:else if total > 0}
          <circle class="ring-segment tone-blue" cx="64" cy="64" r="53" />
        {/if}
      </svg>
      <div class="ring-center" aria-hidden="true">
        <strong>{centerValue}</strong>
        <span>{active ? percentLabel(active.percent) : breakdown ? "всего" : "кэш медиа"}</span>
      </div>
    </div>
    {#if active}
      <p class="selection-note">{active.label}{active.locked ? " · защищено" : ""}</p>
    {/if}
  </div>
  <div class="ring-details">
    {#if breakdown}
      <div class="ring-legend" aria-label="Категории памяти">
        {#each segments as segment (segment.key)}
          <button type="button" class="legend-item" class:selected={selected === segment.key}
            aria-pressed={selected === segment.key}
            disabled={clearing || disabled}
            aria-label={`${segment.label}: ${formatFileSize(segment.value)}, ${percentLabel(segment.percent)}${segment.locked ? ", защищено от очистки" : ""}`}
            onmouseenter={() => preview = segment.key} onmouseleave={() => preview = null}
            onfocus={() => preview = segment.key} onblur={() => preview = null}
            onclick={() => { selected = selected === segment.key ? null : segment.key; clearError = ""; }}>
            <span class="legend-dot tone-{segment.tone}" aria-hidden="true"></span>
            <span class="legend-label">{segment.label}{#if segment.locked}<span class="protected"> · защищено</span>{/if}</span>
            <span class="legend-size">{formatFileSize(segment.value)}</span>
          </button>
        {/each}
      </div>
      {#if onclear}
        <button class="clear-category" type="button" onclick={clearSelection}
          disabled={disabled || clearing || !selectedCategory || !selection?.value}>
          {clearing ? "Очищаем…" : selectedCategory && selection ? `Очистить: ${selection.label}` : selection?.locked ? "Категория защищена" : "Выберите категорию для очистки"}
        </button>
        {#if clearError}<p class="clear-error" role="alert">{clearError}</p>{/if}
      {/if}
      <p class="ring-note">База сообщений и сохранённые удалённые медиа защищены от очистки. Общие миниатюры локальных файлов в диаграмму аккаунта не входят.</p>
    {:else}
      <p class="ring-note" role="status">{failed ? "Не удалось получить разбивку. Показан доступный размер кэша медиа." : "Считаем фото, видео, аудио и остальные файлы…"}</p>
    {/if}
  </div>
</section>

<style>
  .storage-ring { display: flex; align-items: center; gap: 20px; min-width: 0; padding: 16px; border: 1px solid var(--border); border-radius: 16px; background: var(--bg-raised); }
  .ring-summary { flex: 0 0 144px; min-width: 0; text-align: center; }
  h3 { margin: 0 0 10px; color: var(--text); font-size: 13px; font-weight: 650; }
  .ring-wrap { position: relative; width: 144px; height: 144px; margin-inline: auto; }
  .ring { display: block; width: 100%; height: 100%; transform: rotate(-90deg); }
  .ring-track, .ring-segment { fill: none; stroke-width: 9; }
  .ring-track { stroke: var(--bg-input); }
  .ring-segment { stroke: var(--segment-color); transition: opacity 150ms ease; }
  .dimmed { opacity: 0.3; }
  .tone-blue { --segment-color: var(--cat-blue-fg); }
  .tone-violet { --segment-color: var(--cat-violet-fg); }
  .tone-cyan { --segment-color: var(--cat-cyan-fg); }
  .tone-emerald { --segment-color: var(--cat-emerald-fg); }
  .tone-amber { --segment-color: var(--cat-amber-fg); }
  .tone-indigo { --segment-color: var(--cat-indigo-fg); }
  .tone-slate { --segment-color: var(--cat-slate-fg); }
  .tone-rose { --segment-color: var(--cat-rose-fg); }
  .ring-center { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; text-align: center; pointer-events: none; }
  .ring-center strong { max-width: 100%; color: var(--text); font-size: 17px; font-weight: 700; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .ring-center span { color: var(--text-dim); font-size: 12px; }
  .ring-details { flex: 1; min-width: 0; }
  .ring-legend { display: grid; gap: 2px; }
  .legend-item { display: flex; align-items: center; gap: 8px; min-width: 0; width: 100%; min-height: 34px; padding: 6px 8px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--text); font: inherit; font-size: 12px; text-align: left; cursor: pointer; }
  .legend-item:hover, .legend-item.selected { background: var(--bg-hover); }
  .legend-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .legend-item:disabled { cursor: default; }
  .clear-category { margin-top: 10px; min-height: 34px; max-width: 100%; padding: 7px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-input); color: var(--text); font: inherit; font-size: 12px; cursor: pointer; overflow-wrap: anywhere; }
  .clear-category:hover:enabled { background: var(--bg-hover); }
  .clear-category:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .clear-category:disabled { color: var(--text-dim); cursor: default; }
  .clear-error { color: var(--danger); font-size: 12px; line-height: 1.45; }
  .legend-dot { width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: var(--segment-color); }
  .legend-label { min-width: 0; overflow-wrap: anywhere; }
  .legend-size { margin-left: auto; flex-shrink: 0; color: var(--text-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .protected { color: var(--text-dim); font-size: 11px; }
  .ring-note, .selection-note { margin: 8px 0 0; color: var(--text-dim); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
  .selection-note { color: var(--text); }
  @media (max-width: 560px) { .storage-ring { flex-direction: column; align-items: stretch; gap: 12px; padding: 12px; } .ring-summary { flex-basis: auto; } .ring-wrap { width: 128px; height: 128px; } }
  @media (prefers-reduced-motion: reduce) { .ring-segment { transition: none; } }
</style>
