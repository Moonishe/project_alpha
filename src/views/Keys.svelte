<script lang="ts">
  import { api, describeError, type UiState } from "../lib/ipc";
  import Icon from "../lib/Icon.svelte";
  import PasswordEyeIcon from "../lib/PasswordEyeIcon.svelte";
  import { squish } from "../lib/liquidGlass";
  import Card from "./Card.svelte";

  let { onstate }: { onstate: (next: UiState) => void } = $props();

  const uid = $props.id();
  const idFieldId = `keys-api-id-${uid}`;
  const hashFieldId = `keys-api-hash-${uid}`;

  let apiId = $state("");
  let apiHash = $state("");
  let showHash = $state(false);
  let busy = $state(false);
  let error = $state("");

  const idValid = $derived.by(() => {
    const raw = apiId.trim();
    if (!/^\d{1,10}$/.test(raw)) return false;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647;
  });
  const hashValid = $derived(/^[0-9a-fA-F]{32}$/.test(apiHash.trim()));

  let alive = true;
  $effect(() => () => {
    alive = false;
  });

  $effect(() => {
    void apiId;
    void apiHash;
    error = "";
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !idValid || !hashValid) return;
    busy = true;
    error = "";
    try {
      const next = await api.saveKeys(Number(apiId.trim()), apiHash.trim());
      if (!alive) return;
      apiId = "";
      apiHash = "";
      showHash = false;
      onstate(next);
    } catch (err) {
      if (alive) error = describeError(err);
    } finally {
      if (alive) busy = false;
    }
  }
</script>

<Card title="Ключи Telegram API">
  <p class="dim">
    По умолчанию используются встроенные ключи Telegram Desktop. Свои можно получить на
    <button
      class="link"
      type="button"
      onclick={() => api.openCheckedExternalUrl("https://my.telegram.org/apps").catch(() => {})}
    >my.telegram.org</button>
    в разделе «API development tools» — они сохраняются только на этом устройстве.
  </p>

  <form onsubmit={submit}>
    <div class="field">
      <div class="field-head">
        <label for={idFieldId}>api_id</label>
        {#if idValid}
          <span class="field-valid" aria-hidden="true">
            <Icon name="check-circle" size={14} tone="solid" />
          </span>
        {/if}
      </div>
      <input
        id={idFieldId}
        bind:value={apiId}
        disabled={busy}
        inputmode="numeric"
        autocomplete="off"
        spellcheck="false"
        placeholder="1234567"
      />
    </div>

    <div class="field">
      <div class="field-head">
        <label for={hashFieldId}>api_hash</label>
        {#if hashValid}
          <span class="field-valid" aria-hidden="true">
            <Icon name="check-circle" size={14} tone="solid" />
          </span>
        {/if}
      </div>
      <div class="input-wrap">
        <input
          id={hashFieldId}
          class="has-toggle"
          bind:value={apiHash}
          disabled={busy}
          type={showHash ? "text" : "password"}
          autocomplete="off"
          spellcheck="false"
          placeholder="32 символа"
        />
        <button
          type="button"
          class="toggle-vis"
          aria-label={showHash ? "Скрыть api_hash" : "Показать api_hash"}
          aria-pressed={showHash}
          use:squish={{ scale: 0.88 }}
          onclick={() => (showHash = !showHash)}
        >
          <PasswordEyeIcon revealed={showHash} size={16} />
        </button>
      </div>
    </div>

    {#if error}
      <div class="alert-banner" role="alert">
        <Icon name="alert-triangle" size={15} tone="solid" />
        <span>{error}</span>
      </div>
    {/if}

    <button
      class="primary-btn"
      type="submit"
      disabled={busy || !idValid || !hashValid}
      aria-busy={busy}
      use:squish={{ scale: 0.97 }}
    >
      {busy ? "Сохранение…" : "Продолжить"}
    </button>
  </form>
</Card>

<style>
  p {
    margin: 0;
  }

  .dim {
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.48;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .field-head label {
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }

  .field-valid {
    display: inline-flex;
    align-items: center;
    color: var(--ok);
  }

  .input-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }

  form input {
    width: 100%;
    flex: 1;
    min-width: 0;
    padding: 12px;
    border-radius: 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    background: var(--bg-input);
    color: var(--text);
    box-shadow: none;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    transition: border-color 150ms ease, background-color 150ms ease;
  }

  form input:focus {
    border-color: var(--accent);
    box-shadow: none;
  }

  :global(:root[data-theme="light"]) form input {
    background: #ffffff;
    border-color: rgb(15 23 42 / 14%);
    box-shadow: none;
  }

  :global(:root[data-theme="light"]) form input:focus {
    background: #ffffff;
    border-color: var(--accent);
    box-shadow: none;
  }

  form input.has-toggle {
    padding-right: 40px;
  }

  .toggle-vis {
    position: absolute;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    transition: background-color 140ms ease, color 140ms ease;
  }

  .toggle-vis:hover {
    background: color-mix(in srgb, var(--text) 8%, transparent);
    color: var(--text);
  }

  .toggle-vis[aria-pressed="true"] {
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .toggle-vis:hover {
    background: rgb(15 28 46 / 7%);
  }

  .alert-banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--danger) 32%, transparent);
    color: var(--danger);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  :global(:root[data-theme="light"]) .alert-banner {
    background: color-mix(in srgb, var(--danger) 8%, #ffffff);
    border-color: color-mix(in srgb, var(--danger) 28%, transparent);
  }

  .primary-btn {
    width: 100%;
    border-radius: 12px;
    border: 1px solid transparent;
    padding: 12px 16px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    box-shadow: none;
    transition: filter 150ms ease, opacity 150ms ease;
  }

  .primary-btn:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .primary-btn:hover:not(:disabled) {
    filter: brightness(0.94);
  }

  :global(:root[data-reduced-motion="true"]) form input,
  :global(:root[data-reduced-motion="true"]) .primary-btn,
  :global(:root[data-reduced-motion="true"]) .toggle-vis {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    form input,
    .primary-btn,
    .toggle-vis {
      transition: none;
    }
  }
</style>
