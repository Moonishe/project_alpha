<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onDestroy, untrack } from "svelte";
  import {
    acquireMessageFileUrl,
    deletedMediaUrl,
    messageImageUrl,
    formatDuration,
    getCurrentAccountSlot,
    invalidateMessageMedia,
    subscribeMediaInvalidation,
    type Message,
  } from "./ipc";
  import { floatingRound, type RoundFileHandle } from "./floatingRoundController.svelte";
  import { skipsPosterFetch } from "./mediaPoster";
  import { allowMessageCacheLoad, messageCacheState } from "./messageMediaCache.svelte";
  import { roundPlayback, roundSessionId, type RoundSession } from "./roundPlayback.svelte";
  import { settings } from "./settings.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { observeInViewport, pageVisible } from "./viewport.svelte";
  import Icon from "./Icon.svelte";
  import { screenMask } from "./streamer";

  const mask = screenMask();
  const masked = $derived(mask.enabled());

  let {
    message,
    active = false,
    slot = undefined,
    onstart,
    onplaying,
    onopen,
  }: {
    message: Message;
    active?: boolean;
    slot?: string;
    onstart?: () => void;
    onplaying?: () => void;
    onopen?: (message: Message, resumeAt?: number) => void;
  } = $props();

  let box = $state<HTMLDivElement>();
  let video = $state<HTMLVideoElement>();
  let poster = $state<string | null>(null);
  let src = $state<string | null>(null);
  let loading = $state(false);
  let error = $state("");
  let pipNotice = $state("");
  let pipNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let playing = $state(false);

  function clearPipNotice(): void {
    if (pipNoticeTimer !== null) {
      clearTimeout(pipNoticeTimer);
      pipNoticeTimer = null;
    }
    pipNotice = "";
  }

  function showPipNotice(messageText: string): void {
    if (pipNoticeTimer !== null) {
      clearTimeout(pipNoticeTimer);
    }
    pipNotice = messageText;
    pipNoticeTimer = setTimeout(() => {
      pipNotice = "";
      pipNoticeTimer = null;
    }, 4500);
  }
  let position = $state(0);
  let duration = $state(0);
  let inPip = $state(false);
  let fileHandle: RoundFileHandle | null = null;
  function releaseFileHandle() {
    fileHandle?.release();
    fileHandle = null;
  }

  const preserved = $derived(message.deleted && !!message.mediaPath);
  const peer = $derived(message.peerId);
  const id = $derived(message.id);
  const cacheSlot = $derived(slot ?? getCurrentAccountSlot());
  const cacheState = $derived(preserved ? null : messageCacheState(cacheSlot, peer, id));
  let loadSeq = 0;
  let suppressAutoplayOnce = false;
  let suppressAutoFloatOnce = false;
  let restoredVolume: number | null = null;
  let restoredMuted: boolean | null = null;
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
  let withinNear = true;
  let wantPlay = false;
  let pendingFloating = false;
  let registeredInController = false;

  const floatingSessionId = $derived(
    roundPlayback.session &&
      roundPlayback.session.slot === (slot ?? "") &&
      roundPlayback.session.peerId === message.peerId &&
      roundPlayback.session.messageId === message.id &&
      roundPlayback.session.owner === "floating"
      ? roundSessionId(roundPlayback.session)
      : null,
  );
  const isFloatingOwned = $derived(floatingSessionId !== null);
  const listenEligible = $derived(!masked && allowSession && (active || playing || wantPlay || isFloatingOwned));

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
    if (masked || !video || !src || !allowSession || isFloatingOwner()) return;
    if (
      inPip ||
      (typeof document !== "undefined" && document.pictureInPictureElement === video)
    ) {
      await document.exitPictureInPicture?.().catch(() => {});
      return;
    }
    if (typeof video.requestPictureInPicture === "function") {
      clearPipNotice();
      try {
        const requested = video;
        await requested.requestPictureInPicture();
        if (masked || destroyed || video !== requested) exitBrowserPip(requested);
      } catch {
        if (!destroyed && !masked) {
          showPipNotice(
            video.readyState < 1 ? "Видео ещё загружается для PiP" : "Не удалось открыть PiP",
          );
        }
      }
    }
  }

  async function initiateFloatingHandoff(): Promise<void> {
    if (
      masked ||
      floatingRound.isBusy ||
      !allowSession ||
      !settings.floatingRoundVideo ||
      inPip ||
      !src ||
      !video
    ) {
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

    // Pause inline video before transferring ownership and media handle to the global controller.
    video.pause();
    playing = false;
    position = currentPos;
    pendingFloating = false;
    registeredInController = true;

    const transferredHandle = fileHandle;
    fileHandle = null;

    await floatingRound.initiateFloatingHandoff({
      slot: slot ?? "",
      peerId: message.peerId,
      messageId: message.id,
      src,
      title: sanitizeDisplayLabel(message.senderName) || "Видеосообщение",
      duration: total || 0,
      position: currentPos,
      volume: currentVol,
      muted: currentMuted,
      playbackRate: currentRate,
      fileHandle: transferredHandle,
      inlineGeneration: matchesSession(sess) ? sess.generation : undefined,
    });
  }

  async function reverseHandoff(resumeIfPlaying: boolean, explicit = false): Promise<void> {
    if (!isFloatingOwner()) return;
    await floatingRound.reverseHandoff(resumeIfPlaying, explicit);
  }

  function ensureInlineSource() {
    if (!video || !src) return;
    if (!video.getAttribute("src")) {
      video.src = src;
      video.load();
    }
  }

  // Registration checks for a pending handoff. Do not subscribe every mounted
  // row to the controller's session and re-register it on each progress tick.
  $effect(() => {
    const currentSlot = slot ?? "";
    const peerId = peer;
    const messageId = id;
    return untrack(() => floatingRound.registerInlineHost({
      slot: currentSlot,
      peerId,
      messageId,
      getSrc: () => src,
      getTitle: () => sanitizeDisplayLabel(message.senderName) || "Видеосообщение",
      getDuration: () => total || 0,
      getVolume: () => (video && Number.isFinite(video.volume) ? video.volume : 1),
      getMuted: () => Boolean(video?.muted),
      getPlaybackRate: () =>
        video && Number.isFinite(video.playbackRate) && video.playbackRate > 0
          ? video.playbackRate
          : settings.voicePlaybackRate || 1,
      isWithinNear: () => withinNear,
      onFloatingProgress: (pos, vol) => {
        if (destroyed) return;
        position = pos;
        if (video && Number.isFinite(vol)) {
          video.volume = Math.max(0, Math.min(1, vol));
        }
      },
      onFloatingPlaying: () => {
        if (!destroyed && !masked && active && isFloatingOwner()) onplaying?.();
      },
      onFloatingConfirmed: () => {
        if (!destroyed && video) {
          releaseVideo(video);
        }
      },
      onFloatingRollback: (rolledBack, returnedHandle) => {
        if (returnedHandle) {
          releaseFileHandle();
          fileHandle = returnedHandle;
        }
        if (!destroyed && !masked && video && src && active) {
          position = rolledBack.position;
          video.currentTime = rolledBack.position;
          video.volume = rolledBack.volume;
          video.muted = Boolean(rolledBack.muted) || rolledBack.volume === 0;
          if (rolledBack.playing) {
            video.play().catch(() => {});
          }
        }
      },
      acceptInlineReturn: (state) => {
        if (destroyed || masked) {
          state.fileHandle?.release();
          return;
        }
        if (state.fileHandle) {
          releaseFileHandle();
          fileHandle = state.fileHandle;
        }
        if (!src && state.src) {
          src = state.src;
        }
        const shouldPlay = state.resumeIfPlaying && state.playing;
        wantPlay = shouldPlay;
        position = state.position;
        restoredVolume = state.volume;
        restoredMuted = state.muted;
        registeredInController = true;
        if (shouldPlay) {
          onstart?.();
        }
        if (video && src) {
          video.volume = state.volume;
          video.muted = state.muted;
          if (!video.getAttribute("src")) {
            suppressAutoplayOnce = !shouldPlay;
            suppressAutoFloatOnce = state.explicit && !suppressAutoplayOnce;
            video.src = src;
            video.load();
          } else {
            video.currentTime = state.position;
            if (shouldPlay && (active || state.explicit)) {
              video.play().catch(() => {});
            } else {
              video.pause();
              playing = false;
            }
          }
        } else if (src) {
          // Newly mounted element whose <video> renders on the next microtask from `{#if src}`.
          suppressAutoplayOnce = !shouldPlay;
          suppressAutoFloatOnce = state.explicit && !suppressAutoplayOnce;
        }
      },
    }));
  });

  // Keep the poster between the near (400px) and far (600px) margins.
  // A preserved video file is loaded on play, never just to draw a poster.
  let posterNear = $state(false);
  const skipPoster = $derived(skipsPosterFetch(message));
  // Refresh the thumbnail independently of the playing file and its handoff.
  let posterEpoch = $state(0);
  $effect(() => {
    const ownerSlot = cacheSlot;
    return subscribeMediaInvalidation((clearedSlot) => {
      if (clearedSlot !== null && clearedSlot !== ownerSlot) return;
      posterEpoch = untrack(() => posterEpoch) + 1;
      poster = null;
    });
  });

  $effect(() => {
    if (poster || !posterNear || cacheState || skipPoster || !pageVisible()) return;
    const epoch = posterEpoch;
    let current = true;
    const getPoster = preserved ? deletedMediaUrl : messageImageUrl;
    getPoster(peer, id, cacheSlot).then(
      (url) => { if (current && epoch === posterEpoch && posterNear) poster = url; },
      () => {},
    );
    return () => { current = false; };
  });

  function releaseVideo(el: HTMLVideoElement | undefined) {
    if (!el?.hasAttribute("src")) return;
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
      clearPipNotice();
      playing = false;
      position = 0;
      duration = 0;
      const session = roundPlayback.session;
      if (matchesSession(session)) {
        if (session.owner === "floating") {
          void floatingRound.closeFloatingSession("close");
        } else {
          roundPlayback.clearSession("close");
        }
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
  // every decoded video; NEVER unload during minimize or while floating/handoff is active!
  $effect(() => {
    if (!box) return;
    const el = box;
    const stopPoster = observeInViewport(el, "400px", (entry) => {
      posterNear = entry.isIntersecting;
    });
    const stopFar = observeInViewport(el, "600px", (entry) => {
      withinFar = entry.isIntersecting;
      if (!entry.isIntersecting) {
        posterNear = false;
        poster = null;
        // Windows minimize shrinks client rect to 0x0 and fires non-intersecting before blur/visibility.
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          if (allowSession && settings.floatingRoundVideo && (playing || wantPlay) && src && !inPip) {
            void initiateFloatingHandoff();
          }
          return;
        }
        if (floatingRound.isBusy || inPip || isFloatingOwner()) return;
        if (loading && wantPlay && allowSession && settings.floatingRoundVideo) return;
        if (allowSession && settings.floatingRoundVideo && (playing || wantPlay) && src) {
          void initiateFloatingHandoff();
          return;
        }
        releaseFileHandle();
        releaseVideo(video);
        src = null;
        playing = false;
        wantPlay = false;
      }
    });
    const stopNear = observeInViewport(el, "0px", (entry) => {
      withinNear = entry.isIntersecting;
      if (!entry.isIntersecting) {
        if (allowSession && settings.floatingRoundVideo && !inPip && !floatingRound.isBusy && !isFloatingOwner() && playing && src) {
          void initiateFloatingHandoff();
        }
      } else if (isFloatingOwner()) {
        floatingRound.requestAutoReturn(slot ?? "", message.peerId, message.id);
      }
    });
    return () => {
      stopPoster();
      stopFar();
      stopNear();
    };
  });

  // Track browser PiP enter/leave events on the mounted video element.
  $effect(() => {
    const el = video;
    if (!el) return;
    const onEnter = () => {
      if (masked) return exitBrowserPip(el);
      clearPipNotice();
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
    // Once a preserved copy exists, an older live fetch must never supply its source.
    const nextIdentity = JSON.stringify([cacheSlot, peer, id, preserved]);
    const nextSessionKey = { slot: slot ?? "", peerId: peer, messageId: id };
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
          oldSess.messageId === prevSessionKey.messageId &&
          oldSess.owner !== "floating"
        ) {
          roundPlayback.clearSession("switch");
        }
      }
      prevIdentity = nextIdentity;
      prevSessionKey = nextSessionKey;
      loadSeq += 1;
      registeredInController = false;
      wantPlay = pendingFloating = false;
      suppressAutoplayOnce = suppressAutoFloatOnce = false;
      restoredVolume = restoredMuted = null;
      exitBrowserPip(video);
      releaseFileHandle();
      releaseVideo(video);
      poster = null;
      src = null;
      loading = false;
      error = "";
      clearPipNotice();
      playing = false;
      position = 0;
      duration = 0;
    }
    if (isDeleted || isEphemeral) {
      exitBrowserPip(video);
      if (isDeleted && !preserved) {
        if (loading) {
          loadSeq += 1;
          releaseFileHandle();
          loading = false;
        }
        video?.pause();
        playing = false;
      }
      if (matchesSession(roundPlayback.session)) {
        if (roundPlayback.session.owner === "floating") {
          void floatingRound.closeFloatingSession(isDeleted ? "delete" : "ttl");
        } else {
          roundPlayback.clearSession(isDeleted ? "delete" : "ttl");
        }
      }
    }
  });

  // Sync with app-level roundPlayback controller (external audio stop, account/chat clear).
  $effect(() => {
    const sess = roundPlayback.session;
    if (!floatingRound.hasGlobalMount) {
      floatingRound.syncSessionSideEffects(sess);
    }
    if (!allowSession) return;
    if (matchesSession(sess)) {
      if (sess.owner === "inline") {
        if (!sess.playing && playing && !floatingRound.isBusy) {
          video?.pause();
        }
      }
    } else {
      wantPlay = false;
      pendingFloating = false;
      if (registeredInController) {
        registeredInController = false;
        if (playing && !inPip) {
          video?.pause();
        }
      }
    }
  });

  function revokeStart() {
    wantPlay = pendingFloating = false;
    suppressAutoFloatOnce = false;
    suppressAutoplayOnce = true;
    if (loading) {
      loadSeq += 1;
      releaseFileHandle();
      loading = false;
    }
    video?.pause();
    playing = false;
  }

  // Revoke a pending start even before the first metadata/play event. Keep
  // an already loaded position for a subsequent explicit click.
  $effect(() => {
    const covered = masked;
    if (active && !covered) return;
    untrack(() => {
      revokeStart();
      if (!covered) return;
      exitBrowserPip(video);
      const session = roundPlayback.session;
      if (matchesSession(session)) {
        if (session.owner === "floating") void floatingRound.closeFloatingSession("close");
        else roundPlayback.clearSession("close");
      }
    });
  });
  // IntersectionObserver alone keeps reporting "visible" while the window is
  // hidden, so pause or hand off to floating PiP when page visibility drops.
  $effect(() => {
    if (!masked && !pageVisible()) {
      if (inPip || isFloatingOwner() || floatingRound.isBusy) return;
      if (allowSession && settings.floatingRoundVideo && (playing || wantPlay)) {
        if (src) void initiateFloatingHandoff();
        else pendingFloating = true;
        return;
      }
      untrack(revokeStart);
    }
  });

  // Window focus/blur, visibilitychange, and native minimize ("project_alpha:eco") listeners.
  $effect(() => {
    if (typeof window === "undefined" || !listenEligible) return;
    const releaseGlobal = floatingRound.retainListeners();
    const requestFloat = () => {
      if (!allowSession || !settings.floatingRoundVideo || inPip || floatingRound.isBusy || isFloatingOwner()) return;
      if (!playing && !wantPlay) return;
      if (src) void initiateFloatingHandoff();
      else pendingFloating = true;
    };
    const requestReturn = () => {
      if (withinNear && document.visibilityState === "visible" && document.hasFocus()) {
        pendingFloating = false;
      }
      if (isFloatingOwner()) {
        floatingRound.requestAutoReturn(slot ?? "", message.peerId, message.id);
      }
    };
    const onBlur = () => requestFloat();
    const onFocus = () => requestReturn();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") requestFloat();
      else if (document.visibilityState === "visible") requestReturn();
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);

    let ecoCancelled = false;
    let unlistenEco: (() => void) | null = null;
    if ("__TAURI_INTERNALS__" in window) {
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<boolean>("project_alpha:eco", (event) => {
            if (ecoCancelled || destroyed) return;
            if (event.payload) requestFloat();
            else requestReturn();
          }),
        )
        .then((fn) => {
          if (ecoCancelled) fn();
          else unlistenEco = fn;
        })
        .catch(() => {});
    }

    return () => {
      ecoCancelled = true;
      unlistenEco?.();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      releaseGlobal();
    };
  });

  onDestroy(() => {
    destroyed = true;
    loadSeq += 1;
    clearPipNotice();
    exitBrowserPip(video);

    const sess = roundPlayback.session;
    // Floating playback is owned by the global controller: keep it alive across chat switches
    // and virtualizer unmounts without closing the native window or releasing its media handle.
    if (matchesSession(sess) && sess.owner === "floating") {
      releaseVideo(video);
      return;
    }

    // If this round is actively playing inline when switching chats / scrolling out of DOM
    // and floating rounds are enabled, seamlessly promote it to the global floating window.
    if (
      !masked &&
      allowSession &&
      settings.floatingRoundVideo &&
      playing &&
      src &&
      video &&
      !inPip &&
      matchesSession(sess) &&
      sess.owner === "inline" &&
      sess.playing &&
      !floatingRound.isBusy
    ) {
      const currentPos = Number.isFinite(video.currentTime) ? video.currentTime : position;
      const currentVol = Number.isFinite(video.volume) ? video.volume : 1;
      const currentMuted = Boolean(video.muted);
      const currentRate =
        Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
      const transferredHandle = fileHandle;
      fileHandle = null;
      releaseVideo(video);
      void floatingRound.initiateFloatingHandoff({
        slot: slot ?? "",
        peerId: message.peerId,
        messageId: message.id,
        src,
        title: sanitizeDisplayLabel(message.senderName) || "Видеосообщение",
        duration: total || 0,
        position: currentPos,
        volume: currentVol,
        muted: currentMuted,
        playbackRate: currentRate,
        fileHandle: transferredHandle,
        inlineGeneration: sess.generation,
      });
      return;
    }

    releaseFileHandle();
    releaseVideo(video);
    if (matchesSession(sess) && sess.owner === "inline") {
      roundPlayback.clearSession("switch");
    }
  });

  async function start() {
    if (masked) return;
    suppressAutoplayOnce = false;
    if (!preserved && !allowMessageCacheLoad(cacheSlot, message.peerId, message.id)) return;
    wantPlay = true;
    onstart?.();
    if (src) {
      ensureInlineSource();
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
      const allowOffscreenFloating = allowSession && settings.floatingRoundVideo && wantPlay;
      if (destroyed || (!withinFar && !allowOffscreenFloating) || message.peerId !== reqPeer || message.id !== reqId) {
        releaseFileHandle();
        return;
      }
      src = resolved;
    } catch {
      if (seq !== loadSeq) return;
      releaseFileHandle();
      wantPlay = false;
      if (!destroyed) error = "Не удалось загрузить";
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  function toggle() {
    if (masked) return;
    if (isFloatingOwner()) {
      void reverseHandoff(true);
      return;
    }
    if (video && src) {
      if (video.paused) {
        suppressAutoplayOnce = false;
        wantPlay = true;
        onstart?.();
        ensureInlineSource();
        video.play().catch(() => {});
      } else {
        wantPlay = false;
        video.pause();
      }
    } else {
      void start();
    }
  }

  function expand() {
    const time = video && video.getAttribute("src") && Number.isFinite(video.currentTime) ? video.currentTime : position;
    onopen?.(message, time > 0 && (!total || time < total) ? time : undefined);
  }

  function seek(seconds: number) {
    position = seconds;
    if (allowSession && floatingRound.seekFloating(slot ?? "", message.peerId, message.id, seconds)) {
      return;
    }
    if (video && src) {
      video.currentTime = seconds;
    } else {
      void start();
    }
  }

  // Keep inline playback speed synced with voice playback rate setting (and fallback-sync floating in isolated tests).
  $effect(() => {
    const rate = settings.voicePlaybackRate;
    const fSid = floatingSessionId;
    if (!Number.isFinite(rate) || rate <= 0) return;
    if (video && video.playbackRate !== rate) {
      video.playbackRate = rate;
    }
    if (!floatingRound.hasGlobalMount && fSid) {
      const sess = untrack(() => roundPlayback.session);
      floatingRound.syncPlaybackRate(rate, sess);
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
        ontimeupdate={(event) => {
          if (destroyed || !video || event.currentTarget !== video) return;
          position = video.currentTime;
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              position,
              Number.isFinite(video.volume) ? video.volume : 1,
            );
          }
        }}
        onvolumechange={(event) => {
          if (destroyed || !video || event.currentTarget !== video) return;
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              Number.isFinite(video.currentTime) ? video.currentTime : position,
              Number.isFinite(video.volume) ? video.volume : 1,
              undefined,
              Boolean(video.muted),
            );
          }
        }}
        onloadedmetadata={(event) => {
          if (!destroyed && video && event.currentTarget === video) {
            duration = video.duration || message.duration;
            const rate = settings.voicePlaybackRate;
            if (Number.isFinite(rate) && rate > 0) video.playbackRate = rate;
            if (restoredVolume !== null) {
              video.volume = restoredVolume;
              restoredVolume = null;
            }
            if (restoredMuted !== null) {
              video.muted = restoredMuted;
              restoredMuted = null;
            }
            if (video.currentTime === 0 && position > 0) video.currentTime = position;
            // Only play if still the active round (another may have taken over
            // while the file loaded).
            if (masked || suppressAutoplayOnce) {
              suppressAutoplayOnce = false;
              suppressAutoFloatOnce = false;
            } else if ((active || suppressAutoFloatOnce) && !isFloatingOwner()) {
              const hasFocus = typeof document === "undefined" || document.hasFocus();
              const explicitReturn = suppressAutoFloatOnce;
              suppressAutoFloatOnce = false;
              if (!pendingFloating && pageVisible() && hasFocus && (withinNear || explicitReturn)) {
                video.play().catch(() => {});
              } else if (allowSession && settings.floatingRoundVideo && (wantPlay || pendingFloating) && !inPip && !floatingRound.isBusy) {
                playing = true;
                void initiateFloatingHandoff();
              }
            }
          }
        }}
        onplaying={(event) => {
          // A queued event can outlive a native pause or an external player taking over.
          if (masked || destroyed || event.currentTarget !== video || !active || !playing || event.currentTarget.paused ||
              (!pageVisible() && !inPip)) return;
          const sess = roundPlayback.session;
          if (!allowSession || (matchesSession(sess) && sess.owner === "inline" && sess.playing)) onplaying?.();
        }}
        onerror={(event) => {
          if (destroyed || event.currentTarget !== video || !src || isFloatingOwner()) return;
          const sess = roundPlayback.session;
          if (matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.clearSession("close");
            registeredInController = false;
          }
          invalidateMessageMedia(message.peerId, message.id, cacheSlot);
          wantPlay = false;
          error = "Не удалось воспроизвести";
          src = null;
          playing = false;
          exitBrowserPip(video);
          releaseFileHandle();
        }}
        onplay={(event) => {
          if (destroyed || event.currentTarget !== video || event.currentTarget.paused) return;
          if (masked || !active || !src || (!pageVisible() && !inPip)) {
            event.currentTarget.pause();
            return;
          }
          const sess = roundPlayback.session;
          if (allowSession && matchesSession(sess) && sess.owner === "floating") {
            video?.pause();
            playing = false;
            return;
          }
          // Never allow a second round to play simultaneously while another round is mid-handoff.
          if (allowSession && floatingRound.isBusy && !matchesSession(sess)) {
            video?.pause();
            playing = false;
            floatingRound.deferInlineActivation(() => {
              if (!masked && !destroyed && active && video && src && !isFloatingOwner()) {
                video.play().catch(() => {});
              }
            });
            return;
          }
          playing = true;
          if (!allowSession) return;
          const currentPos = video && Number.isFinite(video.currentTime) ? video.currentTime : position;
          const currentVol = video && Number.isFinite(video.volume) ? video.volume : 1;
          if (matchesSession(sess) && sess.owner === "inline") {
            registeredInController = true;
            roundPlayback.updateProgress(sess.generation, currentPos, currentVol, true);
          } else if (!floatingRound.isBusy) {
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
        onpause={(event) => {
          if (destroyed || event.currentTarget !== video || !event.currentTarget.paused) return;
          playing = false;
          const sess = roundPlayback.session;
          if (!floatingRound.isBusy && allowSession && matchesSession(sess) && sess.owner === "inline") {
            roundPlayback.updateProgress(
              sess.generation,
              video && Number.isFinite(video.currentTime) ? video.currentTime : position,
              video && Number.isFinite(video.volume) ? video.volume : 1,
              false,
            );
          }
        }}
        onended={(event) => {
          if (destroyed || event.currentTarget !== video) return;
          if (isFloatingOwner()) return;
          playing = false;
          wantPlay = false;
          position = 0;
          if (video) video.currentTime = 0;
          exitBrowserPip(video);
          if (matchesSession(roundPlayback.session)) {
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
        use:rangeFill={[position, total]}
        aria-valuetext="{formatDuration(position)} из {formatDuration(total)}"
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
    {#if error}
      <span class="err" role="alert">{error}</span>
    {:else if pipNotice}
      <span class="err pip-status" role="status" aria-live="polite">{pipNotice}</span>
    {/if}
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
    <button class="expand" aria-label="Развернуть" onclick={expand}>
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
    height: 26px;
    display: flex;
    align-items: center;
    opacity: 0.55;
    transition: opacity 0.15s;
  }
  .scrub:focus-within,
  .round-player:hover .scrub,
  .round-player:not(.playing) .scrub {
    opacity: 1;
  }
  .scrub input {
    --range-rest: rgb(0 0 0 / 55%);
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
