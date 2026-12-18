<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { MIN_SCHEDULE_LEAD_SEC, tomorrowMorningUnix, validateScheduleInput } from "./chatSchedule";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

  let {
    initialValue,
    onschedule,
    oninvalid,
    onclose,
  }: {
    initialValue: string;
    onschedule: (unixSec: number) => void;
    oninvalid: (message: string) => void;
    onclose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let scheduleInput = $state(initialValue);
  let errorMsg = $state("");
  const errorId = $props.id();
  let modalEl = $state<HTMLDivElement | null>(null);

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    modalEl?.focus();
    return () => {
      const active = document.activeElement;
      if ((!active || active === document.body || modalEl?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  function submitCustom(event: Event) {
    event.preventDefault();
    const ts = validateScheduleInput(scheduleInput);
    if (ts === null) {
      errorMsg = `Выберите время минимум на ${MIN_SCHEDULE_LEAD_SEC} секунд позже текущего`;
      oninvalid(errorMsg);
      return;
    }
    errorMsg = "";
    onschedule(ts);
  }

  function onkeydown(event: KeyboardEvent) {
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (overlayAboveDrawerOpen(modalEl ?? undefined)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, modalEl ?? undefined);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div
  class="link-modal modal"
  role="dialog"
  aria-modal="true"
  aria-label="Отложить отправку"
  tabindex="-1"
  bind:this={modalEl}
>
  <button
    class="revisions-backdrop"
    tabindex="-1"
    aria-label="Закрыть"
    onclick={onclose}
  ></button>
  <div class="link-modal-box glass-panel">
    <div class="revisions-head">
      <h2><Icon name="calendar-clock" size={20} tone="solid" />Отложить отправку</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
    <div class="dj-presets">
      <button
        type="button"
        class="dj-preset"
        onclick={() => onschedule(Math.floor(Date.now() / 1000) + 15 * 60)}
      >+15 мин</button>
      <button
        type="button"
        class="dj-preset"
        onclick={() => onschedule(Math.floor(Date.now() / 1000) + 60 * 60)}
      >+1 час</button>
      <button
        type="button"
        class="dj-preset"
        onclick={() => onschedule(tomorrowMorningUnix())}
      >Завтра 09:00</button>
    </div>
    <form class="link-modal-form" onsubmit={submitCustom}>
      <label class="link-modal-field">
        <span>Дата и время</span>
        <input
          type="datetime-local"
          bind:value={scheduleInput}
          aria-invalid={errorMsg ? "true" : undefined}
          aria-describedby={errorMsg ? errorId : undefined}
          oninput={() => { if (errorMsg) errorMsg = ""; }}
        />
      </label>
      {#if errorMsg}
        <p class="schedule-err" id={errorId} role="alert">{errorMsg}</p>
      {/if}
      <div class="link-modal-actions">
        <button type="button" class="ghost" onclick={onclose}>Отмена</button>
        <button type="submit" class="link-modal-submit">Запланировать</button>
      </div>
    </form>
  </div>
</div>

<style>
  .link-modal {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: grid;
    place-items: center;
    padding: 16px;
  }

  .revisions-backdrop {
    position: fixed;
    inset: 0;
    border: none;
    border-radius: 0;
    padding: 0;
    background: var(--scrim, rgb(5 10 18 / 55%));
  }

  .link-modal-box {
    position: relative;
    z-index: 1;
    width: min(400px, 100%);
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: var(--space-5, 20px);
    border-radius: var(--radius-sheet, 20px);
    color: var(--text);
  }

  .revisions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .revisions-head h2 {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .dj-presets {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(108px, 100%), 1fr));
    gap: 6px;
  }

  .dj-preset {
    padding: 5px 9px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge, var(--border));
    background: transparent;
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    text-align: center;
    line-height: 1.25;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .dj-preset:hover {
    background: var(--bg-hover);
  }

  .link-modal-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .link-modal-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .link-modal-field span {
    color: var(--text-dim);
  }

  .link-modal-field input {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 8px 10px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
  }

  :global(:root[data-theme="light"]) .link-modal-field input {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .link-modal-field input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .schedule-err {
    margin: 0;
    font-size: var(--fs-sm, 12px);
    color: var(--danger, #e5534b);
  }

  .link-modal-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }

  .link-modal-submit {
    padding: 7px 14px;
    border: none;
    border-radius: var(--radius-control, 12px);
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 500;
    cursor: pointer;
  }

  @media (prefers-reduced-motion: reduce) {
    .revisions-backdrop,
    .link-modal-box,
    button {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
