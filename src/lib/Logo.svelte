<script lang="ts">
  let { size = 96, animated = false }: { size?: number; animated?: boolean } = $props();

  const uid = $props.id();
  const gradId = `kyus-logo-bg-${uid}`;
  const sheenId = `kyus-logo-sheen-${uid}`;
</script>

<svg
  class="kyus-logo"
  class:animated
  width={size}
  height={size}
  viewBox="0 0 64 64"
  fill="none"
  aria-hidden="true"
>
  <defs>
    <linearGradient id={gradId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#214b4e" />
      <stop offset="100%" stop-color="#101925" />
    </linearGradient>
    <radialGradient id={sheenId} cx="28%" cy="18%" r="68%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.18" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </radialGradient>
  </defs>

  <rect
    x="1.5"
    y="1.5"
    width="61"
    height="61"
    rx="15"
    fill={`url(#${gradId})`}
    stroke="#6cb6ad"
    stroke-width="2"
  />
  <rect x="2.5" y="2.5" width="59" height="59" rx="14" fill={`url(#${sheenId})`} />
  <path fill="#f4fffe" d="M16 14h9v16l17-16h11L36 31l17 19H41L29 36l-4 4v10h-9z" />
  <path fill="#64dbc1" d="m36 31 5-5 12 14v10z" />
</svg>

<style>
  .kyus-logo {
    display: block;
    flex: none;
  }

  @media (prefers-reduced-motion: no-preference) {
    .animated {
      animation: mark-pulse 2s ease-in-out infinite;
    }
  }

  :global(:root[data-eco="true"]) .animated {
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
