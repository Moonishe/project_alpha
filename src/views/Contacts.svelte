<script lang="ts">
  import { onMount } from "svelte";
  import { api, describeError, isOnline, presenceText, type Contact } from "../lib/ipc";
  import Avatar from "../lib/Avatar.svelte";
  import Icon from "../lib/Icon.svelte";
  import VirtualList from "../lib/VirtualList.svelte";

  let {
    now,
    onpick,
    onclose,
    slot,
  }: {
    /** Unix seconds, for the presence lines. */
    now: number;
    onpick: (contact: Contact) => void;
    onclose: () => void;
    /** Account identity for the slot-bound contacts read. */
    slot?: string;
  } = $props();

  let contacts = $state.raw<Contact[]>([]);
  let loading = $state(true);
  let error = $state("");
  let query = $state("");
  let box = $state<HTMLDivElement>();
  let input = $state<HTMLInputElement>();
  let invoker: HTMLElement | null = null;

  $effect(() => {
    // Re-runs when the account changes; reads the slot inside the effect so a
    // remount/switch never fetches the previous account's contacts.
    const accountSlot = slot;
    api.contacts(accountSlot).then(
      (list) => {
        contacts = list;
        loading = false;
      },
      (err) => {
        error = describeError(err);
        loading = false;
      },
    );
  });

  const shown = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return contacts;
    return contacts.filter((contact) => contact.title.toLocaleLowerCase().includes(needle));
  });

  // Focus enters on open and returns to the invoking element on close, like Confirm.
  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  // Capture + stopImmediatePropagation, like Confirm: a voice recorder may be
  // live underneath, and its window bubble Escape handler must not fire.
  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="backdrop" onclick={onclose} role="presentation"></div>
<div
  class="modal glass-panel picker"
  role="dialog"
  aria-modal="true"
  aria-label="Контакты"
  tabindex="-1"
  bind:this={box}
>
  <header class="contacts-head">
    <h2>Контакты</h2>
    <button type="button" class="close" onclick={onclose} aria-label="Закрыть">
      <Icon name="close" size={16} />
    </button>
  </header>
  <input class="search" type="search" bind:this={input} bind:value={query} placeholder="Поиск" spellcheck="false" />
  <div class="list">
    {#if error}
      <p class="error">{error}</p>
    {:else if shown.length === 0}
      <p class="dim note">{loading ? "Загрузка…" : query ? "Ничего не найдено" : "Контактов нет"}</p>
    {:else}
      <VirtualList items={shown} rowHeight={58} key={(contact) => contact.id}>
        {#snippet row(contact)}
          <button class="contact" onclick={() => onpick(contact)}>
            <Avatar peerId={contact.id} photoId={contact.photoId} title={contact.title} size={42} />
            <span class="body">
              <span class="title">{contact.title || "Без имени"}</span>
              <span class="status" class:online={isOnline(contact.presence, now)}
                >{presenceText(contact.presence, now)}</span
              >
            </span>
          </button>
        {/snippet}
      </VirtualList>
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim);
  }

  .modal {
    position: fixed;
    inset: 50% auto auto 50%;
    z-index: calc(var(--z-modal, 50) + 1);
    width: min(400px, calc(100% - 32px));
    height: min(560px, calc(100dvh - 32px));
    max-height: calc(100dvh - 32px);
    transform: translate(-50%, -50%);
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-sheet, 22px);
    /* clip, not hidden: focusing the search field must not scroll it sideways. */
    overflow: clip;
  }

  .contacts-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 12px 10px 18px;
    border-bottom: 1px solid var(--contour-edge);
  }

  h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
  }

  .close {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .close:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .search {
    min-width: 0;
    margin: 10px 14px;
    height: 36px;
    padding: 0 12px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--radius-control, 12px);
    background: var(--bg-input);
  }

  .search:focus {
    border-color: var(--accent);
  }

  .list {
    flex: 1;
    min-height: 0;
  }

  .note,
  .error {
    margin: 0;
    padding: 16px;
    text-align: center;
  }

  .contact {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 14px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .contact:hover {
    background: var(--bg-hover);
  }

  .body {
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .title {
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .status {
    color: var(--text-dim);
    font-size: 13px;
  }

  .status.online {
    color: var(--accent);
  }
</style>
