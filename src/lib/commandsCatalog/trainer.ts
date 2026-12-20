import { beginGesture, moveGesture, endGesture, cancelGesture, type GestureSession, type GestureTransition } from "../gestures/recognizer";

/** Local exercise driver. No caller-supplied account/peer IDs and no command callbacks.
 * Uses production classification, but deliberately does not interpret a swipe as archive:
 * commit thresholds and drop-target policy belong to the owning UI controller.
 */
export function createRecognizerExercise() {
  let session: GestureSession | null = null;
  let latest: GestureTransition | null = null;
  return {
    begin(x: number, y: number, at: number, primaryPeerId = -101, selectedPeerIds: readonly number[] = []) {
      session = beginGesture({pointerId: 1, button: 0, x, y, at, slot: "commands-training", generation: 0, peerId: primaryPeerId, selectedPeerIds, targetRole: "row"});
      latest = null;
      return session;
    },
    move(x: number, y: number, at: number) {
      if (!session) return null;
      latest = moveGesture(session, {pointerId: 1, x, y, at});
      session = latest.state;
      return latest;
    },
    end(x: number, y: number, at: number) {
      if (!session) return null;
      latest = endGesture(session, {pointerId: 1, x, y, at});
      session = latest.state;
      return latest;
    },
    cancel() {
      if (!session) return null;
      latest = cancelGesture(session, "escape");
      session = latest.state;
      return latest;
    },
    reset() { session = null; latest = null; },
    get state() { return session; },
    get transition() { return latest; },
  };
}
