<script lang="ts">
  import { onDestroy } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import { desktopAppearance, type DesktopAppearance } from "./desktopAppearance";
  import { glassShine, liquidGlass, squish } from "./liquidGlass";
  import Icon from "./Icon.svelte";
  import { currentTheme } from "./theme";

  let {
    variant = "settings",
  }: {
    variant?: "settings" | "whats-new";
  } = $props();

  const SOURCE_SIDE = 32;
  const DISPLAY_CSS_PX = 16;
  const FRAME_BYTES = SOURCE_SIDE * SOURCE_SIDE * 4;
  const settingsSamples = [
    { label: "Без счётчика", accessible: "Значок без непрочитанных", lightSlot: false, muted: false },
    { label: "9", accessible: "Значок с 9 непрочитанными", lightSlot: false, muted: false },
    { label: "10+", accessible: "Значок со счётчиком 10+", lightSlot: false, muted: false },
  ] as const;
  const whatsNewSamples = [
    { label: "Обычный", accessible: "Обычный значок в трее", lightSlot: false, muted: false },
    { label: "Непрочитанные", accessible: "Значок в трее с непрочитанными", lightSlot: false, muted: false },
    { label: "Светлый · тихий", accessible: "Тихий значок на светлой панели трея", lightSlot: true, muted: true },
  ] as const;
  const samples = $derived(variant === "whats-new" ? whatsNewSamples : settingsSamples);

  function readPhysicalSide(): number {
    const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
      ? Math.max(1, Math.min(4, window.devicePixelRatio))
      : 2;
    return Math.max(DISPLAY_CSS_PX, Math.round(DISPLAY_CSS_PX * dpr));
  }

  let physicalSide = $state(readPhysicalSide());
  let dprGeneration = $state(0);
  let rendered = $state.raw<{
    pixels: Uint8ClampedArray<ArrayBuffer>;
    lightPixels?: Uint8ClampedArray<ArrayBuffer>;
    appearance: DesktopAppearance;
  } | null>(null);
  let status = $state<"loading" | "ready" | "updating" | "error">("loading");
  let retryNonce = $state(0);

  let mounted = true;
  let hasStarted = false;
  let hasRendered = false;
  let inFlight = false;
  let queued: DesktopAppearance | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRetryNonce = 0;

  $effect(() => {
    void dprGeneration;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const dpr = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
    const mql = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onDprChange = () => {
      physicalSide = readPhysicalSide();
      dprGeneration += 1;
    };
    mql.addEventListener?.("change", onDprChange);
    return () => {
      mql.removeEventListener?.("change", onDprChange);
    };
  });

  const displayLight = $derived(rendered ? rendered.appearance.light : $desktopAppearance.light);
  const differsFromAppTheme = $derived(displayLight !== ($currentTheme === "light"));
  const headerCaption = $derived(
    `16 px · ${displayLight ? "светлый" : "тёмный"}${differsFromAppTheme ? " (тема Windows)" : ""}`,
  );

  function cloneAppearance(value: DesktopAppearance): DesktopAppearance {
    return {
      ...value,
      gradient: value.gradient ? [value.gradient[0], value.gradient[1]] : undefined,
    };
  }

  async function pumpQueue() {
    if (!mounted || inFlight || !queued) return;
    const target = queued;
    const targetVariant = variant;
    queued = null;
    inFlight = true;
    status = hasRendered ? "updating" : "loading";
    try {
      const data = await invoke<ArrayBuffer | number[]>("render_tray_preview", target);
      if (!mounted) return;
      const nextPixels = new Uint8ClampedArray(data);
      if (nextPixels.length !== FRAME_BYTES * 3) {
        throw new Error("Invalid tray preview payload");
      }
      let lightPixels: Uint8ClampedArray<ArrayBuffer> | undefined;
      if (targetVariant === "whats-new") {
        if (target.light) {
          lightPixels = nextPixels;
        } else {
          const lightData = await invoke<ArrayBuffer | number[]>("render_tray_preview", {
            ...target,
            light: true,
          });
          if (!mounted) return;
          const parsedLight = new Uint8ClampedArray(lightData);
          if (parsedLight.length === FRAME_BYTES * 3) {
            lightPixels = parsedLight;
          }
        }
      }
      hasRendered = true;
      rendered = { pixels: nextPixels, lightPixels, appearance: target };
      status = queued ? "updating" : "ready";
    } catch {
      if (!mounted) return;
      status = "error";
    } finally {
      inFlight = false;
      if (mounted && queued && debounceTimer === null) void pumpQueue();
    }
  }

  function scheduleRender(next: DesktopAppearance, immediate: boolean) {
    queued = cloneAppearance(next);
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (immediate) {
      void pumpQueue();
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void pumpQueue();
    }, 65);
  }

  $effect(() => {
    const snapshot = $desktopAppearance;
    const nonce = retryNonce;
    void variant;
    const forceImmediate = !hasStarted || nonce !== lastRetryNonce;
    hasStarted = true;
    lastRetryNonce = nonce;
    scheduleRender(snapshot, forceImmediate);
  });

  onDestroy(() => {
    mounted = false;
    queued = null;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  });

  type PaintPayload = {
    frame: Uint8ClampedArray<ArrayBuffer> | undefined;
    side: number;
    pixelated: boolean;
  };

  function paint(canvas: HTMLCanvasElement, initial: PaintPayload) {
    const context = canvas.getContext("2d");
    const scratch = document.createElement("canvas");
    scratch.width = SOURCE_SIDE;
    scratch.height = SOURCE_SIDE;
    const scratchCtx = scratch.getContext("2d");

    const update = ({ frame, side, pixelated }: PaintPayload) => {
      if (!frame || !context) return;
      if (side === SOURCE_SIDE) {
        context.clearRect(0, 0, side, side);
        context.putImageData(new ImageData(frame, SOURCE_SIDE, SOURCE_SIDE), 0, 0);
        return;
      }
      if (!scratchCtx) return;
      scratchCtx.putImageData(new ImageData(frame, SOURCE_SIDE, SOURCE_SIDE), 0, 0);
      context.clearRect(0, 0, side, side);
      context.imageSmoothingEnabled = !pixelated;
      if (!pixelated && "imageSmoothingQuality" in context) {
        context.imageSmoothingQuality = "high";
      }
      context.drawImage(scratch, 0, 0, SOURCE_SIDE, SOURCE_SIDE, 0, 0, side, side);
    };
    update(initial);
    return { update };
  }
