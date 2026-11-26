<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
  import { liquidGlass } from "./liquidGlass";
  import { toastState } from "./notify.svelte";

  const iconName = $derived<IconName>(
    toastState.kind === "ok"
      ? "check-circle"
      : toastState.kind === "error" || toastState.kind === "warn"
        ? "alert-triangle"
        : "info-circle",
  );

  const anchoredPos = $derived.by(() => {
    const anchor = toastState.anchor;
    if (!anchor) return null;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 720;
    const minX = Math.min(90, vw / 2);
    const maxX = Math.max(minX, vw - 90);
    const x = Math.round(Math.max(minX, Math.min(anchor.x, maxX)));
    const minY = 58;
    const maxY = Math.max(minY, vh - 46);
    const y = Math.round(Math.max(minY, Math.min(anchor.y - 40, maxY)));
    return { x, y };
  });
</script>

{#if toastState.text}
  {#key toastState.seq}
    <div
      class="toast glass-surface"
      class:leaving={toastState.leaving}
      class:anchored={Boolean(anchoredPos)}
      style:--toast-x={anchoredPos ? `${anchoredPos.x}px` : undefined}
      style:--toast-y={anchoredPos ? `${anchoredPos.y}px` : undefined}
      data-kind={toastState.kind}
      role="status"
      use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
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
    top: 74px;
    bottom: auto;
    left: 50%;
    z-index: var(--z-toast, 80);
    max-width: min(480px, calc(100% - 32px));
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 16px;
    border-radius: var(--radius-capsule, 26px);
    background: var(--bg-raised);
    box-shadow: 0 6px 24px rgb(0 0 0 / 45%);
    color: var(--text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
    pointer-events: none;
  }

  :global(:root[data-theme="light"]) .toast {
    box-shadow: var(--glass-shadow);
  }

  .toast.anchored {
    left: var(--toast-x, 50%);
    top: var(--toast-y, 74px);
    padding: 6px 12px;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    pointer-events: none;
  }

  .toast.glass-surface {
    background: color-mix(in srgb, var(--glass-bg-elevated) 82%, transparent);
    animation: toast-island-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast.anchored.glass-surface {
    animation: toast-anchored-in 200ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast.glass-surface.leaving {
    animation: toast-island-out 180ms ease forwards;
  }

  .toast.anchored.glass-surface.leaving {
    animation: toast-anchored-out 160ms ease forwards;
  }

  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--accent);
    animation: toast-icon-pop 150ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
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
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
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
    .toast.glass-surface {
      background: var(--bg-raised);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .toast.glass-surface,
    .toast.glass-surface.leaving,
    .toast-icon {
      animation: none;
    }
  }
</style>
