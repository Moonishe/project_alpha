<script lang="ts">
  /**
   * Compact Fluid Liquid Glass color picker replacing native OS `<input type="color">` popups.
   *
   * Features a 2D Saturation/Value color field (pointer capture + keyboard arrows),
   * Hue spectrum slider, validated HEX input, and dual dark/light live icon preview tiles
   * calibrated independently via Adaptive Gradient 2.0.
   */
  import { tick, untrack } from "svelte";
  import { overlayAboveDrawerOpen } from "./overlay";
  import { OVERLAYS_HOST_SELECTOR } from "./portal";
  import {
    contrastRatio,
    resolveAdaptiveGradient,
    type GradientPair,
    type Rgb01,
  } from "./adaptiveGradient";
  import { hexToHsv, hexToRgb01, hsvToHex, normalizeHex } from "./colorUtils";
  import Icon from "./Icon.svelte";
  import { ICON_PATHS } from "./iconPaths";
  import { HELLAS_ICON_PATHS } from "./hellasIconPaths";
  import { settings } from "./settings.svelte";

  type PickerPreview =
    | { kind: "solid" }
    | {
        kind: "icon-gradient";
        stops: GradientPair;
        stopIndex: 0 | 1;
      };

  let {
    value,
    label,
    id,
    class: triggerClass = "",
    disabled = false,
    preview = { kind: "solid" } as PickerPreview,
    oninput,
    oncommit,
  }: {
    value: string;
    label: string;
    id?: string;
    class?: string;
    disabled?: boolean;
    preview?: PickerPreview;
    oninput: (hex: string) => void;
    oncommit: (hex: string) => void;
  } = $props();

  const uid = $props.id();
  // Preview the actual vector family, with paint independent of the current tint mode.
  const previewPaths = $derived(settings.iconPack === "hellas" ? HELLAS_ICON_PATHS : ICON_PATHS);
  const DARK_SURFACE_RGB: Rgb01 = [0x15 / 255, 0x1b / 255, 0x26 / 255];
  const LIGHT_SURFACE_RGB: Rgb01 = [0xf4 / 255, 0xf7 / 255, 0xfc / 255];

  let open = $state(false);
  let triggerEl: HTMLButtonElement | null = $state(null);
  let portalEl: HTMLDivElement | null = $state(null);
  let svEl: HTMLDivElement | null = $state(null);

  const initialHex = untrack(() => normalizeHex(value) ?? "#9BC8FF");
  let hsv = $state(hexToHsv(initialHex, 210));
  let hexDraft = $state(initialHex);
  let hexInvalid = $state(false);
  let draggingSv = $state(false);
  let lastValidHex = $state(initialHex);
  let lastEmittedHex = initialHex;
  let lastCommittedHex = initialHex;
  let pendingCommit = false;

  let posX = $state(8);
  let posY = $state(8);
  let panelWidth = $state(280);
  let panelMaxHeight = $state<number | null>(null);

  // Sync external `value` changes only when they didn't originate from our own live drag
  // so RGB rounding never causes thumb drift or drops hue at S=0/V=0.
  $effect(() => {
    const incoming = normalizeHex(value);
    if (!incoming) return;
    if (incoming !== lastEmittedHex) {
      hsv = hexToHsv(incoming, untrack(() => hsv.h));
      hexDraft = incoming;
      hexInvalid = false;
      lastValidHex = incoming;
      lastEmittedHex = incoming;
      lastCommittedHex = incoming;
      pendingCommit = false;
    }
  });

  const currentHex = $derived(normalizeHex(hexDraft) ?? lastValidHex);
  const pureHueHex = $derived(hsvToHex({ h: hsv.h, s: 1, v: 1 }));

  function resolveTile(theme: "dark" | "light") {
    const surface = theme === "dark" ? DARK_SURFACE_RGB : LIGHT_SURFACE_RGB;
    if (preview.kind === "icon-gradient") {
      const pair: GradientPair =
        preview.stopIndex === 0
          ? [currentHex, preview.stops[1]]
          : [preview.stops[0], currentHex];
      const res = resolveAdaptiveGradient({
        source: pair,
        theme,
        tint: "accent",
        backgrounds: [surface],
      });
      return {
        start: res.icon[0],
        end: res.icon[1],
        adapted: res.adjusted,
        contrast: res.minimumContrast,
      };
    }
    const cr = contrastRatio(hexToRgb01(currentHex), surface);
    return {
      start: currentHex,
      end: currentHex,
      adapted: false,
      contrast: cr,
    };
  }

  const darkPreview = $derived(resolveTile("dark"));
  const lightPreview = $derived(resolveTile("light"));

  $effect(() => {
    if (disabled && open) {
      closePopover(false);
    }
  });

  function emitLive(nextHex: string, keepDraft = false) {
    if (disabled) return;
    lastValidHex = nextHex;
    lastEmittedHex = nextHex;
    if (!keepDraft) {
      hexDraft = nextHex;
    }
    hexInvalid = false;
    pendingCommit = true;
    oninput(nextHex);
  }

  function flushCommit() {
    if (!pendingCommit) return;
    const valid = normalizeHex(hexDraft) ?? lastEmittedHex;
    pendingCommit = false;
    if (valid !== lastCommittedHex) {
      lastCommittedHex = valid;
      oncommit(valid);
    }
  }

  function updateFromHsv(nextH: number, nextS: number, nextV: number) {
    hsv = {
      h: Math.min(360, Math.max(0, nextH)),
      s: Math.min(1, Math.max(0, nextS)),
      v: Math.min(1, Math.max(0, nextV)),
    };
    emitLive(hsvToHex(hsv));
  }

  function updateSvFromClient(clientX: number, clientY: number) {
    if (!svEl) return;
    const rect = svEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const s = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const v = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    updateFromHsv(hsv.h, s, v);
  }

  let svRaf: number | null = null;
  let queuedPointer: { x: number; y: number } | null = null;
  let activeSvPointerId: number | null = null;

  function cleanupDrag(pointerId?: number) {
    const releaseId = pointerId ?? activeSvPointerId ?? undefined;
    draggingSv = false;
    activeSvPointerId = null;
    if (svRaf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(svRaf);
      svRaf = null;
    }
    queuedPointer = null;
    if (releaseId !== undefined && svEl?.hasPointerCapture?.(releaseId)) {
      svEl.releasePointerCapture(releaseId);
    }
  }

  function onSvPointerDown(e: PointerEvent) {
    if (disabled || e.button !== 0 || activeSvPointerId !== null) return;
    e.preventDefault();
    activeSvPointerId = e.pointerId;
    draggingSv = true;
    svEl?.focus({ preventScroll: true });
    svEl?.setPointerCapture?.(e.pointerId);
    updateSvFromClient(e.clientX, e.clientY);
  }

  function onSvPointerMove(e: PointerEvent) {
    if (!draggingSv || (activeSvPointerId !== null && e.pointerId !== activeSvPointerId)) return;
    queuedPointer = { x: e.clientX, y: e.clientY };
    if (svRaf === null && typeof requestAnimationFrame === "function") {
      svRaf = requestAnimationFrame(() => {
        svRaf = null;
        if (queuedPointer) {
          const p = queuedPointer;
          queuedPointer = null;
          updateSvFromClient(p.x, p.y);
        }
      });
    } else if (typeof requestAnimationFrame !== "function") {
      updateSvFromClient(e.clientX, e.clientY);
    }
  }

  function onSvPointerUp(e: PointerEvent) {
    if (!draggingSv || (activeSvPointerId !== null && e.pointerId !== activeSvPointerId)) return;
    updateSvFromClient(e.clientX, e.clientY);
    cleanupDrag(e.pointerId);
    flushCommit();
  }

  function onSvKeyDown(e: KeyboardEvent) {
    if (disabled || e.target !== e.currentTarget) return;
    const step = e.shiftKey ? 0.1 : 0.01;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      updateFromHsv(hsv.h, hsv.s + step, hsv.v);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      updateFromHsv(hsv.h, hsv.s - step, hsv.v);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      updateFromHsv(hsv.h, hsv.s, hsv.v + step);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      updateFromHsv(hsv.h, hsv.s, hsv.v - step);
    }
  }

  function onHexInput(raw: string) {
    hexDraft = raw;
    const norm = normalizeHex(raw);
    if (norm) {
      hexInvalid = false;
      hsv = hexToHsv(norm, hsv.h);
      // Preserve raw text while typing (e.g. typing 6-digit hex passes through 3-digit prefix).
      emitLive(norm, true);
    } else {
      hexInvalid = true;
    }
  }

  function onHexBlur() {
    const norm = normalizeHex(hexDraft);
    hexDraft = norm ?? lastValidHex;
    hexInvalid = false;
    flushCommit();
  }

  function reposition() {
    if (!open || !triggerEl || !portalEl) return;
    const vv = window.visualViewport;
    const visLeft = vv?.offsetLeft ?? 0;
    const visTop = vv?.offsetTop ?? 0;
    const visWidth = vv?.width ?? document.documentElement.clientWidth;
    const visHeight = vv?.height ?? document.documentElement.clientHeight;
    const margin = 8;
    const gap = 8;

    const w = Math.min(280, Math.max(0, visWidth - margin * 2));
    panelWidth = w;
    const tRect = triggerEl.getBoundingClientRect();
    const pRect = portalEl.getBoundingClientRect();
    const measuredHeight = pRect.height || 310;

    const x = Math.min(
      visLeft + visWidth - w - margin,
      Math.max(visLeft + margin, tRect.left),
    );

    const spaceBelow = Math.max(0, Math.floor(visTop + visHeight - tRect.bottom - gap - margin));
    const spaceAbove = Math.max(0, Math.floor(tRect.top - visTop - gap - margin));
    const viewportAvailH = Math.max(0, Math.floor(visHeight - margin * 2));

    // Always bind max-height to the chosen side's available room (falling back to full
    // visible viewport height when neither side has usable room) so ResizeObserver never oscillates.
    const placeBelow = spaceBelow >= measuredHeight || spaceBelow >= spaceAbove;
    const sideSpace = placeBelow ? spaceBelow : spaceAbove;
    const maxH = sideSpace >= 80 ? Math.min(viewportAvailH, sideSpace) : viewportAvailH;
    const effectiveHeight = Math.min(measuredHeight, maxH);
    const rawY =
      sideSpace >= 80
        ? placeBelow
          ? tRect.bottom + gap
          : tRect.top - gap - effectiveHeight
        : visTop + margin;

    posX = Math.round(x);
    posY = Math.round(
      Math.min(
        visTop + visHeight - margin - effectiveHeight,
        Math.max(visTop + margin, rawY),
      ),
    );
    panelMaxHeight = maxH;
  }

  function closePopover(restoreFocus = true) {
    if (!open) return;
    cleanupDrag();
    flushCommit();
    open = false;
    if (restoreFocus && !overlayAboveDrawerOpen(portalEl)) {
      triggerEl?.focus({ preventScroll: true });
    }
  }

  async function toggleOpen() {
    if (disabled) return;
    if (open) {
      closePopover(true);
      return;
    }
    open = true;
    await tick();
    reposition();
    svEl?.focus({ preventScroll: true });
  }

  function portalAction(node: HTMLElement) {
    const host = document.querySelector<HTMLElement>(OVERLAYS_HOST_SELECTOR) ?? document.body;
    host.appendChild(node);
    return {
      destroy() {
        if (node.parentNode === host) {
          host.removeChild(node);
        }
      },
    };
  }

  $effect(() => {
    if (!open) return;
    let raf: number | null = null;
    const scheduleReposition = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        reposition();
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (overlayAboveDrawerOpen(portalEl)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closePopover(true);
      }
    };

    const onPointerDownOutside = (e: PointerEvent) => {
      const path = e.composedPath?.() ?? [];
      if (
        (triggerEl && path.includes(triggerEl)) ||
        (portalEl && path.includes(portalEl))
      ) {
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      const clickedFocusable = Boolean(
        target?.closest(
          'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      );
      closePopover(!clickedFocusable);
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDownOutside, true);
    window.addEventListener("scroll", scheduleReposition, true);
    window.addEventListener("resize", scheduleReposition);
    window.visualViewport?.addEventListener("resize", scheduleReposition);
    window.visualViewport?.addEventListener("scroll", scheduleReposition);

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleReposition) : null;
    if (ro && portalEl) ro.observe(portalEl);

    return () => {
      cleanupDrag();
      if (raf !== null) cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDownOutside, true);
      window.removeEventListener("scroll", scheduleReposition, true);
      window.removeEventListener("resize", scheduleReposition);
      window.visualViewport?.removeEventListener("resize", scheduleReposition);
      window.visualViewport?.removeEventListener("scroll", scheduleReposition);
      ro?.disconnect();
    };
  });
