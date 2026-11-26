<script lang="ts">
  import { onMount } from "svelte";
  import {
    applyVisualSettings,
    saveSettings,
    settings,
    type Atmosphere,
    type GlassTier,
  } from "./settings.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import Icon from "./Icon.svelte";

  let { onclose }: { onclose: () => void } = $props();

  let box = $state<HTMLDivElement>();
  let stageEl = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;

  // Draggable preview positions (percentage-free pixel coordinates clamped inside preview stage).
  let capPos = $state({ x: 24, y: 54 });
  let orbPos = $state({ x: 242, y: 56 });
  let activeDrag = $state<{
    target: "capsule" | "orb";
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    maxX: number;
    maxY: number;
  } | null>(null);

  const TIERS: { id: GlassTier; title: string; desc: string }[] = [
    {
      id: "realistic",
      title: "Реалистичный",
      desc: "Физическое преломление Снелла, призматическая дисперсия и 3D-блик граней.",
    },
    {
      id: "natural",
      title: "Естественный",
      desc: "Жидкое стекло iOS 27 с двухъядерным рассеиванием и мягким рельефом.",
    },
    {
      id: "soft",
      title: "Мягкий",
      desc: "Плотное сатиновое стекло без линзового искажения для максимальной читаемости.",
    },
  ];

  const ATMOSPHERES: { id: Atmosphere; label: string }[] = [
    { id: "classic", label: "Классика" },
    { id: "aurora", label: "Аврора" },
    { id: "amber", label: "Янтарь" },
  ];

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === box || !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  function commitVisual() {
    applyVisualSettings();
    saveSettings();
  }

  function toggleHighQuality() {
    settings.highQuality = !settings.highQuality;
    commitVisual();
  }

  function setTier(tier: GlassTier) {
    settings.glassTier = tier;
    commitVisual();
  }

  function toggleTouchGlow() {
    settings.touchGlow = !settings.touchGlow;
    commitVisual();
  }

  function setAtmosphere(atmosphere: Atmosphere) {
    settings.atmosphere = atmosphere;
    commitVisual();
  }

  function startDrag(target: "capsule" | "orb", event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const node = event.currentTarget as HTMLElement;
    const stageW = stageEl?.clientWidth ?? 360;
    const stageH = stageEl?.clientHeight ?? 148;
    const maxX = Math.max(8, stageW - node.offsetWidth - 8);
    const maxY = Math.max(8, stageH - node.offsetHeight - 8);
    const current = target === "capsule" ? capPos : orbPos;
    activeDrag = {
      target,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: current.x,
      origY: current.y,
      maxX,
      maxY,
    };
  }

  function moveDrag(event: PointerEvent) {
    if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
    const nextX = Math.max(
      8,
      Math.min(activeDrag.maxX, activeDrag.origX + (event.clientX - activeDrag.startX)),
    );
    const nextY = Math.max(
      8,
      Math.min(activeDrag.maxY, activeDrag.origY + (event.clientY - activeDrag.startY)),
    );
    if (activeDrag.target === "capsule") {
      capPos = { x: nextX, y: nextY };
    } else {
      orbPos = { x: nextX, y: nextY };
    }
  }

  function endDrag(event: PointerEvent) {
    if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
    activeDrag = null;
  }
</script>

<svelte:window
  onkeydowncapture={onkeydown}
  onpointermove={moveDrag}
  onpointerup={endDrag}
  onpointercancel={endDrag}
/>

<div class="backdrop" onclick={onclose} role="presentation"></div>
<div
  class="modal glass-panel texture-modal"
  role="dialog"
  aria-modal="true"
  aria-label="Визуальная текстура"
  tabindex="-1"
  bind:this={box}
  use:floatingWindow={{ key: "visual-texture", minWidth: 420, minHeight: 340 }}
  use:liquidGlass={{ radius: 22, tier: "panel" }}
