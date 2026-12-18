<script lang="ts">
  import { onMount, tick } from "svelte";
  import Confirm from "./Confirm.svelte";
  import Icon from "./Icon.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";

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
  let confirmDiscard = $state(false);
  let submitted = $state(false);
  const errorId = $props.id();
  type ErrorTarget = "question" | "choice" | "form" | number;
  let error = $state<{ at: ErrorTarget; text: string } | null>(null);

  const isDirty = $derived(
    !submitted && (
      question.trim().length > 0 ||
      options.length > 2 ||
      options.some((o) => o.trim().length > 0) ||
      !anonymous ||
      multipleChoice ||
      quiz
    ),
  );

  function requestClose() {
    if (isBusy || confirmDiscard) return;
    if (isDirty) {
      confirmDiscard = true;
      return;
    }
    onclose();
  }

  async function invalid(at: ErrorTarget, text: string) {
    error = { at, text };
    await tick();
    if (error?.at !== at || !boxEl?.isConnected || overlayAboveDrawerOpen(boxEl)) return;
    boxEl.querySelector<HTMLInputElement>(`input[aria-describedby="${errorId}"]`)?.focus();
    boxEl.querySelector<HTMLElement>(".poll-error")?.scrollIntoView?.({ block: "nearest" });
  }

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    questionInput?.focus();
    return () => {
      const active = document.activeElement;
      if ((!active || active === document.body || boxEl?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || (event.key === "Escape" && event.repeat)) return;
    if (confirmDiscard) return;
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (overlayAboveDrawerOpen(boxEl ?? undefined)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      requestClose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, boxEl ?? undefined);
    }
  }

  function focusOption(index: number) {
    void tick().then(() => boxEl?.querySelectorAll<HTMLInputElement>(".poll-opt-row .flex-input")[index]?.focus());
  }

  function addOption() {
    if (options.length >= 10) return;
    error = null;
    submitted = false;
    options = [...options, ""];
    focusOption(options.length - 1);
  }

  function removeOption(idx: number) {
    if (options.length <= 2) return;
    error = null;
    submitted = false;
    options = options.filter((_, i) => i !== idx);
    if (correctOption === idx) {
      // Removing the marked answer must not silently mark its neighbour as correct.
      correctOption = quiz ? -1 : 0;
    } else if (correctOption > idx) {
      correctOption -= 1;
    }
    focusOption(Math.min(idx, options.length - 1));
  }

  function updateOption(idx: number, val: string) {
    submitted = false;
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
      await invalid("question", "Введите вопрос");
      return;
    }
    if (cleanOpts.length < 2) {
      await invalid(options.findIndex((option) => !option.trim()), "Добавьте минимум 2 варианта ответа");
      return;
    }
    let resolvedCorrect: number | null = null;
    if (quiz) {
      if (!(options[correctOption]?.trim())) {
        await invalid(correctOption < 0 ? "choice" : correctOption, "Выберите заполненный правильный ответ для викторины");
        return;
      }
      let mapped = 0;
      for (let i = 0; i < correctOption; i += 1) {
        if (options[i]?.trim()) mapped += 1;
      }
      resolvedCorrect = mapped;
    }
    error = null;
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
      submitted = true;
    } catch (err) {
      await invalid("form", err instanceof Error ? err.message : String(err));
    } finally {
      submitting = false;
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="backdrop" onclick={requestClose} role="presentation"></div>

<div
  class="modal poll-modal glass-panel-static"
  role="dialog"
  aria-modal="true"
  aria-label="Создать опрос"
  tabindex="-1"
  bind:this={boxEl}
>
  <header class="poll-head">
    <h2><Icon name="poll" size={19} tone="muted" />Создать опрос</h2>
    <button type="button" class="sheet-close-btn" disabled={isBusy} onclick={requestClose} aria-label="Закрыть">
      <Icon name="close" size={16} />
    </button>
  </header>

  <form class="poll-form" onsubmit={submitForm} oninput={() => { error = null; submitted = false; }} onchange={() => { submitted = false; }}>
    <div class="poll-scroll">
      <fieldset class="poll-controls" disabled={isBusy}>
        <label class="poll-field">
          <span>Вопрос</span>
          <input
            bind:this={questionInput}
            aria-invalid={error?.at === "question" ? "true" : undefined}
            aria-describedby={error?.at === "question" ? errorId : undefined}
            bind:value={question}
            class="os-input"
            type="text"
            maxlength="300"
            placeholder="Задайте вопрос…"
          />
        </label>
        {#if error?.at === "question"}<p class="poll-error" id={errorId} role="alert">{error.text}</p>{/if}

        <div class="poll-options">
          <span class="poll-label">Варианты ({options.length}/10)</span>
          {#each options as opt, i (i)}
            <div class="poll-opt-row">
              {#if quiz}
                <input
                  type="radio"
                  name="quiz-correct"
                  aria-describedby={error?.at === "choice" && i === 0 ? errorId : undefined}
                  checked={correctOption === i}
                  aria-label={`Правильный ответ ${i + 1}`}
                  onchange={() => (correctOption = i)}
                />
              {/if}
              <input
                class="os-input flex-input"
                aria-invalid={error?.at === i ? "true" : undefined}
                aria-describedby={error?.at === i ? errorId : undefined}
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
            {#if error?.at === i || (error?.at === "choice" && i === 0)}
              <p class="poll-error" id={errorId} role="alert">{error.text}</p>
            {/if}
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

        {#if error?.at === "form"}<p class="poll-error" id={errorId} role="alert">{error.text}</p>{/if}
      </fieldset>
    </div>

    <div class="poll-actions">
      <button type="button" class="ghost" disabled={isBusy} onclick={requestClose}>Отмена</button>
      <button type="submit" class="primary-btn" disabled={isBusy}>
        {isBusy ? "Отправка…" : "Создать"}
      </button>
    </div>
  </form>
</div>

{#if confirmDiscard}
  <Confirm
    title="Отменить создание опроса?"
    text="Введённый вопрос, варианты ответа и настройки опроса будут потеряны."
    confirmLabel="Не сохранять"
    onconfirm={() => {
      confirmDiscard = false;
      onclose();
    }}
    oncancel={() => (confirmDiscard = false)}
  />
{/if}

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
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }

  .poll-form {
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .poll-scroll {
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    scroll-padding-block: 5px;
  }

  .poll-controls {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-inline-size: 0;
    margin: 0;
    padding: 5px;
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
    overflow-wrap: anywhere;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #f87171);
  }

  .poll-actions {
    display: flex;
    flex-wrap: wrap;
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
