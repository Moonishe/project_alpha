<script lang="ts">
  import { onMount } from "svelte";
  import { focusVirtualRow } from "../lib/focusVirtualRow";
  import { api, describeError, isOnline, presenceText, type Contact } from "../lib/ipc";
  import { sanitizeDisplayLabel } from "../lib/textSanitize";
  import { downloadContactsVcf } from "../lib/vcfExport";
  import { showToast } from "../lib/notify.svelte";
  import Avatar from "../lib/Avatar.svelte";
  import { screenMask } from "../lib/streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  import Icon from "../lib/Icon.svelte";
  import VirtualList from "../lib/VirtualList.svelte";
  import { floatingWindow } from "../lib/floatingWindow";
  import { squish } from "../lib/liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "../lib/overlay";
  import { settings } from "../lib/settings.svelte";
  import { normalizeListQuery } from "../lib/listSearch";
  import { profileBackdropTransition, profileSheetTransition, startSheetIntro, startSheetOutro, watchSheetMotion } from "./profileMotion";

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
  let retry = $state(0);
  $effect(() => {
    void slot;
    query = "";
  });
  let box = $state<HTMLDivElement>();
  let input = $state<HTMLInputElement>();
  let invoker: HTMLElement | null = null;
  let picked = false;

  function introContacts(event: Event) {
    if (box?.hasAttribute("data-sheet-exiting")) {
      // A reopened sheet can reuse this component before its outro ends.
      // Its next cancel should restore the new opener, even after a pick.
      picked = false;
      const active = document.activeElement;
      if (active instanceof HTMLElement && !box.contains(active)) invoker = active;
    }
    startSheetIntro(event);
  }

  function pickContact(contact: Contact) {
    // Chat owns focus after navigation; restoring the contacts launcher on
    // unmount would pull focus away from the newly opened composer.
    picked = true;
    onpick(contact);
  }

  $effect(() => {
    // Re-runs when the account changes; reads the slot inside the effect so a
    // remount/switch never fetches the previous account's contacts.
    const accountSlot = slot;
    void retry;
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

  // Keep indices lazy and independent. A name search does not need every
  // number stripped and copied, and contacts belong to this slot only.
  const names = $derived(contacts.map(contact =>
    normalizeListQuery(sanitizeDisplayLabel(contact.title) || "Без имени"),
  ));
  const usernames = $derived(contacts.map(contact => contact.username?.toLowerCase() ?? ""));
  const phoneNumbers = $derived(contacts.map(contact => contact.phone?.replace(/\D/g, "") ?? ""));
  const shown = $derived.by(() => {
    const needle = normalizeListQuery(query);
    if (!needle) return contacts;
    const handle = needle.replace(/^@/, "");
    const digits = /^[+\d()\s.-]+$/.test(needle) ? needle.replace(/\D/g, "") : "";
    const hits: Contact[] = [];
    const rows = contacts;
    const titles = names;
    for (let i = 0; i < rows.length; i++) {
      if (titles[i].includes(needle) || (handle && usernames[i].includes(handle)) ||
          (digits && phoneNumbers[i].includes(digits))) hits.push(rows[i]);
    }
    return hits;
  });

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input?.focus();
    return () => {
      if (!picked && invoker?.isConnected) invoker.focus();
    };
  });

  // Reserve the same two lines in the viewport and when jumping across virtual windows.
  const rowHeight = $derived(Math.max(58, Math.ceil(36 * settings.textScalePct / 100) + 14));
  // Lazily indexed only when navigation crosses a virtual window boundary.
  const rowIndices = $derived(new Map(shown.map((contact, index) => [String(contact.id), index] as const)));

  function resetResultsScroll() {
    // Preserve the existing VirtualList and avatar nodes as the query changes.
    const viewport = box?.querySelector<HTMLElement>(".list .viewport");
    if (viewport && viewport.scrollTop !== 0) viewport.scrollTop = 0;
  }

  // Capture + stopImmediatePropagation, like Confirm: a voice recorder may be
  // live underneath, and its window bubble Escape handler must not fire.
  function onkeydown(event: KeyboardEvent) {
    if (box?.inert || box?.hasAttribute("data-sheet-exiting")) return;
    if (overlayAboveDrawerOpen(box)) return;
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
        (event.code === "KeyF" || event.key.toLowerCase() === "f")) {
      event.preventDefault();
      event.stopImmediatePropagation();
      input?.focus();
      input?.select();
      return;
    }
    if (event.key === "Enter" && event.target === input && query.trim() && shown.length &&
        !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) pickContact(shown[0]);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || !box) return;
      const down = event.key === "ArrowDown";
      const rows = [...box.querySelectorAll<HTMLButtonElement>(".contact")];
      const index = rows.findIndex((row) => row === event.target);
      const fromSearch = event.target === input && down;
      if (!fromSearch && index < 0) return;
      const adjacent = index >= 0 ? rows[index + (down ? 1 : -1)] : null;
      if (adjacent) {
        event.preventDefault();
        event.stopImmediatePropagation();
        adjacent.focus();
        return;
      }
      // Only resolve the absolute index at a virtual window boundary.
      const current = fromSearch ? -1 : (rowIndices.get(rows[index].dataset.contactId ?? "") ?? -1);
      if (!fromSearch && current < 0) return;
      const next = current + (down ? 1 : -1);
      const viewport = box.querySelector<HTMLElement>(".list .viewport");
      if (!viewport || next >= shown.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (next < 0) {
        input?.focus();
        return;
      }
      const contact = shown[next];
      const selector = `.contact[data-contact-id="${contact.id}"]`;
      focusVirtualRow(viewport, selector, next, rowHeight, down && !fromSearch ? "end" : "start");
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (query) {
        query = "";
        resetResultsScroll();
        input?.focus();
      } else onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="contacts-overlay">
  <div class="backdrop" onclick={onclose} role="presentation"
    transition:profileBackdropTransition|global use:watchSheetMotion></div>
  <div
    class="modal glass-panel-static glass-sheet picker"
    role="dialog"
    aria-modal="true"
    aria-label="Контакты"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "contacts", minWidth: 360, minHeight: 360 }}
    transition:profileSheetTransition|global
    use:watchSheetMotion
    onintrostart={introContacts}
    onoutrostart={startSheetOutro}
  >
    <header class="contacts-head">
      <h2>Контакты</h2>
      <div class="contacts-actions">
        <button
          type="button"
          class="contacts-export-btn"
          aria-label="Экспорт всех контактов в VCF"
          title="Экспорт всех контактов в VCF"
          disabled={loading || contacts.length === 0 || masked}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onclick={() => {
            if (downloadContactsVcf(contacts, undefined, !masked)) {
              showToast(`Экспортировано контактов: ${contacts.length}`, "ok");
            }
          }}
        >
          <Icon name="download" size={17} />
          <span>Экспорт .VCF</span>
        </button>
        <button type="button" class="sheet-close-btn" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclose} aria-label="Закрыть">
          <Icon name="close" size={16} />
        </button>
      </div>
    </header>
    <input class="search" type="search" bind:this={input} bind:value={query} oninput={resetResultsScroll} placeholder="Поиск" aria-keyshortcuts="Control+f Meta+f" aria-label="Поиск по имени, логину или телефону" spellcheck="false" />
    <div class="list">
      {#if error}
        <p class="error" role="alert">{error}
          <button type="button" class="ghost" onclick={() => { retry += 1; }}>Повторить</button>
        </p>
      {:else if shown.length === 0}
        <p class="dim note" role="status">{loading ? "Загрузка…" : query.trim() ? "Ничего не найдено" : "Контактов нет"}</p>
      {:else}
        <VirtualList items={shown} {rowHeight} key={(contact) => contact.id}>
          {#snippet row(contact)}
            {@const title = masked ? mask.label(contact.id) : sanitizeDisplayLabel(contact.title) || "Без имени"}
            <button class="contact" data-contact-id={contact.id} use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => pickContact(contact)}>
              <Avatar peerId={contact.id} photoId={contact.photoId} title={contact.title} size={42} {slot} />
              <span class="body">
                <span class="title" {title}>{title}</span>
                {#if !masked}
                  <span class="status" title={presenceText(contact.presence, now)} class:online={isOnline(contact.presence, now)}
                    >{presenceText(contact.presence, now)}</span
                  >
                {/if}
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
    animation: none;
  }

  .picker { animation: none; transform-origin: center; }
  .picker:global([data-sheet-exiting]) { pointer-events: none; }

  .modal {
    container: contacts / inline-size;
    position: relative;
    z-index: 1;
    width: min(400px, 100%);
    height: min(460px, calc(100dvh - 32px));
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 34px;
    flex: none;
    white-space: nowrap;
    padding: 0 11px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    border-radius: var(--radius-pill, 9999px);
    background: rgb(255 255 255 / 7%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  @container contacts (max-width: 24em) {
    .contacts-export-btn { width: 34px; padding: 0; }
    .contacts-export-btn span { display: none; }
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
    flex: none;
    height: max(36px, 1.55em);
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
    max-height: 100%;
    overflow: auto;
    overflow-wrap: anywhere;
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
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
  }

  .contact:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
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

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .contact {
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
    font-size: var(--fs-md);
    line-height: 1.25;
    max-width: 100%;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .status {
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .status.online {
    color: var(--accent);
  }
</style>
