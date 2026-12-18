<script lang="ts">
  import { applyVisualSettings, cancelPendingWallpaperPersistence, flushSettings, getWallpaperPersistenceRevision, saveSettings, saveSettingsDebounced, settings, settingsStorage, storeCustomWallpaperAsset } from "./settings.svelte";
  import { normalizeWallpaperOpacity, wallpaperBackground, WALLPAPER_OPTIONS, type WallpaperPattern, type WallpaperTheme } from "./wallpaperPattern";
  import { readWallpaperFile } from "./wallpaperUpload";

  let { theme }: { theme: WallpaperTheme } = $props();
  const uid = $props.id();
  const strength = $derived(Math.round(settings.chatWallpaperOpacity * 100));
  const options = $derived(settings.chatWallpaperCustom ? [...WALLPAPER_OPTIONS, { id: "custom" as const, label: "Свой узор" }] : WALLPAPER_OPTIONS);
  let uploadInput: HTMLInputElement;
  let uploading = $state(false);
  let uploadError = $state("");

  function selectPattern(pattern: WallpaperPattern) {
    cancelPendingWallpaperPersistence();
    settings.chatWallpaperPattern = pattern;
    saveSettings();
  }

  function changeStrength(event: Event) {
    settings.chatWallpaperOpacity = normalizeWallpaperOpacity(Number((event.currentTarget as HTMLInputElement).value) / 100);
    applyVisualSettings();
    saveSettingsDebounced();
  }

  async function uploadPattern(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    uploading = true;
    uploadError = "";
    const revision = cancelPendingWallpaperPersistence();
    try {
      const asset = await readWallpaperFile(file);
      if (revision !== getWallpaperPersistenceRevision()) return;
      const previous = { pattern: settings.chatWallpaperPattern, asset: settings.chatWallpaperCustom };
      const stored = await storeCustomWallpaperAsset(asset, revision);
      if (revision !== getWallpaperPersistenceRevision()) return;
      settings.chatWallpaperCustom = stored;
      settings.chatWallpaperPattern = "custom";
      saveSettings();
      if (settingsStorage.failed) {
        const restored = await storeCustomWallpaperAsset(previous.asset, revision);
        if (revision !== getWallpaperPersistenceRevision()) return;
        settings.chatWallpaperCustom = restored;
        settings.chatWallpaperPattern = previous.pattern;
        saveSettings();
        throw new Error("В локальном хранилище недостаточно места. Уменьшите файл; предыдущий фон сохранён.");
      }
    } catch (error) {
      uploadError = error instanceof Error ? error.message : "Не удалось загрузить узор.";
    } finally {
      uploading = false;
      input.value = "";
    }
  }

  async function removeCustomPattern() {
    const revision = cancelPendingWallpaperPersistence();
    try {
      await storeCustomWallpaperAsset("", revision);
      if (revision !== getWallpaperPersistenceRevision()) return;
    } catch {
      uploadError = "Не удалось удалить узор из локального хранилища.";
      return;
    }
    settings.chatWallpaperCustom = "";
    if (settings.chatWallpaperPattern === "custom") settings.chatWallpaperPattern = "doodles";
    saveSettings();
  }
</script>

