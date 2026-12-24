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
  const seeking = $derived(progress && player.duration > 0 && player.status !== "failed");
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
    if (!valid()) return;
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
  const playlistId = componentId + "-playlist";
</script>

<section aria-label="Музыка профиля" class="profile-music" class:expanded class:seeking
  style:--album-color={tint?.id === track.id ? tint.color : undefined}>
  <div class="now-playing" class:seeking>
    <button type="button" class="cover" class:active={player.active} onclick={() => void player.toggle(track)}
      aria-label={playLabel + " «" + title(track) + "»"} title={playLabel}>
      {#if track.cover}
        {#key track.id}
          {@const coverId = track.id}
          <ProfileArtwork {peerId} {slot} current={valid} id={track.cover} onready={(url) => void paintCover(coverId, url)} />
        {/key}
      {/if}
      <span class="play-glyph">
        <Icon name={player.status === "pending" ? "loading-ring" : player.active ? "pause" : "play"} size={16} tone="solid" filled />
      </span>
    </button>
    <!-- Keep this noninteractive label in the grid so starting, pausing or
         buffering never changes the cover, disclosure or header geometry. -->
    <span class="track-copy summary-copy" id={trackDetailsId}>
      <strong dir="auto">{title(track)}</strong>
      <span dir="auto">{artist(track)}</span>
    </span>
    {#if seeking}
      <div class="progress-line">
        <span class="playing-caption" aria-hidden="true">
          {#if player.status === "playing"}
            <span class="meter" aria-hidden="true"><i></i><i></i><i></i></span>
          {/if}
          <b dir="auto">{title(track)}</b><small>{formatDuration(player.position)}</small>
        </span>
        <input type="range" class="os-range" min="0" step="0.1" max={player.duration} value={player.position}
          aria-label="Перемотать трек" aria-describedby={trackDetailsId}
          title={title(track) + " · " + formatDuration(player.position) + " / " + formatDuration(player.duration)}
          aria-valuetext={formatDuration(player.position) + " из " + formatDuration(player.duration)}
          use:rangeFill={[player.position, player.duration]} oninput={(e) => player.seek(e.currentTarget.valueAsNumber)} />
      </div>
    {/if}
    <button bind:this={panelSummary} aria-controls={expanded ? playlistId : undefined} type="button" class="summary" aria-expanded={expanded} aria-label={expanded ? "Свернуть плейлист" : "Открыть плейлист"}
      title={title(track) + " · " + artist(track)} aria-describedby={trackDetailsId} onclick={showTracks}>
      <span class="list-icon"><Icon name="chevron-down" size={14} tone="solid" /></span>
    </button>
  </div>
  {#if player.status === "failed"}
    <div class="notice" role="status">Не удалось воспроизвести трек
      <button type="button" onclick={() => void player.toggle(track)}>Повторить</button>
    </div>
  {/if}
  {#if expanded}
    <div class="playlist" id={playlistId} aria-busy={loading}>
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
    box-sizing: border-box;
    justify-self: start;
    width: fit-content;
    max-width: min(100%, 24rem);
    padding: 1.5px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--text) 6%, transparent);
    color: var(--text);
    font-weight: 400;
    letter-spacing: normal;
  }
  button {
    color: inherit; font: inherit; background: none; border: none;
    padding: 0; cursor: pointer; min-width: 0; border-radius: 10px;
  }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 1px; }
  .summary, .song {
    display: flex; align-items: center; min-width: 0; gap: 8px;
  }
  .profile-music.seeking { min-width: min(100%, 14em); }
  .now-playing {
    display: grid; grid-template-columns: auto minmax(0, 1fr) 22px;
    align-items: center; min-width: 0; gap: 4px;
  }
  .now-playing.seeking {
    grid-template-columns: auto minmax(min(max(0px, calc(100% - 58px)), 10em), 1fr) 22px;
  }
  .now-playing > * { grid-row: 1; }
  .cover { grid-column: 1; }
  .cover {
    flex: none; position: relative; overflow: hidden;
    width: max(28px, 1.65em); height: max(28px, 1.65em); border-radius: 8px;
    background: linear-gradient(140deg, color-mix(in srgb, var(--ink) 45%, var(--bg-hover)), var(--bg-raised));
  }
  .play-glyph {
    display: grid; place-items: center; position: absolute; inset: 0;
    color: white; background: rgb(0 0 0 / 48%); border-radius: inherit;
    transition: background-color 140ms;
  }
  .cover:hover .play-glyph, .cover.active .play-glyph { background: rgb(0 0 0 / 66%); }
  .summary {
    grid-column: 2 / 4; z-index: 1; min-height: 28px; justify-content: flex-end;
    padding-inline-end: 4px; align-self: stretch;
  }
  .seeking .summary { grid-column: 3; }
  .seeking .summary-copy { visibility: hidden; }
  .summary-copy.track-copy { grid-column: 2; padding-block: 0; display: grid; gap: 0; line-height: 1.15; }
  .summary-copy.track-copy strong { font-size: var(--fs-sm); color: var(--text); font-weight: 600; }
  .summary-copy.track-copy > span { font-size: var(--fs-xs); }
  .summary-copy > * { min-width: 0; }
  .list-icon { display: grid; place-items: center; flex: none; width: 16px; height: 24px; color: var(--text-dim); transition: transform var(--dur-ui) var(--ease-ui); }
  .meter { flex: none; display: flex; align-items: end; gap: 2px; height: 11px; color: var(--text); }
  .meter i { width: 2px; height: 100%; background: currentColor; border-radius: 2px; transform-origin: bottom; transform: scaleY(.5); }
  .meter i:nth-child(2) { transform: scaleY(1); }
  .meter i:nth-child(3) { transform: scaleY(.72); }
  .summary[aria-expanded="true"] .list-icon { transform: rotate(180deg); }
  .summary:hover .list-icon { color: var(--text); }
  .track-copy { display: grid; text-align: left; min-width: 0; flex: 1; gap: 2px; }
  .track-copy > * { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .track-copy strong { font-size: var(--fs-md); font-weight: 600; }
  .track-copy span, .time, .progress-line, .notice, .index { color: var(--text-dim); font-size: var(--fs-sm); }
  .progress-line, .time, .index { font-size: var(--fs-xs); font-variant-numeric: tabular-nums; }
  .progress-line { grid-column: 2; position: relative; align-self: stretch; min-width: 0; }
  .playing-caption {
    position: absolute; inset: 0 0 44%; display: flex; align-items: center; gap: .35em;
    min-width: 0; line-height: 1; pointer-events: none;
  }
  .playing-caption b { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
  .playing-caption small { flex: none; font-size: .9em; }
  .progress-line .os-range {
    position: absolute; inset: 0; width: 100%; height: 100%; min-width: 0;
    --range-accent: var(--text); --range-thumb: 10px;
    padding: 0; margin: 0;
  }
  .progress-line .os-range::-webkit-slider-runnable-track { height: 3px; transform: translateY(.6em); }
  .progress-line .os-range::-webkit-slider-thumb { width: 10px; height: 10px; margin-top: -3.5px; }
  .progress-line .os-range::-moz-range-track { height: 3px; transform: translateY(.6em); }
  .progress-line .os-range::-moz-range-thumb { width: 10px; height: 10px; }
  .profile-music.expanded { width: min(100%, 24rem); }
  .playlist {
    display: grid; grid-template-columns: minmax(0, 1fr);
    min-width: 0; max-height: min(15rem, 38vh); overflow-y: auto;
    border-top: 1px solid var(--contour-edge); margin-top: 3px; padding: 3px;
  }
  .song { padding: 5px 7px; transition: background-color var(--dur-ui) var(--ease-ui); }
  .song[aria-current], .song:hover { background: color-mix(in srgb, var(--text) 7%, transparent); }
  .song .track-copy strong { font-size: var(--fs-sm); }
  .index { width: 22px; display: grid; place-items: center; }
  .song[aria-current] .index { color: var(--accent); }
  .notice { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; padding: 8px 2px 2px; }
  .notice button, .more { color: var(--accent); font-size: var(--fs-sm); font-weight: 600; }
  .more { padding: 10px; }
  @container profile-panel (max-width: 479.98px) { .profile-music { justify-self: center; } }
  @container profile-body (max-width: 320px) { .profile-music { justify-self: center; } }
  /* Compact track rows in narrow panels without widening the panel. */
  @container profile-panel (max-width: 23em) {
    .time { display: none; }
    .song { gap: 5px; padding-inline: 3px; }
  }
  @media (forced-colors: active) {
    .profile-music { outline: 1px solid ButtonBorder; }
    .play-glyph { background: ButtonFace; color: ButtonText; }
    .meter i { background: ButtonText; }
    .progress-line .os-range { --range-accent: Highlight; --range-rest: CanvasText; }
  }
  @media (pointer: coarse) {
    .now-playing { grid-template-columns: auto minmax(0, 1fr) 44px; }
    .now-playing.seeking { grid-template-columns: auto minmax(min(max(0px, calc(100% - 96px)), 10em), 1fr) 44px; }
    .summary { justify-content: end; padding-inline-end: 12px; }
    .cover { min-width: 44px; min-height: 44px; }
    .summary, .song { min-height: 44px; }
  }
  @keyframes profile-meter { from { transform: scaleY(.3); } to { transform: scaleY(1); } }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .meter i {
      animation: profile-meter 660ms ease-in-out infinite alternate;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .meter i:nth-child(2) { animation-delay: -410ms; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .meter i:nth-child(3) { animation-delay: -180ms; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.playlist, .progress-line) {
      transition: opacity var(--dur-ui) var(--ease-ui), transform var(--dur-ui) var(--ease-ui);
    }
    @starting-style {
      :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) :is(.playlist, .progress-line) {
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
