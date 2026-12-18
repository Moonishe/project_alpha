<script module lang="ts">
  export { ICON_PATHS, type IconName } from "./iconPaths";
  export type IconTone = "auto" | "accent" | "muted" | "danger" | "solid";

  type HellasAssets = {
    paths: typeof import("./hellasIconPaths");
    attachMotion: typeof import("./hellasIconMotion").attachHellasMotion;
  };
  let cachedHellasAssets: HellasAssets | undefined;
  let pendingHellasAssets: Promise<HellasAssets | undefined> | undefined;

  function loadHellasAssets(): Promise<HellasAssets | undefined> {
    if (cachedHellasAssets) return Promise.resolve(cachedHellasAssets);
    return pendingHellasAssets ??= Promise.all([
      import("./hellasIconPaths"),
      import("./hellasIconMotion"),
    ]).then(([paths, motion]) => {
      cachedHellasAssets = { paths, attachMotion: motion.attachHellasMotion };
      return cachedHellasAssets;
    }).catch((error) => {
      pendingHellasAssets = undefined;
      console.error("[icons] Could not load Hellas", error);
      return undefined;
    });
  }
</script>

<script lang="ts">
  import { ALPHA_MOTION_PARTS, ICON_FILLED_PATHS, ICON_PATHS, type IconName } from "./iconPaths";
  import { ALPHA_SMALL_ICONS } from "./alphaSmallIconPaths";
  import { iconMetrics } from "./iconMetrics";
  import { attachAlphaMotion } from "./alphaIconMotion";
  import "./alphaIconMotion.css";
  import { settings } from "./settings.svelte";
  import { packIconUrl, type IconPack } from "./iconPacks";

  let {
    name,
    size = 18,
    strokeWidth,
    filled = false,
    animate = true,
    tone = "auto",
    pack,
    class: className = "",
  }: {
    name: IconName;
    size?: number;
    strokeWidth?: number;
    filled?: boolean;
    animate?: boolean;
    tone?: IconTone;
    pack?: IconPack;
    class?: string;
  } = $props();

  const activePack = $derived(pack ?? settings.iconPack);
  const metrics = $derived(iconMetrics(size, strokeWidth));
  const displaySize = $derived(metrics.size);
  const opticalStroke = $derived(metrics.strokeWidth);
  const paintId = $props.id();
  const isHellas = $derived(activePack === "hellas");
  let hellas = $state.raw<HellasAssets | undefined>(cachedHellasAssets);

  $effect(() => {
    if (!isHellas || hellas) return;
    if (cachedHellasAssets) {
      hellas = cachedHellasAssets;
      return;
    }
    let current = true;
    void loadHellasAssets().then((assets) => {
      if (current) hellas = assets;
    });
    return () => { current = false; };
  });

  const motionGlyph = $derived(isHellas && hellas && animate ? name : undefined);
  const alphaMotionGlyph = $derived(!isHellas && animate ? name : undefined);
  const small = $derived(isHellas
    ? displaySize <= 14 ? hellas?.paths.HELLAS_SMALL_ICONS[name] : undefined
    : activePack === "default" && displaySize <= 16 ? ALPHA_SMALL_ICONS[name] : undefined);
  const articulated = $derived(isHellas && animate && !small && !filled ? hellas?.paths.HELLAS_MOTION_PARTS[name] : undefined);
  const alphaPart = $derived(activePack === "default" && animate && !small && !filled ? ALPHA_MOTION_PARTS[name] : undefined);
  const d = $derived(small?.path ?? (isHellas ? hellas?.paths.HELLAS_ICON_PATHS[name] : ICON_PATHS[name]));
  const detail = $derived(small ? small.detail : isHellas ? hellas?.paths.HELLAS_FILLED_PATHS[name] : ICON_FILLED_PATHS[name]);
  const customUrl = $derived(packIconUrl(activePack, name));
  const useSvgGradient = $derived(
    tone !== "solid" && tone !== "muted" && tone !== "danger" && settings.iconTint !== "mono",
  );
</script>

