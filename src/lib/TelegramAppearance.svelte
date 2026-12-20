<script lang="ts">
  import Icon from "./Icon.svelte";
  import { squish } from "./liquidGlass";
  import { applyTelegramAppearance, matchesTelegramAppearance, settings } from "./settings.svelte";
  import type { Theme } from "./theme";

  let { theme, undo = $bindable() }: { theme: Theme; undo: (() => void) | null } = $props();
  const applied = $derived(matchesTelegramAppearance());
  const stacked = $derived(settings.textScalePct >= 150);

  function togglePreset() {
    if (undo) {
      undo();
      undo = null;
    } else if (!applied) {
      undo = applyTelegramAppearance();
    }
  }
</script>

<div class="stage-section telegram-appearance" data-search-notes="телеграм телеграмм telegram классическое оформление стандартные настройки по умолчанию пресет">
  <div class="preset" class:applied class:stacked>
    <div class="sample" data-theme={theme} role="img" aria-label="Предпросмотр оформления Telegram">
      <div class="sample-bar"><span></span><i></i><Icon name="search" pack="default" size={12} /></div>
      <div class="messages" aria-hidden="true">
        <span>Ты где?</span>
        <span>Уже рядом <Icon name="read" pack="default" size={12} /></span>
      </div>
    </div>
    <div class="copy">
      <strong>В стиле Telegram</strong>
      <span aria-live="polite">{applied ? "Оформление применено" : "Синий акцент, круглые аватары и компактные сообщения"}</span>
    </div>
    <button
      type="button"
      class="ghost"
      use:squish={{ scale: 0.97 }}
      disabled={!undo && applied}
      onclick={togglePreset}
      aria-label={undo ? "Отменить оформление Telegram" : applied ? "Оформление Telegram выбрано" : "Применить оформление Telegram"}
    >
      {undo ? "Отменить" : applied ? "Выбрано" : "Применить"}
    </button>
  </div>
</div>

<style>
  .telegram-appearance {
    container-type: inline-size;
    width: 100%;
    min-width: 0;
  }
  .preset {
    display: grid;
    grid-template-columns: minmax(104px, 26%) minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
    padding: 10px 14px 10px 10px;
    border-radius: 16px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-raised) 88%, transparent);
  }
  .preset.applied { border-color: color-mix(in srgb, var(--accent) 60%, transparent); }
  .copy { display: grid; gap: 3px; overflow-wrap: anywhere; }
  .copy strong { font-size: calc(14px * var(--text-scale, 1)); color: var(--text); }
  .copy span { font-size: calc(12px * var(--text-scale, 1)); line-height: 1.4; color: var(--text-dim); }
  .sample {
    --bar: #172332;
    --out: #23354f;
    --mark: #9bc8ff;
    overflow: hidden;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--chat-pattern), linear-gradient(150deg, #162638, #0a1018);
    color: #eff5ff;
    pointer-events: none;
    user-select: none;
  }
  .sample[data-theme="light"] {
    --bar: #fff;
    --out: #d9e7f8;
    --mark: #2c558c;
    background: var(--chat-pattern), linear-gradient(140deg, #cfe5fe, #d4ead7);
    color: #172332;
  }
  .sample-bar, .messages span { display: flex; align-items: center; gap: 4px; }
  .sample-bar { padding: 3px 6px; color: var(--mark); background: var(--bar); }
  .sample-bar span { width: 12px; height: 12px; border-radius: 50%; background: linear-gradient(135deg,#86ccfc,#2786db); }
  .sample-bar i { width: 32%; height: 3px; background: currentColor; border-radius: 2px; margin-right: auto; }
  .messages { display: grid; gap: 3px; padding: 5px 6px; font-size: 10px; line-height: 12px; }
  .messages span { padding: 3px 6px; border-radius: 8px; }
  .messages span:first-child { background: var(--bar); justify-self: start; border-bottom-left-radius: 2px; }
  .messages span:last-child { background: var(--out); justify-self: end; border-bottom-right-radius: 2px; }
  .preset button { font-size: calc(13px * var(--text-scale, 1)); color: var(--accent); min-height: 34px; }
  .preset.stacked {
    grid-template-columns: minmax(0, 1fr);
    gap: 10px;
    padding: 12px;
  }
  .preset.stacked .sample {
    grid-row: auto;
    max-width: 100%;
  }
  .preset.stacked button {
    justify-self: stretch;
    width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  @container (max-width: 440px) {
    .preset { grid-template-columns: minmax(100px, 34%) minmax(0, 1fr); gap: 7px 12px; }
    .sample { grid-row: span 2; }
    .preset button { justify-self: start; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
  }
  @container (max-width: 340px) {
    .preset { grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 12px; }
    .sample { grid-row: auto; }
    .preset button { justify-self: stretch; width: 100%; }
  }
  @media (forced-colors: active) {
    .preset { border: 1px solid CanvasText; background: Canvas; color: CanvasText; }
    .preset.applied { border: 2px solid Highlight; }
    .preset button { border: 1px solid ButtonText; background: ButtonFace; color: ButtonText; }
    .preset button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
    .sample { border: 1px solid CanvasText; }
  }
</style>
