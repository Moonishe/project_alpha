<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api, formatCount, type ProfileCommonGroup } from "./ipc";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { screenMask } from "./streamer";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";

  let { slot, peerId, count, current, onopenchat }: {
    slot: string;
    peerId: number;
    count: number;
    current: () => boolean;
    onopenchat: (target: ProfileCommonGroup & { kind: "group" }) => void;
  } = $props();

  const listId = $props.id();
  const mask = screenMask();
  const available = $derived(!mask.enabled() && current());
  let open = $state(false);
  let loading = $state(false);
  let failed = $state(false);
  let groups = $state.raw<ProfileCommonGroup[]>([]);
  let next = $state<number | null>(0);
  let list = $state<HTMLElement>();
  let trigger = $state<HTMLButtonElement>();
  let request = 0;
  const visited = new Set<number>();

  $effect(() => {
    // Never carry a list or its pagination cursor into another profile visit.
    void slot;
    void peerId;
    void available;
    request++;
    open = loading = failed = false;
    groups = [];
    next = 0;
    visited.clear();
  });
  onDestroy(() => { request++; });

  function toggle() {
    if (!available || !current()) return;
    open = !open;
    if (!open) {
      request++;
      loading = false;
    } else if (next === 0 || failed) {
      void load();
    }
  }

  export function close() {
    if (!open || !available || !current()) return false;
    toggle();
    void tick().then(() => {
      if (available && !open) trigger?.focus({ preventScroll: true });
    });
    return true;
  }

  async function load(event?: MouseEvent) {
    if (!available || !current() || !open || loading || next === null) return;
    const from = next;
    const job = ++request;
    const valid = () => request === job && open && current() && !mask.enabled();
    const origin = event?.currentTarget;
    const focusAfter = event?.detail === 0 && document.activeElement === origin;
    const before = groups.length;
    loading = true;
    failed = false;
    try {
      const page = await api.profileCommonGroups(peerId, slot, from);
      if (!valid()) return;
      visited.add(from);
      const merged = new Map(groups.map((item) => [item.id, item]));
      for (const item of page.groups) {
        const title = sanitizeDisplayLabel(item.title).trim() || "Группа";
        merged.set(item.id, { ...item, title });
      }
      groups = [...merged.values()];
      next = page.nextMaxId && !visited.has(page.nextMaxId) ? page.nextMaxId : null;
    } catch {
      if (valid()) failed = true;
    } finally {
      if (valid()) loading = false;
    }
    if (focusAfter && valid()) {
      await tick();
      if (valid() && (document.activeElement === document.body || document.activeElement === origin)) {
        const rows = list?.querySelectorAll<HTMLButtonElement>(".group");
        (rows?.[before] ?? list?.querySelector<HTMLButtonElement>(".more") ?? rows?.[before - 1])?.focus();
      }
    }
  }

  function visit(group: ProfileCommonGroup) {
    if (open && current() && !mask.enabled() && groups.includes(group)) {
      onopenchat({ ...group, kind: "group" });
    }
  }
</script>

{#if available}
  <div class="common-groups">
    <dt>
      <button bind:this={trigger} class="trigger" type="button" aria-expanded={open} aria-controls={listId} onclick={toggle}>
        <span class="symbol"><Icon name="users" size={20} /></span>
        <span class="name">Общие группы</span>
        <span class="profile-group-count">{formatCount(count)}</span>
        <span class="arrow" class:open aria-hidden="true"><Icon name="chevron-right" size={16} /></span>
      </button>
    </dt>
    <dd id={listId} hidden={!open} bind:this={list} aria-busy={loading}>
      {#if open}
        {#each groups as group (group.id)}
          <button class="group" type="button" onclick={() => visit(group)} aria-label={group.title}>
            <span aria-hidden="true"><Avatar peerId={group.id} photoId={group.photoId} title={group.title} size={28} {slot} /></span>
            <bdi class="name" title={group.title}>{group.title}</bdi>
          </button>
        {/each}
        {#if failed}
          <p role="alert">Не удалось загрузить общие группы</p>
        {:else if !loading && !groups.length && next === null}
          <p role="status">Нет доступных общих групп</p>
        {/if}
        {#if next !== null}
          <button class="more" type="button" aria-disabled={loading} onclick={load}>
            {loading ? "Загрузка…" : failed ? "Повторить" : "Показать ещё"}
          </button>
        {/if}
      {/if}
    </dd>
  </div>
{/if}

<style>
  .common-groups { container: common-group-row / inline-size; min-width: 0; font-size: var(--fs-md); }
  dt, dd { margin: 0; }
  button {
    display: flex;
    width: 100%;
    align-items: center;
    gap: var(--profile-row-gap, 10px);
    min-width: 0;
    cursor: pointer;
    text-align: left;
    font: inherit;
    color: var(--text);
    border: 0;
    background: transparent;
    padding: 7px var(--profile-row-inset, 10px);
    border-radius: var(--radius-sm, 10px);
  }
  button:hover:not([aria-disabled="true"]) { background: var(--hover-quiet, var(--field-bg)); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .symbol, .arrow { display: grid; place-items: center; color: var(--text-dim); }
  .symbol {
    flex: 0 0 var(--profile-row-icon-size, 29px);
    height: var(--profile-row-icon-size, 29px);
    border-radius: var(--radius-sm, 10px);
    background: var(--profile-row-icon-bg, var(--hover-quiet));
    color: var(--profile-row-icon-fg, var(--text-dim));
  }
  .trigger { align-items: center; }
  .trigger .name { font-size: var(--fs-md); line-height: 1.32; text-align: start; }
  .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .arrow { flex: none; margin-inline-start: calc(-.35 * var(--profile-row-gap, 10px)); }
  .arrow.open { transform: rotate(90deg); }
  .trigger[aria-expanded="true"] .symbol,
  .trigger:hover .symbol { background: color-mix(in srgb, var(--accent) 12%, transparent); color: var(--accent); }
  .trigger:hover .profile-group-count { color: var(--text); }
  .more { color: var(--accent); }
  p, .more[aria-disabled="true"] { color: var(--text-dim); }
  .group { padding: 5px 12px 5px 10px; gap: 7px; }
  .group .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .more, p { margin: 0; padding: 8px 12px 8px 45px; font-size: .93em; overflow-wrap: anywhere; }
  .more[aria-disabled="true"] { cursor: progress; }
  /* Prioritize the label and count over decoration when large text leaves
     too little space for two complete words. Keep the entire row clickable. */
  @container common-group-row (max-width: 10.75em) {
    .trigger .symbol { display: none; }
    .trigger { gap: 5px; }
  }
  @container profile-panel (max-width: 16em) {
    .more, p { padding-inline: 8px; }
  }
  @media (pointer: coarse) {
    .group, .more { min-height: var(--hit-touch); }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button {
      transition: background-color var(--dur-ui) var(--ease-ui), scale var(--dur-press) ease-out;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button:not([aria-disabled="true"]):active {
      scale: var(--press-scale-lg, 1);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .symbol {
      transition: background-color var(--dur-ui) var(--ease-ui), color var(--dur-ui) var(--ease-ui);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .arrow {
      transition: transform var(--dur-ui) var(--ease-ui);
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) dd:not([hidden]) {
      transition: opacity var(--dur-ui) var(--ease-ui), transform var(--dur-ui) var(--ease-ui);
    }
    @starting-style {
      :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) dd:not([hidden]) {
        opacity: 0; transform: translateY(-3px);
      }
    }
  }
</style>
