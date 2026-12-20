import { describe, expect, it } from "vitest";
import { COMMANDS, availability, bindings, conflicts, decodeOverrides, hydrateOverrides, importLegacyDoubleRmb, matchesKey, resetGroup, resolveKey, type Overrides } from "./index";
const command = (id: string) => COMMANDS.find(c => c.id === id)!;
describe("isolated command catalog", () => {
  it("keeps existing defaults conflict-free and destructive mouse bindings opt-in", () => {
    expect(conflicts({})).toEqual([]);
    for (const c of COMMANDS.filter(c => c.group === "rightMouse")) expect(c.defaults).toEqual([]);
  });
  it("preserves each existing double RMB choice without inventing an action for none", () => {
    for (const action of ["reply", "copy", "forward", "pin", "delete", "select"]) {
      expect(bindings(command(`message.${action}`), importLegacyDoubleRmb(action))).toEqual([{kind: "mouse", button: 2, clicks: 2, alt: false, anyModifiers: true}]);
    }
    expect(importLegacyDoubleRmb("none")).toEqual({});
    expect(importLegacyDoubleRmb("unknown")).toEqual({});
  });
  it("uses physical codes so Cyrillic key labels do not break formatting", () => {
    expect(resolveKey({code: "KeyB", key: "и", ctrlKey: true}, {context: "composer"})?.id).toBe("format.bold");
    expect(resolveKey({code: "KeyK", key: "л", metaKey: true}, {context: "composer"})?.id).toBe("format.link");
    expect(resolveKey({code: "KeyB", ctrlKey: true}, {context: "message"})).toBeNull();
    expect(resolveKey({code: "KeyB", ctrlKey: true, metaKey: true}, {context: "composer"})).toBeNull();
  });
  it.each([{isComposing: true}, {keyCode: 229}, {key: "Process"}, {repeat: true}, {defaultPrevented: true}, {getModifierState: () => true}, {altKey: true}])("filters composing, consumed, repeat and AltGraph inputs: %j", extra => {
    expect(resolveKey({code: "KeyB", ctrlKey: true, ...extra}, {context: "composer"})).toBeNull();
  });
  it("requires exact modifier sets and respects covered layers", () => {
    expect(matchesKey({kind: "key", code: "KeyB", mod: true}, {code: "KeyB", ctrlKey: true, shiftKey: true})).toBe(false);
    expect(resolveKey({code: "KeyB", ctrlKey: true}, {context: "composer", blocked: true})).toBeNull();
  });
  it("reports Ctrl intersecting Ctrl/Cmd and refuses ambiguous dispatch", () => {
    const overrides: Overrides = {"format.italic": [{kind: "key", code: "KeyB", ctrl: true}]};
    expect(conflicts(overrides)).toEqual([{first: "format.bold", second: "format.italic", contexts: ["composer"]}]);
    expect(resolveKey({code: "KeyB", ctrlKey: true}, {context: "composer"}, overrides)).toBeNull();
    expect(resolveKey({code: "KeyB", metaKey: true}, {context: "composer"}, overrides)?.id).toBe("format.bold");
  });
  it("does not conflict across disjoint contexts and ignores disabled bindings", () => {
    expect(conflicts({"message.reply": [{kind: "key", code: "KeyB", mod: true}]})).toEqual([]);
    expect(conflicts({"format.bold": null, "format.italic": [{kind: "key", code: "KeyB", mod: true}]})).toEqual([]);
  });
  it("fails closed for unavailable actions even after reassignment", () => {
    const overrides: Overrides = {"message.copy": [{kind: "key", code: "KeyC", mod: true}]};
    expect(resolveKey({code: "KeyC", ctrlKey: true}, {context: "message"}, overrides)).toBeNull();
    expect(resolveKey({code: "KeyC", ctrlKey: true}, {context: "message", capabilities: {"message.copy": true}}, overrides)?.id).toBe("message.copy");
    expect(availability(command("message.copy"), {context: "message", capabilities: {"message.copy": true}}, {"message.copy": null})).not.toBeNull();
  });
  it("resets only one group's overrides without mutating the supplied preferences", () => {
    const original: Overrides = {"format.bold": null, "message.copy": null, "future.command": null};
    expect(resetGroup(original, "messages")).toEqual({"message.copy": null, "future.command": null});
    expect(original["format.bold"]).toBeNull();
  });
  it("blocks overrides that collide with existing app, browser, and row actions", () => {
    expect(conflicts({ "format.bold": [{kind: "key", code: "KeyL", ctrl: true, shift: true}] }))
      .toContainEqual({first: "app.lock", second: "format.bold", contexts: ["composer"]});
    expect(conflicts({ "message.reply": [{kind: "mouse", button: 2, clicks: 1, alt: false}] }))
      .toContainEqual({first: "message.reply", second: "reserved.message-context-menu", contexts: ["message", "link"]});
    expect(conflicts({ "format.bold": [{kind: "key", code: "Tab"}] }))
      .toContainEqual({first: "format.bold", second: "reserved.focus-traversal", contexts: ["composer"]});
    expect(conflicts({ "link.copy": [{kind: "mouse", button: 0, clicks: 1, alt: true}] })).toEqual([]);
  });
  it("validates saved overrides and keeps an explicit empty catalog over legacy migration", () => {
    expect(decodeOverrides({})).toEqual({});
    expect(decodeOverrides({"format.bold": null})).toEqual({"format.bold": null});
    expect(decodeOverrides({"format.bold": [{kind: "key", code: "KeyB", alt: "yes"}]})).toBeNull();
    expect(decodeOverrides({"format.bold": [{kind: "key", code: "KeyB"}, {kind: "key", code: "KeyB"}]})).toBeNull();
    expect(decodeOverrides(JSON.parse('{"__proto__":null}'))).toBeNull();
    expect(hydrateOverrides({}, "reply", false)).toEqual({overrides: {}, migrationComplete: true, source: "saved"});
    expect(hydrateOverrides(undefined, "reply", false)?.source).toBe("legacy");
    expect(hydrateOverrides(undefined, "reply", true)).toEqual({overrides: {}, migrationComplete: true, source: "empty"});
    expect(hydrateOverrides({"format.bold": null}, "reply", false)?.overrides).toEqual({"format.bold": null});
    expect(hydrateOverrides({"format.bold": [{kind: "key", code: "KeyB", extra: true}]}, "reply", false)).toBeNull();
  });
});

