<script lang="ts">
  import Icon from "./Icon.svelte";
  import { onMount, tick } from "svelte";
  import {
    CURRENCY_LABELS,
    convertAmount,
    formatMoney,
    getCurrencyRates,
    resolveRateGroupFreshness,
    type CurrencyRatesSnapshot,
  } from "./currencyLens";
  import { closeCurrencyPopover, currencyPopover } from "./currencyPopoverState.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { showToast } from "./notify.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { CURRENCY_LENS_TARGETS, saveSettings, settings as prefs } from "./settings.svelte";

  let box = $state<HTMLDivElement>();
  let snapshot = $state<CurrencyRatesSnapshot | null>(null);
  let refreshing = $state(false);
  let ratesReqId = 0;

  const primaryMatch = $derived(
    currencyPopover.activeIndex >= 0
      ? currencyPopover.matches[currencyPopover.activeIndex] ?? currencyPopover.matches[0]
      : currencyPopover.matches.length === 1
        ? currencyPopover.matches[0]
        : null,
  );
  const summaryMode = $derived(
    currencyPopover.activeIndex < 0 && currencyPopover.matches.length > 1,
  );

  const clampedPos = $derived.by(() => {
    const w = typeof window !== "undefined" ? window.innerWidth : 960;
    const h = typeof window !== "undefined" ? window.innerHeight : 680;
    const width = Math.max(0, Math.min(300, w - 16));
    const estH = summaryMode ? Math.min(360, 140 + currencyPopover.matches.length * 26) : 190;
    const left = Math.max(8, Math.min(currencyPopover.x, w - width - 8));
    const top = Math.max(8, Math.min(currencyPopover.y, h - estH - 8));
    return { left, top, width };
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
        numeric: val,
      };
    });
  });

  const summaryConvertedCount = $derived(
    summaryRows.reduce((acc, row) => acc + (row.numeric !== null ? 1 : 0), 0),
  );
  const summaryMissingCount = $derived(summaryRows.length - summaryConvertedCount);

  const summaryTotal = $derived.by(() => {
    if (!summaryMode || summaryRows.length === 0 || summaryMissingCount > 0) return null;
    const sum = summaryRows.reduce((acc, row) => acc + (row.numeric ?? 0), 0);
    return formatMoney(sum, prefs.currencyLensTarget);
  });

  const summaryPartial = $derived.by(() => {
    if (!summaryMode || summaryMissingCount === 0 || summaryConvertedCount === 0) return null;
    const sum = summaryRows.reduce((acc, row) => acc + (row.numeric ?? 0), 0);
    return {
      count: summaryConvertedCount,
      total: summaryRows.length,
      text: formatMoney(sum, prefs.currencyLensTarget),
    };
  });

  const sourceLabel = $derived.by(() => {
    if (!snapshot) return "Загрузка…";
    const codes = summaryMode
      ? [...currencyPopover.matches.map((m) => m.code), prefs.currencyLensTarget]
      : primaryMatch
        ? [primaryMatch.code, prefs.currencyLensTarget]
        : [prefs.currencyLensTarget];
    const freshness = resolveRateGroupFreshness(snapshot, codes);
    const label =
      freshness.source === "live"
        ? "Актуальный курс"
        : freshness.source === "cache"
          ? "Из кэша"
          : "Базовый курс";
    if (freshness.updatedAt > 0) {
      const timeStr = new Date(freshness.updatedAt * 1000).toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
      });
      return `${label} · ${timeStr}`;
    }
    return label;
  });

  $effect(() => {
    if (!currencyPopover.open) return;
    void loadRates(false);
    return () => {
      ++ratesReqId;
      snapshot = null;
      refreshing = false;
    };
  });

  async function loadRates(force: boolean) {
    const reqId = ++ratesReqId;
    refreshing = true;
    try {
      const next = await getCurrencyRates(force);
      if (reqId === ratesReqId) {
        snapshot = next;
      }
    } finally {
      if (reqId === ratesReqId) {
        refreshing = false;
      }
    }
  }

  async function copyResult() {
    let text = "";
    if (summaryMode) {
      const lines = summaryRows.map((r) => `${r.raw} = ${r.converted}`).join("\n");
      if (summaryTotal) {
        text = `${lines}\nИтого: ${summaryTotal}`;
      } else if (summaryPartial) {
        text = `${lines}\nЧастично (${summaryPartial.count} из ${summaryPartial.total}): ${summaryPartial.text}`;
      }
    } else {
      text = convertedPrimary ?? "";
    }
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Скопировано");
    } catch {
      showToast("Не удалось скопировать");
    }
  }

  let invoker: HTMLElement | null = null;

  $effect(() => {
    if (currencyPopover.open) {
      invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void tick().then(() => {
        if (currencyPopover.open) {
          box?.querySelector<HTMLSelectElement>("select")?.focus();
        }
      });
      return () => {
        if (invoker?.isConnected && (!document.activeElement || document.activeElement === document.body || box?.contains(document.activeElement))) {
          invoker.focus();
        }
        invoker = null;
      };
    }
  });

  onMount(() => {
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector(".lock-overlay, .security-curtain")) return;
      if (currencyPopover.open && event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeCurrencyPopover();
      } else if (currencyPopover.open && event.key === "Tab") {
        trapFocusInContainer(event, box);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!currencyPopover.open) return;
      if (box && !box.contains(event.target as Node)) {
        closeCurrencyPopover();
      }
    };
    const onResize = () => {
      if (currencyPopover.open) closeCurrencyPopover();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onResize);
    };
  });
