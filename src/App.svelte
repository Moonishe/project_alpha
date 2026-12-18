<script lang="ts">
  import { tick } from "svelte";
  import { api, describeError, type UiState } from "./lib/ipc";
  import { lazyComponent } from "./lib/lazy.svelte";
  import Confirm from "./lib/Confirm.svelte";
  import ContextMenu from "./lib/ContextMenu.svelte";
  import HoldDescriptionPopover from "./lib/HoldDescriptionPopover.svelte";
  import Logo from "./lib/Logo.svelte";
  import type { WelcomeFinishReason } from "./lib/WelcomeIntro.svelte";
  import {
    WELCOME_REVEAL_TOTAL_MS,
    hasSeenWelcome,
    markWelcomeSeen,
    readAnimDurationScale,
    resolveWelcomeMode,
  } from "./lib/welcome";
  import { settings } from "./lib/settings.svelte";
  import { closeMenu } from "./lib/menu.svelte";
  import { squish } from "./lib/liquidGlass";
  import { initPerfEco } from "./lib/liquidGlass/perfEco.svelte";
  import { touchRippleFx } from "./lib/touchRipple";

  const FloatingRoundWindowLazy = lazyComponent(() => import("./lib/FloatingRoundWindow.svelte"));
  const CustomNotificationPopupLazy = lazyComponent(() => import("./lib/CustomNotificationPopup.svelte"));
  const KeysLazy = lazyComponent(() => import("./views/Keys.svelte"));
  const LoginLazy = lazyComponent(() => import("./views/Login.svelte"));
  const MainLazy = lazyComponent(() => import("./views/Main.svelte"));
  const WelcomeLazy = lazyComponent(() => import("./lib/WelcomeIntro.svelte"));
  const NetworkSetupModalLazy = lazyComponent(() => import("./lib/NetworkSetupModal.svelte"));

  const windowParam =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("window")
      : null;
  const isRoundPipWindow = windowParam === "round-pip";
  const isNotifyPopupWindow = windowParam === "notify-popup";
  const isSecondaryWindow = isRoundPipWindow || isNotifyPopupWindow;

  let ui = $state<UiState | null>(null);
  let startupError = $state<string | null>(null);
  let cancelError = $state<string | null>(null);
  let cancelBusy = $state(false);
  /** Whether a pending `accounts_add` login is active; `addingStatusKnown` stays false until IPC resolves. */
  let canCancelAdd = $state(false);
  let addingStatusKnown = $state(false);
  /** Changing API keys erases every local account — confirm before doing it,
   * exactly as the same button in Login does (N-08). */
  let confirmKeys = $state(false);
  let netModalOpen = $state(false);
  let netChanged = false;
  // Independent presentation-only state machine for the first-launch Liquid Glass intro.
  // Never writes or restores `ui` (commitState remains the sole source of truth).
  let welcomeActive = $state(false);
  let welcomeReplay = $state(false);
  let welcomeReveal = $state(false);
  let welcomeBootChecked = false;
  let welcomeRevealTimer: ReturnType<typeof setTimeout> | null = null;
  let welcomeInvoker: HTMLElement | null = null;
  let startupGen = 0;
  /** Dedicated generation for cancelAdd so ordinary load() refreshes cannot abort an in-flight cancel. */
  let cancelGen = 0;
  let stateRev = $state(0);

  function commitState(next: UiState, resetAddingCache = false) {
    ++startupGen;
    startupError = null;
    if (resetAddingCache) {
      clearAccountsRetry();
      accountsStage = null;
      ++accountsGen;
    }
    if (next.stage === "needKeys") {
      passcodeUnlockedSession = false;
    }
    ui = next;
    stateRev += 1;
  }

  let passcodeUnlockedSession = $state(false);
  let loginVisit = $state(0);

  function acceptLoginState(next: UiState) {
    if (cancelBusy) return;
    commitState(next);
  }

  function clearWelcomeRevealTimer() {
    if (welcomeRevealTimer !== null) {
      clearTimeout(welcomeRevealTimer);
      welcomeRevealTimer = null;
    }
  }

  function startWelcomeReveal() {
    if (welcomeReplay) return;
    welcomeReveal = true;
    clearWelcomeRevealTimer();
    const ms = Math.round(WELCOME_REVEAL_TOTAL_MS * readAnimDurationScale());
    welcomeRevealTimer = setTimeout(() => {
      welcomeRevealTimer = null;
      welcomeReveal = false;
    }, ms);
  }

  function finishWelcome(reason: WelcomeFinishReason) {
    const wasReplay = welcomeReplay;
    const invoker = welcomeInvoker;
    welcomeActive = false;
    welcomeReplay = false;
    welcomeInvoker = null;
    if (reason !== "completed") {
      clearWelcomeRevealTimer();
      welcomeReveal = false;
    }
    if (wasReplay && invoker?.isConnected && reason !== "unmount") {
      invoker.focus();
    }
  }

  function startWelcome(replay: boolean) {
    if (isSecondaryWindow || welcomeActive || resolveWelcomeMode() === "skip") return;
    welcomeInvoker = replay && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    clearWelcomeRevealTimer();
    welcomeReveal = false;
    welcomeReplay = replay;
    welcomeActive = true;
    void WelcomeLazy.load();
  }

  // A delayed optional chunk must never trap focus behind an empty overlay.
  $effect(() => {
    if (!welcomeActive || WelcomeLazy.current) return;
    if (WelcomeLazy.error) return finishWelcome("skip");
    const skip = () => finishWelcome("skip");
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!welcomeReplay) markWelcomeSeen();
      skip();
    }
    const timeout = setTimeout(skip, 350);
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("visibilitychange", skip);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("visibilitychange", skip);
    };
  });

  async function openNetworkSetup() {
    if (netModalOpen) return;
    if (welcomeActive && !welcomeReplay) finishWelcome("network");
    netModalOpen = true;
    // Lazy imports report a failed load by returning null. Don't leave a
    // nonexistent modal blocking first launch or another attempt to open it.
    if (!(await NetworkSetupModalLazy.load())) netModalOpen = false;
  }

  function closeNetworkSetup() {
    netModalOpen = false;
    if (netChanged) {
      netChanged = false;
      void load();
    }
  }

  async function load() {
    if (cancelBusy) return;
    const gen = ++startupGen;
    startupError = null;
    try {
      const next = await api.getState();
      if (gen !== startupGen || cancelBusy) return;
      commitState(next, true);
    } catch (err) {
      if (gen !== startupGen || cancelBusy) return;
      startupError = describeError(err);
    }
  }

  /**
   * An invalid saved proxy blocks every connection and leaves the app on this
   * startup error screen, where the settings panel (and its proxy field) is
   * unreachable. Offer the same fix here: save validates, reconnects, retries.
   */
  let proxyDraft = $state("");
  let proxyBusy = $state(false);
  let proxyLoaded = false;
  /** Set by the first keystroke: a late prefill must not overwrite typing. */
  let proxyTouched = false;

  $effect(() => {
    if (startupError === null || proxyLoaded) return;
    proxyLoaded = true;
    api.getSettings().then(
      (settings) => {
        if (!proxyTouched) proxyDraft = settings?.proxyUrl ?? "";
      },
      () => {},
    );
  });

  async function saveProxy() {
    if (proxyBusy) return;
    proxyBusy = true;
    const gen = ++startupGen;
    try {
      await api.setProxy(proxyDraft.trim());
      if (gen !== startupGen) return;
      await load();
    } catch (err) {
      if (gen !== startupGen) return;
      startupError = describeError(err);
    } finally {
      proxyBusy = false;
    }
  }

  let accountsStage: UiState["stage"] | null = null;
  let accountsGen = 0;
  let accountsRetryTimer: ReturnType<typeof setTimeout> | null = null;

  function clearAccountsRetry() {
    if (accountsRetryTimer !== null) {
      clearTimeout(accountsRetryTimer);
      accountsRetryTimer = null;
    }
  }

  function queryAccountsAdding(gen: number, attempt = 0) {
    api.accountsAdding().then(
      (adding) => {
        if (gen !== accountsGen) return;
        clearAccountsRetry();
        canCancelAdd = Boolean(adding);
        addingStatusKnown = true;
        if (!adding && ui?.stage !== "ready") {
          passcodeUnlockedSession = false;
        }
      },
      () => {
        if (gen !== accountsGen) return;
        // Preserve last known value on transient error and retry independently of UI stage changes.
        clearAccountsRetry();
        const delayMs = 500 * 2 ** Math.min(attempt, 4);
        accountsRetryTimer = setTimeout(() => {
          accountsRetryTimer = null;
          if (gen === accountsGen) queryAccountsAdding(gen, attempt + 1);
        }, delayMs);
      },
    );
  }

  $effect(() => () => {
    ++cancelGen;
    ++startupGen;
    ++accountsGen;
    clearAccountsRetry();
    clearWelcomeRevealTimer();
  });

  // Trigger the one-time first-launch welcome intro when unauthenticated Login mounts.
  $effect(() => {
    if (isSecondaryWindow) return;
    const stage = ui?.stage ?? null;
    const loginLoaded = Boolean(LoginLazy.current);
    const adding = canCancelAdd;
    const addingKnown = addingStatusKnown;
    const err = startupError;
    const netOpen = netModalOpen;

    if (welcomeActive && !welcomeReplay) {
      if (
        stage === "ready" ||
        stage === "needKeys" ||
        stage === null ||
        adding ||
        err !== null ||
        netOpen
      ) {
        finishWelcome("skip");
      }
      return;
    }

    if (welcomeBootChecked || stage === null) return;
    if (stage === "ready") {
      // Already authenticated session: skip welcome for this boot.
      welcomeBootChecked = true;
      return;
    }
    if ((stage === "needQr" || stage === "needPhone") && loginLoaded && addingKnown && !adding && !err && !netOpen) {
      welcomeBootChecked = true;
      if (!hasSeenWelcome()) startWelcome(false);
    }
  });

  $effect(() => {
    void stateRev;
    const stage = ui?.stage ?? null;
    if (stage === accountsStage) return;
    accountsStage = stage;
    const gen = ++accountsGen;
    clearAccountsRetry();
    cancelError = null;
    if (stage === null || stage === "needKeys" || stage === "ready") {
      canCancelAdd = false;
      addingStatusKnown = true;
      return;
    }
    addingStatusKnown = false;
    queryAccountsAdding(gen);
  });

  async function cancelAdd() {
    if (cancelBusy) return;
    cancelBusy = true;
    cancelError = null;
    const op = ++cancelGen;
    ++startupGen;
    try {
      // Flush `suspended={cancelBusy}` to Login so its QR poller stops before IPC runs.
      await tick();
      if (op !== cancelGen) return;
      const next = await api.accountsCancelAdd();
      if (op !== cancelGen) return;
      // A different account may require the very same login step. Its form
      // must start clean even if Svelte could otherwise reuse the old inputs.
      loginVisit += 1;
      clearAccountsRetry();
      canCancelAdd = false;
      addingStatusKnown = true;
      commitState(next, true);
    } catch (err) {
      if (op !== cancelGen) return;
      cancelError = describeError(err);
    } finally {
      if (op === cancelGen) cancelBusy = false;
    }
  }

  // Way out when the saved keys or session keep the app from starting.
  async function changeKeys() {
    const gen = ++startupGen;
    ++cancelGen;
    cancelBusy = false;
    try {
      const next = await api.clearKeys();
      if (gen !== startupGen) return;
      clearAccountsRetry();
      canCancelAdd = false;
      addingStatusKnown = true;
      commitState(next, true);
    } catch (err) {
      if (gen !== startupGen) return;
      startupError = describeError(err);
    }
  }

  // The WebView's own menu (Back, Reload, Inspect) makes no sense in an app.
  // Text fields keep it for cut, copy and paste; everything else either
  // opened our menu already or gets none.
  function oncontextmenu(event: MouseEvent) {
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLElement && target.isContentEditable)
    ) {
      return;
    }
    if (event.defaultPrevented) return;
    event.preventDefault();
    closeMenu();
  }

  // Shift+F10 and the dedicated Menu key open the same context menu as the
  // right mouse button, using the focused row's bottom-left corner. Every
  // row keeps its existing oncontextmenu handler, so no per-view duplication.
  function onmenukey(event: KeyboardEvent) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // Text fields keep the native editing menu (clipboard, IME, spelling).
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target.isContentEditable
    ) {
      return;
    }
    event.preventDefault();
    const rect = target.getBoundingClientRect();
    target.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left),
        clientY: Math.round(rect.bottom),
      }),
    );
  }

  const screenLoader = $derived(
    isRoundPipWindow ? FloatingRoundWindowLazy
      : isNotifyPopupWindow ? CustomNotificationPopupLazy
      : !ui ? null
      : ui.stage === "needKeys" ? KeysLazy
      : ui.stage === "ready" ? MainLazy
      : LoginLazy,
  );
  $effect(() => {
    void screenLoader?.load();
  });

  $effect(() => {
    if (isSecondaryWindow) return;
    return initPerfEco();
  });

  if (!isSecondaryWindow) {
    load();
  }