</script>

<button
  bind:this={triggerEl}
  {id}
  type="button"
  class="gcp-trigger {triggerClass}"
  data-testid="glass-color-trigger"
  aria-label={label}
  aria-haspopup="dialog"
  aria-expanded={open}
  aria-controls={open ? `${uid}-popover` : undefined}
  {disabled}
  onclick={toggleOpen}
>
  <span class="gcp-swatch" style:background={currentHex} aria-hidden="true"></span>
</button>

{#if open}
  <div
    bind:this={portalEl}
    use:portalAction
    id="{uid}-popover"
    class="gcp-shell"
    role="dialog"
    aria-modal="false"
    aria-label={label}
    data-testid="glass-color-popover"
    style:width="{panelWidth}px"
    style:transform="translate3d({posX}px, {posY}px, 0)"
  >
    <div
      class="gcp-panel glass-panel"
      style:max-height={panelMaxHeight !== null ? `${panelMaxHeight}px` : undefined}
    >
      <div class="gcp-head">
        <span class="gcp-title">{label}</span>
        <button
          type="button"
          class="gcp-close"
          aria-label="Закрыть палитру"
          onclick={() => closePopover(true)}
        >
          <Icon name="close" size={13} tone="solid" />
        </button>
      </div>

      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <div
        bind:this={svEl}
        class="gcp-sv"
        class:dragging={draggingSv}
        role="group"
        tabindex="0"
        aria-label="Насыщенность и яркость"
        data-testid="glass-color-sv"
        style:--picker-hue={pureHueHex}
        onpointerdown={onSvPointerDown}
        onpointermove={onSvPointerMove}
        onpointerup={onSvPointerUp}
        onpointercancel={onSvPointerUp}
        onlostpointercapture={(e) => {
          if (activeSvPointerId === null || e.pointerId === activeSvPointerId) cleanupDrag(e.pointerId);
        }}
        onkeydown={onSvKeyDown}
        onkeyup={flushCommit}
      >
        <span
          class="gcp-thumb"
          style:left="{(hsv.s * 100).toFixed(2)}%"
          style:top="{((1 - hsv.v) * 100).toFixed(2)}%"
          style:background={currentHex}
          aria-hidden="true"
        ></span>
        <input
          type="range"
          class="gcp-sr-range"
          aria-label="Насыщенность"
          aria-valuetext="{Math.round(hsv.s * 100)}%"
          min="0"
          max="100"
          step="1"
          value={Math.round(hsv.s * 100)}
          oninput={(e) => updateFromHsv(hsv.h, Number(e.currentTarget.value) / 100, hsv.v)}
          onchange={flushCommit}
        />
        <input
          type="range"
          class="gcp-sr-range"
          aria-label="Яркость"
          aria-valuetext="{Math.round(hsv.v * 100)}%"
          min="0"
          max="100"
          step="1"
          value={Math.round(hsv.v * 100)}
          oninput={(e) => updateFromHsv(hsv.h, hsv.s, Number(e.currentTarget.value) / 100)}
          onchange={flushCommit}
        />
      </div>

      <div class="gcp-hue-row">
        <input
          type="range"
          class="gcp-hue"
          aria-label="Оттенок"
          aria-valuetext="{Math.round(hsv.h)}°"
          min="0"
          max="360"
          step="1"
          value={Math.round(hsv.h)}
          oninput={(e) => updateFromHsv(Number(e.currentTarget.value), hsv.s, hsv.v)}
          onchange={flushCommit}
        />
      </div>

      <div class="gcp-hex-row">
        <span class="gcp-hex-dot" style:background={currentHex} aria-hidden="true"></span>
        <label class="gcp-hex-label" for="{uid}-hex">HEX</label>
        <input
          id="{uid}-hex"
          type="text"
          class="gcp-hex-input"
          data-testid="glass-color-hex"
          spellcheck="false"
          autocomplete="off"
          maxlength="9"
          aria-invalid={hexInvalid}
          value={hexDraft}
          oninput={(e) => onHexInput(e.currentTarget.value)}
          onblur={onHexBlur}
          onkeydown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onHexBlur();
            }
          }}
        />
      </div>

      <div class="gcp-previews">
        <div class="gcp-tile dark" data-testid="glass-preview-dark">
          <div class="gcp-tile-icons" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18">
              <defs>
                <linearGradient id="{uid}-prev-dark" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color={darkPreview.start} />
                  <stop offset="100%" stop-color={darkPreview.end} />
                </linearGradient>
              </defs>
              <path
                d={previewPaths.chat}
                fill="none"
                stroke="url(#{uid}-prev-dark)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <svg viewBox="0 0 24 24" width="18" height="18">
              <path
                d={previewPaths.heart}
                fill="none"
                stroke="url(#{uid}-prev-dark)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </div>
          <span class="gcp-tile-meta">
            Тёмный · {darkPreview.adapted ? `Адаптирован · ` : ""}{darkPreview.contrast.toFixed(1)}:1
          </span>
        </div>

        <div class="gcp-tile light" data-testid="glass-preview-light">
          <div class="gcp-tile-icons" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18">
              <defs>
                <linearGradient id="{uid}-prev-light" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stop-color={lightPreview.start} />
                  <stop offset="100%" stop-color={lightPreview.end} />
                </linearGradient>
              </defs>
              <path
                d={previewPaths.chat}
                fill="none"
                stroke="url(#{uid}-prev-light)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <svg viewBox="0 0 24 24" width="18" height="18">
              <path
                d={previewPaths.heart}
                fill="none"
                stroke="url(#{uid}-prev-light)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </div>
          <span class="gcp-tile-meta">
            Светлый · {lightPreview.adapted ? `Адаптирован · ` : ""}{lightPreview.contrast.toFixed(1)}:1
          </span>
        </div>
      </div>
    </div>
  </div>
{/if}

