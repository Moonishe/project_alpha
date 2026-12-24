<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { api, formatDuration, type ProfileTrack } from "./ipc";
  import { pageVisible } from "./viewport.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { extractImageDominantHex, fallbackPeerTint } from "./peerTint";
  import { createProfilePlayer } from "./profilePlayer.svelte";
  import { rangeFill } from "./rangeFill";
  import Icon from "./Icon.svelte";
  import ProfileArtwork from "./ProfileArtwork.svelte";

  let { slot, peerId, first, current }: {
    slot: string;
    peerId: number;
    first: ProfileTrack;
    current: () => boolean;
  } = $props();

  let tracks = $state.raw<ProfileTrack[]>([]);
  let expanded = $state(false);
  let loading = $state(false);
  let failed = $state(false);
  let offset = $state<number | null>(0);
  let alive = true;
  let tint = $state<{ id: string; color: string }>();
  const valid = () => alive && current();
  const player = untrack(() => createProfilePlayer(peerId, slot, first, valid, (id) => {
    const index = tracks.findIndex((item) => item.id === id);
    return index >= 0 ? tracks[index + 1] : undefined;
  }));
  const track = $derived(player.track);
  const progress = $derived(player.status === "playing" || player.status === "paused" || player.position > 0);
  const playLabel = $derived(player.status === "pending" ? "Отменить загрузку" :
    player.active ? "Пауза" : player.status === "paused" ? "Продолжить" : "Слушать");
  const title = (item: ProfileTrack) => sanitizeDisplayLabel(item.title) || "Без названия";
  const artist = (item: ProfileTrack) => sanitizeDisplayLabel(item.artist || "") || "Музыка профиля";

  onDestroy(() => {
    alive = false;
    player.stop();
  });
  $effect(() => {
    if (!pageVisible()) untrack(player.stop);
  });

  async function paintCover(id: string, url: string) {
    const color = await extractImageDominantHex(url, fallbackPeerTint(peerId));
    if (valid() && id === track.id) tint = { id, color };
  }
  async function loadPage() {
    if (!valid() || loading || offset === null) return;
    const from = offset;
    loading = true;
    failed = false;
    try {
      const page = await api.profileMusic(peerId, slot, from);
      if (!valid()) return;
      const ids = new Set(tracks.map((item) => item.id));
      tracks = [...tracks, ...page.tracks.filter((item) => {
        if (ids.has(item.id)) return false;
        ids.add(item.id);
        return true;
      })];
      offset = page.nextOffset != null && page.nextOffset > from ? page.nextOffset : null;
    } catch {
      if (valid()) failed = true;
    } finally {
      if (valid()) loading = false;
    }
  }
  function showTracks() {
    expanded = !expanded;
    if (expanded && offset === 0) void loadPage();
  }

  export function closePlaylist() {
    if (!expanded || !valid()) return false;
    expanded = false;
    void tick().then(() => {
      if (valid() && !expanded) panelSummary?.focus({ preventScroll: true });
    });
    return true;
  }
  let panelSummary = $state<HTMLButtonElement>();
  const componentId = $props.id();
  const trackDetailsId = componentId + "-track";
</script>

