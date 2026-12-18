<script lang="ts">
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { formatCount, type ReadParticipant } from "./ipc";
  import type { MessageSeenMenuRow } from "./menu.svelte";

  let { row, onopen }: { row: MessageSeenMenuRow; onopen: () => void } = $props();
  let participants = $state<ReadParticipant[] | null>(null);

  $effect(() => {
    const target = row;
    const controller = new AbortController();
    participants = null;
    void target.load(controller.signal).then((list) => {
      if (!controller.signal.aborted) participants = list;
    }).catch(() => {
      // Receipt availability is optional; the normal message-info action remains available.
    });
    return () => controller.abort();
  });
</script>

{#if participants !== null}
  <button
    type="button"
    role="menuitem"
    class="message-seen-row"
    tabindex="-1"
    disabled={participants.length === 0}
    aria-label={participants.length > 0 ? `Прочитали ${participants.length}. Открыть полный список` : "Прочитали 0"}
    onclick={onopen}
  >
    <span class="seen-avatars" aria-hidden="true">
      {#if participants.length > 0}
        {#each participants.slice(0, 3) as participant (participant.userId)}
          <span class="seen-avatar">
            <Avatar peerId={participant.userId} photoId={participant.photoId} title={participant.name} size={22} slot={row.slot} />
          </span>
        {/each}
      {:else}
        <Icon name="read" size={20} />
      {/if}
    </span>
    <span class="seen-label">Прочитали {formatCount(participants.length)}</span>
    {#if participants.length > 0}<Icon name="chevron-right" size={16} />{/if}
  </button>
{/if}

<style>
  .message-seen-row {
    display: flex;
    align-items: center;
    gap: 9px;
    flex: none;
    width: 100%;
    box-sizing: border-box;
    min-height: 38px;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--bg-raised);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .message-seen-row:hover { background: var(--bg-hover); }
  .message-seen-row:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .message-seen-row:disabled { color: var(--text-dim); cursor: default; }
  .message-seen-row:disabled:hover { background: var(--bg-raised); }
  .seen-avatars { display: flex; align-items: center; flex: none; padding-right: 2px; }
  .seen-avatar { display: flex; border-radius: 50%; box-shadow: 0 0 0 2px var(--bg-raised); }
  .seen-avatar + .seen-avatar { margin-left: -7px; }
  .seen-label { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
