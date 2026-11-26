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
</script>

{#if toastState.text}
  {#key toastState.seq}
    <div
      class="toast glass-surface"
      class:leaving={toastState.leaving}
      data-kind={toastState.kind}
      role="status"
      use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
    >
      <span class="toast-icon" aria-hidden="true">
        <Icon name={iconName} size={16} />
      </span>
      <span class="toast-text">{toastState.text}</span>
    </div>
  {/key}
{/if}

<style>
  .toast {
    position: fixed;
    top: 16px;
    bottom: auto;
    left: 50%;
    z-index: var(--z-toast, 80);
    max-width: min(480px, calc(100% - 32px));
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 9px 18px;
    border-radius: var(--radius-capsule, 26px);
    background: var(--bg-raised);
    box-shadow: 0 6px 24px rgb(0 0 0 / 45%);
    color: var(--text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
    pointer-events: none;
  }

  .toast.glass-surface {
    background: color-mix(in srgb, var(--glass-bg-elevated) 82%, transparent);
    animation: toast-island-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast.glass-surface.leaving {
    animation: toast-island-out 180ms ease forwards;
  }

  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--accent);
    animation: toast-icon-pop 300ms cubic-bezier(0.34, 1.56, 0.64, 1) both;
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