<section aria-label="Музыка профиля" class="profile-music"
  style:--album-color={tint?.id === track.id ? tint.color : undefined}>
  <div class="now-playing" class:expanded>
    <button type="button" class="cover" class:active={player.active} onclick={() => void player.toggle(track)}
      aria-label={playLabel + " «" + title(track) + "»"} title={playLabel}>
      {#key track.id}
        {@const coverId = track.id}
        <ProfileArtwork {peerId} {slot} current={valid} id={track.cover} onready={(url) => void paintCover(coverId, url)} />
      {/key}
      <span class="play-glyph">
        <Icon name={player.status === "pending" ? "loading-ring" : player.active ? "pause" : "play"} size={16} tone="solid" filled />
      </span>
    </button>
    <button bind:this={panelSummary} type="button" class="summary" aria-expanded={expanded} aria-label={expanded ? "Свернуть плейлист" : "Открыть плейлист"}
      title={title(track) + " · " + artist(track)} aria-describedby={trackDetailsId} onclick={showTracks}>
      <span class="track-copy" id={trackDetailsId}>
        <strong dir="auto">{title(track)}</strong>
        <span dir="auto">{artist(track)}</span>
      </span>
      <span class="list-icon"><Icon name="chevron-down" size={16} tone="solid" /></span>
    </button>
  </div>
  {#if player.status === "failed"}
    <div class="notice" role="status">Не удалось воспроизвести трек
      <button type="button" onclick={() => void player.toggle(track)}>Повторить</button>
    </div>
  {:else if progress && player.duration > 0}
    <div class="progress-line">
      <span>{formatDuration(player.position)}</span>
      <input type="range" class="os-range" min="0" step="0.1" max={player.duration} value={player.position}
        aria-label="Перемотать трек" aria-valuetext={formatDuration(player.position) + " из " + formatDuration(player.duration)}
        use:rangeFill={[player.position, player.duration]} oninput={(e) => player.seek(e.currentTarget.valueAsNumber)} />
      <span>{formatDuration(player.duration)}</span>
    </div>
  {/if}
  {#if expanded}
    <div class="playlist" aria-busy={loading}>
      {#each tracks as item, index (item.id)}
        {@const selected = track.id === item.id}
        <button type="button" class="song" title={title(item) + " · " + artist(item)} aria-current={selected ? "true" : undefined}
          aria-label={(selected ? playLabel : "Слушать") + " «" + title(item) + "», " + artist(item)}
          onclick={() => void player.toggle(item)}>
          <span class="index">
            {#if selected}<Icon name={player.active ? "pause" : "play"} size={15} tone="solid" />{:else}{index + 1}{/if}
          </span>
          <span class="track-copy"><strong dir="auto">{title(item)}</strong><span dir="auto">{artist(item)}</span></span>
          {#if item.duration > 0}<span class="time">{formatDuration(item.duration)}</span>{/if}
        </button>
      {/each}
      {#if loading}<div class="notice" role="status">Загружаем музыку…</div>
      {:else if failed}<div class="notice" role="status">Плейлист недоступен <button type="button" onclick={loadPage}>Повторить</button></div>
      {:else if offset !== null}<button type="button" class="more" onclick={loadPage}>Ещё треки</button>
      {:else if tracks.length === 0}<div class="notice" role="status">Нет доступных треков</div>{/if}
    </div>
  {/if}
</section>

<style>
  .profile-music {
    --ink: var(--album-color, var(--profile-tint, var(--accent)));
    display: grid;
    min-width: 0;
    grid-template-columns: minmax(0, 1fr);
    margin: 0 var(--info-gutter, 14px) 6px;
    padding: 3px;
    align-self: stretch;
    border-radius: 16px;
    background: var(--glass-bg-elevated, var(--profile-card, var(--bg-input)));
    box-shadow: inset 0 0 0 1px var(--contour-edge);
    color: var(--text);
    font-weight: 400;
    letter-spacing: normal;
  }
  button {
    color: inherit; font: inherit; background: none; border: none;
    padding: 0; cursor: pointer; min-width: 0; border-radius: 10px;
  }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  .now-playing, .summary, .song, .progress-line {
    display: flex; align-items: center; min-width: 0; gap: 8px;
  }
  .now-playing {
    padding: 7px 10px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--ink) 5%, transparent);
  }
  .cover {
    flex: none;
    position: relative;
    width: clamp(40px, calc(var(--fs-md) * 1.5), 46px);
    height: clamp(40px, calc(var(--fs-md) * 1.5), 46px);
    border-radius: 9px;
    overflow: hidden;
    background: linear-gradient(140deg, color-mix(in srgb, var(--ink) 45%, var(--bg-hover)), var(--bg-raised));
  }
  .play-glyph {
    display: grid; place-items: center; position: absolute; inset: 0;
    color: white; background: rgb(0 0 0 / 45%); border-radius: inherit;
    transition: background-color 160ms;
  }
  .cover:hover .play-glyph, .cover.active .play-glyph { background: rgb(0 0 0 / 68%); }
  .summary {
    flex: 1;
    min-height: 40px;
    align-self: stretch;
    gap: 8px;
    padding: 2px 0;
  }
  .summary .track-copy { display: grid; gap: 2px; }
  .summary .track-copy strong {
    font-size: var(--fs-sm);
    color: var(--text);
    font-weight: 600;
  }
  .summary .track-copy span { font-size: var(--fs-xs); }
  .summary .track-copy > * {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .list-icon { display: grid; place-items: center; flex: 0 0 20px; height: 24px; color: var(--text-dim); transition: transform var(--dur-ui) var(--ease-ui); }
  .summary[aria-expanded="true"] .list-icon { transform: rotate(180deg); }
  .summary:hover .list-icon { color: var(--text); }
  .track-copy { display: grid; text-align: left; min-width: 0; flex: 1; gap: 2px; }
  .track-copy > * { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track-copy strong { font-size: var(--fs-md); font-weight: 600; }
  .track-copy span, .time, .progress-line, .notice, .index { color: var(--text-dim); font-size: var(--fs-sm); }
  .progress-line, .time, .index { font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
  .progress-line { margin: 6px 4px 0; gap: 8px; }
  .progress-line .os-range {
    flex: 1;
    min-width: 0;
    --range-accent: var(--ink);
    --range-thumb: 14px;
    height: 26px;
  }
  .progress-line .os-range::-webkit-slider-runnable-track { height: 4px; }
  .progress-line .os-range::-webkit-slider-thumb { height: 14px; margin-top: -5px; }
  .playlist { display: grid; border-top: 1px solid var(--contour-edge); margin-top: 8px; padding-top: 6px; min-width: 0; }
  .song { padding: 5px 7px; transition: background-color var(--dur-ui) var(--ease-ui); }
  .song[aria-current], .song:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
  .song .track-copy strong { font-size: var(--fs-sm); }
  .index { width: 22px; display: grid; place-items: center; }
  .song[aria-current] .index { color: var(--accent); }
  .notice { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; padding: 8px 2px 2px; }
  .notice button, .more { color: var(--accent); font-size: var(--fs-sm); font-weight: 600; }
  .more { padding: 10px; }
  @container profile-panel (max-width: 360px) {
    .now-playing { gap: 7px; padding-inline: 8px; }
    .summary { gap: 5px; }
  }
  @container profile-panel (max-width: 330px) or (max-width: 22em) {
    .time { display: none; }
    .now-playing { gap: 7px; }
    .song { gap: 5px; padding-inline: 3px; }
  }
  @media (pointer: coarse) {
    .cover { min-width: 44px; min-height: 44px; }
    .summary, .song { min-height: 44px; }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .playlist {
      transition: opacity var(--dur-ui) var(--ease-ui), transform var(--dur-ui) var(--ease-ui);
    }
    @starting-style {
      :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .playlist {
        opacity: 0; transform: translateY(-3px);
      }
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .now-playing, .list-icon, .song { transition: none; }
    .play-glyph, .cover:hover .play-glyph, .cover.active .play-glyph { transition: none; transform: none; }
  }
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.now-playing, .playlist, .list-icon, .play-glyph, .song) { transition: none; }
</style>
