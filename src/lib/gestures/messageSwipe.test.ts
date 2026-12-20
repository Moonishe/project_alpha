import { describe, expect, it } from "vitest";
import {
  beginMessageSwipe,
  cancelMessageSwipe,
  endMessageSwipe,
  MESSAGE_SWIPE_BLOCKED_RESIST_PX,
  messageSwipeThreshold,
  moveMessageSwipe,
  reconcileMessageSwipeContext,
} from "./messageSwipe";

function start(overrides: Partial<Parameters<typeof beginMessageSwipe>[0]> = {}) {
  const session = beginMessageSwipe({
    pointerId: 1,
    button: 0,
    x: 100,
    y: 50,
    at: 0,
    width: 360,
    slot: "slot-a",
    peerId: 77,
    messageId: 1001,
    canReply: true,
    canForward: true,
    protectedContent: false,
    ...overrides,
  });
  if (!session) throw new Error("expected message swipe session");
  return session;
}

describe("messageSwipe pure recognizer (E3)", () => {
  it("computes clamped thresholds and commits left=reply, right=forward", () => {
    expect(messageSwipeThreshold(360)).toBeCloseTo(57.6, 5);
    expect(messageSwipeThreshold(200)).toBe(48);
    expect(messageSwipeThreshold(800)).toBe(84);

    // Left swipe past threshold commits reply.
    const left = endMessageSwipe(start(), { pointerId: 1, x: 40, y: 52, at: 20 });
    expect(left.action).toEqual({ type: "reply", slot: "slot-a", peerId: 77, messageId: 1001 });

    // Right swipe past threshold commits forward.
    const right = endMessageSwipe(start(), { pointerId: 1, x: 160, y: 52, at: 20 });
    expect(right.action).toEqual({ type: "forward", slot: "slot-a", peerId: 77, messageId: 1001 });
  });

  it("resists and emits blocked-forward for protectedContent / noforwards without triggering forward", () => {
    const protectedSession = start({ protectedContent: true });
    const pulled = moveMessageSwipe(protectedSession, { pointerId: 1, x: 250, y: 50, at: 15 });
    expect(pulled.state.blockedForward).toBe(true);
    expect(pulled.state.offsetX).toBeLessThanOrEqual(MESSAGE_SWIPE_BLOCKED_RESIST_PX);

    const released = endMessageSwipe(pulled.state, { pointerId: 1, x: 250, y: 50, at: 25 });
    expect(released.action).toEqual({
      type: "blocked-forward",
      reason: "Пересылка запрещена",
      slot: "slot-a",
      peerId: 77,
      messageId: 1001,
    });
  });

  it("refuses to hijack text selection, select mode, modal, blocked, or interactive targets", () => {
    for (const guard of [
      { hasTextSelection: true },
      { selecting: true },
      { modalOpen: true },
      { blocked: true },
      { isInteractiveTarget: true },
      { button: 2 },
    ]) {
      expect(
        beginMessageSwipe({
          pointerId: 1,
          button: 0,
          x: 100,
          y: 50,
          at: 0,
          width: 360,
          slot: "slot-a",
          peerId: 77,
          messageId: 1001,
          canReply: true,
          canForward: true,
          ...guard,
        }),
      ).toBeNull();
    }
  });

  it("honors pull-back hysteresis and cancels cleanly on Escape, blur, pointercancel, lostpointercapture, vertical scroll, and context change", () => {
    // Ready at 70px, pull back to 45px (< 57.6 * 0.85 = 48.96) -> cancels.
    const moved = moveMessageSwipe(start(), { pointerId: 1, x: 170, y: 50, at: 10 });
    expect(moved.state.ready).toBe(true);
    const pulledBack = endMessageSwipe(moved.state, { pointerId: 1, x: 145, y: 50, at: 20 });
    expect(pulledBack.action).toEqual({ type: "cancel", reason: "below-swipe-threshold" });

    // Vertical dominance hands off to scroll.
    const vertical = moveMessageSwipe(start(), { pointerId: 1, x: 104, y: 70, at: 10 });
    expect(vertical.action).toEqual({ type: "cancel", reason: "vertical-scroll" });
    expect(vertical.preventDefault).toBe(false);

    // Explicit cancel reasons.
    for (const reason of ["escape", "blur", "pointer-cancel", "lost-pointer-capture"] as const) {
      const c = cancelMessageSwipe(start(), reason);
      expect(c.state.status).toBe("cancelled");
      expect(c.action).toEqual({ type: "cancel", reason });
    }

    // Slot / peer change cancels.
    expect(
      reconcileMessageSwipeContext(start(), { slot: "slot-b", peerId: 77 }).action,
    ).toEqual({ type: "cancel", reason: "context-change" });
    expect(
      reconcileMessageSwipeContext(start(), { slot: "slot-a", peerId: 99 }).action,
    ).toEqual({ type: "cancel", reason: "context-change" });
  });
});
