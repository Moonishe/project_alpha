import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test-setup/tauri")).tauriCoreMock());

import { mountChat, settle } from "../../test-setup/chat";
import { makeMessage, makePeer } from "../../test-setup/fixtures";
import { resetTauriMock } from "../../test-setup/tauri";
import { settings } from "../../settings.svelte";
import { pluginEngine } from "../engine.svelte";
import { PluginSandboxHost } from "../sandbox";

const incoming = `// @id live-filter
// @permissions messages.read, filters
return {
  onIncomingMessage(ctx) {
    if (!ctx.outgoing && ctx.text.startsWith("live")) return { hide: true, reason: "Фильтр входящих" };
  },
};`;
const row = (id: number) => document.querySelector<HTMLElement>(`[data-row-key="${id}"]`)!;
const hidden = (id: number) => row(id).querySelector<HTMLButtonElement>("button.ad-hidden-pill");
const excludeGroups = settings.filterExcludeGroups;

beforeEach(async () => {
  resetTauriMock();
  pluginEngine.reset();
  settings.filterExcludeGroups = false;
  await pluginEngine.init();
  await pluginEngine.installFromSource(incoming, ["ui", "messages.read", "filters"]);
});
afterEach(() => {
  settings.filterExcludeGroups = excludeGroups;
  vi.restoreAllMocks();
  pluginEngine.reset();
});

describe("incoming plugin filters in Chat", () => {
  it("reuses hook membership across messages and reloads it when permissions or source change", async () => {
    await pluginEngine.installFromSource(incoming.replace("live-filter", "no-listener").replace("onIncomingMessage", "onNotification"), ["ui", "messages.read", "filters"]);
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook").mockResolvedValue(null);
    const message = { peerId: 12, slot: "1", chatKind: "group" as const, text: "ok", messageId: 1, senderName: "Ada", outgoing: false };
    expect(pluginEngine.hasIncomingHooks).toBe(true);
    const test = RegExp.prototype.test;
    let rescans = 0;
    const scan = vi.spyOn(RegExp.prototype, "test").mockImplementation(function (this: RegExp, input) {
      if (this.source === "\\bonIncomingMessage\\b") rescans++;
      return test.call(this, input);
    });
    try {
      for (let i = 0; i < 25; i++) await pluginEngine.runIncomingMessage({ ...message, messageId: i });
    } finally {
      scan.mockRestore();
    }
    expect(call).toHaveBeenCalledTimes(25);
    expect(pluginEngine.stats["live-filter"].calls).toBe(25);
    expect(rescans).toBe(0);
    await pluginEngine.setPermission("live-filter", "messages.read", false);
    expect(pluginEngine.hasIncomingHooks).toBe(false);
    await pluginEngine.runIncomingMessage(message);
    expect(call).toHaveBeenCalledTimes(25);
    await pluginEngine.setPermission("live-filter", "messages.read", true);
    expect(pluginEngine.hasIncomingHooks).toBe(true);
    pluginEngine.plugins.find(p => p.id === "live-filter")!.source = incoming.replace("onIncomingMessage", "onNotification");
    expect(pluginEngine.hasIncomingHooks).toBe(false);
  });

  it("hides only live matches and allows showing the original without changing history", async () => {
    const { component } = mountChat({ dialog: { kind: "group" }, cached: [makeMessage(1, { text: "live cached" })] });
    await settle();
    for (const message of [makeMessage(2, { text: "live matched" }), makeMessage(3, { text: "keep" }),
      makeMessage(4, { text: "live outgoing", outgoing: true })]) {
      component.receive({ type: "message", peer: makePeer(), message });
    }
    await settle();
    expect(row(1).textContent).toContain("live cached");
    expect(row(3).textContent).toContain("keep");
    expect(row(4).textContent).toContain("live outgoing");
    expect(hidden(2)?.textContent).toContain("Фильтр входящих");
    expect(row(2).textContent).not.toContain("live matched");
    hidden(2)!.click();
    await settle();
    expect(row(2).textContent).toContain("live matched");
    expect(pluginEngine.stats["live-filter"].calls).toBe(3);
  });

  it("honors filter exclusions, revocation and edited text without hiding another chat's rows", async () => {
    const { component } = mountChat({ dialog: { kind: "group" } });
    await settle();
    const message = makeMessage(5, { text: "live before edit" });
    component.receive({ type: "message", peer: makePeer(), message });
    component.receive({ type: "message", peer: makePeer(), message: makeMessage(6, { text: "live second" }) });
    await settle();
    expect(hidden(5)).not.toBeNull();
    expect(pluginEngine.getRenderDecoration({ ...message, peerId: 123 }, "group")?.hidden).toBeFalsy();
    settings.filterExcludeGroups = true;
    await settle();
    expect(hidden(5)).toBeNull();
    settings.filterExcludeGroups = false;
    component.receive({ type: "edited", message: { ...message, text: "keep after edit", edited: true } });
    await settle();
    expect(row(5).textContent).toContain("keep after edit");
    expect(hidden(6)).not.toBeNull();
    await pluginEngine.setPermission("live-filter", "filters", false);
    await settle();
    expect(row(6).textContent).toContain("live second");
    component.receive({ type: "message", peer: makePeer(), message: makeMessage(7, { text: "live third" }) });
    await settle();
    expect(hidden(7)).toBeNull();
  });

  it("keeps badges after a late incoming decision and discards it on reset", async () => {
    await pluginEngine.installFromSource(`// @id always-badge
// @permissions messages.read, render
return { onRenderMessage() { return { badges: [{ label: "Метка" }] }; } };`, ["ui", "messages.read", "render"]);
    const { component } = mountChat({ dialog: { kind: "group" } });
    await settle();
    let finish!: (value: unknown) => void;
    vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const message = makeMessage(8, { text: "live late" });
    component.receive({ type: "message", peer: makePeer(), message });
    await settle();
    expect(row(8).textContent).toContain("Метка");
    finish({ hide: true });
    await settle();
    expect(hidden(8)?.textContent).toContain("Скрыто плагином");
    hidden(8)!.click();
    await settle();
    expect(row(8).textContent).toContain("Метка");
    pluginEngine.reset();
    expect(pluginEngine.getRenderDecoration(message, "group")).toBeNull();
  });
});
