<script lang="ts">
  import { api, type ProfileGift } from "./ipc";
  import { renderGift, snapshotGift } from "./giftAnimation";
  import { captureGiftQr } from "./giftQr";
  import { fallbackPeerTint } from "./peerTint";
  import { observeInViewport, pageVisible } from "./viewport.svelte";
  import Icon from "./Icon.svelte";

  let {
    gift, peerId, slot, current, play, detail = false, allowMotion,
    loadArtwork = (id: string, animation = false) => api.profileArtwork(peerId, slot, id, animation),
  }: {
    gift: ProfileGift;
    peerId: number;
    slot: string;
    current: () => boolean;
    play: boolean;
    detail?: boolean;
    allowMotion: boolean;
    loadArtwork?: (id: string, animation?: boolean) => Promise<string | null>;
  } = $props();

  const marks = [
    [9, 21, 15], [29, 7, 10], [4, 49, 11], [20, 63, 7],
    [10, 83, 17], [31, 91, 10], [24, 33, 8], [37, 70, 7],
  ].flatMap(([x, y, size]) => [[x, y, size], [100 - x, y, size]])
    .concat([[50, 12, 12], [50, 96, 13]]);
  const previewMarks = marks.slice(0, 6).concat(marks.slice(8, 10));
  const ink = (raw: string | null, fallback: string) => /^#[0-9a-f]{6}$/i.test(raw || "") ? raw! : fallback;
  const neutral = $derived(!gift.center || !gift.edge);
  const shade = $derived(fallbackPeerTint(peerId + (gift.number || gift.date)));
  const edge = $derived(ink(gift.edge, shade));
  const inside = $derived(ink(gift.center, shade));
  const tint = $derived(ink(gift.patternColor, "#ffffff"));
  const tag = $derived(gift.number ? "#" + gift.number : gift.supply ?
    (gift.supply >= 1000 ? new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 }).format(gift.supply) : String(gift.supply)) : "");
  let near = $state(typeof IntersectionObserver === "undefined");
  let host = $state<HTMLSpanElement>();
  let motifHost = $state<HTMLSpanElement>();
  let poster = $state<HTMLImageElement>();
  let motif = $state<HTMLImageElement>();
  let still = $state<string | null>(null);
  let pattern = $state<string | null>(null);
  let missing = $state(false);
  let ready = $state(false);
  let failedPatternId = $state<string | null>(null);
  const visible = $derived(near && pageVisible() && current());
  const playing = $derived(allowMotion && play);

  export function qrArtwork() {
    const motion = ready ? host?.querySelector<HTMLCanvasElement | HTMLVideoElement>("canvas, video") : null;
    return captureGiftQr(gift, motion, poster, motif);
  }

  function observe(node: HTMLElement) {
    return { destroy: observeInViewport(node, "0px", entry => { near = entry.isIntersecting; }) };
  }

  $effect(() => {
    const id = gift.artwork;
    still = null;
    missing = false;
    if (!id || !visible) return;
    let alive = true;
    void loadArtwork(id).then(src => {
      if (alive && current()) { still = src; missing = !src; }
    }).catch(() => { if (alive) missing = true; });
    return () => { alive = false; };
  });

  // Paint the pattern only once. Even an animated pattern is a static, tinted
  // silhouette. Prefer its native WebP frame when available.
  $effect(() => {
    const id = gift.pattern, kind = gift.patternAnimation, target = motifHost;
    pattern = null;
    if (!visible || !id || !target) return;
    const ctl = new AbortController();
    const valid = () => !ctl.signal.aborted && current();
    const fallback = failedPatternId === id;
    void (async () => {
      const image = fallback ? null : await loadArtwork(id).catch(() => null);
      if (!valid()) return;
      if (image) { pattern = image; return; }
      if (!kind) return;
      const url = await loadArtwork(id, true);
      if (!url || !valid()) return;
      await renderGift(target, url, kind, false, ctl.signal, (frame) => {
        try { if (valid()) pattern = snapshotGift(frame, 64); } finally { ctl.abort(); }
      }, () => ctl.abort());
    })().catch(() => ctl.abort());
    return () => ctl.abort();
  });

  $effect(() => {
    const id = gift.artwork, kind = gift.animation, target = host;
    const animate = playing;
    ready = false;
    if (!visible || !id || !kind || !target || (!animate && !missing)) return;
    const ctl = new AbortController();
    const failed = () => { if (!ctl.signal.aborted) { ready = false; ctl.abort(); } };
    void loadArtwork(id, true).then(async url => {
      if (!url || ctl.signal.aborted || !current()) return;
      await renderGift(target, url, kind, animate, ctl.signal, frame => {
        if (ctl.signal.aborted || !current()) return;
        if (!animate) {
          try { still = snapshotGift(frame, detail ? 384 : 192); missing = false; }
          catch { ready = true; }
        } else ready = true;
      }, failed);
    }).catch(failed);
    return () => ctl.abort();
  });
