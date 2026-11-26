<script lang="ts">
  import { api, describeError, errorCode, type UiState } from "../lib/ipc";
  import Card from "./Card.svelte";
  import Confirm from "../lib/Confirm.svelte";

  type LoginState = Extract<UiState, { stage: "needPhone" | "needQr" | "needCode" | "needPassword" }>;

  let { state: login, onstate }: { state: LoginState; onstate: (next: UiState) => void } =
    $props();

  let phone = $state("");
  let code = $state("");
  let password = $state("");
  let busy = $state(false);
  let error = $state("");
  /** Connection hint from the QR poller. Kept apart from run()'s errors so a
   * recovered poll can clear it without touching a command's message. */
  let pollError = $state("");
  /** Telegram rejected the API keys themselves: offer to re-enter them. */
  let keysRejected = $state(false);
  /** Changing API keys erases every local account — confirm before doing it. */
  let confirmKeys = $state(false);

  /** The component is gone once App switches to the main screen; a late
   * answer must not pull the signed-in user back to a login form. */
  let alive = true;
  $effect(() => () => {
    alive = false;
  });

  /** Bumped by every applied state, so results from an older generation can
   * be told apart from the current screen and dropped. */
  let uiGen = 0;

  function applyState(next: UiState) {
    uiGen += 1;
    onstate(next);
  }

  const title = $derived(
    login.stage === "needPhone"
      ? "Вход в Telegram"
      : login.stage === "needQr"
        ? "Вход по QR-коду"
        : login.stage === "needCode"
          ? "Код подтверждения"
          : "Облачный пароль",
  );

  let reqGen = 0;

  async function run(action: () => Promise<UiState>) {
    if (busy) return;
    const gen = uiGen;
    const rGen = ++reqGen;
    busy = true;
    error = "";
    keysRejected = false;
    try {
      const next = await action();
      // The screen may have been left (or moved on) while the command ran.
      if (!alive || gen !== uiGen || rGen !== reqGen) return;
      code = "";
      password = "";
      applyState(next);
    } catch (err) {
      if (!alive || gen !== uiGen || rGen !== reqGen) return;
      error = describeError(err);
      const failure = errorCode(err);
      keysRejected = failure === "API_ID_INVALID" || failure === "API_ID_PUBLISHED_FLOOD";
      // The backend dropped the pending step: resync with it.
      if (failure === "WRONG_STAGE" || failure === "PHONE_CODE_EXPIRED") {
        api.getState().then(
          (next) => {
            // Never let the resync override a command that started later or is still in flight.
            if (alive && gen === uiGen && rGen === reqGen && !busy) applyState(next);
          },
          () => {},
        );
      }
    } finally {
      if (rGen === reqGen) busy = false;
    }
  }

  // A new login stage invalidates the leftovers of the previous screen: an
  // error raised there, the API-key hint and a typed password. The effect
  // fires only on an actual stage change, so an error from run() on the same
  // screen stays visible.
  let lastStage: LoginState["stage"] | null = null;
  $effect(() => {
    const stage = login.stage;
    // The first run only remembers the stage the screen opened on.
    if (lastStage === null) {
      lastStage = stage;
      return;
    }
    if (stage === lastStage) return;
    lastStage = stage;
    error = "";
    pollError = "";
    keysRejected = false;
    code = "";
    password = "";
  });

  // Seconds until the on-screen QR token expires; a plain countdown, the
  // refresh itself happens when the next check brings back a fresh QR.
  let secondsLeft = $state(0);

  // While a QR is on screen, poll for the scan: the backend's watcher flips
  // its flag and the next check finishes the login. The same tick advances
  // the countdown; when it hits 0 the backend re-exports the expired token,
  // so the next check returns a fresh QR and the effect starts it over.
  $effect(() => {
    if (login.stage !== "needQr") return;
    let live = true;
    // One QR check in flight per effect generation: the old tick could
    // resolve after the user switched stages and drag the screen back.
    let qrCheckBusy = false;
    /** Consecutive check failures; a successful answer restores the count. */
    let failures = 0;
    const left = () => Math.max(0, login.expires - Math.floor(Date.now() / 1000));
    secondsLeft = left();
    const timer = setInterval(() => {
      secondsLeft = left();
      // A user command is in flight: the backend has already committed to its
      // answer, so a poll sent now would only race that answer. `busy` is read
      // inside the timer callback, not in the effect body, so it is not
      // tracked as a dependency.
      if (qrCheckBusy || busy) return;
      qrCheckBusy = true;
      api
        .checkQr()
        .then(
          (next) => {
            // A late answer after leaving the QR screen (cancel/phone switch)
            // must not drag the UI back to needQr.
            if (!live) return;
            failures = 0;
            // The connection is back: the poll hint expires on its own.
            pollError = "";
            // The command's answer is authoritative; just drop this poll.
            if (busy) return;
            applyState(next);
          },
          () => {
            if (!live) return;
            failures += 1;
            // A dead connection otherwise freezes the countdown at 0 s with
            // no hint why the QR stops following the clock.
            if (failures >= 3) {
              pollError = "Нет связи с Telegram — код не обновляется. Проверьте сеть или прокси.";
            }
          },
        )
        .finally(() => {
          qrCheckBusy = false;
        });
    }, 2000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (login.stage === "needPhone") run(() => api.requestCode(phone));
    else if (login.stage === "needCode") run(() => api.submitCode(code));
    else run(() => api.submitPassword(password));
  }

  function focus(node: HTMLElement) {
    node.focus();
  }
</script>

<Card {title}>
  {#if login.stage === "needQr"}
    <div class="qr" role="img" aria-label="QR-код для входа в Telegram" tabindex="-1" use:focus>
      <div class="qr-card">
        <!-- The backend renders the SVG; it is our own output, not user input. -->
        {@html login.token}
      </div>
    </div>
    <p class="dim">
      Откройте Telegram на телефоне: Настройки → Устройства → Подключить устройство и наведите
      камеру на код.
    </p>
    {#if login.expires > 0}
      <p class="dim">
        {secondsLeft === 0
          ? "Код истёк — обновится автоматически…"
          : `Код обновится через ${secondsLeft} с`}
      </p>
    {/if}
    <div class="links">
      <button class="link" type="button" disabled={busy} onclick={() => run(api.qrRefresh)}>
        Обновить код
      </button>
      <button class="link" type="button" disabled={busy} onclick={() => run(api.backToPhone)}>
        Войти по номеру
      </button>
    </div>
  {:else}
    <form onsubmit={submit}>
      {#if login.stage === "needPhone"}
        <label class="field">
          <span>Номер телефона в международном формате</span>
          <input
            bind:value={phone}
            use:focus
            type="tel"
            autocomplete="off"
            placeholder="+7 900 000 00 00"
          />
        </label>
      {:else if login.stage === "needCode"}
        <p class="dim">
          Код отправлен на {login.phone} — в приложение Telegram на другом устройстве или по SMS.
        </p>
        <label class="field">
          <span>Код</span>
          <input
            bind:value={code}
            use:focus
            inputmode="numeric"
            autocomplete="one-time-code"
            placeholder="12345"
          />
        </label>
      {:else}
        <p class="dim">На аккаунте включена двухэтапная проверка.</p>
        <label class="field">
          <span>Пароль{login.hint ? ` (подсказка: ${login.hint})` : ""}</span>
          <input bind:value={password} use:focus type="password" autocomplete="off" />
        </label>
      {/if}

      <button
        type="submit"
        aria-busy={busy}
        disabled={busy ||
          (login.stage === "needPhone" && phone.trim().length < 5) ||
          (login.stage === "needCode" && code.trim().length === 0) ||
          (login.stage === "needPassword" && password.length === 0)}
      >
        {busy ? "Подождите…" : login.stage === "needPhone" ? "Получить код" : "Войти"}
      </button>
    </form>
  {/if}

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  {#if pollError}
    <p class="error" role="alert">{pollError}</p>
  {/if}

  {#if keysRejected}
    <p class="dim">
      Telegram заблокировал встроенный ключ. Возьмите свой на
      <span class="mono">my.telegram.org/apps</span> и вставьте через «Сменить ключи API» —
      после этого QR и номер заработают.
    </p>
  {/if}

  <div class="links">
    {#if login.stage === "needPhone"}
      <button class="link" type="button" disabled={busy} onclick={() => run(api.loginQr)}>
        Войти по QR-коду
      </button>
    {:else if login.stage !== "needQr"}
      <button class="link" type="button" disabled={busy} onclick={() => run(api.backToPhone)}>
        Другой номер
      </button>
    {/if}
    <button
      class="link"
      class:attention={keysRejected}
      type="button"
      disabled={busy}
      onclick={() => (confirmKeys = true)}
    >
      Сменить ключи API
    </button>
  </div>
</Card>

{#if confirmKeys}
  <Confirm
    title="Сменить ключи API?"
    text="Смена ключей API удалит все локальные аккаунты и их кэш на этом устройстве. Войти придётся заново."
    confirmLabel="Сменить ключи"
    onconfirm={async () => {
      await run(api.clearKeys);
      confirmKeys = false;
    }}
    oncancel={() => (confirmKeys = false)}
  />
{/if}

<style>
  p {
    margin: 0;
  }

  .qr {
    display: flex;
    justify-content: center;
    padding: 4px;
  }

  .qr-card {
    display: inline-flex;
    padding: 12px;
    border-radius: 16px;
    background: #fff;
    box-shadow: 0 4px 16px rgb(0 0 0 / 16%);
  }

  .qr :global(svg) {
    display: block;
    width: 224px;
    height: 224px;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .links {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .links .attention {
    font-weight: 600;
    text-decoration: underline;
  }

  .mono {
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  }
</style>