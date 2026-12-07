<script lang="ts">
  import { api, describeError, type UiState } from "./lib/ipc";
  import { lazyComponent } from "./lib/lazy.svelte";
  import Confirm from "./lib/Confirm.svelte";
  import ContextMenu from "./lib/ContextMenu.svelte";
  import HoldDescriptionPopover from "./lib/HoldDescriptionPopover.svelte";
  import Logo from "./lib/Logo.svelte";
  import { desktopIconAsset } from "./lib/desktopAppearance";
  import { settings } from "./lib/settings.svelte";
  import { closeMenu } from "./lib/menu.svelte";
  import { squish } from "./lib/liquidGlass";
  import { initPerfEco } from "./lib/liquidGlass/perfEco.svelte";

  const FloatingRoundWindowLazy = lazyComponent(() => import("./lib/FloatingRoundWindow.svelte"));
  const KeysLazy = lazyComponent(() => import("./views/Keys.svelte"));
  const LoginLazy = lazyComponent(() => import("./views/Login.svelte"));
  const MainLazy = lazyComponent(() => import("./views/Main.svelte"));
  const NetworkSetupModalLazy = lazyComponent(() => import("./lib/NetworkSetupModal.svelte"));

  const isRoundPipWindow =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("window") === "round-pip";

  let ui = $state<UiState | null>(null);
  let startupError = $state<string | null>(null);
  let cancelError = $state<string | null>(null);
  let cancelBusy = $state(false);
  /** Whether a login screen on top of existing accounts can still be left. */
  let hasAccounts = $state(false);
  /** Changing API keys erases every local account — confirm before doing it,
   * exactly as the same button in Login does (N-08). */
  let confirmKeys = $state(false);
  let netModalOpen = $state(false);
  let netChanged = false;
  let startupGen = 0;

  function openNetworkSetup() {
    void NetworkSetupModalLazy.load();
    netModalOpen = true;
  }

  function closeNetworkSetup() {
    netModalOpen = false;
    if (netChanged) {
      netChanged = false;
      void load();
    }
  }

  async function load() {
    const gen = ++startupGen;
    startupError = null;
    try {
      const next = await api.getState();
      if (gen !== startupGen) return;
      ui = next;
    } catch (err) {
      if (gen !== startupGen) return;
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
  $effect(() => {
    const stage = ui?.stage ?? null;
    if (stage === accountsStage) return;
    accountsStage = stage;
    const gen = ++accountsGen;
    cancelError = null;
    if (stage === null || stage === "needKeys" || stage === "ready") {
      hasAccounts = false;
      return;
    }
    api.accountsList().then(
      (list) => {
        if (gen === accountsGen) hasAccounts = list.length > 0;
      },
      () => {},
    );
  });

  async function cancelAdd() {
    if (cancelBusy) return;
    cancelBusy = true;
    cancelError = null;
    const gen = ++startupGen;
    try {
      const next = await api.accountsCancelAdd();
      if (gen !== startupGen) return;
      ui = next;
    } catch (err) {
      if (gen !== startupGen) return;
      cancelError = describeError(err);
    } finally {
      cancelBusy = false;
    }
  }

  // Way out when the saved keys or session keep the app from starting.
  async function changeKeys() {
    const gen = ++startupGen;
    try {
      const next = await api.clearKeys();
      if (gen !== startupGen) return;
      ui = next;
      startupError = null;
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

  $effect(() => {
    if (isRoundPipWindow) {
      void FloatingRoundWindowLazy.load();
      return;
    }
    if (ui === null) return;
    if (ui.stage === "needKeys") void KeysLazy.load();
    else if (ui.stage === "ready") void MainLazy.load();
    else void LoginLazy.load();
  });

  $effect(() => {
    if (isRoundPipWindow) return;
    return initPerfEco();
  });

  if (!isRoundPipWindow) {
    load();
  }
</script>

<svelte:document {oncontextmenu} onkeydown={onmenukey} />

{#if isRoundPipWindow}
  {#if FloatingRoundWindowLazy.current}
    {@const FloatingRoundWindow = FloatingRoundWindowLazy.current}
    <FloatingRoundWindow />
  {/if}
{:else}
  <svg
    id="kyus-lg-defs"
    aria-hidden="true"
    width="0"
    height="0"
    style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none"
  ><defs></defs></svg>

  <main>
    {#if ui === null || (ui.stage === "needKeys" && !KeysLazy.current) || (ui.stage === "ready" && !MainLazy.current) || (ui.stage !== "needKeys" && ui.stage !== "ready" && !LoginLazy.current)}
      <section class="center">
        {#if startupError}
          <div class="startup-card glass-panel-static">
            <div class="startup-logo">
              <Logo size={56} animated={false} />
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
            {#if settings.iconPack === "default"}
              <Logo size={84} animated={true} />
            {:else}
              <img src={desktopIconAsset(settings.iconPack)} width="84" height="84" alt="" />
            {/if}
            <p class="dim">Подключение…</p>
            <button type="button" class="connect-net-btn" onclick={openNetworkSetup} use:squish={{ scale: 0.97 }}>
              Прокси и WS-обход
            </button>
          </div>
        {/if}
      </section>
    {:else if ui.stage === "needKeys"}
      {#if KeysLazy.current}
        {@const Keys = KeysLazy.current}
        <Keys onstate={(next) => (ui = next)} />
      {/if}
    {:else if ui.stage === "ready"}
      {#if MainLazy.current}
        {@const Main = MainLazy.current}
        {#key ui.me.id}
          <Main me={ui.me} onstate={(next) => (ui = next)} />
        {/key}
      {/if}
    {:else}
      <div class="login-shell" style:--login-top-offset={hasAccounts ? "64px" : "0px"}>
        {#if hasAccounts}
          <section class="add-account glass-panel-static">
            <div class="add-account-row">
              <h2>Добавление аккаунта</h2>
              <button
                type="button"
                class="cancel-add-btn ghost"
                disabled={cancelBusy}
                use:squish={{ scale: 0.97 }}
                onclick={cancelAdd}
              >
                Отменить
              </button>
            </div>
            {#if cancelError}
              <p class="error" role="alert">{cancelError}</p>
            {/if}
          </section>
        {/if}
        <div class="login-body">
          {#if LoginLazy.current}
            {@const Login = LoginLazy.current}
            <Login state={ui} onstate={(next) => (ui = next)} />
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
    width: min(440px, 100%);
    margin: auto 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    padding: 24px;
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

  .add-account {
    position: absolute;
    top: 16px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2;
    width: max-content;
    max-width: min(420px, calc(100% - 32px));
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    padding: 8px 12px 8px 16px;
    border-radius: 12px;
    box-shadow: 0 4px 16px rgb(0 0 0 / 20%);
  }

  :global(:root[data-theme="light"]) .add-account {
    box-shadow: 0 4px 16px rgb(15 23 42 / 8%);
  }

  .add-account-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
  }

  .add-account h2 {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    white-space: nowrap;
  }

  .cancel-add-btn {
    padding: 6px 12px;
    border-radius: 8px;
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
    border-radius: 12px;
  }

  .proxy-row button {
    flex: none;
    white-space: nowrap;
    border-radius: 12px;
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
    border-radius: 12px;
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
    transition: background-color 140ms ease, color 140ms ease;
  }

  .connect-net-btn:hover {
    color: var(--text);
    background: rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) .connect-net-btn {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .connect-net-btn:hover {
    background: rgb(15 23 42 / 9%);
  }
</style>
