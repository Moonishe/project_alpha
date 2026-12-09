<script lang="ts">
  import { desktopIconAsset } from "./desktopAppearance";
  import type { IconPack } from "./iconPacks";
  import { settings } from "./settings.svelte";
  import { iconTheme, type Theme } from "./theme";

  let { size = 96, animated = false, pack, theme }: {
    size?: number;
    animated?: boolean;
    pack?: IconPack;
    theme?: Theme;
  } = $props();
</script>

<img
  class="alpha-logo"
  class:animated
  src={desktopIconAsset(pack ?? settings.iconPack, theme ?? $iconTheme)}
  width={size}
  height={size}
  alt=""
/>

<style>
  .alpha-logo {
    display: block;
    flex: none;
  }

  @media (prefers-reduced-motion: no-preference) {
    .animated {
      animation: mark-pulse 2s ease-in-out infinite;
    }
  }

  :global(:root:is([data-eco="true"], [data-reduced-motion="true"])) .animated {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .animated {
      animation: none;
    }
  }

  @keyframes mark-pulse {
    0%, 100% { transform: scale(1); opacity: 0.84; }
    50% { transform: scale(1.06); opacity: 1; }
  }
</style>