<fieldset class="wallpaper-pattern stage-section" aria-describedby={`${uid}-note`} data-search-notes="фон чата обои узор wallpaper pattern зарисовки звёзды геометрия волны точки">
  <legend>Узор фона чата</legend>
  <p id={`${uid}-note`}>Лёгкий рисунок поверх выбранного фона. Цвет подстраивается под тему.</p>
  <div class="patterns">
    {#each options as option (option.id)}
      <label class="choice" class:selected={settings.chatWallpaperPattern === option.id}>
        <input
          type="radio"
          name={`${uid}-pattern`}
          value={option.id}
          checked={settings.chatWallpaperPattern === option.id}
          onchange={() => selectPattern(option.id)}
        />
        <span class="sample" aria-hidden="true" style:background-image={wallpaperBackground(option.id, 0.28, theme, settings.chatWallpaperCustom)}></span>
        <span class="choice-label">{option.label}</span>
      </label>
    {/each}
  </div>
  <div class="upload-actions">
    <button type="button" disabled={uploading} onclick={() => uploadInput?.click()}>{uploading ? "Обработка…" : "Загрузить свой узор"}</button>
    {#if settings.chatWallpaperCustom}<button type="button" disabled={uploading} onclick={removeCustomPattern}>Удалить свой узор</button>{/if}
    <input bind:this={uploadInput} class="file-input" type="file" accept="image/svg+xml,image/png,.svg,.png" aria-label="Файл своего узора" disabled={uploading} onchange={uploadPattern} />
  </div>
  <p class="upload-note">SVG до 4 МБ, PNG до 3 МБ и до 1024 × 1024. PNG автоматически уменьшается до 180 × 180; SVG ограничен простыми статичными фигурами. Файл хранится на этом устройстве, цвет следует теме.</p>
  {#if uploadError}<p class="upload-error" role="alert">{uploadError}</p>{/if}
  <label class="strength" for={`${uid}-strength`}>
    <span>Интенсивность узора</span>
    <output for={`${uid}-strength`}>{strength}%</output>
  </label>
  <input
    id={`${uid}-strength`}
    class="strength-range"
    type="range"
    min="4"
    max="28"
    step="1"
    value={strength}
    disabled={settings.chatWallpaperPattern === "none"}
    aria-label="Интенсивность узора"
    aria-valuetext={`${strength}%`}
    oninput={changeStrength}
    onchange={() => flushSettings()}
  />
</fieldset>

<style>
  .wallpaper-pattern {
    container-type: inline-size;
    min-width: 0;
    margin: 0;
    padding: 14px;
    border: 1px solid var(--contour-edge);
    border-radius: 16px;
    background: color-mix(in srgb, var(--bg-raised) 88%, transparent);
  }
  legend { padding: 0 5px; color: var(--text); font-size: calc(14px * var(--text-scale, 1)); font-weight: 600; }
  p { margin: 0 0 12px; color: var(--text-dim); font-size: calc(12px * var(--text-scale, 1)); line-height: 1.4; }
  .patterns { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
  .choice { position: relative; display: grid; min-width: 0; min-height: 76px; padding: 6px; gap: 5px; border: 1px solid var(--contour-edge); border-radius: 10px; background: var(--bg-input); cursor: pointer; transition: border-color 120ms ease-out, background-color 120ms ease-out; }
  .choice.selected { border-color: var(--accent); background: color-mix(in srgb, var(--bg-input) 90%, var(--accent)); }
  .choice:has(input:focus-visible) { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .choice input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
  .sample { display: block; height: 42px; border-radius: 5px; background-color: var(--bg-input); background-position: center; background-size: 90px 90px; }
  .choice-label { color: var(--text); font-size: calc(12px * var(--text-scale, 1)); line-height: 1.3; text-align: center; overflow-wrap: anywhere; }
  .strength { display: flex; justify-content: space-between; gap: 12px; margin-top: 14px; color: var(--text); font-size: calc(12px * var(--text-scale, 1)); }
  output { color: var(--text-dim); font-variant-numeric: tabular-nums; }
  .strength-range { display: block; box-sizing: border-box; width: 100%; min-height: 32px; margin: 0; accent-color: var(--accent); }
  .strength-range:disabled { opacity: 0.45; }
  .upload-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .upload-actions button { padding: 7px 10px; min-height: 34px; color: var(--text); border: 1px solid var(--contour-edge); border-radius: 8px; background: var(--bg-input); cursor: pointer; font: inherit; font-size: calc(12px * var(--text-scale, 1)); }
  .upload-actions button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  .upload-actions button:disabled { opacity: 0.5; cursor: default; }
  .file-input { display: none; }
  .upload-note { margin: 8px 0 0; }
  .upload-error { margin: 8px 0 0; color: var(--danger, var(--text)); }
  @media (hover: hover) { .choice:hover { border-color: var(--accent); } }
  @container (max-width: 260px) { .patterns { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (prefers-reduced-motion: reduce) { .choice { transition: none; } }
  @media (forced-colors: active) { .choice.selected { border-color: Highlight; outline: 1px solid Highlight; } }
</style>
