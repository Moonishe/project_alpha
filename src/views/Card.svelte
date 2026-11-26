<script lang="ts">
  import type { Snippet } from "svelte";
  import Logo from "../lib/Logo.svelte";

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
  {@render top?.()}
  <section class="wrap">
    <div class="card glass-panel-static" class:wide>
      <header class="card-bar">
        <div class="brand">
          <Logo size={26} />
          <span class="brand-name">kyus</span>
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
    padding: calc(24px + var(--login-top-offset, 0px)) 20px 24px;
  }

  .card {
    width: min(408px, 100%);
    margin: auto 0;
    border-radius: var(--radius-sheet, 20px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    transition: width 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .card.wide {
    width: min(632px, 100%);
  }

  .card-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 16px 24px;
    border-bottom: 1px solid color-mix(in srgb, var(--contour-edge) 55%, transparent);
  }

  .brand {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .brand-name {
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text);
  }

  .bar-right {
    display: inline-flex;
    align-items: center;
  }

  .card-body {
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 24px;
  }

  .card-title {
    margin: 0;
    font-size: calc(19px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.02em;
    line-height: 1.25;
    color: var(--text);
  }

  .card-foot {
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
    .card-bar {
      padding: 14px 16px;
    }

    .card-body {
      padding: 20px 16px;
    }

    .card-foot {
      padding: 12px 16px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .card {
      transition: none;
    }
  }
</style>
