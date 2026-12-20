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
  let selectedKeys = $state<CategoryKey[]>([]);
  let inspectedLocked = $state<CategoryKey | null>(null);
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
  const selectedClearableSegments = $derived(
    segments.filter((segment) => !segment.locked && selectedKeys.includes(segment.key) && segment.value > 0),
  );
  const selectedClearableBytes = $derived(
    selectedClearableSegments.reduce((sum, segment) => sum + segment.value, 0),
  );
  const allClearableSegments = $derived(
    segments.filter((segment) => !segment.locked && segment.value > 0),
  );
  const allClearableSelected = $derived(
    allClearableSegments.length > 0 &&
    allClearableSegments.every((segment) => selectedKeys.includes(segment.key)),
  );
  const selectedCategories = $derived(
    selectedClearableSegments
      .map((segment) => clearable[segment.key])
      .filter((category): category is CacheCategory => Boolean(category)),
  );
  const singleSelectedKey = $derived(
    inspectedLocked ?? (selectedKeys.length === 1 ? selectedKeys[0] : null),
  );
  const active = $derived(
    segments.find((segment) => segment.key === (preview ?? singleSelectedKey)),
  );
  const loading = $derived(!breakdown && bytes === null && !failed);
  const centerValue = $derived.by(() => {
    if (loading) return "Считаем…";
    if (active) return formatFileSize(active.value);
    if (selectedClearableSegments.length > 1) return formatFileSize(selectedClearableBytes);
    return formatFileSize(total);
  });
  const centerSub = $derived.by(() => {
    if (loading) return "анализ диска";
    if (active) return percentLabel(active.percent);
    if (selectedClearableSegments.length > 1) return `выбрано: ${selectedClearableSegments.length}`;
    return breakdown ? "всего" : "кэш медиа";
  });
  const captionText = $derived.by(() => {
    if (active) return `${active.label}${active.locked ? " · защищено" : ""}`;
    if (selectedClearableSegments.length > 1) return `К очистке: ${formatFileSize(selectedClearableBytes)}`;
    return breakdown ? "Нажмите на сектор или строку" : "";
  });
  const percentLabel = (value: number) => `${value > 0 && value < 0.1 ? "< 0,1" : value.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;

  function isSelected(key: CategoryKey): boolean {
    return inspectedLocked === key || selectedKeys.includes(key);
  }

  function toggleCategory(key: CategoryKey, locked: boolean) {
    clearError = "";
    if (locked) {
      selectedKeys = [];
      inspectedLocked = inspectedLocked === key ? null : key;
      return;
    }
    inspectedLocked = null;
    if (selectedKeys.includes(key)) {
      selectedKeys = selectedKeys.filter((item) => item !== key);
    } else {
      selectedKeys = [...selectedKeys, key];
    }
  }

  function toggleAllClearable() {
    clearError = "";
    inspectedLocked = null;
    if (allClearableSelected) {
      selectedKeys = [];
    } else {
      selectedKeys = allClearableSegments.map((segment) => segment.key);
    }
  }

  async function clearSelection() {
    if (!onclear || selectedCategories.length === 0 || selectedClearableBytes <= 0 || clearing || disabled) return;
    clearing = true;
    clearError = "";
    try { await onclear(selectedCategories); }
    catch { clearError = "Не удалось очистить категорию. Попробуйте ещё раз."; }
    finally { clearing = false; }
  }

  const clearButtonLabel = $derived.by(() => {
    if (clearing) return "Очищаем…";
    if (selectedClearableSegments.length === 1) {
      const only = selectedClearableSegments[0];
      return `Очистить: ${only.label} (${formatFileSize(only.value)})`;
    }
    if (selectedClearableSegments.length > 1) {
      return `Очистить выбранное (${selectedClearableSegments.length} · ${formatFileSize(selectedClearableBytes)})`;
    }
    if (inspectedLocked) return "Категория защищена";
    return "Выберите категорию для очистки";
  });
</script>

<section class="storage-ring" aria-labelledby={titleId}>
  <div class="ring-summary">
    <h3 id={titleId}>Память на диске</h3>
    <div class="ring-wrap">
      <svg class="ring" viewBox="0 0 160 160" role="img"
        aria-label={`Память на диске: ${centerValue}${active ? `, ${active.label}, ${percentLabel(active.percent)}` : ""}`}
        onmouseleave={() => preview = null}>
        <circle class="ring-track" cx="80" cy="80" r="64" />
        {#if breakdown}
          {#each segments.filter((segment) => segment.value > 0) as segment (segment.key)}
            {@const highlighted = active?.key === segment.key || selectedKeys.includes(segment.key)}
            {@const dimmed = Boolean(active ? active.key !== segment.key : (selectedKeys.length > 0 && !selectedKeys.includes(segment.key)))}
            <circle class="ring-segment tone-{segment.tone}"
              class:highlighted
              class:dimmed
              cx="80" cy="80" r="64" pathLength="100"
              data-category={segment.key}
              role="presentation"
              onmouseenter={() => preview = segment.key}
              onmouseleave={() => { if (preview === segment.key) preview = null; }}
              onclick={() => { if (!clearing && !disabled) toggleCategory(segment.key, segment.locked); }}
              stroke-dasharray={`${segment.percent} ${100 - segment.percent}`}
              stroke-dashoffset={-segment.offset} />
          {/each}
        {:else if total > 0}
          <circle class="ring-segment tone-blue" cx="80" cy="80" r="64" />
        {/if}
      </svg>
      <div class="ring-center" aria-hidden="true">
        <strong>{centerValue}</strong>
        <span class="ring-sub">{centerSub}</span>
      </div>
    </div>
    <p class="selection-note" class:active={Boolean(active || selectedClearableSegments.length > 1)}>{captionText || "\u00a0"}</p>
  </div>
  <div class="ring-details">
    {#if breakdown}
      <div class="ring-legend" aria-label="Категории памяти">
        {#each segments as segment (segment.key)}
          {@const rowSelected = isSelected(segment.key)}
          <button type="button" class="legend-item tone-{segment.tone}"
            class:selected={rowSelected}
            class:locked={segment.locked}
            class:empty={segment.value === 0}
            aria-pressed={rowSelected}
            disabled={clearing || disabled}
            aria-label={`${segment.label}: ${formatFileSize(segment.value)}, ${percentLabel(segment.percent)}${segment.locked ? ", защищено от очистки" : ""}`}
            onmouseenter={() => preview = segment.key}
            onmouseleave={() => { if (preview === segment.key) preview = null; }}
            onfocus={() => preview = segment.key}
            onblur={() => { if (preview === segment.key) preview = null; }}
            onclick={() => toggleCategory(segment.key, segment.locked)}>
            <span class="legend-check" class:checked={rowSelected && !segment.locked} aria-hidden="true">
              {#if segment.locked}
                <span class="legend-dot tone-{segment.tone}"></span>
              {:else if rowSelected}
                ✓
              {:else}
                <span class="legend-dot tone-{segment.tone}"></span>
              {/if}
            </span>
            <span class="legend-label">
              {segment.label}{#if segment.locked}<span class="protected">защищено</span>{/if}
            </span>
            <span class="legend-meta">
              <span class="legend-pct">{percentLabel(segment.percent)}</span>
              <span class="legend-size">{formatFileSize(segment.value)}</span>
            </span>
            <span class="legend-bar" aria-hidden="true" style:--share={`${Math.min(100, segment.percent)}%`}></span>
          </button>
        {/each}
      </div>
      {#if onclear}
        <div class="ring-actions">
          <button class="clear-category" class:ready={selectedCategories.length > 0 && selectedClearableBytes > 0} type="button" onclick={clearSelection}
            disabled={disabled || clearing || selectedCategories.length === 0 || selectedClearableBytes <= 0}>
            {clearButtonLabel}
          </button>
          {#if allClearableSegments.length > 1}
            <button class="select-all-btn" type="button" onclick={toggleAllClearable} disabled={disabled || clearing}>
              {allClearableSelected ? "Снять выбор" : "Выбрать всё"}
            </button>
          {/if}
        </div>
        {#if clearError}<p class="clear-error" role="alert">{clearError}</p>{/if}
      {/if}
      <p class="ring-note">База сообщений и сохранённые удалённые медиа защищены от очистки. Общие миниатюры локальных файлов в диаграмму аккаунта не входят.</p>
    {:else}
      <p class="ring-note" role="status">{failed ? "Не удалось получить разбивку. Показан доступный размер кэша медиа." : "Считаем фото, видео, аудио и остальные файлы…"}</p>
    {/if}
  </div>
</section>

<style>
  .storage-ring { display: flex; align-items: flex-start; gap: 24px; min-width: 0; padding: 18px; border: 1px solid var(--border); border-radius: 16px; background: var(--bg-raised); }
  .ring-summary { flex: 0 0 212px; min-width: 0; text-align: center; display: flex; flex-direction: column; align-items: center; }
  h3 { margin: 0 0 12px; color: var(--text); font-size: 13.5px; font-weight: 650; }
  .ring-wrap { position: relative; width: 196px; height: 196px; margin-inline: auto; flex: none; }
  .ring { display: block; width: 100%; height: 100%; transform: rotate(-90deg); overflow: visible; }
  .ring-track, .ring-segment { fill: none; stroke-width: 13; }
  .ring-track { stroke: var(--bg-input); }
  .ring-segment { stroke: var(--segment-color); pointer-events: stroke; cursor: pointer; transition: opacity 160ms ease, stroke-width 160ms var(--ease-out-expo, ease); }
  .ring-segment.highlighted { stroke-width: 16.5; opacity: 1; }
  .dimmed { opacity: 0.28; }
  .tone-blue { --segment-color: var(--cat-blue-fg); }
  .tone-violet { --segment-color: var(--cat-violet-fg); }
  .tone-cyan { --segment-color: var(--cat-cyan-fg); }
  .tone-emerald { --segment-color: var(--cat-emerald-fg); }
  .tone-amber { --segment-color: var(--cat-amber-fg); }
  .tone-indigo { --segment-color: var(--cat-indigo-fg); }
  .tone-slate { --segment-color: var(--cat-slate-fg); }
  .tone-rose { --segment-color: var(--cat-rose-fg); }
  .ring-center { position: absolute; inset: 22px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; text-align: center; pointer-events: none; }
  .ring-center strong { max-width: 100%; color: var(--text); font-size: 21px; font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; }
  .ring-sub { color: var(--text-dim); font-size: 12px; font-variant-numeric: tabular-nums; }
  .ring-details { flex: 1; min-width: 0; }
  .ring-legend { display: grid; gap: 4px; }
  .legend-item { position: relative; display: flex; align-items: center; gap: 10px; min-width: 0; width: 100%; min-height: 36px; padding: 6px 10px 8px; border: 1px solid transparent; border-radius: 10px; background: transparent; color: var(--text); font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; overflow: hidden; transition: background-color 140ms ease, border-color 140ms ease; }
  .legend-item:hover { background: var(--bg-hover); }
  .legend-item.selected { background: color-mix(in srgb, var(--segment-color) 12%, var(--bg-hover)); border-color: color-mix(in srgb, var(--segment-color) 42%, var(--border)); }
  .legend-item.empty:not(.selected) { opacity: 0.65; }
  .legend-item:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .legend-item:disabled { cursor: default; }
  .legend-check { width: 18px; height: 18px; flex: 0 0 18px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-input); display: grid; place-items: center; font-size: 11px; font-weight: 700; color: var(--accent-text); transition: background-color 140ms ease, border-color 140ms ease; }
  .legend-item.locked .legend-check { border-color: transparent; background: transparent; }
  .legend-check.checked { background: var(--segment-color); border-color: var(--segment-color); color: #0b1018; }
  :global(:root[data-theme="light"]) .legend-check.checked { color: #ffffff; }
  .legend-dot { width: 8px; height: 8px; flex: 0 0 8px; border-radius: 50%; background: var(--segment-color); }
  .legend-label { min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; overflow-wrap: anywhere; }
  .legend-meta { margin-left: auto; flex-shrink: 0; display: flex; align-items: baseline; gap: 8px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .legend-pct { color: var(--text-dim); font-size: 11px; opacity: 0.85; }
  .legend-size { color: var(--text); font-weight: 600; font-size: 12px; }
  .legend-bar { position: absolute; left: 10px; right: 10px; bottom: 2px; height: 2px; border-radius: 99px; background: color-mix(in srgb, var(--segment-color) 45%, transparent); transform-origin: left center; width: calc(var(--share, 0%) * 0.92); opacity: 0.55; pointer-events: none; transition: opacity 140ms ease; }
  .legend-item:hover .legend-bar, .legend-item.selected .legend-bar { opacity: 0.95; }
  .protected { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; background: var(--bg-input); border: 1px solid var(--border); color: var(--text-dim); font-size: 10.5px; line-height: 1.4; }
  .ring-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
  .clear-category { min-height: 36px; max-width: 100%; padding: 7px 14px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg-input); color: var(--text); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; overflow-wrap: anywhere; transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease; }
  .clear-category.ready:enabled { background: color-mix(in srgb, var(--danger, #e5534b) 18%, var(--bg-input)); border-color: color-mix(in srgb, var(--danger, #e5534b) 48%, var(--border)); }
  .clear-category:hover:enabled { background: var(--bg-hover); }
  .clear-category.ready:hover:enabled { background: color-mix(in srgb, var(--danger, #e5534b) 26%, var(--bg-input)); }
  .clear-category:focus-visible, .select-all-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .clear-category:disabled, .select-all-btn:disabled { color: var(--text-dim); cursor: default; opacity: 0.7; }
  .select-all-btn { min-height: 36px; padding: 7px 12px; border: 1px solid var(--border); border-radius: 10px; background: transparent; color: var(--text-dim); font: inherit; font-size: 12px; cursor: pointer; transition: background-color 140ms ease, color 140ms ease; }
  .select-all-btn:hover:enabled { background: var(--bg-hover); color: var(--text); }
  .clear-error { margin: 8px 0 0; color: var(--danger); font-size: 12px; line-height: 1.45; }
  .ring-note { margin: 10px 0 0; color: var(--text-dim); font-size: 11px; line-height: 1.45; overflow-wrap: anywhere; }
  .selection-note { margin: 10px 0 0; min-height: 32px; color: var(--text-dim); font-size: 11.5px; line-height: 1.35; overflow-wrap: anywhere; }
  .selection-note.active { color: var(--text); font-weight: 500; }
  @media (max-width: 620px) { .storage-ring { flex-direction: column; align-items: stretch; gap: 14px; padding: 14px; } .ring-summary { flex-basis: auto; } .ring-wrap { width: 176px; height: 176px; } }
  @media (prefers-reduced-motion: reduce) { .ring-segment, .legend-item, .legend-check, .legend-bar, .clear-category, .select-all-btn { transition: none; } }
</style>
