<script lang="ts">
  import { ALPHA_MOTION_PARTS, ICON_PATHS } from "./iconPaths";
  import { ALPHA_SMALL_ICONS } from "./alphaSmallIconPaths";
  import { iconMetrics } from "./iconMetrics";
  /**
   * Animated password visibility eye icon: organic eyelid blink, iris scale,
   * and synced diagonal slash draw with a `userSpaceOnUse` SVG knockout mask so it
   * stays crisp on any dark, light, or Liquid Glass surface.
   */
  let {
    revealed = false,
    size = 16,
    strokeWidth,
    class: className = "",
  }: {
    revealed?: boolean;
    size?: number;
    strokeWidth?: number;
    class?: string;
  } = $props();

  const maskId = $props.id();
  const metrics = $derived(iconMetrics(size, strokeWidth, 16));
  const compact = $derived(metrics.size <= 16 ? ALPHA_SMALL_ICONS.eye : undefined);
  const eyeBody = $derived(compact?.path ?? ALPHA_MOTION_PARTS.eye?.body ?? ICON_PATHS.eye);
  const eyeIris = $derived(compact ? undefined : ALPHA_MOTION_PARTS.eye?.part);

  let initialized = false;
  let lastRevealed = false;
  let blinkPhase = $state<0 | 1 | 2>(0);

  $effect(() => {
    const next = revealed;
    if (!initialized) {
      initialized = true;
      lastRevealed = next;
      return;
    }
    if (next !== lastRevealed) {
      lastRevealed = next;
      // Alternate two identical keyframes so every rapid click replays the blink smoothly.
      blinkPhase = blinkPhase === 1 ? 2 : 1;
    }
  });
</script>

<svg
  class="pw-eye {className}"
  class:is-revealed={revealed}
  class:blink-a={blinkPhase === 1}
  class:blink-b={blinkPhase === 2}
  data-eye-state={revealed ? "revealed" : "hidden"}
  viewBox="0 0 24 24"
  width={metrics.size}
  height={metrics.size}
  fill="none"
  stroke="currentColor"
  stroke-width={metrics.strokeWidth}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <defs>
    <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <rect x="0" y="0" width="24" height="24" fill="#ffffff" />
      <line
        class="pw-eye-slash-cut"
        x1="4.2"
        y1="4.2"
        x2="19.8"
        y2="19.8"
        stroke="#000000"
        stroke-width={metrics.strokeWidth + 2.5}
        stroke-linecap="round"
      />
    </mask>
  </defs>

  <g mask="url(#{maskId})">
    <g class="pw-eye-body">
      <path
        class="pw-eye-contour"
        d={eyeBody}
      />
      {#if eyeIris}
        <path class="pw-eye-iris" d={eyeIris} />
      {/if}
    </g>
  </g>

  <line
    class="pw-eye-slash"
    x1="4.2"
    y1="4.2"
    x2="19.8"
    y2="19.8"
  />
</svg>

<style>
  .pw-eye {
    display: block;
    flex: none;
    overflow: visible;
    pointer-events: none;
  }

  .pw-eye-body {
    transform-box: view-box;
    transform-origin: 12px 12px;
    transition: opacity calc(190ms * var(--anim-speed-scale, 1)) ease;
  }

  .pw-eye.is-revealed .pw-eye-body {
    opacity: 0.9;
  }

  .pw-eye-iris {
    transform-box: view-box;
    transform-origin: 12px 12px;
    transform: scale(1);
    opacity: 1;
    transition:
      transform calc(240ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      opacity calc(170ms * var(--anim-speed-scale, 1)) ease;
  }

  .pw-eye.is-revealed .pw-eye-iris {
    transform: scale(0.68);
    opacity: 0.72;
  }

  /* Length of (4.2,4.2) -> (19.8,19.8) is sqrt(15.6^2 * 2) ≈ 22.06. */
  .pw-eye-slash,
  .pw-eye-slash-cut {
    stroke-dasharray: 24;
    stroke-dashoffset: 24;
    opacity: 0;
    transition:
      stroke-dashoffset calc(230ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      opacity calc(110ms * var(--anim-speed-scale, 1)) ease calc(100ms * var(--anim-speed-scale, 1));
  }

  .pw-eye.is-revealed .pw-eye-slash,
  .pw-eye.is-revealed .pw-eye-slash-cut {
    stroke-dashoffset: 0;
    opacity: 1;
    transition:
      stroke-dashoffset calc(230ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      opacity calc(110ms * var(--anim-speed-scale, 1)) ease 0ms;
  }

  .pw-eye.blink-a .pw-eye-body {
    animation: pw-eye-blink-a calc(230ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .pw-eye.blink-b .pw-eye-body {
    animation: pw-eye-blink-b calc(230ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
  }

  @keyframes pw-eye-blink-a {
    0% {
      transform: scaleY(1);
    }
    40% {
      transform: scaleY(0.32);
    }
    76% {
      transform: scaleY(1.08);
    }
    100% {
      transform: scaleY(1);
    }
  }

  @keyframes pw-eye-blink-b {
    0% {
      transform: scaleY(1);
    }
    40% {
      transform: scaleY(0.32);
    }
    76% {
      transform: scaleY(1.08);
    }
    100% {
      transform: scaleY(1);
    }
  }

  :global(
    :root:is(
      [data-reduced-motion="true"],
      [data-eco="true"],
      [data-bg-idle="true"],
      [data-hq="false"]
    )
  ) :is(.pw-eye-body, .pw-eye-iris, .pw-eye-slash, .pw-eye-slash-cut) {
    animation: none !important;
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .pw-eye-body,
    .pw-eye-iris,
    .pw-eye-slash,
    .pw-eye-slash-cut {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
