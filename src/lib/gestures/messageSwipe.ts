import { isValidPrivacySlot } from "../ghostModeState";

/**
 * Pure deterministic message-row swipe recognizer (E3).
 *
 * Left swipe (`dx < 0`) commits `reply` when `canReply` is true.
 * Right swipe (`dx > 0`) commits `forward` ONLY when `canForward && !protectedContent`;
 * otherwise it resists past `MESSAGE_SWIPE_BLOCKED_RESIST_PX` and resolves to
 * `{ action: "blocked-forward", reason: "Пересылка запрещена" }` with zero forward trigger.
 */
export const MESSAGE_SWIPE_CAPTURE_PX = 10;
export const MESSAGE_SWIPE_MIN_PX = 48;
export const MESSAGE_SWIPE_MAX_PX = 84;
export const MESSAGE_SWIPE_RATIO = 0.16;
export const MESSAGE_SWIPE_HYSTERESIS = 0.85;
export const MESSAGE_SWIPE_AXIS_RATIO = 1.6;
export const MESSAGE_SWIPE_VERTICAL_SLOP_PX = 6;
export const MESSAGE_SWIPE_BLOCKED_RESIST_PX = 24;

export const MESSAGE_SWIPE_NON_HIJACK_SELECTOR =
  "a, button, input, textarea, select, audio, video, [data-link], [data-mention-id], [data-mention-username], .audio-player, .voice-wave, .row-check, .select-bar";

export type MessageSwipeDirection = "left" | "right";
export type MessageSwipeCancelReason =
  | "escape"
  | "blur"
  | "pointer-cancel"
  | "lost-pointer-capture"
  | "vertical-scroll"
  | "context-change"
  | "blocked"
  | "below-swipe-threshold";

export interface BeginMessageSwipeInput {
  pointerId: number;
  button: number;
  x: number;
  y: number;
  at: number;
  width: number;
  slot: string;
  peerId: number;
  messageId: number;
  canReply: boolean;
  canForward: boolean;
  protectedContent?: boolean;
  hasTextSelection?: boolean;
  selecting?: boolean;
  modalOpen?: boolean;
  blocked?: boolean;
  isInteractiveTarget?: boolean;
}

export interface MessageSwipeSample {
  pointerId: number;
  x: number;
  y: number;
  at: number;
}

export interface MessageSwipeSession {
  readonly pointerId: number;
  readonly slot: string;
  readonly peerId: number;
  readonly messageId: number;
  readonly width: number;
  readonly threshold: number;
  readonly canReply: boolean;
  readonly canForward: boolean;
  readonly protectedContent: boolean;
  readonly startX: number;
  readonly startY: number;
  readonly lastX: number;
  readonly lastY: number;
  readonly lastAt: number;
  readonly status: "pending" | "swiping" | "cancelled" | "ended";
  readonly direction: MessageSwipeDirection | null;
  readonly offsetX: number;
  readonly ready: boolean;
  readonly blockedForward: boolean;
  readonly cancelReason?: MessageSwipeCancelReason;
}

export type MessageSwipeAction =
  | { type: "reply"; slot: string; peerId: number; messageId: number }
  | { type: "forward"; slot: string; peerId: number; messageId: number }
  | { type: "blocked-forward"; reason: "Пересылка запрещена"; slot: string; peerId: number; messageId: number }
  | { type: "cancel"; reason: MessageSwipeCancelReason };

export interface MessageSwipeTransition {
  state: MessageSwipeSession;
  action: MessageSwipeAction | null;
  preventDefault: boolean;
}

export function messageSwipeThreshold(width: number): number {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 360;
  return Math.max(
    MESSAGE_SWIPE_MIN_PX,
    Math.min(MESSAGE_SWIPE_MAX_PX, safeWidth * MESSAGE_SWIPE_RATIO),
  );
}

export function isMessageSwipeTargetInteractive(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return Boolean(target.closest(MESSAGE_SWIPE_NON_HIJACK_SELECTOR));
}

