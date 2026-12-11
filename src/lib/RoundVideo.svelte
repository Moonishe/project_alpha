<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { invoke } from "@tauri-apps/api/core";
  import type { RoundWindowCommand, RoundWindowSession } from "./generated-types";
  import {
    acquireMessageFileUrl,
    api,
    deletedMediaUrl,
    messageImageUrl,
    formatDuration,
    getCurrentAccountSlot,
    type Message,
  } from "./ipc";
  import { skipsPosterFetch } from "./mediaPoster";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { roundPlayback, roundSessionId, type RoundSession } from "./roundPlayback.svelte";
  import { settings } from "./settings.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { observeInViewport, pageVisible } from "./viewport.svelte";
  import Icon from "./Icon.svelte";

  type RoundApiExt = {
    roundWindowOpen?: (scale?: number | null, session?: RoundWindowSession | null) => Promise<void>;
    roundWindowUpdate?: (scale?: number | null, session?: RoundWindowSession | null) => Promise<void>;
    roundWindowClose?: (sessionId?: string | null) => Promise<void>;
  };

  let {
    message,
    active = false,
    slot = undefined,
    onstart,
    onopen,
  }: {
    message: Message;
    active?: boolean;
    slot?: string;
    onstart?: () => void;
    onopen?: (message: Message) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let video = $state<HTMLVideoElement>();
  let poster = $state<string | null>(null);
  let src = $state<string | null>(null);
  let loading = $state(false);
  let error = $state("");
  let playing = $state(false);
  let position = $state(0);
  let duration = $state(0);
  let inPip = $state(false);
  let fileHandle: { promise: Promise<string>; release: () => void } | null = null;
  function releaseFileHandle() {
    fileHandle?.release();
    fileHandle = null;
  }

  const preserved = $derived(message.deleted && !!message.mediaPath);
  const cacheSlot = $derived(slot ?? getCurrentAccountSlot());
  const cacheState = $derived(preserved ? null : messageCacheState(cacheSlot, message.peerId, message.id));
  let loadSeq = 0;
  let suppressAutoplayOnce = false;
  const allowSession = $derived(!message.ephemeral && !message.deleted);
  const canPip = $derived(
    Boolean(
      src &&
        allowSession &&
        typeof document !== "undefined" &&
        document.pictureInPictureEnabled &&
        typeof video?.requestPictureInPicture === "function",
    ),
  );
  const total = $derived(duration || message.duration);
  const progress = $derived(total > 0 ? Math.min(1, position / total) : 0);
  // r=48 → circumference ≈ 301.6, used for the progress ring dash offset.
  const CIRC = 301.6;

  let destroyed = false;
  let withinFar = true;
  let handoffBusy = false;
  let registeredInController = false;

  function matchesSession(sess: RoundSession | null): sess is RoundSession {
    return Boolean(
      sess &&
        sess.slot === (slot ?? "") &&
        sess.peerId === message.peerId &&
        sess.messageId === message.id,
    );
  }

  function isFloatingOwner(): boolean {
    const sess = roundPlayback.session;
    return matchesSession(sess) && sess.owner === "floating";
  }

  function openRoundWindow(scale: number, session: RoundWindowSession): Promise<void> {
    const fn = (api as unknown as RoundApiExt).roundWindowOpen;
    return fn ? fn(scale, session) : invoke<void>("round_window_open", { scale, session });
  }

  function updateRoundWindow(session: RoundWindowSession, scale: number): Promise<void> {
    const fn = (api as unknown as RoundApiExt).roundWindowUpdate;
    return fn ? fn(scale, session) : invoke<void>("round_window_update", { scale, session });
  }

  function closeRoundWindow(sessionId?: string | null): Promise<void> {
    const fn = (api as unknown as RoundApiExt).roundWindowClose;
    return fn
      ? fn(sessionId ?? null)
      : invoke<void>("round_window_close", { sessionId: sessionId ?? null });
  }

  function buildFloatingPayload(
    isPlaying: boolean,
    pos: number,
    muted: boolean,
    rate: number,
    sessionId?: string | null,
  ): RoundWindowSession | null {
    if (!src) return null;
    const activeSess = roundPlayback.session;
    const resolvedId =
      sessionId ?? (matchesSession(activeSess) ? roundSessionId(activeSess) : null);
    return {
      sessionId: resolvedId,
      peerId: message.peerId,
      messageId: message.id,
      slot: slot ?? null,
      src,
      title: sanitizeDisplayLabel(message.senderName) || "Видеосообщение",
      playing: isPlaying,
      muted,
      positionSec: pos,
      durationSec: total || 0,
      playbackRate: rate,
      scale: settings.floatingRoundScale,
    };
  }

  function exitBrowserPip(target = video): void {
    if (
      typeof document !== "undefined" &&
      target &&
      document.pictureInPictureElement === target &&
      typeof document.exitPictureInPicture === "function"
    ) {
      document.exitPictureInPicture().catch(() => {});
    }
    inPip = false;
  }

  async function togglePip(event: MouseEvent): Promise<void> {
    event.stopPropagation();
    if (!video || !src || !allowSession || isFloatingOwner()) return;
    if (
      inPip ||
      (typeof document !== "undefined" && document.pictureInPictureElement === video)
    ) {
      await document.exitPictureInPicture?.().catch(() => {});
      return;
    }
    if (typeof video.requestPictureInPicture === "function") {
      try {
        await video.requestPictureInPicture();
      } catch {
        // Browser rejected PiP request.
      }
    }
  }

  async function initiateFloatingHandoff(): Promise<void> {
    if (handoffBusy || !allowSession || !settings.floatingRoundVideo || inPip || !src || !video) {
      return;
    }
    const sess = roundPlayback.session;
    if (sess && !matchesSession(sess)) return;
    if (sess?.owner === "floating") return;
    if (!playing && !(matchesSession(sess) && sess.owner === "inline" && sess.playing)) return;

    const currentPos = Number.isFinite(video.currentTime) ? video.currentTime : position;
    const currentVol = Number.isFinite(video.volume) ? video.volume : 1;
    const currentMuted = Boolean(video.muted);
    const currentRate =
      Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;

    let inlineSess = matchesSession(sess) ? sess : null;
    if (!inlineSess) {
      inlineSess = roundPlayback.activateInline(
        slot ?? "",
        message.peerId,
        message.id,
        currentPos,
        currentVol,
        true,
      );
      registeredInController = true;
    } else {
      roundPlayback.updateProgress(inlineSess.generation, currentPos, currentVol, true);
    }

    handoffBusy = true;
    // Pause inline video first before transferring ownership to the floating window.
    video.pause();
    playing = false;
    position = currentPos;

    const handedOff = roundPlayback.handoffToFloating(
      settings.floatingRoundScale,
      inlineSess.generation,
    );
    if (!handedOff) {
      handoffBusy = false;
      return;
    }

    const payload = buildFloatingPayload(
      true,
      currentPos,
      currentMuted,
      currentRate,
      roundSessionId(handedOff),
    );
    if (!payload) {
      roundPlayback.rollback(handedOff.generation);
      handoffBusy = false;
      return;
    }

    try {
      await openRoundWindow(settings.floatingRoundScale, payload);
      roundPlayback.confirmHandoff(handedOff.generation);
      const activeSess = roundPlayback.session;
      if (!destroyed && video && matchesSession(activeSess) && activeSess.owner === "floating") {
        // Release the inline video decoder while the floating window owns playback
        // so WebView2 does not retain two decoded 640x640 round video pipelines.
        releaseVideo(video);
      }
    } catch {
      const rolledBack = roundPlayback.rollback(handedOff.generation);
      if (rolledBack && !destroyed && video && src && active) {
        position = rolledBack.position;
        video.currentTime = rolledBack.position;
        video.volume = rolledBack.volume;
        if (rolledBack.playing) {
          video.play().catch(() => {});
        }
      }
    } finally {
      handoffBusy = false;
    }
  }

  async function reverseHandoff(resumeIfPlaying: boolean): Promise<void> {
    const sess = roundPlayback.session;
    if (!matchesSession(sess) || sess.owner !== "floating") return;

    const wasPlaying = sess.playing;
    const pos = sess.position;
    const vol = sess.volume;
    const closingSessionId = roundSessionId(sess);
    const handedBack = roundPlayback.handoffToInline(sess.generation);

    handoffBusy = true;
    try {
      await closeRoundWindow(closingSessionId).catch(() => {});
    } finally {
      handoffBusy = false;
    }

    if (destroyed) return;
    const current = roundPlayback.session;
    if (!handedBack || !matchesSession(current) || current.generation !== handedBack.generation) {
      return;
    }
    roundPlayback.confirmHandoff(handedBack.generation);
    if (!resumeIfPlaying) {
      roundPlayback.updateProgress(handedBack.generation, pos, vol, false);
    }

    position = pos;
    if (video && src) {
      video.volume = vol;
      if (!video.getAttribute("src")) {
        suppressAutoplayOnce = !(resumeIfPlaying && wasPlaying && active);
        video.src = src;
        video.load();
      } else {
        video.currentTime = pos;
        if (resumeIfPlaying && wasPlaying && active) {
          video.play().catch(() => {});
        } else {
          video.pause();
          playing = false;
        }
      }
    }
  }

  async function closeFloatingSession(reason: "close" | "ended"): Promise<void> {
    const sess = roundPlayback.session;
    if (!matchesSession(sess)) return;
    const pos = reason === "ended" ? 0 : sess.position;
    const vol = sess.volume;
    const closingSessionId = roundSessionId(sess);

    handoffBusy = true;
    try {
      if (sess.owner === "floating") {
        await closeRoundWindow(closingSessionId).catch(() => {});
      }
    } finally {
      handoffBusy = false;
    }

    const current = roundPlayback.session;
    if (destroyed || !matchesSession(current) || current.generation !== sess.generation) return;
    roundPlayback.clearSession(reason);
    registeredInController = false;
    position = pos;
    playing = false;
    if (video) {
      video.pause();
      if (!withinFar && !inPip) {
        releaseFileHandle();
        releaseVideo(video);
        src = null;
      } else if (src) {
        video.currentTime = pos;
        video.volume = vol;
      }
    } else if (!withinFar && !inPip) {
      releaseFileHandle();
      src = null;
    }
  }

  // Poster (thumbnail) loads lazily near the viewport; a preserved video file
  // is not worth fetching just to draw a poster (the viewer loads it on play).
  $effect(() => {
    const peerId = message.peerId;
    const msgId = message.id;
    const currentSlot = slot;
    const isPreserved = preserved;
    if (!box || cacheState || skipsPosterFetch(message)) return;
    const el = box;
    let current = true;
    const load = () => {
      if (poster) return;
      const fn = isPreserved ? deletedMediaUrl : messageImageUrl;
      fn(peerId, msgId, currentSlot).then(
        (url) => {
          if (current) poster = url;
        },
        () => {},
      );
    };
    const stopNear = observeInViewport(el, "400px", (entry) => {
      if (entry.isIntersecting) load();
    });
    return () => {
      current = false;
      stopNear();
    };
  });

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el) return;
    el.pause();
    el.removeAttribute("src");
    el.load();
  }

  $effect(() => {
    if (cacheState !== "evicted") return;
    untrack(() => {
      loadSeq += 1;
      releaseFileHandle();
      exitBrowserPip(video);
      releaseVideo(video);
      poster = null;
      src = null;
      loading = false;
      error = "";
      playing = false;
      position = 0;
      duration = 0;
      const session = roundPlayback.session;
      if (matchesSession(session)) {
        roundPlayback.clearSession("close");
        if (session.owner === "floating") void closeRoundWindow().catch(() => {});
      }
    });
  });

  function videoLifecycle(node: HTMLVideoElement) {
    return {
      destroy() {
        releaseVideo(node);
      },
    };
  }

  // Release the full file well off-screen so a long scrollback does not retain
  // every decoded video; the poster stays and re-entry reloads on play.
  $effect(() => {
    if (!box) return;
    const el = box;
    const stopFar = observeInViewport(el, "600px", (entry) => {
      withinFar = entry.isIntersecting;
      if (!entry.isIntersecting && !inPip && !isFloatingOwner()) {
        releaseFileHandle();
        releaseVideo(video);
        src = null;
        playing = false;
      }
    });
    return stopFar;
  });

  // Track browser PiP enter/leave events on the mounted video element.
  $effect(() => {
    const el = video;
    if (!el) return;
    const onEnter = () => {
      inPip = true;
    };
    const onLeave = () => {
      inPip = false;
      if (!withinFar && !isFloatingOwner()) {
        releaseFileHandle();
        releaseVideo(el);
        src = null;
        playing = false;
      }
    };
    el.addEventListener("enterpictureinpicture", onEnter);
    el.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      el.removeEventListener("enterpictureinpicture", onEnter);
      el.removeEventListener("leavepictureinpicture", onLeave);
    };
  });

  // Exit browser PiP and clear active session on slot change, deletion, or TTL change.
  let prevIdentity: string | null = null;
  let prevSessionKey: { slot: string; peerId: number; messageId: number } | null = null;
  $effect(() => {
    const nextIdentity = `${cacheSlot}:${message.peerId}:${message.id}`;
    const nextSessionKey = { slot: slot ?? "", peerId: message.peerId, messageId: message.id };
    const isDeleted = message.deleted;
    const isEphemeral = Boolean(message.ephemeral);
    if (prevIdentity === null) {
      prevIdentity = nextIdentity;
      prevSessionKey = nextSessionKey;
    } else if (nextIdentity !== prevIdentity) {
      if (prevSessionKey) {
        const oldSess = roundPlayback.session;
        if (
          oldSess &&
          oldSess.slot === prevSessionKey.slot &&
          oldSess.peerId === prevSessionKey.peerId &&
          oldSess.messageId === prevSessionKey.messageId
        ) {
          if (oldSess.owner === "floating") {
            void closeRoundWindow().catch(() => {});
          }
          roundPlayback.clearSession("switch");
        }
      }
      prevIdentity = nextIdentity;
      prevSessionKey = nextSessionKey;
      loadSeq += 1;
      registeredInController = false;
      exitBrowserPip(video);
      releaseFileHandle();
      releaseVideo(video);
      poster = null;
      src = null;
      loading = false;
      error = "";
      playing = false;
      position = 0;
      duration = 0;
    }
    if (isDeleted || isEphemeral) {
      exitBrowserPip(video);
      if (isDeleted) {
        video?.pause();
        playing = false;
      }
      if (matchesSession(roundPlayback.session)) {
        if (roundPlayback.session.owner === "floating") {
          void closeRoundWindow().catch(() => {});
        }
        roundPlayback.clearSession(isDeleted ? "delete" : "ttl");
      }
    }
  });

  // Sync with app-level roundPlayback controller (external audio stop, account/chat clear).
  $effect(() => {
    const sess = roundPlayback.session;
    if (!allowSession) return;
    if (matchesSession(sess)) {
      if (sess.owner === "inline" && !sess.playing && playing && !handoffBusy) {
        video?.pause();
      }
    } else if (registeredInController) {
      registeredInController = false;
      if (playing && !inPip) {
        video?.pause();
      }
    }
  });

  // Only one round plays at a time: a different active round pauses this one.
  $effect(() => {
    if (!active && playing) video?.pause();
  });
  // IntersectionObserver alone keeps reporting "visible" while the window is
  // hidden, so pause or hand off to floating PiP when page visibility drops.
  $effect(() => {
    if (!pageVisible()) {
      if (inPip || isFloatingOwner()) return;
      if (allowSession && settings.floatingRoundVideo && playing && src) {
        void initiateFloatingHandoff();
        return;
      }
      video?.pause();
    }
  });

  // Window focus/blur & visibilitychange listeners — attach only for the active, playing, or floating round.
  $effect(() => {
    if (typeof window === "undefined") return;
    if (!allowSession || (!active && !playing && !isFloatingOwner())) return;
    const onBlur = () => {
      if (allowSession && settings.floatingRoundVideo && playing && src && !inPip) {
        void initiateFloatingHandoff();
      }
    };
    const onFocus = () => {
      if (isFloatingOwner()) {
        void reverseHandoff(true);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible" && isFloatingOwner()) {
        void reverseHandoff(true);
      }
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });

  // Listen to commands emitted from the floating "round-pip" window (only when active/playing/floating).
  $effect(() => {
    if (typeof window === "undefined" || !allowSession) return;
    if (!active && !playing && !isFloatingOwner()) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<RoundWindowCommand>("round:command", (event) => {
          if (cancelled || destroyed) return;
          const sess = roundPlayback.session;
          if (!matchesSession(sess)) return;
          const cmd = event.payload;
          if (!cmd || typeof cmd.command !== "string") return;
          const expectedId = roundSessionId(sess);
          const expectedSlot = sess.slot || null;
          if (cmd.command === "ready") {
            if (
              cmd.sessionId != null &&
              (cmd.sessionId !== expectedId || (cmd.slot ?? null) !== expectedSlot)
            ) {
              return;
            }
            if (sess.owner === "floating") {
              const payload = buildFloatingPayload(
                handoffBusy ? true : sess.playing,
                sess.position,
                Boolean(video?.muted),
                video && Number.isFinite(video.playbackRate) && video.playbackRate > 0
                  ? video.playbackRate
                  : 1,
                expectedId,
              );
              if (payload) {
                void updateRoundWindow(payload, settings.floatingRoundScale).catch(() => {});
              }
            }
            return;
          }
          if (
            cmd.sessionId !== expectedId ||
            (cmd.slot ?? null) !== expectedSlot
          ) {
            return;
          }

          if (cmd.command === "play") {
            if (cmd.value !== null && Number.isFinite(cmd.value)) position = cmd.value;
            roundPlayback.updateProgress(
              sess.generation,
              cmd.value ?? sess.position,
              sess.volume,
              true,
            );
            return;
          }

          if (cmd.command === "pause") {
            if (cmd.value !== null && Number.isFinite(cmd.value)) position = cmd.value;
            roundPlayback.updateProgress(
              sess.generation,
              cmd.value ?? sess.position,
              sess.volume,
              false,
            );
            return;
          }

          if (cmd.command === "progress") {
            if (cmd.value !== null && Number.isFinite(cmd.value)) {
              position = cmd.value;
              roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume, sess.playing);
            }
            return;
          }

          if (cmd.command === "return" || cmd.command === "toggle") {
            if (cmd.value !== null && Number.isFinite(cmd.value)) {
              roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume, sess.playing);
            }
            void reverseHandoff(true);
            return;
          }

          if (cmd.command === "close" || cmd.command === "error") {
            if (cmd.value !== null && Number.isFinite(cmd.value)) {
              roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume, false);
            }
            void closeFloatingSession("close");
            return;
          }

          if (cmd.command === "ended") {
            void closeFloatingSession("ended");
          }
        }),
      )
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  });

  onDestroy(() => {
    destroyed = true;
    loadSeq += 1;
    releaseFileHandle();
    exitBrowserPip(video);
    releaseVideo(video);
    if (matchesSession(roundPlayback.session)) {
      if (roundPlayback.session.owner === "floating") {
        void closeRoundWindow().catch(() => {});
      }
      roundPlayback.clearSession("switch");
    }
  });

  async function start() {
    if (!preserved && !allowMessageCacheLoad(cacheSlot, message.peerId, message.id)) return;
    onstart?.();
    if (src) {
      video?.play().catch(() => {});
      return;
    }
    if (loading) return;
    loading = true;
    error = "";
    const reqPeer = message.peerId;
    const reqId = message.id;
    const seq = ++loadSeq;
    try {
      let resolved: string;
      if (preserved) {
        resolved = await deletedMediaUrl(reqPeer, reqId, slot);
      } else {
        releaseFileHandle();
        const handle = acquireMessageFileUrl(reqPeer, reqId, undefined, slot, true);
        fileHandle = handle;
        resolved = await handle.promise;
      }
      if (seq !== loadSeq) return;
      if (destroyed || !withinFar || message.peerId !== reqPeer || message.id !== reqId) {
        releaseFileHandle();
        return;
      }
      src = resolved;
    } catch {
      if (seq !== loadSeq) return;
      releaseFileHandle();
      if (!destroyed) error = "Не удалось загрузить";
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  function toggle() {
    if (isFloatingOwner()) {
      void reverseHandoff(true);
      return;
    }
    if (video && src) {
      if (video.paused) {
        onstart?.();
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    } else {
      void start();
    }
  }

  function seek(seconds: number) {
    position = seconds;
    const sess = roundPlayback.session;
    if (allowSession && matchesSession(sess) && sess.owner === "floating") {
      roundPlayback.updateProgress(sess.generation, seconds, sess.volume, sess.playing);
      const payload = buildFloatingPayload(
        sess.playing,
        seconds,
        Boolean(video?.muted),
        video && Number.isFinite(video.playbackRate) && video.playbackRate > 0
          ? video.playbackRate
          : 1,
      );
      if (payload) {
        void updateRoundWindow(payload, settings.floatingRoundScale).catch(() => {});
      }
      return;
    }
    if (video && src) {
      video.currentTime = seconds;
    } else {
      void start();
    }
  }
  // Keep round video playback speed synced with voice playback rate setting.
  $effect(() => {
    const rate = settings.voicePlaybackRate;
    if (video && Number.isFinite(rate) && rate > 0 && video.playbackRate !== rate) {
      video.playbackRate = rate;
    }
  });
</script>

<div class="round-wrap">
  <div class="round-player" bind:this={box} class:playing>
    {#if src}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video
        use:videoLifecycle
        bind:this={video}
        {src}
        poster={poster ?? undefined}
        playsinline
        preload="metadata"
        disablePictureInPicture={Boolean(message.ephemeral || message.deleted)}
        onclick={toggle}
        ontimeupdate={() => {
          if (!video) return;
          position = video.currentTime;
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              position,
              Number.isFinite(video.volume) ? video.volume : 1,
              playing,
            );
          }
        }}
        onvolumechange={() => {
          if (!video) return;
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              Number.isFinite(video.currentTime) ? video.currentTime : position,
              Number.isFinite(video.volume) ? video.volume : 1,
              playing,
            );
          }
        }}
        onloadedmetadata={() => {
          if (video) {
            duration = video.duration || message.duration;
            const rate = settings.voicePlaybackRate;
            if (Number.isFinite(rate) && rate > 0) video.playbackRate = rate;
            if (video.currentTime === 0 && position > 0) video.currentTime = position;
            // Only play if still the active round (another may have taken over
            // while the file loaded).
            if (suppressAutoplayOnce) {
              suppressAutoplayOnce = false;
            } else if (active && pageVisible() && !isFloatingOwner()) {
              video.play().catch(() => {});
            }
          }
        }}
        onerror={() => {
          error = "Не удалось воспроизвести";
          src = null;
          playing = false;
          exitBrowserPip(video);
          releaseFileHandle();
        }}
        onplay={() => {
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "floating") {
            video?.pause();
            playing = false;
            return;
          }
          playing = true;
          if (!allowSession) return;
          const currentPos = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
          const currentVol = video && Number.isFinite(video.volume) ? video.volume : 1;
          if (matchesSession(sess) && sess.owner === "inline") {
            registeredInController = true;
            roundPlayback.updateProgress(sess.generation, currentPos, currentVol, true);
          } else if (!handoffBusy) {
            registeredInController = true;
            roundPlayback.activateInline(
              slot ?? "",
              message.peerId,
              message.id,
              currentPos,
              currentVol,
              true,
            );
          }
        }}
        onpause={() => {
          playing = false;
          const sess = roundPlayback.session;
          if (!handoffBusy && allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              video && Number.isFinite(video.currentTime) ? video.currentTime : position,
              video && Number.isFinite(video.volume) ? video.volume : 1,
              false,
            );
          }
        }}
        onended={() => {
          playing = false;
          position = 0;
          if (video) video.currentTime = 0;
          exitBrowserPip(video);
          if (matchesSession(roundPlayback.session)) {
            if (roundPlayback.session.owner === "floating") {
              void closeRoundWindow().catch(() => {});
            }
            roundPlayback.clearSession("ended");
            registeredInController = false;
          }
          if (message.ephemeral) {
            releaseFileHandle();
            releaseVideo(video);
            src = null;
          }
        }}
      ></video>
    {:else if poster}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <img src={poster} alt="" draggable="false" decoding="async" onclick={toggle} />
    {:else}
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
      <div class="round-empty" onclick={toggle}></div>
    {/if}

    <svg class="ring" viewBox="0 0 100 100" aria-hidden="true">
      <circle class="ring-track" cx="50" cy="50" r="48" />
      <circle class="ring-progress" cx="50" cy="50" r="48" style:stroke-dashoffset={CIRC * (1 - progress)} />
    </svg>

    <button
      class="center"
      aria-label={loading ? "Загрузка кружка" : playing ? "Пауза" : "Воспроизвести"}
      aria-busy={loading || undefined}
      onclick={toggle}
    >
      {#if loading}
        <Icon name="loading-ring" size={22} strokeWidth={2.2} tone="solid" />
      {:else if playing}
        <Icon name="pause" size={24} filled tone="solid" />
      {:else}
        <Icon name="play" size={24} filled tone="solid" />
      {/if}
    </button>

    <div class="scrub">
      <input
        class="os-range"
        type="range"
        min="0"
        max={Math.max(1, total)}
        step="0.05"
        value={position}
        disabled={total <= 0}
        aria-label="Перемотка"
        oninput={(e) => seek(Number(e.currentTarget.value))}
      />
    </div>
    {#if error}<span class="err">{error}</span>{/if}
  </div>
  <span class="time">{formatDuration(playing || position > 0 ? position : total)}</span>
  {#if canPip}
    <button
      type="button"
      class="pip-btn"
      class:active={inPip}
      aria-label={inPip ? "Выйти из PiP" : "Картинка в картинке"}
      title={inPip ? "Выйти из PiP" : "Картинка в картинке"}
      aria-pressed={inPip}
      onclick={togglePip}
    >
      <Icon name="pip" size={14} tone="solid" />
    </button>
  {/if}
  {#if onopen}
    <button class="expand" aria-label="Развернуть" onclick={() => onopen?.(message)}>
      <Icon name="expand" size={14} tone="solid" />
    </button>
  {/if}
</div>

<style>
  .round-wrap {
    position: relative;
    width: var(--round-size, 240px);
    max-width: 100%;
  }

  .round-player {
    position: relative;
    width: 100%;
    aspect-ratio: 1;
    border-radius: 50%;
    overflow: hidden;
    background: #000;
    cursor: pointer;
  }
  .round-player:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  video,
  img,
  .round-empty {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .ring {
    position: absolute;
    inset: 2px;
    width: calc(100% - 4px);
    height: calc(100% - 4px);
    transform: rotate(-90deg);
    pointer-events: none;
  }
  .ring circle {
    fill: none;
    stroke-width: 3;
    stroke-linecap: round;
  }
  .ring .ring-track {
    stroke: rgb(255 255 255 / 30%);
    filter: drop-shadow(0 0 1px rgb(0 0 0 / 55%));
  }
  .ring .ring-progress {
    stroke: var(--accent);
    stroke-dasharray: 301.6;
  }
  .center {
    position: absolute;
    inset: 0;
    margin: auto;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.45);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    opacity: 1;
    transition: opacity 0.15s;
  }
  .playing .center {
    opacity: 0;
  }
  .round-player:hover .center,
  .center:focus-visible {
    opacity: 1;
  }
  .center:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .scrub {
    position: absolute;
    left: 22%;
    right: 22%;
    bottom: 12%;
    height: 22px;
    display: flex;
    align-items: center;
    opacity: 0.55;
    transition: opacity 0.15s;
  }
  .round-player:hover .scrub,
  .round-player:not(.playing) .scrub {
    opacity: 1;
  }
  .scrub input {
    width: 100%;
    margin: 0;
    cursor: pointer;
    accent-color: var(--accent);
  }
  .time {
    position: absolute;
    left: 4px;
    bottom: 4px;
    padding: 2px 7px;
    border-radius: 9999px;
    background: rgb(10 16 24 / 0.72);
    box-shadow: inset 0 0 0 0.5px rgb(255 255 255 / 18%);
    color: #fff;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
    pointer-events: none;
  }
  .err {
    position: absolute;
    left: 50%;
    bottom: 26%;
    transform: translateX(-50%);
    max-width: calc(100% - 24px);
    padding: 3px 9px;
    border-radius: 999px;
    background: rgb(10 16 24 / 0.82);
    border: 1px solid rgb(255 255 255 / 18%);
    text-align: center;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: #fff;
  }
  .expand,
  .pip-btn {
    position: absolute;
    top: 4px;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    background: rgb(0 0 0 / 0.55);
    color: #fff;
    border: none;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .expand {
    right: 4px;
  }
  .pip-btn {
    left: 4px;
  }
  .pip-btn.active {
    opacity: 1;
    background: var(--accent);
    color: var(--accent-text, #06121f);
  }
  .expand:hover,
  .pip-btn:hover,
  .center:hover {
    background: rgb(0 0 0 / 0.72);
  }
  .pip-btn.active:hover {
    background: var(--accent);
  }
  .round-wrap:hover .expand,
  .expand:focus-visible,
  .round-wrap:hover .pip-btn,
  .pip-btn:focus-visible {
    opacity: 1;
  }
  :global(:root[data-reduced-motion="true"]) .center,
  :global(:root[data-reduced-motion="true"]) .scrub,
  :global(:root[data-reduced-motion="true"]) .expand,
  :global(:root[data-reduced-motion="true"]) .pip-btn {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .center,
    .scrub,
    .expand,
    .pip-btn {
      transition: none;
    }
  }
</style>