</script>

{#if currencyPopover.open}
  <div
    class="cl-popover glass-surface"
    role="dialog"
    aria-modal="true"
    aria-label="Пересчёт валют"
    style:left="{clampedPos.left}px"
    style:top="{clampedPos.top}px"
    style:width="{clampedPos.width}px"
    bind:this={box}
    use:liquidGlass={{ radius: 16, tier: "menu", chromatic: true }}
  >
    <div class="cl-head">
      <span class="cl-title">
        {summaryMode ? `Все суммы (${currencyPopover.matches.length})` : primaryMatch?.raw ?? "Валюта"}
      </span>
      <div class="cl-actions">
        <select
          class="os-select cl-select"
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
          class="cl-icon-btn ui-hit-target"
          aria-label="Обновить курсы"
          title="Обновить курсы"
          disabled={refreshing}
          onclick={() => void loadRates(true)}
          use:squish={{ scale: 0.92 }}
        >
          <Icon name={refreshing ? "loading-ring" : "refresh"} size={14} />
        </button>
        <button
          type="button"
          class="cl-icon-btn ui-hit-target"
          aria-label="Закрыть"
          title="Закрыть"
          use:squish={{ scale: 0.92 }}
          onclick={closeCurrencyPopover}
        >
          <Icon name="close" size={14} tone="solid" />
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
      {:else if summaryPartial}
        <div class="cl-total cl-total-partial">
          <span>Частично ({summaryPartial.count} из {summaryPartial.total})</span>
          <strong>{summaryPartial.text}</strong>
        </div>
      {:else if snapshot && summaryRows.length > 0}
        <div class="cl-total cl-total-partial">
          <span>Итого</span>
          <strong>Курс недоступен</strong>
        </div>
      {/if}
    {:else}
      <div class="cl-main-value">{snapshot ? (convertedPrimary ?? "Курс недоступен") : "Загрузка…"}</div>
      {#if secondaryRows.length > 0}
        <div class="cl-secondary">
          {#each secondaryRows as sec (sec.code)}
            <span class="cl-chip">{sec.text}</span>
          {/each}
        </div>
      {/if}
    {/if}

    <div class="cl-foot">
      <span class="cl-source">{sourceLabel}</span>
      <button
        type="button"
        class="cl-copy-btn ui-hit-target"
        disabled={summaryMode ? !summaryTotal && !summaryPartial : !convertedPrimary}
        onclick={() => void copyResult()}
        use:squish={{ scale: 0.95 }}
      >
        Копировать
      </button>
    </div>
  </div>
{/if}

<style>
  .cl-popover {
    position: fixed;
    z-index: calc(var(--z-menu, 70) + 5);
    isolation: isolate;
    width: 300px;
    padding: 12px;
    border-radius: var(--radius-md, 14px);
    display: flex;
    flex-direction: column;
    gap: 8px;
    box-shadow: var(--glass-shadow);
    transform-origin: top center;
    animation: cl-pop-in calc(var(--dur-reveal, 180ms) * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes cl-pop-in {
    from {
      opacity: 0;
      transform: translate3d(0, -6px, 0) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1);
    }
  }

  :global(:root[data-reduced-motion="true"]) .cl-popover {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .cl-popover {
      animation: none;
    }
  }

  .cl-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .cl-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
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
    min-height: 28px;
    padding: 3px 8px;
    font-size: var(--fs-xs);
  }

  .cl-icon-btn {
    width: 28px;
    height: 28px;
    border-radius: var(--radius-xs, 6px);
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    padding: 0;
    display: grid;
    place-items: center;
  }

  .cl-icon-btn:hover {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }

  .cl-main-value {
    font-size: calc(20px * var(--text-scale, var(--scale, 1)));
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
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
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
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .cl-raw {
    color: var(--text-dim);
  }

  .cl-total {
    padding-top: 6px;
    border-top: 1px solid var(--border);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .cl-total-partial {
    color: var(--text-dim);
  }

  .cl-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .cl-source {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .cl-copy-btn {
    height: 26px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  .cl-copy-btn:hover {
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-input));
  }

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
