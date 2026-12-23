<script lang="ts">
  import { tick } from "svelte";
  import { rangeFill } from "./rangeFill";
  import Icon from "./Icon.svelte";
  import PasswordEyeIcon from "./PasswordEyeIcon.svelte";
  import { api, describeError, type AppSettings } from "./ipc";

  let {
    privacy,
    open = true,
    onprivacyUpdated,
    ontoggleSetting,
    onclearCache,
  }: {
    privacy: AppSettings | null;
    open?: boolean;
    onprivacyUpdated?: (next: AppSettings) => void;
    ontoggleSetting?: (key: string, value: boolean, event?: Event) => void;
    onclearCache?: () => Promise<number>;
  } = $props();

  let provider = $state("google");
  let targetLang = $state("ru");
  let keepMarkdown = $state(true);
  const KEEP_SECRET_SENTINEL = "__KEEP__";
  let deeplKey = $state("");
  let deeplKeyEdited = $state(false);
  let showDeeplKey = $state(false);
  let llmProvider = $state("openai");
  const hasBaseUrl = $derived(llmProvider === "custom" || llmProvider === "openai" || llmProvider === "gemini");
  let llmBaseUrl = $state("");
  let llmModel = $state("");
  let llmApiKeys = $state("");
  let llmKeysEdited = $state(false);
  let showLlmKeys = $state(false);
  let llmKeysTextareaEl = $state<HTMLTextAreaElement | null>(null);
  let llmSystemPrompt = $state("");
  let llmTempTenths = $state(3);

  const llmKeyCount = $derived(
    llmApiKeys
      .split(/[,\r\n]+/)
      .map((k) => k.trim())
      .filter(Boolean).length,
  );
  const hasVaultedDeeplKey = $derived(Boolean(privacy?.hasTranslationDeeplKey));
  const hasVaultedLlmKeys = $derived(
    Boolean(privacy?.hasLlmApiKeys) && llmProvider === (privacy?.llmProvider || "openai"),
  );

  $effect(() => {
    if (!open || provider !== "llm") {
      showLlmKeys = false;
    }
    if (!open || provider !== "deepl") {
      showDeeplKey = false;
    }
  });

  type LlmProviderDraft = { keys: string; keysEdited: boolean; model: string; baseUrl: string };
  let llmDrafts: Record<string, LlmProviderDraft> = {};

  let saving = $state(false);
  let clearingCache = $state(false);
  let voiceSaving = $state(false);
  let voiceBitrate = $state("32");
  const busy = $derived(saving || clearingCache);
  let notice = $state("");
  let error = $state("");
  let voiceError = $state("");
  let trDirty = $state(false);

  const modelPlaceholder = $derived.by(() => {
    switch (llmProvider) {
      case "gemini":
        return "gemini-2.0-flash / gemini-2.5-flash";
      case "groq":
        return "llama-3.3-70b-versatile";
      case "deepseek":
        return "deepseek-chat";
      case "openrouter":
        return "openai/gpt-4o-mini";
      case "custom":
        return "имя модели на сервере";
      default:
        return "gpt-4o-mini";
    }
  });

  function normalizedTrState(p: AppSettings) {
    return {
      provider: p.translationProvider || "google",
      targetLang: p.translationTargetLang || "ru",
      keepMarkdown: p.translationKeepMarkdown ?? true,
      deeplKey: p.translationDeeplKey || "",
      llmProvider: p.llmProvider || "openai",
      llmBaseUrl: p.llmBaseUrl || "",
      llmModel: p.llmModel || "",
      llmApiKeys: p.llmApiKeys || "",
      llmSystemPrompt: p.llmSystemPrompt || "",
      llmTempTenths: p.llmTemperatureTenths ?? 3,
    };
  }

  let lastSyncedTrSnapshot = "";
  let lastSyncedBitrate = "";
  $effect(() => {
    if (!privacy) return;
    const nextBitrate = String(privacy.voiceBitrateKbps ?? 32);
    if (nextBitrate !== lastSyncedBitrate) {
      lastSyncedBitrate = nextBitrate;
      voiceBitrate = nextBitrate;
    }
    const norm = normalizedTrState(privacy);
    const snap = JSON.stringify(norm);
    if (snap === lastSyncedTrSnapshot) return;
    if (lastSyncedTrSnapshot && trDirty) return;
    lastSyncedTrSnapshot = snap;
    provider = norm.provider;
    targetLang = norm.targetLang;
    keepMarkdown = norm.keepMarkdown;
    deeplKey = norm.deeplKey;
    deeplKeyEdited = false;
    llmProvider = norm.llmProvider;
    llmBaseUrl = norm.llmBaseUrl;
    llmModel = norm.llmModel;
    llmApiKeys = norm.llmApiKeys;
    llmKeysEdited = false;
    llmSystemPrompt = norm.llmSystemPrompt;
    llmTempTenths = norm.llmTempTenths;
    llmDrafts = {
      ...llmDrafts,
      [norm.llmProvider]: {
        keys: norm.llmApiKeys,
        keysEdited: false,
        model: norm.llmModel,
        baseUrl: norm.llmBaseUrl,
      },
    };
  });

  function handleLlmProviderChange(e: Event) {
    trDirty = true;
    showLlmKeys = false;
    const prevProvider = llmProvider;
    const nextProvider = (e.currentTarget as HTMLSelectElement).value;
    llmDrafts[prevProvider] = {
      keys: llmApiKeys,
      keysEdited: llmKeysEdited,
      model: llmModel,
      baseUrl: llmBaseUrl,
    };
    llmProvider = nextProvider;
    const cached = llmDrafts[nextProvider];
    if (cached) {
      llmApiKeys = cached.keys;
      llmKeysEdited = cached.keysEdited;
      llmModel = cached.model;
      llmBaseUrl = cached.baseUrl;
    } else if (nextProvider === (privacy?.llmProvider || "openai")) {
      llmApiKeys = privacy?.llmApiKeys || "";
      llmKeysEdited = false;
      llmModel = privacy?.llmModel || "";
      llmBaseUrl = privacy?.llmBaseUrl || "";
    } else {
      llmApiKeys = "";
      llmKeysEdited = false;
      llmModel = "";
      llmBaseUrl = "";
    }
  }

  async function saveTranslation() {
    if (busy || !privacy) return;
    saving = true;
    error = "";
    notice = "";
    try {
      const deeplPayload = hasVaultedDeeplKey && !deeplKeyEdited && !deeplKey
        ? KEEP_SECRET_SENTINEL
        : deeplKey;
      const llmPayload = hasVaultedLlmKeys && !llmKeysEdited && !llmApiKeys
        ? KEEP_SECRET_SENTINEL
        : llmApiKeys;
      const updated = await api.setTranslationSettings({
        translationProvider: provider,
        translationTargetLang: targetLang,
        translationKeepMarkdown: keepMarkdown,
        translationDeeplKey: deeplPayload,
        llmProvider,
        llmBaseUrl,
        llmModel,
        llmApiKeys: llmPayload,
        llmSystemPrompt,
        llmTemperatureTenths: llmTempTenths,
      });
      deeplKeyEdited = false;
      llmKeysEdited = false;
      trDirty = false;
      onprivacyUpdated?.(updated);
      notice = "Настройки переводчика сохранены";
    } catch (err) {
      error = describeError(err);
    } finally {
      saving = false;
    }
  }

  async function clearCache() {
    if (busy) return;
    clearingCache = true;
    error = "";
    notice = "";
    try {
      const removed = onclearCache ? await onclearCache() : await api.clearTranslationsCache();
      notice = `Кэш переводов очищен (${removed})`;
    } catch (err) {
      error = describeError(err);
    } finally {
      clearingCache = false;
    }
  }
