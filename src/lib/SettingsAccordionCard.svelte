<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon, { type IconName } from "./Icon.svelte";

  export type AccordionTone =
    | "indigo"
    | "violet"
    | "blue"
    | "amber"
    | "cyan"
    | "emerald"
    | "rose"
    | "slate";

  let {
    id,
    searchKey,
    searchNotes = "",
    title,
    subtitle = "",
    icon,
    tone = "indigo",
    pill = "",
    pillActive = false,
    open = false,
    embedded = false,
    hidden = false,
    ontoggle,
    actions,
    children,
  }: {
    id: string;
    searchKey: string;
    searchNotes?: string;
    title: string;
    subtitle?: string;
    icon: IconName;
    tone?: AccordionTone;
    pill?: string;
    pillActive?: boolean;
    open: boolean;
    embedded?: boolean;
    hidden?: boolean;
    ontoggle: () => void;
    actions?: Snippet;
    children: Snippet;
  } = $props();

  let triggerEl = $state<HTMLButtonElement | undefined>();
  let panelEl = $state<HTMLDivElement | undefined>();

  const triggerId = $derived(`acc-trig-${id}`);
  const panelId = $derived(`acc-panel-${id}`);

  // Accessibility: if focus is inside a section being collapsed, return focus to its trigger
  // before `inert` hides the body from the focus order.
  $effect.pre(() => {
    if (
      !open &&
      panelEl &&
      typeof document !== "undefined" &&
      document.activeElement instanceof Node &&
      panelEl.contains(document.activeElement)
    ) {
      triggerEl?.focus({ preventScroll: true });
    }
  });
  function handleHeadClick(event: MouseEvent) {
    const target = event.target instanceof Element ? event.target : null;
    // Let action buttons and the native trigger button handle their own clicks
    // without double-toggling; clicks anywhere else on the header toggle directly.
    if (target?.closest(".acc-actions, .acc-trigger")) return;
    ontoggle();
  }
</script>

