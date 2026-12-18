<script lang="ts">
  import { tick } from "svelte";
  import Icon from "./Icon.svelte";
  import { calendarDate, calendarPages, calendarWeeks, dayValue, humanDuration, localToday,
    getActivityView, palettes, saveActivityView, type ActivitySource, type CalendarDay } from "./activityCalendar";

  let { slot, current, source, rows, total, onjump, today }: {
    slot: string;
    current: () => boolean;
    source: ActivitySource;
    rows: readonly CalendarDay[];
    total: number | null;
    onjump?: (messageId: number) => void;
    today?: string;
  } = $props();

  const firstRowDate = $derived(
    rows.length ? rows.reduce((min, row) => (row.date < min ? row.date : min), rows[0].date) : "",
  );
  const lastRowDate = $derived(
    rows.length ? rows.reduce((max, row) => (row.date > max ? row.date : max), rows[0].date) : "",
  );
  const effectiveToday = $derived(today ?? (source !== "chat" && lastRowDate ? lastRowDate : localToday()));
  const weeks = $derived(calendarWeeks(rows, effectiveToday));
  // Observe only the available width. Zoom changes the calendar's own height,
  // which would otherwise resize the observed element during the same frame.
  let bounds = $state<DOMRectReadOnly>();
  const width = $derived(bounds?.width ?? 0);
  let zoom = $state<boolean | null>(null);
  const large = $derived(zoom ?? (width > 0 && width < 224));
  const pages = $derived(calendarPages(weeks, large));
  const year = $derived(pages.flatMap(p => p.days));
  const activeDays = $derived(year.filter(d => d.level > 0 || (d.value ?? 0) > 0));
  const visibleStart = $derived(year[0]?.date ?? "");
  const visibleEnd = $derived(year.at(-1)?.date ?? "");
  const yearLabel = (start: string, end: string) => start.slice(0, 4) === end.slice(0, 4)
    ? end.slice(0, 4) : start.slice(0, 4) + "–" + end.slice(0, 4);
  const shortRange = (start: string, end: string) => calendarDate(start, true) + " – " + calendarDate(end, true);
  const units = $derived(source === "chat" ? "Сообщения" : source === "github" ? "Вклад" : "Время в коде");
  const visibleRangeLabel = $derived(visibleStart && visibleEnd ? shortRange(visibleStart, visibleEnd) : "365 дней");
  const hasOutsideWindow = $derived(
    source !== "chat" && Boolean(visibleStart && visibleEnd) &&
      rows.some(r => r.date < visibleStart || r.date > visibleEnd),
  );
  const allRowsExact = $derived(source !== "chat" && rows.length > 0 && rows.every(r => r.value != null));
  const visibleWindowTotal = $derived(
    allRowsExact ? year.reduce((sum, d) => sum + (d.value ?? 0), 0) : null,
  );
  const displayedTotal = $derived(
    source !== "chat" && hasOutsideWindow && visibleWindowTotal !== null ? visibleWindowTotal : total,
  );
  const totalHeading = $derived.by(() => {
    if (displayedTotal == null) return source === "chat" ? "Последние" : `Период · ${visibleRangeLabel}`;
    if (source === "chat") return units;
    if (hasOutsideWindow && visibleWindowTotal === null && firstRowDate && lastRowDate) {
      return `${units} (${shortRange(firstRowDate, lastRowDate)})`;
    }
    return `${units} · ${visibleRangeLabel}`;
  });
  const activeDaysHeading = $derived(
    source !== "chat" && hasOutsideWindow && visibleWindowTotal === null
      ? `Активных дней · ${visibleRangeLabel}`
      : "Активных дней",
  );
  let selection = $state("");
  let hovering = $state("");
  let expanded = $state(false);
  let root = $state<HTMLElement>();
  let paletteOpen = $state(false);
  type Palette = keyof typeof palettes;
  let palette = $state<Palette>("service");
  $effect(() => {
    const initial = getActivityView(slot, source);
    palette = initial.palette;
    zoom = initial.zoom;
  });
  function setView(color: Palette, size: boolean | null) {
    if (!current()) return;
    choose(focusDay);
    palette = color;
    zoom = size;
    saveActivityView(slot, source, { palette, zoom });
  }
  const index = $derived(Math.max(0, pages.findIndex(p => p.end >= (selection || activeDays.at(-1)?.date || effectiveToday))));
  const page = $derived(pages[index]);
  const focusDay = $derived(page.days.find(d => d.date === selection) ?? page.days.filter(d => d.level > 0).at(-1) ?? page.days[page.days.length - 1]);
  const preview = $derived((hovering && (expanded ? year : page.days).find(day => day.date === hovering)) || focusDay);
  const shown = $derived(expanded ? pages : [page]);
  const zoomLabel = $derived(large ? "Уменьшить ячейки" : "Увеличить ячейки");

  // Changing column count can move the focused date to a newly mounted week.
  // Only restore keyboard focus if it belonged to a cell before repagination.
  $effect.pre(() => {
    void large;
    void effectiveToday;
    const calendar = root;
    const cell = document.activeElement;
    if (!calendar || !cell?.matches(".day[data-day]") || !calendar.contains(cell)) return;
    void tick().then(() => {
      if (!calendar.isConnected || (document.activeElement !== document.body && document.activeElement !== cell)) return;
      const target = calendar.querySelector<HTMLButtonElement>('.day[tabindex="0"]');
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
    });
  });

  function choose(day: CalendarDay) {
    selection = day.date;
    hovering = "";
  }
  // Keep the boundary arrow focused so Escape still belongs to the docked profile.
  function movePage(step: -1 | 1) {
    const next = pages[index + step];
    if (!next) return;
    choose(next.days.filter(d => d.level > 0).at(-1) ?? next.days[next.days.length - 1]);
  }
  function moveDay(e: KeyboardEvent, day: CalendarDay) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) return;
    const idx = year.indexOf(day);
    const keys: Record<string, number> = {
      ArrowLeft: idx - 7, ArrowRight: idx + 7, ArrowUp: idx - 1, ArrowDown: idx + 1,
      Home: 0, End: year.length - 1,
      PageUp: idx - 7 * (pages[index - 1]?.columns.length ?? 53),
      PageDown: idx + 7 * page.columns.length,
    };
    if (!Object.hasOwn(keys, e.key) || idx < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const next = year[Math.max(0, Math.min(year.length - 1, keys[e.key]))];
    choose(next);
    void tick().then(() => root?.querySelector<HTMLButtonElement>('[data-day="' + next.date + '"]')?.focus());
  }
