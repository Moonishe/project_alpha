<script lang="ts">
  import { api, describeError, type AppSettings } from "./ipc";

  let {
    privacy,
    onprivacyUpdated,
    ontoggleSetting,
    onclearCache,
  }: {
    privacy: AppSettings | null;
    onprivacyUpdated?: (next: AppSettings) => void;
    ontoggleSetting?: (key: string, value: boolean, event?: Event) => void;
    onclearCache?: () => Promise<number>;
  } = $props();

  let provider = $state("google");
  let targetLang = $state("ru");
  let keepMarkdown = $state(true);
  let deeplKey = $state("");
  let llmProvider = $state("openai");
  let llmBaseUrl = $state("");
  let llmModel = $state("");
  let llmApiKeys = $state("");
  let llmSystemPrompt = $state("");
  let llmTempTenths = $state(3);

  let busy = $state(false);
  let notice = $state("");
  let error = $state("");

  let lastSyncedTrSnapshot = "";
  $effect(() => {
    if (!privacy) return;
    const snap = `${privacy.translationProvider ?? ""}\0${privacy.translationTargetLang ?? ""}\0${privacy.translationKeepMarkdown ? 1 : 0}\0${privacy.translationDeeplKey ?? ""}\0${privacy.llmProvider ?? ""}\0${privacy.llmBaseUrl ?? ""}\0${privacy.llmModel ?? ""}\0${privacy.llmApiKeys ?? ""}\0${privacy.llmSystemPrompt ?? ""}\0${privacy.llmTemperatureTenths ?? ""}`;
    if (snap === lastSyncedTrSnapshot) return;
    lastSyncedTrSnapshot = snap;
    provider = privacy.translationProvider || "google";
    targetLang = privacy.translationTargetLang || "ru";
    keepMarkdown = privacy.translationKeepMarkdown ?? true;
    deeplKey = privacy.translationDeeplKey || "";
    llmProvider = privacy.llmProvider || "openai";
    llmBaseUrl = privacy.llmBaseUrl || "";
    llmModel = privacy.llmModel || "";
    llmApiKeys = privacy.llmApiKeys || "";
    llmSystemPrompt = privacy.llmSystemPrompt || "";
    llmTempTenths = privacy.llmTemperatureTenths ?? 3;
  });

  function handleLlmProviderChange(e: Event) {
    const nextProvider = (e.currentTarget as HTMLSelectElement).value;
    llmProvider = nextProvider;
    const savedProvider = privacy?.llmProvider || "openai";
    if (nextProvider === savedProvider) {
      llmApiKeys = privacy?.llmApiKeys || "";
      llmModel = privacy?.llmModel || "";
      llmBaseUrl = privacy?.llmBaseUrl || "";
    } else {
      llmApiKeys = "";
      llmModel = "";
      llmBaseUrl = "";
    }
  }

  async function saveTranslation() {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      const updated = await api.setTranslationSettings({
        translationProvider: provider,
        translationTargetLang: targetLang,
        translationKeepMarkdown: keepMarkdown,
        translationDeeplKey: deeplKey,
        llmProvider,
        llmBaseUrl,
        llmModel,
        llmApiKeys,
        llmSystemPrompt,
        llmTemperatureTenths: llmTempTenths,
      });
      onprivacyUpdated?.(updated);
      notice = "Настройки переводчика сохранены";
    } catch (err) {
      error = describeError(err);
    } finally {
      busy = false;
    }
  }

  async function clearCache() {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      const removed = onclearCache ? await onclearCache() : await api.clearTranslationsCache();
      notice = `Кэш переводов очищен (${removed})`;
    } catch (err) {
      error = describeError(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="stage-section">
  <h3 class="group-title">Переводчик сообщений и LLM</h3>
  <div class="card-group tr-card">
    <div class="pref-grid-2">
      <label class="pref-stack">
        <span class="tr-title">Движок перевода</span>
        <select class="os-select" bind:value={provider} aria-label="Движок перевода">
          <option value="google">Google Translate</option>
          <option value="telegram">Telegram (встроенный)</option>
          <option value="yandex">Яндекс Переводчик</option>
          <option value="microsoft">Microsoft Translator</option>
          <option value="deepl">DeepL API</option>
          <option value="llm">LLM (OpenAI / Gemini / Groq / DeepSeek)</option>
        </select>
      </label>
      <label class="pref-stack">
        <span class="tr-title">Целевой язык</span>
        <select class="os-select" bind:value={targetLang} aria-label="Целевой язык перевода">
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

    <label class="pref-row compact">
      <span class="pref-copy">
        <span class="tr-title">Сохранять форматирование (TranslationEntities)</span>
        <span class="tr-note">Сохраняет жирный, курсив, моноширинный текст, спойлеры и ссылки</span>
      </span>
      <input type="checkbox" class="sr-only-input" bind:checked={keepMarkdown} />
      <span class="os-switch" class:on={keepMarkdown} aria-hidden="true"></span>
    </label>

    {#if provider === "deepl"}
      <label class="pref-stack">
        <span class="tr-title">DeepL Auth Key</span>
        <input class="os-input" type="password" bind:value={deeplKey} placeholder="xxxx-xxxx:fx" />
      </label>
    {/if}

    {#if provider === "llm"}
      <div class="tr-sub">
        <div class="pref-grid-2">
          <label class="pref-stack">
            <span class="tr-title">LLM Провайдер</span>
            <select
              class="os-select"
              value={llmProvider}
              onchange={handleLlmProviderChange}
              aria-label="LLM Провайдер"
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
            <span class="tr-title">Модель</span>
            <input class="os-input" type="text" bind:value={llmModel} placeholder="gpt-4o-mini / gemini-2.0-flash" />
          </label>
        </div>

        {#if llmProvider === "custom" || llmProvider === "openai" || llmProvider === "gemini"}
          <label class="pref-stack">
            <span class="tr-title">Base URL (опционально)</span>
            <input class="os-input" type="text" bind:value={llmBaseUrl} placeholder="https://api.openai.com/v1/chat/completions" />
          </label>
        {/if}

        <label class="pref-stack">
          <span class="tr-title">API-ключи (ротация при 401/429 через запятую или с новой строки)</span>
          <textarea class="os-input tr-area" rows="2" bind:value={llmApiKeys} placeholder="sk-..., sk-..."></textarea>
        </label>

        <label class="pref-stack">
          <span class="tr-title">System Prompt (опционально)</span>
          <input class="os-input" type="text" bind:value={llmSystemPrompt} placeholder="Translate cleanly..." />
        </label>

        <div class="pref-stack" data-search-notes="температура llm temperature translation">
          <div class="range-control-row">
            <span class="tr-title">Температура: {(llmTempTenths / 10).toFixed(1)}</span>
            <input class="os-range" type="range" min="0" max="20" step="1" bind:value={llmTempTenths} aria-label="Температура LLM" />
          </div>
        </div>
      </div>
    {/if}

    <div class="tr-actions">
      <button type="button" class="ghost" disabled={busy} onclick={saveTranslation}>
        {busy ? "Сохранение…" : "Сохранить переводчик"}
      </button>
      <button type="button" class="ghost" disabled={busy} onclick={clearCache}>
        Очистить кэш
      </button>
    </div>

    {#if error}
      <p class="tr-err">{error}</p>
    {/if}
    {#if notice}
      <p class="tr-ok">{notice}</p>
    {/if}
  </div>
</div>

<div class="stage-section">
  <h3 class="group-title">Общение, медиа и запись голоса</h3>
  <div class="card-group tr-card">
    <label class="pref-row compact">
      <span class="pref-copy">
        <span class="tr-title">Отключить предпросмотр ссылок (globalDisableLinkPreviews)</span>
        <span class="tr-note">Не отправляет превью веб-страниц при отправке сообщений</span>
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
        <span class="pref-copy"><span class="tr-title">Подтверждать отправку стикера</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.askBeforeSendingSticker ?? false}
          onchange={(e) => ontoggleSetting?.("askBeforeSendingSticker", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.askBeforeSendingSticker ?? false} aria-hidden="true"></span>
      </label>
      <label class="pref-row compact">
        <span class="pref-copy"><span class="tr-title">Подтверждать отправку GIF</span></span>
        <input
          type="checkbox"
          class="sr-only-input"
          checked={privacy?.askBeforeSendingGif ?? false}
          onchange={(e) => ontoggleSetting?.("askBeforeSendingGif", e.currentTarget.checked, e)}
        />
        <span class="os-switch" class:on={privacy?.askBeforeSendingGif ?? false} aria-hidden="true"></span>
      </label>
    </div>

    <div class="tr-sub">
      <div class="pref-grid-3">
        <label class="pref-row compact">
          <span class="pref-copy"><span class="tr-title">Шумоподавление (NS)</span></span>
          <input
            type="checkbox"
            class="sr-only-input"
            checked={privacy?.voiceNoiseSuppression ?? true}
            onchange={(e) => ontoggleSetting?.("voiceNoiseSuppression", e.currentTarget.checked, e)}
          />
          <span class="os-switch" class:on={privacy?.voiceNoiseSuppression ?? true} aria-hidden="true"></span>
        </label>
        <label class="pref-row compact">
          <span class="pref-copy"><span class="tr-title">Эхоподавление (AEC)</span></span>
          <input
            type="checkbox"
            class="sr-only-input"
            checked={privacy?.voiceEchoCancellation ?? true}
            onchange={(e) => ontoggleSetting?.("voiceEchoCancellation", e.currentTarget.checked, e)}
          />
          <span class="os-switch" class:on={privacy?.voiceEchoCancellation ?? true} aria-hidden="true"></span>
        </label>
        <label class="pref-row compact">
          <span class="pref-copy"><span class="tr-title">Автоусиление (AGC)</span></span>
          <input
            type="checkbox"
            class="sr-only-input"
            checked={privacy?.voiceAutoGain ?? true}
            onchange={(e) => ontoggleSetting?.("voiceAutoGain", e.currentTarget.checked, e)}
          />
          <span class="os-switch" class:on={privacy?.voiceAutoGain ?? true} aria-hidden="true"></span>
        </label>
      </div>

      <div class="pref-row compact">
        <span class="pref-copy">
          <span class="tr-title">Битрейт голосовых (Opus)</span>
        </span>
        <select
          class="os-select"
          aria-label="Битрейт голосовых"
          value={String(privacy?.voiceBitrateKbps ?? 32)}
          onchange={async (e) => {
            try {
              const next = await api.setVoiceBitrate(Number(e.currentTarget.value));
              onprivacyUpdated?.(next);
            } catch (err) {
              error = describeError(err);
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
    </div>
  </div>
</div>

<style>
  .tr-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 14px;
  }
  .tr-title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }
  .tr-note {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  :global(.settings-hub:not(.show-notes):not(.searching)) .tr-title + .tr-note {
    display: none;
  }
  .tr-sub {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }
  .tr-area {
    width: 100%;
    resize: vertical;
    font-family: inherit;
  }
  .tr-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tr-err {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
  }
  .tr-ok {
    margin: 0;
    padding: 6px 10px;
    border-radius: 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border: 1px solid color-mix(in srgb, var(--ok) 35%, transparent);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
    color: var(--ok);
  }
</style>
