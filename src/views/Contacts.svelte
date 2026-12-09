<script lang="ts">
  import { onMount } from "svelte";
  import { api, describeError, isOnline, presenceText, type Contact } from "../lib/ipc";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import { downloadContactsVcf } from "../lib/vcfExport";
  import { showToast } from "../lib/notify.svelte";
  import Avatar from "../lib/Avatar.svelte";
  import Icon from "../lib/Icon.svelte";
  import VirtualList from "../lib/VirtualList.svelte";
  import { floatingWindow } from "../lib/floatingWindow";
  import { squish } from "../lib/liquidGlass";
  import { overlayAboveDrawerOpen } from "../lib/overlay";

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
    let cancelled = false;
    loading = true;
    error = "";
    contacts = [];
    api.contacts(accountSlot).then(
      (list) => {
        if (cancelled || accountSlot !== slot) return;
        contacts = list;
        loading = false;
      },
      (err) => {
        if (cancelled || accountSlot !== slot) return;
        error = describeError(err);
        loading = false;
      },
    );
    return () => {
      cancelled = true;
    };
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
    const outside = active === box || !box.contains(active);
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
    if (overlayAboveDrawerOpen(box)) return;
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

<div class="contacts-overlay">
  <div class="backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel-static picker"
    role="dialog"
    aria-modal="true"
    aria-label="Контакты"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "contacts", minWidth: 360, minHeight: 360 }}
  >
    <header class="contacts-head">
      <h2>Контакты</h2>
      <div class="contacts-actions">
        <button
          type="button"
          class="contacts-export-btn"
          disabled={loading || contacts.length === 0}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onclick={() => {
            if (downloadContactsVcf(contacts)) {
              showToast(`Экспортировано контактов: ${contacts.length}`, "ok");
            }
          }}
        >
          Экспорт .VCF
        </button>
        <button type="button" class="sheet-close-btn" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclose} aria-label="Закрыть">
          <Icon name="close" size={16} />
        </button>
      </div>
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
            <button class="contact" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => onpick(contact)}>
              <Avatar peerId={contact.id} photoId={contact.photoId} title={contact.title} size={42} {slot} />
              <span class="body">
                <span class="title">{sanitizeDisplayLabel(contact.title) || "Без имени"}</span>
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
</div>

<style>
  .contacts-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
  }

  .modal {
    position: relative;
    z-index: 1;
    width: min(400px, 100%);
    height: min(560px, calc(100dvh - 32px));
    max-height: calc(100dvh - 32px);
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
    padding: 12px 16px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
  }

  .contacts-actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .contacts-export-btn {
    height: 30px;
    padding: 0 11px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    border-radius: var(--radius-pill, 9999px);
    background: rgb(255 255 255 / 7%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  .contacts-export-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .contacts-export-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  :global(:root[data-theme="light"]) .contacts-export-btn {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  h2 {
    margin: 0;
    font-size: calc(17px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .search {
    width: auto;
    min-width: 0;
    margin: 8px 16px;
    height: 36px;
    padding: 0 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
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
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 16px;
    border: none;
    border-radius: 12px;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background 140ms ease, box-shadow 140ms ease;
  }

  .contact:hover {
    background: var(--bg-hover);
  }

  :global(:root[data-theme="light"]) .search {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .search:focus {
    border-color: var(--accent);
  }

  :global(:root[data-reduced-motion="true"]) .contact {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .contact {
      transition: none;
    }
  }

  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .title {
    max-width: 100%;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .status {
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .status.online {
    color: var(--accent);
  }
</style>
