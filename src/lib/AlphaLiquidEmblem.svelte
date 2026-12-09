<script lang="ts">
  import { onDestroy } from "svelte";

  /**
   * Fluid Liquid Glass lowercase `α` emblem with real-progress bottom-to-top liquid fill,
   * theme/Adaptive-Gradient paint, subtle wave during active download, and one-shot completion sheen.
   */
  let {
    id,
    size = 44,
    progress = null,
    phase = "idle",
    motion = true,
    completionToken,
    onCompletionConsumed,
  }: {
    id: string;
    size?: number;
    progress?: number | null;
    phase?: "idle" | "downloading" | "verifying" | "ready";
    motion?: boolean;
    completionToken?: string;
    onCompletionConsumed?: (token: string) => void;
  } = $props();

  let sheenActive = $state(false);
  let lastPlayedToken: string | undefined = undefined;
  let sheenTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSheenTimer() {
    if (sheenTimer !== null) {
      clearTimeout(sheenTimer);
      sheenTimer = null;
    }
  }

  function readSpeedScale(): number {
    if (typeof document === "undefined") return 1;
    const raw = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--anim-speed-scale"),
    );
    return Number.isFinite(raw) && raw > 0 ? Math.min(4, raw) : 1;
  }

  onDestroy(() => {
    clearSheenTimer();
    sheenActive = false;
  });

  const isIndeterminate = $derived(
    phase === "downloading" && (progress === null || !Number.isFinite(progress)),
  );

  const clampedProgress = $derived.by(() => {
    if (phase === "verifying" || phase === "ready") return 1;
    if (progress === null || !Number.isFinite(progress)) return 0;
    return Math.min(1, Math.max(0, progress));
  });

  // Lowercase α glyph occupies y ∈ [21.3, 76.5] in the 100×100 viewBox; the liquid fill
  // rectangle starts at y = 4. Map 0% -> 72.5px (empty below glyph) and 100% -> 17.3px (full glyph).
  const fillY = $derived(`${(72.5 - clampedProgress * 55.2).toFixed(2)}px`);
  const showLiquid = $derived(
    !isIndeterminate && (clampedProgress > 0 || phase === "verifying" || phase === "ready"),
  );
  const animateWave = $derived(
    motion && phase === "downloading" && !isIndeterminate && clampedProgress > 0.02 && clampedProgress < 0.99,
  );

  let sheenSeq = $state(0);

  $effect(() => {
    if ((!motion || phase !== "ready") && sheenActive) {
      clearSheenTimer();
      sheenActive = false;
    }
  });

  $effect(() => {
    if (!completionToken || phase !== "ready") return;
    if (lastPlayedToken === completionToken) return;
    lastPlayedToken = completionToken;
    onCompletionConsumed?.(completionToken);
    if (!motion) {
      clearSheenTimer();
      sheenActive = false;
      return;
    }
    clearSheenTimer();
    sheenSeq += 1;
    sheenActive = true;
    sheenTimer = setTimeout(() => {
      sheenTimer = null;
      sheenActive = false;
    }, Math.round(620 * readSpeedScale()));
  });

  // Balanced lowercase Greek alpha silhouette in 100x100 viewBox.
  const ALPHA_PATH =
    "M68.5 23.5c-4.4 0-8.1 2.7-11.2 8.2l-3.7 6.8c-2.6-9.4-8.4-15-17.2-15-13.2 0-23.4 11.7-23.4 26.8 0 15.2 9.9 26.2 22.8 26.2 9.1 0 15.4-4.7 19.6-12.5 2 7.5 6.3 12.5 13 12.5 5.4 0 9.6-3.1 12.1-8.4l-6.6-3.9c-1.4 2.8-3 4.2-5 4.2-3.4 0-5.4-3.7-6.8-11.1l11.2-21.5c2.2-4.2 4.3-6.1 7.1-6.1h1.1v-8.4h-2.1c-4.7 0-8.4 1.6-10.9 2.2Zm-31.3 44.3c-8 0-14-7.2-14-17.5s6.2-17.8 14.3-17.8c7.4 0 12.3 5.5 14.4 15.5l-1.9 3.7c-2.6 10.2-6.9 16.1-12.8 16.1Z";
</script>

<span
  class="alpha-emblem"
  data-motion={motion ? "full" : "reduced"}
  data-phase={phase}
  data-indeterminate={isIndeterminate ? "true" : "false"}
  data-downloading={animateWave ? "true" : "false"}
  data-sheen={sheenActive ? "true" : "false"}
  style:width="{size}px"
  style:height="{size}px"
  style:--fill-y={fillY}
  aria-hidden="true"
