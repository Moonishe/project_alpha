export type RoundOwner = "inline" | "floating";
export type RoundClearReason = "switch" | "delete" | "ended" | "close" | "ttl";

export type RoundSession = {
  generation: number;
  slot: string;
  peerId: number;
  messageId: number;
  position: number;
  volume: number;
  playing: boolean;
  owner: RoundOwner;
  src?: string;
  title?: string;
  duration?: number;
  muted?: boolean;
  playbackRate?: number;
};

export type RoundSessionMeta = {
  src?: string;
  title?: string;
  duration?: number;
  muted?: boolean;
  playbackRate?: number;
};

export function roundSessionId(
  session: Pick<RoundSession, "generation" | "slot" | "peerId" | "messageId">,
): string {
  return `${session.generation}:${session.slot}:${session.peerId}:${session.messageId}`;
}

type HandoffSnapshot = {
  fromGeneration: number;
  toGeneration: number;
  owner: RoundOwner;
  position: number;
  volume: number;
  playing: boolean;
};

function createRoundPlaybackController() {
  let sessionState = $state<RoundSession | null>(null);
  let floatingScaleState = $state(1);
  let lastClearReasonState = $state<RoundClearReason | null>(null);
  let nextGeneration = 1;
  let pendingSnapshot: HandoffSnapshot | null = null;
  let pendingResume = false;

  function activateInline(
    slot: string,
    peerId: number,
    messageId: number,
    position = 0,
    volume = 1,
    playing = true,
  ): RoundSession {
    const generation = nextGeneration++;
    pendingSnapshot = null;
    pendingResume = false;
    lastClearReasonState = null;
    const next: RoundSession = {
      generation,
      slot,
      peerId,
      messageId,
      position,
      volume,
      playing,
      owner: "inline",
    };
    sessionState = next;
    return next;
  }

  function handoffToFloating(
    scale = 1,
    expectedGeneration?: number,
  ): RoundSession | null {
    if (!sessionState) return null;
    if (expectedGeneration !== undefined && sessionState.generation !== expectedGeneration) {
      return null;
    }
    if (Number.isFinite(scale) && scale > 0) {
      floatingScaleState = scale;
    }
    if (sessionState.owner === "floating") return sessionState;

    const source = sessionState;
    const wasPlaying = source.playing;
    // Pause the inline source before transferring ownership to the floating window.
    sessionState = { ...source, playing: false };

    const handoffGeneration = nextGeneration++;
    pendingSnapshot = {
      fromGeneration: source.generation,
      toGeneration: handoffGeneration,
      owner: "inline",
      position: source.position,
      volume: source.volume,
      playing: wasPlaying,
    };
    pendingResume = wasPlaying;

    const handedOff: RoundSession = {
      ...source,
      generation: handoffGeneration,
      playing: false,
      owner: "floating",
    };
    sessionState = handedOff;
    return handedOff;
  }

  function handoffToInline(expectedGeneration?: number): RoundSession | null {
    if (!sessionState) return null;
    if (expectedGeneration !== undefined && sessionState.generation !== expectedGeneration) {
      return null;
    }
    if (sessionState.owner === "inline") return sessionState;

    const source = sessionState;
    const wasPlaying = source.playing || pendingResume;
    // Pause the floating source before transferring ownership back inline.
    sessionState = { ...source, playing: false };

    const handoffGeneration = nextGeneration++;
    pendingSnapshot = null;
    pendingResume = wasPlaying;

    const handedOff: RoundSession = {
      ...source,
      generation: handoffGeneration,
      playing: false,
      owner: "inline",
    };
    sessionState = handedOff;
    return handedOff;
  }

  function confirmHandoff(generation: number): boolean {
    if (!sessionState || sessionState.generation !== generation) return false;
    const shouldPlay = pendingResume;
    pendingResume = false;
    pendingSnapshot = null;
    if (shouldPlay && !sessionState.playing) {
      sessionState = { ...sessionState, playing: true };
    }
    return true;
  }

  function rollback(generation: number): RoundSession | null {
    if (!sessionState || !pendingSnapshot) return null;
    if (sessionState.owner !== "floating") return null;
    if (
      generation !== pendingSnapshot.toGeneration &&
      generation !== pendingSnapshot.fromGeneration
    ) {
      return null;
    }
    if (sessionState.generation !== pendingSnapshot.toGeneration) return null;

    const snap = pendingSnapshot;
    pendingSnapshot = null;
    pendingResume = false;
    const restored: RoundSession = {
      ...sessionState,
      generation: nextGeneration++,
      owner: snap.owner,
      position: snap.position,
      volume: snap.volume,
      playing: snap.playing,
    };
    sessionState = restored;
    return restored;
  }

  function updateProgress(
    generation: number,
    position: number,
    volume?: number,
    playing?: boolean,
    muted?: boolean,
  ): boolean {
    if (!sessionState || sessionState.generation !== generation) return false;
    if (playing !== undefined && pendingSnapshot && generation === pendingSnapshot.toGeneration) {
      pendingResume = playing;
      pendingSnapshot = { ...pendingSnapshot, playing };
    }
    const clampedVol =
      volume !== undefined && Number.isFinite(volume)
        ? Math.max(0, Math.min(1, volume))
        : sessionState.volume;
    const nextPosition = Number.isFinite(position) && position >= 0 ? position : sessionState.position;
    const nextPlaying = playing ?? sessionState.playing;
    const nextMuted = muted ?? sessionState.muted;
    // A progress event may repeat the same snapshot during a handoff. Keep
    // the pending resume decision above, but avoid waking every mounted row.
    if (
      nextPosition === sessionState.position &&
      clampedVol === sessionState.volume &&
      nextPlaying === sessionState.playing &&
      nextMuted === sessionState.muted
    ) return true;
    sessionState = {
      ...sessionState,
      position: nextPosition,
      volume: clampedVol,
      playing: nextPlaying,
      muted: nextMuted,
    };
    return true;
  }

  function updateMeta(generation: number, meta: RoundSessionMeta): boolean {
    if (!sessionState || sessionState.generation !== generation) return false;
    const hasDuration = meta.duration !== undefined && Number.isFinite(meta.duration) && meta.duration >= 0;
    const hasRate = meta.playbackRate !== undefined && Number.isFinite(meta.playbackRate) && meta.playbackRate > 0;
    if (
      (meta.src === undefined || meta.src === sessionState.src) &&
      (meta.title === undefined || meta.title === sessionState.title) &&
      (!hasDuration || meta.duration === sessionState.duration) &&
      (meta.muted === undefined || meta.muted === sessionState.muted) &&
      (!hasRate || meta.playbackRate === sessionState.playbackRate)
    ) return true;
    sessionState = {
      ...sessionState,
      ...(meta.src !== undefined ? { src: meta.src } : {}),
      ...(meta.title !== undefined ? { title: meta.title } : {}),
      ...(hasDuration ? { duration: meta.duration } : {}),
      ...(meta.muted !== undefined ? { muted: meta.muted } : {}),
      ...(hasRate ? { playbackRate: meta.playbackRate } : {}),
    };
    return true;
  }

  function stopForExternalAudio(): void {
    pendingResume = false;
    if (pendingSnapshot) {
      pendingSnapshot = { ...pendingSnapshot, playing: false };
    }
    if (sessionState?.playing) {
      sessionState = { ...sessionState, playing: false };
    }
  }

  function clearSession(reason?: RoundClearReason): void {
    nextGeneration++;
    pendingSnapshot = null;
    pendingResume = false;
    lastClearReasonState = reason ?? null;
    sessionState = null;
  }

  return {
    get session(): RoundSession | null {
      return sessionState;
    },
    get floatingScale(): number {
      return floatingScaleState;
    },
    get lastClearReason(): RoundClearReason | null {
      return lastClearReasonState;
    },
    get desiredPlaying(): boolean {
      return Boolean(pendingResume || sessionState?.playing);
    },
    activateInline,
    handoffToFloating,
    handoffToInline,
    confirmHandoff,
    rollback,
    updateProgress,
    updateMeta,
    stopForExternalAudio,
    clearSession,
  };
}

export const roundPlayback = createRoundPlaybackController();
