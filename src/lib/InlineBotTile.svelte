<script lang="ts">
  import { api, type InlineBotResult } from "./ipc";
  import type { PanelPlayerPool } from "./panelPlayerPool.svelte";
  import { startPanelMedia } from "./panelMediaPlayer";
  import Icon from "./Icon.svelte";
  let { slot, peerId, queryId, result, pool, selected = false, gallery = false, disabled = false, onclick, onfocus }: {
    slot: string; peerId: number; queryId: string; result: InlineBotResult; pool: PanelPlayerPool | null;
    selected?: boolean; gallery?: boolean; disabled?: boolean; onclick: () => void; onfocus: () => void;
  } = $props();
  let node = $state<HTMLButtonElement>();
  let mediaNode = $state<HTMLSpanElement>();
  let thumb = $state<string | null>(null);
  let failed = $state(false);
  const mediaLabel = $derived(({ photo: "Фото", gif: "GIF", sticker: "Стикер", video: "Видео", audio: "Аудио", voice: "Голосовое сообщение", file: "Файл", document: "Файл", venue: "Место", geo: "Место", article: "Статья", game: "Игра", contact: "Контакт" } as Record<string, string>)[result.kind] ?? "Результат");
  const label = $derived(result.title || result.description || mediaLabel);
  $effect(() => {
    const element = node, account = slot, peer = peerId, query = queryId, id = result.id;
    thumb = null; failed = false;
    if (!element || !result.hasThumb) return;
    let alive = true, started = false;
    const load = () => { if (started) return; started = true; void api.inlineBotResultMedia(account, peer, query, id).then(value => { if (alive) thumb = value?.url ?? null; }).catch(() => { if (alive) failed = true; }); };
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { load(); observer?.disconnect(); } }, { rootMargin: "40px" });
    if (observer) observer.observe(element); else load();
    return () => { alive = false; observer?.disconnect(); };
  });
  $effect(() => {
    const element = node, target = mediaNode, players = pool, account = slot, peer = peerId, query = queryId, resultId = result.id;
    if (!element || !target || !players || !result.animated) return;
    const id = `inline:${peer}:${query}:${resultId}`;
    return players.register(id, element, {
      frameSize: 96,
      start: signal => startPanelMedia(target, signal, async () => {
        const media = await api.inlineBotResultMedia(account, peer, query, resultId, true);
        return media && ["tgs", "webm", "mp4"].includes(media.kind) ? { url: media.url, kind: media.kind as "tgs" | "webm" | "mp4" } : null;
      }, players.frames, id, 96),
      showStatic: frame => { const image = element.querySelector<HTMLImageElement>(".picker-thumb"); if (image) image.src = frame?.kind === "url" ? frame.url : thumb ?? ""; },
    });
  });
</script>

<button bind:this={node} type="button" class="inline-bot-tile" class:selected class:gallery {disabled} {onclick} {onfocus} aria-label={`${mediaLabel}: ${label}`} aria-pressed={selected} title={result.description || label}>
  <span bind:this={mediaNode} class="inline-media">
    {#if thumb && !failed}<img class="picker-thumb" src={thumb} alt="" onerror={() => failed = true} />{:else}<Icon name={result.kind === "audio" || result.kind === "voice" ? "music" : result.kind === "article" || result.kind === "venue" || result.kind === "geo" ? "link" : "file"} size={24} />{/if}
    {#if gallery}<span class="media-kind">{mediaLabel}</span>{/if}
  </span>
  {#if !gallery}<span class="inline-copy"><strong>{result.title || mediaLabel}</strong>{#if result.description}<span>{result.description}</span>{:else if result.url}<span>{result.url}</span>{/if}</span>{/if}
</button>

<style>
  .inline-bot-tile { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; padding: 7px; text-align: left; color: var(--text); background: transparent; border: 1px solid transparent; border-radius: 10px; cursor: pointer; }
  .inline-bot-tile:hover, .inline-bot-tile.selected { background: var(--bg-hover); border-color: var(--accent); }
  .inline-bot-tile:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .inline-bot-tile:disabled { cursor: progress; opacity: .6; }
  .inline-media { position: relative; display: grid; place-items: center; flex: 0 0 54px; width: 54px; height: 54px; overflow: hidden; border-radius: 7px; color: var(--text-dim); background: var(--bg-input); }
  .picker-thumb { width: 100%; height: 100%; object-fit: cover; }
  .inline-copy { display: grid; gap: 3px; min-width: 0; }
  .inline-copy strong, .inline-copy > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .inline-copy strong { font-size: 13px; font-weight: 600; }
  .inline-copy > span { color: var(--text-dim); font-size: 12px; }
  .gallery { display: block; padding: 3px; }
  .gallery .inline-media { width: 100%; height: 110px; }
  .media-kind { position: absolute; bottom: 4px; left: 5px; padding: 2px 5px; border-radius: 4px; color: var(--text); background: var(--bg-raised); font-size: 10px; }
  :global(.inline-media > canvas), :global(.inline-media > video) { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; pointer-events: none; }
  @media (max-width: 420px) { .gallery .inline-media { height: 88px; } }
</style>
