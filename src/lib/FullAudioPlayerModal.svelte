<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onDestroy, onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";
  import { mediaKeyBlocked } from "./mediaOverlay";
  import { portalToOverlays } from "./portal";
  import {
    findActiveLyricIndex,
    formatLyricTimestamp,
    lyricsTrackKey,
    parseSyncedLyrics,
    syncedLyricsStore,
    type LyricLine,
  } from "./syncedLyrics";

  let {
    title,
    artist = "",
    coverUrl = "",
    allowLyrics = true,
    playing = false,
    position = 0,
    duration = 0,
    playbackRate = 1,
    ontoggle,
    onseek,
    onrate,
    onclose,
  }: {
    title: string;
    artist?: string;
    coverUrl?: string;
    allowLyrics?: boolean;
    playing?: boolean;
    position?: number;
    duration?: number;
    playbackRate?: number;
    ontoggle: () => void;
    onseek: (seconds: number) => void;
    onrate: () => void;
    onclose: () => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let adaptiveAccent = $state<string>("");
  let adaptivePlayIcon = $state<string>("var(--accent-text, #fff)");
  let lyrics = $state<string>("");
  let syncedLines = $state<LyricLine[]>([]);
  let lyricsEl = $state<HTMLDivElement>();
  let lyricsState = $state<"idle" | "loading" | "loaded" | "empty" | "error">("idle");
  let lyricsError = $state<string>("");
  let lyricsAbort: AbortController | null = null;
  let seeking = $state(false);
  let seekValue = $state(0);
  let manualScrollPauseUntil = 0;
  let lastAutoScrolledIdx = -1;
  const displayPosition = $derived(seeking ? seekValue : position);
  const activeLyricIndex = $derived(findActiveLyricIndex(syncedLines, displayPosition));
  const currentLyricsKey = $derived.by(() => {
    const { artistName, trackName } = parseTrackMeta(title, artist);
    return trackName ? lyricsTrackKey(artistName, trackName) : "";
  });

  function fmt(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function srgbLuminance(r: number, g: number, b: number): number {
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function contrastPlayIconColor(avgR: number, avgG: number, avgB: number): string {
    // Match .fap-play: 84% sampled accent mixed with black; pick whichever ink yields higher WCAG contrast.
    const bgLum = srgbLuminance(avgR * 0.84, avgG * 0.84, avgB * 0.84);
    const darkInkLum = srgbLuminance(6, 18, 31); // #06121f
    const contrastWhite = (1.0 + 0.05) / (bgLum + 0.05);
    const contrastDark = (Math.max(bgLum, darkInkLum) + 0.05) / (Math.min(bgLum, darkInkLum) + 0.05);
    return contrastDark > contrastWhite ? "#06121f" : "#fff";
  }

  $effect(() => {
    const url = coverUrl;
    if (!url || typeof document === "undefined") {
      adaptiveAccent = "";
      adaptivePlayIcon = "var(--accent-text, #fff)";
      return;
    }
    let cancelled = false;
    const img = new Image();
    if (!/^(?:asset:|blob:|data:|tauri:)/i.test(url)) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => {
      if (cancelled) return;
      let canvas: HTMLCanvasElement | null = null;
      try {
        canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          adaptiveAccent = "";
          adaptivePlayIcon = "var(--accent-text, #fff)";
          return;
        }
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 128) continue;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          count += 1;
        }
        if (!cancelled && count > 0) {
          const avgR = Math.round(r / count);
          const avgG = Math.round(g / count);
          const avgB = Math.round(b / count);
          adaptiveAccent = `rgb(${avgR} ${avgG} ${avgB})`;
          adaptivePlayIcon = contrastPlayIconColor(avgR, avgG, avgB);
        }
      } catch {
        // Tainted canvas or unsupported environment: fall back to theme accent.
        if (!cancelled) {
          adaptiveAccent = "";
          adaptivePlayIcon = "var(--accent-text, #fff)";
        }
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    };
    img.onerror = () => {
      if (!cancelled) {
        adaptiveAccent = "";
        adaptivePlayIcon = "var(--accent-text, #fff)";
      }
    };
    img.src = url;
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      img.src = "";
    };
  });

  // Reset lyrics & seek drag state whenever track identity changes so Track A never lingers on Track B.
  $effect(() => {
    void title;
    void artist;
    void allowLyrics;
    const key = currentLyricsKey;
    seeking = false;
    seekValue = 0;
    manualScrollPauseUntil = 0;
    lastAutoScrolledIdx = -1;
    lyricsAbort?.abort();
    lyricsAbort = null;
    lyricsError = "";
    const cached = allowLyrics && key ? syncedLyricsStore.get(key) : undefined;
    if (cached && cached.status === "loaded" && (cached.synced.length > 0 || cached.plain)) {
      syncedLines = cached.synced;
      lyrics = cached.plain;
      lyricsState = "loaded";
    } else if (cached && cached.status === "empty") {
      syncedLines = [];
      lyrics = "";
      lyricsState = "empty";
    } else {
      syncedLines = [];
      lyrics = "";
      lyricsState = "idle";
    }
  });

  // Auto-scroll active synced lyric line into view unless user manually scrolled recently.
  $effect(() => {
    const idx = activeLyricIndex;
    const container = lyricsEl;
    if (!container || syncedLines.length === 0 || idx < 0 || idx === lastAutoScrolledIdx) return;
    if (Date.now() < manualScrollPauseUntil) return;
    const target = container.querySelector<HTMLElement>(`[data-lyric-index="${idx}"]`);
    if (!target) return;
    lastAutoScrolledIdx = idx;
    const reduceMotion =
      document.documentElement.dataset.reducedMotion === "true" ||
      document.documentElement.dataset.eco === "true" ||
      (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    target.scrollIntoView?.({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
  });

  function pauseAutoScroll() {
    manualScrollPauseUntil = Date.now() + 4000;
  }

  function seekToLyric(timeSec: number) {
    manualScrollPauseUntil = 0;
    lastAutoScrolledIdx = -1;
    seeking = false;
    onseek(timeSec);
  }

  function parseTrackMeta(rawTitle: string, rawArtist: string): { artistName: string; trackName: string } {
    const clean = rawTitle.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
    if (rawArtist.trim()) {
      return { artistName: rawArtist.trim(), trackName: clean };
    }
    const dash = clean.split(/\s+[-–—]\s+/);
    if (dash.length >= 2) {
      return { artistName: dash[0].trim(), trackName: dash.slice(1).join(" - ").trim() };
    }
    return { artistName: "", trackName: clean };
  }

  const LYRICS_TIMEOUT_MS = 10_000;

  /** Click-only LRCLIB lyrics lookup (strictly never fires automatically). */
  async function loadLyrics() {
    if (!allowLyrics || lyricsState === "loading") return;
    const { artistName, trackName } = parseTrackMeta(title, artist);
    if (!trackName) {
      syncedLines = [];
      lyrics = "";
      lyricsState = "empty";
      return;
    }
    const cacheKey = lyricsTrackKey(artistName, trackName);
    const cached = syncedLyricsStore.get(cacheKey);
    if (cached && cached.status === "loaded" && (cached.synced.length > 0 || cached.plain)) {
      syncedLines = cached.synced;
      lyrics = cached.plain;
      lyricsError = "";
      lyricsState = "loaded";
      return;
    }

    lyricsAbort?.abort();
    const ac = new AbortController();
    lyricsAbort = ac;
    lyricsState = "loading";
    lyricsError = "";
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, LYRICS_TIMEOUT_MS);
    try {
      const params = new URLSearchParams({ track_name: trackName });
      if (artistName) params.set("artist_name", artistName);
      if (duration > 1) params.set("duration", String(Math.round(duration)));
      const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
        signal: ac.signal,
        headers: { Accept: "application/json" },
      });
      if (lyricsAbort !== ac) return;
      if (ac.signal.aborted && !timedOut) return;
      if (res.status === 404) {
        syncedLines = [];
        lyrics = "";
        lyricsState = "empty";
        syncedLyricsStore.set({
          key: cacheKey,
          synced: [],
          plain: "",
          status: "empty",
          error: "",
          fetchedAt: Date.now(),
        });
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { plainLyrics?: string; syncedLyrics?: string };
      if (lyricsAbort !== ac) return;
      const parsedSynced = parseSyncedLyrics(data.syncedLyrics);
      const plainText = (data.plainLyrics || data.syncedLyrics || "").trim();
      if (parsedSynced.length === 0 && !plainText) {
        syncedLines = [];
        lyrics = "";
        lyricsState = "empty";
        syncedLyricsStore.set({
          key: cacheKey,
          synced: [],
          plain: "",
          status: "empty",
          error: "",
          fetchedAt: Date.now(),
        });
      } else {
        syncedLines = parsedSynced;
        lyrics = plainText;
        lyricsState = "loaded";
        lastAutoScrolledIdx = -1;
        syncedLyricsStore.set({
          key: cacheKey,
          synced: parsedSynced,
          plain: plainText,
          status: "loaded",
          error: "",
          fetchedAt: Date.now(),
        });
      }
    } catch (err) {
      if (lyricsAbort !== ac) return;
      if (ac.signal.aborted && !timedOut) return;
      lyricsError = timedOut
        ? "Превышено время ожидания"
        : err instanceof Error
          ? err.message
          : String(err);
      lyricsState = "error";
    } finally {
      clearTimeout(timeoutId);
      if (lyricsAbort === ac) lyricsAbort = null;
    }
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    const clearSeeking = () => {
      if (seeking) seeking = false;
    };
    window.addEventListener("pointerup", clearSeeking);
    window.addEventListener("pointercancel", clearSeeking);
    return () => {
      window.removeEventListener("pointerup", clearSeeking);
      window.removeEventListener("pointercancel", clearSeeking);
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  onDestroy(() => {
    lyricsAbort?.abort();
    lyricsAbort = null;
  });

  function onkeydown(event: KeyboardEvent) {
    if ((event.key !== "Escape" && event.key !== "Tab") || mediaKeyBlocked(event, box)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="fap-wrap" use:portalToOverlays>
  <div class="fap-backdrop" role="presentation" onclick={onclose}></div>
  <div
    class="fap-modal glass-panel-static"
    role="dialog"
    aria-modal="true"
    aria-label="Аудиоплеер"
    tabindex="-1"
    bind:this={box}
    style:--fap-accent={adaptiveAccent || "var(--accent)"}
    style:--fap-play-fg={adaptivePlayIcon}
    use:liquidGlass={{ radius: 24, tier: "panel" }}
  >
    <header class="fap-head">
      <div class="fap-badge">
        <Icon name="music" size={16} />
        <span>Аудиоплеер</span>
      </div>
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="fap-body">
      <div class="fap-hero">
        <div class="fap-cover">
          {#if coverUrl}
            <img src={coverUrl} alt="" />
          {:else}
            <Icon name="music" size={44} />
          {/if}
        </div>
        <div class="fap-meta">
          <h3 class="fap-title" {title}>{title || "Аудиозапись"}</h3>
          {#if artist}
            <p class="fap-artist" title={artist}>{artist}</p>
          {/if}
        </div>
      </div>

      <div class="fap-seek">
        <input
          class="os-range"
          use:rangeFill={[displayPosition, duration]}
          aria-valuetext="{fmt(displayPosition)} из {fmt(duration)}"
          disabled={duration <= 0}
          type="range"
          min="0"
          max={Math.max(1, duration)}
          step="0.25"
          value={Math.min(displayPosition, Math.max(1, duration))}
          aria-label="Позиция воспроизведения"
          onpointerdown={() => {
            seeking = true;
            seekValue = position;
          }}
          oninput={(e) => {
            seeking = true;
            seekValue = Number(e.currentTarget.value);
          }}
          onchange={(e) => {
            const next = Number(e.currentTarget.value);
            seeking = false;
            onseek(next);
          }}
          onpointercancel={() => {
            seeking = false;
          }}
          onlostpointercapture={() => {
            seeking = false;
          }}
          onblur={() => {
            seeking = false;
          }}
        />
        <div class="fap-times">
          <span>{fmt(displayPosition)}</span>
          <span>{fmt(duration)}</span>
        </div>
      </div>

      <div class="fap-controls">
        <button type="button" class="fap-pill" aria-label={`Скорость воспроизведения ${playbackRate}×`} use:squish={{ scale: 0.94 }} onclick={onrate}>
          {playbackRate}×
        </button>
        <button
          type="button"
          class="fap-play"
          aria-label={playing ? "Пауза" : "Воспроизвести"}
          use:squish={{ scale: 0.92 }}
          onclick={ontoggle}
        >
          <Icon name={playing ? "pause" : "play"} size={22} tone="solid" />
        </button>
        {#if allowLyrics}
          <button
            type="button"
            class="fap-pill"
            title="Найти текст по названию трека в LRCLIB"
            disabled={lyricsState === "loading"}
            use:squish={{ scale: 0.94 }}
            onclick={() => void loadLyrics()}
          >
            {lyricsState === "loading" ? "Поиск…" : "Текст песни"}
          </button>
        {/if}
      </div>

      {#if lyricsState === "loaded"}
        <div
          class="fap-lyrics"
          class:synced={syncedLines.length > 0}
          role="region"
          aria-label="Текст песни"
          bind:this={lyricsEl}
          onwheel={pauseAutoScroll}
          ontouchmove={pauseAutoScroll}
          onscroll={() => { if (lyricsEl && lyricsEl.matches(":hover")) pauseAutoScroll(); }}
        >
          {#if syncedLines.length > 0}
            <ul class="fap-lyrics-list">
              {#each syncedLines as line, idx (`${line.timeSec}-${idx}`)}
                <li>
                  <button
                    type="button"
                    class="fap-lyric-line"
                    class:active={idx === activeLyricIndex}
                    aria-current={idx === activeLyricIndex ? "true" : undefined}
                    data-lyric-index={idx}
                    data-lyric-time={line.timeSec}
                    onclick={() => seekToLyric(line.timeSec)}
                  >
                    <span class="fap-lyric-time">{formatLyricTimestamp(line.timeSec)}</span>
                    <span class="fap-lyric-text">{line.text}</span>
                  </button>
                </li>
              {/each}
            </ul>
          {:else}
            <pre>{lyrics}</pre>
          {/if}
        </div>
      {:else if lyricsState === "empty"}
        <p class="fap-note">Текст песни в LRCLIB не найден.</p>
      {:else if lyricsState === "error"}
        <p class="fap-note err">Не удалось загрузить текст: {lyricsError}</p>
      {/if}
    </div>
  </div>
</div>

<style>
  .fap-wrap {
    pointer-events: auto;
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .fap-backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim, rgb(5 10 18 / 56%));
    -webkit-backdrop-filter: blur(6px);
    backdrop-filter: blur(6px);
  }
  :global(:root[data-eco="true"]) .fap-backdrop,
  :global(:root[data-hq="false"]) .fap-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
  .fap-modal {
    position: relative;
    z-index: 1;
    isolation: isolate;
    width: min(420px, 100%);
    max-height: min(620px, calc(100dvh - 32px));
    overflow: hidden;
    padding: 18px 20px;
    border-radius: var(--radius-sheet, 20px);
    border: 1px solid var(--contour-edge);
    box-shadow: var(--glass-shadow);
    display: flex;
    flex-direction: column;
    gap: 14px;
    outline: none;
    animation: ui-dialog-in calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
    background:
      radial-gradient(280px 180px at 50% 0%, color-mix(in srgb, var(--fap-accent, var(--accent)) 26%, transparent), transparent 72%),
      var(--glass-panel-solid, var(--glass-bg-elevated, var(--bg-raised, #151c26)));
  }
  .fap-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .fap-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .fap-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }
  .fap-hero {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .fap-cover {
    width: 84px;
    height: 84px;
    border-radius: 16px;
    overflow: hidden;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--fap-accent, var(--accent)) 22%, var(--bg-raised));
    color: var(--text);
  }
  .fap-cover img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .fap-meta {
    min-width: 0;
    flex: 1;
  }
  .fap-title {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 650;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fap-artist {
    margin: 4px 0 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fap-seek input[type="range"] {
    width: 100%;
    --range-accent: color-mix(in srgb, var(--accent) 70%, var(--fap-accent, var(--accent)));
  }
  .fap-times {
    display: flex;
    justify-content: space-between;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .fap-controls {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 12px;
  }
  .fap-controls > :first-child {
    justify-self: end;
  }
  .fap-controls > .fap-pill:last-child {
    justify-self: start;
  }
  .fap-play {
    width: 50px;
    height: 50px;
    border-radius: 50%;
    border: none;
    background: color-mix(in srgb, var(--fap-accent, var(--accent)) 84%, #000);
    color: var(--fap-play-fg, var(--accent-text, #fff));
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .fap-pill {
    max-width: 100%;
    overflow-wrap: anywhere;
    border: 1px solid color-mix(in srgb, var(--fg, var(--text)) 14%, transparent);
    background: color-mix(in srgb, var(--fg, var(--text)) 8%, transparent);
    color: var(--text);
    border-radius: 999px;
    padding: 6px 12px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }
  .fap-pill:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .fap-lyrics {
    flex: 1;
    min-height: 80px;
    max-height: 220px;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 10px 12px;
    border-radius: 12px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--bg, #0d1117) 42%, transparent);
  }
  .fap-lyrics pre {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.5;
  }
  .fap-lyrics-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .fap-lyric-line {
    width: 100%;
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 5px 8px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
    text-align: left;
    cursor: pointer;
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) ease, color calc(140ms * var(--anim-speed-scale, 1)) ease;
  }
  .fap-lyric-line:hover {
    background: var(--bg-hover);
    color: var(--text);
  }
  .fap-lyric-line:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: -1px;
  }
  .fap-lyric-line.active {
    color: var(--text);
    font-weight: 600;
    background: color-mix(in srgb, var(--fap-accent, var(--accent)) 18%, transparent);
  }
  .fap-lyric-time {
    flex: none;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
    opacity: 0.78;
  }
  .fap-lyric-line.active .fap-lyric-time {
    color: var(--fap-accent, var(--accent));
    opacity: 1;
  }
  .fap-lyric-text {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .fap-note {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    text-align: center;
  }
  .fap-note.err {
    color: var(--danger, #ff7b7b);
  }

  :global(:root[data-reduced-motion="true"]) .fap-modal,
  :global(:root[data-reduced-motion="true"]) .fap-modal * {
    animation: none !important;
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    * {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
