<script lang="ts">
  import Icon, { ICON_PATHS, type IconName } from "../src/lib/Icon.svelte";
  import { ICON_PACK_OPTIONS, type IconPack } from "../src/lib/iconPacks";
  import { settings } from "../src/lib/settings.svelte";

  const names = Object.keys(ICON_PATHS) as IconName[];
  const sizes = [12, 16, 18, 24, 48];
  let query = $state("");
  let light = $state(false);
  let motion = $state(true);
  let pack = $state<IconPack>("default");
  let ink = $state<"mono" | "adaptive">("mono");
  let filled = $state(false);
  const visible = $derived(names.filter(name => !query.trim() || query.trim().toLowerCase().split(/[\s,]+/).some(term => name.includes(term))));

  $effect(() => {
    document.documentElement.dataset.theme = light ? "light" : "dark";
    document.documentElement.dataset.iconTint = ink;
    document.documentElement.dataset.reducedMotion = String(!motion);
    settings.iconTint = ink;
  });
</script>

<main class:light>
  <header>
    <div class="heading"><span class="mark" aria-hidden="true">α</span><div><h1>Альфа · контур</h1><p>{names.length} знаков для одного разговора</p></div></div>
    <p class="intro">Открытые формы, мягкие стыки и короткое движение по смыслу действия. Наведите курсор, нажмите или перейдите клавишей Tab.</p>
    <div class="controls">
      <label>Найти<input type="search" bind:value={query} placeholder="search, send, shield…" /></label>
      <label>Набор<select bind:value={pack}>{#each ICON_PACK_OPTIONS as option}<option value={option.id}>{option.label}</option>{/each}</select></label>
      <label>Тон<select bind:value={ink}><option value="mono">Одноцветный</option><option value="adaptive">Адаптивный</option></select></label>
      <button type="button" onclick={() => light = !light}>{light ? "Тёмный фон" : "Светлый фон"}</button>
      <button type="button" aria-pressed={!motion} onclick={() => motion = !motion}>Движение: {motion ? "вкл" : "выкл"}</button>
      <button type="button" aria-pressed={filled} onclick={() => filled = !filled}>Заливка: {filled ? "вкл" : "выкл"}</button>
    </div>
    <div class="spec"><span>12 / 16 / 18 / 24 / 48 px</span><span>Малые рисунки плотных знаков ≤16 px</span><span>{visible.length} из {names.length}</span></div>
  </header>
  <section class="catalog" aria-label="Все иконки">
    {#each visible as name}
      <article data-specimen={name}>
        <div class="glyphs">
          {#each sizes as size}<button type="button" class="glyph" aria-label={`${name}, ${size} px`}><Icon {name} {size} {pack} {filled} animate={motion} /></button>{/each}
        </div>
        <div class="caption"><span>{name}</span><span class="text-sample"><Icon {name} size={16} {pack} animate={false} />Текст</span></div>
      </article>
    {/each}
  </section>
  <footer>Контур наследует цвет текста. Уменьшение движения и режим экономии отключают анимацию.</footer>
</main>

<style>
  :global(html), :global(body) { overflow: auto; height: auto; min-height: 100%; }
  :global(body) { margin: 0; }
  main { --lab-ink: #d7e2ec; --lab-muted: #94a5b4; --lab-border: #303a44; --lab-surface: #1b2229; --lab-hover: #242e37; color: var(--lab-ink); background: #141a20; min-height: 100vh; padding: 48px 40px 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  main.light { --lab-ink: #273844; --lab-muted: #586e7c; --lab-border: #cbd4dc; --lab-surface: #fff; --lab-hover: #e3eaf0; background: #f3f6f8; }
  header { max-width: 1440px; margin: 0 auto 24px; }
  .heading { display: flex; align-items: center; gap: 16px; }
  .mark { font: 64px/1 Georgia, serif; padding-bottom: 8px; }
  h1 { font-size: 28px; line-height: 1.2; font-weight: 600; margin: 0 0 4px; }
  p { margin: 0; color: var(--lab-muted); font-size: 14px; }
  .intro { margin: 20px 0; max-width: 680px; line-height: 1.6; }
  .controls { display: flex; align-items: end; flex-wrap: wrap; gap: 12px; }
  label { display: grid; gap: 6px; font-size: 12px; color: var(--lab-muted); }
  input, select, .controls button { min-height: 36px; padding: 8px 12px; border: 1px solid var(--lab-border); border-radius: 8px; background: var(--lab-surface); color: var(--lab-ink); font: inherit; }
  input { width: 240px; }
  button { cursor: pointer; }
  button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--lab-muted); outline-offset: 3px; }
  .spec { display: flex; gap: 24px; flex-wrap: wrap; margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--lab-border); color: var(--lab-muted); font-size: 12px; }
  .catalog { max-width: 1440px; margin: auto; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
  article { padding: 20px 16px 12px; border: 1px solid var(--lab-border); border-radius: 12px; background: var(--lab-surface); min-width: 0; }
  .glyphs { display: flex; align-items: center; justify-content: space-between; gap: 4px; min-height: 64px; }
  .glyph { color: inherit; background: transparent; border: 0; border-radius: 8px; display: grid; place-items: center; padding: 6px; min-width: 32px; min-height: 44px; }
  .glyph:hover { background: var(--lab-hover); }
  .caption { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; gap: 8px; color: var(--lab-muted); font: 12px/1.5 ui-monospace, Consolas, monospace; }
  .text-sample { display: flex; align-items: center; gap: 6px; font-family: "Segoe UI", sans-serif; font-size: 14px; }
  footer { max-width: 1440px; margin: 24px auto 0; font-size: 12px; line-height: 1.6; color: var(--lab-muted); }
  @media(max-width: 600px) { main { padding: 24px 16px; } h1 { font-size: 24px; } .catalog { grid-template-columns: 1fr; } input { width: 200px; } .controls { gap: 8px; } .spec { gap: 12px; } }
</style>