</script>

<section
  class="card-group tray-preview-card"
  aria-label="Предпросмотр трея Windows"
  aria-busy={status === "loading" || status === "updating"}
>
  <div class="pref-row compact wrap tray-head">
    <span class="pref-title">Трей Windows</span>
    <span class="pref-note">{headerCaption}</span>
  </div>

  <div class="tray-stage">
    {#if status === "error" && !rendered}
      <div class="tray-error-box" role="status">
        <span class="pref-note">Предпросмотр трея недоступен.</span>
        <button
          type="button"
          class="ghost compact-reset tray-retry-btn"
          use:squish={{ scale: 0.94 }}
          onclick={() => (retryNonce += 1)}
        >
          <Icon name="refresh" size={13} />
          <span>Повторить</span>
        </button>
      </div>
    {:else}
      <div
        class="tray-taskbar glass-surface"
        data-taskbar-theme={displayLight ? "light" : "dark"}
        use:liquidGlass={{ radius: 14, tier: "capsule", chromatic: true }}
        use:glassShine
      >
        <div class="tray-samples">
          {#each samples as sample, i (sample.label)}
            {@const frameSource =
              sample.lightSlot && rendered?.lightPixels
                ? rendered.lightPixels.subarray(0, FRAME_BYTES)
                : rendered?.pixels.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)}
            <div class="tray-sample">
              {#if rendered}
                <div
                  class="tray-slot"
                  class:tray-slot-light={sample.lightSlot}
                  class:tray-slot-muted={sample.muted}
                  role="img"
                  aria-label={sample.accessible}
                >
                  <canvas
                    width={physicalSide}
                    height={physicalSide}
                    class:pixelated={rendered.appearance.icon === "upixel"}
                    aria-hidden="true"
                    use:paint={{
                      frame: frameSource,
                      side: physicalSide,
                      pixelated: rendered.appearance.icon === "upixel",
                    }}
                  ></canvas>
                </div>
              {:else}
                <div class="tray-slot tray-skeleton" aria-hidden="true"></div>
              {/if}
              <span class="tray-label">{sample.label}</span>
            </div>
          {/each}
        </div>
      </div>

      <div class="tray-status-bar" role="status" aria-live="polite">
        {#if status === "loading"}
          <span class="pref-note">Загрузка предпросмотра…</span>
        {:else if status === "updating"}
          <span class="pref-note">Обновление…</span>
        {:else if status === "error"}
          <span class="pref-note tray-err-text">Не удалось обновить предпросмотр.</span>
          <button
            type="button"
            class="ghost compact-reset tray-retry-btn"
            use:squish={{ scale: 0.94 }}
            onclick={() => (retryNonce += 1)}
          >
            <Icon name="refresh" size={13} />
            <span>Повторить</span>
          </button>
        {/if}
      </div>
    {/if}
  </div>
</section>

<style>
  .tray-head {
    cursor: default;
  }

  .tray-stage {
    padding: 9px var(--row-pad-x, 12px) 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .tray-taskbar {
    position: relative;
    border-radius: var(--radius-control, 12px);
    padding: 10px 10px 8px;
    transition: background-color 180ms ease;
  }

  .tray-taskbar[data-taskbar-theme="dark"] {
    --glass-rgb: 21 27 38;
    --glass-surface-alpha: 0.84;
    --glass-panel-solid: #171d28;
    --contour-top: rgb(255 255 255 / 32%);
    --contour-edge: rgb(255 255 255 / 14%);
    --contour-bottom: rgb(0 0 0 / 48%);
    color: #e8eef8;
  }

  .tray-taskbar[data-taskbar-theme="light"] {
    --glass-rgb: 237 243 251;
    --glass-surface-alpha: 0.88;
    --glass-panel-solid: #edf3fb;
    --contour-top: rgb(255 255 255 / 92%);
    --contour-edge: rgb(15 28 46 / 16%);
    --contour-bottom: rgb(15 28 46 / 14%);
    color: #1c2838;
  }

  .tray-samples {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .tray-sample {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 0;
    padding: 5px 4px 3px;
    border-radius: calc(var(--radius-control, 10px) - 2px);
    text-align: center;
    background: color-mix(in srgb, currentColor 6%, transparent);
  }

  .tray-slot {
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 6px;
  }

  .tray-skeleton {
    width: 16px;
    height: 16px;
    border-radius: 4px;
    background: color-mix(in srgb, currentColor 16%, transparent);
  }

  canvas {
    display: block;
    width: 16px;
    height: 16px;
  }

  canvas.pixelated {
    image-rendering: pixelated;
  }

  .tray-label {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.25;
    color: color-mix(in srgb, currentColor 76%, transparent);
    overflow-wrap: anywhere;
  }

  .tray-status-bar {
    min-height: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .tray-status-bar:empty {
    display: none;
  }

  .tray-error-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 2px;
  }

  .tray-err-text {
    color: var(--danger);
  }

  .tray-retry-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  @container settings-stage (max-width: 440px) {
    .tray-samples {
      grid-template-columns: repeat(auto-fit, minmax(84px, 1fr));
    }
  }

  :global(:root[data-reduced-motion="true"]) .tray-taskbar,
  :global(:root[data-eco="true"]) .tray-taskbar,
  :global(:root[data-hq="false"]) .tray-taskbar {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .tray-taskbar {
      transition: none;
    }
  }
  .tray-slot-light {
    background: #f3f6fb;
    border-color: rgb(15 23 42 / 14%);
  }

  .tray-slot-muted canvas {
    opacity: 0.72;
  }
</style>
