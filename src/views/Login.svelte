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
  /** Telegram rejected the API keys themselves: offer to re-enter them. */
  let keysRejected = $state(false);
  /** Changing API keys erases every local account — confirm before doing it. */
  let confirmKeys = $state(false);

  const title = $derived(
    login.stage === "needPhone"
      ? "Вход в Telegram"
      : login.stage === "needQr"
        ? "Вход по QR-коду"
        : login.stage === "needCode"
          ? "Код подтверждения"
          : "Облачный пароль",
  );

  async function run(action: () => Promise<UiState>) {
    if (busy) return;
    busy = true;
    error = "";
    keysRejected = false;
    try {
      const next = await action();
      code = "";
      password = "";
      onstate(next);
    } catch (err) {
      error = describeError(err);
      const failure = errorCode(err);
      keysRejected = failure === "API_ID_INVALID" || failure === "API_ID_PUBLISHED_FLOOD";
      // The backend dropped the pending step: resync with it.
      if (failure === "WRONG_STAGE" || failure === "PHONE_CODE_EXPIRED") {
        api.getState().then(onstate, () => {});
      }
    } finally {
      busy = false;
    }
  }

  // Seconds until the on-screen QR token expires; a plain countdown, the
  // refresh itself happens when the next check brings back a fresh QR.
  let secondsLeft = $state(0);
  // One QR check in flight at a time: the old tick could resolve after the
  // user switched to the phone flow and drag the screen back to needQr.
  let qrCheckBusy = false;

  // While a QR is on screen, poll for the scan: the backend's watcher flips
  // its flag and the next check finishes the login. The same tick advances
  // the countdown; when it hits 0 the backend re-exports the expired token,
  // so the next check returns a fresh QR and the effect starts it over.
  $effect(() => {
    if (login.stage !== "needQr") return;
    let live = true;
    const left = () => Math.max(0, login.expires - Math.floor(Date.now() / 1000));
    secondsLeft = left();
    const timer = setInterval(() => {
      secondsLeft = left();
      if (qrCheckBusy) return;
      qrCheckBusy = true;
      api
        .checkQr()
        .then(
          (next) => {
            // A late answer after leaving the QR screen (cancel/phone switch)
            // must not drag the UI back to needQr.
            if (live) onstate(next);
          },
          () => {},
        )
        .finally(() => {
          qrCheckBusy = false;
        });
    }, 2000);
    return () => {
      live = false;
      qrCheckBusy = false;
      clearInterval(timer);
    };
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (login.stage === "needPhone") run(() => api.requestCode(phone));
    else if (login.stage === "needCode") run(() => api.submitCode(code));
    else run(() => api.submitPassword(password));
  }

  function focus(node: HTMLInputElement) {
    node.focus();
  }
</script>

<Card {title}>
  {#if login.stage === "needQr"}
    <div class="qr">
      <!-- The backend renders the SVG; it is our own output, not user input. -->
      {@html login.token}
    </div>
    <p class="dim">
      Откройте Telegram на телефоне: Настройки → Устройства → Подключить устройство и наведите
      камеру на код.
    </p>
    <p class="dim">Код обновится через {secondsLeft} с</p>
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

    <p class="error" role="alert">{error}</p>

    {#if keysRejected}
      <p class="dim">
        Telegram заблокировал встроенный ключ. Возьмите свой на
        <span class="mono">my.telegram.org/apps</span> и вставьте через «Сменить ключи API» —
        после этого QR и номер заработают.
      </p>
    {/if}

    <button
      type="submit"
      disabled={busy ||
        (login.stage === "needPhone" && phone.trim().length < 5) ||
        (login.stage === "needCode" && code.trim().length === 0) ||
        (login.stage === "needPassword" && password.length === 0)}
    >
      {busy ? "Подождите…" : login.stage === "needPhone" ? "Получить код" : "Войти"}
    </button>
  </form>

  <div class="links">
    {#if login.stage === "needPhone"}
      <button class="link" type="button" disabled={busy} onclick={() => run(api.loginQr)}>
        Войти по QR-коду
      </button>
    {:else}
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
  {/if}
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
</Card>

<style>
  p {
    margin: 0;
  }

  .qr {
    display: flex;
    justify-content: center;
    padding: 8px;
  }

  .qr :global(svg) {
    width: 232px;
    height: 232px;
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
    font-size: 13px;
  }

  .links .attention {
    font-weight: 600;
    text-decoration: underline;
  }
</style>
