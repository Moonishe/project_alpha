import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWorkerScript,
  PluginSandboxHost,
  setForceProductionNoWorkerForTests,
  PLUGIN_WIRE_MAX_BYTES,
  type ActiveSandboxPlugin,
} from "../sandbox";
import { scanPluginSource } from "../scanner";

function makePlugin(source: string): ActiveSandboxPlugin {
  return {
    id: "runtime-escape-test",
    source,
    grantedPermissions: ["ui"],
    settings: {},
  };
}

function runWorkerScript(source: string): Promise<{ ok: boolean; error?: string; result?: unknown }> {
  return new Promise((resolve) => {
    let messageHandler: ((ev: { data: unknown }) => void) | null = null;
    const sandboxGlobal: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      postMessage(msg: { reqId?: number; ok?: boolean; error?: string; result?: unknown }) {
        if (msg?.reqId === 1) {
          resolve({
            ok: Boolean(msg.ok),
            error: msg.error,
            result: msg.result,
          });
        }
      },
      addEventListener(name: string, fn: (ev: { data: unknown }) => void) {
        if (name === "message") messageHandler = fn;
      },
    };
    sandboxGlobal.self = sandboxGlobal;
    sandboxGlobal.globalThis = sandboxGlobal;
    const ctx = vm.createContext(sandboxGlobal);
    const script = buildWorkerScript(makePlugin(source));
    try {
      vm.runInContext(script, ctx, { timeout: 1000 });
      (messageHandler as ((ev: { data: unknown }) => void) | null)?.({
        data: {
          reqId: 1,
          type: "sync",
          plugin: { grantedPermissions: ["ui"], settings: {} },
        },
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

function runWorkerHook(source: string): Promise<{
  ok: boolean;
  error?: string;
  result?: unknown;
  context?: Record<string, unknown>;
}> {
  return new Promise((resolve) => {
    let messageHandler: ((ev: { data: unknown }) => void) | null = null;
    const sandboxGlobal: Record<string, unknown> = {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      queueMicrotask,
      postMessage(msg: { reqId?: number; started?: boolean; ok?: boolean; error?: string; result?: unknown }) {
        if (msg?.reqId === 2 && !msg.started) {
          resolve({ ok: Boolean(msg.ok), error: msg.error, result: msg.result, context: sandboxGlobal });
        }
      },
      addEventListener(name: string, fn: (ev: { data: unknown }) => void) {
        if (name === "message") messageHandler = fn;
      },
    };
    sandboxGlobal.self = sandboxGlobal;
    sandboxGlobal.globalThis = sandboxGlobal;
    const ctx = vm.createContext(sandboxGlobal);
    try {
      vm.runInContext(buildWorkerScript(makePlugin(source)), ctx, { timeout: 1000 });
      const dispatch = messageHandler as ((ev: { data: unknown }) => void) | null;
      dispatch?.({ data: { reqId: 1, type: "sync", plugin: { grantedPermissions: ["ui"], settings: {} } } });
      dispatch?.({
        data: {
          reqId: 2,
          type: "call",
          method: "onSendMessage",
          args: [{ text: "ok" }],
        },
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

afterEach(() => {
  setForceProductionNoWorkerForTests(false);
});

describe("plugin sandbox runtime lockdown (P2 #8)", () => {
  it.each([
    ["direct eval", 'eval("1+1"); return {};'],
    ["Function()", 'Function("return 1")(); return {};'],
    ["arrow constructor", '(() => {}).constructor("return 1")(); return {};'],
    ["async constructor", '(async () => {}).constructor("return 1")(); return {};'],
    ["generator constructor", '(function* () {}).constructor("return 1")(); return {};'],
    ["async generator constructor", '(async function* () {}).constructor("return 1")(); return {};'],
    ["array map constructor", '[].map.constructor("return 1")(); return {};'],
    ["computed globalThis eval", 'const e = globalThis["ev" + "al"]; e("1+1"); return {};'],
    ["computed self Function", 'const F = self["Func" + "tion"]; new F("return 1")(); return {};'],
    ["WebAssembly", 'new WebAssembly.Module(new Uint8Array()); return {};'],
  ])("blocks %s inside generated worker script", async (_label, source) => {
    const res = await runWorkerScript(source);
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it("blocks import(), comment-evaded import(), computed global access, and .constructor() in scanner", () => {
    for (const source of [
      'import("./evil.js");',
      'import/*comment*/("./evil.js");',
      'const e = globalThis["ev" + "al"];',
      '(() => {}).constructor("return 1")();',
    ]) {
      const scan = scanPluginSource(source, { level: "maximum" });
      expect(scan.valid).toBe(false);
      expect(scan.risk).toBe("high");
      expect(scan.findings.length).toBeGreaterThan(0);
    }
  });

  it("blocks oversized hook results before posting them across the worker boundary", async () => {
    const source =
      `return { onSendMessage() { return { action: "default", text: "x".repeat(${PLUGIN_WIRE_MAX_BYTES}) }; } };`;
    const response = await runWorkerHook(source);
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/safe payload limit/i);
    expect(response.result).toBeUndefined();
  });

  it("cancels hook-created timers when the hook completes", async () => {
    const response = await runWorkerHook(
      `return { onSendMessage() {
        setTimeout(() => { globalThis.__lateTimerRan = true; }, 0);
        setInterval(() => { globalThis.__lateIntervalRan = true; }, 1);
        return { action: "default" };
      } };`,
    );
    expect(response.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(response.context?.__lateTimerRan).toBeUndefined();
    expect(response.context?.__lateIntervalRan).toBeUndefined();
  });

  it("limits active timers created by one hook", async () => {
    const response = await runWorkerHook(
      `return { onSendMessage() {
        for (let i = 0; i < 65; i += 1) setTimeout(() => {}, 60_000);
        return { action: "default" };
      } };`,
    );
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/active-timer limit/i);
  });

  it("fails closed in production mode when Worker is unavailable", async () => {
    const prevWorker = globalThis.Worker;
    // @ts-expect-error simulating missing Web Worker API in production
    globalThis.Worker = undefined;
    setForceProductionNoWorkerForTests(true);
    const sandbox = new PluginSandboxHost();
    try {
      const res = await sandbox.syncPlugins([makePlugin("return {};")]);
      expect(res.menus).toEqual([]);
      expect(res.errors).toEqual([
        { id: "runtime-escape-test", error: "Песочница Web Worker недоступна" },
      ]);
    } finally {
      sandbox.dispose();
      globalThis.Worker = prevWorker;
    }
  });
});
