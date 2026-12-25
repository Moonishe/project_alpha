<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
  import { liquidGlass } from "./liquidGlass";
  import { toastState } from "./notify.svelte";

  let viewportWidth = $state(0);
  let viewportHeight = $state(0);
  let toastWidth = $state(0);
  let toastHeight = $state(0);

  const iconName = $derived<IconName>(
    toastState.kind === "ok"
      ? "check-circle"
      : toastState.kind === "error" || toastState.kind === "warn"
        ? "alert-triangle"
        : "info",
  );

  const anchoredPos = $derived.by(() => {
    const anchor = toastState.anchor;
    if (!anchor) return null;
    const vw = viewportWidth || 1280;
    const vh = viewportHeight || 720;
    const inset = 12;
    const minX = toastWidth ? Math.min(vw / 2, toastWidth / 2 + inset) : vw / 2;
    const maxY = Math.max(inset, vh - toastHeight - inset);
    const minY = Math.min(58, maxY);
    const x = Math.max(minX, Math.min(anchor.x, vw - minX));
    const y = Math.max(minY, Math.min(anchor.y - 40, maxY));
    return { x, y };
  });
</script>

<svelte:window bind:innerWidth={viewportWidth} bind:innerHeight={viewportHeight} />

{#if toastState.text}
  {#key toastState.seq}
    <div
      class="toast glass-surface"
      class:leaving={toastState.leaving}
      class:anchored={Boolean(anchoredPos)}
      style:--toast-x={anchoredPos ? `${anchoredPos.x}px` : undefined}
      style:--toast-y={anchoredPos ? `${anchoredPos.y}px` : undefined}
      bind:offsetWidth={toastWidth}
      bind:offsetHeight={toastHeight}
      data-kind={toastState.kind}
      role="status"
      aria-live={toastState.kind === "error" ? "assertive" : "polite"}
      use:liquidGlass={{ radius: 26, tier: "capsule", chromatic: true }}
    >
      <span class="toast-icon" aria-hidden="true">
        <Icon name={iconName} size={anchoredPos ? 14 : 16} tone="solid" />
      </span>
      <span class="toast-text">{toastState.text}</span>
    </div>
  {/key}
{/if}

<style>
  .toast {
    position: fixed;
    top: min(var(--toast-safe-top, 88px), 22dvh);
    bottom: auto;
    left: 50%;
    z-index: var(--z-toast, 80);
    width: max-content;
    max-width: min(480px, calc(100% - 32px));
    max-height: calc(100dvh - min(var(--toast-safe-top, 88px), 22dvh) - 16px);
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    transform: translateX(-50%);
    display: inline-flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 16px;
    border-radius: var(--radius-capsule, 26px);
    background: var(--bg-raised);
    box-shadow: 0 6px 24px rgb(0 0 0 / 45%);
    color: var(--text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
    pointer-events: auto;
  }

  :global(:root[data-theme="light"]) .toast {
    box-shadow: var(--glass-shadow);
  }

  .toast.anchored {
    left: var(--toast-x, 50%);
    top: var(--toast-y, 74px);
    max-height: calc(100dvh - var(--toast-y, 74px) - 12px);
    padding: 6px 12px;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    pointer-events: auto;
  }

  .toast.glass-surface {
    isolation: isolate;
    background-color: rgb(var(--glass-elevated-rgb, 22 28 39) / max(0.84, var(--glass-elevated-alpha, 0.80)));
    -webkit-backdrop-filter: var(--lg-filter, var(--glass-panel-blur));
    backdrop-filter: var(--lg-filter, var(--glass-panel-blur));
    animation: toast-island-in calc(240ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast.glass-surface:global([data-lensing="on"]) {
    background-color: rgb(var(--glass-rgb, 18 23 33) / clamp(0.46, calc(var(--glass-surface-alpha, 0.34) * 0.85 + 0.24), 0.78));
  }

  :global(:root[data-theme="light"]) .toast.glass-surface {
    background-color: rgb(var(--glass-elevated-rgb, 255 255 255) / max(0.94, var(--glass-elevated-alpha, 0.84)));
  }

  :global(:root[data-theme="light"]) .toast.glass-surface:global([data-lensing="on"]) {
    background-color: rgb(var(--glass-elevated-rgb, 255 255 255) / clamp(0.66, calc(var(--glass-surface-alpha, 0.50) * 0.72 + 0.34), 0.88));
  }

  .toast.anchored.glass-surface {
    animation: toast-anchored-in calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast.glass-surface.leaving {
    animation: toast-island-out calc(180ms * var(--anim-speed-scale, 1)) ease forwards;
  }

  .toast.anchored.glass-surface.leaving {
    animation: toast-anchored-out calc(160ms * var(--anim-speed-scale, 1)) ease forwards;
  }

  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--accent);
    animation: toast-icon-pop calc(150ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .toast[data-kind="ok"] .toast-icon {
    color: var(--ok);
  }

  .toast[data-kind="error"] .toast-icon {
    color: var(--danger);
  }

  .toast[data-kind="warn"] .toast-icon {
    color: var(--warning-fg);
  }

  :global(:root[data-eco="true"]) .toast.glass-surface,
  :global(:root[data-hq="false"]) .toast.glass-surface {
    background: var(--bg-raised);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @keyframes toast-island-in {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(-14px) scale(0.92);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
  }

  @keyframes toast-island-out {
    from {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
    to {
      opacity: 0;
      transform: translateX(-50%) translateY(-10px) scale(0.95);
    }
  }

  @keyframes toast-anchored-in {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(6px) scale(0.92);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
  }

  @keyframes toast-anchored-out {
    from {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
    to {
      opacity: 0;
      transform: translateX(-50%) translateY(-4px) scale(0.95);
    }
  }

  @keyframes toast-icon-pop {
    from {
      transform: scale(0.5);
    }
    to {
      transform: scale(1);
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    .toast.glass-surface,
    :global(:root[data-theme="light"]) .toast.glass-surface {
      background: var(--bg-raised);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  :global(:root[data-reduced-motion="true"]) .toast.glass-surface,
  :global(:root[data-reduced-motion="true"]) .toast.anchored.glass-surface,
  :global(:root[data-reduced-motion="true"]) .toast.glass-surface.leaving,
  :global(:root[data-reduced-motion="true"]) .toast.anchored.glass-surface.leaving,
  :global(:root[data-reduced-motion="true"]) .toast-icon {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .toast.glass-surface,
    .toast.anchored.glass-surface,
    .toast.glass-surface.leaving,
    .toast.anchored.glass-surface.leaving,
    .toast-icon {
      animation: none;
    }
  }
</style>
