<script lang="ts">
  import Icon from "./Icon.svelte";
  import { accountJobIsCurrent, describeError, startAccountJob } from "./ipc";
  import { RESTRICTION_LABELS, type ModerationIdentity, type RestrictionRow } from "./moderation";
  import { loadRestrictions } from "./moderation.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";

  let { slot, peerId }: { slot: string; peerId: number } = $props();
  let open = $state(false);
  let permitted = $state<boolean | null>(null);
  let loading = $state(false);
  let error = $state("");
  let nextOffset = $state<number | null>(0);
  let rows = $state.raw<RestrictionRow[]>([]);
  let visit: ReturnType<typeof startAccountJob> | null = null;
  let retryRefresh = $state(false);
  const date = new Intl.DateTimeFormat("ru-RU", {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });

  $effect(() => {
    void peerId;
    visit = startAccountJob(slot);
    open = false;
    permitted = null;
    loading = false;
    error = "";
    nextOffset = 0;
    rows = [];
    retryRefresh = false;
    return () => { visit = null; };
  });

  function displayIdentity(identity: ModerationIdentity): string {
    const name = sanitizeDisplayLabel(identity.name ?? "").trim();
    const username = sanitizeDisplayLabel(identity.username ?? "").trim();
    return name || (username ? `@${username}` : "");
  }

  function actorText(actor: ModerationIdentity | null): string {
    if (!actor) return "Администратор неизвестен";
    return displayIdentity(actor) || `Администратор неизвестен (ID ${actor.id})`;
  }

  async function loadMore(refresh = false): Promise<void> {
    const offset = refresh ? 0 : nextOffset;
    if (loading || offset === null) return;
    const currentPeer = peerId;
    const job = visit;
    if (!job) return;
    const current = () => visit === job && currentPeer === peerId && slot === job.slot && accountJobIsCurrent(job);
    if (!current()) return;
    error = "";
    loading = true;
    try {
      const page = await loadRestrictions(job.slot, currentPeer, offset);
      if (!current()) return;
      permitted = page.permitted;
      nextOffset = page.permitted && page.nextOffset !== null && page.nextOffset > offset ? page.nextOffset : null;
      if (!page.permitted) {
        rows = [];
        return;
      }
      const merged = new Map((refresh ? [] : rows).map((row) => [row.target.id, row]));
      for (const row of page.rows) merged.set(row.target.id, row);
      rows = [...merged.values()];
    } catch (reason) {
      if (current()) {
        retryRefresh = refresh;
        error = describeError(reason);
      }
    } finally {
      if (current()) loading = false;
    }
  }

  function toggle() {
    open = !open;
    if (open && permitted === null) void loadMore();
  }
</script>

<section class="restrictions">
  <button type="button" class="toggle" aria-expanded={open} onclick={toggle}>
    <Icon name="users" size={18} />
    <span>Ограничения участников</span>
    <small>{open ? "Скрыть" : "Показать"}</small>
  </button>
  {#if open}
    <div class="content">
      {#if permitted === false}
        <p>Список доступен администраторам с правом ограничивать участников.</p>
      {:else if rows.length > 0}
        <ul>
          {#each rows as row (row.target.id)}
            {@const rights = row.rights.map((key) => RESTRICTION_LABELS[key]).filter(Boolean)}
            <li>
              <strong>{displayIdentity(row.target) || `Участник ID ${row.target.id}`}</strong>
              <div>{row.removed ? "Доступ к чату закрыт" : "Действия ограничены"} · {actorText(row.actor)}</div>
              {#if row.appliedAt > 0}
                <div>{date.format(row.appliedAt * 1000)} · {row.untilDate === null ? "Бессрочно" : `до ${date.format(row.untilDate * 1000)}`}</div>
              {/if}
              <div>{rights.length > 0 ? rights.join(", ") : "Детали ограничения недоступны"}</div>
            </li>
          {/each}
        </ul>
      {:else if permitted && nextOffset === null}
        <p>Активных ограничений нет.</p>
      {/if}
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      {#if loading}
        <p role="status">Загрузка…</p>
      {:else}
        {#if error}
          <button type="button" class="more" onclick={() => void loadMore(retryRefresh)}>Повторить</button>
        {:else if nextOffset !== null && permitted}
          <button type="button" class="more" onclick={() => void loadMore()}>Показать ещё</button>
        {/if}
        {#if permitted !== null && !(error && retryRefresh)}
          <button type="button" class="more" onclick={() => void loadMore(true)}>Обновить список</button>
        {/if}
      {/if}
    </div>
  {/if}
</section>

<style>
  .restrictions { margin: 0 var(--info-gutter, 0) 12px; border: 1px solid var(--contour-edge); background: var(--bg-input); border-radius: var(--radius-control, 12px); overflow-wrap: anywhere; }
  .toggle {
    width: 100%; padding: 11px 12px; display: flex; align-items: center; gap: 10px;
    border: 0; border-radius: inherit; background: transparent; color: var(--text);
    text-align: left; cursor: pointer; font: inherit;
  }
  .toggle:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
  .toggle > span { min-width: 0; overflow-wrap: anywhere; }
  small { margin-inline-start: auto; }
  @container profile-panel (max-width: 25em) {
    .toggle { display: grid; grid-template-columns: auto minmax(0, 1fr); row-gap: 2px; }
    small { grid-column: 2; margin-inline-start: 0; color: var(--accent); }
  }
  .content { padding: 2px 12px 12px; color: var(--text-dim); font-size: calc(13px * var(--text-scale, var(--scale, 1))); }
  p, ul { margin: 0; }
  ul { list-style: none; padding: 0; }
  li { padding: 8px 0; overflow-wrap: anywhere; }
  li + li { border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent); }
  strong { display: block; color: var(--text); }
  .more { margin-top: 6px; border: 0; padding: 6px 10px; border-radius: 8px; background: none; color: var(--accent); cursor: pointer; }
  .error { color: var(--danger); }
</style>
