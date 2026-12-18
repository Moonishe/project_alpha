import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { resetTauriMock } from "../../test-setup/tauri";
import { pluginEngine } from "../engine.svelte";
import { PluginSandboxHost } from "../sandbox";

const source = `// @id settings-demo
// @name Settings demo
// @permissions ui, storage, messages.read, messages.send
return {
  createSettings() {
    return [
      null,
      { type: "header", text: "Example" },
      { type: "select", text: "Broken", key: "no-options" },
      { type: "select", text: "Mode", key: "mode", options: [
        { value: "abc", label: "First" }, { value: "abc", label: "Duplicate" }, null,
      ] },
      { type: "switch", key: "mode", text: "Duplicate" },
      { type: "switch", key: "", text: "Missing key" },
      { type: "slider", key: "size", text: "Size", min: 0, max: 4, default: 11, step: -1 },
      { type: "slider", key: "bad", text: "Wrong bounds", min: 11, max: 0 },
      { type: "textarea", key: "sample", text: "Sample", rows: 10000 },
      { type: "button", text: "Run", id: "run" },
    ];
  },
  onSettingButton() { return { toast: "Copied", copyText: "demo" }; },
};`;

describe("plugin settings lifecycle", () => {
  beforeEach(async () => {
    resetTauriMock();
    pluginEngine.reset();
    await pluginEngine.init();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    pluginEngine.reset();
  });

  it.each([true, false])("ignores malformed settings and invalid choices (enabled=%s)", async (enabled) => {
    await pluginEngine.installFromSource(source, undefined, enabled);
    const schema = await pluginEngine.getPluginSettingsSchema("settings-demo");
    expect(schema).toEqual([
      { type: "header", text: "Example" },
      { type: "select", text: "Mode", key: "mode", options: [{ value: "abc", label: "First" }] },
      { type: "slider", text: "Size", key: "size", min: 0, max: 4, default: 4 },
      { type: "textarea", key: "sample", text: "Sample", rows: 20 },
      { type: "button", text: "Run", id: "run" },
    ]);
  });

  it("discards a retired inspector and drops its schema on account reset", async () => {
    await pluginEngine.installFromSource(source, undefined, false);
    let finish!: (result: unknown) => void;
    const call = vi.spyOn(PluginSandboxHost.prototype, "callHook")
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const dispose = vi.spyOn(PluginSandboxHost.prototype, "dispose");
    const pending = pluginEngine.getPluginSettingsSchema("settings-demo");
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    pluginEngine.reset();
    const disposedAtReset = dispose.mock.calls.length;
    finish([{ type: "header", text: "Stale settings" }]);
    expect(await pending).toEqual([]);
    expect(disposedAtReset).toBe(2);
  });

  it("distinguishes empty settings schemas from createSettings and inspector startup errors (R29-2)", async () => {
    await pluginEngine.installFromSource(
      "// @id empty-settings\n// @name Empty\n// @permissions ui\nreturn {};",
      ["ui"],
      false,
    );
    const emptyRes = await pluginEngine.loadPluginSettingsSchema("empty-settings");
    expect(emptyRes).toEqual({ ok: true, items: [] });

    await pluginEngine.installFromSource(
      '// @id throwing-settings\n// @name Broken Settings\n// @permissions ui\nreturn { createSettings() { throw new Error("settings boom"); } };',
      ["ui"],
      false,
    );
    const failRes = await pluginEngine.loadPluginSettingsSchema("throwing-settings");
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.error).toContain("settings boom");
    }
  });
});
