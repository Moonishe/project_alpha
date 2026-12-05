<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    cipherGlyphAt,
    cursorGlyph,
    effectiveCps,
    glowPalette,
    groupTokensIntoWords,
    isNeuralMotionReduced,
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

  const reduced = $derived(!config.enabled || isNeuralMotionReduced() || text.length === 0);
  const tokens = $derived(tokenizeNeuralText(text, config.byWords));
  const palette = $derived(glowPalette(config.glowColor));
  const cursorText = $derived(cursorGlyph(config.cursorStyle));

  let revealedCount = $state(0);
  let frameTick = $state(0);
  let finished = $state(false);
  let completed = $state(false);
  let completedNotified = false;
  let rafId = 0;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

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
    cancelAnimationFrame(rafId);
    clearSettleTimer();
    completedNotified = false;
    completed = false;

    const total = tokens.length;
    if (reduced || total === 0) {
      revealedCount = total;
      finished = true;
      queueMicrotask(() => notifyComplete());
      return;
    }

    revealedCount = 0;
    finished = false;
    frameTick = 0;

    const cps = effectiveCps(total, config);
    let lastTime = performance.now();
    let accMs = 0;
    let nextDelay = tokenDelayMs(tokens[0] ?? "", cps, config, 0);

    const step = (now: number) => {
      const dt = Math.min(80, Math.max(0, now - lastTime));
      lastTime = now;
      accMs += dt;
      if (config.scramble) frameTick += 1;

      while (accMs >= nextDelay && revealedCount < total) {
        accMs -= nextDelay;
        revealedCount += 1;
        if (revealedCount < total) {
          nextDelay = tokenDelayMs(tokens[revealedCount] ?? "", cps, config, revealedCount);
        }
      }

      if (revealedCount >= total) {
        finished = true;
        // Let the final ink-bloom settle before notifying parent.
        const settleMs = Math.max(80, Math.min(350, config.glyphMs * 4));
        clearSettleTimer();
        settleTimer = setTimeout(() => {
          settleTimer = null;
          notifyComplete();
        }, settleMs);
        return;
      }

      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(rafId);
      clearSettleTimer();
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(rafId);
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
    class:nt-no-blur={config.blurLevel <= 0}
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
            {@const isFresh = age < 4}
            {@const offset = moveOffset(config.moveDir, config.movePx, item.index)}
            {@const scrambled =
              config.scramble && age === 0 && !finished && item.tok.trim().length > 0}
            <span
              class="nt-tok"
              class:fresh={isFresh && config.glow > 0}
              style:--nt-dx="{offset.x}px"
              style:--nt-dy="{offset.y}px"
            >{scrambled ? cipherGlyphAt(item.index, frameTick) : item.tok}</span>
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

  .nt-root.grow {
    transition: min-height 140ms ease;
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
    display: inline-block;
    white-space: pre;
    animation: nt-ink-bloom var(--nt-dur, 200ms) var(--nt-ease, cubic-bezier(0.22, 1.4, 0.36, 1)) both;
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
    animation: nt-cursor-blink 780ms ease-in-out infinite;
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

  :global(:root[data-eco="true"]) .nt-tok,
  :global(:root[data-eco="true"]) .nt-cursor.blink {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .nt-tok,
    .nt-cursor.blink {
      animation: none;
    }
  }
</style>
