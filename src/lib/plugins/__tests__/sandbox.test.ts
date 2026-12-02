import { describe, expect, it } from "vitest";
import { buildWorkerScript, PluginSandboxHost } from "../sandbox";

describe("PluginSandboxHost & isolated worker script", () => {
  it("builds a CSP-safe isolated worker script locking self and prototype globals", () => {
    const script = buildWorkerScript({
      id: "demo-plugin",
      source: `return { onSendMessage(c) { return { action: "default" }; } };`,
      grantedPermissions: ["ui", "messages.send"],
      settings: {},
    });

    expect(script).not.toMatch(/\beval\s*\(/);
    expect(script).not.toMatch(/\bnew\s+Function\b/);
    expect(script).toContain("Object.getPrototypeOf");
    expect(script).toContain('"WebTransport"');
    expect(script).toContain('"fetch"');
    expect(script).toContain('"postMessage"');
    expect(script).toContain('"onmessage"');
    expect(script).toContain('"demo-plugin"');
  });

  it("keeps zero workers when empty and disposes cleanly", async () => {
    const host = new PluginSandboxHost();
    const res = await host.syncPlugins([]);
    expect(res).toEqual({ menus: [], errors: [] });
    expect(host.isWorkerAlive).toBe(false);
    host.dispose();
  });
});