{#if customUrl}
  <span
    class="ox-icon ox-icon-pack ox-tone-{tone} {className}"
    class:loading={animate && name === "loading-ring"}
    class:pixel-grid={activePack === "upixel" && displaySize >= 18}
    data-icon-pack={activePack}
    data-alpha-motion={alphaMotionGlyph}
    {@attach alphaMotionGlyph ? (node: HTMLSpanElement) => attachAlphaMotion(node, name) : undefined}
    style:--ox-icon-url="url('{customUrl}')"
    style:width="{displaySize}px"
    style:height="{displaySize}px"
    aria-hidden="true"
  ></span>
{:else}
  <svg
    class="ox-icon ox-icon-svg ox-tone-{tone} {className}"
    class:loading={animate && name === "loading-ring"}
    data-icon-pack={activePack}
    data-icon-master={small ? "small" : "regular"}
    data-alpha-motion={alphaMotionGlyph}
    data-hellas-motion={motionGlyph}
    {@attach motionGlyph ? (node: SVGSVGElement) => hellas?.attachMotion(node, name) : undefined}
    {@attach alphaMotionGlyph ? (node: SVGSVGElement) => attachAlphaMotion(node, name) : undefined}
    style:--ox-gradient-ref={useSvgGradient ? 'url("#' + paintId + '") currentColor' : undefined}
    viewBox="0 0 24 24"
    width={displaySize}
    height={displaySize}
    fill={filled ? "color-mix(in srgb, currentColor 20%, transparent)" : "none"}
    stroke="currentColor"
    stroke-width={opticalStroke}
    stroke-linecap={isHellas ? "square" : "round"}
    stroke-linejoin="round"
    shape-rendering="geometricPrecision"
    aria-hidden="true"
  >
    {#if useSvgGradient}
      <linearGradient id={paintId} color-interpolation="sRGB" gradientUnits="userSpaceOnUse" x1="2" y1="0" x2="22" y2="24">
        <stop class="glass-light" offset="0" stop-color="currentColor" />
        <stop class="glass-center" offset=".47" stop-color="currentColor" />
        <stop class="glass-shade" offset="1" stop-color="currentColor" />
      </linearGradient>
    {/if}
    {#snippet contour(path: string, moving: boolean)}
      {#if articulated && moving}
        <g
          class="hellas-part-interactive"
          style:--part-origin={articulated.origin ?? "12px 12px"}
        >
          <path
            d={path}
            class="hellas-part"
            data-motion={articulated.motion}
          />
        </g>
      {:else}
        <path d={path} />
      {/if}
    {/snippet}

    {#snippet artwork()}
      {#if articulated}
        {@render contour(articulated.body, articulated.moving === "body")}
        {@render contour(articulated.partD ?? articulated.part, articulated.moving !== "body")}
      {:else if alphaPart}
        <path d={alphaPart.body} />
        <g class="alpha-part" style:transform-origin={alphaPart.origin ?? "12px 12px"}><path d={alphaPart.part} /></g>
      {:else if d}
        <path d={d} />
      {/if}
      {#if detail}
        {#if isHellas && animate}
          <g class="hellas-detail-interactive">
            <path d={detail} class="hellas-detail ox-detail" fill="currentColor" stroke="none" />
          </g>
        {:else}
          <path d={detail} class="ox-detail" fill="currentColor" stroke="none" />
        {/if}
      {/if}
    {/snippet}

    {#if motionGlyph}
      <g class="hellas-interactive">
        {#key name}
          <g class="hellas-motion" data-glyph={name}>{@render artwork()}</g>
        {/key}
      </g>
    {:else if alphaMotionGlyph}
      <g class="alpha-motion">{@render artwork()}</g>
    {:else}
      {@render artwork()}
    {/if}
  </svg>
{/if}

<style>
  .ox-icon {
    display: block;
    flex: none;
    pointer-events: none;
    --ox-tint-depth: 28%;
    --ox-peak: var(
      --icon-gradient-start,
      color-mix(in srgb, currentColor, var(--icon-dark-highlight, #e7eefb) var(--ox-tint-depth))
    );
    --ox-shade: var(
      --icon-gradient-end,
      color-mix(in srgb, currentColor, var(--accent, #9bc8ff) var(--ox-tint-depth))
    );
    --ox-mid: color-mix(in srgb, var(--ox-peak), var(--ox-shade) 45%);
    transition: opacity 140ms ease;
  }

  .ox-icon.loading { animation: icon-loading 850ms linear infinite; }

  @keyframes icon-loading {
    33.333% { transform: rotate(120deg); }
    66.667% { transform: rotate(240deg); }
    to { transform: rotate(360deg); }
  }

  .ox-icon-svg[data-icon-pack="hellas"] {
    overflow: visible;
    --glyph-time: calc(var(--glyph-duration, 270ms) * var(--anim-speed-scale, 1));
    --glyph-spring: cubic-bezier(.2, .8, .25, 1.12);
  }

  .hellas-interactive,
  .hellas-motion,
  .hellas-part-interactive,
  .hellas-part,
  .hellas-detail-interactive,
  .hellas-detail {
    transform-box: view-box;
  }

  .hellas-interactive,
  .hellas-motion {
    transform-origin: var(--glyph-origin, 50% 50%);
  }

  .hellas-part-interactive,
  .hellas-part {
    transform-origin: var(--part-origin, 12px 12px);
  }

  .hellas-detail-interactive,
  .hellas-detail {
    transform-origin: 12px 12px;
  }

  .hellas-interactive {
    --whole-state: none;
    --part-state: none;
    --detail-state: none;
    transform: var(--whole-state);
    transition: transform var(--glyph-time) var(--glyph-spring) var(--interaction-delay, 0ms);
  }

  .hellas-part-interactive {
    transform: var(--part-state);
    transition: transform var(--glyph-time) var(--glyph-spring) var(--interaction-delay, 0ms);
  }

  .hellas-detail-interactive {
    transform: var(--detail-state);
    transition: transform var(--glyph-time) var(--glyph-spring) var(--interaction-delay, 0ms);
  }

  .hellas-motion {
    animation: hellas-reveal var(--glyph-time) ease-out var(--glyph-delay, 0ms) backwards;
  }

  .hellas-part {
    animation: hellas-part-reveal var(--glyph-time) ease-out var(--glyph-delay, 0ms) backwards;
  }

  .hellas-detail {
    animation: hellas-detail-reveal var(--glyph-time) ease-out var(--glyph-delay, 0ms) backwards;
  }

  .ox-icon-svg:global([data-hellas-skip-entry]) :is(.hellas-motion, .hellas-part, .hellas-detail) {
    animation: none;
  }

  @keyframes hellas-reveal {
    from { opacity: var(--glyph-opacity, .76); transform: var(--glyph-enter, scale(.94)); }
    43% { opacity: 1; transform: var(--glyph-accent, none); }
    76% { opacity: 1; transform: var(--glyph-settle, none); }
    to { opacity: 1; transform: none; }
  }

  @keyframes hellas-part-reveal {
    from { transform: var(--part-enter, none); }
    65% { transform: var(--part-selected, none); }
    to { transform: none; }
  }

  @keyframes hellas-detail-reveal {
    from { opacity: .65; transform: var(--detail-enter, scale(.94)); }
    65% { opacity: 1; transform: var(--detail-selected, none); }
    to { opacity: 1; transform: none; }
  }

  /* Parent-driven choreography: selected < hover/focus < press (SVG retains pointer-events:none). */
  :global(
    :where(
      button,
      a,
      [role="tab"],
      [role="radio"],
      [role="menuitem"],
      .icon-pack-card,
      .pack-card,
      .crystal-capsule,
      .crystal-orb,
      label.pref-row,
      .drawer-nav-item
    ):is(
      [aria-pressed="true"],
      [aria-selected="true"],
      [aria-checked="true"],
      [aria-expanded="true"],
      [aria-current="page"],
      .on,
      .active
    ):not(:disabled, [aria-disabled="true"])
  ) .hellas-interactive {
    --whole-state: var(--glyph-selected, none);
    --part-state: var(--part-selected, none);
    --detail-state: var(--detail-selected, none);
  }

  :global(
    :where(
      button,
      a,
      [role="tab"],
      [role="radio"],
      [role="menuitem"],
      .icon-pack-card,
      .pack-card,
      .crystal-capsule,
      .crystal-orb,
      label.pref-row,
      .drawer-nav-item
    ):focus-visible:not(:disabled, [aria-disabled="true"])
  ) .hellas-interactive {
    --whole-state: var(--glyph-hover, none);
    --part-state: var(--part-hover, none);
    --detail-state: var(--detail-hover, none);
  }

  @media (hover: hover) and (pointer: fine) {
    :global(
      :where(
        button,
        a,
        [role="tab"],
        [role="radio"],
        [role="menuitem"],
        .icon-pack-card,
        .pack-card,
        .crystal-capsule,
        .crystal-orb,
        label.pref-row,
        .drawer-nav-item
      ):hover:not(:disabled, [aria-disabled="true"])
    ) .hellas-interactive {
      --whole-state: var(--glyph-hover, none);
      --part-state: var(--part-hover, none);
      --detail-state: var(--detail-hover, none);
    }
  }

  :global(
    :where(
      button,
      a,
      [role="tab"],
      [role="radio"],
      [role="menuitem"],
      .icon-pack-card,
      .pack-card,
      .crystal-capsule,
      .crystal-orb,
      label.pref-row,
      .drawer-nav-item
    ):active:not(:disabled, [aria-disabled="true"], :root[data-press-style="off"] *)
  ) .hellas-interactive {
    --whole-state: var(--glyph-press, none);
    --part-state: var(--part-press, none);
    --detail-state: var(--detail-press, none);
    transition-delay: 0ms;
  }

  :global(
    :where(
      button,
      a,
      [role="tab"],
      [role="radio"],
      [role="menuitem"],
      .icon-pack-card,
      .pack-card,
      .crystal-capsule,
      .crystal-orb,
      label.pref-row,
      .drawer-nav-item
    ):active:not(:disabled, [aria-disabled="true"], :root[data-press-style="off"] *)
  ) :is(.hellas-part-interactive, .hellas-detail-interactive) {
    transition-delay: 0ms;
  }

  :global(
    :root:is(
      [data-eco="true"],
      [data-bg-idle="true"],
      [data-hq="false"],
      [data-reduced-motion="true"]
    )
  ) .ox-icon.loading {
    animation: none !important;
  }

  /* Keep one-shot animation names mounted so waking the window does not
     restart every visible glyph. The spinner has its own infinite timeline. */
  :global(
    :root:is(
      [data-eco="true"],
      [data-bg-idle="true"],
      [data-hq="false"],
      [data-reduced-motion="true"]
    )
  ) :is(
    .hellas-interactive,
    .hellas-motion,
    .hellas-part-interactive,
    .hellas-part,
    .hellas-detail-interactive,
    .hellas-detail
  ) {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition: none !important;
    transform: none !important;
    opacity: 1;
  }

  .ox-icon-pack {
    display: block;
    background-color: currentColor;
    background-image: linear-gradient(140deg in srgb, var(--ox-peak) 0%, var(--ox-mid) 47%, var(--ox-shade) 100%);
    background-size: 100% 100%;
    background-position: center;
    transition: opacity 140ms ease;
    -webkit-mask-image: var(--ox-icon-url);
    mask-image: var(--ox-icon-url);
    -webkit-mask-size: contain;
    mask-size: contain;
    -webkit-mask-repeat: no-repeat;
    mask-repeat: no-repeat;
    -webkit-mask-position: center;
    mask-position: center;
  }

  /* Below the native 18px grid nearest-neighbour sampling drops entire strokes. */
  .ox-icon-pack.pixel-grid { image-rendering: pixelated; }

  /* At 2× even the smallest 11px buttons have room for all 18 source pixels. */
  @media (min-resolution: 2dppx) {
    .ox-icon-pack:where([data-icon-pack="upixel"]) { image-rendering: pixelated; }
  }

  .ox-icon-pack:where([data-icon-pack="upixel"]) {
    filter: var(--icon-pixel-shadow, none);
  }


  .ox-icon-svg {
    --ox-paint: var(--ox-gradient-ref, currentColor);
    stroke: var(--ox-paint);
  }

  .ox-detail { fill: var(--ox-paint, currentColor); }

  .glass-light { stop-color: var(--ox-peak); transition: none; }
  .glass-center { stop-color: var(--ox-mid); transition: none; }
  .glass-shade { stop-color: var(--ox-shade); transition: none; }

  :global(:root[data-theme="light"]) .ox-icon {
    --icon-dark-highlight: #536884;
    --ox-tint-depth: 24%;
  }
  :global(:where([data-icon-tint="accent"])) .ox-icon { --ox-tint-depth: 49%; }
  :global(:root[data-theme="light"][data-icon-tint="accent"]) .ox-icon { --ox-tint-depth: 34%; }

  .ox-icon.ox-tone-accent { color: var(--accent); }

  .ox-icon.ox-tone-muted {
    color: var(--text-dim);
  }

  .ox-icon.ox-tone-danger { color: var(--danger); }
  .ox-icon.ox-tone-solid { color: inherit; }

  .ox-icon:where(.ox-tone-muted, .ox-tone-danger, .ox-tone-solid) {
    --ox-paint: currentColor;
    background-image: none;
    filter: none;
  }

  :global(:where([data-icon-tint="mono"])) .ox-icon {
    --ox-paint: currentColor;
    background-image: none;
    filter: none;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.ox-icon, .glass-light, .glass-center, .glass-shade) {
    transition: none;
  }

  :global([data-eco="true"]) .ox-icon,
  :global([data-bg-idle="true"]) .ox-icon,
  :global([data-hq="false"]) .ox-icon {
    filter: none !important;
  }

  :global(:root[data-reduced-motion="true"]) .ox-icon {
    filter: none !important;
    transition: none;
  }

  @media (forced-colors: active) {
    /* Focus and hover accents can disappear against the system button face. */
    .ox-icon {
      color: inherit !important;
    }
    .ox-icon-svg {
      --ox-paint: currentColor !important;
    }
    .ox-icon-pack {
      /* Windows otherwise paints the masked background the same as its panel. */
      forced-color-adjust: preserve-parent-color;
      background: currentColor;
      filter: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    :is(.glass-light, .glass-center, .glass-shade) { transition: none; }

    .ox-icon {
      filter: none !important;
      transition: none;
    }

    .ox-icon.loading { animation: none !important; }

    :is(
      .hellas-interactive,
      .hellas-motion,
      .hellas-part-interactive,
      .hellas-part,
      .hellas-detail-interactive,
      .hellas-detail
    ) {
      animation-duration: 0s !important;
      animation-delay: 0s !important;
      transition: none !important;
      transform: none !important;
      opacity: 1;
    }
  }
</style>
