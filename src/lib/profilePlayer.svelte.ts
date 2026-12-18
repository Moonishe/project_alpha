import { api, type ProfileTrack } from "./ipc";
import { claimChatPlayback, releaseChatPlayback } from "./chatPlayback";

/** A profile owns at most one detached audio element. Cancellation also covers
 * the time between the user's gesture and the IPC response with the stream. */
export function createProfilePlayer(
  peerId: number,
  slot: string,
  first: ProfileTrack,
  current: () => boolean,
  next: (id: string) => ProfileTrack | undefined,
) {
  return createAudioPlayer(first, current, (track) => ({
    promise: api.profileMusicUrl(peerId, slot, track),
  }), next);
}

// Both players claim audio on the gesture, before waiting for the source.
// Download handles are shared by the IPC cache. Release only our own listener.
export function createAudioPlayer<T extends { id: number | string; duration: number }>(
  first: T,
  current: () => boolean,
  acquire: (track: T, progress: (bytes: number) => void) => { promise: Promise<string>; release?: () => void },
  next?: (id: T["id"]) => T | undefined,
) {
  let selected = $state.raw(first);
  let position = $state(0);
  let bytes = $state(0);
  let actualDuration = $state(0);
  let status = $state<"idle" | "pending" | "playing" | "paused" | "failed">("idle");
  let audio: HTMLAudioElement | null = null;
  let serial = 0;
  let canSeek = false;
  let loadingTimeout: ReturnType<typeof setTimeout> | undefined;
  let releaseDownload: (() => void) | undefined;

  function stop() {
    serial++;
    clearTimeout(loadingTimeout);
    releaseDownload?.();
    releaseDownload = undefined;
    bytes = 0;
    releaseChatPlayback(stop);
    const previous = audio;
    audio = null;
    if (previous) {
      previous.onloadedmetadata = previous.ontimeupdate = previous.onended = null;
      previous.onplaying = previous.onpause = previous.onwaiting = previous.onerror = null;
      previous.pause();
      previous.removeAttribute("src");
      previous.load();
    }
    status = "idle";
    position = actualDuration = 0;
    canSeek = false;
  }

  function fail() {
    stop();
    status = "failed";
  }

  function startTimeout() {
    clearTimeout(loadingTimeout);
    loadingTimeout = setTimeout(fail, 40_000);
  }

  function seek(seconds: number) {
    if (!current() || !Number.isFinite(seconds)) return;
    position = Math.max(0, Math.min(actualDuration || selected.duration, seconds));
    if (canSeek && audio) audio.currentTime = position;
  }

  async function toggle(track: T) {
    if (!current()) return;
    const same = track.id === selected.id;
    if (same && status === "pending") return stop();
    if (same && status === "playing" && audio) {
      audio.pause();
      status = "paused";
      releaseChatPlayback(stop);
      return;
    }
    if (!same || status !== "paused") {
      stop();
      selected = track;
    }
    const request = ++serial;
    claimChatPlayback(stop);
    status = "pending";
    startTimeout();
    const accepted = () => request === serial && current();
    try {
      if (!audio) {
        const source = acquire(selected, (loaded) => {
          if (!accepted() || !Number.isFinite(loaded) || loaded <= bytes) return;
          bytes = loaded;
          startTimeout();
        });
        releaseDownload = source.release;
        const url = await source.promise;
        if (!accepted()) {
          if (request === serial) stop();
          return;
        }
        releaseDownload?.();
        releaseDownload = undefined;
        bytes = 0;
        if (!url) return fail();
        const player = new Audio();
        audio = player;
        const live = () => audio === player && current();
        player.onloadedmetadata = () => {
          if (!live()) return;
          if (Number.isFinite(player.duration) && player.duration > 0) actualDuration = player.duration;
          canSeek = true;
          if (position > 0) seek(position);
        };
        player.ontimeupdate = () => {
          if (live() && canSeek && Number.isFinite(player.currentTime)) position = player.currentTime;
        };
        player.onplaying = () => {
          if (live() && !player.paused) {
            clearTimeout(loadingTimeout);
            status = "playing";
          }
        };
        player.onwaiting = () => {
          if (live() && !player.paused) {
            status = "pending";
            startTimeout();
          }
        };
        player.onpause = () => {
          if (live() && player.paused && !player.ended) {
            clearTimeout(loadingTimeout);
            status = "paused";
            releaseChatPlayback(stop);
          }
        };
        player.onerror = () => { if (live()) fail(); };
        player.onended = () => {
          if (!live()) return;
          const following = next?.(selected.id);
          stop();
          if (following) void toggle(following);
        };
        player.src = url;
      }
      const player = audio;
      await player.play();
      if (!accepted()) {
        if (request === serial) stop();
        return;
      }
      clearTimeout(loadingTimeout);
      if (!player.paused) status = "playing";
    } catch {
      if (request === serial) fail();
    }
  }

  return {
    get track() { return selected; },
    get bytes() { return bytes; },
    get position() { return position; },
    get duration() { return actualDuration || selected.duration; },
    get status() { return status; },
    get active() { return status === "pending" || status === "playing"; },
    stop, seek, toggle,
  };
}
