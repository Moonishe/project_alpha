import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { pluginEngine } from "../engine.svelte";
import { registerPluginDlpHandler } from "../dlp";
import { resetTauriMock } from "../../test-setup/tauri";

const menuSource = `// @id contextual-menus
// @name Contextual menus
// @permissions menus, ui, messages.read, messages.send
sdk.registerMenu({ id: "hello", location: "message", label: "Message",
  when: { chatKinds: ["group", "channel"], kinds: ["text", "photo"], hasText: true, outgoing: false } });
sdk.registerMenu({ id: "hello", location: "chat_header", label: "Header", when: { chatKinds: ["user"] } });
sdk.registerMenu({ id: "hello", location: "drawer", label: "Drawer" });
sdk.registerMenu({ id: "hello", location: "drawer", label: "Duplicate" });
sdk.registerMenu({ id: "broken", label: "Broken", when: { hasText: "no" } });
sdk.registerMenu({ id: "bad-header", location: "chat_header", label: "Wrong scope", when: { hasText: true } });
sdk.registerMenu({ id: "legacy", label: "Legacy" });
sdk.registerMenu({ id: "empty", label: "Clear" });
return {
  onMenuAction(id, ctx) {
    if (id === "empty") return { insertDraft: "" };
    return { toast: [sdk.apiVersion, ctx.location, ctx.text, ctx.senderName, ctx.kind, ctx.outgoing].join("|") };
  },
};

`;

const message = {
  location: "message" as const, peerId: 10, messageId: 11, chatKind: "group" as const,
  kind: "photo", outgoing: false, text: "Caption", senderName: "Alice",
};

describe("conditional plugin menus", () => {
  beforeEach(async () => {
    resetTauriMock();
    pluginEngine.reset();
    await pluginEngine.init();
  });
  afterEach(() => {
    registerPluginDlpHandler(null);
    pluginEngine.reset();
  });

  it("filters locally and scopes duplicate IDs per menu location", async () => {
    await pluginEngine.installFromSource(menuSource, ["menus", "ui", "messages.read", "messages.send"]);
    const context = { ...message, hasText: true };
    const labels = (ctx: typeof context) => pluginEngine.getMenuItems("message", ctx).map((m) => m.label);
    expect(labels(context)).toEqual(["Message", "Legacy", "Clear"]);
    for (const patch of [{ outgoing: true }, { hasText: false }, { kind: "voice" }]) {
      expect(labels({ ...context, ...patch })).toEqual(["Legacy", "Clear"]);
    }
    expect(pluginEngine.getMenuItems("chat_header", { chatKind: "group" })).toEqual([]);
    expect(pluginEngine.getMenuItems("chat_header", { chatKind: "user" }).map(m => m.label)).toEqual(["Header"]);
    expect(pluginEngine.getMenuItems("drawer").map(m => m.label)).toEqual(["Drawer"]);
    expect(pluginEngine.stats["contextual-menus"]).toBeUndefined();
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "hello", message))
      .toEqual({ toast: "2|message|Caption|Alice|photo|false" });
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "hello", { ...message, outgoing: true })).toBeNull();
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "gone", message)).toBeNull();
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "hello", { ...message, location: "chat_header", chatKind: "user" }))
      .toEqual({ toast: "2|chat_header||||" });
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "hello", { ...message, location: "drawer" }))
      .toEqual({ toast: "2|drawer||||" });
  });

  it("retains only permitted context and prevents clearing the draft without send access", async () => {
    await pluginEngine.installFromSource(menuSource, ["menus"]);
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "hello", message))
      .toEqual({ toast: "2|message||||" });
    expect((await pluginEngine.invokeMenuItem("contextual-menus", "empty", message))?.insertDraft).toBeUndefined();
    await pluginEngine.setGrants("contextual-menus", ["menus", "messages.send"]);
    expect((await pluginEngine.invokeMenuItem("contextual-menus", "empty", message))?.insertDraft).toBe("");
    await pluginEngine.setGrants("contextual-menus", ["ui"]);
    expect(pluginEngine.getMenuItems("drawer")).toEqual([]);
    expect(await pluginEngine.invokeMenuItem("contextual-menus", "legacy", message)).toBeNull();
  });

  it("copies one line in the client without adding read access to text-tools", async () => {
    await pluginEngine.toggle("text-tools", true);
    await pluginEngine.toggle("msg-stats", true);
    const textTools = pluginEngine.plugins.find((p) => p.id === "text-tools")!;
    expect(textTools.grantedPermissions).not.toContain("messages.read");
    expect(pluginEngine.getMenuItems("message", { chatKind: "user", hasText: false })).toEqual([]);
    expect(await pluginEngine.invokeMenuItem("text-tools", "copy-plain", { ...message, text: "  a   b\n\tc  " }))
      .toEqual({ copyText: "a b c" });
    expect(await pluginEngine.invokeMenuItem("text-tools", "copy-plain", { ...message, text: "  " })).toBeNull();
    expect((await pluginEngine.invokeMenuItem("text-tools", "help", { location: "chat_header", chatKind: "user" }))?.toast)
      .toContain(".shrug");
    await pluginEngine.setGrants("msg-stats", ["menus", "ui"]);
    expect(pluginEngine.getMenuItems("message", { chatKind: "user", hasText: true }).map(m => m.id)).toEqual(["copy-plain"]);
    await pluginEngine.setGrants("text-tools", ["menus"]);
    expect(pluginEngine.getMenuItems("message", { chatKind: "user", hasText: true })).toEqual([]);
  });
});
