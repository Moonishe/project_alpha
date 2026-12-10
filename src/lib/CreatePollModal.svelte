<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { liquidGlass } from "./liquidGlass";

  let {
    busy = false,
    onsubmit,
    onclose,
  }: {
    busy?: boolean;
    onsubmit: (payload: {
      question: string;
      options: string[];
      anonymous: boolean;
      multipleChoice: boolean;
      quiz: boolean;
      correctOption: number | null;
    }) => void | Promise<void>;
    onclose: () => void;
  } = $props();

  let boxEl = $state<HTMLDivElement | null>(null);
  let questionInput = $state<HTMLInputElement | null>(null);
  let question = $state("");
  let options = $state<string[]>(["", ""]);
  let anonymous = $state(true);
  let multipleChoice = $state(false);
  let quiz = $state(false);
  let correctOption = $state(0);
  let error = $state("");

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    questionInput?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (overlayAboveDrawerOpen(boxEl ?? undefined)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!isBusy) onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, boxEl ?? undefined);
    }
  }

  function addOption() {
    if (options.length >= 10) return;
    options = [...options, ""];
  }

  function removeOption(idx: number) {
    if (options.length <= 2) return;
    options = options.filter((_, i) => i !== idx);
    if (correctOption === idx) {
      correctOption = Math.min(idx, Math.max(0, options.length - 1));
    } else if (correctOption > idx) {
      correctOption -= 1;
    }
  }

  function updateOption(idx: number, val: string) {
    options = options.map((o, i) => (i === idx ? val : o));
  }

  let submitting = $state(false);
  const isBusy = $derived(busy || submitting);

  async function submitForm(event: Event) {
    event.preventDefault();
    if (isBusy) return;
    const cleanQ = question.trim();
    const cleanOpts = options.map((o) => o.trim()).filter(Boolean);
    if (!cleanQ) {
      error = "Введите вопрос";
      return;
    }
    if (cleanOpts.length < 2) {
      error = "Добавьте минимум 2 варианта ответа";
      return;
    }
    let resolvedCorrect: number | null = null;
    if (quiz) {
      if (!(options[correctOption]?.trim())) {
        error = "Выберите заполненный правильный ответ для викторины";
        return;
      }
      let mapped = 0;
      for (let i = 0; i < correctOption; i += 1) {
        if (options[i]?.trim()) mapped += 1;
      }
      resolvedCorrect = mapped;
    }
    error = "";
    try {
      submitting = true;
      await onsubmit({
        question: cleanQ,
        options: cleanOpts,
        anonymous,
        multipleChoice: quiz ? false : multipleChoice,
        quiz,
        correctOption: resolvedCorrect,
      });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="backdrop" onclick={() => { if (!isBusy) onclose(); }} role="presentation"></div>

<div
  class="modal poll-modal glass-panel"
  role="dialog"
  aria-modal="true"
  aria-label="Создать опрос"
  tabindex="-1"
  bind:this={boxEl}
  use:liquidGlass={{ radius: 22, tier: "panel" }}
>
  <header class="poll-head">
    <h2>Создать опрос</h2>
    <button type="button" class="sheet-close-btn" disabled={isBusy} onclick={onclose} aria-label="Закрыть">
      <Icon name="close" size={16} />
    </button>
  </header>

  <form class="poll-form" onsubmit={submitForm}>
    <fieldset class="poll-controls" disabled={isBusy}>
    <label class="poll-field">
      <span>Вопрос</span>
      <input
        bind:this={questionInput}
        bind:value={question}
        class="os-input"
        type="text"
        maxlength="300"
        placeholder="Задайте вопрос…"
      />
    </label>

    <div class="poll-options">
      <span class="poll-label">Варианты ({options.length}/10)</span>
      {#each options as opt, i (i)}
        <div class="poll-opt-row">
          {#if quiz}
            <input
              type="radio"
              name="quiz-correct"
              checked={correctOption === i}
              aria-label={`Правильный ответ ${i + 1}`}
              onchange={() => (correctOption = i)}
            />
          {/if}
          <input
            class="os-input flex-input"
            type="text"
            maxlength="100"
            value={opt}
            placeholder={`Вариант ${i + 1}`}
            oninput={(e) => updateOption(i, e.currentTarget.value)}
          />
          {#if options.length > 2}
            <button
              type="button"
              class="ghost icon-btn"
              aria-label={`Удалить вариант ${i + 1}`}
              onclick={() => removeOption(i)}
            >
              <Icon name="minus" size={14} />
            </button>
          {/if}
        </div>
      {/each}
      {#if options.length < 10}
        <button type="button" class="ghost add-opt-btn" onclick={addOption}>
          <Icon name="plus" size={14} />
          <span>Добавить вариант</span>
        </button>
      {/if}
    </div>

    <div class="poll-toggles">
      <label class="poll-switch-row">
        <span>Анонимное голосование</span>
        <input type="checkbox" class="sr-only-input" bind:checked={anonymous} />
        <span class="os-switch" class:on={anonymous} aria-hidden="true"></span>
      </label>
      <label class="poll-switch-row">
        <span>Несколько ответов</span>
        <input type="checkbox" class="sr-only-input" bind:checked={multipleChoice} disabled={quiz} />
        <span class="os-switch" class:on={!quiz && multipleChoice} aria-hidden="true"></span>
      </label>
      <label class="poll-switch-row">
        <span>Режим викторины</span>
        <input type="checkbox" class="sr-only-input" bind:checked={quiz} />
        <span class="os-switch" class:on={quiz} aria-hidden="true"></span>
      </label>
    </div>

    {#if error}
      <p class="poll-error" role="alert">{error}</p>
    {/if}

    <div class="poll-actions">
      <button type="button" class="ghost" onclick={onclose}>Отмена</button>
      <button type="submit" class="primary-btn" disabled={isBusy}>
        {isBusy ? "Отправка…" : "Создать"}
      </button>
    </div>
    </fieldset>
  </form>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim);
  }

  .poll-modal {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: calc(var(--z-modal, 50) + 1);
    width: min(440px, calc(100vw - 24px));
    max-height: min(86vh, 660px);
    overflow: auto;
    overscroll-behavior: contain;
    padding: 16px 18px;
    border-radius: var(--radius-sheet, 20px);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .poll-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .poll-head h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }

  .poll-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .poll-controls {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-inline-size: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }

  .poll-field,
  .poll-options {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .poll-field span,
  .poll-label {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .poll-opt-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .flex-input {
    flex: 1;
    min-width: 0;
  }

  .add-opt-btn {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .poll-toggles {
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    overflow: hidden;
  }

  .poll-switch-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .poll-switch-row + .poll-switch-row {
    border-top: 1px solid var(--hairline);
  }

  .poll-error {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #f87171);
  }

  .poll-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .primary-btn {
    padding: 7px 14px;
    border: 0;
    border-radius: 10px;
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
    cursor: pointer;
  }

  .icon-btn {
    padding: 5px;
    border-radius: 8px;
  }

  :global(:root[data-reduced-motion="true"]) .poll-modal,
  :global(:root[data-reduced-motion="true"]) .poll-modal * {
    animation: none !important;
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