export function beginMessageSwipe(input: BeginMessageSwipeInput): MessageSwipeSession | null {
  if (
    input.button !== 0 ||
    input.hasTextSelection ||
    input.selecting ||
    input.modalOpen ||
    input.blocked ||
    input.isInteractiveTarget ||
    !Number.isInteger(input.pointerId) ||
    !Number.isSafeInteger(input.peerId) ||
    !input.peerId ||
    !Number.isSafeInteger(input.messageId) ||
    input.messageId <= 0 ||
    !Number.isFinite(input.x) ||
    !Number.isFinite(input.y) ||
    !Number.isFinite(input.at) ||
    !isValidPrivacySlot(input.slot)
  ) {
    return null;
  }

  return {
    pointerId: input.pointerId,
    slot: input.slot,
    peerId: input.peerId,
    messageId: input.messageId,
    width: Number.isFinite(input.width) && input.width > 0 ? input.width : 360,
    threshold: messageSwipeThreshold(input.width),
    canReply: input.canReply,
    canForward: input.canForward,
    protectedContent: Boolean(input.protectedContent),
    startX: input.x,
    startY: input.y,
    lastX: input.x,
    lastY: input.y,
    lastAt: input.at,
    status: "pending",
    direction: null,
    offsetX: 0,
    ready: false,
    blockedForward: false,
  };
}

function isLive(session: MessageSwipeSession): boolean {
  return session.status === "pending" || session.status === "swiping";
}

function isValidSample(session: MessageSwipeSession, sample: MessageSwipeSample): boolean {
  return (
    sample.pointerId === session.pointerId &&
    Number.isFinite(sample.x) &&
    Number.isFinite(sample.y) &&
    Number.isFinite(sample.at) &&
    sample.at >= session.lastAt
  );
}

function resistOffset(distance: number, cap: number): number {
  if (distance <= cap) return distance;
  return cap + 16 * (1 - Math.exp(-(distance - cap) / 48));
}

export function moveMessageSwipe(
  session: MessageSwipeSession,
  sample: MessageSwipeSample,
): MessageSwipeTransition {
  if (!isLive(session) || !isValidSample(session, sample)) {
    return { state: session, action: null, preventDefault: false };
  }

  const dx = sample.x - session.startX;
  const dy = sample.y - session.startY;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  if (session.status === "pending") {
    if (absY >= MESSAGE_SWIPE_VERTICAL_SLOP_PX && absY >= MESSAGE_SWIPE_AXIS_RATIO * absX) {
      return cancelMessageSwipe(
        { ...session, lastX: sample.x, lastY: sample.y, lastAt: sample.at },
        "vertical-scroll",
      );
    }
    if (absX < MESSAGE_SWIPE_CAPTURE_PX || absX < MESSAGE_SWIPE_AXIS_RATIO * absY) {
      return {
        state: { ...session, lastX: sample.x, lastY: sample.y, lastAt: sample.at },
        action: null,
        preventDefault: false,
      };
    }
  }

  const direction: MessageSwipeDirection = session.direction ?? (dx < 0 ? "left" : "right");
  const signedDist = direction === "left" ? Math.max(0, -dx) : Math.max(0, dx);
  const isBlockedForward = direction === "right" && (!session.canForward || session.protectedContent);
  const isBlockedReply = direction === "left" && !session.canReply;

  if (isBlockedForward) {
    const offsetX = Math.min(MESSAGE_SWIPE_BLOCKED_RESIST_PX, signedDist * 0.35);
    return {
      state: {
        ...session,
        lastX: sample.x,
        lastY: sample.y,
        lastAt: sample.at,
        status: "swiping",
        direction,
        offsetX,
        ready: false,
        blockedForward: true,
      },
      action: null,
      preventDefault: true,
    };
  }

  if (isBlockedReply) {
    const offsetX = -Math.min(MESSAGE_SWIPE_BLOCKED_RESIST_PX, signedDist * 0.35);
    return {
      state: {
        ...session,
        lastX: sample.x,
        lastY: sample.y,
        lastAt: sample.at,
        status: "swiping",
        direction,
        offsetX,
        ready: false,
        blockedForward: false,
      },
      action: null,
      preventDefault: true,
    };
  }

  const effectiveThreshold = session.ready
    ? session.threshold * MESSAGE_SWIPE_HYSTERESIS
    : session.threshold;
  const ready = signedDist >= effectiveThreshold;
  const offsetX =
    direction === "left"
      ? -resistOffset(signedDist, session.threshold)
      : resistOffset(signedDist, session.threshold);

  return {
    state: {
      ...session,
      lastX: sample.x,
      lastY: sample.y,
      lastAt: sample.at,
      status: "swiping",
      direction,
      offsetX,
      ready,
      blockedForward: false,
    },
    action: null,
    preventDefault: true,
  };
}

