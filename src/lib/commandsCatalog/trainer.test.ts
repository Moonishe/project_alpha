import { describe, it, expect } from "vitest";
import { createRecognizerExercise } from "./trainer";
import { resolveMouse, conflicts, resolveKey, type Overrides } from "./index";
describe("mouse catalog compatibility", () => {
  it("preserves extra modifiers on side buttons and needs available history", () => {
    const gesture = {kind: "mouse", button: 3, clicks: 1, ctrl: true, shift: true} as const;
    expect(resolveMouse(gesture, {context: "message", capabilities: {"history.back": true}})?.id).toBe("history.back");
    expect(resolveMouse(gesture, {context: "message"})).toBeNull();
  });
  it("copies only plain Alt+left click, only when the link owner allows copying", () => {
    const gesture = {kind: "mouse", button: 0, clicks: 1, alt: true} as const;
    const env = {context: "link", capabilities: {"link.copy": true}} as const;
    expect(resolveMouse(gesture, env)?.id).toBe("link.copy");
    expect(resolveMouse({...gesture, ctrl: true}, env)).toBeNull();
    expect(resolveMouse(gesture, {...env, capabilities: {}})).toBeNull();
  });
  it("detects wildcard mouse collisions and refuses ambiguous dispatch", () => {
    const overrides: Overrides = {
      "message.reply": [{kind: "mouse", button: 2, clicks: 2, anyModifiers: true}],
      "message.copy": [{kind: "mouse", button: 2, clicks: 2, alt: true}],
    };
    expect(conflicts(overrides)).toHaveLength(1);
    expect(resolveMouse({kind: "mouse", button: 2, clicks: 2, alt: true}, {context: "message", capabilities: {"message.reply": true, "message.copy": true}}, overrides)).toBeNull();
  });
  it("preserves repeated chat navigation", () => {
    expect(resolveKey({code: "Tab", ctrlKey: true, repeat: true}, {context: "navigation"})?.id).toBe("chat.next");
  });
});
describe("synthetic recognizer exercise", () => {
  it("uses fake identity and production classification with no action callback", () => {
    const exercise = createRecognizerExercise();
    expect(exercise.begin(0, 0, 0)).toMatchObject({slot: "commands-training", primaryPeerId: -101});
    expect(exercise.move(30, 0, 10)?.action?.type).toBe("swipe-start");
    expect(exercise.end(80, 0, 20)?.action).toMatchObject({type: "swipe-commit", direction: "right", peerIds: [-101]});
    expect(exercise.state?.finished).toBe(true);
    exercise.reset();
    expect(exercise.state).toBeNull();
  });
  it("cancels without subsequently producing a click or committed action", () => {
    const exercise = createRecognizerExercise();
    exercise.begin(0, 0, 0);
    exercise.cancel();
    expect(exercise.end(80, 0, 20)?.action).toBeNull();
    expect(exercise.state?.status).toBe("cancelled");
  });
});