>
  <svg viewBox="0 0 100 100" width={size} height={size}>
    <defs>
      <linearGradient id="{id}-liquid" x1="12%" y1="8%" x2="88%" y2="94%">
        <stop offset="0%" class="liquid-stop-start" />
        <stop offset="100%" class="liquid-stop-end" />
      </linearGradient>
      <linearGradient id="{id}-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
        <stop offset="46%" stop-color="#ffffff" stop-opacity="0.72" />
        <stop offset="54%" stop-color="#ffffff" stop-opacity="0.72" />
        <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
      </linearGradient>
      <clipPath id="{id}-alpha">
        <path d={ALPHA_PATH} />
      </clipPath>
    </defs>

    <!-- Frosted glass glyph silhouette -->
    <path class="alpha-shell" d={ALPHA_PATH} />

    {#if showLiquid}
      <g clip-path="url(#{id}-alpha)">
        <g class="alpha-emblem__fill">
          <rect x="-10" y="4" width="120" height="112" fill="url(#{id}-liquid)" />
          <path
            class="alpha-emblem__wave"
            d="M0 6 Q25 -2 50 6 T100 6 T150 6 T200 6 V18 H0 Z"
            fill="url(#{id}-liquid)"
          />
        </g>
        {#if sheenActive}
          {#key sheenSeq}
            <rect
              class="alpha-emblem__sheen"
              x="-40"
              y="-10"
              width="64"
              height="120"
              fill="url(#{id}-sheen)"
              onanimationend={() => {
                clearSheenTimer();
                sheenActive = false;
              }}
            />
          {/key}
        {/if}
      </g>
    {/if}

    <!-- Crisp specular rim -->
    <path class="alpha-rim" d={ALPHA_PATH} />
  </svg>
</span>

<style>
  .alpha-emblem {
    --liquid-start: var(--icon-gradient-start, var(--accent));
    --liquid-end: var(--icon-gradient-end, var(--accent));
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    border-radius: 14px;
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 6%));
    border: 1px solid color-mix(in srgb, var(--liquid-start) 28%, var(--contour-edge));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 24%),
      0 6px 16px rgb(0 0 0 / 18%);
    isolation: isolate;
    contain: layout paint;
  }

  :global(:root[data-theme="light"]) .alpha-emblem {
    background: color-mix(in srgb, var(--accent) 8%, rgb(255 255 255 / 72%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 88%),
      0 4px 12px rgb(15 23 42 / 10%);
  }

  svg {
    display: block;
    width: 78%;
    height: 78%;
  }

  .liquid-stop-start {
    stop-color: var(--liquid-start);
  }

  .liquid-stop-end {
    stop-color: var(--liquid-end);
  }

  .alpha-shell {
    fill: color-mix(in srgb, var(--text) 24%, transparent);
  }

  .alpha-rim {
    fill: none;
    stroke: color-mix(in srgb, var(--liquid-start) 42%, rgb(255 255 255 / 32%));
    stroke-width: 1.6;
  }

  :global(:root[data-theme="light"]) .alpha-rim {
    stroke: color-mix(in srgb, var(--liquid-start) 58%, rgb(15 23 42 / 24%));
  }

  .alpha-emblem__fill {
    transform: translateY(var(--fill-y, 100px));
  }

  .alpha-emblem[data-motion="full"] .alpha-emblem__fill {
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) linear;
  }

  .alpha-emblem[data-motion="full"][data-downloading="true"] .alpha-emblem__wave {
    animation: alpha-liquid-wave calc(5.2s * var(--anim-speed-scale, 1)) linear infinite;
  }

  .alpha-emblem[data-motion="full"][data-indeterminate="true"] .alpha-shell {
    animation: alpha-indeterminate-pulse calc(1.6s * var(--anim-speed-scale, 1)) ease-in-out infinite;
  }

  .alpha-emblem__sheen {
    transform: translateX(-110px);
    animation: alpha-liquid-sheen calc(550ms * var(--anim-speed-scale, 1)) cubic-bezier(0.16, 1, 0.3, 1) both;
  }

  @keyframes alpha-indeterminate-pulse {
    0%, 100% {
      opacity: 0.45;
    }
    50% {
      opacity: 0.95;
    }
  }

  @keyframes alpha-liquid-wave {
    from {
      transform: translateX(0);
    }
    to {
      transform: translateX(-100px);
    }
  }

  @keyframes alpha-liquid-sheen {
    from {
      transform: translateX(-110px);
    }
    to {
      transform: translateX(150px);
    }
  }

  :global(
    :root:is(
      [data-reduced-motion="true"],
      [data-eco="true"],
      [data-hq="false"],
      [data-bg-idle="true"]
    )
  )
    .alpha-emblem__fill {
    transition: none !important;
  }

  :global(
    :root:is(
      [data-reduced-motion="true"],
      [data-eco="true"],
      [data-hq="false"],
      [data-bg-idle="true"]
    )
  )
    :is(.alpha-emblem__wave, .alpha-emblem__sheen, .alpha-shell) {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .alpha-emblem__fill {
      transition: none !important;
    }

    .alpha-emblem__wave,
    .alpha-emblem__sheen,
    .alpha-shell {
      animation: none !important;
    }
  }
</style>
