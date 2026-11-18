<script lang="ts">
  import { api, describeError, type UiState } from "./lib/ipc";
  import Keys from "./views/Keys.svelte";
  import Login from "./views/Login.svelte";
  import Main from "./views/Main.svelte";
  import ContextMenu from "./lib/ContextMenu.svelte";
  import Logo from "./lib/Logo.svelte";
  import { closeMenu } from "./lib/menu.svelte";

  let ui = $state<UiState | null>(null);
  let startupError = $state<string | null>(null);
  /** Whether a login screen on top of existing accounts can still be left. */
  let hasAccounts = $state(false);

  async function load() {
    startupError = null;
    try {
      ui = await api.getState();
    } catch (err) {
      startupError = describeError(err);
    }
  }

  // The login screens mean different things: the first-ever login, or adding
  // another account on top of existing ones. Only in the second case does
  // "Отменить" make sense — it drops the pending slot and returns to the
  // account that was active before "Добавить аккаунт".
  $effect(() => {
    if (ui === null || ui.stage === "needKeys" || ui.stage === "ready") return;
    api.accountsList().then(
      (list) => (hasAccounts = list.length > 0),
      () => {},
    );
  });

  async function cancelAdd() {
    try {
      ui = await api.accountsCancelAdd();
    } catch (err) {
      startupError = describeError(err);
    }
  }

  // Way out when the saved keys or session keep the app from starting.
  async function changeKeys() {
    try {
      ui = await api.clearKeys();
      startupError = null;
    } catch (err) {
      startupError = describeError(err);
    }
  }

  // The WebView's own menu (Back, Reload, Inspect) makes no sense in an app.
  // Text fields keep it for cut, copy and paste; everything else either
  // opened our menu already or gets none.
  function oncontextmenu(event: MouseEvent) {
    const target = event.target;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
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

  load();
</script>

<svelte:document {oncontextmenu} onkeydown={onmenukey} />

<main>
  {#if ui === null}
    <section class="center">
      <Logo size={96} />
      {#if startupError}
        <p class="error">{startupError}</p>
        <button onclick={load}>Повторить</button>
        <button class="link" onclick={changeKeys}>Сменить ключи API</button>
      {:else}
        <p class="dim">Подключение…</p>
      {/if}
    </section>
  {:else if ui.stage === "needKeys"}
    <Keys onstate={(next) => (ui = next)} />
  {:else if ui.stage === "ready"}
    {#key ui.me.id}
      <Main me={ui.me} onstate={(next) => (ui = next)} />
    {/key}
  {:else}
    <section class="center add-account">
      {#if hasAccounts}
        <h2>Добавление аккаунта</h2>
        <button class="link" onclick={cancelAdd}>Отменить</button>
      {/if}
    </section>
    <Login state={ui} onstate={(next) => (ui = next)} />
  {/if}
</main>

<ContextMenu />

<style>
  main {
    height: 100%;
    overflow: auto;
  }

  .center {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 24px;
    text-align: center;
  }

  /* Sits on top of the login card, fixed, so it does not shift the form. */
  .add-account {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: auto;
    justify-content: flex-start;
    z-index: 1;
  }

  .add-account h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
</style>
