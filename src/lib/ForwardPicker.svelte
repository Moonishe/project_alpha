<script lang="ts">
  import { onMount } from "svelte";
  import { dialogTitle, type Dialog } from "./ipc";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";

  let {
    dialogs,
    onpick,
    onclose,
  }: {
    dialogs: Dialog[];
    // dropAuthor rides along so the picker owns the "without author" choice;
    // the caller forwards it to api.forwardMessages.
    onpick: (dialog: Dialog, dropAuthor: boolean) => void;
    onclose: () => void;
  } = $props();

  const LIMIT = 100;
  let query = $state("");
  let input = $state<HTMLInputElement>();
  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  // Telegram's drop_author flag: the forwarded copy hides the original sender.
  let dropAuthor = $state(false);

  const shown = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    const all = needle
      ? dialogs.filter((dialog) => dialogTitle(dialog).toLocaleLowerCase().includes(needle))
      : dialogs;
    return all.slice(0, LIMIT);
  });

  // Focus enters on open and returns to the invoking row on close, like Confirm.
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

  // Capture + stopImmediatePropagation, like Confirm: the recorder underneath
  // listens on the window bubble phase, and a plain stopPropagation there
  // would still let its Escape handler cancel the recording.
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

<div class="picker">
  <button type="button" class="backdrop" tabindex="-1" aria-hidden="true" onclick={onclose}></button>
  <div
    class="box glass-panel-static"
    role="dialog"
    aria-modal="true"
    aria-label="Переслать"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "forward-picker", minWidth: 340, minHeight: 320 }}
  >
    <header class="picker-head" data-window-drag>
      <h2>Переслать</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    <input
      bind:this={input}
      bind:value={query}
      type="search"
      placeholder="Поиск"
      aria-label="Поиск"
      spellcheck="false"
    />
    <label class="drop-author">
      <input type="checkbox" bind:checked={dropAuthor} />
      Без автора
    </label>
    <div class="list">
      {#each shown as dialog (dialog.id)}
        <button
          type="button"
          class="row"
          onclick={() => onpick(dialog, dropAuthor)}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          <Avatar
            peerId={dialog.id}
            photoId={dialog.photoId}
            title={dialogTitle(dialog)}
            saved={dialog.kind === "saved"}
            size={36}
          />
          <span class="name">{dialogTitle(dialog)}</span>
        </button>
      {:else}
        <p class="empty">Ничего не найдено</p>
      {/each}
    </div>
  </div>
</div>

<style>
  .picker {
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
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    cursor: default;
  }

  .box {
    position: relative;
    width: min(392px, 100%);
    max-height: min(520px, calc(100dvh - 32px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 20px 12px;
    border-radius: var(--radius-sheet, 22px);
    overflow: hidden;
  }

  .picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  input[type="search"] {
    flex: none;
    width: auto;
    min-width: 0;
    margin: 0;
    height: 36px;
    padding: 0 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  input[type="search"]:focus {
    border-color: var(--accent);
  }

  .drop-author {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    user-select: none;
    cursor: pointer;
  }

  .drop-author input {
    flex: none;
    width: 16px;
    height: 16px;
    padding: 0;
    margin: 0;
    accent-color: var(--accent);
  }

  .list {
    flex: 1;
    min-height: 0;
    margin: 0 -10px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .row {
    flex: none;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
  }

  .row:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 7%) 0%, rgb(255 255 255 / 2%) 100%),
      color-mix(in srgb, var(--bg-hover) 76%, rgb(16 21 30 / 62%));
    border-color: rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) input[type="search"] {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .row:hover {
    background: rgb(15 23 42 / 5.5%);
    border-color: rgb(15 23 42 / 9%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 80%);
  }

  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .empty {
    margin: 0;
    padding: 20px 16px;
    text-align: center;
    color: var(--text-dim);
  }

  @media (prefers-reduced-motion: reduce) {
    .row {
      transition: none;
    }
  }
</style>