</script>

<span class="plate" class:detail class:neutral use:observe aria-hidden="true"
  style:--inside={inside} style:--outside={edge} style:--tint={tint}>
  <span class="motif-host" bind:this={motifHost}></span>
  {#if pattern}
    <img class="motif-check" bind:this={motif} crossorigin={detail ? "anonymous" : undefined} alt="" src={pattern} onerror={() => { failedPatternId = gift.pattern; }} />
    <span class="motifs" style:--mask={"url(" + JSON.stringify(pattern) + ")"}>
      {#each detail ? marks : previewMarks as mark, i (i)}
        <i style:left={mark[0]+"%"} style:top={mark[1]+"%"} style:width={mark[2]+"%"} style:opacity={mark[2] < 11 ? .24 : .34}></i>
      {/each}
    </span>
  {/if}
  <span class="model">
    <span class="artwork" class:concealed={ready}>
      {#if still}
        <img bind:this={poster} crossorigin={detail ? "anonymous" : undefined} src={still} alt="" draggable="false" decoding="async" onerror={() => { still = null; missing = true; }} />
      {:else}
        <Icon name="gift" size={detail ? 36 : 26} tone="solid" animate={false} />
      {/if}
    </span>
    <span class="motion" class:ready bind:this={host}></span>
  </span>
  {#if gift.pinned}<span class="pin"><Icon name="pin" size={16} pack="default" tone="solid" filled animate={false} /></span>{/if}
  {#if tag && !detail}<span class="ribbon" class:long={tag.length > 6} class:extended={tag.length >= 10}>{tag}</span>{/if}
</span>

<style>
  .plate {
    display: block; position: relative; width: 100%; aspect-ratio: 1; overflow: hidden;
    isolation: isolate; border-radius: 12px; color: white; container-type: inline-size;
    background: radial-gradient(circle closest-side, var(--inside), var(--outside));
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 10%);
  }
  .plate.neutral { color: var(--text-dim); background: color-mix(in srgb, var(--outside) 9%, var(--bg-input)); }
  .plate.detail { border-radius: 14px; }
  .motifs, .model, .artwork, .motion { display: block; position: absolute; inset: 0; pointer-events: none; }
  .motif-host { position: absolute; width: 64px; height: 64px; visibility: hidden; }
  .motif-check { display: none; }
  .motifs i {
    display: block; position: absolute; aspect-ratio: 1; transform: translate(-50%, -50%);
    background: var(--tint); mask: var(--mask) center / contain no-repeat;
  }
  .detail .motifs i { max-width: 42px; }
  .model { inset: 8% 9% 14%; }
  .detail .model { inset: 7%; filter: drop-shadow(0 2px 2px rgb(25 12 40 / 14%)); }
  .artwork { display: grid; place-items: center; grid-template: minmax(0, 1fr) / minmax(0, 1fr); }
  .artwork img, .motion :global(video), .motion :global(canvas) {
    display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; object-fit: contain;
  }
  .concealed, .motion { visibility: hidden; }
  .motion.ready { visibility: visible; }
  .pin, .ribbon { position: absolute; display: grid; place-items: center; color: white; }
  .pin {
    top: clamp(3px, 6cqi, 5px); left: clamp(3px, 6cqi, 5px); width: clamp(16px, 24cqi, 24px); aspect-ratio: 1; border-radius: 8px;
    background: color-mix(in srgb, var(--outside) 56%, rgb(0 0 0 / 56%));
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 24%);
  }
  .pin :global(.ox-icon) { width: clamp(12px, 17cqi, 16px); height: clamp(12px, 17cqi, 16px); }
  .detail .pin { width: 28px; top: 6px; left: 6px; border-radius: 9px; }
  .ribbon {
    background: color-mix(in srgb, var(--outside) 26%, rgb(0 0 0 / 72%));
    font-size: clamp(9px, 15cqi, 11px); font-weight: 600; line-height: 1.25;
    font-variant-numeric: tabular-nums; white-space: nowrap; padding-inline: 3px;
    bottom: 2px; left: 50%; transform: translateX(-50%); border-radius: 5px;
  }
  .ribbon.long { font-size: min(16cqi, 10px); }
  .ribbon.extended { font-size: min(13.5cqi, 10px); }
  :global(:root[data-eco="true"]) .model { filter: none; }
</style>
