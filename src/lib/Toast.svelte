<script lang="ts">
  import Icon, { type IconName } from "./Icon.svelte";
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
  <div
    class="toast glass-toast"
    data-kind={toastState.kind}
    role="status"
  >
    <span class="toast-icon" aria-hidden="true">
      <Icon name={iconName} size={16} />
    </span>
    <span class="toast-text">{toastState.text}</span>
  </div>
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
    font-size: 14px;
    text-align: center;
    pointer-events: none;
  }

  .toast.glass-toast {
    background: color-mix(in srgb, var(--glass-bg-elevated) 82%, transparent);
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    border: 1px solid var(--contour-edge);
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0 var(--contour-top);
    animation: toast-island-in 220ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    color: var(--accent);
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

  :global(:root[data-eco="true"]) .toast.glass-toast,
  :global(:root[data-hq="false"]) .toast.glass-toast {
    background: var(--bg-raised);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  @keyframes toast-island-in {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(-14px) scale(0.94);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0) scale(1);
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    .toast.glass-toast {
      background: var(--bg-raised);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .toast.glass-toast {
      animation: none;
    }
  }
</style>
