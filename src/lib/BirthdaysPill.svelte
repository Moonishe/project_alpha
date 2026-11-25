<script lang="ts">
  import { tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import {
    formatBirthdayShort,
    nearestBirthdays,
    turnsAge,
    type BirthdayEntry,
    type UpcomingBirthday,
  } from "./birthdays";
  import { upcomingBirthdays } from "./ipc";
  import { liquidGlass, squish } from "./liquidGlass";
  import { layerAboveBirthdaysOpen } from "./overlay";
  import { settings } from "./settings.svelte";

  let {
    slot = undefined,
    onopenchat,
  }: {
    slot?: string;
    onopenchat: (peerId: number) => void;
  } = $props();

  let rawEntries = $state.raw<BirthdayEntry[]>([]);
  let refDate = $state<Date>(new Date());
  let open = $state(false);
  let wrapEl = $state<HTMLDivElement>();
  let pillBtn = $state<HTMLButtonElement>();

  $effect(() => {
    const activeSlot = slot;
    open = false;
    if (!settings.showBirthdaysPill) {
      rawEntries = [];
      return;
    }
    let live = true;
    upcomingBirthdays(activeSlot).then(
      (list) => {
        if (!live) return;
        refDate = new Date();
        rawEntries = Array.isArray(list) ? list : [];
      },
      () => {
        if (!live) return;
        rawEntries = [];
      },
    );
    return () => {
      live = false;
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

  const pillText = $derived.by(() => {
    if (upcoming.length === 0) return "";
    return `🎂 ${formatDateHeading(upcoming[0], refDate)}`;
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
    if (!open || event.key !== "Escape") return;
    if (layerAboveBirthdaysOpen()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open = false;
    void tick().then(() => pillBtn?.focus());
  }
</script>

<svelte:document onpointerdowncapture={onDocPointerDown} />
<svelte:window onkeydowncapture={onWindowKeydown} />

{#if settings.showBirthdaysPill && upcoming.length > 0}
  <div class="bday-wrap" bind:this={wrapEl}>
    <button
      type="button"
      class="bday-pill glass-surface"
      class:open
      bind:this={pillBtn}
      use:liquidGlass={{ tier: "capsule", radius: 18 }}
      use:squish={{ scale: 0.96 }}
      aria-haspopup="dialog"
      aria-expanded={open}
      onclick={() => (open = !open)}
    >
      <span class="bday-label">{pillText}</span>
      <span class="bday-avas" aria-hidden="true">
        {#each upcoming.slice(0, 3) as person (person.peerId)}
          <span class="bday-ava">
            <Avatar peerId={person.peerId} photoId={person.photoId} title={person.name} size={18} />
          </span>
        {/each}
      </span>
    </button>

    {#if open}
      <div class="bday-popover glass-panel" role="dialog" tabindex="-1" aria-label="Ближайшие дни рождения">
        <div class="bday-head">Дни рождения</div>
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
                  <Avatar peerId={person.peerId} photoId={person.photoId} title={person.name} size={32} />
                  <span class="bday-info">
                    <span class="bday-name">{person.name}</span>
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
  </div>
{/if}

<style>
  .bday-wrap {
    position: relative;
    flex: none;
    padding: 0 10px 8px;
  }

  .bday-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: 100%;
    padding: 5px 10px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    line-height: 1.2;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .bday-pill:hover,
  .bday-pill.open {
    background: var(--bg-hover);
    border-color: var(--contour-top);
  }

  .bday-pill.glass-surface {
    background: color-mix(in srgb, var(--glass-bg-elevated) 72%, transparent);
  }

  .bday-pill.glass-surface:hover,
  .bday-pill.glass-surface.open {
    background: color-mix(in srgb, var(--glass-bg-elevated) 88%, transparent);
    border-color: var(--contour-top);
  }

  :global(:root[data-eco="true"]) .bday-pill.glass-surface,
  :global(:root[data-hq="false"]) .bday-pill.glass-surface {
    background: var(--bg-input);
  }

  :global(:root[data-eco="true"]) .bday-pill.glass-surface:hover,
  :global(:root[data-eco="true"]) .bday-pill.glass-surface.open,
  :global(:root[data-hq="false"]) .bday-pill.glass-surface:hover,
  :global(:root[data-hq="false"]) .bday-pill.glass-surface.open {
    background: var(--bg-hover);
  }

  @media (prefers-reduced-transparency: reduce) {
    .bday-pill.glass-surface {
      background: var(--bg-input);
    }

    .bday-pill.glass-surface:hover,
    .bday-pill.glass-surface.open {
      background: var(--bg-hover);
    }
  }

  .bday-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .bday-avas {
    display: inline-flex;
    align-items: center;
    flex: none;
  }

  .bday-ava {
    display: flex;
    border-radius: 50%;
    box-shadow: 0 0 0 1.5px var(--glass-panel-solid);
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
    max-height: 320px;
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-card, 22px);
    overflow: hidden;
  }

  @media (prefers-reduced-motion: reduce) {
    .bday-pill {
      transition: none;
    }
  }

  .bday-head {
    flex: none;
    padding: 12px 14px 8px;
    font-size: 13px;
    font-weight: 700;
    color: var(--text);
    border-bottom: 1px solid var(--contour-edge);
  }

  .bday-list {
    overflow-y: auto;
    padding: 6px;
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
    padding: 4px 8px 2px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-dim-glass, var(--text-dim));
  }

  .bday-row {
    width: 100%;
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
    gap: 1px;
  }

  .bday-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 600;
  }

  .bday-age {
    font-size: 11.5px;
    color: var(--text-dim-glass, var(--text-dim));
  }
</style>
