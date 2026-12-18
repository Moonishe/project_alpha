import { invoke } from "@tauri-apps/api/core";
import type { RoundWindowCommand, RoundWindowSession } from "./generated-types";
import { api } from "./ipc";
import {
  roundPlayback,
  roundSessionId,
  type RoundClearReason,
  type RoundSession,
} from "./roundPlayback.svelte";
import { settings } from "./settings.svelte";
import { pageVisible } from "./viewport.svelte";

export type RoundFileHandle = {
  promise: Promise<string>;
  release: () => void;
};

export type InlineRoundHost = {
  slot: string;
  peerId: number;
  messageId: number;
  getSrc: () => string | null;
  getTitle: () => string;
  getDuration: () => number;
  getVolume: () => number;
  getMuted: () => boolean;
  getPlaybackRate: () => number;
  isWithinNear: () => boolean;
  onFloatingProgress?: (position: number, volume: number) => void;
  onFloatingPlaying?: () => void;
  onFloatingConfirmed?: () => void;
  onFloatingRollback?: (rolledBack: RoundSession, fileHandle: RoundFileHandle | null) => void;
  acceptInlineReturn: (state: {
    src?: string;
    position: number;
    volume: number;
    muted: boolean;
    playing: boolean;
    resumeIfPlaying: boolean;
    explicit: boolean;
    fileHandle: RoundFileHandle | null;
  }) => void;
};

export type FloatingHandoffRequest = {
  slot: string;
  peerId: number;
  messageId: number;
  src: string;
  title: string;
  duration: number;
  position: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  fileHandle: RoundFileHandle | null;
  inlineGeneration?: number;
};

type RoundApiExt = {
  roundWindowOpen?: (scale?: number | null, session?: RoundWindowSession | null) => Promise<void>;
  roundWindowUpdate?: (scale?: number | null, session?: RoundWindowSession | null) => Promise<void>;
  roundWindowClose?: (sessionId?: string | null) => Promise<void>;
};

function roundApi(): RoundApiExt {
  return api as unknown as RoundApiExt;
}

function openRoundWindow(scale: number, session: RoundWindowSession): Promise<void> {
  const fn = roundApi().roundWindowOpen;
  return fn ? fn(scale, session) : invoke<void>("round_window_open", { scale, session });
}

function updateRoundWindow(session: RoundWindowSession, scale: number | null): Promise<void> {
  const fn = roundApi().roundWindowUpdate;
  return fn ? fn(scale, session) : invoke<void>("round_window_update", { scale, session });
}

function closeRoundWindow(sessionId?: string | null): Promise<void> {
  const fn = roundApi().roundWindowClose;
  return fn
    ? fn(sessionId ?? null)
    : invoke<void>("round_window_close", { sessionId: sessionId ?? null });
}

export function roundHostKey(slot: string, peerId: number, messageId: number): string {
  return `${slot}:${peerId}:${messageId}`;
}

function clampVolume(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
}