</script>

<svelte:document {oncontextmenu} onkeydown={onmenukey} />

{#snippet networkLoadNotice()}
  {#if NetworkSetupModalLazy.error}
    <p class="error" role="alert">Не удалось открыть настройки сети</p>
  {/if}
{/snippet}

{#if isRoundPipWindow}
  {#if FloatingRoundWindowLazy.current}
    {@const FloatingRoundWindow = FloatingRoundWindowLazy.current}
    <FloatingRoundWindow />
  {:else if FloatingRoundWindowLazy.error}
    <button type="button" onclick={() => void FloatingRoundWindowLazy.load()}>Повторить загрузку</button>
  {/if}
{:else if isNotifyPopupWindow}
  {#if CustomNotificationPopupLazy.current}
    {@const CustomNotificationPopup = CustomNotificationPopupLazy.current}
    <CustomNotificationPopup />
  {:else if CustomNotificationPopupLazy.error}
    <button type="button" onclick={() => void CustomNotificationPopupLazy.load()}>Повторить загрузку</button>
  {/if}
{:else}
  <svg
    id="project-alpha-lg-defs"
    aria-hidden="true"
    width="0"
    height="0"
    style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none"
  ><defs></defs></svg>

  <main use:touchRippleFx={settings.touchRippleFx}>
    {#if ui === null || (ui.stage === "needKeys" && !KeysLazy.current) || (ui.stage === "ready" && !MainLazy.current) || (ui.stage !== "needKeys" && ui.stage !== "ready" && !LoginLazy.current)}
      <section class="center">
        {#if screenLoader?.error}
          <div class="startup-card glass-panel-static">
            <p class="error" role="alert">Не удалось загрузить экран приложения.</p>
            <button type="button" class="retry-btn" onclick={() => void screenLoader?.load()}>Повторить</button>
          </div>
        {:else if startupError}
          <div class="startup-card glass-panel-static">
            <div class="startup-logo">
              <Logo size={56} animated={false} pack={settings.iconPack} />
            </div>
            <p class="error" role="alert">{startupError}</p>
            <div class="proxy-row">
              <input
                type="text"
                bind:value={proxyDraft}
                oninput={() => (proxyTouched = true)}
                placeholder="Прокси: host:port"
                aria-label="Прокси"
                spellcheck="false"
              />
              <button type="button" onclick={saveProxy} disabled={proxyBusy}>
                {proxyBusy ? "…" : "Сохранить прокси"}
              </button>
            </div>
            {@render networkLoadNotice()}
            <div class="startup-actions">
              <button type="button" class="retry-btn" onclick={load}>Повторить</button>
              <button type="button" class="link" onclick={openNetworkSetup}>
                Прокси и WS-обход
              </button>
              <button type="button" class="link" onclick={() => (confirmKeys = true)}>
                Сменить ключи API
              </button>
            </div>
          </div>
        {:else}
          <div class="connecting">
            <Logo size={84} pack={settings.iconPack} animated={settings.iconPack === "default"} />
            <p class="dim">Подключение…</p>
            {@render networkLoadNotice()}
            <button type="button" class="connect-net-btn" onclick={openNetworkSetup} use:squish={{ scale: 0.97 }}>
              Прокси и WS-обход
            </button>
          </div>
        {/if}
      </section>
    {:else if ui.stage === "needKeys"}
      {#if KeysLazy.current}
        {@const Keys = KeysLazy.current}
        <Keys onstate={commitState} />
      {/if}
    {:else if ui.stage === "ready"}
      {#if MainLazy.current}
        {@const Main = MainLazy.current}
        {#key ui.me.id}
          <Main
            me={ui.me}
            onstate={commitState}
            onreplayWelcome={() => startWelcome(true)}
            initialUnlocked={passcodeUnlockedSession}
            onpasscodeLockChange={(locked) => {
              passcodeUnlockedSession = !locked;
            }}
          />
        {/key}
      {/if}
    {:else}
      <div
        class="login-shell"
        data-welcome-phase={welcomeActive && !welcomeReplay && !welcomeReveal ? "intro" : undefined}
        data-welcome-reveal={welcomeReveal ? "active" : undefined}
      >
        {#snippet loginStatus()}
          {#if startupError || NetworkSetupModalLazy.error}
            <div class="startup-card glass-panel-static">
              {@render networkLoadNotice()}
              {#if NetworkSetupModalLazy.error}
                <button type="button" class="retry-btn" onclick={openNetworkSetup}>Повторить загрузку настроек</button>
              {/if}
              {#if startupError}
                <p class="error" role="alert">{startupError}</p>
                <button type="button" class="retry-btn" onclick={load}>Повторить подключение</button>
              {/if}
            </div>
          {/if}
          {#if canCancelAdd}
            <section class="add-account glass-panel-static">
              <div class="add-account-row">
                <h2>Добавление аккаунта</h2>
                <button
                  type="button"
                  class="cancel-add-btn ghost"
                  disabled={cancelBusy}
                  aria-busy={cancelBusy}
                  use:squish={{ scale: 0.97 }}
                  onclick={cancelAdd}
                >
                  {cancelBusy ? "Отмена…" : "Отменить"}
                </button>
              </div>
              {#if cancelError}
                <p class="error" role="alert">{cancelError}</p>
              {/if}
            </section>
          {/if}
        {/snippet}
        <div
          class="login-body"
          inert={welcomeActive && !welcomeReplay && !welcomeReveal ? true : undefined}
        >
          {#if LoginLazy.current}
            {@const Login = LoginLazy.current}
            {#key loginVisit}
              <Login state={ui} suspended={cancelBusy} onstate={acceptLoginState} top={loginStatus} />
            {/key}
          {/if}
        </div>
      </div>
    {/if}
  </main>

  {#if confirmKeys}
    <Confirm
      title="Сменить ключи API?"
      text="Смена ключей API удалит все локальные аккаунты и их кэш на этом устройстве. Войти придётся заново."
      confirmLabel="Сменить ключи"
      onconfirm={async () => {
        await changeKeys();
        confirmKeys = false;
      }}
      oncancel={() => (confirmKeys = false)}
    />
  {/if}

  {#if netModalOpen && NetworkSetupModalLazy.current}
    {@const NetworkSetupModal = NetworkSetupModalLazy.current}
    <NetworkSetupModal
      onclose={closeNetworkSetup}
      onupdated={() => {
        netChanged = true;
      }}
    />
  {/if}

  {#if welcomeActive && WelcomeLazy.current}
    {@const WelcomeIntro = WelcomeLazy.current}
    <WelcomeIntro
      pack={settings.iconPack}
      replay={welcomeReplay}
      onreveal={startWelcomeReveal}
      onopenNetwork={welcomeReplay ? undefined : openNetworkSetup}
      onfinish={finishWelcome}
    />
  {/if}

  <ContextMenu />
  <HoldDescriptionPopover />
{/if}

<style>
  main {
    height: 100%;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  main > :global(.layout) {
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    height: 100%;
  }

  .center {
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    background: var(--chat-bg);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 24px 20px;
    text-align: center;
  }

  .connecting {
    margin: auto 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
  }

  .connecting .dim {
    margin: 0;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }

  .startup-card {
    container-type: inline-size;
    width: min(440px, 100%);
    margin: auto 0;
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    padding: 24px;
    overflow-wrap: anywhere;
    border-radius: var(--radius-sheet, 20px);
  }

  .startup-logo {
    display: grid;
    place-items: center;
  }

  .startup-card .error {
    margin: 0;
    min-height: 0;
    line-height: 1.45;
  }

  .login-shell {
    position: relative;
    flex: 1;
    width: 100%;
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .login-body {
    flex: 1;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
  }

  .login-shell .startup-card {
    margin: 0;
  }

  .add-account {
    flex: none;
    overflow-wrap: anywhere;
    width: min(420px, 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 8px 12px 8px 16px;
    border-radius: 14px;
    border: 1px solid var(--contour-edge);
    box-shadow: 0 8px 24px rgb(0 0 0 / 28%);
  }

  :global(:root[data-theme="light"]) .add-account {
    box-shadow: 0 4px 16px rgb(15 23 42 / 8%);
  }

  .add-account-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    width: 100%;
  }

  .add-account h2 {
    margin: 0;
    min-width: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.3;
  }

  .cancel-add-btn {
    flex: none;
    margin-inline-start: auto;
    padding: 6px 12px;
    border-radius: var(--radius-control, 10px);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.2;
  }

  .add-account .error {
    margin: 0;
    min-height: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    text-align: center;
  }

  .proxy-row {
    display: flex;
    gap: 8px;
    width: 100%;
  }

  .proxy-row input {
    flex: 1;
    min-width: 0;
    border-radius: var(--radius-control, 10px);
  }

  .proxy-row button {
    flex: none;
    white-space: nowrap;
    border-radius: var(--radius-control, 10px);
  }

  @container (max-width: 360px) {
    .proxy-row {
      flex-direction: column;
    }

    .proxy-row button {
      width: 100%;
    }
  }

  @media (max-width: 420px) {
    .proxy-row {
      flex-direction: column;
    }

    .proxy-row button {
      width: 100%;
    }
  }

  .startup-actions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    width: 100%;
  }

  .retry-btn {
    width: 100%;
    border-radius: var(--radius-control, 10px);
    padding: 10px 16px;
  }

  .connect-net-btn {
    padding: 7px 14px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--text) 14%, transparent);
    background: rgb(255 255 255 / 5%);
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition:
      background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease),
      color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease);
  }

  @media (hover: hover) {
    .connect-net-btn:hover {
      color: var(--text);
      background: rgb(255 255 255 / 10%);
    }
  }

  :global(:root[data-reduced-motion="true"]) .connect-net-btn {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .connect-net-btn {
      transition: none;
    }
  }

  :global(:root[data-theme="light"]) .connect-net-btn {
    background: rgb(15 23 42 / 5%);
  }

  @media (hover: hover) {
    :global(:root[data-theme="light"]) .connect-net-btn:hover {
      background: rgb(15 23 42 / 9%);
    }
  }
</style>
