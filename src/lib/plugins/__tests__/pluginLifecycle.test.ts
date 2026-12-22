import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { api, type PluginRecord, type PluginRegistrySnapshot } from "../../ipc";
import badgeExample from "../../../../docs/plugins/length-badge.js?raw";
import { makeMessage } from "../../test-setup/fixtures";
import { deferredInvoke, resetTauriMock, stubCommand, tauriCalls } from "../../test-setup/tauri";
import { pluginEngine } from "../engine.svelte";
import { PluginSandboxHost } from "../sandbox";
import type { PluginPermission } from "../types";

const source = (id: string) => `// @id ${id}
// @name ${id}
// @permissions ui, messages.read, messages.send, menus, render
sdk.registerMenu({ id: "item", label: "Item" });
return {
  onNotification() { return { title: "Old title" }; },
  onSendMessage() { return { action: "modify", text: "Old text" }; },
  onComposerChange() { return { setDraft: "Old draft" }; },
  onMenuAction() { return { toast: "Old toast" }; },
  onRenderMessage(ctx) { return { badges: [{ label: [ctx.kind, ctx.senderName, ctx.outgoing].join("/") }] }; },
};`;
const fullGrants: PluginPermission[] = ["ui", "messages.read", "messages.send", "menus", "render"];
const installSource = (id: string) => pluginEngine.installFromSource(source(id), fullGrants);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const ctx = { peerId: 12, slot: "1", chatKind: "group" as const, text: "One" };

beforeEach(() => {
  resetTauriMock();
  pluginEngine.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
  pluginEngine.reset();
});

