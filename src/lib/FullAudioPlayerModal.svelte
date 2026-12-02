<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "./Icon.svelte";
  import { liquidGlass, squish } from "./liquidGlass";
  import { trapFocusInContainer } from "./overlay";

  let {
    title,
    artist = "",
    coverUrl = "",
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
  let lyrics = $state<string>("");
  let lyricsState = $state<"idle" | "loading" | "loaded" | "empty" | "error">("idle");
  let lyricsError = $state<string>("");
  let lyricsAbort: AbortController | null = null;

  function fmt(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  $effect(() => {
    const url = coverUrl;
    if (!url || typeof document === "undefined") {
      adaptiveAccent = "";
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      let canvas: HTMLCanvasElement | null = null;
      try {
        canvas = document.createElement("canvas");
        canvas.width = 16;
        canvas.height = 16;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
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
          adaptiveAccent = `rgb(${Math.round(r / count)} ${Math.round(g / count)} ${Math.round(b / count)})`;
        }
      } catch {
        // Tainted canvas or unsupported environment: fall back to theme accent.
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    };
    img.onerror = () => {
      if (!cancelled) adaptiveAccent = "";
    };
    img.src = url;
    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      img.src = "";
    };
  });

  // Reset lyrics state whenever track identity changes so Track A's lyrics never linger on Track B.
  $effect(() => {
    void title;
    void artist;
    lyricsAbort?.abort();
    lyricsAbort = null;
    lyrics = "";
    lyricsState = "idle";
    lyricsError = "";
  });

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

  /** Click-only LRCLIB lyrics lookup (strictly never fires automatically). */
  async function loadLyrics() {
    if (lyricsState === "loading") return;
    lyricsAbort?.abort();
    const ac = new AbortController();
    lyricsAbort = ac;
    lyricsState = "loading";
    lyricsError = "";
    try {
      const { artistName, trackName } = parseTrackMeta(title, artist);
      if (!trackName) {
        lyricsState = "empty";
        return;
      }
      const params = new URLSearchParams({ track_name: trackName });
      if (artistName) params.set("artist_name", artistName);
      if (duration > 1) params.set("duration", String(Math.round(duration)));
      const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
        signal: ac.signal,
        headers: { Accept: "application/json" },
      });
      if (ac.signal.aborted) return;
      if (res.status === 404) {
        lyrics = "";
        lyricsState = "empty";
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { plainLyrics?: string; syncedLyrics?: string };
      const text = (data.plainLyrics || data.syncedLyrics || "").trim();
      if (!text) {
        lyrics = "";
        lyricsState = "empty";
      } else {
        lyrics = text;
        lyricsState = "loaded";
      }
    } catch (err) {
      if (ac.signal.aborted) return;
      lyricsError = err instanceof Error ? err.message : String(err);
      lyricsState = "error";
    }
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    return () => {
      if (invoker?.isConnected) invoker.focus();
    };
  });

  onDestroy(() => {
    lyricsAbort?.abort();
    lyricsAbort = null;
  });

  function onkeydown(event: KeyboardEvent) {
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

<div class="fap-wrap">
  <div class="fap-backdrop" role="presentation" onclick={onclose}></div>
  <div
    class="fap-modal glass-panel"
    role="dialog"
    aria-modal="true"
    aria-label="Аудиоплеер"
    tabindex="-1"
    bind:this={box}
    style:--fap-accent={adaptiveAccent || "var(--accent)"}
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

    <div class="fap-hero">
      <div class="fap-cover">
        {#if coverUrl}
          <img src={coverUrl} alt="" />
        {:else}
          <Icon name="music" size={44} />
        {/if}
      </div>
      <div class="fap-meta">
        <h3 class="fap-title">{title || "Аудиозапись"}</h3>
        {#if artist}
          <p class="fap-artist">{artist}</p>
        {/if}
      </div>
    </div>

    <div class="fap-seek">
      <input
        type="range"
        min="0"
        max={Math.max(1, duration)}
        step="0.25"
        value={Math.min(position, Math.max(1, duration))}
        aria-label="Позиция воспроизведения"
        oninput={(e) => onseek(Number(e.currentTarget.value))}
      />
      <div class="fap-times">
        <span>{fmt(position)}</span>
        <span>{fmt(duration)}</span>
      </div>
    </div>

    <div class="fap-controls">
      <button type="button" class="fap-pill" use:squish={{ scale: 0.94 }} onclick={onrate}>
        {playbackRate}x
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
      <button
        type="button"
        class="fap-pill"
        disabled={lyricsState === "loading"}
        use:squish={{ scale: 0.94 }}
        onclick={() => void loadLyrics()}
      >
        {lyricsState === "loading" ? "Поиск…" : "Текст песни"}
      </button>
    </div>

    {#if lyricsState === "loaded"}
      <div class="fap-lyrics" role="region" aria-label="Текст песни">
        <pre>{lyrics}</pre>
      </div>
    {:else if lyricsState === "empty"}
      <p class="fap-note">Текст песни в LRCLIB не найден.</p>
    {:else if lyricsState === "error"}
      <p class="fap-note err">Не удалось загрузить текст: {lyricsError}</p>
    {/if}
  </div>
</div>

<style>
  .fap-wrap {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 60);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  .fap-backdrop {
    position: absolute;
    inset: 0;
    background: rgb(5 10 18 / 56%);
    backdrop-filter: blur(6px);
  }
  .fap-modal {
    position: relative;
    z-index: 1;
    width: min(420px, 100%);
    max-height: min(620px, calc(100dvh - 32px));
    padding: 18px 20px;
    border-radius: 24px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    outline: none;
    background:
      radial-gradient(280px 180px at 50% 0%, color-mix(in srgb, var(--fap-accent) 32%, transparent), transparent 72%),
      var(--glass-bg-elevated);
  }
  .fap-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .fap-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 13px;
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
    background: color-mix(in srgb, var(--fap-accent) 22%, var(--bg-panel));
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
    font-size: 16px;
    font-weight: 650;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fap-artist {
    margin: 4px 0 0;
    font-size: 13px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .fap-seek input[type="range"] {
    width: 100%;
    accent-color: var(--fap-accent);
  }
  .fap-times {
    display: flex;
    justify-content: space-between;
    font-size: 11.5px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
  .fap-controls {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 14px;
  }
  .fap-play {
    width: 50px;
    height: 50px;
    border-radius: 50%;
    border: none;
    background: var(--fap-accent);
    color: #fff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .fap-pill {
    border: 1px solid color-mix(in srgb, var(--fg, var(--text)) 14%, transparent);
    background: color-mix(in srgb, var(--fg, var(--text)) 8%, transparent);
    color: var(--text);
    border-radius: 999px;
    padding: 6px 12px;
    font-size: 12.5px;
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
    padding: 10px 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--bg, #0d1117) 42%, transparent);
  }
  .fap-lyrics pre {
    margin: 0;
    white-space: pre-wrap;
    font-family: inherit;
    font-size: 13px;
    line-height: 1.5;
  }
  .fap-note {
    margin: 0;
    font-size: 12.5px;
    color: var(--text-dim);
    text-align: center;
  }
  .fap-note.err {
    color: var(--danger, #ff7b7b);
  }
</style>
