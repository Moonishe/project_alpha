<script lang="ts">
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

<div class="undo-bar glass-surface" role="status" aria-live="polite">
  <div class="ring-wrap" aria-hidden="true">
    <svg viewBox="0 0 26 26" width="26" height="26">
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
    <span class="sec">{secondsLeft}</span>
  </div>

  <div class="copy">
    <span class="label">
      {mode === "delayed" ? "Отправка через" : "Можно отменить отправку"}
      <strong>{secondsLeft} с</strong>
    </span>
    {#if cleanPreview}
      <span class="preview">{cleanPreview}</span>
    {/if}
  </div>

  <div class="actions">
    {#if mode === "delayed"}
      <button type="button" class="send-now" onclick={onsendnow}>Отправить сейчас</button>
    {/if}
    <button type="button" class="cancel-btn" onclick={oncancel}>Отменить</button>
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
    align-items: center;
    gap: 10px;
    margin: 0;
    padding: 8px 10px 8px 11px;
    border-radius: 18px;
    background: var(--glass-bg-elevated, var(--glass-bg));
    backdrop-filter: var(--glass-blur);
    -webkit-backdrop-filter: var(--glass-blur);
    box-shadow:
      inset 0 1px 0 color-mix(in srgb, #fff 28%, transparent),
      0 10px 28px rgb(0 0 0 / 22%);
    animation: undo-pop 180ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .ring-wrap {
    position: relative;
    width: 26px;
    height: 26px;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .ring-wrap svg {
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
    font-size: 10.5px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }

  .copy {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .label {
    font-size: 12.5px;
    color: var(--text);
    white-space: nowrap;
  }

  .preview {
    font-size: 11.5px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }

  .send-now,
  .cancel-btn {
    padding: 6px 11px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition:
      background-color 140ms ease,
      color 140ms ease,
      transform 110ms ease,
      box-shadow 140ms ease;
  }

  .send-now {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    box-shadow: 0 2px 8px color-mix(in srgb, var(--accent) 32%, transparent);
  }

  .send-now:hover {
    filter: brightness(1.06);
    transform: translateY(-0.5px);
  }

  .cancel-btn {
    background: color-mix(in srgb, var(--danger, #e5484d) 14%, transparent);
    border-color: color-mix(in srgb, var(--danger, #e5484d) 36%, transparent);
    color: var(--danger, #e5484d);
  }

  .cancel-btn:hover {
    background: color-mix(in srgb, var(--danger, #e5484d) 24%, transparent);
    transform: translateY(-0.5px);
  }

  .send-now:active,
  .cancel-btn:active {
    transform: scale(0.97);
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
  }
</style>
