<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { api, describeError, errorCode, type NetStatus, type SecurityStatus, type UiState } from "../lib/ipc";
  import { lazyComponent } from "../lib/lazy.svelte";
  import { clearSlotWebDataAsync } from "../lib/slotWipe";
  import Card from "./Card.svelte";
  import Confirm from "../lib/Confirm.svelte";
  import Icon from "../lib/Icon.svelte";
  import PasswordEyeIcon from "../lib/PasswordEyeIcon.svelte";
  import { createPillSpring, squish } from "../lib/liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "../lib/overlay";
  import { chooseTheme, savedTheme, THEME_LABEL, type Theme } from "../lib/theme";
  import ThemeGlyph from "../lib/ThemeGlyph.svelte";

  let hiddenPinCardEl = $state<HTMLDivElement>();
  let hiddenPinRestoreFocusEl: HTMLElement | null = null;
  function onHiddenPinWindowKey(event: KeyboardEvent) {
    if (!hiddenUnlockOpen || event.defaultPrevented || event.isComposing || overlayAboveDrawerOpen(hiddenPinCardEl)) return;
    if (document.querySelector('[role="alertdialog"][aria-modal="true"]')) return;
    if (event.key === "Escape" && !event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeHiddenUnlockModal();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, hiddenPinCardEl);
    }
  }

  const NetworkSetupModalLazy = lazyComponent(() => import("../lib/NetworkSetupModal.svelte"));

  type LoginState = Extract<UiState, { stage: "needPhone" | "needQr" | "needCode" | "needPassword" }>;

  let {
    state: login,
    onstate,
    suspended = false,
    top,
  }: { state: LoginState; onstate: (next: UiState) => void; suspended?: boolean; top?: Snippet } = $props();

  const STAGE_ORDER: Record<LoginState["stage"], number> = {
    needQr: 0,
    needPhone: 1,
    needCode: 2,
    needPassword: 3,
  };

  function normalizeQrSvg(raw: string): string | null {
    const trimmed = raw.trimStart();
    const stripped = trimmed.startsWith("<?xml")
      ? trimmed.replace(/^<\?xml[\s\S]*?\?>\s*/i, "")
      : trimmed;
    return /^<svg\b/i.test(stripped) ? stripped : null;
  }

  const qrSvg = $derived(login.stage === "needQr" ? normalizeQrSvg(login.token) : null);
  let qrImgError = $state(false);
  let stageDir = $state<"fade" | "from-left" | "from-right">("fade");
  let lastDirStage: LoginState["stage"] | null = null;
  let activeTheme = $state<Theme>(
    typeof document !== "undefined" &&
      (document.documentElement.dataset.theme === "light" ||
        document.documentElement.dataset.theme === "dark")
      ? document.documentElement.dataset.theme
      : savedTheme(),
  );

  function toggleLoginTheme() {
    const next: Theme = activeTheme === "dark" ? "light" : "dark";
    activeTheme = next;
    chooseTheme(next);
  }

  let phone = $state("");
  let code = $state("");
  let password = $state("");
  let showPassword = $state(false);
  let busy = $state(false);
  let error = $state("");
  let panicWarning = $state("");
  /** Connection hint from the QR poller. Kept apart from run()'s errors so a
   * recovered poll can clear it without touching a command's message. */
  let pollError = $state("");
  /** Telegram rejected the API keys themselves: offer to re-enter them. */
  let keysRejected = $state(false);
  /** Changing API keys erases every local account — confirm before doing it. */
  let confirmKeys = $state(false);
  let securityStatus = $state<SecurityStatus | null>(null);
  let netStatus = $state<NetStatus | null>(null);
  let netModalOpen = $state(false);
  let netChanged = false;
  let hiddenUnlockOpen = $state(false);
  let hiddenPinDraft = $state("");
  let hiddenPinError = $state("");
  let hiddenPinBusy = $state(false);

  let hiddenPinSeq = 0;
  let netStatusSeq = 0;

  function closeHiddenUnlockModal() {
    hiddenPinSeq += 1;
    hiddenUnlockOpen = false;
    hiddenPinDraft = "";
    hiddenPinError = "";
    hiddenPinBusy = false;
    const prev = hiddenPinRestoreFocusEl;
    hiddenPinRestoreFocusEl = null;
    if (prev && prev.isConnected) {
      void tick().then(() => {
        if (prev.isConnected && !document.querySelector(".lock-overlay, .security-curtain")) {
          prev.focus();
        }
      });
    }
  }

  async function clearWipedSlotsFromStorage(wipedSlots: string[]): Promise<number> {
    if (!wipedSlots.length) return 0;
    let failed = 0;
    for (const slot of wipedSlots) {
      try {
        if (!(await clearSlotWebDataAsync(slot))) failed += 1;
      } catch {
        failed += 1;
      }
    }
    return failed;
  }

  $effect(() => {
    void api
      .securityStatus()
      .then((status) => {
        if (alive && status) securityStatus = status;
      })
      .catch(() => {});
    const req = ++netStatusSeq;
    void api
      .netStatus()
      .then((st) => {
        if (alive && req === netStatusSeq && st) netStatus = st;
      })
      .catch(() => {});
  });

  async function openNetworkSetup() {
    if (suspended || NetworkSetupModalLazy.loading) return;
    const gen = uiGen;
    netChanged = false;
    const modal = await NetworkSetupModalLazy.load();
    if (!alive || suspended || gen !== uiGen || hiddenUnlockOpen || confirmKeys) return;
    netModalOpen = Boolean(modal);
    if (!modal) error = "Не удалось открыть настройки сети";
    else if (error === "Не удалось открыть настройки сети") error = "";
  }

  function closeNetworkSetup() {
    netModalOpen = false;
    const req = ++netStatusSeq;
    void api
      .netStatus()
      .then((st) => {
        if (alive && req === netStatusSeq && st) netStatus = st;
      })
      .catch(() => {});
    if (netChanged) {
      netChanged = false;
      if (login.stage === "needQr") {
        void refreshQr();
      }
    }
  }

  async function submitHiddenPin(event?: Event) {
    event?.preventDefault();
    if (hiddenPinBusy || !hiddenPinDraft.trim()) return;
    hiddenPinBusy = true;
    hiddenPinError = "";
    panicWarning = "";
    const pinSeq = ++hiddenPinSeq;
    const gen = uiGen;
    try {
      const res = await api.securityVerifyPin(hiddenPinDraft.trim());
      if (res.outcome === "panic") {
        const failedStorage = await clearWipedSlotsFromStorage(res.wipedSlots ?? []);
        const backendFailed = res.failedSlots ?? [];
        if (!alive || gen !== uiGen) return;
        securityStatus = res.status;
        if (pinSeq === hiddenPinSeq && hiddenUnlockOpen) closeHiddenUnlockModal();
        const warningParts: string[] = [];
        if (backendFailed.length > 0) {
          warningParts.push(`аккаунты: ${backendFailed.join(", ")}`);
        }
        if (failedStorage > 0) {
          warningParts.push(`локальные данные (${failedStorage})`);
        }
        if (warningParts.length > 0) {
          panicWarning = `Panic PIN: не удалось полностью очистить — ${warningParts.join("; ")}`;
        }
        const next = await api.getState();
        if (alive && gen === uiGen) applyState(next);
        return;
      }
      if (!alive || pinSeq !== hiddenPinSeq || !hiddenUnlockOpen || gen !== uiGen) return;
      securityStatus = res.status;
      if (res.outcome === "invalid") {
        hiddenPinError = "Неверный PIN-код";
        hiddenPinDraft = "";
        return;
      }
      hiddenPinDraft = "";
      const next = await api.getState();
      if (!alive || gen !== uiGen || pinSeq !== hiddenPinSeq || !hiddenUnlockOpen) return;
      closeHiddenUnlockModal();
      applyState(next);
    } catch (err) {
      if (alive && pinSeq === hiddenPinSeq && hiddenUnlockOpen) {
        hiddenPinError = describeError(err);
      }
    } finally {
      if (pinSeq === hiddenPinSeq) hiddenPinBusy = false;
    }
  }

  let qrRefreshing = $state(false);
  let qrPulse = $state(false);
  let qrHint = $state("");
  let codeHelpOpen = $state(false);
  let codeResending = $state(false);
  let codeResendNotice = $state("");
  let pulseTimer: ReturnType<typeof setTimeout> | null = null;
  let hintTimer: ReturnType<typeof setTimeout> | null = null;

  let switchEl = $state<HTMLDivElement>();
  let switchPillEl = $state<HTMLSpanElement>();
  let switchSpring: ReturnType<typeof createPillSpring> | null = null;
  let lastSwitchStage: LoginState["stage"] | null = null;

  function clearFeedbackTimers() {
    if (pulseTimer) {
      clearTimeout(pulseTimer);
      pulseTimer = null;
    }
    if (hintTimer) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
  }

  /** The component is gone once App switches to the main screen; a late
   * answer must not pull the signed-in user back to a login form. */
  let alive = true;
  $effect(() => () => {
    alive = false;
    clearFeedbackTimers();
  });

  /** Bumped by every applied state, so results from an older generation can
   * be told apart from the current screen and dropped. */
  let uiGen = 0;

  function applyState(next: UiState) {
    if (suspended) return;
    uiGen += 1;
    onstate(next);
  }

  let resyncAfterCancel = false;
  $effect(() => {
    if (suspended) {
      uiGen += 1;
      resyncAfterCancel ||= busy;
      return;
    }
    // A failed cancel can resume this screen before or after a submitted
    // command settles. Its old reply was invalidated, so read the actual stage.
    if (resyncAfterCancel && !busy) {
      resyncAfterCancel = false;
      void run(api.getState);
    }
  });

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
    if (busy || suspended) return;
    const gen = uiGen;
    const rGen = ++reqGen;
    busy = true;
    error = "";
    keysRejected = false;
    try {
      const next = await action();
      // The screen may have been left (or moved on) while the command ran.
      if (!alive || suspended || gen !== uiGen || rGen !== reqGen) return;
      code = "";
      password = "";
      applyState(next);
    } catch (err) {
      if (!alive || suspended || gen !== uiGen || rGen !== reqGen) return;
      password = "";
      showPassword = false;
      error = describeError(err);
      const failure = errorCode(err);
      keysRejected = failure === "API_ID_INVALID" || failure === "API_ID_PUBLISHED_FLOOD";
      // The backend dropped the pending step: resync with it.
      if (failure === "WRONG_STAGE" || failure === "PHONE_CODE_EXPIRED") {
        api.getState().then(
          (next) => {
            // Never let the resync override a command that started later or is still in flight.
            if (alive && gen === uiGen && rGen === reqGen && !busy && !hiddenPinBusy) applyState(next);
          },
          () => {},
        );
      }
    } finally {
      if (rGen === reqGen) busy = false;
    }
  }

  async function resendCode() {
    if (busy || suspended || login.stage !== "needCode") return;
    const targetPhone = login.phone;
    codeResending = true;
    codeResendNotice = "";
    const request = reqGen + 1;
    try {
      await run(() => api.requestCode(targetPhone));
      if (alive && !suspended && request === reqGen && login.stage === "needCode" && !error) {
        codeResendNotice = `Запросили повторную отправку кода на ${targetPhone}. Проверьте чат «Telegram» на других устройствах и SMS.`;
      }
    } finally {
      if (request === reqGen) codeResending = false;
    }
  }

  async function refreshQr() {
    if (busy || suspended || login.stage !== "needQr") return;
    qrRefreshing = true;
    qrHint = "";
    if (hintTimer) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
    const prevToken = login.token;
    const refresh = run(api.qrRefresh);
    const request = reqGen;
    try {
      await refresh;
    } finally {
      if (request === reqGen) qrRefreshing = false;
      if (alive && !suspended && request === reqGen && login.stage === "needQr" && !error) {
        if (pulseTimer) clearTimeout(pulseTimer);
        qrPulse = true;
        pulseTimer = setTimeout(() => {
          qrPulse = false;
          pulseTimer = null;
        }, 360);

        if (login.token === prevToken) {
          qrHint = "Текущий код ещё действует";
          hintTimer = setTimeout(() => {
            qrHint = "";
            hintTimer = null;
          }, 2500);
        }
      }
    }
  }

  // Mount and clean up the spring pill on the segmented mode switcher.
  $effect(() => {
    const el = switchEl;
    const pill = switchPillEl;
    if (!el || !pill) {
      switchSpring = null;
      lastSwitchStage = null;
      return;
    }
    const spring = createPillSpring(el, pill, "x");
    switchSpring = spring;
    lastSwitchStage = null;

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            spring.sync(el.querySelector<HTMLElement>("button.on"), true);
          })
        : null;
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      spring.destroy();
      if (switchSpring === spring) switchSpring = null;
    };
  });

  // Sync the spring pill whenever the active mode changes (immediate on mount, spring afterwards).
  $effect(() => {
    const stage = login.stage;
    const el = switchEl;
    const spring = switchSpring;
    if (!el || !spring || (stage !== "needQr" && stage !== "needPhone")) {
      lastSwitchStage = null;
      return;
    }
    const immediate = lastSwitchStage === null;
    lastSwitchStage = stage;
    spring.sync(el.querySelector<HTMLElement>("button.on"), immediate);
  });

  // Clear the non-alert QR hint whenever a fresh token arrives or the stage leaves needQr.
  $effect(() => {
    const currentToken = login.stage === "needQr" ? login.token : "";
    void currentToken;
    qrImgError = false;
    qrHint = "";
    if (hintTimer) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
  });

  // Track directional glide (left/right) before the keyed stage mounts.
  $effect.pre(() => {
    const stage = login.stage;
    if (lastDirStage === null) {
      lastDirStage = stage;
      return;
    }
    if (stage === lastDirStage) return;
    const prevOrder = STAGE_ORDER[lastDirStage];
    const nextOrder = STAGE_ORDER[stage];
    stageDir = nextOrder > prevOrder ? "from-right" : "from-left";
    lastDirStage = stage;
  });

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
    // A parent-driven navigation can bypass applyState(). Drop the previous
    // form's response and release the new form even if the old IPC is stalled.
    uiGen += 1;
    reqGen += 1;
    busy = false;
    error = "";
    pollError = "";
    keysRejected = false;
    qrRefreshing = false;
    qrPulse = false;
    qrHint = "";
    codeHelpOpen = false;
    codeResending = false;
    codeResendNotice = "";
    clearFeedbackTimers();
    code = "";
    password = "";
    showPassword = false;
  });

  // Seconds until the on-screen QR token expires; a plain countdown, the
  // refresh itself happens when the next check brings back a fresh QR.
  let secondsLeft = $state(0);

  // While a QR is on screen, poll for the scan every 2000ms and tick the
  // visual countdown smoothly every 1000ms. When it hits 0 the backend
  // re-exports the expired token, so the next check returns a fresh QR.
  $effect(() => {
    if (suspended || login.stage !== "needQr") return;
    const { token, expires } = login;
    let live = true;
    // One QR check in flight per effect generation: the old tick could
    // resolve after the user switched stages and drag the screen back.
    let qrCheckBusy = false;
    /** Consecutive check failures; a successful answer restores the count. */
    let failures = 0;
    let unlistenQr: (() => void) | null = null;
    const left = () => Math.max(0, expires - Math.floor(Date.now() / 1000));
    const checkNow = () => {
      secondsLeft = left();
      // A user command is in flight: the backend has already committed to its
      // answer, so a poll sent now would only race that answer. `busy` is read
      // inside the timer callback, not in the effect body, so it is not
      // tracked as a dependency.
      if (qrCheckBusy || busy || hiddenUnlockOpen || suspended) return;
      qrCheckBusy = true;
      const checkGen = uiGen;
      const request = reqGen;
      const current = () => live && !suspended && !hiddenUnlockOpen && !busy && checkGen === uiGen && request === reqGen;
      api
        .checkQr()
        .then(
          (next) => {
            // A late answer after leaving the QR screen (cancel/phone switch)
            // or after a newer command committed must not drag the UI back.
            if (!current()) return;
            failures = 0;
            // The connection is back: the poll hint expires on its own.
            pollError = "";
            // An unchanged QR must keep its original countdown baseline.
            if (next.stage === "needQr" && next.token === token && next.expires === expires) return;
            applyState(next);
          },
          () => {
            if (!current()) return;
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
    };
    secondsLeft = left();
    const clock = setInterval(() => {
      secondsLeft = left();
    }, 1000);
    const timer = setInterval(checkNow, 2000);
    if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen("project_alpha:qr-scanned", () => {
            if (live) checkNow();
          }),
        )
        .then((unlisten) => {
          if (!live) unlisten();
          else unlistenQr = unlisten;
        })
        .catch(() => {});
    }
    return () => {
      live = false;
      unlistenQr?.();
      clearInterval(clock);
      clearInterval(timer);
    };
  });

  const canSubmit = $derived(!busy && !suspended && (
    (login.stage === "needPhone" && phone.trim().length >= 5) ||
    (login.stage === "needCode" && code.trim().length > 0) ||
    (login.stage === "needPassword" && password.length > 0)
  ));

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    if (login.stage === "needPhone") run(() => api.requestCode(phone));
    else if (login.stage === "needCode") run(() => api.submitCode(code));
    else run(() => api.submitPassword(password));
  }

  function focus(node: HTMLElement) {
    node.focus();
  }
