<script lang="ts">
  import { onMount } from "svelte";
  import { api, describeError, toMarkup, type AiTextResult, type AiComposeMode } from "./ipc";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  let { slot, text, enabled, provider, onapply, onclose }: {
    slot: string; text: string; enabled: boolean; provider: string;
    onapply: (result: AiTextResult, original: string) => void; onclose: () => void;
  } = $props();
  let root: HTMLDivElement;
  let mode = $state("proofread");
  let tone = $state("friendly");
  let language = $state("en");
  let loading = $state(false);
  let result = $state<AiTextResult | null>(null);
  let error = $state("");
  let epoch = 0;
  let restoreFocus = true;
  $effect(() => { void slot; void text; void enabled; epoch++; result = null; loading = false; error = ""; return () => { epoch++; }; });
  onMount(() => {
    const previous = document.activeElement;
    root.querySelector<HTMLElement>("button")?.focus();
    return () => { if (restoreFocus && previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  });
  async function generate() {
    if (!enabled || loading || !text.trim()) return;
    const request = ++epoch;
    loading = true; result = null; error = "";
    const choice: AiComposeMode = mode === "tone" ? { kind: "tone", value: tone } : mode === "translate" ? { kind: "translate", value: language } : mode === "emojify" ? { kind: "emojify" } : { kind: "proofread" };
    try { const value = await api.composeTextWithAi(slot, text, [], choice); if (epoch === request) result = value; }
    catch (err) { if (epoch === request) error = describeError(err); }
    finally { if (epoch === request) loading = false; }
  }
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || (event.repeat && event.key !== "Tab") || overlayAboveDrawerOpen(root)) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); onclose(); }
    else trapFocusInContainer(event, root);
  }
  function applyResult() {
    if (!result) return;
    restoreFocus = false;
    onapply(result, text);
  }
</script>
<svelte:window onkeydowncapture={keydown} />
<div class="ai-text-tools" bind:this={root} role="dialog" aria-modal="true" aria-label="AI-редактура черновика" tabindex="-1">
  <div class="ai-sheet">
    <div class="ai-heading"><h2>Редактура черновика</h2><button type="button" onclick={onclose} aria-label="Закрыть редактуру">Закрыть</button></div>
    <p>Текст будет передан вашему провайдеру {provider || "LLM"}. Проверьте результат перед применением.</p>
    {#if !enabled}<p role="status">Включите AI-редактуру в настройках переводчика и настройте LLM.</p>{/if}
    <div class="ai-controls">
      <label>Действие<select bind:value={mode} disabled={loading}>
        <option value="proofread">Исправить ошибки</option><option value="tone">Изменить тон</option><option value="emojify">Добавить эмодзи</option><option value="translate">Перевести</option>
      </select></label>
      {#if mode === "tone"}<label>Тон<select bind:value={tone} disabled={loading}><option value="friendly">Дружелюбный</option><option value="formal">Деловой</option><option value="concise">Лаконичный</option></select></label>{/if}
      {#if mode === "translate"}<label>Язык<select bind:value={language} disabled={loading}><option value="en">English</option><option value="ru">Русский</option><option value="de">Deutsch</option><option value="fr">Français</option><option value="es">Español</option><option value="uk">Українська</option></select></label>{/if}
      <button type="button" disabled={!enabled || loading || !text.trim()} onclick={() => void generate()}>{loading ? "Редактируем…" : "Подготовить вариант"}</button>
    </div>
    {#if error}<p role="alert">{error}</p>{/if}
    {#if result}<div class="ai-result" aria-label="Предложенный текст">{toMarkup(result.text, result.entities)}</div><button class="apply" type="button" onclick={applyResult}>Применить к черновику</button>{/if}
    <p class="ai-native">Редактура через Telegram пока недоступна. Можно использовать настроенный LLM, включая локальный сервер.</p>
  </div>
</div>
<style>
  .ai-text-tools { position: fixed; inset: 0; z-index: var(--z-modal); display: grid; place-items: center; padding: 16px; background: var(--scrim); }
  .ai-sheet { width: min(520px, 100%); max-height: min(680px, 90dvh); overflow: auto; border: 1px solid var(--border); border-radius: 16px; padding: 20px; background: var(--bg-raised); color: var(--text); box-shadow: var(--glass-shadow); }
  .ai-heading, .ai-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
  .ai-heading { justify-content: space-between; } h2 { font-size: 18px; margin: 0; }
  p { font-size: 12px; line-height: 1.5; color: var(--text-dim); }
  label { display: grid; gap: 5px; font-size: 12px; }
  button, select { min-height: 36px; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--border); font: inherit; font-size: 12px; color: var(--text); background: var(--bg-input); }
  button { cursor: pointer; } button:disabled { opacity: 0.55; cursor: default; }
  button:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .ai-result { white-space: pre-wrap; overflow-wrap: anywhere; margin-block: 16px; padding: 12px; border-radius: 8px; background: var(--bg-input); user-select: text; }
  .apply { color: var(--accent); } .ai-native { margin-bottom: 0; }
</style>