function createFloatingRoundController() {
  const inlineHosts = new Map<string, InlineRoundHost>();

  let openingBusy = false;
  let returningBusy = false;
  let closingBusy = false;
  let pendingClose: Promise<void> | null = null;
  let activeFloatingSessionId: string | null = null;
  let openingSessionId: string | null = null;
  let closedDuringOpenId: string | null = null;
  let heldFileHandle: RoundFileHandle | null = null;
  let heldFileKey: string | null = null;
  let pendingAutoReturnGen: number | null = null;
  let pendingExplicitReturnGen: number | null = null;
  let pendingCrossChatReturn: {
    generation: number;
    key: string;
    expiresAt: number;
  } | null = null;
  let lastSyncedFloatingRate: { sid: string; rate: number } | null = null;
  let prevFloatingPlaying = false;
  let deferredInlineStart: (() => void) | null = null;

  function isHandoffBusy(): boolean {
    return openingBusy || returningBusy || closingBusy;
  }

  function flushDeferredInlineStart(): void {
    if (isHandoffBusy()) return;
    const cb = deferredInlineStart;
    deferredInlineStart = null;
    if (cb) queueMicrotask(cb);
  }

  let onNavigateToMessage:
    | ((slot: string, peerId: number, messageId: number) => Promise<void> | void)
    | null = null;

  let listenerRefs = 0;
  let listenerSeq = 0;
  let unlistenCommand: (() => void) | null = null;
  let unlistenClosed: (() => void) | null = null;

  function releaseHeldHandle(): void {
    heldFileHandle?.release();
    heldFileHandle = null;
    heldFileKey = null;
  }

  function adoptHeldHandle(key: string, next: RoundFileHandle | null): void {
    if (heldFileHandle && heldFileHandle !== next) {
      heldFileHandle.release();
    }
    heldFileHandle = next;
    heldFileKey = next ? key : null;
  }

  function takeHeldHandleFor(key: string): RoundFileHandle | null {
    if (!heldFileHandle || heldFileKey !== key) return null;
    const h = heldFileHandle;
    heldFileHandle = null;
    heldFileKey = null;
    return h;
  }

  function hostForSession(sess: RoundSession | null): InlineRoundHost | null {
    if (!sess) return null;
    return inlineHosts.get(roundHostKey(sess.slot, sess.peerId, sess.messageId)) ?? null;
  }

  function buildFloatingPayload(
    sess: RoundSession,
    overrides?: {
      playing?: boolean;
      positionSec?: number;
      muted?: boolean;
      volume?: number;
      playbackRate?: number;
      sessionId?: string;
    },
  ): RoundWindowSession | null {
    const host = hostForSession(sess);
    const src = sess.src ?? host?.getSrc() ?? null;
    if (!src) return null;
    const title = sess.title ?? host?.getTitle() ?? "Видеосообщение";
    const durationSec = sess.duration ?? host?.getDuration() ?? 0;
    const volume = clampVolume(
      overrides?.volume ?? (Number.isFinite(sess.volume) ? sess.volume : host?.getVolume()),
    );
    const muted = overrides?.muted ?? sess.muted ?? host?.getMuted() ?? false;
    const rawRate = overrides?.playbackRate ?? sess.playbackRate ?? host?.getPlaybackRate() ?? 1;
    const playbackRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1;
    const rawPos = overrides?.positionSec ?? sess.position;
    const positionSec = Number.isFinite(rawPos) && rawPos >= 0 ? rawPos : 0;
    return {
      sessionId: overrides?.sessionId ?? roundSessionId(sess),
      peerId: sess.peerId,
      messageId: sess.messageId,
      slot: sess.slot || null,
      src,
      title,
      playing: overrides?.playing ?? sess.playing,
      muted: Boolean(muted) || volume === 0,
      volume,
      positionSec,
      durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
      playbackRate,
      scale: settings.floatingRoundScale,
    };
  }

  function attachListeners(): void {
    if (typeof window === "undefined") return;
    const seq = ++listenerSeq;
    import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        if (seq !== listenerSeq || listenerRefs <= 0) return;
        const offCmd = await listen<RoundWindowCommand>("round:command", (event) => {
          if (seq !== listenerSeq || listenerRefs <= 0) return;
          handleRoundCommand(event.payload);
        });
        if (seq !== listenerSeq || listenerRefs <= 0) {
          offCmd();
          return;
        }
        unlistenCommand = offCmd;

        const offClosed = await listen<string | null>("round:closed", (event) => {
          if (seq !== listenerSeq || listenerRefs <= 0) return;
          handleNativeClosed(typeof event.payload === "string" ? event.payload : null);
        });
        if (seq !== listenerSeq || listenerRefs <= 0) {
          offClosed();
          return;
        }
        unlistenClosed = offClosed;
      })
      .catch(() => {});
  }

  function detachListeners(): void {
    listenerSeq += 1;
    unlistenCommand?.();
    unlistenCommand = null;
    unlistenClosed?.();
    unlistenClosed = null;
  }

  function retainListeners(): () => void {
    listenerRefs += 1;
    if (listenerRefs === 1) {
      attachListeners();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      listenerRefs = Math.max(0, listenerRefs - 1);
      if (listenerRefs === 0) {
        detachListeners();
      }
    };
  }

  function mountGlobal(opts: {
    onNavigateToMessage: (slot: string, peerId: number, messageId: number) => Promise<void> | void;
  }): () => void {
    onNavigateToMessage = opts.onNavigateToMessage;
    const release = retainListeners();
    return () => {
      if (onNavigateToMessage === opts.onNavigateToMessage) {
        onNavigateToMessage = null;
      }
      release();
    };
  }

  function registerInlineHost(host: InlineRoundHost): () => void {
    const key = roundHostKey(host.slot, host.peerId, host.messageId);
    inlineHosts.set(key, host);

    // Complete deferred cross-chat return as soon as the destination RoundVideo mounts.
    const pending = pendingCrossChatReturn;
    const sess = roundPlayback.session;
    if (
      pending &&
      pending.key === key &&
      Date.now() <= pending.expiresAt &&
      sess &&
      sess.owner === "floating" &&
      sess.generation === pending.generation
    ) {
      pendingCrossChatReturn = null;
      queueMicrotask(() => {
        void reverseHandoff(true, true);
      });
    }

    return () => {
      if (inlineHosts.get(key) === host) {
        inlineHosts.delete(key);
      }
    };
  }

  function handleNativeClosed(closedSessionId: string | null): void {
    if (openingBusy) {
      if (closedSessionId && openingSessionId === closedSessionId) {
        closedDuringOpenId = closedSessionId;
      }
      return;
    }
    if (returningBusy || closingBusy) return;
    const sess = roundPlayback.session;
    if (!sess || sess.owner !== "floating") return;
    const currentId = roundSessionId(sess);
    // Reject stale close events belonging to a previously replaced floating session.
    if (closedSessionId !== null && closedSessionId !== currentId) {
      return;
    }
    activeFloatingSessionId = null;
    pendingCrossChatReturn = null;
    lastSyncedFloatingRate = null;
    prevFloatingPlaying = false;
    roundPlayback.clearSession("close");
    releaseHeldHandle();
  }

  function handleRoundCommand(cmd: RoundWindowCommand | null | undefined): void {
    if (!cmd || typeof cmd.command !== "string") return;
    const sess = roundPlayback.session;
    if (!sess || sess.owner !== "floating" || closingBusy || returningBusy) return;
    const expectedId = roundSessionId(sess);
    const expectedSlot = sess.slot || null;
    const host = hostForSession(sess);

    if (cmd.command === "ready") {
      if (
        cmd.sessionId != null &&
        (cmd.sessionId !== expectedId || (cmd.slot ?? null) !== expectedSlot)
      ) {
        return;
      }
      if (sess.owner === "floating") {
        const payload = buildFloatingPayload(sess, {
          playing: openingBusy ? roundPlayback.desiredPlaying : sess.playing,
          sessionId: expectedId,
        });
        if (payload) {
          void updateRoundWindow(payload, settings.floatingRoundScale).catch(() => {});
        }
      }
      return;
    }

    if (cmd.sessionId !== expectedId || (cmd.slot ?? null) !== expectedSlot) {
      return;
    }

    if (cmd.command === "play") {
      const nextPos = cmd.value !== null && Number.isFinite(cmd.value) ? cmd.value : sess.position;
      roundPlayback.updateProgress(sess.generation, nextPos, sess.volume, true);
      host?.onFloatingPlaying?.();
      host?.onFloatingProgress?.(nextPos, sess.volume);
      return;
    }

    if (cmd.command === "pause") {
      // PiP already paused locally. Echoing a delayed pause could undo its next play.
      if (sess.owner === "floating") prevFloatingPlaying = false;
      const nextPos = cmd.value !== null && Number.isFinite(cmd.value) ? cmd.value : sess.position;
      roundPlayback.updateProgress(sess.generation, nextPos, sess.volume, false);
      host?.onFloatingProgress?.(nextPos, sess.volume);
      return;
    }

    if (cmd.command === "progress") {
      if (cmd.value !== null && Number.isFinite(cmd.value)) {
        roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume);
        host?.onFloatingProgress?.(cmd.value, sess.volume);
      }
      return;
    }

    if (cmd.command === "volume") {
      if (cmd.value !== null && Number.isFinite(cmd.value)) {
        const vol = clampVolume(cmd.value);
        roundPlayback.updateProgress(sess.generation, sess.position, vol, undefined, vol === 0);
        host?.onFloatingProgress?.(sess.position, vol);
      }
      return;
    }

    if (cmd.command === "return" || cmd.command === "toggle") {
      if (cmd.value !== null && Number.isFinite(cmd.value)) {
        roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume);
      }
      void reverseHandoff(true, true);
      return;
    }

    if (cmd.command === "close") {
      if (cmd.value !== null && Number.isFinite(cmd.value)) {
        roundPlayback.updateProgress(sess.generation, cmd.value, sess.volume, false);
      }
      void closeFloatingSession("close");
      return;
    }

    if (cmd.command === "error") {
      // Keep the floating player open so its visible error state ("Ошибка видео"),
      // Retry, Return to chat, and Close actions remain reachable instead of silently vanishing.
      prevFloatingPlaying = false;
      const nextPos = cmd.value !== null && Number.isFinite(cmd.value) ? cmd.value : sess.position;
      roundPlayback.updateProgress(sess.generation, nextPos, sess.volume, false);
      host?.onFloatingProgress?.(nextPos, sess.volume);
      return;
    }

    if (cmd.command === "ended") {
      host?.onFloatingProgress?.(0, sess.volume);
      void closeFloatingSession("ended");
    }
  }

  async function initiateFloatingHandoff(req: FloatingHandoffRequest): Promise<boolean> {
    if (isHandoffBusy() || !settings.floatingRoundVideo || !req.src) {
      return false;
    }
    const key = roundHostKey(req.slot, req.peerId, req.messageId);
    const sess = roundPlayback.session;
    if (
      sess &&
      (sess.slot !== req.slot || sess.peerId !== req.peerId || sess.messageId !== req.messageId)
    ) {
      return false;
    }
    if (sess?.owner === "floating") return false;

    const currentPos = Number.isFinite(req.position) && req.position >= 0 ? req.position : 0;
    const currentVol = clampVolume(req.volume);
    const currentMuted = Boolean(req.muted) || currentVol === 0;
    const currentRate =
      Number.isFinite(req.playbackRate) && req.playbackRate > 0 ? req.playbackRate : 1;

    let inlineSess = sess;
    if (!inlineSess) {
      inlineSess = roundPlayback.activateInline(
        req.slot,
        req.peerId,
        req.messageId,
        currentPos,
        currentVol,
        true,
      );
    } else {
      if (req.inlineGeneration !== undefined && inlineSess.generation !== req.inlineGeneration) {
        return false;
      }
      roundPlayback.updateProgress(inlineSess.generation, currentPos, currentVol, true, currentMuted);
    }
    roundPlayback.updateMeta(inlineSess.generation, {
      src: req.src,
      title: req.title,
      duration: req.duration,
      muted: currentMuted,
      playbackRate: currentRate,
    });

    openingBusy = true;
    closedDuringOpenId = null;
    const handedOff = roundPlayback.handoffToFloating(
      settings.floatingRoundScale,
      inlineSess.generation,
    );
    if (!handedOff) {
      openingBusy = false;
      flushDeferredInlineStart();
      return false;
    }

    const handedOffId = roundSessionId(handedOff);
    openingSessionId = handedOffId;
    const payload = buildFloatingPayload(handedOff, {
      playing: true,
      positionSec: currentPos,
      muted: currentMuted,
      volume: currentVol,
      playbackRate: currentRate,
      sessionId: handedOffId,
    });
    if (!payload) {
      roundPlayback.rollback(handedOff.generation);
      openingBusy = false;
      openingSessionId = null;
      flushDeferredInlineStart();
      return false;
    }

    adoptHeldHandle(key, req.fileHandle);
    activeFloatingSessionId = handedOffId;

    try {
      await openRoundWindow(settings.floatingRoundScale, payload);
      const curAfterOpen = roundPlayback.session;
      if (
        closedDuringOpenId === handedOffId ||
        !curAfterOpen ||
        curAfterOpen.slot !== req.slot ||
        curAfterOpen.peerId !== req.peerId ||
        curAfterOpen.messageId !== req.messageId ||
        curAfterOpen.generation !== handedOff.generation ||
        curAfterOpen.owner !== "floating"
      ) {
        if (closedDuringOpenId === handedOffId) {
          if (activeFloatingSessionId === handedOffId) activeFloatingSessionId = null;
          if (curAfterOpen?.generation === handedOff.generation) {
            roundPlayback.clearSession("close");
          }
          releaseHeldHandle();
          return false;
        }
        const closed = await closeRoundWindow(handedOffId).then(() => true, () => false);
        if (closed) {
          if (activeFloatingSessionId === handedOffId) activeFloatingSessionId = null;
          releaseHeldHandle();
        }
        return false;
      }
      roundPlayback.confirmHandoff(handedOff.generation);
      const activeSess = roundPlayback.session;
      if (activeSess && activeSess.owner === "floating" && activeSess.generation === handedOff.generation) {
        hostForSession(activeSess)?.onFloatingConfirmed?.();
        const settledRate =
          Number.isFinite(settings.voicePlaybackRate) && settings.voicePlaybackRate > 0
            ? settings.voicePlaybackRate
            : currentRate;
        roundPlayback.updateMeta(activeSess.generation, { playbackRate: settledRate });
        lastSyncedFloatingRate = { sid: handedOffId, rate: settledRate };
        if (!activeSess.playing || settledRate !== currentRate) {
          const reconciled = buildFloatingPayload(activeSess, {
            playing: activeSess.playing,
            playbackRate: settledRate,
            sessionId: handedOffId,
          });
          if (reconciled) {
            void updateRoundWindow(reconciled, null).catch(() => {});
          }
        }
      }
      return true;
    } catch (err) {
      const errCode =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code ?? "")
          : "";
      const errMsg = err instanceof Error ? err.message : String(err ?? "");
      if (
        errCode === "ROUND_WINDOW_CLEANUP_FAILED" ||
        errMsg.includes("ROUND_WINDOW_CLEANUP_FAILED")
      ) {
        // Native floating window survived emit failure; keep floating ownership so inline never plays in parallel.
        return false;
      }
      if (activeFloatingSessionId === handedOffId) activeFloatingSessionId = null;
      const returnedHandle = takeHeldHandleFor(key);
      const rolledBack = roundPlayback.rollback(handedOff.generation);
      const host = inlineHosts.get(key);
      if (rolledBack && host) {
        host.onFloatingRollback?.(rolledBack, returnedHandle);
      } else {
        returnedHandle?.release();
        if (rolledBack && roundPlayback.session?.generation === rolledBack.generation) {
          // Host already unmounted during failed auto-handoff: never leave a phantom inline session active.
          roundPlayback.clearSession("close");
        }
      }
      return false;
    } finally {
      openingBusy = false;
      openingSessionId = null;
      closedDuringOpenId = null;
      const expGen = pendingExplicitReturnGen;
      const autoGen = pendingAutoReturnGen;
      pendingExplicitReturnGen = null;
      pendingAutoReturnGen = null;
      const cur = roundPlayback.session;
      if (expGen !== null && cur?.owner === "floating" && cur.generation === expGen) {
        void reverseHandoff(true, true);
      } else if (autoGen !== null && cur?.owner === "floating" && cur.generation === autoGen) {
        const curHost = hostForSession(cur);
        if (
          curHost?.isWithinNear() &&
          pageVisible() &&
          (typeof document === "undefined" || document.hasFocus())
        ) {
          void reverseHandoff(true, false);
        }
      }
      flushDeferredInlineStart();
    }
  }

  async function reverseHandoff(resumeIfPlaying: boolean, explicit = false): Promise<void> {
    const sess = roundPlayback.session;
    if (openingBusy) {
      if (sess?.owner === "floating") {
        if (explicit) pendingExplicitReturnGen = sess.generation;
        else pendingAutoReturnGen = sess.generation;
      }
      return;
    }
    if (returningBusy || closingBusy) {
      return;
    }
    if (!sess || sess.owner !== "floating") return;

    const key = roundHostKey(sess.slot, sess.peerId, sess.messageId);
    const host = inlineHosts.get(key);

    // If the user clicked "Вернуться в чат" while in a different chat OR while the
    // mounted row is scrolled offscreen, navigate back first and hand back inline once visible.
    if (!host || (explicit && !host.isWithinNear() && onNavigateToMessage)) {
      if (explicit && onNavigateToMessage) {
        pendingCrossChatReturn = {
          generation: sess.generation,
          key,
          expiresAt: Date.now() + 4000,
        };
        try {
          await onNavigateToMessage(sess.slot, sess.peerId, sess.messageId);
        } catch {
          if (pendingCrossChatReturn?.generation === sess.generation) {
            pendingCrossChatReturn = null;
          }
        }
      }
      return;
    }

    const closingSessionId = roundSessionId(sess);
    pendingCrossChatReturn = null;
    returningBusy = true;
    try {
      await closeRoundWindow(closingSessionId);
    } catch {
      return;
    } finally {
      returningBusy = false;
      flushDeferredInlineStart();
    }

    activeFloatingSessionId = null;
    lastSyncedFloatingRate = null;
    const liveSess = roundPlayback.session;
    if (!liveSess || liveSess.generation !== sess.generation || liveSess.owner !== "floating") {
      return;
    }
    const wasPlaying = liveSess.playing;
    const pos = liveSess.position;
    const vol = clampVolume(liveSess.volume);
    const muted = Boolean(liveSess.muted) || vol === 0;
    const handedBack = roundPlayback.handoffToInline(liveSess.generation);
    if (!handedBack) return;
    roundPlayback.confirmHandoff(handedBack.generation);
    if (!resumeIfPlaying) {
      roundPlayback.updateProgress(handedBack.generation, pos, vol, false, muted);
    }

    const returnedHandle = takeHeldHandleFor(key);
    const liveHost = inlineHosts.get(key);
    if (liveHost) {
      liveHost.acceptInlineReturn({
        src: liveSess.src,
        position: pos,
        volume: vol,
        muted,
        playing: wasPlaying,
        resumeIfPlaying,
        explicit,
        fileHandle: returnedHandle,
      });
    } else {
      returnedHandle?.release();
      roundPlayback.clearSession("close");
    }
  }

  function requestAutoReturn(slot: string, peerId: number, messageId: number): void {
    const sess = roundPlayback.session;
    if (
      !sess ||
      sess.owner !== "floating" ||
      sess.slot !== slot ||
      sess.peerId !== peerId ||
      sess.messageId !== messageId
    ) {
      return;
    }
    if (openingBusy) {
      pendingAutoReturnGen = sess.generation;
      return;
    }
    if (returningBusy || closingBusy) return;
    const key = roundHostKey(slot, peerId, messageId);
    const pending = pendingCrossChatReturn;
    if (pending && pending.key === key && pending.generation === sess.generation && Date.now() <= pending.expiresAt) {
      pendingCrossChatReturn = null;
      void reverseHandoff(true, true);
      return;
    }
    const host = hostForSession(sess);
    if (
      host?.isWithinNear() &&
      pageVisible() &&
      (typeof document === "undefined" || document.hasFocus())
    ) {
      void reverseHandoff(true, false);
    }
  }

  function closeFloatingSession(reason: RoundClearReason = "close"): Promise<void> {
    // Multiple UI lifecycles can request the same native close during a slot switch.
    if (pendingClose) return pendingClose;
    const closing = performClose(reason).finally(() => {
      if (pendingClose === closing) pendingClose = null;
    });
    pendingClose = closing;
    return closing;
  }

  async function performClose(reason: RoundClearReason): Promise<void> {
    pendingCrossChatReturn = null;
    pendingAutoReturnGen = null;
    pendingExplicitReturnGen = null;
    lastSyncedFloatingRate = null;
    prevFloatingPlaying = false;
    const sess = roundPlayback.session;
    const closingId =
      sess && sess.owner === "floating" ? roundSessionId(sess) : activeFloatingSessionId;
    const forceCloseAll = closingId === null && (reason === "close" || reason === "switch");
    const closingHandle = heldFileHandle;

    closingBusy = true;
    let closedOk = true;
    try {
      if (closingId !== null) {
        await closeRoundWindow(closingId);
      } else if (forceCloseAll) {
        await closeRoundWindow(null);
      }
    } catch {
      closedOk = false;
    } finally {
      closingBusy = false;
      flushDeferredInlineStart();
    }

    if (!closedOk) {
      // Native floating window survived close failure: preserve ownership and media handle
      // so commands and subsequent retry/close remain recoverable.
      return;
    }

    if (activeFloatingSessionId === closingId) activeFloatingSessionId = null;
    const live = roundPlayback.session;
    if (
      !live ||
      (live.generation === sess?.generation &&
        (live.owner === "floating" || reason === "close" || reason === "switch"))
    ) {
      roundPlayback.clearSession(reason);
    }
    if (heldFileHandle === closingHandle) releaseHeldHandle();
  }

  function seekFloating(slot: string, peerId: number, messageId: number, seconds: number): boolean {
    const sess = roundPlayback.session;
    if (
      !sess ||
      sess.owner !== "floating" ||
      sess.slot !== slot ||
      sess.peerId !== peerId ||
      sess.messageId !== messageId
    ) {
      return false;
    }
    roundPlayback.updateProgress(sess.generation, seconds, sess.volume);
    const payload = buildFloatingPayload(sess, {
      playing: roundPlayback.desiredPlaying,
      positionSec: seconds,
    });
    if (payload) {
      void updateRoundWindow(payload, settings.floatingRoundScale).catch(() => {});
    }
    return true;
  }

  function syncSessionSideEffects(sess: RoundSession | null): void {
    if (sess && sess.owner === "floating") {
      const wasPlaying = prevFloatingPlaying;
      prevFloatingPlaying = sess.playing;
      if (wasPlaying && !sess.playing && !isHandoffBusy()) {
        const payload = buildFloatingPayload(sess, { playing: false });
        if (payload) {
          void updateRoundWindow(payload, null).catch(() => {});
        }
      }
      return;
    }

    prevFloatingPlaying = false;
    if (activeFloatingSessionId && !closingBusy && !returningBusy && (!sess || sess.owner !== "floating")) {
      const orphanId = activeFloatingSessionId;
      closingBusy = true;
      void closeRoundWindow(orphanId)
        .then(() => {
          if (activeFloatingSessionId === orphanId) {
            activeFloatingSessionId = null;
            lastSyncedFloatingRate = null;
            pendingCrossChatReturn = null;
            releaseHeldHandle();
          }
        })
        .catch(() => {
          // Keep activeFloatingSessionId & media handle intact so a subsequent close can retry.
        })
        .finally(() => {
          closingBusy = false;
          flushDeferredInlineStart();
        });
    }
  }

  function syncPlaybackRate(rate: number, sess: RoundSession | null): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const fSid = sess && sess.owner === "floating" ? roundSessionId(sess) : null;
    if (!fSid) {
      lastSyncedFloatingRate = null;
      return;
    }
    if (isHandoffBusy()) return;
    if (!lastSyncedFloatingRate || lastSyncedFloatingRate.sid !== fSid) {
      lastSyncedFloatingRate = { sid: fSid, rate };
      return;
    }
    if (lastSyncedFloatingRate.rate === rate) return;
    lastSyncedFloatingRate = { sid: fSid, rate };
    roundPlayback.updateMeta(sess!.generation, { playbackRate: rate });
    const payload = buildFloatingPayload(sess!, { playbackRate: rate, sessionId: fSid });
    if (payload) {
      void updateRoundWindow(payload, null).catch(() => {});
    }
  }

  function handleDeletedMessages(
    slot: string,
    peerId: number | null,
    ids: readonly number[],
  ): void {
    const sess = roundPlayback.session;
    if (!sess || sess.owner !== "floating") return;
    if (sess.slot !== slot) return;
    if (peerId !== null && sess.peerId !== peerId) return;
    if (ids.includes(sess.messageId)) {
      void closeFloatingSession("delete");
    }
  }

  function deferInlineActivation(cb: () => void): void {
    deferredInlineStart = cb;
  }

  function resetForTests(): void {
    inlineHosts.clear();
    openingBusy = false;
    returningBusy = false;
    closingBusy = false;
    pendingClose = null;
    activeFloatingSessionId = null;
    openingSessionId = null;
    closedDuringOpenId = null;
    pendingAutoReturnGen = null;
    pendingExplicitReturnGen = null;
    pendingCrossChatReturn = null;
    lastSyncedFloatingRate = null;
    prevFloatingPlaying = false;
    deferredInlineStart = null;
    releaseHeldHandle();
  }

  return {
    get isBusy(): boolean {
      return isHandoffBusy();
    },
    get hasGlobalMount(): boolean {
      return onNavigateToMessage !== null;
    },
    mountGlobal,
    retainListeners,
    registerInlineHost,
    initiateFloatingHandoff,
    reverseHandoff,
    requestAutoReturn,
    closeFloatingSession,
    seekFloating,
    syncSessionSideEffects,
    syncPlaybackRate,
    handleDeletedMessages,
    deferInlineActivation,
    resetForTests,
  };
}

export const floatingRound = createFloatingRoundController();
