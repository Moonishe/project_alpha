import { describe, expect, it } from "vitest";
import {
  beginGesture,
  cancelGesture,
  consumeSuppressedClick,
  dialogActionTrayThreshold,
  dialogSwipeThreshold,
  endGesture,
  evaluateDialogSwipe,
  HOLD_DELAY_MS,
  moveGesture,
  reconcileGestureContext,
  tickGesture,
  type GestureCancelReason,
  type GestureSession,
} from "./recognizer";

function start(overrides: Partial<Parameters<typeof beginGesture>[0]> = {}): GestureSession {
  const session = beginGesture({
    pointerId: 3,
    button: 0,
    x: 100,
    y: 50,
    at: 0,
    slot: "account-a",
    generation: 2,
    peerId: 42,
    targetRole: "row",
    ...overrides,
  });
  if (!session) throw new Error("expected a row gesture to start");
  return session;
}

describe("dialog-row gesture recognizer", () => {
  it("keeps a stationary primary click immediate and rejects controls", () => {
    const initial = start();
    const click = endGesture(initial, { pointerId: 3, x: 101, y: 49, at: 20 });
    expect(click.action).toEqual({ type: "click", peerId: 42 });
    expect(click.suppressClick).toBeNull();

    for (const targetRole of ["button", "link", "menu", "scrollbar", "separator", "avatar", "input", "history", "interactive"] as const) {
      expect(beginGesture({
        pointerId: 1, button: 0, x: 0, y: 0, at: 0,
        slot: "account-a", generation: 1, peerId: 42, targetRole,
      })).toBeNull();
    }
    expect(beginGesture({
      pointerId: 1, button: 2, x: 0, y: 0, at: 0,
      slot: "account-a", generation: 1, peerId: 42, targetRole: "row",
    })).toBeNull();
    expect(beginGesture({
      pointerId: 1, button: 0, x: 0, y: 0, at: 0,
      slot: "account-a", generation: 1, peerId: 42, targetRole: "row", blocked: true,
    })).toBeNull();
    expect(beginGesture({
      pointerId: 1, button: 0, x: 0, y: 0, at: 0,
      slot: "account-a", generation: 1, peerId: 42, targetRole: "row", modalOpen: true,
    })).toBeNull();
  });

  it("cancels hold at 6 px, waits through the 6–10 px band, then captures horizontal motion", () => {
    const initial = start();
    const six = moveGesture(initial, { pointerId: 3, x: 106, y: 50, at: 30 });
    expect(six.state.status).toBe("pending");
    expect(six.state.holdTimerActive).toBe(false);
    expect(six.action).toBeNull();
    expect(six.preventDefault).toBe(false);
    expect(six.effects).toContainEqual({ type: "clear-hold-timer" });

    const nine = moveGesture(six.state, { pointerId: 3, x: 109, y: 50, at: 40 });
    expect(nine.state.status).toBe("pending");
    expect(nine.action).toBeNull();

    const ten = moveGesture(nine.state, { pointerId: 3, x: 110, y: 50, at: 50 });
    expect(ten.state.status).toBe("swiping");
    expect(ten.state.direction).toBe("right");
    expect(ten.action?.type).toBe("swipe-start");
    expect(ten.effects).toContainEqual({ type: "capture-pointer", pointerId: 3 });
    expect(ten.preventDefault).toBe(true);
  });

  it("captures horizontal motion only when it leads the vertical axis by 1.5x", () => {
    const initial = start();
    const diagonal = moveGesture(initial, { pointerId: 3, x: 110, y: 57, at: 20 });
    expect(diagonal.state.status).toBe("pending");
    expect(diagonal.preventDefault).toBe(false);

    const horizontal = moveGesture(initial, { pointerId: 3, x: 110, y: 56, at: 20 });
    expect(horizontal.state.status).toBe("swiping");
    expect(horizontal.state.direction).toBe("right");

    const left = moveGesture(start(), { pointerId: 3, x: 89, y: 50, at: 20 });
    expect(left.state.direction).toBe("left");
  });

  it("hands vertical movement to native scrolling and prevents a later row click", () => {
    const initial = start();
    const vertical = moveGesture(initial, { pointerId: 3, x: 102, y: 58, at: 20 });
    expect(vertical.state.status).toBe("cancelled");
    expect(vertical.state.cancelReason).toBe("vertical-scroll");
    expect(vertical.preventDefault).toBe(false);
    expect(vertical.action?.type).toBe("cancel");

    const up = endGesture(vertical.state, { pointerId: 3, x: 102, y: 58, at: 25 });
    expect(up.action).toBeNull();
    expect(up.suppressClick?.peerId).toBe(42);
    expect(up.state.finished).toBe(true);
  });

  it("never restores click eligibility after leaving slop and returning", () => {
    for (const x of [106, 108, 109]) {
      const moved = moveGesture(start(), { pointerId: 3, x, y: 50, at: 10 });
      const up = endGesture(moved.state, { pointerId: 3, x: 100, y: 50, at: 20 });
      expect(up.action).toBeNull();
      expect(up.state.clickEligible).toBe(false);
      expect(up.suppressClick?.peerId).toBe(42);
    }
  });

  it.each(["escape", "vertical-scroll"] as const)("retains only terminal tracking after %s and fully cleans on release outside the row", (reason) => {
    const cancelled = reason === "escape" ? cancelGesture(start(), reason)
      : moveGesture(start(), { pointerId: 3, x: 100, y: 58, at: 10 });
    expect(cancelled.effects).toContainEqual({ type: "retain-terminal-listeners" });
    expect(cancelled.effects).not.toContainEqual({ type: "remove-listeners" });
    expect(cancelled.state.finished).toBe(false);
    expect(moveGesture(cancelled.state, { pointerId: 3, x: 200, y: 60, at: 15 }).state).toBe(cancelled.state);
    const released = endGesture(cancelled.state, { pointerId: 3, x: 900, y: 800, at: 2000 });
    expect(released.action).toBeNull();
    expect(released.effects).toEqual([{ type: "remove-listeners" }]);
    expect(released.suppressClick?.issuedAt).toBe(2000);
    expect(released.state.finished).toBe(true);
    for (const terminal of ["pointer-cancel", "blur"] as const) {
      const stopped = cancelGesture(cancelled.state, terminal);
      expect(stopped.effects).toEqual([{ type: "remove-listeners" }]);
      expect(stopped.state.finished).toBe(true);
      expect(endGesture(stopped.state, { pointerId: 3, x: 100, y: 50, at: 3000 }).suppressClick).toBeNull();
    }
  });

  it("drives real EventTarget listener cleanup through cancellation, terminal click, and the next pointer sequence", () => {
    // Minimal adapter: terminal listeners really disappear on remove-listeners.
    // Calling endGesture directly after cleanup would hide the original bug.
    const documentTarget = new EventTarget();
    let session = start();
    let token: ReturnType<typeof endGesture>["suppressClick"] = null;
    let moves = 0;
    let releases = 0;
    let clicks = 0;
    const event = (type: string, at: number, x = 100, y = 50, pointerId = 3) =>
      Object.assign(new Event(type), { at, x, y, pointerId });
    const point = (e: Event) => e as Event & { pointerId: number; x: number; y: number; at: number };
    const remove = () => {
      documentTarget.removeEventListener("pointermove", move);
      documentTarget.removeEventListener("pointerup", up);
      documentTarget.removeEventListener("pointercancel", cancel);
      documentTarget.removeEventListener("blur", blur);
    };
    const apply = (result: ReturnType<typeof endGesture>) => {
      session = result.state;
      if (result.suppressClick) token = result.suppressClick;
      for (const effect of result.effects) {
        if (effect.type === "retain-terminal-listeners") documentTarget.removeEventListener("pointermove", move);
        if (effect.type === "remove-listeners") remove();
      }
    };
    const move = (e: Event) => { moves++; apply(moveGesture(session, point(e))); };
    const up = (e: Event) => { releases++; apply(endGesture(session, point(e))); };
    const cancel = () => apply(cancelGesture(session, "pointer-cancel"));
    const blur = () => apply(cancelGesture(session, "blur"));
    const attach = () => {
      documentTarget.addEventListener("pointermove", move);
      documentTarget.addEventListener("pointerup", up);
      documentTarget.addEventListener("pointercancel", cancel);
      documentTarget.addEventListener("blur", blur);
    };
    const down = (e: Event) => { remove(); token = null; session = start({ at: (e as Event & { at: number }).at }); attach(); };
    const click = (at: number, detail = 1) => {
      const consumed = consumeSuppressedClick(token, { pointerId: 3, slot: "account-a", generation: 2, peerId: 42, at, detail });
      token = consumed.token;
      if (!consumed.suppressed) clicks++;
    };
    documentTarget.addEventListener("pointerdown", down);
    try {
      for (const reason of ["escape", "vertical-scroll"] as const) {
        documentTarget.dispatchEvent(event("pointerdown", 0));
        if (reason === "escape") apply(cancelGesture(session, reason));
        else documentTarget.dispatchEvent(event("pointermove", 10, 100, 58));
        const before = moves;
        documentTarget.dispatchEvent(event("pointermove", 20, 100, 80));
        expect(moves).toBe(before);
        documentTarget.dispatchEvent(event("pointerup", 2000, 900, 800));
        expect(session.finished).toBe(true);
        const released = releases;
        documentTarget.dispatchEvent(event("pointerup", 2001));
        expect(releases).toBe(released);
        const beforeClick = clicks;
        click(2001);
        expect(clicks).toBe(beforeClick);
        documentTarget.dispatchEvent(event("pointerdown", 2002));
        documentTarget.dispatchEvent(event("pointerup", 2003));
        click(2003);
        expect(clicks).toBe(beforeClick + 1);
      }
      // Pointer IDs may be reused: a new down invalidates an unconsumed token.
      documentTarget.dispatchEvent(event("pointerdown", 0));
      apply(cancelGesture(session, "escape"));
      documentTarget.dispatchEvent(event("pointerup", 20));
      expect(token).not.toBeNull();
      documentTarget.dispatchEvent(event("pointerdown", 21));
      expect(token).toBeNull();
      apply(cancelGesture(session, "escape"));
      documentTarget.dispatchEvent(event("blur", 22));
      const released = releases;
      documentTarget.dispatchEvent(event("pointerup", 23));
      expect(releases).toBe(released);
      expect(token).toBeNull();
    } finally { remove(); documentTarget.removeEventListener("pointerdown", down); }
  });

  it("raises a single row after 260 ms of stillness", () => {
    const initial = start();
    expect(tickGesture(initial, HOLD_DELAY_MS - 1).action).toBeNull();

    const held = tickGesture(initial, HOLD_DELAY_MS);
    expect(held.state.status).toBe("dragging");
    expect(held.action).toEqual({ type: "drag-start", peerIds: [42], x: 100, y: 50, byHold: true });
    expect(held.effects).toContainEqual({ type: "capture-pointer", pointerId: 3 });
    expect(held.state.holdTimerActive).toBe(false);
  });

  it("restarts the hold deadline on small movement, but not on stationary samples", () => {
    const moved = moveGesture(start(), { pointerId: 3, x: 105, y: 50, at: 250 });
    expect(moved.effects).toEqual([{ type: "restart-hold-timer", delayMs: HOLD_DELAY_MS }]);
    expect(tickGesture(moved.state, 260).action).toBeNull();
    const stationary = moveGesture(moved.state, { pointerId: 3, x: 105, y: 50, at: 400 });
    expect(stationary.effects).toEqual([]);
    expect(tickGesture(stationary.state, 509).action).toBeNull();
    expect(tickGesture(stationary.state, 510).action).toEqual({
      type: "drag-start", peerIds: [42], x: 105, y: 50, byHold: true,
    });
  });

  it("restarts stillness when returning to the origin and never rearms a cancelled hold", () => {
    const moved = moveGesture(start(), { pointerId: 3, x: 105, y: 50, at: 250 });
    const returned = moveGesture(moved.state, { pointerId: 3, x: 100, y: 50, at: 500 });
    expect(tickGesture(returned.state, 759).action).toBeNull();
    expect(tickGesture(returned.state, 760).action?.type).toBe("drag-start");

    const outsideSlop = moveGesture(start(), { pointerId: 3, x: 106, y: 50, at: 250 });
    const back = moveGesture(outsideSlop.state, { pointerId: 3, x: 100, y: 50, at: 500 });
    expect(back.effects).toEqual([]);
    expect(back.state.holdTimerActive).toBe(false);
    expect(tickGesture(back.state, 1_000).action).toBeNull();
  });

  it("classifies pointerup movement before a hold even after the original deadline", () => {
    for (const x of [88, 112]) {
      const up = endGesture(start(), { pointerId: 3, x, y: 50, at: 300 });
      expect(up.action).toMatchObject({ type: "swipe-commit", dx: x - 100 });
      expect(up.suppressClick?.peerId).toBe(42);
    }
    const vertical = endGesture(start(), { pointerId: 3, x: 100, y: 60, at: 300 });
    expect(vertical.state.cancelReason).toBe("vertical-scroll");
    expect(vertical.preventDefault).toBe(false);
    expect(vertical.suppressClick?.peerId).toBe(42);

    const small = endGesture(start(), { pointerId: 3, x: 105, y: 50, at: 300 });
    expect(small.action).toEqual({ type: "click", peerId: 42 });
    expect(small.effects).not.toContainEqual({ type: "restart-hold-timer", delayMs: HOLD_DELAY_MS });
    const moved = moveGesture(start(), { pointerId: 3, x: 105, y: 50, at: 250 }).state;
    expect(endGesture(moved, { pointerId: 3, x: 105, y: 50, at: 509 }).action?.type).toBe("click");
    expect(endGesture(moved, { pointerId: 3, x: 105, y: 50, at: 510 }).action?.type).toBe("drag-end");
  });

  it("validates account slots using Rust's rules and rejects invalid peer IDs", () => {
    const input = {
      pointerId: 3, button: 0, x: 100, y: 50, at: 0,
      slot: "account-a", generation: 2, peerId: 42, targetRole: "row" as const,
    };
    for (const slot of ["", " ", "..", "a/b", "a\\b", "a.b", "a b", "аккаунт", "a\n"]) {
      expect(beginGesture({ ...input, slot }), slot).toBeNull();
    }
    for (const slot of ["default", "A_1-b", "123"]) {
      expect(beginGesture({ ...input, slot })?.slot).toBe(slot);
    }
    for (const peerId of [0, -0, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(beginGesture({ ...input, peerId })).toBeNull();
    }
    expect(start({ peerId: -17, selectedPeerIds: [0, -17, 42, NaN, 1.5, -17] }).peerIds).toEqual([-17, 42]);
  });

  it("starts a selected-set drag at 6 px and preserves the captured dialog IDs", () => {
    const initial = start({ selectedPeerIds: [42, 9, 42, -1] });
    const drag = moveGesture(initial, { pointerId: 3, x: 106, y: 50, at: 12 });
    expect(drag.state.status).toBe("dragging");
    expect(drag.state.peerIds).toEqual([42, 9, -1]);
    expect(drag.action).toEqual({ type: "drag-start", peerIds: [42, 9, -1], x: 106, y: 50, byHold: false });
    expect(drag.effects).toContainEqual({ type: "capture-pointer", pointerId: 3 });
  });

  it("lets a singly selected row drag at 6 px and preserves signed peer IDs", () => {
    const selected = start({ peerId: -17, selectedPeerIds: [-17] });
    expect(selected.peerIds).toEqual([-17]);
    expect(selected.selectedForDrag).toBe(true);
    const drag = moveGesture(selected, { pointerId: 3, x: 106, y: 50, at: 12 });
    expect(drag.action).toEqual({ type: "drag-start", peerIds: [-17], x: 106, y: 50, byHold: false });
  });

  it("uses pointerup's final coordinates even without a final move event", () => {
    const initial = start();
    const up = endGesture(initial, { pointerId: 3, x: 88, y: 50, at: 100 });
    expect(up.state.status).toBe("ended");
    expect(up.action).toMatchObject({ type: "swipe-commit", direction: "left", dx: -12, peerIds: [42] });
    expect(up.suppressClick).toMatchObject({
      pointerId: 3,
      slot: "account-a",
      generation: 2,
      peerId: 42,
      issuedAt: 100,
    });
    expect(up.effects).toContainEqual({ type: "capture-pointer", pointerId: 3 });
    expect(up.effects).toContainEqual({ type: "release-pointer", pointerId: 3 });
  });

  it("does not accept samples from a different pointer or stale timestamp", () => {
    const initial = start();
    expect(moveGesture(initial, { pointerId: 99, x: 120, y: 50, at: 10 }).state).toBe(initial);
    expect(moveGesture(initial, { pointerId: 3, x: 120, y: 50, at: -1 }).state).toBe(initial);
    expect(endGesture(initial, { pointerId: 99, x: 120, y: 50, at: 10 }).state).toBe(initial);
    const moved = moveGesture(initial, { pointerId: 3, x: 120, y: 50, at: 10 }).state;
    expect(endGesture(moved, { pointerId: 3, x: 120, y: 50, at: 9 }).state).toBe(moved);
    expect(endGesture(moved, { pointerId: 3, x: NaN, y: 50, at: 11 }).state).toBe(moved);
  });

  it("cleans capture, timer and frame once for each cancellation path", () => {
    const reasons: GestureCancelReason[] = [
      "escape",
      "pointer-cancel",
      "lost-pointer-capture",
      "blur",
      "blocked",
      "account-switch",
      "modal-open",
      "source-removed",
      "slot-mismatch",
      "generation-mismatch",
    ];
    for (const reason of reasons) {
      const captured = moveGesture(start(), { pointerId: 3, x: 112, y: 50, at: 20 }).state;
      const cancelled = cancelGesture(captured, reason);
      expect(cancelled.state.status).toBe("cancelled");
      expect(cancelled.state.cancelReason).toBe(reason);
      expect(cancelled.effects).toContainEqual({ type: "release-pointer", pointerId: 3 });
      expect(cancelled.effects).toContainEqual({ type: "cancel-animation-frame" });
      const terminal = reason === "pointer-cancel" || reason === "blur";
      expect(cancelled.effects).toContainEqual({ type: terminal ? "remove-listeners" : "retain-terminal-listeners" });
      expect(cancelled.state.cleanupDone).toBe(terminal);
      const secondCleanup = cancelGesture(cancelled.state, reason);
      expect(secondCleanup.state).toBe(cancelled.state);
      expect(secondCleanup.effects).toEqual([]);
    }
  });

  it("cancels when account, generation, modal, block or source context changes", () => {
    const initial = start();
    const cases = [
      [{ slot: "account-b", generation: 2 }, "slot-mismatch"],
      [{ slot: "account-a", generation: 3 }, "generation-mismatch"],
      [{ slot: "account-a", generation: 2, blocked: true }, "blocked"],
      [{ slot: "account-a", generation: 2, modalOpen: true }, "modal-open"],
      [{ slot: "account-a", generation: 2, sourceExists: false }, "source-removed"],
    ] as const;
    for (const [context, reason] of cases) {
      const result = reconcileGestureContext(initial, context);
      expect(result.state.status).toBe("cancelled");
      expect(result.state.cancelReason).toBe(reason);
    }
    expect(reconcileGestureContext(initial, { slot: "account-a", generation: 2, sourceExists: true }).state).toBe(initial);

    const escaped = cancelGesture(initial, "escape");
    const released = endGesture(escaped.state, { pointerId: 3, x: 100, y: 50, at: 10 });
    expect(released.action).toBeNull();
    expect(released.suppressClick).toMatchObject({ pointerId: 3, peerId: 42 });
    expect(released.state.finished).toBe(true);
    expect(endGesture(released.state, { pointerId: 3, x: 100, y: 50, at: 11 }).suppressClick).toBeNull();
  });

  it("treats pointerup at the hold deadline as a completed hold drag", () => {
    const up = endGesture(start(), {
      pointerId: 3,
      x: 100,
      y: 50,
      at: HOLD_DELAY_MS,
    });
    expect(up.action).toEqual({ type: "drag-end", peerIds: [42], x: 100, y: 50 });
    expect(up.suppressClick?.peerId).toBe(42);
  });

  it("suppresses only the matching one-shot pointer click; keyboard and later clicks remain", () => {
    const up = endGesture(start(), { pointerId: 3, x: 115, y: 50, at: 10 });
    const token = up.suppressClick!;
    const base = { pointerId: 3, slot: "account-a", generation: 2, peerId: 42, at: 11, detail: 1 };

    const otherRow = consumeSuppressedClick(token, { ...base, peerId: 99 });
    expect(otherRow.suppressed).toBe(false);
    expect(otherRow.token).toBe(token);

    const keyboard = consumeSuppressedClick(token, { ...base, detail: 0 });
    expect(keyboard.suppressed).toBe(false);
    expect(keyboard.token).toBe(token);

    const match = consumeSuppressedClick(token, base);
    expect(match).toEqual({ suppressed: true, token: null });
    expect(consumeSuppressedClick(match.token, base).suppressed).toBe(false);

    const expired = consumeSuppressedClick(token, { ...base, at: token.expiresAt + 1 });
    expect(expired).toEqual({ suppressed: false, token: null });
  });

  it("cleans an ordinary click without suppressing the next real click", () => {
    const up = endGesture(start(), { pointerId: 3, x: 101, y: 50, at: 10 });
    expect(up.action).toEqual({ type: "click", peerId: 42 });
    expect(up.suppressClick).toBeNull();
    expect(up.state.cleanupDone).toBe(true);
  });

  it("evaluates canonical dialog swipe direction and thresholds identically for normal and archive modes", () => {
    expect(dialogSwipeThreshold(360)).toBeCloseTo(79.2, 5);
    expect(dialogSwipeThreshold(200)).toBe(64);
    expect(dialogSwipeThreshold(800)).toBe(120);
    expect(dialogSwipeThreshold(0)).toBeCloseTo(79.2, 5);
    expect(dialogActionTrayThreshold(360)).toBeCloseTo(144, 5);

    for (const archived of [false, true]) {
      const expectedAction = archived ? "unarchive" : "archive";
      expect(evaluateDialogSwipe(10, 360, { archived })).toMatchObject({
        direction: "right", ready: false, action: null,
      });
      expect(evaluateDialogSwipe(63, 360, { archived })).toMatchObject({
        direction: "right", ready: false, action: null,
      });
      expect(evaluateDialogSwipe(80, 360, { archived })).toMatchObject({
        direction: "right", ready: true, action: expectedAction,
      });
      expect(evaluateDialogSwipe(110, 360, { archived })).toMatchObject({
        direction: "right", ready: true, action: expectedAction,
      });
      // Hysteresis: 70 px stays ready when previously ready (threshold * 0.85 = 67.32),
      // while 63 px pulls back below hysteresis and cancels commit.
      expect(evaluateDialogSwipe(70, 360, { archived, wasReady: true })).toMatchObject({
        ready: true, action: expectedAction,
      });
      expect(evaluateDialogSwipe(63, 360, { archived, wasReady: true })).toMatchObject({
        ready: false, action: null,
      });
      // Left swipe only reveals the action tray and never archives/unarchives.
      expect(evaluateDialogSwipe(-110, 360, { archived })).toMatchObject({
        direction: "left", ready: false, trayOpen: false, action: null,
      });
      expect(evaluateDialogSwipe(-150, 360, { archived })).toMatchObject({
        direction: "left", ready: false, trayOpen: true, action: "open-tray",
      });
    }
  });
});
