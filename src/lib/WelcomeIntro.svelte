<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import { desktopIconAsset } from "./desktopAppearance";
  import type { IconPack } from "./iconPacks";
  import { iconTheme, type Theme } from "./theme";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { subscribeMotionPolicy } from "./liquidGlass/motionPolicy";
  import {
    GREEK_GREETING,
    getCurrentLocalGreeting,
    initSystemLocale,
    resolveGreetingForLocales,
    systemLocales,
    type Greeting,
  } from "./welcomeGreeting";
  import { markWelcomeSeen, readAnimDurationScale, resolveWelcomeMode, type WelcomeRunMode } from "./welcome";
  import {
    ALPHA_LIGHT_PATH_D,
    ALPHA_PATH_D,
    HERO_ICON_SIZE,
    centeredHeroBox,
    computeLensTransform,
    createWelcomePhysics,
    measureLogoSlot,
    stepWelcomePhysics,
    type RectBox,
  } from "./welcomeMotion";

  export type WelcomeFinishReason =
    | "completed"
    | "skip"
    | "network"
    | "reduced-motion"
    | "resize"
    | "hidden"
    | "asset-changed"
    | "unmount";

  let {
    pack = "default",
    replay = false,
    onreveal,
    onopenNetwork,
    onfinish,
  }: {
    pack?: IconPack;
    replay?: boolean;
    onreveal?: () => void;
    onopenNetwork?: () => void;
    onfinish: (reason: WelcomeFinishReason) => void;
  } = $props();

  // Freeze icon artwork at mount so a late theme/pack change never flickers mid-flight;
  // instead, an explicit change cancels the intro cleanly via the effect below.
  const frozenPack: IconPack = untrack(() => pack);
  const frozenVariant: Theme = untrack(() => $iconTheme);
  const packAsset = desktopIconAsset(frozenPack, frozenVariant);
  const isDefaultAlpha = frozenPack === "default";
  const glyphPathD = frozenVariant === "light" ? ALPHA_LIGHT_PATH_D : ALPHA_PATH_D;

  let rootEl = $state<HTMLDivElement>();
  let backdropEl = $state<HTMLDivElement>();
  let meniscusEl = $state<HTMLDivElement>();
  let flightEl = $state<HTMLDivElement>();
  let deformEl = $state<HTMLDivElement>();
  let rgbEl = $state<HTMLDivElement>();
  let shellEl = $state<HTMLDivElement>();
  let svgEl = $state<SVGSVGElement>();
  let finalImgEl = $state<HTMLImageElement>();
  let sheenEl = $state<SVGGElement>();
  let glyphEl = $state<SVGGElement>();
  let customImgEl = $state<HTMLImageElement>();
  let cometEl = $state<HTMLDivElement>();
  let causticEl = $state<HTMLDivElement>();
  let greetingStageEl = $state<HTMLDivElement>();
  let greetingAuraEl = $state<HTMLDivElement>();
  let capsuleBgEl = $state<HTMLDivElement>();
  let capsuleRimEl = $state<HTMLDivElement>();
  let capsuleGlintEl = $state<HTMLDivElement>();
  let ghostGreekEl = $state<HTMLSpanElement>();
  let ghostLocalEl = $state<HTMLSpanElement>();
  let textGreekEl = $state<HTMLSpanElement>();
  let textLocalEl = $state<HTMLSpanElement>();
  let greekMeasureEl = $state<HTMLSpanElement>();
  let localMeasureEl = $state<HTMLSpanElement>();
  let textStackEl = $state<HTMLDivElement>();
  let lensClipEl = $state<HTMLDivElement>();
  let lensWaveEl = $state<HTMLDivElement>();
  let dewTopEl = $state<HTMLDivElement>();
  let dewBotEl = $state<HTMLDivElement>();
  let wordmarkEl = $state<HTMLDivElement>();
  let controlsEl = $state<HTMLDivElement>();
  let skipBtnEl = $state<HTMLButtonElement>();

  let runMode = $state<WelcomeRunMode>("full");
  let fadeLeaving = $state(false);
  let fadeShowLocal = $state(false);
  let backdropInteractive = $state(true);
  let localGreeting = $state<Greeting>(getCurrentLocalGreeting());
  let localeFrozen = false;

  let greekPillW = 248;
  let localPillW = 228;
  let capsuleBaseW = 248;

  let finished = false;
  let revealEmitted = false;
  let rafId = 0;
  let fadeTimer: ReturnType<typeof setTimeout> | null = null;
  let hiddenSlotEl: HTMLElement | null = null;
  let unsubscribeMotion: (() => void) | null = null;
  let unsubscribeLocales: (() => void) | null = null;
  let inertedSiblings: HTMLElement[] = [];
  let invokerEl: HTMLElement | null = null;
  const PRIORITY_OVERLAY_SELECTOR =
    ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";

  function lockBlockingBackground() {
    if (!rootEl?.parentElement) return;
    for (const child of Array.from(rootEl.parentElement.children)) {
      if (
        child !== rootEl &&
        child instanceof HTMLElement &&
        !child.inert &&
        !child.matches(PRIORITY_OVERLAY_SELECTOR) &&
        !child.querySelector(PRIORITY_OVERLAY_SELECTOR)
      ) {
        child.inert = true;
        inertedSiblings.push(child);
      }
    }
  }

  function releaseBlockingBackground() {
    for (const el of inertedSiblings) {
      el.inert = false;
    }
    inertedSiblings = [];
  }

  function revealHiddenSlot() {
    if (hiddenSlotEl) {
      delete hiddenSlotEl.dataset.welcomeLogoHidden;
      hiddenSlotEl = null;
    }
  }

  function emitRevealOnce() {
    if (revealEmitted) return;
    revealEmitted = true;
    backdropInteractive = false;
    releaseBlockingBackground();
    onreveal?.();
  }

  function finish(reason: WelcomeFinishReason) {
    if (finished) return;
    finished = true;
    backdropInteractive = false;
    releaseBlockingBackground();
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (fadeTimer !== null) {
      clearTimeout(fadeTimer);
      fadeTimer = null;
    }
    unsubscribeMotion?.();
    unsubscribeMotion = null;
    if (unsubscribeLocales) {
      unsubscribeLocales();
      unsubscribeLocales = null;
    }
    revealHiddenSlot();
    emitRevealOnce();
    const restoreTarget = invokerEl;
    invokerEl = null;
    if (
      reason !== "network" &&
      reason !== "unmount" &&
      restoreTarget?.isConnected &&
      !restoreTarget.closest("[inert]") &&
      !document.querySelector(PRIORITY_OVERLAY_SELECTOR)
    ) {
      const active = document.activeElement;
      if (!active || active === document.body || rootEl?.contains(active)) {
        restoreTarget.focus({ preventScroll: true });
      }
    }
    // Technical unmount does not prove the user actually saw or dismissed the intro.
    if (!replay && reason !== "unmount") markWelcomeSeen();
    onfinish(reason);
  }

  // Cancel cleanly without mid-air asset swap if icon pack or resolved icon theme changes.
  $effect(() => {
    const livePack = pack;
    const liveVariant = $iconTheme;
    if (livePack !== frozenPack || liveVariant !== frozenVariant) {
      finish("asset-changed");
    }
  });

  function applyDomFrame(
    s: ReturnType<typeof createWelcomePhysics>,
    from: RectBox,
  ) {
    if (backdropEl) {
      backdropEl.style.opacity = s.backdropOpacity.toFixed(4);
    }
    if (meniscusEl) {
      const mcx = from.left + from.width * 0.5;
      const mcy = from.top + from.height * 0.5;
      meniscusEl.style.opacity = s.meniscusOpacity.toFixed(4);
      meniscusEl.style.transform = `translate3d(${mcx.toFixed(1)}px, ${mcy.toFixed(1)}px, 0) translate(-50%, -50%) scale(${s.meniscusSx.toFixed(4)}, ${s.meniscusSy.toFixed(4)})`;
    }
    if (flightEl) {
      const scaleToBase = s.flightSize / HERO_ICON_SIZE;
      flightEl.style.opacity = s.overlayOpacity.toFixed(4);
      flightEl.style.transform = `translate3d(${s.flightX.toFixed(2)}px, ${s.flightY.toFixed(2)}px, 0) scale(${scaleToBase.toFixed(5)})`;
    }
    if (deformEl) {
      const totalScale = s.shellScale * s.iconBreathScale * s.dockScale;
      const deg = (s.deformAngle * 180) / Math.PI;
      const hasStretch = Math.abs(s.deformSx - 1) > 0.0004;
      const stretchPart = hasStretch
        ? `rotate(${deg.toFixed(2)}deg) scale(${s.deformSx.toFixed(4)}, ${s.deformSy.toFixed(4)}) rotate(${(-deg).toFixed(2)}deg) `
        : "";
      const tiltPart = Math.abs(s.tiltDeg) > 0.02 ? `rotate(${s.tiltDeg.toFixed(2)}deg) ` : "";
      deformEl.style.transform = `${stretchPart}${tiltPart}scale(${totalScale.toFixed(4)})`;
    }
    if (shellEl) {
      shellEl.style.opacity = s.shellOpacity.toFixed(4);
    }
    if (svgEl) {
      svgEl.style.opacity = (1 - s.finalAssetOpacity).toFixed(4);
    }
    if (finalImgEl) {
      finalImgEl.style.opacity = s.finalAssetOpacity.toFixed(4);
    }
    if (rgbEl) {
      rgbEl.style.opacity = s.rgbOpacity.toFixed(4);
    }
    if (sheenEl) {
      sheenEl.style.opacity = s.sheenOpacity.toFixed(4);
    }
    if (glyphEl) {
      glyphEl.style.opacity = s.glyphOpacity.toFixed(4);
      glyphEl.style.transform = `scale(${s.glyphScale.toFixed(4)})`;
    }
    if (customImgEl) {
      customImgEl.style.opacity = s.glyphOpacity.toFixed(4);
      customImgEl.style.transform = `scale(${s.glyphScale.toFixed(4)})`;
    }
    if (cometEl) {
      if (s.cometOpacity > 0.004) {
        const px = (s.cometX / 64) * HERO_ICON_SIZE;
        const py = (s.cometY / 64) * HERO_ICON_SIZE;
        cometEl.style.opacity = s.cometOpacity.toFixed(4);
        cometEl.style.transform = `translate3d(${px.toFixed(2)}px, ${py.toFixed(2)}px, 0) translate(-50%, -50%)`;
      } else {
        cometEl.style.opacity = "0";
      }
    }
    if (causticEl) {
      if (s.causticOpacity > 0.004) {
        const shiftPx = s.causticProgress * HERO_ICON_SIZE;
        causticEl.style.opacity = s.causticOpacity.toFixed(4);
        causticEl.style.transform = `translate3d(${shiftPx.toFixed(1)}px, 0, 0) skewX(-22deg)`;
      } else {
        causticEl.style.opacity = "0";
      }
    }

    const stageGap = Math.min(26, Math.max(14, Math.round(from.height * 0.22)));
    const stageTop = from.top + from.height + stageGap;
    const targetW = Math.max(168, greekPillW + (localPillW - greekPillW) * s.capsuleWidthT);
    const pillScaleX = Math.max(0.62, Math.min(1.28, targetW / Math.max(168, capsuleBaseW)));
    const pillScaleY = s.capsuleSquishY;
    const isMorphing = s.greetingPhase === "morph" && s.morphIntensity > 0.002;
    const isRtlTarget = localGreeting.dir === "rtl";
    // Match the tilted refraction lens wave angle (`skewX(±14deg)`) so text splits cleanly along the filament.
    const sweepDeg = isRtlTarget ? 256 : 104;

    if (greetingStageEl) {
      greetingStageEl.style.top = `${stageTop.toFixed(1)}px`;
      greetingStageEl.dataset.phase = s.greetingPhase;
    }
    if (greetingAuraEl) {
      const auraOpacity = s.capsuleOpacity * (0.34 + 0.66 * s.morphIntensity);
      const auraScaleX = pillScaleX * (1 + 0.14 * s.morphIntensity);
      const auraScaleY = 1 + 0.22 * s.morphIntensity;
      greetingAuraEl.style.opacity = auraOpacity.toFixed(4);
      greetingAuraEl.style.transform = `translate3d(-50%, -50%, 0) scale3d(${auraScaleX.toFixed(4)}, ${auraScaleY.toFixed(4)}, 1)`;
    }
    if (capsuleBgEl) {
      capsuleBgEl.style.opacity = s.capsuleOpacity.toFixed(4);
      capsuleBgEl.style.transform = `translate3d(-50%, -50%, 0) scale3d(${pillScaleX.toFixed(4)}, ${pillScaleY.toFixed(4)}, 1)`;
    }
    if (capsuleRimEl) {
      capsuleRimEl.style.opacity = s.capsuleRimGlow.toFixed(4);
    }
    if (capsuleGlintEl) {
      if (s.settleGlintOpacity > 0.004) {
        const dirSign = isRtlTarget ? -1 : 1;
        const shiftPx = dirSign * s.settleGlintProgress * (capsuleBaseW * 0.62);
        capsuleGlintEl.style.opacity = s.settleGlintOpacity.toFixed(4);
        capsuleGlintEl.style.transform = `translate3d(${shiftPx.toFixed(1)}px, 0, 0) skewX(-24deg)`;
      } else {
        capsuleGlintEl.style.opacity = "0";
      }
    }

    // Primary text layers stay `filter: none` always; clear transform & mask when resting for sharp DirectWrite text.
    if (textGreekEl) {
      textGreekEl.style.opacity = s.greekOpacity.toFixed(4);
      if (isMorphing) {
        const edge = Math.round(s.lensProgress * 100);
        // Tight non-overlapping cutoff right inside the luminous lens core (eliminates double-exposed glyphs).
        const fadeStart = edge - 2;
        const fadeEnd = edge + 11;
        const mask = `linear-gradient(${sweepDeg}deg, transparent ${fadeStart}%, #000 ${fadeEnd}%)`;
        if (textGreekEl.style.maskImage !== mask) {
          textGreekEl.style.maskImage = mask;
          textGreekEl.style.webkitMaskImage = mask;
        }
        const driftX = (isRtlTarget ? 1 : -1) * s.morphProgress * 3.5;
        const scale = 1 - s.morphProgress * 0.018;
        textGreekEl.style.transform = `translate3d(${driftX.toFixed(2)}px, ${s.greekLiftPx.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      } else {
        if (textGreekEl.style.maskImage !== "none") {
          textGreekEl.style.maskImage = "none";
          textGreekEl.style.webkitMaskImage = "none";
        }
        const settled =
          s.greetingPhase === "greek" &&
          s.greekOpacity >= 0.998 &&
          Math.abs(s.greekScale - 1) < 0.0012 &&
          Math.abs(s.greekLiftPx) < 0.08;
        textGreekEl.style.transform = settled
          ? "none"
          : `translate3d(0, ${s.greekLiftPx.toFixed(2)}px, 0) scale(${s.greekScale.toFixed(4)})`;
      }
    }
    if (textLocalEl) {
      textLocalEl.style.opacity = s.localOpacity.toFixed(4);
      if (isMorphing) {
        const edge = Math.round(s.lensProgress * 100);
        const showEnd = edge - 11;
        const showStart = edge + 2;
        const mask = `linear-gradient(${sweepDeg}deg, #000 ${showEnd}%, transparent ${showStart}%)`;
        if (textLocalEl.style.maskImage !== mask) {
          textLocalEl.style.maskImage = mask;
          textLocalEl.style.webkitMaskImage = mask;
        }
        const driftX = (isRtlTarget ? -1 : 1) * (1 - s.morphProgress) * 4;
        textLocalEl.style.transform = `translate3d(${driftX.toFixed(2)}px, ${s.localLiftPx.toFixed(2)}px, 0) scale(${s.localScale.toFixed(4)})`;
      } else {
        if (textLocalEl.style.maskImage !== "none") {
          textLocalEl.style.maskImage = "none";
          textLocalEl.style.webkitMaskImage = "none";
        }
        const settled =
          s.greetingPhase === "local" &&
          s.localOpacity >= 0.998 &&
          Math.abs(s.localScale - 1) < 0.0012 &&
          Math.abs(s.localLiftPx) < 0.08;
        textLocalEl.style.transform = settled
          ? "none"
          : `translate3d(0, ${s.localLiftPx.toFixed(2)}px, 0) scale(${s.localScale.toFixed(4)})`;
      }
    }

    // Decorative refractive melt-echo duplicates & travelling glass lens active ONLY inside morph window.
    // Keep blur radius constant (2px) and modulate intensity via opacity/transform so WebView2/Skia
    // reuses a single cached blur surface instead of allocating a new GPU texture every frame.
    if (isMorphing) {
      const mi = s.morphIntensity;
      const edgePct = Math.round(s.lensProgress * 100);
      const stretchX = (1 + mi * 0.036).toFixed(4);
      const stretchY = (1 - mi * 0.018).toFixed(4);

      if (ghostGreekEl) {
        const gMask = `linear-gradient(${sweepDeg}deg, transparent ${edgePct - 7}%, #000 ${edgePct + 3}%, transparent ${edgePct + 16}%)`;
        const op = mi * (1 - s.morphProgress * 0.65) * 0.46;
        ghostGreekEl.style.visibility = op > 0.004 ? "visible" : "hidden";
        ghostGreekEl.style.opacity = op.toFixed(4);
        if (ghostGreekEl.style.filter !== "blur(2px)") {
          ghostGreekEl.style.filter = "blur(2px)";
        }
        if (ghostGreekEl.style.maskImage !== gMask) {
          ghostGreekEl.style.maskImage = gMask;
          ghostGreekEl.style.webkitMaskImage = gMask;
        }
        ghostGreekEl.style.transform = `scale3d(${stretchX}, ${stretchY}, 1)`;
      }
      if (ghostLocalEl) {
        const lMask = `linear-gradient(${sweepDeg}deg, transparent ${edgePct - 16}%, #000 ${edgePct - 3}%, transparent ${edgePct + 7}%)`;
        const op = mi * (0.35 + s.morphProgress * 0.65) * 0.46;
        ghostLocalEl.style.visibility = op > 0.004 ? "visible" : "hidden";
        ghostLocalEl.style.opacity = op.toFixed(4);
        if (ghostLocalEl.style.filter !== "blur(2px)") {
          ghostLocalEl.style.filter = "blur(2px)";
        }
        if (ghostLocalEl.style.maskImage !== lMask) {
          ghostLocalEl.style.maskImage = lMask;
          ghostLocalEl.style.webkitMaskImage = lMask;
        }
        ghostLocalEl.style.transform = `scale3d(${stretchX}, ${stretchY}, 1)`;
      }
      if (lensClipEl && lensWaveEl) {
        lensClipEl.style.visibility = "visible";
        lensClipEl.style.transform = `translate3d(-50%, -50%, 0) scale3d(${pillScaleX.toFixed(4)}, ${pillScaleY.toFixed(4)}, 1)`;
        // Compensate parent `scaleX(pillScaleX)` so lens center & width match unscaled `textStackEl` mask 1:1.
        const lens = computeLensTransform(s.lensProgress, capsuleBaseW, pillScaleX, isRtlTarget);
        const inv = lens.invScaleX.toFixed(4);
        lensWaveEl.style.opacity = mi.toFixed(4);
        lensWaveEl.style.transform = `translate3d(${lens.waveX.toFixed(2)}px, 0, 0) scaleX(${inv}) skewX(${isRtlTarget ? 14 : -14}deg)`;
        if (dewTopEl) {
          dewTopEl.style.opacity = (mi * 0.92).toFixed(4);
          dewTopEl.style.transform = `translate3d(${lens.dewTopX.toFixed(2)}px, 0, 0) scaleX(${inv})`;
        }
        if (dewBotEl) {
          dewBotEl.style.opacity = (mi * 0.68).toFixed(4);
          dewBotEl.style.transform = `translate3d(${lens.dewBotX.toFixed(2)}px, 0, 0) scaleX(${inv})`;
        }
      }
    } else {
      if (ghostGreekEl) {
        ghostGreekEl.style.visibility = "hidden";
        ghostGreekEl.style.opacity = "0";
        ghostGreekEl.style.filter = "none";
        ghostGreekEl.style.maskImage = "none";
        ghostGreekEl.style.webkitMaskImage = "none";
      }
      if (ghostLocalEl) {
        ghostLocalEl.style.visibility = "hidden";
        ghostLocalEl.style.opacity = "0";
        ghostLocalEl.style.filter = "none";
        ghostLocalEl.style.maskImage = "none";
        ghostLocalEl.style.webkitMaskImage = "none";
      }
      if (lensClipEl) {
        lensClipEl.style.visibility = "hidden";
      }
      if (lensWaveEl) {
        lensWaveEl.style.opacity = "0";
      }
      if (dewTopEl) dewTopEl.style.opacity = "0";
      if (dewBotEl) dewBotEl.style.opacity = "0";
    }

    if (wordmarkEl) {
      wordmarkEl.style.top = `${(stageTop + 88).toFixed(1)}px`;
      wordmarkEl.style.opacity = s.wordmarkOpacity.toFixed(4);
      wordmarkEl.style.transform = `translate3d(-50%, ${s.wordmarkLiftPx.toFixed(1)}px, 0)`;
    }
    if (controlsEl) {
      // Fade overlay pills out alongside the greeting exit before the Login card footer button appears.
      const ctrlOp =
        s.greetingPhase === "out"
          ? Math.min(s.backdropOpacity, s.localOpacity)
          : s.backdropOpacity;
      controlsEl.style.opacity = ctrlOp.toFixed(4);
      controlsEl.style.visibility = ctrlOp > 0.01 ? "visible" : "hidden";
    }
  }

  function measureGreetingPills(viewportW: number) {
    const maxW = Math.max(220, Math.min(560, viewportW - 48));
    const minW = 196;
    const padX = 76;
    const gRect = greekMeasureEl?.getBoundingClientRect();
    const lRect = localMeasureEl?.getBoundingClientRect();
    const measuredGreek = gRect && gRect.width > 12 ? gRect.width + padX : 248;
    const measuredLocal = lRect && lRect.width > 12 ? lRect.width + padX : 228;
    greekPillW = Math.max(minW, Math.min(maxW, Math.ceil(measuredGreek)));
    localPillW = Math.max(minW, Math.min(maxW, Math.ceil(measuredLocal)));
    capsuleBaseW = Math.max(greekPillW, localPillW);
    if (capsuleBgEl) capsuleBgEl.style.width = `${capsuleBaseW}px`;
    if (textStackEl) textStackEl.style.width = `${capsuleBaseW}px`;
    if (lensClipEl) lensClipEl.style.width = `${capsuleBaseW}px`;
    if (greetingAuraEl) greetingAuraEl.style.width = `${Math.round(capsuleBaseW * 1.48)}px`;
  }

  function onkeydown(event: KeyboardEvent) {
    if (finished || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (overlayAboveDrawerOpen(backdropInteractive ? rootEl : undefined)) return;
    const blockedBackgroundNav =
      (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown" || /^[1-9]$/.test(event.key))) ||
      (event.ctrlKey && !event.altKey && event.key === "Tab");
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) finish("skip");
    } else if (event.key === "Tab" && backdropInteractive && controlsEl) {
      trapFocusInContainer(event, controlsEl);
    } else if (
      backdropInteractive &&
      (blockedBackgroundNav || !(event.target instanceof Node && controlsEl?.contains(event.target)))
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }

  function handleResize() {
    finish("resize");
  }

  function handleVisibility() {
    if (typeof document !== "undefined" && document.hidden) {
      finish("hidden");
    }
  }

  function handleOpenNetwork(event: MouseEvent) {
    event.stopPropagation();
    finish("network");
    onopenNetwork?.();
  }

  onMount(() => {
    const mode = resolveWelcomeMode();
    runMode = mode;

    if (mode === "skip") {
      finish("reduced-motion");
      return;
    }

    unsubscribeMotion = subscribeMotionPolicy(() => {
      if (finished) return;
      const modeNow = resolveWelcomeMode();
      if (modeNow === "skip" || (modeNow === "fade" && runMode === "full")) {
        finish("reduced-motion");
      }
    });

    // The first greeting is Greek. OS locale updates are accepted until the morph starts.
    void initSystemLocale();
    unsubscribeLocales = systemLocales.subscribe((tags) => {
      if (localeFrozen || finished) return;
      const next = resolveGreetingForLocales(tags);
      if (
        next.text !== localGreeting.text ||
        next.lang !== localGreeting.lang ||
        next.dir !== localGreeting.dir
      ) {
        localGreeting = next;
        void tick().then(() => {
          if (!finished && !localeFrozen) {
            measureGreetingPills(window.innerWidth || 960);
          }
        });
      }
    });

    if (mode === "fade") {
      emitRevealOnce();
      fadeTimer = setTimeout(() => {
        if (resolveWelcomeMode() === "skip") {
          finish("reduced-motion");
          return;
        }
        localeFrozen = true;
        fadeShowLocal = true;
        fadeTimer = setTimeout(() => {
          if (resolveWelcomeMode() === "skip") {
            finish("reduced-motion");
            return;
          }
          fadeLeaving = true;
          fadeTimer = setTimeout(() => finish("completed"), 320);
        }, 950);
      }, 780);
      return;
    }

    let cancelled = false;
    const lockedScale = readAnimDurationScale();
    invokerEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (backdropInteractive) {
      lockBlockingBackground();
    }

    void tick().then(() => {
      if (cancelled || finished) return;
      if (
        backdropInteractive &&
        !document.querySelector(PRIORITY_OVERLAY_SELECTOR) &&
        !overlayAboveDrawerOpen(rootEl)
      ) {
        skipBtnEl?.focus({ preventScroll: true });
      }
      const vw = window.innerWidth || 960;
      const vh = window.innerHeight || 680;
      const from = centeredHeroBox(vw, vh);
      let target = measureLogoSlot(vw, vh);
      if (target.found && target.element) {
        hiddenSlotEl = target.element;
        hiddenSlotEl.dataset.welcomeLogoHidden = "true";
      }

      measureGreetingPills(vw);
      if (typeof document !== "undefined" && document.fonts?.ready) {
        void document.fonts.ready.then(() => {
          if (!cancelled && !finished && !localeFrozen) {
            measureGreetingPills(window.innerWidth || 960);
          }
        });
      }

      const sim = createWelcomePhysics(from, lockedScale);
      // Frame 1 uses dt = 0 (no sudden startup jump).
      applyDomFrame(sim, from);

      if (typeof requestAnimationFrame !== "function") {
        finish("completed");
        return;
      }

      let lastNow = -1;
      let startWallMs = -1;
      let noTargetFade = !target.found;
      let slotRemeasured = false;

      const loop = (now: number) => {
        rafId = 0;
        if (finished || cancelled) return;
        const modeNow = resolveWelcomeMode();
        if (modeNow !== "full") {
          finish("reduced-motion");
          return;
        }
        if (startWallMs < 0) startWallMs = now;
        if (now - startWallMs >= sim.timeline.wallCapMs) {
          finish("completed");
          return;
        }
        const dtReal = lastNow < 0 ? 0 : Math.max(0, (now - lastNow) / 1000);
        lastNow = now;
        stepWelcomePhysics(sim, dtReal, lockedScale, from, target.box, noTargetFade);
        if (sim.localeLocked && !localeFrozen) {
          localeFrozen = true;
          if (unsubscribeLocales) {
            unsubscribeLocales();
            unsubscribeLocales = null;
          }
          measureGreetingPills(window.innerWidth || vw);
        }
        if (sim.readyToMeasureSlot && !slotRemeasured) {
          slotRemeasured = true;
          const fresh = measureLogoSlot(window.innerWidth || vw, window.innerHeight || vh);
          if (fresh.element !== hiddenSlotEl) {
            revealHiddenSlot();
            if (fresh.found && fresh.element) {
              hiddenSlotEl = fresh.element;
              hiddenSlotEl.dataset.welcomeLogoHidden = "true";
            }
          }
          target = fresh;
          noTargetFade = !fresh.found;
        }
        if (sim.revealTriggered) emitRevealOnce();
        applyDomFrame(sim, from);
        if (sim.done) {
          finish("completed");
          return;
        }
        rafId = requestAnimationFrame(loop);
      };

      rafId = requestAnimationFrame(loop);
    });

    return () => {
      cancelled = true;
    };
  });

  onDestroy(() => {
    finish("unmount");
  });
</script>

<svelte:window
  onkeydowncapture={onkeydown}
  onresize={handleResize}
/>
<svelte:document onvisibilitychange={handleVisibility} />

<div
  class="welcome-root"
  class:welcome-blocking={backdropInteractive}
  class:variant-light={frozenVariant === "light"}
  class:mode-fade={runMode === "fade"}
  class:fade-leaving={fadeLeaving}
  role={backdropInteractive ? "dialog" : undefined}
  aria-modal={backdropInteractive ? "true" : undefined}
  aria-label={backdropInteractive ? "Приветствие project_alpha" : undefined}
  bind:this={rootEl}
  data-welcome-variant={frozenVariant}
  data-welcome-mode={runMode}
>
  <div
    class="welcome-backdrop"
    class:passthrough={!backdropInteractive}
    bind:this={backdropEl}
    role="presentation"
    onclick={() => finish("skip")}
  ></div>

  <span class="sr-only" role="status" aria-live="polite">
    <span lang={GREEK_GREETING.lang} dir={GREEK_GREETING.dir}>{GREEK_GREETING.text}</span>
    {" — "}
    <span lang={localGreeting.lang} dir={localGreeting.dir}>{localGreeting.text}</span>
  </span>

  {#if runMode === "fade"}
    <div class="welcome-fade-center" aria-hidden="true">
      <img class="welcome-fade-icon" src={packAsset} width="96" height="96" alt="" />
      <div class="welcome-fade-greeting-stack">
        <span
          class="welcome-fade-greeting"
          class:is-visible={!fadeShowLocal}
          lang={GREEK_GREETING.lang}
          dir={GREEK_GREETING.dir}
        >{GREEK_GREETING.text}</span>
        <span
          class="welcome-fade-greeting"
          class:is-visible={fadeShowLocal}
          lang={localGreeting.lang}
          dir={localGreeting.dir}
        >{localGreeting.text}</span>
      </div>
      <span class="welcome-fade-title">project_alpha</span>
    </div>
  {:else}
    <!-- Stage 1: area-preserving liquid glass meniscus pool -->
    <div class="welcome-meniscus" bind:this={meniscusEl} aria-hidden="true"></div>

    <!-- Stage 2–4: outer flight transform + inner velocity-aligned area-preserving deform -->
    <div class="welcome-flight" bind:this={flightEl} aria-hidden="true">
      <div class="welcome-deform" bind:this={deformEl}>
        <!-- Delicate 0.5 px outer-edge Snell RGB chromatic dispersion (fades to 0 at 26 px) -->
        <div class="welcome-rgb-rim" bind:this={rgbEl}></div>

        <div class="welcome-shell" bind:this={shellEl}>
          {#if isDefaultAlpha}
            <svg class="welcome-svg" bind:this={svgEl} width="116" height="116" viewBox="0 0 64 64">
              <defs>
                {#if frozenVariant === "light"}
                  <linearGradient id="wi-glass-l" x1="13" y1="3" x2="51" y2="61" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#ffffff" />
                    <stop offset=".36" stop-color="#eef1f7" />
                    <stop offset=".67" stop-color="#d1d8e4" />
                    <stop offset="1" stop-color="#f2f5fb" />
                  </linearGradient>
                  <linearGradient id="wi-edge-l" x1="14" y1="5" x2="50" y2="60" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#ffffff" />
                    <stop offset=".48" stop-color="#9da7b8" />
                    <stop offset=".77" stop-color="#f2f6ff" />
                    <stop offset="1" stop-color="#8a96aa" />
                  </linearGradient>
                  <linearGradient id="wi-ink-l" x1="30" y1="19" x2="34" y2="48" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#596477" />
                    <stop offset=".58" stop-color="#303a4c" />
                    <stop offset="1" stop-color="#49566c" />
                  </linearGradient>
                {:else}
                  <linearGradient id="wi-bg-d" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#223149" />
                    <stop offset=".48" stop-color="#141d2d" />
                    <stop offset="1" stop-color="#0b1019" />
                  </linearGradient>
                  <radialGradient id="wi-glow-d" cx="22" cy="14" r="40" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#8ec5ff" stop-opacity=".28" />
                    <stop offset=".55" stop-color="#4e78b5" stop-opacity=".08" />
                    <stop offset="1" stop-color="#0b1019" stop-opacity="0" />
                  </radialGradient>
                  <linearGradient id="wi-rim-d" x1="10" y1="4" x2="54" y2="60" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#a8ceff" stop-opacity=".72" />
                    <stop offset=".38" stop-color="#415674" stop-opacity=".46" />
                    <stop offset=".72" stop-color="#7fa9dd" stop-opacity=".36" />
                    <stop offset="1" stop-color="#1e2a3c" stop-opacity=".85" />
                  </linearGradient>
                  <linearGradient id="wi-alpha-d" x1="20" y1="18" x2="46" y2="48" gradientUnits="userSpaceOnUse">
                    <stop stop-color="#ffffff" />
                    <stop offset=".52" stop-color="#dceaff" />
                    <stop offset="1" stop-color="#96c2fb" />
                  </linearGradient>
                {/if}
                <clipPath id="wi-tile-clip">
                  <rect x="4" y="4" width="56" height="56" rx="16" />
                </clipPath>
              </defs>

              <!-- Housing & beveled squircle -->
              <rect
                x="2"
                y="2.5"
                width="60"
                height="60"
                rx="17.8"
                fill={frozenVariant === "light" ? "#596377" : "#05080f"}
                fill-opacity={frozenVariant === "light" ? ".92" : ".88"}
              />
              <rect
                x="3"
                y="3"
                width="58"
                height="58"
                rx="17"
                fill={frozenVariant === "light" ? "url(#wi-glass-l)" : "url(#wi-bg-d)"}
                stroke={frozenVariant === "light" ? "url(#wi-edge-l)" : "url(#wi-rim-d)"}
                stroke-width="1.6"
              />

              <!-- Stage 3a: internal Liquid Glass meniscus & Fresnel bevel arc -->
              <g clip-path="url(#wi-tile-clip)" bind:this={sheenEl}>
                {#if frozenVariant === "light"}
                  <path fill="#b6c1d5" opacity=".34" d="M4 45C18 53 30 41 42 29 52 19 58 19 62 17V64H2z" />
                  <path fill="#ffffff" opacity=".76" d="M-3 3h67v15C47 9 40 13 23 24 13 30 4 31-3 27z" />
                  <path
                    fill="none"
                    stroke="#ffffff"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    opacity=".86"
                    d="M8 21C8 12 13 7 22 7h15m5 50h1c7 0 12-5 13-11"
                  />
                {:else}
                  <rect x="4" y="4" width="56" height="56" fill="url(#wi-glow-d)" />
                  <path fill="#6d9ce0" opacity=".12" d="M4 46C18 52 31 41 42 30 51 21 57 19 62 18V64H2z" />
                  <path fill="#dbeaff" opacity=".13" d="M-2 3h66v15C46 10 38 14 22 24 12 30 4 30-2 26z" />
                  <path
                    fill="none"
                    stroke="#dbeaff"
                    stroke-width="1.3"
                    stroke-linecap="round"
                    opacity=".4"
                    d="M8.5 21C8.5 12.5 13 8 21.5 8H38"
                  />
                {/if}
              </g>

              <!-- Stage 3b: exact continuous `α` monogram with independent micro-spring -->
              <g class="welcome-glyph-group" bind:this={glyphEl}>
                {#if frozenVariant === "light"}
                  <path
                    fill="none"
                    stroke="#ffffff"
                    stroke-opacity=".86"
                    stroke-width="7.4"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d={glyphPathD}
                    transform="translate(0 1.05)"
                  />
                  <path
                    fill="none"
                    stroke="url(#wi-ink-l)"
                    stroke-width="5.9"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d={glyphPathD}
                  />
                {:else}
                  <path
                    fill="none"
                    stroke="#060a12"
                    stroke-opacity=".65"
                    stroke-width="7.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d={ALPHA_PATH_D}
                    transform="translate(0 1.4)"
                  />
                  <path
                    fill="none"
                    stroke="#7cb8ff"
                    stroke-opacity=".24"
                    stroke-width="8.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d={ALPHA_PATH_D}
                  />
                  <path
                    fill="none"
                    stroke="url(#wi-alpha-d)"
                    stroke-width="5.8"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d={ALPHA_PATH_D}
                  />
                {/if}
              </g>
            </svg>
            <!-- Exact `packAsset` crossfades in during final glide so frame-end is bit-identical to `<Logo>`. -->
            <img
              class="welcome-final-asset"
              bind:this={finalImgEl}
              src={packAsset}
              width="116"
              height="116"
              alt=""
            />
          {:else}
            <img
              class="welcome-custom-img"
              bind:this={customImgEl}
              src={packAsset}
              width="116"
              height="116"
              alt=""
            />
          {/if}

          <!-- Single diagonal caustic sweep clipped cleanly to squircle -->
          <div class="welcome-caustic-clip">
            <div class="welcome-caustic" bind:this={causticEl}></div>
          </div>

          <!-- Compositor-only specular light pulse gliding along precomputed `α` arc points -->
          {#if isDefaultAlpha}
            <div class="welcome-comet" bind:this={cometEl}></div>
          {/if}
        </div>
      </div>
    </div>

    <!-- Acts 2–4: Greek greeting (`Γεια σου`) morphing via Liquid Glass lens into Windows language -->
    <div
      class="welcome-greeting-stage"
      bind:this={greetingStageEl}
      data-phase="hidden"
      aria-hidden="true"
    >
      <div class="welcome-greeting-aura" bind:this={greetingAuraEl}></div>

      <div class="welcome-capsule-bg" bind:this={capsuleBgEl}>
        <div class="welcome-capsule-rim-bloom" bind:this={capsuleRimEl}></div>
        <div class="welcome-capsule-glint-clip">
          <div class="welcome-capsule-glint" bind:this={capsuleGlintEl}></div>
        </div>
      </div>

      <!-- Primary sharp text layers (`filter: none` always; `transform: none` at rest) -->
      <div class="welcome-text-stack" bind:this={textStackEl}>
        <span
          class="welcome-greeting-ghost ghost-greek"
          bind:this={ghostGreekEl}
          lang={GREEK_GREETING.lang}
          dir={GREEK_GREETING.dir}
        ><span class="welcome-glyph-run">{GREEK_GREETING.text}</span></span>
        <span
          class="welcome-greeting-ghost ghost-local"
          bind:this={ghostLocalEl}
          lang={localGreeting.lang}
          dir={localGreeting.dir}
        ><span class="welcome-glyph-run">{localGreeting.text}</span></span>

        <span
          class="welcome-greeting-text text-greek"
          bind:this={textGreekEl}
          lang={GREEK_GREETING.lang}
          dir={GREEK_GREETING.dir}
        ><span class="welcome-glyph-run" bind:this={greekMeasureEl}>{GREEK_GREETING.text}</span></span>
        <span
          class="welcome-greeting-text text-local"
          bind:this={textLocalEl}
          lang={localGreeting.lang}
          dir={localGreeting.dir}
        ><span class="welcome-glyph-run" bind:this={localMeasureEl}>{localGreeting.text}</span></span>
      </div>

      <!-- Travelling frosted refraction lens & rim dew-glints (visible only mid-morph) -->
      <div class="welcome-lens-clip" bind:this={lensClipEl}>
        <div class="welcome-lens-wave" bind:this={lensWaveEl}></div>
        <div class="welcome-dew dew-top" bind:this={dewTopEl}></div>
        <div class="welcome-dew dew-bot" bind:this={dewBotEl}></div>
      </div>
    </div>

    <div class="welcome-wordmark" bind:this={wordmarkEl} aria-hidden="true">
      <span class="welcome-wm-name">project_alpha</span>
    </div>
  {/if}

  <div class="welcome-controls" bind:this={controlsEl}>
    {#if onopenNetwork && !replay}
      <button
        type="button"
        class="welcome-pill net-pill"
        onclick={handleOpenNetwork}
      >
        <Icon name="globe" size={13} />
        <span>Прокси и WS-обход</span>
      </button>
    {/if}
    <button
      type="button"
      class="welcome-pill skip-pill"
      bind:this={skipBtnEl}
      onclick={() => finish("skip")}
      aria-label="Пропустить приветствие"
    >
      <span>Пропустить</span>
      <kbd>Esc</kbd>
    </button>
  </div>
</div>

<style>
  .welcome-root {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-modal, 50) - 2);
    pointer-events: none;
    overflow: hidden;
  }

  .welcome-backdrop {
    position: absolute;
    inset: 0;
    pointer-events: auto;
    background:
      radial-gradient(460px 320px at 50% 45%, rgb(124 180 255 / 13%) 0%, transparent 68%),
      var(--chat-bg, linear-gradient(150deg, #151e2f 0%, #0e131d 56%, #0b0f17 100%));
  }

  .welcome-backdrop.passthrough {
    pointer-events: none;
  }

  .welcome-root.variant-light .welcome-backdrop {
    background:
      radial-gradient(440px 320px at 50% 45%, rgb(224 236 255 / 14%) 0%, transparent 66%),
      var(--chat-bg, linear-gradient(150deg, #151e2f 0%, #0e131d 56%, #0b0f17 100%));
  }

  :global(:root[data-theme="light"]) .welcome-backdrop {
    background:
      radial-gradient(460px 320px at 50% 45%, rgb(44 85 140 / 8%) 0%, transparent 68%),
      var(--chat-bg, linear-gradient(150deg, #f6f9fe 0%, #edf2f8 100%));
  }

  .welcome-meniscus {
    position: fixed;
    left: 0;
    top: 0;
    width: 280px;
    height: 280px;
    border-radius: 50%;
    pointer-events: none;
    background: radial-gradient(
      circle at 50% 48%,
      rgb(150 200 255 / 17%) 0%,
      rgb(112 162 232 / 9%) 26%,
      rgb(78 124 196 / 3.5%) 48%,
      transparent 70%
    );
    opacity: 0;
  }

  .welcome-root.variant-light .welcome-meniscus {
    background: radial-gradient(
      circle at 50% 48%,
      rgb(236 244 255 / 24%) 0%,
      rgb(186 208 238 / 11%) 28%,
      rgb(164 190 228 / 4%) 50%,
      transparent 70%
    );
  }

  .welcome-flight {
    position: fixed;
    left: 0;
    top: 0;
    width: 116px;
    height: 116px;
    transform-origin: 0 0;
    pointer-events: none;
    will-change: transform, opacity;
  }

  .welcome-deform {
    position: relative;
    width: 100%;
    height: 100%;
    transform-origin: center center;
  }

  /* Subtle 0.5 px Snell-law RGB dispersion strictly around outer squircle contour */
  .welcome-rgb-rim {
    position: absolute;
    inset: 4.5px;
    border-radius: 31px;
    pointer-events: none;
    box-shadow:
      -0.6px -0.5px 0 0.7px rgb(118 222 255 / 38%),
      0.6px 0.5px 0 0.7px rgb(176 152 255 / 30%),
      0 18px 42px rgb(3 7 15 / 58%),
      0 5px 14px rgb(3 7 15 / 36%);
    opacity: 0;
  }

  .welcome-root.variant-light .welcome-rgb-rim {
    box-shadow:
      -0.6px -0.5px 0 0.7px rgb(164 218 255 / 52%),
      0.6px 0.5px 0 0.7px rgb(198 184 255 / 40%),
      0 18px 40px rgb(8 14 26 / 46%),
      0 0 28px rgb(225 238 255 / 16%);
  }

  :global(:root[data-theme="light"]) .welcome-root.variant-light .welcome-rgb-rim {
    box-shadow:
      -0.6px -0.5px 0 0.7px rgb(56 168 232 / 28%),
      0.6px 0.5px 0 0.7px rgb(138 118 224 / 22%),
      0 14px 32px rgb(15 28 46 / 16%),
      0 3px 10px rgb(15 28 46 / 10%);
  }

  .welcome-shell {
    position: relative;
    width: 116px;
    height: 116px;
    opacity: 0;
  }

  .welcome-svg,
  .welcome-custom-img,
  .welcome-final-asset {
    display: block;
    width: 116px;
    height: 116px;
    transform-origin: center center;
  }

  .welcome-final-asset {
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
  }

  .welcome-glyph-group {
    transform-box: view-box;
    transform-origin: 32px 33px;
  }

  .welcome-caustic-clip {
    position: absolute;
    inset: 7px;
    border-radius: 29px;
    overflow: hidden;
    pointer-events: none;
  }

  .welcome-caustic {
    position: absolute;
    top: -12px;
    bottom: -12px;
    left: -36px;
    width: 44px;
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(206 230 255 / 22%) 36%,
      rgb(255 255 255 / 46%) 50%,
      rgb(190 220 255 / 18%) 64%,
      transparent 100%
    );
    opacity: 0;
  }

  .welcome-root.variant-light .welcome-caustic {
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(255 255 255 / 40%) 38%,
      rgb(255 255 255 / 88%) 50%,
      rgb(218 234 255 / 34%) 62%,
      transparent 100%
    );
  }

  .welcome-comet {
    position: absolute;
    left: 0;
    top: 0;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    pointer-events: none;
    opacity: 0;
    background: radial-gradient(
      circle,
      rgb(255 255 255 / 96%) 0%,
      rgb(176 220 255 / 58%) 34%,
      transparent 72%
    );
  }

  .welcome-root.variant-light .welcome-comet {
    background: radial-gradient(
      circle,
      rgb(255 255 255 / 98%) 0%,
      rgb(122 178 242 / 58%) 38%,
      transparent 74%
    );
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }

  .welcome-greeting-stage {
    position: fixed;
    left: 50%;
    top: calc(50% + 26px);
    height: 76px;
    min-width: 196px;
    transform: translate3d(-50%, 0, 0);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    overflow: visible;
  }

  .welcome-greeting-aura {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 360px;
    height: 126px;
    border-radius: 999px;
    pointer-events: none;
    opacity: 0;
    background: radial-gradient(
      ellipse at 50% 50%,
      rgb(138 196 255 / 22%) 0%,
      rgb(122 152 246 / 9%) 42%,
      transparent 72%
    );
  }

  :global(:root[data-theme="light"]) .welcome-greeting-aura {
    background: radial-gradient(
      ellipse at 50% 50%,
      rgb(92 152 232 / 18%) 0%,
      rgb(142 178 236 / 8%) 44%,
      transparent 72%
    );
  }

  .welcome-capsule-bg {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 248px;
    height: 72px;
    border-radius: 999px;
    pointer-events: none;
    opacity: 0;
    transform: translate3d(-50%, -50%, 0);
    background: linear-gradient(
      166deg,
      rgb(255 255 255 / 12%) 0%,
      rgb(154 202 255 / 6%) 46%,
      rgb(214 232 255 / 4%) 74%,
      rgb(255 255 255 / 9%) 100%
    );
    border: 1px solid rgb(210 230 255 / 19%);
    -webkit-backdrop-filter: blur(12px) saturate(140%);
    backdrop-filter: blur(12px) saturate(140%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 34%),
      inset 0 -1px 0 rgb(138 192 255 / 16%),
      0 18px 44px rgb(4 9 18 / 38%),
      0 4px 14px rgb(4 9 18 / 22%);
  }

  :global(:root[data-theme="light"]) .welcome-capsule-bg {
    background: linear-gradient(
      166deg,
      rgb(255 255 255 / 78%) 0%,
      rgb(232 241 253 / 58%) 52%,
      rgb(255 255 255 / 72%) 100%
    );
    border: 1px solid rgb(120 156 208 / 28%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 94%),
      inset 0 -1px 0 rgb(142 174 220 / 26%),
      0 14px 34px rgb(16 34 62 / 11%),
      0 3px 10px rgb(16 34 62 / 7%);
  }

  :global(:root[data-eco="true"]) .welcome-capsule-bg {
    background: var(--bg-raised, #151c27);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .welcome-capsule-bg {
      background: var(--bg-raised, #151c27);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  .welcome-capsule-rim-bloom {
    position: absolute;
    inset: -1px;
    border-radius: inherit;
    pointer-events: none;
    opacity: 0;
    box-shadow:
      -0.75px -0.4px 0 0.75px rgb(118 224 255 / 44%),
      0.75px 0.4px 0 0.75px rgb(184 156 255 / 36%),
      inset 0 1.5px 0 rgb(255 255 255 / 54%),
      0 0 26px rgb(132 198 255 / 20%);
  }

  :global(:root[data-theme="light"]) .welcome-capsule-rim-bloom {
    box-shadow:
      -0.65px -0.35px 0 0.7px rgb(56 168 232 / 34%),
      0.65px 0.35px 0 0.7px rgb(138 118 224 / 26%),
      inset 0 1.5px 0 rgb(255 255 255 / 98%),
      0 0 20px rgb(84 152 232 / 18%);
  }

  .welcome-capsule-glint-clip {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    overflow: hidden;
    pointer-events: none;
  }

  .welcome-capsule-glint {
    position: absolute;
    top: -10px;
    bottom: -10px;
    left: 50%;
    width: 62px;
    margin-left: -31px;
    opacity: 0;
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(198 228 255 / 16%) 32%,
      rgb(255 255 255 / 44%) 50%,
      rgb(198 228 255 / 14%) 68%,
      transparent 100%
    );
  }

  .welcome-text-stack {
    position: relative;
    width: 248px;
    display: grid;
    place-items: center;
    padding: 8px 0;
    overflow: visible;
    white-space: nowrap;
  }

  .welcome-greeting-text,
  .welcome-greeting-ghost {
    grid-area: 1 / 1;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-family:
      "Segoe UI Variable Display",
      "Segoe UI",
      "Open Sans",
      system-ui,
      -apple-system,
      "Noto Sans",
      sans-serif;
    font-size: clamp(24px, 4.1vw, 40px);
    font-weight: 600;
    line-height: 1.28;
    letter-spacing: -0.022em;
    padding: 2px 4px;
    unicode-bidi: isolate;
    user-select: none;
    pointer-events: none;
    white-space: nowrap;
    opacity: 0;
  }

  .welcome-glyph-run {
    display: inline-block;
    padding: 0 2px;
  }

  /* Preserve cursive joining and optical spacing for RTL / CJK / complex scripts. */
  .welcome-greeting-text:is(:lang(ar), :lang(he), :lang(fa), :lang(ur), :lang(ja), :lang(ko), :lang(zh), :lang(th), :lang(hi), :lang(bn), :lang(ta), :lang(te)),
  .welcome-greeting-ghost:is(:lang(ar), :lang(he), :lang(fa), :lang(ur), :lang(ja), :lang(ko), :lang(zh), :lang(th), :lang(hi), :lang(bn), :lang(ta), :lang(te)) {
    letter-spacing: 0;
  }

  .welcome-greeting-text {
    color: #f3f8ff;
    filter: none;
  }

  :global(:root[data-theme="light"]) .welcome-greeting-text {
    color: #162842;
  }

  @supports (-webkit-background-clip: text) {
    .welcome-greeting-text .welcome-glyph-run {
      background-image: linear-gradient(180deg, #ffffff 0%, #eaf3ff 58%, #bdd8fb 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }

    :global(:root[data-theme="light"]) .welcome-greeting-text .welcome-glyph-run {
      background-image: linear-gradient(180deg, #0f1b2e 0%, #1e3352 60%, #37557d 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
  }

  /* Decorative melt-echo active solely inside the morph window (hidden & filter: none at rest). */
  .welcome-greeting-ghost {
    visibility: hidden;
    color: rgb(224 240 255 / 72%);
    text-shadow:
      -0.6px 0 0 rgb(104 220 255 / 65%),
      0.6px 0 0 rgb(186 154 255 / 58%);
  }

  :global(:root[data-theme="light"]) .welcome-greeting-ghost {
    color: rgb(42 84 140 / 48%);
    text-shadow:
      -0.55px 0 0 rgb(44 164 232 / 44%),
      0.55px 0 0 rgb(134 108 220 / 38%);
  }

  .welcome-lens-clip {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 248px;
    height: 72px;
    border-radius: 999px;
    overflow: hidden;
    pointer-events: none;
    visibility: hidden;
    transform: translate3d(-50%, -50%, 0);
  }

  .welcome-lens-wave {
    position: absolute;
    top: -12px;
    bottom: -12px;
    left: 50%;
    width: 78px;
    margin-left: -39px;
    border-radius: 999px;
    opacity: 0;
    pointer-events: none;
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(118 220 255 / 20%) 22%,
      rgb(232 245 255 / 44%) 43%,
      rgb(255 255 255 / 78%) 50%,
      rgb(214 222 255 / 42%) 57%,
      rgb(178 152 255 / 19%) 78%,
      transparent 100%
    );
    -webkit-mask-image: linear-gradient(90deg, transparent 0%, #000 24%, #000 76%, transparent 100%);
    mask-image: linear-gradient(90deg, transparent 0%, #000 24%, #000 76%, transparent 100%);
  }

  :global(:root[data-theme="light"]) .welcome-lens-wave {
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(62 168 236 / 16%) 24%,
      rgb(255 255 255 / 62%) 44%,
      rgb(255 255 255 / 92%) 50%,
      rgb(166 150 236 / 20%) 64%,
      transparent 100%
    );
  }

  .welcome-dew {
    position: absolute;
    left: 50%;
    width: 58px;
    height: 10px;
    margin-left: -29px;
    border-radius: 50%;
    opacity: 0;
    pointer-events: none;
    background: radial-gradient(
      ellipse at 50% 50%,
      rgb(255 255 255 / 92%) 0%,
      rgb(172 222 255 / 44%) 46%,
      transparent 76%
    );
  }

  .dew-top {
    top: -4px;
  }

  .dew-bot {
    bottom: -5px;
    width: 46px;
    margin-left: -23px;
  }

  .welcome-wordmark {
    position: fixed;
    left: 50%;
    top: calc(50% + 114px);
    display: flex;
    flex-direction: column;
    align-items: center;
    pointer-events: none;
    opacity: 0;
    transform: translate3d(-50%, 8px, 0);
  }

  .welcome-wm-name {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: lowercase;
    color: var(--text-dim);
  }

  .welcome-controls {
    position: fixed;
    left: 20px;
    right: 20px;
    bottom: 20px;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    pointer-events: none;
  }

  .welcome-pill {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, rgb(190 214 246 / 18%));
    background: color-mix(in srgb, var(--bg-raised, #141b26) 80%, transparent);
    color: var(--text-dim);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
    transition:
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      border-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      color var(--dur-ui, 155ms) var(--ease-ui, ease),
      scale var(--dur-release, 210ms) var(--ease-release, ease);
  }

  .welcome-pill:hover {
    color: var(--text);
    background: var(--bg-hover, #1f2a3a);
    border-color: color-mix(in srgb, var(--accent) 44%, transparent);
  }

  .welcome-pill kbd {
    font-family: inherit;
    font-size: 10.5px;
    padding: 1px 5px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--text) 10%, transparent);
    border: 1px solid color-mix(in srgb, var(--text) 14%, transparent);
    color: var(--text);
  }

  .net-pill {
    margin-right: auto;
  }

  /* Eco / low-quality graceful opacity-only fade */
  .welcome-root.mode-fade {
    transition: opacity 220ms ease;
    opacity: 1;
  }

  .welcome-root.mode-fade.fade-leaving {
    opacity: 0;
  }

  .welcome-fade-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    pointer-events: none;
  }

  .welcome-fade-icon {
    display: block;
    border-radius: 26px;
  }

  .welcome-fade-greeting-stack {
    display: grid;
    place-items: center;
    padding: 4px 16px;
  }

  .welcome-fade-greeting {
    grid-area: 1 / 1;
    font-family:
      "Segoe UI Variable Display",
      "Segoe UI",
      "Open Sans",
      system-ui,
      -apple-system,
      "Noto Sans",
      sans-serif;
    font-size: clamp(24px, 3.6vw, 34px);
    font-weight: 600;
    line-height: 1.28;
    unicode-bidi: isolate;
    color: var(--text);
    opacity: 0;
    transition: opacity 320ms ease;
  }

  .welcome-fade-greeting.is-visible {
    opacity: 1;
  }

  .welcome-fade-title {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--text-dim);
  }

  @media (prefers-reduced-motion: reduce) {
    .welcome-root {
      display: none;
    }
  }

  @media (forced-colors: active) {
    .welcome-backdrop {
      background: Canvas;
    }

    .welcome-capsule-bg {
      background: Canvas;
      border-color: CanvasText;
      box-shadow: none;
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
</style>