describe("plugin lifecycle across account and permission changes", () => {
  it("lets the new registry start before a slow snapshot from the previous slot returns", async () => {
    const stale = deferred<PluginRegistrySnapshot>();
    const list = vi.spyOn(api, "pluginsList").mockReturnValueOnce(stale.promise);
    const oldInit = pluginEngine.init();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    pluginEngine.reset();
    const newInit = pluginEngine.init();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ready = pluginEngine.initialized;
    stale.resolve({ safeMode: true, plugins: [] });
    await Promise.all([oldInit, newInit]);
    expect(ready).toBe(true);
    expect(pluginEngine.safeMode).toBe(false);
  });

  it("drops earlier edits in a multi-hook chain and never forwards the old text to a new worker", async () => {
    await pluginEngine.init();
    for (const id of ["a-first", "b-slow", "c-last"]) await installSource(id);
    const slow = deferred<null>();
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook")
      .mockResolvedValueOnce({ action: "modify", text: "Old text" })
      .mockReturnValueOnce(slow.promise);
    const send = pluginEngine.runSendMessage(ctx);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    pluginEngine.reset();
    await pluginEngine.init();
    slow.resolve(null);
    expect(await send).toEqual({ action: "default" });
    expect(call).toHaveBeenCalledTimes(2);
    expect(pluginEngine.stats).toEqual({});
  });

  it("ignores errors from retired hooks after a slot change", async () => {
    await pluginEngine.init();
    await installSource("old-hook");
    const delayed = deferred<null>();
    vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValueOnce(delayed.promise);
    const strike = vi.spyOn(api, "pluginsRecordStrike");
    const pending = pluginEngine.runComposerChange({ ...ctx, draft: "abc" });
    pluginEngine.reset();
    await pluginEngine.init();
    delayed.reject(new Error("old hook failed"));
    expect(await pending).toEqual({});
    expect(strike).not.toHaveBeenCalled();
    expect(pluginEngine.stats).toEqual({});
    expect(pluginEngine.logs).toEqual([]);
  });

  it("does not let stale grant-failure reconciliation unload a later same-ID install", async () => {
    await pluginEngine.init();
    const sourceFor = (text: string) => `// @id same-id-grant-race
// @name Same ID grant race
// @permissions ui, messages.send
return { onSendMessage() { return { action: "modify", text: ${JSON.stringify(text)} }; } };`;
    const original = sourceFor("original");
    const failedUpdate = sourceFor("failed update");
    const laterUpdate = sourceFor("later successful update");
    await pluginEngine.installFromSource(original, ["ui", "messages.send"], true);

    // Hold A's grant command and then its cleanup registry read, so B can
    // successfully replace the same ID while A's outer catch is still pending.
    const failedGrant = deferredInvoke<PluginRecord>("plugins_set_grants", { callIndex: 1 });
    const staleRegistryRead = deferredInvoke<PluginRegistrySnapshot>("plugins_list", { callIndex: 1 });
    stubCommand("plugins_toggle", () => {
      throw new Error("backend disable failed");
    });
    const installA = pluginEngine.installFromSource(failedUpdate, ["ui", "messages.send"], true);
    await vi.waitFor(() => {
      expect(tauriCalls().filter((call) => call.command === "plugins_set_grants")).toHaveLength(2);
    });

    failedGrant.reject(new Error("grant persistence failed"));
    await vi.waitFor(() => {
      expect(tauriCalls().filter((call) => call.command === "plugins_list")).toHaveLength(2);
    });

    const installedB = await pluginEngine.installFromSource(laterUpdate, ["ui", "messages.send"], true);
    expect(installedB.source).toBe(laterUpdate);
    expect(installedB.enabled).toBe(true);
    expect(pluginEngine.hasSendHooks).toBe(true);

    // A stale empty registry snapshot would otherwise fall back to the current
    // in-memory record and disable B. The generation guard must discard it.
    staleRegistryRead.resolve({ safeMode: false, plugins: [] });
    await expect(installA).rejects.toThrow("grant persistence failed");
    expect(pluginEngine.plugins.find((plugin) => plugin.id === "same-id-grant-race")).toMatchObject({
      source: laterUpdate,
      enabled: true,
      grantedPermissions: ["ui", "messages.send"],
    });
    expect(pluginEngine.hasSendHooks).toBe(true);
  });

  it("keeps a failed grant cleanup when a later same-ID install fails before committing", async () => {
    await pluginEngine.init();
    const sourceFor = (text: string) => `// @id same-id-failed-queue-race
// @name Same ID failed queue race
// @permissions ui, messages.send
return { onSendMessage() { return { action: "modify", text: ${JSON.stringify(text)} }; } };`;
    await pluginEngine.installFromSource(sourceFor("original"), ["ui", "messages.send"], true);

    const failedGrant = deferredInvoke<PluginRecord>("plugins_set_grants", { callIndex: 1 });
    const staleRegistryRead = deferredInvoke<PluginRegistrySnapshot>("plugins_list", { callIndex: 1 });
    const laterInstall = deferredInvoke<PluginRecord>("plugins_install", { callIndex: 2 });
    stubCommand("plugins_toggle", () => {
      throw new Error("backend disable failed");
    });

    const installA = pluginEngine.installFromSource(sourceFor("failed grant"), ["ui", "messages.send"], true);
    await vi.waitFor(() => {
      expect(tauriCalls().filter((call) => call.command === "plugins_set_grants")).toHaveLength(2);
    });
    failedGrant.reject(new Error("grant persistence failed"));
    await vi.waitFor(() => {
      expect(tauriCalls().filter((call) => call.command === "plugins_list")).toHaveLength(2);
    });

    const installB = pluginEngine.installFromSource(sourceFor("never committed"), ["ui", "messages.send"], true);
    await vi.waitFor(() => {
      expect(tauriCalls().filter((call) => call.command === "plugins_install")).toHaveLength(3);
    });
    laterInstall.reject(new Error("install failed before commit"));
    await expect(installB).rejects.toThrow("install failed before commit");

    // Read the backend record written by A after the deferred route has been
    // consumed. It is still enabled because the attempted backend disable failed.
    const staleSnapshot = await api.pluginsList();
    expect(staleSnapshot.plugins.find((plugin) => plugin.id === "same-id-failed-queue-race")).toMatchObject({
      source: sourceFor("failed grant"),
      enabled: true,
      grantedPermissions: [],
    });
    staleRegistryRead.resolve(staleSnapshot);

    await expect(installA).rejects.toThrow("grant persistence failed");
    expect(pluginEngine.plugins.find((plugin) => plugin.id === "same-id-failed-queue-race")).toMatchObject({
      enabled: false,
      grantedPermissions: [],
    });
    expect(pluginEngine.hasSendHooks).toBe(false);
  });

  it("drops a late menu response before recording any activity in the next slot", async () => {
    await pluginEngine.init();
    await installSource("menu-hook");
    const delayed = deferred<{ toast: string }>();
    vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValueOnce(delayed.promise);
    const action = pluginEngine.invokeMenuItem("menu-hook", "item", { ...ctx, messageId: 1 });
    pluginEngine.reset();
    delayed.resolve({ toast: "old" });
    expect(await action).toBeNull();
    expect(pluginEngine.stats).toEqual({});
    expect(pluginEngine.getActivity("menu-hook")).toEqual([]);
  });

  it("keeps a committed backup in sync when another plugin changes during import", async () => {
    await pluginEngine.init();
    await installSource("pre-import");
    const delayed = deferred<null>();
    const original = api.pluginsImportBackup;
    const apply = vi.spyOn(api, "pluginsImportBackup").mockImplementationOnce(async (raw) => {
      await delayed.promise;
      return original(raw);
    });
    const pending = pluginEngine.importBackup(JSON.stringify({ schemaVersion: 1, plugins: [], safeMode: true }));
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    await pluginEngine.toggle("pre-import", false);
    delayed.resolve(null);
    await pending;
    expect(pluginEngine.safeMode).toBe(true);
    expect(pluginEngine.plugins.some((p) => p.id === "pre-import")).toBe(false);
  });
});