</script>

<div class="stage-section">
  <h3 class="group-title tr-head">
    <span class="tr-badge tone-cyan" aria-hidden="true"><Icon name="languages" size={13} /></span>
    <span>Переводчик сообщений и LLM</span>
  </h3>
  <div class="card-group tr-card" oninput={() => (trDirty = true)}>
    <div class="pref-grid-2">
      <label class="pref-stack">
        <span class="pref-title">Движок перевода</span>
        <select class="os-select" bind:value={provider} disabled={saving || !privacy} aria-label="Движок перевода"
          data-search-notes={[
            provider === "deepl" ? "" : "DeepL Auth Key Ключ DeepL Показать DeepL ключ",
            provider === "llm" ? "" : "LLM Провайдер Base URL (опционально) API-ключи Модель LLM System Prompt (опционально) Температура LLM OpenRouter OpenAI Google Gemini DeepSeek",
          ].join(" ")}
          data-search-hint="Поля ключей и модели зависят от движка перевода. Выберите DeepL API или LLM.">
          <option value="google">Google Translate</option>
          <option value="telegram">Telegram (встроенный)</option>
          <option value="yandex">Яндекс Переводчик</option>
          <option value="microsoft">Microsoft Translator</option>
          <option value="deepl">DeepL API</option>
          <option value="llm">LLM (OpenAI / Gemini / Groq / DeepSeek)</option>
        </select>
      </label>
      <label class="pref-stack">
        <span class="pref-title">Целевой язык</span>
        <select class="os-select" bind:value={targetLang} disabled={saving} aria-label="Целевой язык перевода">
          <option value="ru">Русский (ru)</option>
          <option value="en">English (en)</option>
          <option value="uk">Українська (uk)</option>
          <option value="de">Deutsch (de)</option>
          <option value="fr">Français (fr)</option>
          <option value="es">Español (es)</option>
          <option value="zh">中文 (zh)</option>
          <option value="ja">日本語 (ja)</option>
        </select>
      </label>
    </div>

    <label
      class="pref-row compact"
      data-hold-title="Сохранять форматирование (TranslationEntities)"
      data-search-notes="TranslationEntities форматирование жирный курсив спойлеры ссылки"
    >
      <span class="pref-copy">
        <span class="pref-title">Сохранять форматирование</span>
        <span class="pref-note">Сохраняет жирный, курсив, моноширинный текст, спойлеры и ссылки</span>
      </span>
      <input type="checkbox" class="sr-only-input" bind:checked={keepMarkdown} disabled={saving} />
      <span class="os-switch" class:on={keepMarkdown} aria-hidden="true"></span>
    </label>

    {#if provider === "deepl"}
      <div class="pref-stack">
        <label class="pref-title" for="tr-deepl-key">DeepL Auth Key</label>
        <div class="tr-key-row">
          <input
            id="tr-deepl-key"
            class="os-input"
            type={showDeeplKey ? "text" : "password"}
            bind:value={deeplKey}
            oninput={() => {
              deeplKeyEdited = true;
              trDirty = true;
            }}
            disabled={saving}
            placeholder="xxxx-xxxx:fx"
            autocomplete="off"
          />
          <button
            type="button"
            class="ghost tr-vis-btn"
            aria-pressed={showDeeplKey}
            aria-label={showDeeplKey ? "Скрыть DeepL ключ" : "Показать DeepL ключ"}
            onclick={() => (showDeeplKey = !showDeeplKey)}
          >
            <PasswordEyeIcon revealed={showDeeplKey} size={14} />
            <span>{showDeeplKey ? "Скрыть" : "Показать"}</span>
          </button>
        </div>
      </div>
    {/if}

    {#if provider === "llm"}
      <div class="ghost-subhead">Параметры LLM</div>
      <div class="pref-grid-2">
        <label class="pref-stack">
          <span class="pref-title">LLM Провайдер</span>
          <select
            class="os-select"
            value={llmProvider}
            disabled={saving}
            onchange={handleLlmProviderChange}
            aria-label="LLM Провайдер"
            data-search-notes={hasBaseUrl ? undefined : "Base URL (опционально)"}
            data-search-hint="Поле Base URL доступно для OpenAI, Google Gemini и Custom OpenAI URL."
          >
            <option value="openai">OpenAI</option>
            <option value="gemini">Google Gemini</option>
            <option value="groq">Groq</option>
            <option value="deepseek">DeepSeek</option>
            <option value="openrouter">OpenRouter</option>
            <option value="custom">Custom OpenAI URL</option>
          </select>
        </label>
        <label class="pref-stack">
          <span class="pref-title">Модель</span>
          <input class="os-input" type="text" bind:value={llmModel} disabled={saving} placeholder={modelPlaceholder} />
        </label>
      </div>

      {#if hasBaseUrl}
        <label class="pref-stack">
          <span class="pref-title">Base URL (опционально)</span>
          <input class="os-input" type="text" bind:value={llmBaseUrl} disabled={saving} placeholder="https://api.openai.com/v1/chat/completions" />
        </label>
      {/if}

      <div class="pref-stack">
        <div class="tr-key-head">
          <label class="pref-title" for={showLlmKeys ? "tr-llm-keys" : undefined}>API-ключи</label>
          <button
            type="button"
            class="ghost tr-vis-btn"
            aria-pressed={showLlmKeys}
            aria-label={showLlmKeys ? "Скрыть API-ключи LLM" : "Показать или изменить API-ключи LLM"}
            disabled={saving}
            onclick={() => {
              showLlmKeys = !showLlmKeys;
              if (showLlmKeys) {
                void tick().then(() => llmKeysTextareaEl?.focus());
              }
            }}
          >
            <PasswordEyeIcon revealed={showLlmKeys} size={14} />
            <span>{showLlmKeys ? "Скрыть" : "Показать / Изменить"}</span>
          </button>
        </div>
        <span class="pref-note">Через запятую или с новой строки — автоматическая ротация при 401/429</span>
        {#if showLlmKeys}
          <textarea
            id="tr-llm-keys"
            bind:this={llmKeysTextareaEl}
            class="os-input tr-area"
            rows="2"
            bind:value={llmApiKeys}
            oninput={() => {
              llmKeysEdited = true;
              trDirty = true;
            }}
            disabled={saving}
            placeholder="sk-..., sk-..."
            autocomplete="off"
            spellcheck="false"
          ></textarea>
        {:else}
          <div class="os-input tr-keys-masked" aria-label="Скрытые API-ключи LLM">
            {#if llmKeyCount > 0}
              <span class="tr-keys-dots" aria-hidden="true">••••••••••••</span>
              <span class="tr-keys-count">сохранено ключей: {llmKeyCount}</span>
            {:else if hasVaultedLlmKeys}
              <span class="tr-keys-dots" aria-hidden="true">••••••••••••</span>
              <span class="tr-keys-count">ключ сохранён в хранилище</span>
            {:else}
              <span class="tr-keys-empty">API-ключи не заданы</span>
            {/if}
          </div>
        {/if}
      </div>

      <label class="pref-stack">
        <span class="pref-title">System Prompt (опционально)</span>
        <textarea class="os-input tr-area" rows="2" bind:value={llmSystemPrompt} disabled={saving} placeholder="Translate cleanly..."></textarea>
      </label>

      <div class="pref-stack" data-search-notes="температура llm temperature translation">
        <div class="tr-range-head">
          <span class="pref-title">Температура</span>
          <span class="tr-range-val">{(llmTempTenths / 10).toFixed(1)}</span>
        </div>
        <input class="os-range" type="range" min="0" max="20" step="1" bind:value={llmTempTenths} disabled={saving} aria-label="Температура LLM" use:rangeFill={llmTempTenths} aria-valuetext="{(llmTempTenths / 10).toFixed(1)}" />
      </div>
    {/if}

    <div class="tr-actions">
      <button type="button" class="ghost" disabled={busy || !privacy} onclick={saveTranslation}>
        {saving ? "Сохранение…" : "Сохранить переводчик"}
      </button>
      <button type="button" class="ghost" disabled={busy || !privacy} onclick={clearCache}>
        {clearingCache ? "Очистка…" : "Очистить кэш"}
      </button>
    </div>

    <label class="pref-row compact" data-search-notes="AI редактура исправление тон emoji Ollama LLM">
      <span class="pref-copy">
        <span class="pref-title">AI-редактура черновика</span>
        <span class="pref-note">По вашему запросу отправляет текст настроенному выше LLM. Результат сначала показывается для проверки. По умолчанию выключено.</span>
      </span>
      <input type="checkbox" class="sr-only-input" checked={privacy?.aiComposeEnabled ?? false} disabled={!privacy || !ontoggleSetting}
        onchange={(event) => ontoggleSetting?.("aiComposeEnabled", event.currentTarget.checked, event)} />
      <span class="os-switch" class:on={privacy?.aiComposeEnabled} aria-hidden="true"></span>
    </label>

    {#if error}
      <p class="tr-err" role="alert">{error}</p>
    {/if}
    {#if notice}
      <p class="tr-ok" role="status">{notice}</p>
    {/if}
  </div>
</div>

<div class="stage-section">
  <h3 class="group-title tr-head">
    <span class="tr-badge tone-emerald" aria-hidden="true"><Icon name="mic" size={13} /></span>
    <span>Общение, медиа и запись голоса</span>
  </h3>
  <div class="card-group tr-card">
    <div class="ghost-subhead">Отправка</div>
    <label
      class="pref-row compact"
      data-hold-title="Отключить предпросмотр ссылок (globalDisableLinkPreviews)"
      data-search-notes="globalDisableLinkPreviews предпросмотр ссылок превью"
    >
      <span class="pref-copy">
        <span class="pref-title">Отключить предпросмотр ссылок</span>
        <span class="pref-note">Не отправляет превью веб-страниц при отправке сообщений</span>
      </span>
      <input
        type="checkbox"
        class="sr-only-input"
        checked={privacy?.disableLinkPreviews ?? false}
        onchange={(e) => ontoggleSetting?.("disableLinkPreviews", e.currentTarget.checked, e)}
      />
      <span class="os-switch" class:on={privacy?.disableLinkPreviews ?? false} aria-hidden="true"></span>
    </label>

    <div class="pref-grid-2">
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Подтверждать отправку стикера</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.askBeforeSendingSticker ?? false}
          onchange={(e) => ontoggleSetting?.("askBeforeSendingSticker", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.askBeforeSendingSticker ?? false} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Подтверждать отправку GIF</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.askBeforeSendingGif ?? false}
          onchange={(e) => ontoggleSetting?.("askBeforeSendingGif", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.askBeforeSendingGif ?? false} aria-hidden="true"></span>
      </label>
    </div>

    <div class="ghost-subhead">Обработка голоса</div>
    <div class="pref-grid-3 voice-effects">
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Шумоподавление (NS)</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.voiceNoiseSuppression ?? true}
          onchange={(e) => ontoggleSetting?.("voiceNoiseSuppression", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.voiceNoiseSuppression ?? true} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Эхоподавление (AEC)</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.voiceEchoCancellation ?? true}
          onchange={(e) => ontoggleSetting?.("voiceEchoCancellation", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.voiceEchoCancellation ?? true} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="pref-title">Автоусиление (AGC)</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.voiceAutoGain ?? true}
          onchange={(e) => ontoggleSetting?.("voiceAutoGain", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.voiceAutoGain ?? true} aria-hidden="true"></span>
      </label>
    </div>

    <div class="pref-row compact wrap">
      <span class="pref-copy">
        <span class="pref-title">Битрейт голосовых (Opus)</span>
      </span>
      <select
        class="os-select"
        aria-label="Битрейт голосовых"
        disabled={voiceSaving || !privacy}
        value={voiceBitrate}
        onchange={async (e) => {
          if (voiceSaving || !privacy) return;
          const prev = voiceBitrate;
          const nextVal = e.currentTarget.value;
          voiceBitrate = nextVal;
          voiceSaving = true;
          voiceError = "";
          try {
            const next = await api.setVoiceBitrate(Number(nextVal));
            voiceBitrate = String(next.voiceBitrateKbps ?? nextVal);
            onprivacyUpdated?.(next);
          } catch (err) {
            voiceBitrate = prev;
            voiceError = describeError(err);
          } finally {
            voiceSaving = false;
          }
        }}
      >
        <option value="16">16 кбит/с</option>
        <option value="24">24 кбит/с</option>
        <option value="32">32 кбит/с (стандарт)</option>
        <option value="48">48 кбит/с</option>
        <option value="64">64 кбит/с (HD)</option>
      </select>
    </div>

    {#if voiceError}
      <p class="tr-err" role="alert">{voiceError}</p>
    {/if}
  </div>
</div>

<style>
  @container settings-stage (max-width: 49em) {
    .voice-effects { grid-template-columns: minmax(0, 1fr); }
    .voice-effects > .pref-row { border-right: none; }
    .voice-effects > .pref-row + .pref-row { border-top: 1px solid var(--hairline); }
  }

  .tr-head {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .tr-badge {
    width: 22px;
    height: 22px;
    border-radius: 7px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
  }
  .tr-badge.tone-cyan {
    color: var(--cat-cyan-fg, #38bdf8);
    background: var(--cat-cyan-bg, color-mix(in srgb, #38bdf8 16%, transparent));
  }
  .tr-badge.tone-emerald {
    color: var(--cat-emerald-fg, #34d399);
    background: var(--cat-emerald-bg, color-mix(in srgb, #34d399 16%, transparent));
  }
  .tr-card {
    gap: 0;
    padding: 0;
  }
  .tr-key-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .tr-key-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tr-keys-masked {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 36px;
    box-sizing: border-box;
    color: var(--text-dim);
  }
  .tr-keys-dots {
    letter-spacing: 0.14em;
    color: var(--text);
  }
  .tr-keys-count,
  .tr-keys-empty {
    font-size: var(--fs-xs);
    color: var(--text-dim);
  }
  .tr-key-row .os-input {
    flex: 1 1 160px;
    min-width: 0;
  }
  .tr-vis-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    white-space: nowrap;
  }
  .tr-range-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .tr-range-val {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }
  .tr-area {
    width: 100%;
    box-sizing: border-box;
    resize: vertical;
    font-family: inherit;
  }
  .tr-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    padding: 9px var(--row-pad-x, 12px);
  }
  .tr-err,
  .tr-ok {
    margin: 0 var(--row-pad-x, 12px) 10px;
    padding: 7px 10px;
    border-radius: 9px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }
  .tr-err {
    border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
  }
  .tr-ok {
    border: 1px solid color-mix(in srgb, var(--ok) 40%, transparent);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
    color: var(--ok);
  }
</style>