export function endMessageSwipe(
  session: MessageSwipeSession,
  sample: MessageSwipeSample,
): MessageSwipeTransition {
  if (!isLive(session) || !isValidSample(session, sample)) {
    return { state: session, action: null, preventDefault: false };
  }

  const moved = moveMessageSwipe(session, sample);
  const current = moved.state;
  const endedState: MessageSwipeSession = {
    ...current,
    status: current.status === "cancelled" ? "cancelled" : "ended",
    offsetX: 0,
    ready: false,
  };

  if (current.status === "cancelled") {
    return {
      state: endedState,
      action: moved.action,
      preventDefault: false,
    };
  }

  if (current.status === "swiping") {
    const dx = current.lastX - current.startX;
    if (current.direction === "right" && current.blockedForward) {
      if (dx >= MESSAGE_SWIPE_CAPTURE_PX) {
        return {
          state: endedState,
          action: {
            type: "blocked-forward",
            reason: "Пересылка запрещена",
            slot: current.slot,
            peerId: current.peerId,
            messageId: current.messageId,
          },
          preventDefault: true,
        };
      }
      return {
        state: endedState,
        action: { type: "cancel", reason: "below-swipe-threshold" },
        preventDefault: true,
      };
    }

    if (current.direction === "left" && current.ready && current.canReply) {
      return {
        state: endedState,
        action: {
          type: "reply",
          slot: current.slot,
          peerId: current.peerId,
          messageId: current.messageId,
        },
        preventDefault: true,
      };
    }

    if (current.direction === "right" && current.ready && current.canForward && !current.protectedContent) {
      return {
        state: endedState,
        action: {
          type: "forward",
          slot: current.slot,
          peerId: current.peerId,
          messageId: current.messageId,
        },
        preventDefault: true,
      };
    }

    return {
      state: endedState,
      action: { type: "cancel", reason: "below-swipe-threshold" },
      preventDefault: true,
    };
  }

  return {
    state: endedState,
    action: null,
    preventDefault: false,
  };
}

export function cancelMessageSwipe(
  session: MessageSwipeSession,
  reason: MessageSwipeCancelReason,
): MessageSwipeTransition {
  if (!isLive(session)) {
    return { state: session, action: null, preventDefault: false };
  }
  return {
    state: {
      ...session,
      status: "cancelled",
      offsetX: 0,
      ready: false,
      blockedForward: false,
      cancelReason: reason,
    },
    action: { type: "cancel", reason },
    preventDefault: session.status === "swiping",
  };
}

export function reconcileMessageSwipeContext(
  session: MessageSwipeSession,
  context: {
    slot: string;
    peerId: number;
    modalOpen?: boolean;
    selecting?: boolean;
    blocked?: boolean;
  },
): MessageSwipeTransition {
  if (context.blocked) return cancelMessageSwipe(session, "blocked");
  if (
    context.modalOpen ||
    context.selecting ||
    context.slot !== session.slot ||
    context.peerId !== session.peerId
  ) {
    return cancelMessageSwipe(session, "context-change");
  }
  return { state: session, action: null, preventDefault: false };
}
