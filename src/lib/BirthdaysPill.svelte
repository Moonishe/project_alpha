<script lang="ts">
  import { tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import {
    formatBirthdayShort,
    nearestBirthdays,
    turnsAge,
    type BirthdayEntry,
    type UpcomingBirthday,
  } from "./birthdays";
  import { upcomingBirthdays } from "./ipc";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { squish } from "./liquidGlass";
  import { layerAboveBirthdaysOpen, trapFocusInContainer } from "./overlay";
  import { settings } from "./settings.svelte";

  let {
    slot = undefined,
    online = true,
    onopenchat,
    compactChip = false,
  }: {
    slot?: string;
    online?: boolean;
    onopenchat: (peerId: number) => void;
    compactChip?: boolean;
  } = $props();

  let rawEntries = $state.raw<BirthdayEntry[]>([]);
  let refDate = $state<Date>(new Date());
  let open = $state(false);
  let loading = $state(false);
  let loadError = $state(false);
  let hasLoaded = $state(false);
  let needsReconnectRefresh = $state(false);
  let fetchSeq = 0;
  let lastSlot: string | undefined = undefined;
  let slotInitialized = false;
  // svelte-ignore state_referenced_locally
  let prevOnline = online;
  let wrapEl = $state<HTMLDivElement>();
  let popoverEl = $state<HTMLDivElement>();
  let pillBtn = $state<HTMLButtonElement>();

  function localDayKey(d: Date): string {
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }

  $effect(() => {
    let midnightTimer: ReturnType<typeof setTimeout> | null = null;

    const refreshIfDayChanged = () => {
      const now = new Date();
      if (localDayKey(now) !== localDayKey(refDate)) {
        refDate = now;
      }
    };

    const scheduleMidnight = () => {
      if (midnightTimer !== null) clearTimeout(midnightTimer);
      const now = new Date();
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 250);
      const delay = Math.max(1000, Math.min(86_400_000, nextMidnight.getTime() - now.getTime()));
      midnightTimer = setTimeout(() => {
        midnightTimer = null;
        refreshIfDayChanged();
        scheduleMidnight();
      }, delay);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshIfDayChanged();
    };

    scheduleMidnight();
    window.addEventListener("focus", refreshIfDayChanged);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      if (midnightTimer !== null) {
        clearTimeout(midnightTimer);
        midnightTimer = null;
      }
      window.removeEventListener("focus", refreshIfDayChanged);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });

  $effect(() => {
    if (open && popoverEl) {
      void tick().then(() => {
        if (open && popoverEl && !popoverEl.contains(document.activeElement)) {
          popoverEl.focus();
        }
      });
    }
  });

  function fetchBirthdays(targetSlot: string | undefined, preserveExisting: boolean) {
    if (!settings.showBirthdaysPill) return;
    const seq = ++fetchSeq;
    if (!preserveExisting) {
      rawEntries = [];
      hasLoaded = false;
    }
    loading = true;
    upcomingBirthdays(targetSlot).then(
      (list) => {
        if (seq !== fetchSeq || targetSlot !== slot || !settings.showBirthdaysPill) return;
        const normalized = Array.isArray(list) ? list : [];
        refDate = new Date();
        rawEntries = normalized;
        loading = false;
        loadError = false;
        hasLoaded = true;
        // Backend can return an empty list during transient offline state; refresh once online returns.
        needsReconnectRefresh = !online && normalized.length === 0;
      },
      () => {
        if (seq !== fetchSeq || targetSlot !== slot || !settings.showBirthdaysPill) return;
        loading = false;
        loadError = true;
        needsReconnectRefresh = true;
      },
    );
  }

  $effect(() => {
    const activeSlot = slot;
    if (!settings.showBirthdaysPill) {
      fetchSeq += 1;
      open = false;
      rawEntries = [];
      loading = false;
      loadError = false;
      hasLoaded = false;
      needsReconnectRefresh = false;
      slotInitialized = false;
      lastSlot = activeSlot;
      return;
    }
    if (!slotInitialized || activeSlot !== lastSlot) {
      slotInitialized = true;
      lastSlot = activeSlot;
      open = false;
      loadError = false;
      needsReconnectRefresh = false;
      fetchBirthdays(activeSlot, false);
    }
    return () => {
      fetchSeq += 1;
    };
  });

  $effect(() => {
    const isOnlineNow = online;
    const reconnected = isOnlineNow && !prevOnline;
    prevOnline = isOnlineNow;
    if (reconnected && settings.showBirthdaysPill && (loadError || needsReconnectRefresh || !hasLoaded)) {
      fetchBirthdays(slot, true);
    }
  });

  $effect(() => {
    const onBrowserOnline = () => {
      if (settings.showBirthdaysPill && online && (loadError || needsReconnectRefresh || !hasLoaded)) {
        fetchBirthdays(slot, true);
      }
    };
    window.addEventListener("online", onBrowserOnline);
    return () => {
      window.removeEventListener("online", onBrowserOnline);
    };
  });

  const upcoming = $derived(nearestBirthdays(rawEntries, 30, refDate));

  type BirthdayGroup = {
    key: number;
    dateLabel: string;
    items: UpcomingBirthday[];
  };

  function formatDateHeading(entry: UpcomingBirthday, now: Date): string {
    const label = formatBirthdayShort(entry, now);
    if (label === "сегодня") return "Сегодня";
    if (label === "завтра") return "Завтра";
    return label;
  }

  function yearsWord(age: number): string {
    const tens = age % 100;
    const ones = age % 10;
    if (tens >= 11 && tens <= 14) return "лет";
    if (ones === 1) return "год";
    if (ones >= 2 && ones <= 4) return "года";
    return "лет";
  }

  function ageSubtitle(entry: UpcomingBirthday, now: Date): string | null {
    const age = turnsAge(entry, now);
    if (age === null) return null;
    const verb = entry.daysUntil === 0 ? "Исполняется" : "Исполнится";
    return `${verb} ${age} ${yearsWord(age)}`;
  }

  const groups = $derived.by<BirthdayGroup[]>(() => {
    const out: BirthdayGroup[] = [];
    let current: BirthdayGroup | null = null;
    for (const entry of upcoming) {
      if (!current || current.key !== entry.daysUntil) {
        current = {
          key: entry.daysUntil,
          dateLabel: formatDateHeading(entry, refDate),
          items: [],
        };
        out.push(current);
      }
      current.items.push(entry);
    }
    return out;
  });

  const pillGroups = $derived(groups.slice(0, compactChip ? 1 : 2));
  let popoverStyle = $state("");

  function placePopover() {
    const btn = pillBtn;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const m = 8;
    const width = Math.min(300, Math.max(200, window.innerWidth - m * 2));
    const height = popoverEl?.offsetHeight ?? 260;
    const below = r.bottom + 6;
    const rawTop =
      below + height > window.innerHeight - m && r.top - 6 - height > m
        ? r.top - 6 - height
        : below;
    const top = Math.max(m, Math.min(rawTop, Math.max(m, window.innerHeight - height - m)));
    const left = Math.min(Math.max(m, r.left), Math.max(m, window.innerWidth - width - m));
    popoverStyle = `top:${Math.round(top)}px;left:${Math.round(left)}px;width:${Math.round(width)}px;`;
  }

  $effect(() => {
    if (!open || !compactChip) {
      popoverStyle = "";
      return;
    }
    const reposition = () => placePopover();
    placePopover();
    void tick().then(() => {
      if (open) reposition();
    });
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(reposition) : null;
    if (ro && pillBtn) ro.observe(pillBtn);
    if (ro && popoverEl) ro.observe(popoverEl);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  });

  $effect(() => {
    if (open && (!settings.showBirthdaysPill || pillGroups.length === 0)) {
      open = false;
    }
  });

  function openPerson(peerId: number) {
    open = false;
    onopenchat(peerId);
  }

  function onDocPointerDown(event: PointerEvent) {
    if (!open || !wrapEl) return;
    if (!wrapEl.contains(event.target as Node)) {
      open = false;
    }
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (!open) return;
    if (layerAboveBirthdaysOpen()) return;
    if (event.key === "Tab") {
      trapFocusInContainer(event, popoverEl);
      return;
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open = false;
    void tick().then(() => pillBtn?.focus());
  }
</script>

<svelte:document onpointerdowncapture={onDocPointerDown} />
<svelte:window onkeydowncapture={onWindowKeydown} />

{#if settings.showBirthdaysPill && (pillGroups.length > 0 || loadError)}
  <div class="bday-wrap" class:compact={compactChip} bind:this={wrapEl}>
    {#if pillGroups.length > 0}
    <button
      type="button"
      class="bday-pill"
      class:open
      bind:this={pillBtn}
      use:squish={{ scale: 0.96 }}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Дни рождения: ${pillGroups.map((group) => group.dateLabel).join(", ")}`}
      onclick={() => (open = !open)}
    >
      {#each pillGroups as group, i (group.key)}
        {#if i > 0}
          <span class="bday-sep" aria-hidden="true"></span>
        {/if}
        <span class="bday-seg" data-days-until={group.key}>
          {#if i === 0}<Icon name="cake" size={15} tone="solid" />{/if}
          <span class="bday-label" class:secondary={i > 0}>
            {group.dateLabel}
          </span>
          <span class="bday-avas" aria-hidden="true">
            {#each group.items.slice(0, pillGroups.length > 1 ? 2 : 3) as person (person.peerId)}
              <span class="bday-ava">
                <Avatar peerId={person.peerId} photoId={person.photoId} title={person.name} size={18} {slot} />
              </span>
            {/each}
          </span>
        </span>
      {/each}
    </button>

    {#if open}
      <div
        class="bday-popover glass-panel"
        class:anchored={compactChip}
        style={compactChip ? popoverStyle : undefined}
        role="dialog"
        tabindex="-1"
        bind:this={popoverEl}
        aria-label="Ближайшие дни рождения"
      >
        <div class="bday-head">Дни рождения</div>
        {#if loadError}
          <div class="bday-error-bar" role="alert">
            <span>Не удалось обновить</span>
            <button
              type="button"
              class="bday-retry-inline"
              disabled={loading}
              onclick={() => fetchBirthdays(slot, true)}
            >
              {loading ? "Обновление…" : "Повторить"}
            </button>
          </div>
        {/if}
        <div class="bday-list">
          {#each groups as group (group.key)}
            <div class="bday-group">
              <div class="bday-date">{group.dateLabel}</div>
              {#each group.items as person (person.peerId)}
                {@const subtitle = ageSubtitle(person, refDate)}
                <button
                  type="button"
                  class="bday-row"
                  use:squish={{ scale: 0.98 }}
                  onclick={() => openPerson(person.peerId)}
                >
                  <Avatar peerId={person.peerId} photoId={person.photoId} title={person.name} size={32} {slot} />
                  <span class="bday-info">
                    <span class="bday-name">{sanitizeDisplayLabel(person.name)}</span>
                    {#if subtitle}
                      <span class="bday-age">{subtitle}</span>
                    {/if}
                  </span>
                </button>
              {/each}
            </div>
          {/each}
        </div>
      </div>
    {/if}
    {:else}
      <button
        type="button"
        class="bday-pill bday-retry"
        disabled={loading}
        use:squish={{ scale: 0.96 }}
        aria-label="Не удалось загрузить дни рождения. Повторить"
        onclick={() => fetchBirthdays(slot, true)}
      >
        <Icon name="cake" size={15} tone="solid" />
        <span class="bday-label">{loading ? "Загрузка…" : "Дни рождения · Повторить"}</span>
      </button>
    {/if}
  </div>
{/if}

<style>
  .bday-wrap {
    position: relative;
    flex: none;
    padding: 0 12px 8px;
  }

  .bday-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    padding: 5px 10px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid var(--contour-edge);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 7%) 0%, rgb(255 255 255 / 1.5%) 100%),
      rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.30));
    box-shadow:
      inset 0 1px 0 var(--contour-mid),
      0 2px 6px rgb(0 0 0 / 16%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.2;
    transition: background-color 150ms ease, box-shadow 150ms ease;
  }

  .bday-pill:hover,
  .bday-pill.open {
    background-color: rgb(var(--glass-rgb, 16 22 34) / calc(var(--glass-surface-alpha, 0.3) + 0.14));
  }

  :global(:root[data-theme="light"]) .bday-pill {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(255 255 255 / 66%) 100%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 95%),
      0 2px 6px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .bday-pill:hover,
  :global(:root[data-theme="light"]) .bday-pill.open {
    background: rgb(255 255 255 / 94%);
  }

  :global(:root[data-eco="true"]) .bday-pill,
  :global(:root[data-hq="false"]) .bday-pill {
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
  }

  :global(:root[data-eco="true"]) .bday-pill:hover,
  :global(:root[data-eco="true"]) .bday-pill.open,
  :global(:root[data-hq="false"]) .bday-pill:hover,
  :global(:root[data-hq="false"]) .bday-pill.open {
    background: var(--bg-hover);
  }

  @media (prefers-reduced-transparency: reduce) {
    .bday-pill {
      background: var(--bg-input);
      border: 1px solid var(--contour-edge);
    }

    .bday-pill:hover,
    .bday-pill.open {
      background: var(--bg-hover);
    }
  }

  .bday-seg {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .bday-sep {
    width: 1px;
    height: 14px;
    flex: none;
    background: color-mix(in srgb, var(--contour-top) 48%, transparent);
  }

  .bday-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    unicode-bidi: isolate;
  }

  .bday-label.secondary {
    color: var(--text-dim-glass, var(--text-dim));
    font-weight: 600;
  }

  .bday-avas {
    display: inline-flex;
    align-items: center;
    flex: none;
  }

  .bday-ava {
    display: flex;
    border-radius: 50%;
    box-shadow: 0 0 0 1.5px rgb(var(--glass-rgb, 16 22 34) / 85%);
  }

  :global(:root[data-theme="light"]) .bday-ava {
    box-shadow: 0 0 0 1.5px rgb(255 255 255 / 94%);
  }

  :global(:root[data-eco="true"]) .bday-ava,
  :global(:root[data-hq="false"]) .bday-ava {
    box-shadow: 0 0 0 1.5px var(--bg-input);
  }

  .bday-ava + .bday-ava {
    margin-left: -6px;
  }

  .bday-popover {
    position: absolute;
    top: calc(100% - 2px);
    left: 10px;
    right: 10px;
    z-index: var(--z-popover, 20);
    max-width: 296px;
    max-height: min(320px, calc(100vh - 160px));
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-card, 22px);
    overflow: hidden;
    transform-origin: top left;
    animation: bday-pop-in 150ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes bday-pop-in {
    from {
      transform: translateY(-4px) scale(0.97);
    }
    to {
      transform: none;
    }
  }

  :global(:root[data-eco="true"]) .bday-popover {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .bday-pill {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .bday-popover {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .bday-pill {
      transition: none;
    }
    .bday-popover {
      animation: none;
    }
  }

  .bday-head {
    flex: none;
    padding: 12px 16px 8px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    border-bottom: 1px solid var(--contour-edge);
  }

  .bday-error-bar {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 12px;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim-glass, var(--text-dim));
    border-bottom: 1px solid var(--contour-edge);
  }

  .bday-retry-inline {
    flex: none;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--accent);
    font-size: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .bday-retry-inline:hover:enabled {
    background: var(--bg-hover);
  }

  .bday-list {
    min-height: 0;
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .bday-group {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .bday-date {
    padding: 4px 8px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim-glass, var(--text-dim));
  }

  .bday-row {
    width: 100%;
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px;
    border: none;
    border-radius: 12px;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .bday-row:hover {
    background: var(--bg-hover);
  }

  .bday-info {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .bday-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .bday-age {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim-glass, var(--text-dim));
  }

  .bday-wrap.compact {
    padding: 0;
    display: inline-flex;
    align-items: center;
    min-width: 0;
  }

  .bday-wrap.compact .bday-pill {
    min-height: 28px;
    padding: 3px 10px;
    gap: 6px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    background: var(--bg-input);
    border: 1px solid var(--border);
    box-shadow: none;
  }

  .bday-wrap.compact .bday-pill:hover,
  .bday-wrap.compact .bday-pill.open {
    background: var(--hover-quiet, var(--bg-hover));
  }

  .bday-wrap.compact .bday-sep {
    height: 12px;
  }

  .bday-wrap.compact .bday-ava {
    box-shadow: 0 0 0 1.5px var(--bg-input);
  }

  .bday-popover.anchored {
    position: fixed;
    right: auto;
    z-index: var(--z-popover, 20);
    max-width: min(300px, calc(100vw - 16px));
    max-height: min(60vh, 360px);
    overflow: hidden;
  }
</style>
