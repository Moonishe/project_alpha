<script lang="ts">
  import type { Snippet } from "svelte";
  import Logo from "../lib/Logo.svelte";
  import { settings } from "../lib/settings.svelte";

  let {
    title = "",
    wide = false,
    headerRight,
    footer,
    top,
    children,
  }: {
    title?: string;
    wide?: boolean;
    headerRight?: Snippet;
    footer?: Snippet;
    top?: Snippet;
    children: Snippet;
  } = $props();
</script>

<div class="stage">
  <section class="wrap">
    {@render top?.()}
    <div class="card glass-panel-static" class:wide>
      <div class="card-welcome-beam" aria-hidden="true"></div>
      <header class="card-bar">
        <div class="brand">
          <span class="logo-slot" data-welcome-logo-slot>
            <Logo size={26} pack={settings.iconPack} />
          </span>
          <span class="brand-name">project_alpha</span>
        </div>
        {#if headerRight}
          <div class="bar-right">
            {@render headerRight()}
          </div>
        {/if}
      </header>

      <div class="card-body">
        {#if title}
          <h1 class="card-title">{title}</h1>
        {/if}
        {@render children()}
      </div>

      {#if footer}
        <footer class="card-foot">
          {@render footer()}
        </footer>
      {/if}
    </div>
  </section>
</div>

<style>
  .stage {
    position: relative;
    flex: 1 1 auto;
    width: 100%;
    height: 100%;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--chat-bg);
    overflow: hidden;
  }

  .wrap {
    width: 100%;
    height: 100%;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 24px 20px;
    scroll-padding-block: 16px;
  }

  .card {
    position: relative;
    width: min(420px, 100%);
    max-width: 100%;
    min-width: 0;
    margin: auto 0;
    flex-shrink: 0;
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    transition:
      width 380ms cubic-bezier(0.22, 1, 0.36, 1),
      border-color 240ms ease,
      box-shadow 300ms ease;
  }

  .logo-slot {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    flex: none;
  }

  .logo-slot:global([data-welcome-logo-hidden="true"]) {
    visibility: hidden;
  }

  .card-welcome-beam {
    position: absolute;
    top: 0;
    left: 0;
    width: 220px;
    height: 2px;
    background: linear-gradient(
      90deg,
      transparent 0%,
      color-mix(in srgb, var(--accent) 82%, transparent) 38%,
      #ffffff 54%,
      color-mix(in srgb, var(--accent) 70%, transparent) 72%,
      transparent 100%
    );
    opacity: 0;
    pointer-events: none;
    z-index: 4;
    transform: translate3d(-220px, 0, 0);
  }

  /* Keep exact layout geometry for one-shot FLIP measurement while intro plays. */
  :global([data-welcome-phase="intro"]) .card {
    opacity: 0;
    pointer-events: none;
  }

  :global([data-welcome-reveal="active"]) .card {
    animation: card-welcome-bloom calc(560ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .card-welcome-beam {
    animation: card-beam-sweep calc(720ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 0.85, 0.32, 1) calc(110ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .brand-name {
    animation: card-item-rise calc(420ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(340ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .bar-right {
    animation: card-item-rise calc(440ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(170ms * var(--anim-speed-scale, 1)) both;
  }

  :global([data-welcome-reveal="active"]) .card-foot {
    animation: card-item-rise calc(460ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) calc(390ms * var(--anim-speed-scale, 1)) both;
  }

  @keyframes card-welcome-bloom {
    from {
      opacity: 0;
      transform: translate3d(0, 14px, 0) scale(0.974);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes card-item-rise {
    from {
      opacity: 0;
      transform: translate3d(0, 7px, 0);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes card-beam-sweep {
    0% {
      opacity: 0;
      transform: translate3d(-120px, 0, 0);
    }
    24% {
      opacity: 0.92;
    }
    82% {
      opacity: 0.55;
    }
    100% {
      opacity: 0;
      transform: translate3d(540px, 0, 0);
    }
  }

  :global(:root[data-reduced-motion="true"]) .card,
  :global(:root[data-reduced-motion="true"]) .card-welcome-beam,
  :global(:root[data-reduced-motion="true"]) .brand-name,
  :global(:root[data-reduced-motion="true"]) .bar-right,
  :global(:root[data-reduced-motion="true"]) .card-foot,
  :global(:root[data-eco="true"]) .card-welcome-beam {
    animation: none !important;
  }

  .card.wide {
    width: min(656px, 100%);
  }

  @media (prefers-reduced-motion: reduce) {
    .card {
      transition: none;
    }
  }

  .card-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 16px 24px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
  }

  :global(:root[data-icon-pack="hellas"]) .card-bar {
    --bronze: #eac080;
    position: relative;
    padding-bottom: 22px;
    background: linear-gradient(110deg, rgb(26 91 142 / 30%), rgb(32 68 107 / 8%) 86%);
    border-color: transparent;
  }

  :global(:root[data-theme="light"][data-icon-pack="hellas"]) .card-bar {
    --bronze: #93602a;
    background: linear-gradient(110deg, rgb(229 242 255 / 92%), rgb(254 249 239 / 72%));
  }

  :global(:root[data-icon-pack="hellas"]) .card-bar::after {
    content: "";
    position: absolute;
    inset: auto 12px 1px;
    height: 9px;
    background: linear-gradient(to right, transparent, var(--bronze) 12% 88%, transparent);
    mask: url("../assets/hellas-meander.svg") center / 15px 9px repeat-x;
    opacity: 0.76;
    pointer-events: none;
  }

  .brand {
    min-width: 0;
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .brand-name {
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.035em;
    color: var(--text);
  }

  .bar-right {
    min-width: 0;
    max-width: 100%;
    display: inline-flex;
    align-items: center;
  }

  .card-body {
    min-width: 0;
    overflow-wrap: anywhere;
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 28px 30px;
  }

  .card-title {
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.035em;
    line-height: 1.25;
    color: var(--text);
  }

  .card-foot {
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 24px;
    border-top: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
    background: rgb(0 0 0 / 10%);
  }

  :global(:root[data-theme="light"]) .card-foot {
    background: rgb(15 23 42 / 3%);
    border-top-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .card-bar {
    border-bottom-color: rgb(15 23 42 / 9%);
  }

  @media (max-width: 560px) {
    .wrap {
      padding: 12px;
    }

    .card-bar {
      gap: 10px 12px;
      padding: 12px 16px;
    }

    .card-body {
      padding: 18px 16px;
      gap: 12px;
    }

    .card-foot {
      padding: 10px 14px;
    }
  }

  @media (max-height: 580px) {
    .wrap {
      padding: 10px 12px;
      gap: 8px;
    }

    .card-bar {
      gap: 8px 12px;
      padding: 10px 16px;
    }

    .card-body {
      padding: 14px 18px;
      gap: 12px;
    }

    .card-foot {
      padding: 8px 14px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .card {
      transition: none;
    }
    .card,
    .card-welcome-beam,
    .brand-name,
    .bar-right,
    .card-foot {
      animation: none !important;
    }
  }
</style>