describe("plugin startup", () => {
  const broken = (id: string) => `// @id ${id}
// @name ${id}
// @permissions ui
throw new Error("bad startup");`;

  it("awaits a single retry and returns the disabled record after a failed install or toggle", async () => {
    const strikes = vi.spyOn(api, "pluginsRecordStrike");
    await pluginEngine.init();
    const failed = { enabled: false, crashStrikes: 2, lastError: "bad startup" };
    expect(await pluginEngine.installFromSource(broken("bad-start"))).toMatchObject(failed);
    expect(pluginEngine.plugins.find((p) => p.id === "bad-start")).toMatchObject(failed);
    expect(strikes).toHaveBeenCalledTimes(2);
    expect(await pluginEngine.toggle("bad-start", true)).toMatchObject(failed);
    expect(strikes).toHaveBeenCalledTimes(4);
    expect(pluginEngine.activeCount).toBe(0);
  });

  it("retries a batch once, preserves healthy menus and handles a temporary startup failure", async () => {
    await pluginEngine.init();
    for (const id of ["bad-one", "bad-two"]) await pluginEngine.installFromSource(broken(id));
    await installSource("startup-ok");
    // Safe Mode is a grant gate; these already-consented plugins are being
    // disabled/re-enabled to exercise batch startup recovery.
    await pluginEngine.setSafeMode(true);
    const sync = vi.spyOn(PluginSandboxHost.prototype, "syncPlugins");
    sync.mockResolvedValueOnce({
      menus: [],
      errors: ["bad-one", "bad-two", "startup-ok"].map((id) => ({ id, error: "load" })),
    });
    await pluginEngine.setSafeMode(false);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(pluginEngine.activeCount).toBe(1);
    for (const id of ["bad-one", "bad-two"]) {
      expect(pluginEngine.plugins.find((p) => p.id === id)).toMatchObject({ enabled: false, crashStrikes: 2 });
    }
    expect(pluginEngine.plugins.find((p) => p.id === "startup-ok")).toMatchObject({ enabled: true, crashStrikes: 1 });
    expect(pluginEngine.getMenuItems("message").map((m) => m.pluginId)).toEqual(["startup-ok"]);
  });

  it("waits for a newer registry sync to finish loading before reporting installation status", async () => {
    await pluginEngine.init();
    const first = deferred<{ menus: []; errors: [] }>();
    const sync = vi.spyOn(PluginSandboxHost.prototype, "syncPlugins").mockReturnValueOnce(first.promise);
    const installing = pluginEngine.installFromSource(broken("bad-install"));
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    const sibling = installSource("healthy-sibling");
    await vi.waitFor(() => expect(pluginEngine.plugins.some((p) => p.id === "healthy-sibling")).toBe(true));
    first.resolve({ menus: [], errors: [] });
    await expect(installing).resolves.toMatchObject({ enabled: false, crashStrikes: 2 });
    await expect(sibling).resolves.toMatchObject({ enabled: true, crashStrikes: 0 });
    expect(pluginEngine.getMenuItems("message").map((m) => m.pluginId)).toEqual(["healthy-sibling"]);
  });

  it("does not transfer a delayed startup failure between accounts", async () => {
    await pluginEngine.init();
    const late = deferred<{ menus: []; errors: { id: string; error: string }[] }>();
    const sync = vi.spyOn(PluginSandboxHost.prototype, "syncPlugins").mockReturnValueOnce(late.promise);
    const strikes = vi.spyOn(api, "pluginsRecordStrike");
    const installing = pluginEngine.installFromSource(broken("same-id"));
    await vi.waitFor(() => expect(sync).toHaveBeenCalledOnce());
    pluginEngine.reset();
    resetTauriMock();
    await pluginEngine.init();
    await installSource("same-id");
    late.resolve({ menus: [], errors: [{ id: "same-id", error: "old account" }] });
    await expect(installing).rejects.toThrow(/сброшено/);
    expect(strikes).not.toHaveBeenCalled();
    expect(pluginEngine.plugins.find((p) => p.id === "same-id")).toMatchObject({ enabled: true, crashStrikes: 0 });
  });

  it("keeps a dependent plugin off if an auto-enabled dependency cannot start", async () => {
    await pluginEngine.init();
    await pluginEngine.installFromSource(broken("bad-dep"), ["ui"], false);
    await pluginEngine.installFromSource("// @requires bad-dep\n" + source("dependent"), ["ui"], false);
    await expect(pluginEngine.toggle("dependent", true, { enableDependencies: true })).rejects.toThrow(/bad-dep/);
    expect(pluginEngine.activeCount).toBe(0);
  });
});