</script>

<section class="calendar" data-source={source} data-palette={palette} class:large bind:this={root} aria-label="Карта активности за 365 дней">
  <span class="width-probe" aria-hidden="true" bind:contentRect={bounds}></span>
  <div class="totals">
    <div><span>{totalHeading}</span>
      <strong>{displayedTotal == null ? "365 дней" : source === "wakatime" ? humanDuration(displayedTotal) : displayedTotal.toLocaleString("ru-RU")}</strong>
    </div>
    <div><span>{activeDaysHeading}</span><strong>{activeDays.length}<small> / 365</small></strong></div>
  </div>
  <div class="date-controls">
    <button type="button" class="period" aria-pressed={expanded} onclick={() => { expanded = !expanded; hovering = ""; }}>
      <Icon name="calendar" size={15} /> {expanded ? "Период" : "Весь год"}
    </button>
    <div class="arrows">
      <button type="button" class="zoom" aria-label={zoomLabel} title={zoomLabel} onclick={() => setView(palette, !large)}><Icon name={large ? "minus" : "plus"} size={17} /></button>
      {#if !expanded}
        <button type="button" title="Предыдущий период" aria-label="Предыдущий период" aria-disabled={index === 0} onclick={() => movePage(-1)}><Icon name="chevron-left" size={17} /></button>
        <button type="button" title="Следующий период" aria-label="Следующий период" aria-disabled={index === pages.length - 1} onclick={() => movePage(1)}><Icon name="chevron-right" size={17} /></button>
      {/if}
    </div>
  </div>
  <div class="charts" class:expanded>
    {#each shown as part (part.start)}
      <div class="period-map">
        <div class="range">{shortRange(part.start, part.end)} <span>{yearLabel(part.start, part.end)}</span></div>
        <div class="chart" role="group" aria-label={calendarDate(part.start) + " – " + calendarDate(part.end)} onpointerleave={() => hovering = ""}>
          <div class="week labels" aria-hidden="true"><span>Пн</span><span></span><span>Ср</span><span></span><span>Пт</span><span></span><span>Вс</span></div>
          {#each part.columns as column, c (c)}
            <div class="week">
              {#each column as day, d (d)}
                {#if day}
                  {@const label = calendarDate(day.date) + " · " + dayValue(day, source)}
                  <button type="button" class="day" data-day={day.date} data-level={day.level}
                    aria-label={label} aria-pressed={day.date === focusDay.date} title={label}
                    tabindex={day.date === focusDay.date ? 0 : -1}
                    onpointermove={event => { if (event.pointerType === "mouse") hovering = day.date; }}
                    onkeydown={e => moveDay(e, day)} onclick={() => choose(day)}></button>
                {:else}
                  <span></span>
                {/if}
              {/each}
            </div>
          {/each}
        </div>
      </div>
    {/each}
  </div>
  <div class="legend">
    <button type="button" class="palette" aria-label="Цвет карты" title="Цвет карты" aria-expanded={paletteOpen} onclick={() => paletteOpen = !paletteOpen}><Icon name="palette" size={16} /></button>
    <span>Меньше</span>
    {#each [0, 1, 2, 3, 4] as level}<i data-level={level}></i>{/each}
    <span>Больше</span>
  </div>
  {#if paletteOpen}
    <div class="swatches" role="group" aria-label="Цвет карты">
      {#each Object.keys(palettes) as key (key)}
        {@const id = key as Palette}
        {#if id !== (source === "chat" ? "theme" : "")}
          <button type="button" aria-pressed={palette === id} data-palette={id} onclick={() => setView(id, zoom)}><i></i>{source === "chat" && id === "service" ? "Тема" : palettes[id]}</button>
        {/if}
      {/each}
      <button type="button" class="reset" aria-disabled={palette === "service" && zoom === null}
        onclick={() => { if (palette !== "service" || zoom !== null) setView("service", null); }}>
        Сбросить цвет и размер
      </button>
    </div>
  {/if}
  <div class="selection" class:expanded>
    <div aria-live="polite" aria-atomic="true"><span>{calendarDate(preview.date)}</span><strong>{dayValue(preview, source)}</strong></div>
    {#if onjump && focusDay.messageId && source === "chat"}
      <button type="button" class="jump" class:previewing={focusDay.date !== preview.date} aria-label={"К сообщению за " + calendarDate(focusDay.date)} title={"К сообщению за " + calendarDate(focusDay.date)}
        onclick={() => { if (focusDay.messageId) onjump?.(focusDay.messageId); }}>
        <Icon name="chat" size={18} /><span>В чат</span>
      </button>
    {/if}
  </div>
</section>

<style>
  .calendar {
    --tone: var(--accent);
    --base: color-mix(in srgb, var(--text) 9%, transparent);
    position: relative;
    display: grid;
    grid-template-columns: minmax(0,1fr);
    gap: 10px;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .width-probe { position: absolute; inset: 0 0 auto; height: 0; pointer-events: none; }
  .calendar { --service: var(--accent); }
  .calendar[data-source="github"] { --service: color-mix(in srgb, #32c976 86%, var(--accent)); }
  .calendar[data-source="wakatime"] { --service: color-mix(in srgb, #9681ff 65%, var(--accent)); }
  [data-palette="service"] { --tone: var(--service); }
  [data-palette="theme"] { --tone: var(--accent); }
  [data-palette="mono"] { --tone: var(--text); }
  [data-palette="mint"] { --tone: color-mix(in srgb, #10c38d 84%, var(--text)); }
  [data-palette="iris"] { --tone: color-mix(in srgb, #a270fa 84%, var(--text)); }
  .totals, .date-controls, .arrows, .selection, .legend, button { display: flex; align-items: center; gap: 5px; }
  .totals, .date-controls, .selection { justify-content: space-between; flex-wrap: wrap; }
  .totals { align-items: start; gap: 8px; }
  .totals > div, .selection > div { display: grid; gap: 3px; }
  .totals span, .selection span, .range, .legend, small { color: var(--text-dim); font-size: var(--fs-xs, 12px); }
  .totals strong { color: var(--text); font-weight: 630; letter-spacing: -.02em; font-size: var(--fs-xl); line-height: 1.15; }
  small { font-weight: 450; }
  button { justify-content: center; cursor: pointer; border: 0; border-radius: 10px; padding: 6px; min-width: 0; font: inherit; color: var(--text); background: var(--base); }
  button:hover:not([aria-disabled="true"]) { background: var(--bg-hover); }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  button[aria-disabled="true"] { opacity: .4; cursor: default; }
  .period, .jump { color: var(--accent); background: color-mix(in srgb, var(--accent) 13%, transparent); font-size: var(--fs-sm); padding-inline: 9px; }
  .jump span { color: inherit; font-size: inherit; }
  .charts { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
  .range { display: flex; flex-wrap: wrap; gap: 3px 8px; justify-content: space-between; margin-bottom: 7px; }
  .chart { display: flex; gap: clamp(2px, 1.2cqi, 4px); }
  .large .chart { max-width: 270px; margin-inline: auto; }
  .day { scroll-margin-block: 65px; }
  .jump.previewing { visibility: hidden; }
  .palette { margin-inline-end: auto; color: var(--tone); }
  .swatches { display: flex; flex-wrap: wrap; gap: 4px; }
  .swatches button { font-size: var(--fs-xs); }
  .swatches .reset { color: var(--accent); }
  .swatches [aria-pressed="true"] { box-shadow: inset 0 0 0 1px var(--tone); }
  .swatches i { border-radius: 50%; width: 10px; height: 10px; background: var(--tone); }
  .week { display: grid; flex: 1; align-content: start; grid-template-columns: minmax(0, 1fr); grid-template-rows: repeat(7, 1fr); gap: clamp(2px, 1.2cqi, 4px); }
  .labels { flex: 0 0 18px; font-size: 10px; color: var(--text-dim); align-items: center; line-height: 1; }
  .chart .day { display: block; padding: 0; width: 100%; aspect-ratio: 1; border-radius: clamp(2px, 1.5cqi, 5px); background: var(--shade, var(--base)); }
  [data-level="1"] { --shade: color-mix(in srgb, var(--tone) 25%, var(--base)); }
  [data-level="2"] { --shade: color-mix(in srgb, var(--tone) 48%, var(--base)); }
  [data-level="3"] { --shade: color-mix(in srgb, var(--tone) 72%, var(--base)); }
  [data-level="4"] { --shade: var(--tone); }
  .chart .day:hover, .chart .day[aria-pressed="true"] { background: var(--shade, var(--base)); outline: 1.5px solid var(--text); outline-offset: 1px; }
  .chart .day:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  .legend { justify-content: flex-end; font-size: 11px; gap: 3px; flex-wrap: wrap; }
  .legend i { width: 10px; height: 10px; background: var(--shade, var(--base)); border-radius: 3px; }
  .selection { padding-top: 10px; border-top: 1px solid var(--contour-edge); }
  .selection strong { font-size: var(--fs-sm); font-weight: 550; }
  @container profile-panel (min-height: 390px) {
    .selection.expanded {
      position: sticky;
      align-self: end;
      bottom: 5px;
      z-index: 1;
      border: 1px solid var(--contour-edge);
      border-radius: 13px;
      padding: 8px;
      background: var(--bg-raised);
      box-shadow: 0 3px 12px rgb(0 0 0 / .1);
    }
    .charts.expanded .day { scroll-margin-bottom: 106px; }
  }
  @container activity (max-width: 215px) {
    .labels, .jump span { display: none; }
    .totals { flex-direction: column; align-items: stretch; }
    .totals > div { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px; align-items: center; }
    .totals strong { font-size: var(--fs-md); }
    .period { padding-inline: 5px; }
    .arrows button { padding: 5px; }
  }
  @container activity (min-width: 470px) {
    .charts.expanded { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .chart { max-width: 380px; margin-inline: auto; }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .period-map { animation: reveal-map 250ms var(--ease-out-expo, ease-out) both; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .chart .day { transition: transform 120ms ease; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"])) .chart .day:hover { transform: scale(1.11); }
  }
  @keyframes reveal-map {
    from { transform: translateY(5px); opacity: 0; }
  }
  @media (forced-colors: active) {
    .chart .day, .legend i { border: 1px solid GrayText; }
    .chart .day:not([data-level="0"]) { background: Highlight; forced-color-adjust: none; }
    .chart .day[aria-pressed="true"] { outline: 2px solid CanvasText; }
  }
</style>
