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
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { squish } from "./liquidGlass";
  import { layerAboveBirthdaysOpen, trapFocusInContainer } from "./overlay";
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
  let popoverEl = $state<HTMLDivElement>();
  let pillBtn = $state<HTMLButtonElement>();

  $effect(() => {
    if (open && popoverEl) {
      void tick().then(() => {
        if (open && popoverEl && !popoverEl.contains(document.activeElement)) {
          popoverEl.focus();
        }
      });
    }
  });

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

  const pillGroups = $derived(groups.slice(0, 2));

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

{#if settings.showBirthdaysPill && pillGroups.length > 0}
  <div class="bday-wrap" bind:this={wrapEl}>
    <button
      type="button"
      class="bday-pill"
      class:open
      bind:this={pillBtn}
      use:squish={{ scale: 0.96 }}
      aria-haspopup="dialog"
      aria-expanded={open}
      onclick={() => (open = !open)}
    >
      {#each pillGroups as group, i (group.key)}
        {#if i > 0}
          <span class="bday-sep" aria-hidden="true"></span>
        {/if}
        <span class="bday-seg" data-days-until={group.key}>
          <span class="bday-label" class:secondary={i > 0}>
            {i === 0 ? `🎂 ${group.dateLabel}` : group.dateLabel}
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
      <div class="bday-popover glass-panel" role="dialog" tabindex="-1" bind:this={popoverEl} aria-label="Ближайшие дни рождения">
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
    z-index: var(--z-popover, 40);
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

  .bday-list {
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
</style>
