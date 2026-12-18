<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { Theme } from "./theme";

  let { theme, size = 16 }: { theme: Theme; size?: number } = $props();
</script>

<span class="theme-glyph" class:night={theme === "dark"} aria-hidden="true">
  <span class="day-mark"><Icon name="theme-day" {size} tone="solid" animate={theme === "light"} /></span>
  <span class="night-mark"><Icon name="theme-night" {size} tone="solid" animate={theme === "dark"} /></span>
</span>

<style>
  .theme-glyph {
    display: inline-grid;
    place-items: center;
    flex: none;
    overflow: hidden;
  }

  .theme-glyph > span {
    grid-area: 1 / 1;
    transition: opacity calc(180ms * var(--anim-speed-scale, 1)) ease,
      transform calc(240ms * var(--anim-speed-scale, 1)) cubic-bezier(.2, .75, .3, 1);
    transition-timing-function: ease, linear(0, .8 43%, 1.025 76%, 1);
  }

  .day-mark, .night .night-mark { opacity: 1; transform: none; }
  .night-mark { opacity: 0; transform: translateY(36%) rotate(-24deg) scale(.8); }
  .night .day-mark { opacity: 0; transform: translateY(36%) rotate(32deg) scale(.8); }

  :global(:root[data-eco="true"]) .theme-glyph > span,
  :global(:root[data-bg-idle="true"]) .theme-glyph > span,
  :global(:root[data-hq="false"]) .theme-glyph > span,
  :global(:root[data-reduced-motion="true"]) .theme-glyph > span { transition: none; }

  @media (prefers-reduced-motion: reduce) {
    .theme-glyph > span { transition: none; }
  }
</style>