>
  <header class="modal-head">
    <h2>Визуальная текстура</h2>
    <button
      type="button"
      class="close-btn"
      onclick={onclose}
      aria-label="Закрыть"
      use:squish={{ dragPull: true, scale: 0.94 }}
    >
      <Icon name="close" size={16} />
    </button>
  </header>

  <div class="row-card">
    <div class="row-copy">
      <span class="row-title">Высококачественные текстуры</span>
      <span class="row-note">
        Размытие в реальном времени, линзы и световые контуры. Повышает нагрузку на GPU и RAM.
      </span>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={settings.highQuality}
      aria-label="Высококачественные текстуры"
      class="os-switch"
      class:on={settings.highQuality}
      onclick={toggleHighQuality}
      use:squish={{ dragPull: true, scale: 0.94 }}
    ></button>
  </div>

  <div class="preview-stage" data-atm={settings.atmosphere} bind:this={stageEl}>
    <svg class="wave-bg" viewBox="0 0 380 148" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="vt-wave-a" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="var(--wave-a1)" stop-opacity="0.82" />
          <stop offset="52%" stop-color="var(--wave-a2)" stop-opacity="0.68" />
          <stop offset="100%" stop-color="var(--wave-a3)" stop-opacity="0.84" />
        </linearGradient>
        <linearGradient id="vt-wave-b" x1="100%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="var(--wave-b1)" stop-opacity="0.62" />
          <stop offset="100%" stop-color="var(--wave-b2)" stop-opacity="0.72" />
        </linearGradient>
      </defs>
      <path
        d="M-10,110 C60,40 130,138 210,72 C280,15 335,98 395,46 L395,158 L-10,158 Z"
        fill="url(#vt-wave-a)"
      />
      <path
        d="M-10,76 C75,126 145,28 235,88 C305,134 345,42 395,86 L395,158 L-10,158 Z"
        fill="url(#vt-wave-b)"
        opacity="0.72"
      />
    </svg>
    <span class="preview-hint">Перетащите кристаллы</span>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="drag-anchor"
      style:transform="translate3d({capPos.x}px, {capPos.y}px, 0)"
      onpointerdown={(e) => startDrag("capsule", e)}
      onpointermove={moveDrag}
      onpointerup={endDrag}
      onpointercancel={endDrag}
    >
      <div
        class="crystal-capsule glass-surface"
        data-glow-active={activeDrag?.target === "capsule" ? "true" : undefined}
        use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
        use:squish={{ scale: 0.96 }}
      >
        <Icon name="heart" size={16} strokeWidth={1.8} />
        <Icon name="edit" size={16} />
        <Icon name="search" size={16} />
      </div>
    </div>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="drag-anchor"
      style:transform="translate3d({orbPos.x}px, {orbPos.y}px, 0)"
      onpointerdown={(e) => startDrag("orb", e)}
      onpointermove={moveDrag}
      onpointerup={endDrag}
      onpointercancel={endDrag}
    >
      <div
        class="crystal-orb glass-surface"
        data-glow-active={activeDrag?.target === "orb" ? "true" : undefined}
        use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }}
        use:squish={{ scale: 0.94 }}
      >
        <Icon name="send" size={17} />
      </div>
    </div>
  </div>

  <div class="tier-list" class:dimmed={!settings.highQuality} role="radiogroup" aria-label="Режим стекла">
    {#each TIERS as tier (tier.id)}
      <button
        type="button"
        role="radio"
        aria-checked={settings.glassTier === tier.id}
        disabled={!settings.highQuality}
        class="tier-row"
        class:selected={settings.glassTier === tier.id}
        onclick={() => setTier(tier.id)}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <span class="os-radio" class:active={settings.glassTier === tier.id} aria-hidden="true"></span>
        <span class="tier-copy">
          <span class="row-title">{tier.title}</span>
          <span class="row-note">{tier.desc}</span>
        </span>
      </button>
    {/each}
  </div>

  <div class="row-card" class:dimmed={!settings.highQuality}>
    <div class="row-copy">
      <span class="row-title">Подсветка при наведении</span>
      <span class="row-note">Световой блик по краю стеклянных элементов под курсором.</span>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={settings.touchGlow}
      aria-label="Подсветка при наведении"
      disabled={!settings.highQuality}
      class="os-switch"
      class:on={settings.touchGlow}
      onclick={toggleTouchGlow}
      use:squish={{ dragPull: true, scale: 0.94 }}
    ></button>
  </div>

  <div class="atm-block">
    <span class="atm-label">Атмосфера фона</span>
    <div class="atm-group" role="radiogroup" aria-label="Атмосфера фона">
      {#each ATMOSPHERES as atm (atm.id)}
        <button
          type="button"
          role="radio"
          aria-checked={settings.atmosphere === atm.id}
          class="atm-pill"
          class:on={settings.atmosphere === atm.id}
          onclick={() => setAtmosphere(atm.id)}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          {atm.label}
        </button>
      {/each}
    </div>
  </div>

  <div class="actions">
    <button
      type="button"
      class="ghost"
      onclick={onclose}
      use:squish={{ dragPull: true, scale: 0.94 }}
    >Закрыть</button>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim);
  }

  .texture-modal {
    position: fixed;
    inset: 50% auto auto 50%;
    z-index: calc(var(--z-modal, 50) + 1);
    width: min(440px, calc(100% - 24px));
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    transform: translate(-50%, -50%);
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 18px;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: var(--radius-pill, 9999px);
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }

  .close-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .texture-modal button:not(.close-btn):not(.chip):not(.pill):not(.os-switch) {
    border-radius: var(--radius-control, 12px);
  }

  .row-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 12px;
    border-radius: 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
  }

  .row-copy,
  .tier-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    text-align: left;
  }

  .row-title {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .row-note {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.35;
  }

  .preview-stage {
    position: relative;
    height: 148px;
    flex-shrink: 0;
    border-radius: 18px;
    overflow: hidden;
    border: 1px solid var(--contour-edge);
    --wave-a1: #ff8e36;
    --wave-a2: #e0568a;
    --wave-a3: #7c5cff;
    --wave-b1: #ffba6b;
    --wave-b2: #a855f7;
    background:
      radial-gradient(240px 120px at 18% 24%, rgb(255 148 66 / 44%), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, rgb(138 92 246 / 46%), transparent 72%),
      linear-gradient(135deg, #21152c 0%, #12182b 55%, #23152a 100%);
    user-select: none;
  }

  .preview-stage[data-atm="classic"] {
    --wave-a1: #4f9be8;
    --wave-a2: #3875c4;
    --wave-a3: #2a5396;
    --wave-b1: #7dc4ff;
    --wave-b2: #4172b8;
    background:
      radial-gradient(220px 120px at 20% 25%, rgb(94 165 232 / 38%), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(58 122 204 / 36%), transparent 72%),
      linear-gradient(135deg, #0f1c2e 0%, #0d1624 100%);
  }

  .preview-stage[data-atm="aurora"] {
    --wave-a1: #3898ff;
    --wave-a2: #24d0bc;
    --wave-a3: #8b5cf6;
    --wave-b1: #60d6ff;
    --wave-b2: #6366f1;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(56 152 255 / 48%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(32 206 184 / 42%), transparent 72%),
      linear-gradient(135deg, #101b30 0%, #181430 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage {
    background:
      radial-gradient(240px 120px at 18% 24%, rgb(255 186 122 / 65%), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, rgb(196 164 252 / 60%), transparent 72%),
      linear-gradient(135deg, #fde8d6 0%, #f5e6fa 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="classic"] {
    background:
      radial-gradient(220px 120px at 20% 25%, rgb(156 206 252 / 72%), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(164 232 212 / 64%), transparent 72%),
      linear-gradient(135deg, #d7e9fb 0%, #dcf1e4 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="aurora"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(146 204 255 / 72%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(144 236 220 / 68%), transparent 72%),
      linear-gradient(135deg, #dfeeff 0%, #e4e2fc 100%);
  }

  .wave-bg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }

  .preview-hint {
    position: absolute;
    top: 10px;
    left: 12px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    opacity: 0.78;
    pointer-events: none;
  }

  .drag-anchor {
    position: absolute;
    left: 0;
    top: 0;
    cursor: grab;
    touch-action: none;
    user-select: none;
  }

  .drag-anchor:active {
    cursor: grabbing;
  }

  .crystal-capsule,
  .crystal-orb {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text);
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    user-select: none;
  }

  .dimmed {
    opacity: 0.52;
  }

  .crystal-capsule {
    gap: 14px;
    height: 44px;
    padding: 0 18px;
    border-radius: 22px;
  }

  .crystal-orb {
    width: 44px;
    height: 44px;
    border-radius: 50%;
  }

  .tier-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .tier-row {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 10px 12px;
    border-radius: 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 72%, rgb(10 14 22 / 64%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .tier-row:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 8%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 78%, rgb(16 21 30 / 70%));
    border-color: rgb(255 255 255 / 18%);
  }

  .tier-row.selected {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 12%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 20%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .atm-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .atm-label {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .atm-group {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .atm-pill {
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .atm-pill:hover:not(.on) {
    border-color: rgb(255 255 255 / 18%);
  }

  .atm-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 24%, rgb(18 23 34 / 80%));
    border-color: color-mix(in srgb, var(--accent) 54%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .row-card,
  :global(:root[data-theme="light"]) .tier-row {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .tier-row:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 94%) 0%, rgb(244 247 252 / 84%) 100%);
    border-color: rgb(15 23 42 / 18%);
  }

  :global(:root[data-theme="light"]) .atm-pill {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .tier-row.selected,
  :global(:root[data-theme="light"]) .atm-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 2px 8px color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--text);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
