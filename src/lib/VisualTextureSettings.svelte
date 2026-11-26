<script lang="ts">
  import { onMount } from "svelte";
  import {
    ATMOSPHERE_OPTIONS,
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
      desc: "Выраженный объёмный блик по краям",
    },
    {
      id: "natural",
      title: "Естественный",
      desc: "Полупрозрачное стекло с мягким размытием",
    },
    {
      id: "soft",
      title: "Мягкий",
      desc: "Плотное матовое стекло без искажения",
    },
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
  class="modal glass-panel-static texture-modal"
  role="dialog"
  aria-modal="true"
  aria-label="Визуальная текстура"
  tabindex="-1"
  bind:this={box}
  use:floatingWindow={{ key: "visual-texture", minWidth: 420, minHeight: 340 }}
>
  <header class="modal-head">
    <h2>Визуальная текстура</h2>
    <button
      type="button"
      class="sheet-close-btn"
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

  <div class="atm-block">
    <span class="atm-label">Атмосфера фона</span>
    <div class="atm-group" role="radiogroup" aria-label="Атмосфера фона">
      {#each ATMOSPHERE_OPTIONS as atm (atm.id)}
        <button
          type="button"
          role="radio"
          aria-checked={settings.atmosphere === atm.id}
          class="atm-pill"
          class:on={settings.atmosphere === atm.id}
          onclick={() => setAtmosphere(atm.id)}
          use:squish={{ dragPull: true, scale: 0.94 }}
        >
          <span class="atm-swatch" style:background={atm.swatch} aria-hidden="true"></span>
          <span>{atm.label}</span>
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
    gap: 12px;
    padding: 16px 20px;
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

  .row-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px;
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

  .preview-stage[data-atm="glacier"] {
    --wave-a1: #4aa9ff;
    --wave-a2: #38bdf8;
    --wave-a3: #1d4ed8;
    --wave-b1: #93c5fd;
    --wave-b2: #0284c7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(74 169 255 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(56 210 245 / 34%), transparent 72%),
      linear-gradient(135deg, #071320 0%, #0d253d 100%);
  }

  .preview-stage[data-atm="emerald"] {
    --wave-a1: #34d399;
    --wave-a2: #14b8a6;
    --wave-a3: #059669;
    --wave-b1: #6ee7b7;
    --wave-b2: #0d9488;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(52 211 153 / 40%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(20 184 166 / 34%), transparent 72%),
      linear-gradient(135deg, #061813 0%, #0c2c23 100%);
  }

  .preview-stage[data-atm="amethyst"] {
    --wave-a1: #a78bfa;
    --wave-a2: #60a5fa;
    --wave-a3: #7c3aed;
    --wave-b1: #c4b5fd;
    --wave-b2: #6366f1;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 139 250 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(96 165 250 / 38%), transparent 72%),
      linear-gradient(135deg, #0e0b1f 0%, #1d1538 100%);
  }

  .preview-stage[data-atm="rose"] {
    --wave-a1: #f47296;
    --wave-a2: #e879f9;
    --wave-a3: #be185d;
    --wave-b1: #fda4af;
    --wave-b2: #a855f7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(244 114 150 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(192 132 252 / 36%), transparent 72%),
      linear-gradient(135deg, #190b16 0%, #2b1224 100%);
  }

  .preview-stage[data-atm="graphite"] {
    --wave-a1: #94a3b8;
    --wave-a2: #64748b;
    --wave-a3: #475569;
    --wave-b1: #cbd5e1;
    --wave-b2: #334155;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(182 194 207 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(120 136 154 / 22%), transparent 72%),
      linear-gradient(135deg, #0d1015 0%, #171c24 100%);
  }

  .preview-stage[data-atm="amber"] {
    --wave-a1: #f59e0b;
    --wave-a2: #d97706;
    --wave-a3: #92400e;
    --wave-b1: #fcd34d;
    --wave-b2: #b45309;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(245 158 11 / 42%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(217 119 6 / 34%), transparent 72%),
      linear-gradient(135deg, #211408 0%, #120b05 100%);
  }

  .preview-stage[data-atm="fog"] {
    --wave-a1: #cbd5e1;
    --wave-a2: #94a3b8;
    --wave-a3: #475569;
    --wave-b1: #e2e8f0;
    --wave-b2: #64748b;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(238 241 246 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 26%), transparent 72%),
      linear-gradient(155deg, #131820 0%, #0a0d13 100%);
  }

  .preview-stage[data-atm="apricot"] {
    --wave-a1: #ffb380;
    --wave-a2: #ee7d52;
    --wave-a3: #b05244;
    --wave-b1: #ffe3cc;
    --wave-b2: #d96b43;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(255 227 204 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(238 125 82 / 38%), transparent 72%),
      linear-gradient(155deg, #1c110e 0%, #0d0807 100%);
  }

  .preview-stage[data-atm="moss"] {
    --wave-a1: #a3b18a;
    --wave-a2: #5f7a52;
    --wave-a3: #3a5a40;
    --wave-b1: #ccd5ae;
    --wave-b2: #4a6b4e;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(227 233 214 / 20%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(95 122 82 / 40%), transparent 72%),
      linear-gradient(155deg, #0d150e 0%, #070c08 100%);
  }

  .preview-stage[data-atm="dusk"] {
    --wave-a1: #8d99ae;
    --wave-a2: #68729c;
    --wave-a3: #383c60;
    --wave-b1: #b8c0d4;
    --wave-b2: #4a4e7a;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(141 153 174 / 34%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(104 114 156 / 34%), transparent 72%),
      linear-gradient(155deg, #23253a 0%, #121422 100%);
  }

  .preview-stage[data-atm="accent"] {
    --wave-a1: var(--stage-accent, var(--accent));
    --wave-a2: color-mix(in srgb, var(--stage-accent, var(--accent)) 72%, #38bdf8 28%);
    --wave-a3: color-mix(in srgb, var(--stage-accent, var(--accent)) 65%, #8b5cf6 35%);
    --wave-b1: color-mix(in srgb, var(--stage-accent, var(--accent)) 76%, #ffffff 24%);
    --wave-b2: color-mix(in srgb, var(--stage-accent, var(--accent)) 60%, #1e293b 40%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent, var(--accent)) 42%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent, var(--accent)) 20%, #0d1420) 0%, #0b1019 100%);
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

  :global(:root[data-theme="light"]) .preview-stage[data-atm="glacier"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(174 216 255 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(182 232 252 / 72%), transparent 72%),
      linear-gradient(135deg, #eef6ff 0%, #ddeeff 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="emerald"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 243 208 / 76%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(153 246 228 / 70%), transparent 72%),
      linear-gradient(135deg, #ecfdf5 0%, #daf5ea 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="amethyst"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(221 214 254 / 80%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(191 219 254 / 74%), transparent 72%),
      linear-gradient(135deg, #f4f1ff 0%, #eae3ff 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="rose"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(254 205 211 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(243 216 254 / 72%), transparent 72%),
      linear-gradient(135deg, #fff1f6 0%, #fde3ec 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="graphite"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(218 225 234 / 76%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(208 217 228 / 70%), transparent 72%),
      linear-gradient(135deg, #f2f4f7 0%, #e6eaf0 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="amber"] {
    --wave-a1: #f59e0b;
    --wave-a2: #fbbf24;
    --wave-a3: #d97706;
    --wave-b1: #fde68a;
    --wave-b2: #f59e0b;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(253 224 140 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(251 191 36 / 54%), transparent 72%),
      linear-gradient(135deg, #fff8eb 0%, #fce8c8 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="fog"] {
    --wave-a1: #cbd5e1;
    --wave-a2: #a9b4c6;
    --wave-a3: #7a8aa4;
    --wave-b1: #eef1f6;
    --wave-b2: #94a3b8;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(247 249 252 / 86%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 58%), transparent 72%),
      linear-gradient(150deg, #eef1f6 0%, #c2ccd9 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="apricot"] {
    --wave-a1: #f5a680;
    --wave-a2: #ee7d52;
    --wave-a3: #d96b43;
    --wave-b1: #ffe3cc;
    --wave-b2: #f4a27d;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(255 227 204 / 86%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(238 125 82 / 50%), transparent 72%),
      linear-gradient(150deg, #fff1e5 0%, #f9d1b8 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="moss"] {
    --wave-a1: #b5c79f;
    --wave-a2: #84a070;
    --wave-a3: #5f7a52;
    --wave-b1: #e3e9d6;
    --wave-b2: #769364;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(227 233 214 / 88%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(181 199 159 / 68%), transparent 72%),
      linear-gradient(150deg, #eff3e7 0%, #d2ddc2 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="dusk"] {
    --wave-a1: #a5aebf;
    --wave-a2: #8d99ae;
    --wave-a3: #68729c;
    --wave-b1: #eef1f7;
    --wave-b2: #7c87a3;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(238 241 247 / 82%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(141 153 174 / 52%), transparent 72%),
      linear-gradient(150deg, #eceff5 0%, #cfd6e4 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="accent"] {
    --wave-a1: var(--stage-accent, var(--accent));
    --wave-a2: color-mix(in srgb, var(--stage-accent, var(--accent)) 68%, #60a5fa 32%);
    --wave-a3: color-mix(in srgb, var(--stage-accent, var(--accent)) 62%, #a78bfa 38%);
    --wave-b1: color-mix(in srgb, var(--stage-accent, var(--accent)) 52%, #ffffff 48%);
    --wave-b2: color-mix(in srgb, var(--stage-accent, var(--accent)) 70%, #cbd5e1 30%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent, var(--accent)) 30%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent, var(--accent)) 18%, #f4f8fd) 0%, color-mix(in srgb, var(--stage-accent, var(--accent)) 24%, #e8eff8) 100%);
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
    gap: 12px;
    height: 44px;
    padding: 0 16px;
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
    gap: 8px;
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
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
    gap: 8px;
  }

  .atm-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 8px 12px;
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

  .atm-swatch {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    flex: none;
    box-shadow:
      inset 0 0 0 1px rgb(255 255 255 / 26%),
      0 1px 2px rgb(0 0 0 / 28%);
  }

  :global(:root[data-theme="light"]) .atm-swatch {
    box-shadow:
      inset 0 0 0 1px rgb(15 23 42 / 18%),
      0 1px 2px rgb(15 23 42 / 12%);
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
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

  :global(:root[data-theme="light"]) .atm-pill:hover:not(.on) {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
  }

  :global(:root[data-theme="light"]) .tier-row.selected,
  :global(:root[data-theme="light"]) .atm-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