it("runs the documented badge example and refreshes its threshold and permissions", async () => {
  await pluginEngine.init();
  const { id } = await pluginEngine.installFromSource(badgeExample, ["ui", "messages.read", "render"]);
  const msg = makeMessage(12, { text: "a".repeat(500), outgoing: false, kind: "text" });
  const decoration = () => pluginEngine.getRenderDecoration(msg, "user");
  await vi.waitFor(() => expect(decoration()?.badges).toEqual([{ label: "Длинный текст", tone: "muted" }]));
  await pluginEngine.setSetting(id, "threshold", 600);
  await vi.waitFor(() => expect(decoration()).not.toBeNull());
  expect(decoration()?.badges).toBeUndefined();
  await pluginEngine.setPermission(id, "messages.read", false);
  expect(pluginEngine.hasRenderHooks).toBe(false);
  expect(decoration()).toBeNull();
});

describe("plugin history rendering", () => {
  beforeEach(async () => {
    await pluginEngine.init();
    await installSource("render-history");
  });

  it("recomputes decorations for new senders, content kinds and message directions", async () => {
    const msg = makeMessage(10, { text: "Hello", senderName: "A", outgoing: false, kind: "text" });
    for (const [record, label] of [
      [msg, "text/A/false"],
      [{ ...msg, senderName: "B" }, "text/B/false"],
      [{ ...msg, kind: "photo" }, "photo/A/false"],
      [{ ...msg, outgoing: true }, "text/A/true"],
    ] as const) {
      expect(pluginEngine.getRenderDecoration(record, "group")).toBeNull();
      await vi.waitFor(() => expect(pluginEngine.getRenderDecoration(record, "group")?.badges?.[0].label).toBe(label), { interval: 2 });
    }
  });

  it("processes the viewport before overscan, including rows that become visible while waiting", async () => {
    const messages = [1, 2, 3, 4, 5].map((id) => makeMessage(id, { text: "text" }));
    const delayed = deferred<null>();
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValue(delayed.promise);
    for (const msg of messages) pluginEngine.getRenderDecoration(msg, "group", msg.id === 3);
    pluginEngine.getRenderDecoration(messages[3], "group", true);
    delayed.resolve(null);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(messages.length));
    const ids = call.mock.calls.map((args) => (args[2] as { messageId: number }).messageId);
    expect(ids).toEqual([3, 4, 1, 2, 5]);
  });

  it("drops the queued history and late computation on reset", async () => {
    const delayed = deferred<null>();
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValue(delayed.promise);
    for (let i = 0; i < 60; i++) pluginEngine.getRenderDecoration(makeMessage(i), "group");
    pluginEngine.reset();
    delayed.resolve(null);
    await pluginEngine.init();
    expect(call).toHaveBeenCalledOnce();
    expect(pluginEngine.stats).toEqual({});
  });

  it("bounds pending sandbox calls when mounting a long history and reuses completed results", async () => {
    const messages = Array.from({ length: 120 }, (_, idx) => makeMessage(idx + 1, { text: "Hi" }));
    const delayed = deferred<null>();
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook").mockReturnValue(delayed.promise);
    for (const msg of [...messages, ...messages]) pluginEngine.getRenderDecoration(msg, "group");
    const pending = call.mock.calls.length;
    delayed.resolve(null);
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(messages.length));
    expect(pending).toBe(1);
    for (const msg of messages) expect(pluginEngine.getRenderDecoration(msg, "group")).toBeTruthy();
    expect(call).toHaveBeenCalledTimes(messages.length);
  });
});
