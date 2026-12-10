<script lang="ts">
  /**
   * Media loading shell with unified Fluid Liquid Glass determinate progress meter
   * + single completion sheen (`progressMotion`), keeping the lightweight SVG arc
   * when total size is unknown.
   */
  import { normalizeProgress, progressMotion, type ProgressState } from "./progressMotion";

  let {
    done = 0,
    total = 0,
    size = 72,
    transferId,
    state: explicitState,
    label = "Загрузка медиа",
    onsettled,
  }: {
    /** Bytes received so far. */
    done?: number;
    /** Total bytes; 0 when unknown. */
    total?: number;
    size?: number;
    transferId?: string;
    state?: ProgressState;
    label?: string;
    onsettled?: () => void;
  } = $props();

  const uid = $props.id();
  const RADIUS = 30;
  const LENGTH = 2 * Math.PI * RADIUS;

  const hasKnownTotal = $derived(
    Number.isFinite(done) && Number.isFinite(total) && total > 0,
  );
  const ratio = $derived(hasKnownTotal ? normalizeProgress(done, total) : 0);
  const percent = $derived(
    hasKnownTotal ? Math.max(0, Math.min(100, Math.floor(ratio * 100))) : null,
  );
  const effectiveState = $derived.by<ProgressState>(() => {
    if (explicitState) return explicitState;
    if (!hasKnownTotal) return "indeterminate";
    if (ratio >= 1) return "complete";
    return "running";
  });
  const isIndeterminate = $derived(
    effectiveState === "indeterminate" || (percent === null && effectiveState !== "complete"),
  );
</script>

<div
  class="progress"
  style:width="{size}px"
  style:height="{size}px"
  role="progressbar"
  aria-label={label}
  aria-valuenow={isIndeterminate ? undefined : effectiveState === "complete" ? 100 : percent ?? undefined}
  aria-valuemin={0}
  aria-valuemax={100}
>
  <svg viewBox="0 0 72 72" class:spin={isIndeterminate} aria-hidden="true">
    <circle class="track" cx="36" cy="36" r={RADIUS} />
    <circle
      class="bar"
      cx="36"
      cy="36"
      r={RADIUS}
      stroke-dasharray={LENGTH}
      stroke-dashoffset={isIndeterminate
        ? LENGTH * 0.72
        : LENGTH * (1 - (effectiveState === "complete" ? 1 : ratio))}
    />
  </svg>
  <div
    class="progress-determinate"
    class:hidden-meter={isIndeterminate}
  >
    {#if !isIndeterminate}
      <span class="progress-pct" aria-hidden="true">{effectiveState === "complete" ? 100 : percent}%</span>
    {/if}
    <div
      class="glass-progress-track progress-meter"
      style:--progress={effectiveState === "complete" ? 1 : ratio}
      use:progressMotion={{
        transferId: transferId ?? `media-${uid}`,
        state: effectiveState,
        onsettled,
      }}
    >
      <span class="glass-progress-fill" aria-hidden="true"></span>
      <span class="glass-progress-sheen" aria-hidden="true"></span>
    </div>
  </div>
</div>

<style>
  .progress {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: rgb(14 20 28 / 82%);
    border: 1px solid rgb(255 255 255 / 18%);
    box-shadow: 0 8px 24px rgb(0 0 0 / 30%);
  }

  .progress-determinate {
    width: 76%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 5px;
  }

  .progress-determinate.hidden-meter {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    opacity: 0;
    pointer-events: none;
  }

  .progress-pct {
    position: relative;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: rgb(255 255 255 / 95%);
    font-variant-numeric: tabular-nums;
    line-height: 1;
    text-shadow: 0 1px 2px rgb(0 0 0 / 28%);
  }

  .progress-meter {
    width: 100%;
    height: 4px;
    --glass-progress-track-color: rgb(255 255 255 / 22%);
  }

  svg {
    position: absolute;
    inset: 0;
    transform: rotate(-90deg);
  }

  svg.spin {
    animation: var(--glass-spin-name, spin) calc(0.9s * var(--anim-speed-scale, 1)) linear infinite;
  }

  :global(:root:is([data-eco="true"], [data-bg-idle="true"], [data-hq="false"], [data-reduced-motion="true"])) svg.spin {
    animation: none;
  }

  @keyframes spin {
    from {
      transform: rotate(-90deg);
    }
    to {
      transform: rotate(270deg);
    }
  }

  circle {
    fill: none;
    stroke-width: 4;
  }

  .track {
    stroke: rgb(255 255 255 / 20%);
  }

  .bar {
    stroke: rgb(255 255 255 / 92%);
    stroke-linecap: round;
  }

  :global(:root[data-reduced-motion="true"]) svg.spin {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    svg.spin {
      animation: none;
    }

    .bar {
      transition: none;
    }
  }
</style>