<div class="stage-section" {hidden}>
  <div
    class="card-group acc-card"
    class:acc-open={open}
    class:acc-embedded={embedded}
    data-search-key={searchKey}
    data-search-notes={searchNotes || undefined}
  >
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="acc-head" data-skip-hold-desc="true" onclick={handleHeadClick}>
      <span class="acc-ico cat-badge md tone-{tone}" aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <div class="acc-copy">
        <h3 class="group-title acc-heading">
          <button
            bind:this={triggerEl}
            id={triggerId}
            type="button"
            class="acc-trigger"
            data-skip-hold-desc="true"
            aria-expanded={open}
            aria-controls={panelId}
            onclick={ontoggle}
          >
            {title}
          </button>
        </h3>
        {#if subtitle}
          <span class="acc-sub">{subtitle}</span>
        {/if}
      </div>
      {#if pill}
        <span class="acc-pill" class:on={pillActive}>{pill}</span>
      {/if}
      {#if actions}
        <div class="acc-actions">
          {@render actions()}
        </div>
      {/if}
      <span class="acc-chevron" class:open aria-hidden="true">
        <Icon name="chevron-down" size={14} />
      </span>
    </div>

    <div
      bind:this={panelEl}
      id={panelId}
      role="region"
      aria-labelledby={triggerId}
      class="smooth-collapse acc-collapse"
      class:open
      inert={!open}
    >
      <div class="smooth-collapse-inner acc-inner">
        {@render children()}
      </div>
    </div>
  </div>
</div>

<style>
  .stage-section[hidden] { display: none; }

  .stage-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .card-group {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    border-radius: var(--radius-md, 14px);
    background: var(--bg-raised);
    border: 1px solid var(--border);
    box-shadow: none;
    overflow: hidden;
  }

  .acc-card {
    position: relative;
    transition:
      border-color calc(180ms * var(--anim-speed-scale, 1)) ease,
      box-shadow calc(180ms * var(--anim-speed-scale, 1)) ease;
  }

  .acc-card.acc-open {
    border-color: color-mix(in srgb, var(--accent) 22%, var(--border));
  }

  .acc-card.acc-open::before {
    content: "";
    position: absolute;
    inset: 0 12px auto 12px;
    height: 1px;
    background: linear-gradient(
      90deg,
      transparent,
      color-mix(in srgb, var(--accent) 32%, rgb(255 255 255 / 26%)),
      transparent
    );
    pointer-events: none;
    z-index: 1;
  }

  :global(:root[data-theme="light"]) .acc-card.acc-open::before {
    background: linear-gradient(
      90deg,
      transparent,
      color-mix(in srgb, var(--accent) 26%, rgb(15 23 42 / 10%)),
      transparent
    );
  }

  .cat-badge {
    width: 28px;
    height: 28px;
    border-radius: 9px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    background: var(--cat-slate-bg, rgb(148 163 184 / 15%));
    color: var(--cat-slate-fg, #cbd5e1);
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .cat-badge.tone-blue { background: var(--cat-blue-bg); color: var(--cat-blue-fg); }
  .cat-badge.tone-indigo { background: var(--cat-indigo-bg); color: var(--cat-indigo-fg); }
  .cat-badge.tone-violet { background: var(--cat-violet-bg); color: var(--cat-violet-fg); }
  .cat-badge.tone-cyan { background: var(--cat-cyan-bg); color: var(--cat-cyan-fg); }
  .cat-badge.tone-emerald { background: var(--cat-emerald-bg); color: var(--cat-emerald-fg); }
  .cat-badge.tone-amber { background: var(--cat-amber-bg); color: var(--cat-amber-fg); }
  .cat-badge.tone-rose { background: var(--cat-rose-bg); color: var(--cat-rose-fg); }
  .cat-badge.tone-slate { background: var(--cat-slate-bg); color: var(--cat-slate-fg); }

  .acc-head {
    position: relative;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    min-width: 0;
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) ease;
  }

  .acc-head:hover {
    background: rgb(255 255 255 / 4%);
  }

  :global(:root[data-theme="light"]) .acc-head:hover {
    background: rgb(15 23 42 / 3.5%);
  }

  .acc-head:hover .cat-badge {
    transform: scale(1.06);
  }

  .acc-heading {
    margin: 0;
    padding: 0;
    display: flex;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
    text-transform: none;
    line-height: 1.25;
  }

  .acc-trigger {
    min-width: 0;
    overflow-wrap: anywhere;
    appearance: none;
    padding: 0;
    margin: 0;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    letter-spacing: inherit;
    line-height: inherit;
    text-align: left;
    cursor: pointer;
  }

  .acc-trigger::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
  }

  .acc-trigger:focus-visible {
    outline: none;
  }

  .acc-head:has(.acc-trigger:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .acc-ico {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .acc-copy {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .acc-sub {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.3;
    overflow-wrap: anywhere;
    pointer-events: none;
  }

  .acc-pill {
    flex: 0 1 auto;
    min-width: 0;
    max-width: min(44%, 24em);
    overflow-wrap: anywhere;
    line-height: 1.25;
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: 12px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
    background: rgb(255 255 255 / 6%);
    border: 1px solid rgb(255 255 255 / 10%);
    pointer-events: none;
  }

  .acc-pill.on {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  }

  :global(:root[data-theme="light"]) .acc-pill {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .acc-pill.on {
    background: color-mix(in srgb, var(--accent) 13%, transparent);
    border-color: color-mix(in srgb, var(--accent) 32%, transparent);
  }

  .acc-chevron {
    flex: none;
    width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 11%);
    background: rgb(255 255 255 / 4.5%);
    color: var(--text-dim);
    pointer-events: none;
    transition:
      transform calc(210ms * var(--anim-speed-scale, 1)) cubic-bezier(0.34, 1.56, 0.64, 1),
      background-color calc(140ms * var(--anim-speed-scale, 1)) ease,
      color calc(140ms * var(--anim-speed-scale, 1)) ease;
  }

  .acc-head:hover .acc-chevron {
    background: rgb(255 255 255 / 11%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .acc-chevron {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 11%);
  }

  :global(:root[data-theme="light"]) .acc-head:hover .acc-chevron {
    background: rgb(15 23 42 / 10%);
  }

  .acc-chevron.open {
    transform: rotate(180deg);
    color: var(--accent);
  }

  .acc-actions {
    position: relative;
    z-index: 1;
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  @container settings-stage (max-width: 36em) {
    .acc-head {
      display: grid;
      grid-template-columns: 28px minmax(0, 1fr) 26px;
      row-gap: 6px;
    }
    .acc-ico { grid-area: 1 / 1; }
    .acc-copy { grid-area: 1 / 2; }
    .acc-chevron { grid-area: 1 / 3; }
    .acc-pill,
    .acc-actions {
      grid-column: 2 / -1;
      justify-self: start;
      max-width: 100%;
      flex-wrap: wrap;
    }
  }

  .acc-collapse {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    overflow: hidden;
    visibility: hidden;
    border-top: 1px solid transparent;
    contain: layout style paint;
    transition:
      grid-template-rows calc(200ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      opacity calc(160ms * var(--anim-speed-scale, 1)) ease,
      border-top-color calc(160ms * var(--anim-speed-scale, 1)) ease,
      visibility 0s linear calc(200ms * var(--anim-speed-scale, 1));
  }

  .acc-collapse:not(.open) .acc-inner {
    content-visibility: hidden;
  }

  .acc-collapse.open {
    grid-template-rows: 1fr;
    opacity: 1;
    visibility: visible;
    border-top-color: rgb(255 255 255 / 8%);
    contain: layout style;
    transition:
      grid-template-rows calc(200ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      opacity calc(160ms * var(--anim-speed-scale, 1)) ease,
      border-top-color calc(160ms * var(--anim-speed-scale, 1)) ease,
      visibility 0s linear 0s;
  }

  :global(:root[data-theme="light"]) .acc-collapse.open {
    border-top-color: rgb(15 23 42 / 8%);
  }

  .acc-inner {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .acc-inner > :global(* + *) {
    border-top: 1px solid rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .acc-inner > :global(* + *) {
    border-top-color: rgb(15 23 42 / 8%);
  }

  .acc-embedded .acc-collapse {
    border-top: 0;
  }

  .acc-embedded .acc-inner {
    padding: 8px 10px 10px;
    gap: 10px;
  }

  .acc-embedded .acc-collapse:not(.open) .acc-inner {
    padding-block: 0;
  }

  .acc-embedded .acc-inner > :global(* + *) {
    border-top: 0;
  }

  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .acc-card,
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .acc-collapse,
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .acc-chevron,
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .acc-head,
  :global(:root:is([data-reduced-motion="true"], [data-motion="reduced"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .cat-badge {
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .acc-collapse,
    .acc-chevron,
    .acc-head,
    .cat-badge {
      transition: none !important;
    }
  }
</style>
