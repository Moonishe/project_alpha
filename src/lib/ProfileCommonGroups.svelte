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
        <span class="symbol"><Icon name="users" size={18} /></span>
        <span class="name">Общие группы</span>
        <span class="count">{formatCount(count)}</span>
        <span class="arrow" class:open><Icon name="chevron-right" size={16} /></span>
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
  dt, dd { margin: 0; }
  button {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 10px;
    min-width: 0;
    cursor: pointer;
    transition: background-color var(--dur-ui) var(--ease-ui);
    text-align: left;
    font: inherit;
    color: var(--text);
    border: 0;
    background: transparent;
    padding: 7px 12px;
    border-radius: var(--radius-sm, 10px);
  }
  button:hover:not([aria-disabled="true"]) { background: var(--hover-quiet, var(--field-bg)); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .symbol, .arrow { display: grid; place-items: center; color: var(--text-dim); }
  .symbol { flex: 0 0 23px; height: 25px; }
  .name { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .arrow { margin-left: -6px; transition: transform var(--dur-ui) var(--ease-ui); }
  .arrow.open { transform: rotate(90deg); }
  .trigger[aria-expanded="true"] .symbol, .more { color: var(--accent); }
  .count, p, .more[aria-disabled="true"] { color: var(--text-dim); }
  .count { font-variant-numeric: tabular-nums; }
  .group { padding: 5px 12px 5px 10px; gap: 7px; }
  .group .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .more, p { margin: 0; padding: 8px 12px 8px 45px; font-size: .93em; overflow-wrap: anywhere; }
  .more[aria-disabled="true"] { cursor: progress; }
  @container profile-panel (max-width: 16em) {
    .trigger { gap: 6px; padding-inline: 8px; }
    .arrow { margin-left: -3px; }
    .more, p { padding-inline: 8px; }
  }
  @media (prefers-reduced-motion: no-preference) {
    dd:not([hidden]) { transition: opacity var(--dur-ui) var(--ease-ui), transform var(--dur-ui) var(--ease-ui); }
    @starting-style { dd:not([hidden]) { opacity: 0; transform: translateY(-3px); } }
  }
  @media (prefers-reduced-motion: reduce) { .arrow, button { transition: none; } }
</style>
