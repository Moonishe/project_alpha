<script lang="ts">
  import { liquidGlass } from "./liquidGlass";
  let {
    mode,
    remainingMs,
    totalMs,
    previewText,
    onsendnow,
    oncancel,
  }: {
    mode: "delayed" | "revoke";
    remainingMs: number;
    totalMs: number;
    previewText: string;
    onsendnow: () => void;
    oncancel: () => void;
  } = $props();

  const RADIUS = 10;
  const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

  const progress = $derived.by(() => {
    if (totalMs <= 0) return 0;
    return Math.max(0, Math.min(1, remainingMs / totalMs));
  });

  const dashOffset = $derived(CIRCUMFERENCE * (1 - progress));
  const secondsLeft = $derived(Math.max(1, Math.ceil(remainingMs / 1000)));
  const cleanPreview = $derived(previewText.replace(/\s+/g, " ").trim());
</script>

<div class="undo-bar glass-surface" use:liquidGlass={{ radius: 18, tier: "bar" }}>
  <div class="ring-wrap" role="timer" aria-label={`Осталось ${secondsLeft} с`}>
    <svg viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">
      <circle class="ring-track" cx="13" cy="13" r={RADIUS} />
      <circle
        class="ring-fill"
        cx="13"
        cy="13"
        r={RADIUS}
        stroke-dasharray={CIRCUMFERENCE}
        stroke-dashoffset={dashOffset}
      />
    </svg>
    <span class="sec" aria-hidden="true">{secondsLeft}</span>
  </div>

  <div class="copy">
    <span class="label" role="status">
      {mode === "delayed" ? "Ожидает отправки" : "Можно отменить отправку"}
    </span>
    {#if cleanPreview}
      <span class="preview">{cleanPreview}</span>
    {/if}
  </div>

  <div class="actions">
    {#if mode === "delayed"}
      <button type="button" class="send-now" onclick={onsendnow}>Отправить сейчас</button>
    {/if}
    <button type="button" class="cancel-btn" class:revoke={mode === "revoke"} onclick={oncancel}>Отменить</button>
  </div>
</div>

<style>
  @keyframes undo-pop {
    from {
      transform: translateY(8px) scale(0.985);
    }
    to {
      transform: translateY(0) scale(1);
    }
  }

  .undo-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    margin: 0;
    padding: 8px 12px;
    border-radius: 18px;
    background-color: var(--glass-bg-elevated, var(--glass-bg));
    box-shadow:
      inset 0 1px 0 color-mix(in srgb, #fff 28%, transparent),
      0 10px 28px rgb(0 0 0 / 22%);
    animation: undo-pop 180ms cubic-bezier(0.22, 1, 0.36, 1);
    animation-duration: calc(180ms * var(--anim-speed-scale, 1));
  }

  :global(:root[data-theme="light"]) .undo-bar {
    background-color: var(--glass-bg-elevated, rgb(255 255 255 / 88%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 90%),
      var(--glass-shadow);
  }

  .ring-wrap {
    position: relative;
    width: calc(26px * var(--text-scale, var(--scale, 1)));
    height: calc(26px * var(--text-scale, var(--scale, 1)));
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .ring-wrap svg {
    width: 100%;
    height: 100%;
    transform: rotate(-90deg);
  }

  .ring-track {
    fill: none;
    stroke: color-mix(in srgb, var(--text) 16%, transparent);
    stroke-width: 2.5;
  }

  .ring-fill {
    fill: none;
    stroke: var(--accent);
    stroke-width: 2.5;
    stroke-linecap: round;
    transition: stroke-dashoffset 100ms linear;
  }

  .sec {
    position: absolute;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }

  .copy {
    min-width: 0;
    flex: 1 1 130px;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .label {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    line-height: 1.3;
    overflow-wrap: anywhere;
  }

  .preview {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 6px;
    margin-inline-start: auto;
    max-width: 100%;
  }

  .send-now,
  .cancel-btn {
    padding: 6px 12px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid var(--contour-edge);
    background: transparent;
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition:
      background-color 140ms ease,
      border-color 140ms ease,
      color 140ms ease,
      filter 140ms ease,
      transform 110ms ease;
  }

  .send-now {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .send-now:hover {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .send-now:hover {
    filter: brightness(0.95);
  }

  .cancel-btn {
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    border-color: color-mix(in srgb, var(--danger, #e5484d) 36%, transparent);
    color: var(--danger, #e5484d);
  }

  .cancel-btn:hover {
    background: color-mix(in srgb, var(--danger, #e5484d) 24%, transparent);
  }

  :global(:root[data-theme="light"]) .cancel-btn {
    background: color-mix(in srgb, var(--danger) 10%, rgb(255 255 255 / 80%));
    border-color: color-mix(in srgb, var(--danger) 32%, transparent);
    color: var(--danger);
  }

  :global(:root[data-theme="light"]) .cancel-btn:hover {
    background: color-mix(in srgb, var(--danger) 16%, rgb(255 255 255 / 88%));
  }

  .send-now:active,
  .cancel-btn:active {
    transform: scale(0.97);
  }

  .actions button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  :global(:root[data-eco="true"]) .undo-bar,
  :global(:root[data-reduced-motion="true"]) .undo-bar {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .ring-fill,
  :global(:root[data-reduced-motion="true"]) .send-now,
  :global(:root[data-reduced-motion="true"]) .cancel-btn {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .send-now:active,
  :global(:root[data-reduced-motion="true"]) .cancel-btn:active {
    transform: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .undo-bar {
      animation: none;
    }
    .ring-fill,
    .send-now,
    .cancel-btn {
      transition: none;
    }
    .send-now:active,
    .cancel-btn:active {
      transform: none;
    }
  }
</style>