</script>

{#snippet modeSwitch()}
  <div class="mode-switch segmented" role="group" aria-label="Способ входа" bind:this={switchEl}>
    <span class="switch-pill" aria-hidden="true" bind:this={switchPillEl}></span>
    <button
      type="button"
      class:on={login.stage === "needQr"}
      aria-pressed={login.stage === "needQr"}
      aria-label="Войти по QR-коду"
      disabled={busy || suspended}
      onclick={() => {
        if (login.stage !== "needQr") run(api.loginQr);
      }}
    >
      QR-код
    </button>
    <button
      type="button"
      class:on={login.stage === "needPhone"}
      aria-pressed={login.stage === "needPhone"}
      aria-label="Войти по номеру"
      disabled={busy || suspended}
      onclick={() => {
        if (login.stage !== "needPhone") run(api.backToPhone);
      }}
    >
      По номеру
    </button>
  </div>
{/snippet}

<Card
  title=""
  wide={login.stage === "needQr" || login.stage === "needPhone"}
  {top}
  headerRight={login.stage === "needQr" || login.stage === "needPhone" ? modeSwitch : undefined}
>
  <div class="stage-viewport" class:primary-stage={login.stage === "needQr" || login.stage === "needPhone"}>
  {#key login.stage}
    <div
      class="stage-body"
      class:dir-left={stageDir === "from-left"}
      class:dir-right={stageDir === "from-right"}
    >
      {#if login.stage === "needQr"}
        <div class="qr-layout">
          <div class="qr-col">
            <div
              class="qr"
              role={qrSvg && !qrImgError ? "img" : "status"}
              aria-label={qrSvg && !qrImgError ? "QR-код для входа в Telegram" : "Не удалось отобразить QR-код"}
              tabindex="-1"
              use:focus
            >
              <div class="qr-card" class:pulse={qrPulse}>
                {#key login.token}
                  <div class="qr-svg">
                    <!-- The backend renders the SVG; render as an inert data-URI image. -->
                    {#if qrSvg && !qrImgError}
                      <img
                        class="qr-img"
                        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`}
                        alt=""
                        draggable="false"
                        onerror={() => {
                          qrImgError = true;
                        }}
                      />
                    {:else}
                      <div class="qr-fallback">
                        <span>Не удалось отобразить QR-код</span>
                      </div>
                    {/if}
                  </div>
                {/key}
              </div>
            </div>
          </div>

          <div class="qr-info">
            <h1 class="qr-title">{title}</h1>

            <ol class="qr-steps">
              <li>
                <span class="step-num" aria-hidden="true">1.</span>
                <span>Откройте Telegram на телефоне</span>
              </li>
              <li>
                <span class="step-num" aria-hidden="true">2.</span>
                <span>Настройки → Устройства → Подключить устройство</span>
              </li>
              <li>
                <span class="step-num" aria-hidden="true">3.</span>
                <span>Наведите камеру на код</span>
              </li>
            </ol>

            {#if login.expires > 0}
              <p class="qr-timer" class:expiring={secondsLeft <= 5}>
                {secondsLeft === 0
                  ? "Код истёк — обновится автоматически…"
                  : `Код обновится через ${secondsLeft} с`}
              </p>
            {/if}

            {#if qrHint}
              <p class="qr-hint">{qrHint}</p>
            {/if}

            <button
              class="action-btn qr-refresh-btn"
              type="button"
              disabled={busy || suspended}
              aria-busy={qrRefreshing}
              onclick={refreshQr}
              use:squish={{ scale: 0.97 }}
            >
              <Icon name={qrRefreshing ? "loading-ring" : "refresh"} size={14} />
              <span>Обновить код</span>
            </button>
          </div>
        </div>
      {:else}
        <div class="form-stage" class:centered={login.stage === "needPhone"}>
          <h1 class="stage-title">{title}</h1>
          <form onsubmit={submit}>
          {#if login.stage === "needPhone"}
            <label class="field">
              <span>Номер телефона в международном формате</span>
              <input
                bind:value={phone}
                readonly={busy || suspended}
                use:focus
                type="tel"
                autocomplete="off"
                placeholder="+7 900 000 00 00"
              />
            </label>
          {:else if login.stage === "needCode"}
            <p class="stage-note">
              Код отправлен на <strong>{login.phone}</strong> — в Telegram на другом устройстве или по SMS.
            </p>
            <label class="field">
              <span>Код</span>
              <input
                class="otp-input"
                bind:value={code}
                oninput={() => {
                  if (codeResendNotice) codeResendNotice = "";
                }}
                readonly={busy || suspended}
                use:focus
                inputmode="numeric"
                autocomplete="one-time-code"
                placeholder="12345"
              />
            </label>
            {#if codeResendNotice}
              <p class="code-resend-notice" role="status">{codeResendNotice}</p>
            {/if}
          {:else}
            <p class="stage-note">На аккаунте включена двухэтапная проверка.</p>
            <label class="field">
              <span>Пароль{login.hint ? ` (подсказка: ${login.hint})` : ""}</span>
              <div class="pw-wrap">
                <input
                  bind:value={password}
                  readonly={busy || suspended}
                  use:focus
                  type={showPassword ? "text" : "password"}
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="pw-toggle"
                  disabled={busy || suspended}
                  aria-label={showPassword ? "Скрыть пароль" : "Показать пароль"}
                  aria-pressed={showPassword}
                  use:squish={{ scale: 0.88 }}
                  onclick={() => (showPassword = !showPassword)}
                >
                  <PasswordEyeIcon revealed={showPassword} size={16} />
                </button>
              </div>
            </label>
          {/if}

          <button
            class="primary-btn"
            type="submit"
            aria-busy={busy}
            disabled={!canSubmit}
            use:squish={{ scale: 0.97 }}
          >
            {busy ? "Подождите…" : login.stage === "needPhone" ? "Получить код" : "Войти"}
          </button>
        </form>

        {#if login.stage === "needCode"}
          <div class="code-recovery-group">
            <button
              class="action-btn"
              type="button"
              disabled={busy || suspended}
              aria-busy={codeResending}
              onclick={() => void resendCode()}
              use:squish={{ scale: 0.97 }}
            >
              <Icon name={codeResending ? "loading-ring" : "refresh"} size={14} />
              <span>{codeResending ? "Отправляем код…" : "Отправить код повторно"}</span>
            </button>
            <button
              class="code-help-toggle"
              type="button"
              aria-expanded={codeHelpOpen}
              aria-controls="login-code-help"
              onclick={() => (codeHelpOpen = !codeHelpOpen)}
            >
              <span>Не пришёл код?</span>
              <Icon name={codeHelpOpen ? "chevron-up" : "chevron-down"} size={14} />
            </button>
            {#if codeHelpOpen}
              <div id="login-code-help" class="code-help-panel">
                <p>
                  Сначала Telegram отправляет код в служебный чат «Telegram» на уже авторизованном устройстве. Если код не пришёл в течение минуты:
                </p>
                <ul>
                  <li>Нажмите «Отправить код повторно» выше — новый запрос уйдёт на <strong>{login.phone}</strong> (с учётом лимита ожидания Telegram).</li>
                  <li>Проверьте номер телефона или нажмите «Другой номер», чтобы ввести его заново.</li>
                  <li>При проблемах с доставкой проверьте «Настройку сети и прокси» внизу окна.</li>
                </ul>
              </div>
            {/if}
          </div>
        {/if}

        {#if login.stage === "needCode" || login.stage === "needPassword"}
          <button
            class="action-btn"
            type="button"
            disabled={busy || suspended}
            onclick={() => run(api.backToPhone)}
            use:squish={{ scale: 0.97 }}
          >
            <Icon name="back" size={14} />
            <span>Другой номер</span>
          </button>
        {/if}
        </div>
      {/if}
    </div>
  {/key}
  </div>

  {#if error}
    <div class="alert-banner error" role="alert"><Icon name="alert-triangle" size={16} tone="solid" /><span>{error}</span></div>
  {/if}

  {#if panicWarning}
    <div class="alert-banner error" role="alert"><Icon name="alert-triangle" size={16} tone="solid" /><span>{panicWarning}</span></div>
  {/if}

  {#if pollError}
    <div class="alert-banner error" role="alert"><Icon name="alert-triangle" size={16} tone="solid" /><span>{pollError}</span></div>
  {/if}

  {#if keysRejected}
    <div class="keys-hint">
      <p>
        Telegram заблокировал встроенный ключ. Возьмите свой на
        <span class="mono">my.telegram.org/apps</span> и вставьте через «Сменить ключи API» —
        после этого QR и номер заработают.
      </p>
    </div>
  {/if}

  {#snippet footer()}
    <div class="login-footer-links">
      {#if securityStatus?.hasPin && !securityStatus.revealed}
        <button
          class="footer-link footer-link-icon"
          type="button"
          disabled={busy || suspended || hiddenPinBusy}
          onclick={() => {
            hiddenPinRestoreFocusEl =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            hiddenPinDraft = "";
            hiddenPinError = "";
            hiddenUnlockOpen = true;
          }}
          use:squish={{ scale: 0.97 }}
        >
          <Icon name="lock" size={13} />
          <span>Разблокировать скрытые</span>
        </button>
      {/if}
      <button
        class="footer-link footer-link-icon"
        type="button"
        disabled={busy || suspended}
        aria-busy={NetworkSetupModalLazy.loading}
        onclick={openNetworkSetup}
        use:squish={{ scale: 0.97 }}
      >
        <Icon name="globe" size={13} />
        <span>Прокси и WS-обход</span>
        {#if netStatus?.tgWsProxyEnabled}
          <span class="footer-pill ok">WS</span>
        {:else if netStatus && netStatus.effectiveRoute !== "direct"}
          <span class="footer-pill">{netStatus.effectiveRoute}</span>
        {/if}
      </button>
      <button
        class="footer-link footer-link-icon"
        class:attention={keysRejected}
        type="button"
        disabled={busy || suspended}
        onclick={() => (confirmKeys = true)}
        use:squish={{ scale: 0.97 }}
      >
        <Icon name="key" size={13} />
        <span>Сменить ключи API</span>
      </button>
      <button
        class="footer-link theme-toggle-link"
        type="button"
        aria-label={activeTheme === "dark" ? "Переключить на светлую тему" : "Переключить на тёмную тему"}
        onclick={toggleLoginTheme}
        use:squish={{ scale: 0.97 }}
      >
        <ThemeGlyph theme={activeTheme === "dark" ? "light" : "dark"} size={14} />
        <span>{THEME_LABEL[activeTheme === "dark" ? "light" : "dark"]} тема</span>
      </button>
    </div>
  {/snippet}
</Card>

{#if hiddenUnlockOpen}
  <div class="hidden-pin-backdrop" onclick={closeHiddenUnlockModal} role="presentation">
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div
      class="hidden-pin-card glass-panel-static"
      role="dialog"
      aria-modal="true"
      aria-labelledby="login-hidden-pin-title"
      tabindex="-1"
      bind:this={hiddenPinCardEl}
      onclick={(e) => e.stopPropagation()}
    >
      <form style="display:contents" onsubmit={submitHiddenPin}>
        <h3 id="login-hidden-pin-title">Скрытые аккаунты</h3>
        <p class="dim">Введите PIN-код, чтобы увидеть скрытые аккаунты.</p>
        <input
          class="os-input"
          type="password"
          aria-label="Rust PIN-код"
          bind:value={hiddenPinDraft}
          readonly={hiddenPinBusy}
          autocomplete="off"
          placeholder="PIN-код"
          use:focus
        />
        {#if hiddenPinError}
          <p class="hidden-pin-err" role="alert">{hiddenPinError}</p>
        {/if}
        <div class="hidden-pin-actions">
          <button type="button" class="ghost" onclick={closeHiddenUnlockModal}>Отмена</button>
          <button type="submit" disabled={hiddenPinBusy || !hiddenPinDraft.trim()}>
            {hiddenPinBusy ? "…" : "Подтвердить"}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<svelte:window onkeydowncapture={onHiddenPinWindowKey} />

{#if netModalOpen && NetworkSetupModalLazy.current}
  {@const NetworkSetupModal = NetworkSetupModalLazy.current}
  <NetworkSetupModal
    onclose={closeNetworkSetup}
    onupdated={() => {
      netChanged = true;
    }}
  />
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

<style>
  p {
    margin: 0;
  }

  .mode-switch.segmented {
    position: relative;
    display: inline-grid;
    max-width: 100%;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 3px;
    gap: 4px;
    border-radius: 11px;
    background: rgb(255 255 255 / 5%);
    overflow: hidden;
    border: 1px solid rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 22%);
  }

  .switch-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
    box-sizing: border-box;
    border-radius: 8px;
    background: linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 6%) 100%);
    border: 1px solid rgb(255 255 255 / 18%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 16%),
      0 1px 3px rgb(0 0 0 / 24%);
  }

  .segmented button {
    position: relative;
    z-index: 1;
    padding: 4px 12px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    white-space: normal;
    min-width: 0;
    overflow-wrap: anywhere;
    transition: color 150ms ease;
  }

  .segmented button:hover:not(.on):not(:disabled) {
    color: var(--text);
  }

  .segmented button:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: -2px;
  }

  .segmented button.on {
    color: var(--text);
    font-weight: 600;
  }

  .stage-viewport {
    min-width: 0;
    overflow: visible;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }

  .stage-viewport.primary-stage {
    min-height: 256px;
  }

  .stage-body {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 16px;
    animation: stage-in calc(340ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .stage-body.dir-left {
    animation: stage-in-left calc(360ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .stage-body.dir-right {
    animation: stage-in-right calc(360ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .form-stage {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 16px;
    width: 100%;
  }

  .form-stage.centered {
    max-width: 392px;
    margin: 0 auto;
  }

  .stage-title {
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.03em;
    line-height: 1.25;
    color: var(--text);
  }

  @keyframes stage-in {
    from {
      opacity: 0;
      transform: translate3d(0, 8px, 0) scale(0.99);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes stage-in-left {
    from {
      opacity: 0;
      transform: translate3d(-20px, 0, 0) scale(0.988);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes stage-in-right {
    from {
      opacity: 0;
      transform: translate3d(20px, 0, 0) scale(0.988);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .qr-layout {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 28px;
    align-items: center;
  }

  .qr-col {
    display: flex;
    justify-content: center;
  }

  .qr {
    display: flex;
    justify-content: center;
    outline: none;
  }

  .qr-card {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 8px;
    border-radius: 18px;
    background: #ffffff;
    border: 1px solid rgb(206 224 252 / 22%);
    box-shadow:
      0 10px 26px rgb(0 0 0 / 34%),
      0 2px 8px rgb(0 0 0 / 22%),
      0 0 0 4px rgb(155 200 255 / 7%);
  }

  .qr-card.pulse {
    animation: qr-pulse 380ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  @keyframes qr-pulse {
    0% {
      transform: scale(1);
    }
    45% {
      transform: scale(1.022);
    }
    100% {
      transform: scale(1);
    }
  }

  .qr-svg {
    display: inline-flex;
    animation: qr-swap 280ms cubic-bezier(0.22, 1, 0.36, 1) both;
  }

  .qr-fallback {
    width: 200px;
    height: 200px;
    display: grid;
    place-items: center;
    padding: 16px;
    text-align: center;
    border-radius: 10px;
    background: #f1f5f9;
    color: #334155;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  @keyframes qr-swap {
    from {
      opacity: 0;
      transform: scale(0.96);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .qr :global(svg),
  .qr-svg img {
    display: block;
    width: 200px;
    height: 200px;
  }

  .qr-info {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 16px;
    min-width: 0;
  }

  .qr-title {
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--text);
  }

  .qr-steps {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .qr-steps li {
    display: flex;
    align-items: baseline;
    gap: 8px;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
  }

  :global(:root[data-icon-pack="hellas"]) .step-num {
    color: var(--accent);
  }

  .step-num {
    flex: none;
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--text);
  }

  .qr-timer {
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    transition: color 200ms ease;
  }

  .qr-timer.expiring {
    color: var(--warning-fg, #f59e0b);
  }

  .qr-hint {
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    animation: stage-in 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .action-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    width: 100%;
    padding: 8px 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(var(--glass-rgb, 16 22 34) / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition:
      background 150ms ease,
      border-color 150ms ease,
      box-shadow 150ms ease;
  }

  .qr-refresh-btn {
    width: auto;
    align-self: flex-start;
  }

  .action-btn :global(.ox-icon) {
    color: var(--text-dim);
    transition:
      color 150ms ease,
      filter 150ms ease;
  }

  .action-btn:hover:not(:disabled) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(var(--glass-rgb, 16 22 34) / 72%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 20%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 14%),
      0 4px 12px rgb(0 0 0 / 16%);
  }

  .action-btn:hover:not(:disabled) :global(.ox-icon) {
    color: var(--accent);
    filter: var(--icon-accent-glow);
  }

  form {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .field {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .field > span {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .stage-body input {
    width: 100%;
    min-width: 0;
    border-radius: var(--radius-control, 12px);
    padding: 10px 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4%) 0%, rgb(255 255 255 / 1%) 100%),
      color-mix(in srgb, var(--bg-input) 74%, rgb(var(--glass-rgb, 16 22 34) / 64%));
    border: 1px solid rgb(255 255 255 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 6%);
    transition:
      border-color 150ms ease,
      box-shadow 150ms ease;
  }

  .stage-body input:focus {
    border-color: color-mix(in srgb, var(--accent) 68%, rgb(255 255 255 / 24%));
    box-shadow:
      0 0 0 2.5px color-mix(in srgb, var(--focus-ring, var(--accent)) 38%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  .stage-body input:focus-visible {
    outline: none;
  }

  .pw-wrap {
    --eye-size: clamp(30px, calc(26px * var(--text-scale, 1)), 46px);
    position: relative;
    width: 100%;
    min-width: 0;
    display: flex;
    align-items: center;
    border-radius: var(--radius-control, 12px);
  }

  .pw-wrap input {
    flex: 1 1 auto;
    min-width: 0;
    padding-right: calc(12px + var(--eye-size));
  }

  .pw-wrap input::-ms-reveal,
  .pw-wrap input::-ms-clear {
    display: none;
  }

  .pw-toggle {
    position: absolute;
    right: 6px;
    width: var(--eye-size);
    height: var(--eye-size);
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    transition:
      color 150ms ease,
      background-color 150ms ease;
  }

  .pw-toggle :global(.pw-eye) {
    width: 60%;
    height: 60%;
  }

  .pw-toggle:hover:not(:disabled) {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }

  .pw-toggle[aria-pressed="true"] {
    color: var(--accent);
  }

  .stage-note {
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
  }

  .stage-note strong {
    color: var(--text);
    font-weight: 600;
  }

  .code-resend-notice {
    margin: 0;
    padding: 8px 10px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent);
    background: color-mix(in srgb, var(--ok) 11%, transparent);
    color: var(--ok);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  .code-recovery-group {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .code-help-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    padding: 4px 8px;
    border: 0;
    border-radius: var(--radius-control, 10px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }

  .code-help-toggle:hover {
    color: var(--text);
  }

  .code-help-panel {
    padding: 10px 12px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-input) 84%, transparent);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .code-help-panel p {
    margin: 0;
  }

  .code-help-panel ul {
    margin: 0;
    padding-inline-start: 1.25em;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .code-help-panel strong {
    color: var(--text);
    font-weight: 600;
  }

  .stage-body .otp-input {
    text-align: center;
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: 0.24em;
    font-variant-numeric: tabular-nums;
    padding: 10px 12px;
  }

  .primary-btn {
    width: 100%;
    padding: 10px 16px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid transparent;
    background: var(--accent);
    box-shadow: 0 2px 8px color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent-text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    transition:
      filter 150ms ease,
      opacity 150ms ease,
      box-shadow 150ms ease;
  }

  .primary-btn:hover:not(:disabled) {
    filter: brightness(1.06);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 34%),
      0 6px 18px color-mix(in srgb, var(--accent) 32%, transparent);
  }

  :global(:root[data-theme="light"]) .primary-btn:hover:not(:disabled) {
    filter: brightness(0.94);
  }

  .alert-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-height: 0;
    padding: 12px;
    border-radius: 12px;
    background: var(--danger-bg, color-mix(in srgb, var(--danger) 14%, transparent));
    border: 1px solid var(--danger-border, color-mix(in srgb, var(--danger) 38%, transparent));
    color: var(--danger);
    line-height: 1.4;
    animation: stage-in calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :is(.alert-banner, .action-btn, .footer-link) :global(.ox-icon) {
    flex: none;
    width: clamp(16px, 1.2em, 27px);
    height: clamp(16px, 1.2em, 27px);
  }

  .alert-banner :global(.ox-icon) {
    margin-top: 0.12em;
  }

  .keys-hint {
    padding: 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--warning-bg) 78%, transparent);
    border: 1px solid var(--warning-border);
    color: var(--warning-fg);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
  }

  .mono {
    font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  }

  .footer-link {
    min-width: 0;
    max-width: 100%;
    justify-content: flex-start;
    text-align: left;
    overflow-wrap: anywhere;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: 12px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition:
      color 150ms ease,
      background-color 150ms ease,
      border-color 150ms ease;
  }

  .footer-link:hover:not(:disabled) {
    color: var(--text);
    background: rgb(255 255 255 / 5%);
  }

  .footer-link.attention {
    color: var(--warning-fg);
    background: color-mix(in srgb, var(--warning-bg) 55%, transparent);
    border-color: var(--warning-border);
    font-weight: 600;
  }

  @media (max-width: 600px) {
    .qr-layout {
      grid-template-columns: 1fr;
      gap: 20px;
      justify-items: center;
    }

    .qr-info {
      align-items: center;
      text-align: center;
    }

    .qr-steps {
      text-align: left;
    }

    .qr-refresh-btn {
      align-self: center;
    }
  }

  :global(:root[data-theme="light"]) .mode-switch.segmented {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 7%);
  }

  :global(:root[data-theme="light"]) .switch-pill {
    background: linear-gradient(180deg, #ffffff 0%, rgb(248 250 252 / 94%) 100%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      inset 0 1px 0 #ffffff,
      0 1px 3px rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .qr-card {
    border-color: rgb(15 23 42 / 9%);
    box-shadow:
      0 6px 18px rgb(15 23 42 / 8%),
      0 1px 4px rgb(15 23 42 / 5%);
  }

  .footer-link-icon,
  .theme-toggle-link {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .footer-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: 0.02em;
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  }

  .footer-pill.ok {
    background: var(--ok-bg);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  :global(:root[data-theme="light"]) .stage-body input {
    background: linear-gradient(180deg, rgb(255 255 255 / 88%) 0%, rgb(246 248 252 / 76%) 100%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 94%);
  }

  :global(:root[data-theme="light"]) .stage-body input:focus {
    border-color: var(--accent);
    box-shadow:
      0 0 0 2px color-mix(in srgb, var(--accent) 20%, transparent),
      inset 0 1px 0 #ffffff;
  }

  :global(:root[data-theme="light"]) .action-btn {
    background: linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(246 248 252 / 72%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      0 2px 8px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .action-btn:hover:not(:disabled) {
    background: linear-gradient(180deg, rgb(255 255 255 / 96%) 0%, rgb(246 248 252 / 86%) 100%);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(15 23 42 / 14%));
    box-shadow:
      inset 0 1px 0 #ffffff,
      0 4px 12px rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .pw-toggle:hover:not(:disabled) {
    background: rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .footer-link:hover:not(:disabled) {
    background: rgb(15 23 42 / 5%);
  }

  @media (prefers-reduced-motion: reduce) {
    .stage-viewport {
      transition: none;
    }

    .stage-body,
    .stage-body.dir-left,
    .stage-body.dir-right,
    .qr-svg,
    .qr-card.pulse,
    .qr-hint,
    .alert-banner {
      animation: none;
    }

    .segmented button,
    .qr-timer,
    .pw-toggle,
    .primary-btn,
    .action-btn,
    .action-btn :global(.ox-icon),
    .footer-link,
    .stage-body input {
      transition: none;
    }
  }

  .login-footer-links {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    min-width: 0;
    gap: 4px 8px;
  }

  .login-footer-links .footer-link {
    flex: 0 1 auto;
  }

  @media (max-width: 560px), (max-height: 580px) {
    .stage-viewport.primary-stage {
      min-height: 0;
    }

    .stage-body,
    .form-stage {
      gap: 10px;
    }

    form {
      gap: 10px;
    }

    .stage-title {
      font-size: calc(17px * var(--text-scale, var(--scale, 1)));
    }

    .login-footer-links {
      justify-content: center;
      gap: 2px 6px;
    }

    .footer-link {
      padding: 4px 6px;
      font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    }
  }

  .hidden-pin-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-confirm, 79);
    isolation: isolate;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--scrim, rgb(5 10 18 / 55%));
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
  }

  :global(:root[data-eco="true"]) .hidden-pin-backdrop,
  :global(:root[data-hq="false"]) .hidden-pin-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .hidden-pin-backdrop {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  .hidden-pin-card {
    width: min(380px, calc(100vw - 32px));
    max-height: calc(100% - 32px);
    overflow-y: auto;
    overflow-wrap: anywhere;
    overscroll-behavior: contain;
    padding: 18px;
    border: 1px solid var(--contour-edge, rgb(255 255 255 / 14%));
    border-radius: 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .hidden-pin-card h3 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
  }

  .hidden-pin-card p {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .hidden-pin-err {
    color: var(--danger);
  }

  .hidden-pin-card :is(input, button) {
    min-width: 0;
    max-width: 100%;
    flex-shrink: 0;
  }

  .hidden-pin-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
  }

  .hidden-pin-actions button {
    flex: 1 0 max-content;
    white-space: normal;
  }

  /* Coordinated login entrance after the welcome Liquid Glass icon docks into Card. */
  .qr-card::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: 22px;
    border: 2px solid color-mix(in srgb, var(--accent) 64%, transparent);
    opacity: 0;
    pointer-events: none;
  }

  :global([data-welcome-reveal="active"]) .qr-card {
    animation: login-qr-bloom calc(560ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(150ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-card::after {
    animation: login-qr-halo calc(900ms * var(--anim-speed-scale, 1)) ease-out calc(220ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-title {
    animation: login-stagger-up calc(440ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(190ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-steps li:nth-child(1) {
    animation: login-stagger-up calc(400ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(250ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-steps li:nth-child(2) {
    animation: login-stagger-up calc(400ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(315ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-steps li:nth-child(3) {
    animation: login-stagger-up calc(400ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(380ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .qr-timer,
  :global([data-welcome-reveal="active"]) .qr-hint,
  :global([data-welcome-reveal="active"]) .qr-refresh-btn {
    animation: login-stagger-up calc(420ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(435ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .form-stage {
    animation: login-stagger-up calc(480ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(180ms * var(--anim-speed-scale, 1)) both;
  }

  @keyframes login-qr-bloom {
    from {
      opacity: 0;
      transform: translate3d(0, 10px, 0) scale(0.945);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes login-qr-halo {
    0% {
      opacity: 0;
      transform: scale(0.97);
    }
    35% {
      opacity: 0.72;
      transform: scale(1);
    }
    100% {
      opacity: 0;
      transform: scale(1.02);
    }
  }

  @keyframes login-stagger-up {
    from {
      opacity: 0;
      transform: translate3d(0, 8px, 0);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-reduced-motion="true"]) .stage-body,
  :global(:root[data-reduced-motion="true"]) .qr-svg,
  :global(:root[data-reduced-motion="true"]) .alert-banner,
  :global(:root[data-reduced-motion="true"]) .qr-card,
  :global(:root[data-reduced-motion="true"]) .qr-card::after,
  :global(:root[data-reduced-motion="true"]) .qr-title,
  :global(:root[data-reduced-motion="true"]) .qr-steps li,
  :global(:root[data-reduced-motion="true"]) .qr-timer,
  :global(:root[data-reduced-motion="true"]) .qr-hint,
  :global(:root[data-reduced-motion="true"]) .qr-refresh-btn,
  :global(:root[data-reduced-motion="true"]) .form-stage,
  :global(:root[data-eco="true"]) .qr-card::after {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .qr-card,
    .qr-card::after,
    .qr-title,
    .qr-steps li,
    .qr-timer,
    .qr-hint,
    .qr-refresh-btn,
    .form-stage {
      animation: none !important;
    }
  }
</style>
