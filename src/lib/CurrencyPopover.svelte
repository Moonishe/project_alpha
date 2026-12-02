<script lang="ts">
  import { onMount } from "svelte";
  import {
    CURRENCY_LABELS,
    convertAmount,
    formatMoney,
    getCurrencyRates,
    type CurrencyRatesSnapshot,
  } from "./currencyLens";
  import { closeCurrencyPopover, currencyPopover } from "./currencyPopoverState.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { showToast } from "./notify.svelte";
  import { CURRENCY_LENS_TARGETS, saveSettings, settings as prefs } from "./settings.svelte";

  let box = $state<HTMLDivElement>();
  let snapshot = $state<CurrencyRatesSnapshot | null>(null);
  let refreshing = $state(false);

  const primaryMatch = $derived(
    currencyPopover.activeIndex >= 0
      ? currencyPopover.matches[currencyPopover.activeIndex] ?? currencyPopover.matches[0]
      : null,
  );
  const summaryMode = $derived(
    currencyPopover.activeIndex < 0 && currencyPopover.matches.length > 1,
  );

  const clampedPos = $derived.by(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 960;
    const h = typeof window !== "undefined" ? window.innerHeight : 680;
    const width = 300;
    const estH = summaryMode ? 280 : 190;
    const left = Math.max(8, Math.min(currencyPopover.x, w - width - 8));
    const top = Math.max(8, Math.min(currencyPopover.y, h - estH - 8));
    return { left, top };
  });

  const convertedPrimary = $derived.by(() => {
    if (!primaryMatch || !snapshot) return null;
    const val = convertAmount(primaryMatch.amount, primaryMatch.code, prefs.currencyLensTarget, snapshot.rates);
    return val === null ? null : formatMoney(val, prefs.currencyLensTarget);
  });

  const secondaryRows = $derived.by(() => {
    if (!primaryMatch || !snapshot) return [];
    const extras = ["USD", "EUR", "RUB", "UAH", "KZT"].filter(
      (c) => c !== primaryMatch.code && c !== prefs.currencyLensTarget,
    ).slice(0, 3);
    return extras
      .map((code) => {
        const v = convertAmount(primaryMatch.amount, primaryMatch.code, code, snapshot!.rates);
        return v === null ? null : { code, text: formatMoney(v, code) };
      })
      .filter((row): row is { code: string; text: string } => row !== null);
  });

  const summaryRows = $derived.by(() => {
    if (!summaryMode || !snapshot) return [];
    return currencyPopover.matches.map((m) => {
      const val = convertAmount(m.amount, m.code, prefs.currencyLensTarget, snapshot!.rates);
      return {
        raw: m.raw,
        converted: val === null ? "—" : formatMoney(val, prefs.currencyLensTarget),
        numeric: val ?? 0,
      };
    });
  });

  const summaryTotal = $derived.by(() => {
    if (!summaryMode || summaryRows.length === 0) return null;
    const sum = summaryRows.reduce((acc, row) => acc + row.numeric, 0);
    return formatMoney(sum, prefs.currencyLensTarget);
  });

  $effect(() => {
    if (!currencyPopover.open) return;
    void loadRates(false);
  });

  async function loadRates(force: boolean) {
    refreshing = true;
    try {
      snapshot = await getCurrencyRates(force);
    } finally {
      refreshing = false;
    }
  }

  function copyResult() {
    const text = summaryMode
      ? `${summaryRows.map((r) => `${r.raw} = ${r.converted}`).join("\n")}\nИтого: ${summaryTotal ?? ""}`
      : convertedPrimary ?? "";
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    showToast("Скопировано");
  }

  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (currencyPopover.open && event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeCurrencyPopover();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!currencyPopover.open) return;
      if (box && !box.contains(event.target as Node)) {
        closeCurrencyPopover();
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  });
</script>

{#if currencyPopover.open}
  <div
    class="cl-popover glass-surface"
    role="dialog"
    aria-label="Пересчёт валют"
    style:left="{clampedPos.left}px"
    style:top="{clampedPos.top}px"
    bind:this={box}
    use:liquidGlass={{ radius: 16, tier: "menu", chromatic: true }}
  >
    <div class="cl-head">
      <span class="cl-title">
        {summaryMode ? `Все суммы (${currencyPopover.matches.length})` : primaryMatch?.raw ?? "Валюта"}
      </span>
      <div class="cl-actions">
        <select
          class="cl-select"
          aria-label="Целевая валюта"
          value={prefs.currencyLensTarget}
          onchange={(e) => {
            prefs.currencyLensTarget = e.currentTarget.value as typeof prefs.currencyLensTarget;
            saveSettings();
          }}
        >
          {#each CURRENCY_LENS_TARGETS as code (code)}
            <option value={code}>{CURRENCY_LABELS[code] ?? code}</option>
          {/each}
        </select>
        <button
          type="button"
          class="cl-icon-btn"
          title="Обновить курсы"
          disabled={refreshing}
          onclick={() => void loadRates(true)}
          use:squish={{ scale: 0.92 }}
        >
          ↻
        </button>
        <button
          type="button"
          class="cl-icon-btn"
          title="Закрыть"
          onclick={closeCurrencyPopover}
        >
          ×
        </button>
      </div>
    </div>

    {#if summaryMode}
      <div class="cl-list">
        {#each summaryRows as row, i (i)}
          <div class="cl-item">
            <span class="cl-raw">{row.raw}</span>
            <span class="cl-val">{row.converted}</span>
          </div>
        {/each}
      </div>
      {#if summaryTotal}
        <div class="cl-total">
          <span>Итого</span>
          <strong>{summaryTotal}</strong>
        </div>
      {/if}
    {:else}
      <div class="cl-main-value">{convertedPrimary ?? "Загрузка…"}</div>
      {#if secondaryRows.length > 0}
        <div class="cl-secondary">
          {#each secondaryRows as sec (sec.code)}
            <span class="cl-chip">{sec.text}</span>
          {/each}
        </div>
      {/if}
    {/if}

    <div class="cl-foot">
      <span class="cl-source">
        {snapshot?.source === "live" ? "Актуальный курс" : snapshot?.source === "cache" ? "Из кэша" : "Базовый курс"}
      </span>
      <button type="button" class="cl-copy-btn" onclick={copyResult} use:squish={{ scale: 0.95 }}>
        Копировать
      </button>
    </div>
  </div>
{/if}

<style>
  .cl-popover {
    position: fixed;
    z-index: calc(var(--z-menu, 70) + 5);
    width: 300px;
    padding: 12px;
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.36);
  }

  .cl-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .cl-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cl-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .cl-select {
    height: 24px;
    padding: 0 6px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: 11.5px;
  }

  .cl-icon-btn {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    font-size: 14px;
    line-height: 1;
  }

  .cl-icon-btn:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }

  .cl-main-value {
    font-size: 20px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: var(--text);
  }

  .cl-secondary {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .cl-chip {
    padding: 2px 7px;
    border-radius: 7px;
    font-size: 11.5px;
    background: color-mix(in srgb, var(--bg-input) 75%, transparent);
    color: var(--text-dim);
  }

  .cl-list {
    max-height: 150px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .cl-item,
  .cl-total {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12.5px;
  }

  .cl-raw {
    color: var(--text-dim);
  }

  .cl-total {
    padding-top: 6px;
    border-top: 1px solid var(--border);
    font-size: 13.5px;
  }

  .cl-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .cl-source {
    font-size: 11px;
    color: var(--text-dim);
  }

  .cl-copy-btn {
    height: 26px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
  }

  .cl-copy-btn:hover {
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-input));
  }
</style>
