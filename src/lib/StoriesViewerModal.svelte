<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { convertFileSrc } from "@tauri-apps/api/core";
  import { api, describeError, type PeerStoryGroup, type StoryRow } from "./ipc";
  import { subscribeOverlayMutations, trapFocusInContainer } from "./overlay";
  import { stopChatPlayback } from "./chatPlayback";
  import { mediaInputBlocked, mediaKeyBlocked, stopVideo } from "./mediaOverlay";
  import { screenMask } from "./streamer";
  import { squish } from "./liquidGlass/spring";
  import Icon from "./Icon.svelte";
  import Avatar from "./Avatar.svelte";
  import { sanitizeDisplayLabel, stripZalgo } from "./textSanitize";

  let {
    groups,
    initialPeerId,
    slot,
    ghostStories = false,
    warnWithoutGhost = false,
    onclose,
    onread,
  }: {
    groups: PeerStoryGroup[];
    initialPeerId: number;
    slot: string;
    ghostStories?: boolean;
    warnWithoutGhost?: boolean;
    onclose: () => void;
    onread?: (peerId: number, maxId: number) => void;
  } = $props();

  const mask = screenMask();
  const masked = $derived(mask.enabled());
  let box = $state<HTMLElement>();
  let videoEl = $state<HTMLVideoElement>();
  let groupIndex = $state(0);
  let storyIndex = $state(0);
  let trackedPeerId = $state<number | null>(null);
  let trackedStoryId = $state<number | null>(null);
  let lastInitPeerId = $state<number | null>(null);
  let lastInitSlot = $state<string | null>(null);
  let paused = $state(false);
  // Keep user pause separate from a temporary suspension while minimized.
  let hidden = $state(typeof document !== "undefined" && document.visibilityState === "hidden");
  let progress = $state(0);
  let mediaSrc = $state<string | null>(null);
  let mediaLoading = $state(false);
  let photoReady = $state(false);
  let mediaError = $state("");
  let confirmedPeerKeys = $state<Set<string>>(new Set());
  let initializedForEmpty = $state(false);
  let mediaSeq = 0;
  let retryNeedsRefresh = false;
  let viewerAlive = true;
  let deferredEnd: HTMLVideoElement | null = null;

  function currentVideo(video: HTMLVideoElement) {
    return !masked && viewerAlive && video === videoEl && box?.contains(video);
  }

  function handleVideoEnd(video: HTMLVideoElement) {
    if (!currentVideo(video) || paused) return;
    if (hidden) deferredEnd = video;
    else goNext();
  }

  function videoTeardown(node: HTMLVideoElement) {
    return {
      destroy() {
        stopVideo(node);
        node.removeAttribute("src");
        node.load();
      },
    };
  }

  $effect(() => {
    if (masked) untrack(onclose);
  });

  onDestroy(() => {
    viewerAlive = false;
    mediaSeq += 1;
    deferredEnd = null; // The video action releases its decoder on every removal.
  });

  $effect(() => {
    const targetPeer = initialPeerId;
    const targetSlot = slot;
    const len = groups.length;
    if (len === 0) {
      groupIndex = 0;
      storyIndex = 0;
      if (lastInitPeerId !== targetPeer || lastInitSlot !== targetSlot) {
        lastInitPeerId = targetPeer;
        lastInitSlot = targetSlot;
        initializedForEmpty = true;
      }
      return;
    }
    if (lastInitPeerId !== targetPeer || lastInitSlot !== targetSlot || initializedForEmpty) {
      lastInitPeerId = targetPeer;
      lastInitSlot = targetSlot;
      initializedForEmpty = false;
      const idx = groups.findIndex((g) => g.peerId === targetPeer);
      groupIndex = idx >= 0 ? idx : 0;
      const grp = groups[groupIndex];
      const firstUnread = grp ? grp.items.findIndex((s) => s.id > grp.maxReadId && !s.out) : -1;
      storyIndex = firstUnread >= 0 ? firstUnread : 0;
      trackedPeerId = grp?.peerId ?? null;
      trackedStoryId = grp?.items[storyIndex]?.id ?? null;
      paused = false;
      return;
    }
    // Preserve viewed peer and story identity across reactive `groups` updates
    // so removing an earlier group does not shift the viewer onto an unrelated peer.
    if (trackedPeerId !== null) {
      const peerIdx = groups.findIndex((g) => g.peerId === trackedPeerId);
      if (peerIdx >= 0) {
        groupIndex = peerIdx;
        const grp = groups[peerIdx];
        const sIdx =
          trackedStoryId !== null ? grp.items.findIndex((s) => s.id === trackedStoryId) : -1;
        if (sIdx >= 0) {
          storyIndex = sIdx;
        } else if (grp.items.length > 0 && storyIndex >= grp.items.length) {
          storyIndex = grp.items.length - 1;
        }
        trackedStoryId = grp.items[storyIndex]?.id ?? null;
        return;
      }
    }
    // Clamp indices if the currently viewed peer itself disappeared.
    if (groupIndex >= len) {
      groupIndex = len - 1;
    }
    const clampedGrp = groups[groupIndex];
    if (clampedGrp) {
      const firstUnread = clampedGrp.items.findIndex((s) => s.id > clampedGrp.maxReadId && !s.out);
      storyIndex = firstUnread >= 0 ? firstUnread : 0;
    } else {
      storyIndex = 0;
    }
    trackedPeerId = clampedGrp?.peerId ?? null;
    trackedStoryId = clampedGrp?.items[storyIndex]?.id ?? null;
  });

  $effect(() => {
    const v = videoEl;
    if (!v) return;
    let cancelled = false;
    if (masked || hidden || paused) {
      v.pause();
    } else if (deferredEnd === v) {
      deferredEnd = null;
      untrack(() => handleVideoEnd(v));
    } else {
      void v.play().catch(() => {
        if (cancelled || videoEl !== v) return;
        // Autoplay policy blocked unmuted playback: reflect paused state so user can tap Play.
        paused = true;
      });
    }
    return () => {
      cancelled = true;
    };
  });

  const currentGroup = $derived<PeerStoryGroup | null>(groups[groupIndex] ?? null);
  const currentStory = $derived<StoryRow | null>(currentGroup?.items[storyIndex] ?? null);
  const safeGroupTitle = $derived(currentGroup ? sanitizeDisplayLabel(currentGroup.title) || "История" : "Истории");
  const safeCaption = $derived(currentStory?.caption ? stripZalgo(currentStory.caption).trim() : "");
  const needsConfirm = $derived(
    Boolean(
      currentGroup &&
        !ghostStories &&
        warnWithoutGhost &&
        !confirmedPeerKeys.has(`${slot}:${currentGroup.peerId}`),
    ),
  );
  // Announced once per story change (independent of 50ms progress ticks).
  const storyAnnouncement = $derived.by(() => {
    if (masked || needsConfirm || !currentGroup || !currentStory) return "";
    const total = currentGroup.items.length;
    const pos = storyIndex + 1;
    const caption = safeCaption;
    const kindLabel = currentStory.kind === "video" ? "Видео" : "Фото";
    const base = `${safeGroupTitle}: Story ${pos} из ${total}`;
    return caption ? `${base}. ${caption}` : `${base}, ${kindLabel}`;
  });

  function confirmCurrentPeer() {
    if (!currentGroup) return;
    const next = new Set(confirmedPeerKeys);
    next.add(`${slot}:${currentGroup.peerId}`);
    confirmedPeerKeys = next;
  }

  function goNext() {
    const grp = currentGroup;
    if (!grp) {
      onclose();
      return;
    }
    paused = false;
    if (storyIndex + 1 < grp.items.length) {
      storyIndex += 1;
      trackedPeerId = grp.peerId;
      trackedStoryId = grp.items[storyIndex]?.id ?? null;
      progress = 0;
      return;
    }
    if (groupIndex + 1 < groups.length) {
      groupIndex += 1;
      storyIndex = 0;
      const nextGrp = groups[groupIndex];
      trackedPeerId = nextGrp?.peerId ?? null;
      trackedStoryId = nextGrp?.items[0]?.id ?? null;
      progress = 0;
      return;
    }
    onclose();
  }

  function goPrev() {
    if (groupIndex === 0 && storyIndex === 0) return;
    paused = false;
    if (storyIndex > 0) {
      storyIndex -= 1;
      trackedPeerId = currentGroup?.peerId ?? null;
      trackedStoryId = currentGroup?.items[storyIndex]?.id ?? null;
      progress = 0;
      return;
    }
    if (groupIndex > 0) {
      groupIndex -= 1;
      const prevGrp = groups[groupIndex];
      storyIndex = Math.max(0, (prevGrp?.items.length ?? 1) - 1);
      trackedPeerId = prevGrp?.peerId ?? null;
      trackedStoryId = prevGrp?.items[storyIndex]?.id ?? null;
      progress = 0;
    }
  }

  const activePeerId = $derived(currentGroup?.peerId ?? null);
  const activeStoryId = $derived(currentStory?.id ?? null);
  const activeMediaKey = $derived(currentStory?.mediaKey);
  const mediaRequest = $derived({ peerId: activePeerId, storyId: activeStoryId, slot, mediaKey: activeMediaKey });
  let requestedMedia: typeof mediaRequest | undefined;
  // Within this viewer, going back while a retry is pending must wait for the
  // same replacement instead of reopening the known-bad file.
  const mediaInFlight = new Map<string, { promise: Promise<string | null>; refresh: boolean }>();
  const sentReadReceipts = new Set<string>();

  function maybeMarkCurrentStoryRead() {
    if (masked || !viewerAlive || hidden || ghostStories || needsConfirm) return;
    // Media events can fire before a newly opened overlay's mutation callback.
    if (mediaInputBlocked(box)) {
      hidden = true;
      return;
    }
    const grp = untrack(() => currentGroup);
    const story = untrack(() => currentStory);
    if (!grp || !story || story.out) return;
    const requestSlot = slot;
    const key = `${requestSlot}:${grp.peerId}:${story.id}`;
    if (sentReadReceipts.has(key) || story.id <= grp.maxReadId) return;
    sentReadReceipts.add(key);
    // Rust hard-blocks `stories.readStories` when `ghost_stories` is true.
    api
      .storiesMarkRead(grp.peerId, story.id, requestSlot)
      .then((sent) => {
        if (!sent) sentReadReceipts.delete(key);
        if (sent && viewerAlive && slot === requestSlot) {
          onread?.(grp.peerId, story.id);
        }
      })
      .catch(() => {
        sentReadReceipts.delete(key);
      });
  }

  $effect(() => loadMedia());

  function loadMedia(refresh = false) {
    requestedMedia = mediaRequest;
    const { peerId, storyId, slot: currentSlot, mediaKey } = requestedMedia;
    const blocked = masked || needsConfirm;
    deferredEnd = null;
    photoReady = false;
    if (peerId === null || storyId === null || blocked) {
      mediaSeq += 1;
      mediaSrc = null;
      mediaLoading = false;
      mediaError = "";
      return;
    }
    const seq = ++mediaSeq;
    mediaLoading = true;
    mediaError = "";
    mediaSrc = null;
    progress = 0;

    const args = [peerId, storyId, currentSlot, mediaKey] as const;
    const key = JSON.stringify(args);
    let request = mediaInFlight.get(key);
    if (!request) {
      const promise = refresh ? api.storyMedia(...args, true) : api.storyMedia(...args);
      request = { promise, refresh };
      mediaInFlight.set(key, request);
    }
    retryNeedsRefresh = request.refresh;
    request.promise
      .then((path) => {
        if (seq !== mediaSeq) return;
        mediaSrc = path ? convertFileSrc(path) : null;
      })
      .catch((err) => {
        if (seq !== mediaSeq) return;
        mediaError = err instanceof Error ? err.message : describeError(err);
      })
      .finally(() => {
        if (mediaInFlight.get(key) === request) mediaInFlight.delete(key);
        if (seq === mediaSeq) mediaLoading = false;
      });
  }

  function retryMedia() {
    if (!viewerAlive || mediaLoading || masked || needsConfirm || requestedMedia !== mediaRequest) return;
    box?.focus({ preventScroll: true });
    // The normal cache hit failed to decode. Keep bypassing it if the fresh
    // download itself fails, without affecting subsequent stories.
    loadMedia(retryNeedsRefresh || Boolean(mediaSrc && mediaError));
  }

  // Photo auto-advance timer (videos advance on `onended` / `ontimeupdate`).
  $effect(() => {
    const story = currentStory;
    if (
      !story ||
      story.kind !== "photo" ||
      masked ||
      hidden ||
      paused ||
      needsConfirm ||
      mediaLoading ||
      !mediaSrc ||
      !photoReady ||
      mediaError
    ) {
      return;
    }
    const durationMs = 5500;
    const started = performance.now() - untrack(() => progress) * durationMs;
    const timer = window.setInterval(() => {
      const ratio = Math.min(1, (performance.now() - started) / durationMs);
      progress = ratio;
      if (ratio >= 1) {
        window.clearInterval(timer);
        goNext();
      }
    }, 50);
    return () => window.clearInterval(timer);
  });

  onMount(() => {
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && e.key !== "Tab" && e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== " ") return;
      if (mediaKeyBlocked(e, box)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onclose();
        return;
      }
      if (e.key === "Tab") {
        trapFocusInContainer(e, box);
        return;
      }
      if (needsConfirm) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (target?.closest("a, input, textarea, select, video, [contenteditable=true]")) return;
        e.preventDefault();
        if (e.key === "ArrowRight") goNext();
        else goPrev();
      } else if (e.key === " ") {
        if (target?.closest("button, a, input, textarea, select, video")) return;
        e.preventDefault();
        paused = !paused;
      }
    };
    let focused = document.hasFocus();
    const onVisibility = () => {
      if (!viewerAlive) return;
      const wasHidden = hidden;
      hidden = !focused || document.visibilityState === "hidden" || mediaInputBlocked(box);
      if (wasHidden && !hidden && photoReady && !mediaError) maybeMarkCurrentStoryRead();
    };
    const onFocus = () => { focused = true; onVisibility(); };
    const onBlur = () => { focused = false; onVisibility(); };
    // An app lock or a second viewer can cover the story without a visibility
    // event. Reuse the shared, scoped observer for portal and Main layers.
    const unsubscribeOverlay = subscribeOverlayMutations(() => onVisibility(), [box]);
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKey, true);
    return () => {
      unsubscribeOverlay?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKey, true);
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  function formatTime(unixSec: number): string {
    if (!unixSec) return "";
    try {
      return new Date(unixSec * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }
</script>

<div class="stories-backdrop" inert={masked} role="presentation" onclick={(e) => { if (e.target === e.currentTarget) onclose(); }}>
  <div
    class="stories-modal"
    bind:this={box}
    role="dialog"
    aria-modal="true"
    aria-label={currentGroup ? `Stories: ${safeGroupTitle}` : "Stories"}
    tabindex="-1"
  >
    <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">{storyAnnouncement}</div>
    {#if needsConfirm && currentGroup}
      <div class="stories-confirm">
        <div class="stories-confirm-icon"><Icon name="eye" size={26} /></div>
        <h2>Открыть Story публично?</h2>
        <p>
          Режим скрытого просмотра Stories выключен. Автор «{safeGroupTitle}» сможет увидеть,
          что вы посмотрели публикацию.
        </p>
        <div class="stories-confirm-actions">
          <button type="button" class="st-btn" onclick={onclose} use:squish>Отмена</button>
          <button type="button" class="st-btn st-btn-primary" onclick={confirmCurrentPeer} use:squish>
            Смотреть
          </button>
        </div>
      </div>
    {:else if currentGroup && currentStory}
      <div class="stories-bars" aria-hidden="true">
        {#each currentGroup.items as item, idx (item.id)}
          {@const fill = idx < storyIndex ? 1 : idx === storyIndex ? progress : 0}
          <div class="stories-bar-track">
            <div class="stories-bar-fill" style:transform="scaleX({fill})"></div>
          </div>
        {/each}
      </div>

      <header class="stories-head">
        <div class="stories-author">
          <Avatar
            peerId={currentGroup.peerId}
            photoId={currentGroup.photoId ?? null}
            title={safeGroupTitle}
            size={28}
            {slot}
          />
          <div class="stories-details">
            <span class="stories-title" title={safeGroupTitle}>{safeGroupTitle}</span>
            <div class="stories-meta">
              <span class="stories-time">{formatTime(currentStory.date)}</span>
              {#if ghostStories}
                <span class="stories-ghost-pill" title="Просмотр скрыт на уровне Rust">
                  <Icon name="ghost" size={12} /> Ghost
                </span>
              {/if}
            </div>
          </div>
        </div>
        <div class="stories-controls">
          <button
            type="button"
            class="st-icon-btn"
            aria-label={paused ? "Продолжить" : "Пауза"}
            onclick={() => (paused = !paused)}
            use:squish
          >
            <Icon name={paused ? "play" : "pause"} size={16} />
          </button>
          <button type="button" class="st-icon-btn" aria-label="Закрыть" onclick={onclose} use:squish>
            <Icon name="close" size={17} />
          </button>
        </div>
      </header>

      <div class="stories-stage">
        <button type="button" class="stories-nav prev" aria-label="Предыдущая Story" disabled={groupIndex === 0 && storyIndex === 0} onclick={goPrev}>
          <Icon name="chevron-left" size={22} />
        </button>

        {#if mediaLoading}
          <div class="stories-placeholder">
            <Icon name="loading-ring" size={26} />
            <span>Загрузка…</span>
          </div>
        {:else if mediaError}
          <div class="stories-placeholder">
            <Icon name="alert-circle" size={24} />
            <span role="status">{mediaError}</span>
            <button type="button" class="st-btn" onclick={retryMedia} use:squish>Повторить</button>
          </div>
        {:else if mediaSrc && currentStory.kind === "video"}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video
            class="stories-media"
            use:videoTeardown
            bind:this={videoEl}
            src={mediaSrc}
            playsinline
            controls
            onplay={(e) => {
              if (!currentVideo(e.currentTarget) || hidden) return e.currentTarget.pause();
              if (e.currentTarget.paused) return;
              stopChatPlayback();
              paused = false;
            }}
            onplaying={(e) => {
              if (!currentVideo(e.currentTarget) || hidden) return e.currentTarget.pause();
              if (e.currentTarget.paused) return;
              paused = false;
              maybeMarkCurrentStoryRead();
            }}
            onpause={(e) => {
              if (currentVideo(e.currentTarget) && !hidden && e.currentTarget.paused && !e.currentTarget.ended) paused = true;
            }}
            ontimeupdate={(e) => {
              const v = e.currentTarget;
              if (currentVideo(v) && v.duration > 0) progress = Math.min(1, v.currentTime / v.duration);
            }}
            onended={(event) => handleVideoEnd(event.currentTarget)}
            onerror={(event) => {
              if (event.currentTarget instanceof HTMLVideoElement && currentVideo(event.currentTarget)) {
                mediaError = "Не удалось воспроизвести видео Story";
              }
            }}
          ></video>
        {:else if mediaSrc && currentStory.kind === "photo"}
          <img
            class="stories-media"
            src={mediaSrc}
            alt={safeCaption || safeGroupTitle}
            draggable="false"
            onload={(event) => {
              // A detached image can finish after navigation or after the viewer closes.
              if (!viewerAlive || !box?.contains(event.currentTarget)) return;
              photoReady = true;
              maybeMarkCurrentStoryRead();
            }}
            onerror={(event) => {
              if (!viewerAlive || !box?.contains(event.currentTarget)) return;
              photoReady = false;
              mediaError = "Не удалось загрузить изображение Story";
            }}
          />
        {:else}
          <div class="stories-placeholder">
            <Icon name="image" size={24} />
            <span role="status">Медиа недоступно</span>
            <button type="button" class="st-btn" onclick={retryMedia} use:squish>Повторить</button>
          </div>
        {/if}

        <button type="button" class="stories-nav next" aria-label="Следующая Story" onclick={goNext}>
          <Icon name="chevron-right" size={22} />
        </button>
      </div>

      {#if safeCaption || currentStory.viewsCount !== null}
        <footer class="stories-foot">
          {#if safeCaption}
            <p class="stories-caption">{safeCaption}</p>
          {/if}
          {#if currentStory.viewsCount !== null}
            <span class="stories-views">
              <Icon name="eye" size={13} /> {currentStory.viewsCount}
            </span>
          {/if}
        </footer>
      {/if}
    {:else}
      <div class="stories-confirm">
        <p>Нет доступных Stories</p>
        <button type="button" class="st-btn" onclick={onclose} use:squish>Закрыть</button>
      </div>
    {/if}
  </div>
</div>

<style>
  .stories-backdrop[inert] { display: none; }
  .stories-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-viewer);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgba(5, 8, 15, 0.82);
    -webkit-backdrop-filter: blur(12px);
    backdrop-filter: blur(12px);
    overscroll-behavior: contain;
    animation: st-fade-in calc(180ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .stories-modal {
    position: relative;
    width: min(440px, 100%);
    height: min(760px, 90dvh, calc(100dvh - 32px));
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-sheet, 22px);
    background: #0c1018;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 28px 72px rgba(0, 0, 0, 0.65);
    color: #f8fafc;
    overflow: hidden;
    outline: none;
    animation: st-pop-in calc(230ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
  }

  .stories-bars {
    display: flex;
    gap: 4px;
    padding: 10px 12px 4px;
    z-index: 3;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .stories-bar-track {
    flex: 1;
    height: 3px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.24);
    overflow: hidden;
  }

  .stories-bar-fill {
    width: 100%;
    height: 100%;
    background: #fff;
    transform-origin: left center;
    will-change: transform;
  }

  .stories-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 12px 10px;
    z-index: 3;
  }

  .stories-author {
    display: grid;
    grid-template-columns: 28px minmax(0, 1fr);
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .stories-details {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 2px;
  }

  .stories-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .stories-title {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .stories-time {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: rgba(248, 250, 252, 0.65);
    flex: none;
  }

  .stories-ghost-pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: color-mix(in srgb, var(--accent) 72%, #ffffff);
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 36%, transparent);
    flex: none;
  }

  .stories-controls {
    display: flex;
    gap: 4px;
    flex: none;
  }

  .st-icon-btn {
    width: 30px;
    height: 30px;
    border: 0;
    border-radius: var(--radius-control, 10px);
    background: rgba(255, 255, 255, 0.1);
    color: #fff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .st-icon-btn:hover {
    background: rgba(255, 255, 255, 0.2);
  }

  .stories-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #070a10;
  }

  .stories-media {
    width: 100%;
    height: 100%;
    object-fit: contain;
    user-select: none;
  }

  .stories-placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    color: rgba(248, 250, 252, 0.7);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    max-height: 100%;
    max-width: calc(100% - 96px);
    overflow-y: auto;
    overscroll-behavior: contain;
    overflow-wrap: anywhere;
    padding: 12px 4px;
    text-align: center;
  }

  .stories-nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 2;
    width: 36px;
    height: 54px;
    border: 0;
    border-radius: 12px;
    background: rgba(0, 0, 0, 0.32);
    color: #fff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    opacity: 0.72;
    transition: opacity 140ms ease, background-color 140ms ease;
  }

  .stories-nav:disabled { visibility: hidden; }

  .stories-nav:hover {
    opacity: 1;
    background: rgba(0, 0, 0, 0.56);
  }

  .stories-nav.prev { left: 8px; }
  .stories-nav.next { right: 8px; }

  .stories-foot {
    padding: 12px 14px;
    background: linear-gradient(180deg, rgba(12, 16, 24, 0.5), rgba(12, 16, 24, 0.94));
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .stories-caption {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
    max-height: min(110px, 17dvh);
    overflow-y: auto;
    overscroll-behavior: contain;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .stories-views {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: rgba(248, 250, 252, 0.65);
  }

  .stories-confirm {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: safe center;
    gap: 12px;
    padding: 28px;
    text-align: center;
  }

  .stories-confirm-icon {
    width: 52px;
    height: 52px;
    border-radius: 16px;
    background: rgba(90, 169, 255, 0.16);
    color: var(--accent, #5aa9ff);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .stories-confirm h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
  }

  .stories-confirm p {
    margin: 0;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.5;
    color: rgba(248, 250, 252, 0.72);
  }

  .stories-confirm-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
    margin-top: 8px;
  }

  .st-btn {
    padding: 8px 16px;
    border-radius: var(--radius-control, 11px);
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(255, 255, 255, 0.08);
    color: #fff;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }

  .st-btn-primary {
    border-color: transparent;
    background: var(--accent, #5aa9ff);
    color: var(--accent-text, #0b1626);
    font-weight: 600;
  }

  @keyframes st-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes st-pop-in {
    from { opacity: 0; transform: scale(0.95) translate3d(0, 10px, 0); }
    to { opacity: 1; transform: scale(1) translate3d(0, 0, 0); }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-hq="false"])) .stories-backdrop,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-hq="false"])) .stories-modal {
    animation: none;
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"])) .stories-nav {
    transition: none;
  }

  :global(:root[data-eco="true"]) .stories-backdrop,
  :global(:root[data-hq="false"]) .stories-backdrop,
  :global(:root[data-bg-idle="true"]) .stories-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (max-height: 580px) {
    .stories-head { padding-block: 3px 7px; }
    .stories-foot { padding-block: 7px; gap: 2px; }
    .stories-placeholder { padding-block: 4px; gap: 6px; }
  }

  @media (prefers-reduced-transparency: reduce) {
    .stories-backdrop {
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
      background: #05080f;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .stories-backdrop, .stories-modal { animation: none; }
    .stories-nav { transition: none; }
  }
</style>
