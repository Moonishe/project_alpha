<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import Icon from "./Icon.svelte";
  import {
    lockPasscodeBackend,
    syncPasscodeWithBackend,
    verifyPasscodeDetailed,
  } from "./passcode";
  import { liquidGlass, squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";

  let {
    onunlock,
    onpanic,
  }: {
    onunlock: () => void;
    onpanic: () => void | Promise<void>;
  } = $props();

  let overlayEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  let retryBtnEl = $state<HTMLButtonElement | null>(null);
  let pin = $state("");
  let error = $state("");
  let checking = $state(false);
  let failures = $state(0);
  let lockedUntil = $state(0);
  let cooldownLeft = $state(0);
  let backendUnavailable = $state(false);
  let passcodeCorrupt = $state(false);
  let retryingSync = $state(false);
  let ticker: ReturnType<typeof setInterval> | null = null;

  function clearTicker() {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  function startCooldown(seconds: number) {
    clearTicker();
    lockedUntil = Date.now() + seconds * 1000;
    cooldownLeft = seconds;
    ticker = setInterval(() => {
      const rem = Math.max(0, Math.ceil((lockedUntil - Date.now()) / 1000));
      cooldownLeft = rem;
      if (rem === 0) {
        clearTicker();
        error = "";
        void tick().then(() => inputEl?.focus());
      }
    }, 250);
  }

  let alive = true;
  let submitSeq = 0;
  let invoker: HTMLElement | null = null;

  async function refreshBackendStatus(unlockIfDisabled = false) {
    retryingSync = true;
    try {
      const st = await syncPasscodeWithBackend();
      if (!alive) return;
      backendUnavailable = Boolean(st.unavailable);
      passcodeCorrupt = Boolean(st.corrupt && !st.unavailable);
      if (st.failedAttempts > 0) failures = st.failedAttempts;
      if (st.cooldownRemainingSec > 0) {
        startCooldown(st.cooldownRemainingSec);
        error = `Слишком много попыток (${st.cooldownRemainingSec} с)`;
      } else if (st.unavailable) {
        error = "Не удалось проверить код-пароль. Повторите попытку.";
      } else if (st.corrupt) {
        error = "Файл защиты код-паролем повреждён или был изменён вне приложения. Вход по PIN сейчас невозможен.";
        void tick().then(() => retryBtnEl?.focus());
      } else {
        error = "";
        if (unlockIfDisabled && !st.enabled) {
          onunlock();
        }
      }
    } finally {
      if (alive) retryingSync = false;
    }
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputEl?.focus();
    void lockPasscodeBackend();
    void refreshBackendStatus(false);
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  onDestroy(() => {
    alive = false;
    submitSeq += 1;
    clearTicker();
  });

  function blockUnderlyingKeys(event: KeyboardEvent) {
    if (event.key === "Tab") {
      trapFocusInContainer(event, overlayEl ?? undefined);
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }
    const targetEl = event.target instanceof Element ? event.target : null;
    const inOverlay = Boolean(overlayEl && targetEl && overlayEl.contains(targetEl));
    const keyLower = event.key.toLowerCase();
    const allowedEditChord =
      inOverlay &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (keyLower === "a" || keyLower === "c" || keyLower === "v" || keyLower === "x" || keyLower === "z");
    const allowedAltGraph = inOverlay && event.getModifierState("AltGraph");
    if (
      !inOverlay ||
      event.key === "Escape" ||
      ((event.ctrlKey || event.metaKey || event.altKey) && !allowedEditChord && !allowedAltGraph)
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  }

  async function submit(event?: Event) {
    event?.preventDefault();
    if (checking || cooldownLeft > 0 || passcodeCorrupt) return;
    if (!pin.trim()) {
      error = "Введите код-пароль";
      return;
    }
    checking = true;
    error = "";
    const seq = ++submitSeq;
    let shouldRefocus = false;
    try {
      const detailed = await verifyPasscodeDetailed(pin);
      const result = detailed.outcome;
      if (!alive || seq !== submitSeq) return;
      if (result === "ok") {
        pin = "";
        failures = 0;
        clearTicker();
        onunlock();
        return;
      }
      if (result === "panic") {
        pin = "";
        failures = 0;
        clearTicker();
        await onpanic();
        return;
      }
      pin = "";
      if (result === "cooldown" && detailed.cooldownRemainingSec > 0) {
        failures = Math.max(failures + 1, detailed.failedAttempts);
        startCooldown(detailed.cooldownRemainingSec);
        error = `Слишком много попыток (${detailed.cooldownRemainingSec} с)`;
        return;
      }
      failures = detailed.failedAttempts > 0 ? detailed.failedAttempts : failures + 1;
      if (failures >= 5) {
        const steps = [3, 6, 15, 30];
        const sec = steps[Math.min(failures - 5, steps.length - 1)];
        startCooldown(sec);
        error = `Слишком много попыток (${sec} с)`;
      } else {
        error = "Неверный код-пароль";
        shouldRefocus = true;
      }
    } catch (err) {
      if (!alive || seq !== submitSeq) return;
      pin = "";
      error = err instanceof Error ? err.message : "Ошибка проверки код-пароля";
      shouldRefocus = true;
    } finally {
      checking = false;
      if (shouldRefocus && alive && seq === submitSeq && cooldownLeft === 0) {
        void tick().then(() => {
          if (alive && seq === submitSeq && !checking && cooldownLeft === 0) {
            inputEl?.focus();
          }
        });
      }
    }
  }
</script>

<svelte:window onkeydowncapture={blockUnderlyingKeys} />

<div
  class="lock-overlay"
  role="dialog"
  aria-modal="true"
  aria-label="Блокировка приложения"
  tabindex="-1"
  bind:this={overlayEl}
>
  <form
    class="lock-card glass-panel-static"
    onsubmit={submit}
    use:liquidGlass={{ radius: 24, tier: "panel" }}
  >
    <div class="lock-icon" aria-hidden="true">
      <Icon name="shield" size={28} strokeWidth={1.8} />
    </div>
    <h1>project_alpha заблокирован</h1>
    {#if passcodeCorrupt}
      <p class="dim">Доступ закрыт для защиты локальных данных</p>
      {#if error}
        <p class="lock-error" role="alert">{error}</p>
      {/if}
      <div class="lock-recovery" role="region" aria-label="Восстановление доступа">
        <p class="lock-recovery-title">Как восстановить доступ</p>
        <ol class="lock-recovery-steps">
          <li>Перезапустите приложение и нажмите «Повторить проверку» — это поможет, если файл временно занят антивирусом или диском.</li>
          <li>Если у вас есть резервная копия <span class="mono">app-passcode.json</span>, восстановите её при закрытом приложении.</li>
          <li>Для полного сброса блокировки закройте приложение и очистите локальную папку данных <span class="mono">project_alpha</span>. Локальные настройки, кэш и сохранённые сессии будут удалены — после запуска потребуется повторный вход в аккаунты Telegram.</li>
        </ol>
      </div>
      <button
        bind:this={retryBtnEl}
        type="button"
        class="lock-submit secondary"
        use:squish={{ scale: 0.96 }}
        disabled={retryingSync}
        onclick={() => void refreshBackendStatus(true)}
      >
        {retryingSync ? "Проверка…" : "Повторить проверку"}
      </button>
    {:else}
      <p class="dim">Введите код-пароль для доступа к чатам</p>
      <input
        bind:this={inputEl}
        bind:value={pin}
        class="os-input lock-input"
        type="password"
        autocomplete="off"
        placeholder="Код-пароль"
        disabled={checking || cooldownLeft > 0}
      />
      {#if error}
        <p class="lock-error" role="alert">{error}</p>
      {/if}
      {#if backendUnavailable}
        <button
          bind:this={retryBtnEl}
          type="button"
          class="lock-submit secondary"
          use:squish={{ scale: 0.96 }}
          disabled={retryingSync}
          onclick={() => void refreshBackendStatus(true)}
        >
          {retryingSync ? "Повтор…" : "Повторить проверку"}
        </button>
      {/if}
      <button
        type="submit"
        class="lock-submit"
        use:squish={{ scale: 0.96 }}
        disabled={checking || cooldownLeft > 0}
      >
        {#if checking}
          Проверка…
        {:else if cooldownLeft > 0}
          Подождите {cooldownLeft} с
        {:else}
          Разблокировать
        {/if}
      </button>
    {/if}
  </form>
</div>

<style>
  .lock-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-lock, 90);
    isolation: isolate;
    display: grid;
    place-items: center;
    padding: 20px;
    background: color-mix(in srgb, var(--bg, #0d1016) 78%, transparent);
    -webkit-backdrop-filter: blur(12px) saturate(125%);
    backdrop-filter: blur(12px) saturate(125%);
  }

  .lock-card {
    box-sizing: border-box;
    width: min(340px, 100%);
    min-height: 0;
    max-height: calc(100dvh - 40px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 26px 24px 22px;
    border-radius: var(--radius-sheet, 20px);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    text-align: center;
    box-shadow: var(--glass-shadow);
    animation: ui-dialog-in calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global(:root[data-eco="true"]) .lock-overlay,
  :global(:root[data-bg-idle="true"]) .lock-overlay,
  :global(:root[data-hq="false"]) .lock-overlay {
    background: var(--bg, #0d1016);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  .lock-icon {
    flex: none;
    width: 54px;
    height: 54px;
    border-radius: 16px;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
    margin-bottom: 2px;
  }

  h1 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
  }

  .dim {
    margin: 0 0 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .lock-input {
    width: 100%;
    text-align: center;
    letter-spacing: 0.16em;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
  }

  .lock-error {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #f87171);
  }

  .lock-recovery {
    width: 100%;
    box-sizing: border-box;
    text-align: left;
    padding: 10px 12px;
    border-radius: 12px;
    border: 1px solid var(--contour-edge);
    background: var(--field-bg);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.45;
  }

  .lock-recovery-title {
    margin: 0 0 6px;
    font-weight: 600;
    color: var(--text);
  }

  .lock-recovery-steps {
    margin: 0;
    padding-inline-start: 1.25em;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .lock-recovery .mono {
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
    color: var(--text);
  }

  .lock-submit {
    width: 100%;
    margin-top: 4px;
    padding: 9px 14px;
    border: 0;
    border-radius: 12px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: filter 140ms ease, background-color 140ms ease, border-color 140ms ease;
  }

  .lock-submit:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  .lock-submit.secondary {
    background: var(--field-bg);
    color: var(--text);
    border: 1px solid var(--contour-edge);
  }

  .lock-submit.secondary:hover:not(:disabled) {
    background: var(--bg-hover);
    filter: none;
  }

  .lock-submit:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  @media (prefers-reduced-transparency: reduce) {
    .lock-overlay {
      background: var(--bg, #0d1016);
      backdrop-filter: none;
    }
  }

  :global(:root[data-reduced-motion="true"]) .lock-card,
  :global(:root[data-reduced-motion="true"]) .lock-overlay * {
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
