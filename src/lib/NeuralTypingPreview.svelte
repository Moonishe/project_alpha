<script lang="ts">
  import NeuralText from "./NeuralText.svelte";
  import { settings, type NeuralTypingSettings } from "./settings.svelte";

  const DEFAULT_SAMPLE =
    "Привет! Это живая анимация тайпинга: плавное свечение, упругие буквы и магнитный курсор";

  let {
    config: configProp,
    sampleText = DEFAULT_SAMPLE,
  }: {
    config?: NeuralTypingSettings;
    sampleText?: string;
  } = $props();
  const config = $derived(configProp ?? settings.neuralTyping);

  let manualReplay = $state(0);
  let previewSide = $state<"in" | "out">("in");
  let inBtnEl = $state<HTMLButtonElement | null>(null);
  let outBtnEl = $state<HTMLButtonElement | null>(null);

  function selectSide(side: "in" | "out", moveFocus = false) {
    previewSide = side;
    manualReplay += 1;
    if (moveFocus) {
      (side === "in" ? inBtnEl : outBtnEl)?.focus();
    }
  }

  function onSideKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      selectSide(previewSide === "in" ? "out" : "in", true);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      selectSide(previewSide === "out" ? "in" : "out", true);
    } else if (e.key === "Home") {
      e.preventDefault();
      selectSide("in", true);
    } else if (e.key === "End") {
      e.preventDefault();
      selectSide("out", true);
    }
  }

  // Snapshot key properties so any preset/slider tweak in Settings replays live.
  const configSig = $derived(
    JSON.stringify([
      config.enabled,
      config.preset,
      config.cps,
      config.maxSec,
      config.glyphMs,
      config.blurLevel,
      config.moveDir,
      config.movePx,
      config.spring,
      config.scaleFrom,
      config.rotateDeg,
      config.scramble,
      config.scrambleScript,
      config.glow,
      config.glowColor,
      config.byWords,
      config.cursorStyle,
      config.cursorBlink,
      config.jitter,
      config.punctPause,
      config.animateOutgoing,
    ]),
  );
</script>

<div class="nt-preview">
  <div class="nt-preview-head">
    <span class="nt-preview-label">Предпросмотр</span>
    <div class="nt-preview-actions">
      <div class="nt-side-toggle" role="radiogroup" aria-label="Тип сообщения для предпросмотра">
        <button
          type="button"
          role="radio"
          aria-checked={previewSide === "in"}
          tabindex={previewSide === "in" ? 0 : -1}
          bind:this={inBtnEl}
          class="nt-side-pill"
          class:on={previewSide === "in"}
          onclick={() => selectSide("in")}
          onkeydown={onSideKeyDown}
        >
          Входящее
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={previewSide === "out"}
          tabindex={previewSide === "out" ? 0 : -1}
          bind:this={outBtnEl}
          class="nt-side-pill"
          class:on={previewSide === "out"}
          onclick={() => selectSide("out")}
          onkeydown={onSideKeyDown}
        >
          Исходящее
        </button>
      </div>
      <button type="button" class="nt-replay" onclick={() => (manualReplay += 1)}>Повторить</button>
    </div>
  </div>
  <div class="nt-bubble-wrap" class:out={previewSide === "out"}>
    <div class="nt-bubble" class:out={previewSide === "out"}>
      {#key `${configSig}:${previewSide}:${manualReplay}`}
        <NeuralText text={sampleText} {config} />
      {/key}
      <span class="nt-meta">19:24</span>
    </div>
  </div>
</div>

<style>
  .nt-preview {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 6px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 11%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 72%, rgb(10 14 22 / 64%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .nt-preview {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  .nt-preview-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  .nt-preview-label {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .nt-preview-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
    gap: 6px;
  }

  .nt-side-toggle {
    display: inline-flex;
    flex-wrap: wrap;
    padding: 2px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
  }

  .nt-side-pill {
    padding: 2px 8px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .nt-side-pill.on {
    background: var(--accent);
    color: var(--accent-text);
  }

  .nt-replay {
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .nt-replay:hover {
    background: var(--bg-hover);
    border-color: var(--accent);
  }

  .nt-bubble-wrap {
    display: flex;
    justify-content: flex-start;
  }

  .nt-bubble-wrap.out {
    justify-content: flex-end;
  }

  .nt-bubble {
    max-width: 100%;
    padding: 6px 10px;
    border-radius: var(--bubble-radius, 18px) var(--bubble-radius, 18px) var(--bubble-radius, 18px) var(--bubble-inner-radius, 6px);
    background: var(--bubble-in, var(--bg-input));
    color: var(--text);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    transition: border-radius 180ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .nt-bubble.out {
    border-radius: var(--bubble-radius, 18px) var(--bubble-radius, 18px) var(--bubble-inner-radius, 6px) var(--bubble-radius, 18px);
    background: var(--bubble-out, #2b5278);
    color: var(--bubble-out-text, #fff);
  }

  :global(:root[data-theme="light"]) .nt-bubble.out {
    background: var(--bubble-out, #d9e7f8);
    color: var(--bubble-out-text, var(--text));
  }

  .nt-meta {
    display: inline-block;
    margin-left: 8px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    vertical-align: bottom;
  }

  .nt-bubble.out .nt-meta {
    color: rgb(255 255 255 / 68%);
  }

  :global(:root[data-theme="light"]) .nt-bubble.out .nt-meta {
    color: inherit;
  }

  :global(:root[data-reduced-motion="true"]) .nt-side-pill,
  :global(:root[data-reduced-motion="true"]) .nt-replay,
  :global(:root[data-reduced-motion="true"]) .nt-bubble {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .nt-side-pill,
    .nt-replay,
    .nt-bubble {
      transition: none;
    }
  }
</style>