<style>
  .gcp-trigger {
    width: 30px;
    height: 30px;
    padding: 3px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: rgb(255 255 255 / 6%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  :global(:root[data-theme="light"]) .gcp-trigger {
    background: rgb(15 23 42 / 5%);
  }

  .gcp-trigger:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--accent) 45%, var(--contour-edge));
  }

  .gcp-trigger:active:not(:disabled) {
    transform: scale(0.95);
  }

  .gcp-trigger:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .gcp-trigger:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  .gcp-swatch {
    width: 100%;
    height: 100%;
    border-radius: 7px;
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 26%);
  }

  :global(:root[data-theme="light"]) .gcp-swatch {
    box-shadow: inset 0 0 0 1px rgb(15 23 42 / 18%);
  }

  .gcp-shell {
    position: fixed;
    top: 0;
    left: 0;
    z-index: calc(var(--z-menu, 70) + 5);
    pointer-events: auto;
  }

  .gcp-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px;
    border-radius: 18px;
    overflow-y: auto;
    animation: gcp-in var(--glass-picker-duration, 160ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .gcp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .gcp-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gcp-close {
    width: 24px;
    height: 24px;
    border-radius: 8px;
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--text-dim);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
  }

  .gcp-close:hover {
    color: var(--text);
    background: rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .gcp-close:hover {
    background: rgb(15 23 42 / 7%);
  }

  .gcp-sv {
    position: relative;
    flex: 0 0 136px;
    width: 100%;
    height: 136px;
    border-radius: 12px;
    cursor: crosshair;
    touch-action: none;
    user-select: none;
    background:
      linear-gradient(to top, #000000, transparent),
      linear-gradient(to right, #ffffff, transparent),
      var(--picker-hue, #3b82f6);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 16%);
  }

  .gcp-sv:focus-visible,
  .gcp-sv:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .gcp-thumb {
    position: absolute;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    border: 2px solid #ffffff;
    box-shadow: 0 1px 4px rgb(0 0 0 / 55%), 0 0 0 1px rgb(0 0 0 / 28%);
    transform: translate(-50%, -50%);
    pointer-events: none;
    transition: left var(--glass-picker-duration, 90ms) ease, top var(--glass-picker-duration, 90ms) ease;
  }

  .gcp-sv.dragging .gcp-thumb {
    transition: none;
  }

  .gcp-sr-range {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    border: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }

  .gcp-hue-row {
    display: flex;
    align-items: center;
  }

  .gcp-hue {
    /* A wider hit target around the spectrum. Keep endpoints under the thumb centre. */
    --spectrum: linear-gradient(90deg, red 8px, yellow, lime, cyan, blue, magenta, red calc(100% - 8px));
    width: 100%;
    min-width: 0;
    height: 26px;
    padding: 0;
    margin: 0;
    border: 0;
    border-radius: 999px;
    appearance: none;
    -webkit-appearance: none;
    cursor: pointer;
    touch-action: pan-y;
    background: transparent;
    direction: ltr;
  }

  .gcp-hue::-webkit-slider-runnable-track {
    height: 12px;
    border-radius: 999px;
    background: var(--spectrum);
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 18%);
    forced-color-adjust: none;
  }

  .gcp-hue::-moz-range-track {
    height: 12px;
    border-radius: 999px;
    background: var(--spectrum);
    box-shadow: inset 0 0 0 1px rgb(0 0 0 / 18%);
    forced-color-adjust: none;
  }

  .gcp-hue::-moz-range-thumb {
    box-sizing: border-box;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    border: 2px solid rgb(15 23 42 / 65%);
    box-shadow: 0 1px 4px rgb(0 0 0 / 40%);
  }

  .gcp-hue::-webkit-slider-thumb {
    box-sizing: border-box;
    margin-top: -2px;
    appearance: none;
    -webkit-appearance: none;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    border: 2px solid rgb(15 23 42 / 65%);
    box-shadow: 0 1px 4px rgb(0 0 0 / 40%);
  }

  .gcp-hex-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
  }

  .gcp-hex-dot {
    width: 16px;
    height: 16px;
    border-radius: 5px;
    flex: none;
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 22%);
  }

  .gcp-hex-label {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--text-dim);
  }

  .gcp-hex-input {
    flex: 1;
    min-width: 0;
    border: none;
    background: transparent;
    color: var(--text);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    text-transform: uppercase;
    outline: none;
  }

  .gcp-hex-input[aria-invalid="true"] {
    color: var(--danger);
  }

  .gcp-previews {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .gcp-tile {
    padding: 8px;
    border-radius: 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 5px;
    border: 1px solid var(--contour-edge);
  }

  .gcp-tile.dark {
    background: #151b26;
    color: #cbd5e1;
  }

  .gcp-tile.light {
    background: #f4f7fc;
    color: #334155;
    border-color: rgb(15 23 42 / 14%);
  }

  .gcp-tile-icons {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .gcp-tile-meta {
    font-size: 10.5px;
    line-height: 1.25;
    text-align: center;
  }

  @keyframes gcp-in {
    from {
      opacity: 0;
      transform: translateY(4px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-theme="light"]) .gcp-hue,
  :global(:root[data-theme="light"]) .gcp-hex-dot {
    box-shadow: inset 0 0 0 1px rgb(15 23 42 / 18%);
  }

  .gcp-hue:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  :global(:root[data-reduced-motion="true"]) .gcp-panel,
  :global(:root[data-eco="true"]) .gcp-panel {
    animation: none !important;
  }

  :global(:root[data-reduced-motion="true"]) .gcp-thumb,
  :global(:root[data-eco="true"]) .gcp-thumb {
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .gcp-panel {
      animation: none !important;
    }
    .gcp-thumb {
      transition: none !important;
    }
  }
</style>
