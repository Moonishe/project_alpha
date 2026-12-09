<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    cipherGlyphAt,
    cursorGlyph,
    effectiveCps,
    glowPalette,
    groupTokensIntoWords,
    hellasGlyphFor,
    hellasMorphProgress,
    isHellasScramble,
    isNeuralMotionReduced,
    isTransliterableLetter,
    moveOffset,
    tokenDelayMs,
    tokenizeNeuralText,
    type NeuralWordGroup,
  } from "./neuralTyping";
  import { settings, type NeuralTypingSettings } from "./settings.svelte";

  let {
    text,
    config = settings.neuralTyping,
    onComplete,
  }: {
    text: string;
    config?: NeuralTypingSettings;
    onComplete?: () => void;
  } = $props();

  let motionReduced = $state(isNeuralMotionReduced());

  $effect(() => {
    const syncMotion = () => {
      motionReduced = isNeuralMotionReduced();
    };
    syncMotion();

    let observer: MutationObserver | null = null;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined" && document.documentElement) {
      observer = new MutationObserver(syncMotion);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-reduced-motion", "data-eco", "data-bg-idle", "data-hq"],
      });
    }

    let mql: MediaQueryList | null = null;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        mql = window.matchMedia("(prefers-reduced-motion: reduce)");
        mql.addEventListener?.("change", syncMotion);
      } catch {
        mql = null;
      }
    }

    return () => {
      observer?.disconnect();
      mql?.removeEventListener?.("change", syncMotion);
    };
  });

  const reduced = $derived(!config.enabled || motionReduced || text.length === 0);
  const tokens = $derived(tokenizeNeuralText(text, config.byWords));
  const palette = $derived(glowPalette(config.glowColor));
  const cursorText = $derived(cursorGlyph(config.cursorStyle));
  const hellasMode = $derived(isHellasScramble(config));
  const noBlur = $derived(config.blurLevel <= 0 || tokens.length > 40);
  let runSpeedScale = $state(1);
  const hellasHoldMs = $derived(
    Math.round(Math.max(190, Math.min(420, Math.round(config.glyphMs * 8.5))) * runSpeedScale),
  );
  const hellasMorphMs = $derived(
    Math.round(Math.max(210, Math.min(420, Math.round(config.glyphMs * 8.5))) * runSpeedScale),
  );

  let revealedCount = $state(0);
  let frameTick = $state(0);
  let clockMs = $state(0);
  let finished = $state(false);
  let completed = $state(false);
  let completedNotified = false;
  let rafId = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  const revealTimes: number[] = [];

  function clearSettleTimer() {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  function notifyComplete() {
    completed = true;
    if (completedNotified) return;
    completedNotified = true;
    onComplete?.();
  }

  $effect(() => {
    let active = true;
    cancelAnimationFrame(rafId);
    clearSettleTimer();
    completedNotified = false;
    completed = false;

    const total = tokens.length;
    if (reduced || total === 0) {
      revealedCount = total;
      finished = true;
      queueMicrotask(() => {
        if (active && (!config.enabled || isNeuralMotionReduced() || tokens.length === 0)) {
          notifyComplete();
        }
      });
      return () => {
        active = false;
      };
    }

    revealedCount = 0;
    finished = false;
    frameTick = 0;
    clockMs = 0;
    revealTimes.length = total;
    revealTimes.fill(0);

    const rawScale =
      typeof document !== "undefined"
        ? parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--anim-speed-scale"))
        : 1;
    const speedScale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(4, rawScale) : 1;
    runSpeedScale = speedScale;

    const cps = effectiveCps(total, config);
    const isHellas = isHellasScramble(config);
    const effHoldMs = Math.round(Math.max(190, Math.min(420, Math.round(config.glyphMs * 8.5))) * speedScale);
    const effMorphMs = Math.round(Math.max(210, Math.min(420, Math.round(config.glyphMs * 8.5))) * speedScale);
    const tailBudgetMs = isHellas ? effHoldMs + effMorphMs + Math.round(24 * speedScale) : 0;
    let lastTime = performance.now();
    let elapsedMs = 0;
    let accMs = 0;
    let allRevealedAtMs = -1;
    let nextDelay = tokenDelayMs(tokens[0] ?? "", cps, config, 0);

    const step = (now: number) => {
      if (!active) return;
      const dt = Math.min(80, Math.max(0, now - lastTime));
      lastTime = now;
      elapsedMs += dt;
      clockMs = elapsedMs;
      accMs += dt;
      if (config.scramble && !isHellas) frameTick += 1;

      while (accMs >= nextDelay && revealedCount < total) {
        accMs -= nextDelay;
        revealTimes[revealedCount] = Math.max(0, elapsedMs - accMs);
        revealedCount += 1;
        if (revealedCount < total) {
          nextDelay = tokenDelayMs(tokens[revealedCount] ?? "", cps, config, revealedCount);
        }
      }

      if (revealedCount >= total) {
        if (allRevealedAtMs < 0) allRevealedAtMs = elapsedMs;
        if (!isHellas || elapsedMs - allRevealedAtMs >= tailBudgetMs) {
          finished = true;
          // Match final token entrance duration (including --anim-speed-scale) so the last glyph isn't cut off.
          const baseSettleMs = isHellas ? 90 : Math.max(120, Math.min(480, config.glyphMs * 6));
          const settleMs = Math.round(baseSettleMs * speedScale);
          clearSettleTimer();
          settleTimer = setTimeout(() => {
            settleTimer = null;
            if (active) notifyComplete();
          }, settleMs);
          return;
        }
      }

      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => {
      active = false;
      cancelAnimationFrame(rafId);
      clearSettleTimer();
    };
  });

  onDestroy(() => {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    clearSettleTimer();
  });

  const revealedGroups = $derived.by<NeuralWordGroup[]>(() => {
    const revealed = tokens.slice(0, revealedCount);
    if (!config.byWords) {
      return groupTokensIntoWords(revealed);
    }
    const groups: NeuralWordGroup[] = [];
    for (let index = 0; index < revealed.length; index += 1) {
      const tok = revealed[index] ?? "";
      const match = tok.match(/^(\S+)(\s+)$/);
      if (match) {
        groups.push({ kind: "word", items: [{ tok: match[1], index }] });
        groups.push({ kind: "space", items: [{ tok: match[2], index }] });
      } else {
        groups.push({
          kind: /^\s+$/.test(tok) ? "space" : "word",
          items: [{ tok, index }],
        });
      }
    }
    return groups;
  });

  const enterDurationMs = $derived(Math.max(120, Math.min(480, config.glyphMs * 6)));
  const enterEasing = $derived(
    config.spring > 0.45
      ? `cubic-bezier(0.22, ${(1 + config.spring * 0.55).toFixed(2)}, 0.36, 1)`
      : "cubic-bezier(0.22, 1, 0.36, 1)",
  );
</script>

{#if reduced}
  <span class="nt-root nt-plain">{text}</span>
{:else}
  <span
    class="nt-root"
    class:nt-done={completed}
    class:nt-no-blur={noBlur}
    class:grow={config.growBubble}
    style:--nt-dur="{enterDurationMs}ms"
    style:--nt-ease={enterEasing}
    style:--nt-blur={config.blurLevel > 0 ? `${config.blurLevel}px` : "0px"}
    style:--nt-scale={config.scaleFrom}
    style:--nt-rot="{config.rotateDeg}deg"
    style:--nt-glow-a={palette.primary}
    style:--nt-glow-b={palette.secondary}
    style:--nt-glow-op={config.glow}
  >
    {#each revealedGroups as group, gi (`${group.kind}:${group.items[0]?.index ?? gi}:${gi}`)}
      {#if group.kind === "word"}
        <span class="nt-word">
          {#each group.items as item (item.index)}
            {@const age = revealedCount - 1 - item.index}
            {@const isFresh = age < 2}
            {@const offset = moveOffset(config.moveDir, config.movePx, item.index)}
            {@const hellasState =
              hellasMode && !finished && isTransliterableLetter(item.tok)
                ? hellasMorphProgress(clockMs - (revealTimes[item.index] ?? 0), hellasHoldMs, hellasMorphMs)
                : null}
            {@const hellasActive = hellasState !== null && hellasState.stage !== "done"}
            {@const cyberScrambled =
              config.scramble && !hellasMode && age === 0 && !finished && item.tok.trim().length > 0}
            <span
              class="nt-tok"
              class:nt-hellas-cell={hellasActive}
              class:fresh={(isFresh || hellasActive) && config.glow > 0}
              style:--nt-dx="{offset.x}px"
              style:--nt-dy="{offset.y}px"
            >
              {#if hellasActive && hellasState}
                <span
                  class="nt-hellas-real"
                  style:opacity={hellasState.progress.toFixed(3)}
                  style:transform={hellasState.progress < 0.999
                    ? `translate3d(0, ${((1 - hellasState.progress) * 2.4).toFixed(2)}px, 0) scale(${(0.94 + 0.06 * hellasState.progress).toFixed(3)})`
                    : "none"}
                >{item.tok}</span>
                <span
                  class="nt-hellas-greek"
                  aria-hidden="true"
                  style:opacity={(1 - hellasState.progress).toFixed(3)}
                  style:transform={`translate3d(-50%, calc(-50% - ${(hellasState.progress * 2.8).toFixed(2)}px), 0) scale(${(1 + hellasState.progress * 0.045).toFixed(3)})`}
                  style:filter={!noBlur && hellasState.progress > 0.04
                    ? `blur(${(hellasState.progress * 2.1).toFixed(2)}px)`
                    : "none"}
                >{hellasGlyphFor(item.tok, item.index, hellasState.glyphStep)}</span>
              {:else if cyberScrambled}
                <span class="nt-cyber-real">{item.tok}</span>
                <span class="nt-cyber-glyph" aria-hidden="true">{cipherGlyphAt(item.index, frameTick)}</span>
              {:else}
                {item.tok}
              {/if}
            </span>
          {/each}
        </span>
      {:else}
        {#each group.items as item, si (`${item.index}:${si}`)}
          {@const parts = item.tok.split(/\r?\n/)}
          {#each parts as part, pi (pi)}
            {#if part.length > 0}
              <span class="nt-space">{part}</span>
            {/if}
            {#if pi < parts.length - 1}
              <br />
            {/if}
          {/each}
        {/each}
      {/if}
    {/each}
    {#if !finished && config.cursorStyle !== "none"}
      <span
        class="nt-cursor"
        class:orb={config.cursorStyle === "orb"}
        class:blink={config.cursorBlink}
        aria-hidden="true"
      >{cursorText}</span>
    {/if}
  </span>
{/if}

<style>
  .nt-root {
    display: inline;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .nt-word {
    display: inline-block;
    white-space: pre-wrap;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .nt-space {
    display: inline;
    white-space: pre-wrap;
  }

  .nt-tok {
    position: relative;
    display: inline-block;
    white-space: pre;
    animation: nt-ink-bloom calc(var(--nt-dur, 200ms) * var(--anim-speed-scale, 1)) var(--nt-ease, cubic-bezier(0.22, 1.4, 0.36, 1)) both;
  }

  .nt-cyber-real {
    display: inline-block;
    white-space: pre;
    opacity: 0;
  }

  .nt-cyber-glyph {
    position: absolute;
    left: 50%;
    top: 50%;
    transform: translate(-50%, -50%);
    display: inline-block;
    white-space: pre;
    pointer-events: none;
    user-select: none;
  }

  .nt-hellas-real {
    display: inline-block;
    white-space: pre;
  }

  .nt-hellas-greek {
    position: absolute;
    left: 50%;
    top: 50%;
    display: inline-block;
    white-space: pre;
    pointer-events: none;
    user-select: none;
    font-family: "Segoe UI Variable Text", "Segoe UI", "Open Sans", system-ui, sans-serif;
    font-style: italic;
    color: color-mix(in srgb, var(--nt-glow-a, var(--accent)) 68%, var(--text));
  }

  .nt-root.nt-no-blur .nt-tok {
    animation-name: nt-ink-bloom-flat;
  }

  .nt-root:not(.nt-done) .nt-tok.fresh {
    will-change: transform, opacity;
  }

  .nt-root:not(.nt-done):not(.nt-no-blur) .nt-tok.fresh {
    will-change: transform, opacity, filter;
  }

  .nt-tok.fresh {
    text-shadow:
      0 0 calc(8px * var(--nt-glow-op, 0.7)) var(--nt-glow-a, rgb(110 220 255 / 65%)),
      0 0 calc(16px * var(--nt-glow-op, 0.7)) var(--nt-glow-b, rgb(186 142 255 / 42%));
    transition: text-shadow 260ms ease-out;
  }

  .nt-cursor {
    display: inline-block;
    margin-left: 1px;
    vertical-align: baseline;
    color: var(--nt-glow-a, var(--accent));
    text-shadow: 0 0 8px var(--nt-glow-a, var(--accent));
    transition: transform 80ms ease-out;
  }

  .nt-cursor.orb {
    width: 7px;
    height: 7px;
    margin-left: 3px;
    margin-bottom: 1px;
    border-radius: 50%;
    vertical-align: middle;
    background: radial-gradient(circle at 35% 35%, #fff 0%, var(--nt-glow-a, var(--accent)) 65%, var(--nt-glow-b, transparent) 100%);
    box-shadow:
      0 0 8px var(--nt-glow-a, var(--accent)),
      0 0 14px var(--nt-glow-b, transparent);
  }

  .nt-cursor.blink {
    animation: nt-cursor-blink calc(780ms * var(--anim-speed-scale, 1)) ease-in-out infinite;
  }

  @keyframes nt-ink-bloom {
    from {
      opacity: 0;
      filter: blur(var(--nt-blur, 5px));
      transform: translate3d(var(--nt-dx, 0px), var(--nt-dy, 8px), 0)
        scale(var(--nt-scale, 0.92))
        rotate(var(--nt-rot, 0deg));
    }
    to {
      opacity: 1;
      filter: blur(0);
      transform: translate3d(0, 0, 0) scale(1) rotate(0deg);
    }
  }

  @keyframes nt-ink-bloom-flat {
    from {
      opacity: 0;
      transform: translate3d(var(--nt-dx, 0px), var(--nt-dy, 8px), 0)
        scale(var(--nt-scale, 0.92))
        rotate(var(--nt-rot, 0deg));
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0) scale(1) rotate(0deg);
    }
  }

  @keyframes nt-cursor-blink {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.35;
    }
  }

  :global(:root:is([data-eco="true"], [data-bg-idle="true"], [data-hq="false"], [data-reduced-motion="true"])) .nt-tok,
  :global(:root:is([data-eco="true"], [data-bg-idle="true"], [data-hq="false"], [data-reduced-motion="true"])) .nt-cursor.blink {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .nt-tok,
    .nt-cursor.blink {
      animation: none;
    }
  }
</style>
