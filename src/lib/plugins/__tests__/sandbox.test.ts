import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkerScript,
  isSandboxDisposedError,
  PLUGIN_WIRE_MAX_BYTES,
  PluginSandboxHost,
} from "../sandbox";

class FakeWorker {
  static instances: FakeWorker[] = [];
  readonly url: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  posted: Array<Record<string, unknown>> = [];
  terminated = false;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWorker.instances.push(this);
  }

  postMessage(data: Record<string, unknown>): void {
    this.posted.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: Record<string, unknown>): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

function installFakeWorkerEnv() {
  FakeWorker.instances = [];
  const prevWorker = (globalThis as Record<string, unknown>).Worker;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;
  let seq = 0;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];

  (globalThis as Record<string, unknown>).Worker = FakeWorker;
  URL.createObjectURL = vi.fn(() => {
    const u = `blob:test-worker-${++seq}`;
    createdUrls.push(u);
    return u;
  });
  URL.revokeObjectURL = vi.fn((u: string) => {
    revokedUrls.push(u);
  });

  return {
    createdUrls,
    revokedUrls,
    restore() {
      if (prevWorker === undefined) {
        delete (globalThis as Record<string, unknown>).Worker;
      } else {
        (globalThis as Record<string, unknown>).Worker = prevWorker;
      }
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    },
  };
}

describe("PluginSandboxHost & isolated worker script", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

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

  it("enforces host-side menu caps (inspect <=64, accept <=32), binds pluginId, and requires menus permission", async () => {
    const env = installFakeWorkerEnv();
    const host = new PluginSandboxHost();
    try {
      const syncPromise = host.syncPlugins([
        {
          id: "menu-plug",
          source: "return {};",
          grantedPermissions: ["ui", "menus"],
          settings: {},
        },
        {
          id: "no-menu-perm",
          source: "return {};",
          grantedPermissions: ["ui"],
          settings: {},
        },
      ]);

      await Promise.resolve();
      expect(FakeWorker.instances).toHaveLength(2);
      const [wMenu, wNoPerm] = FakeWorker.instances;
      const reqMenu = wMenu.posted[0].reqId as number;
      const reqNoPerm = wNoPerm.posted[0].reqId as number;

      // Return 80 menus: first 5 invalid, next 75 valid with spoofed pluginId and oversized fields.
      const noisyMenus = [
        null,
        { id: "", label: "empty-id" },
        { id: "missing-label" },
        { id: "a", label: "" },
        "not-an-object",
        ...Array.from({ length: 75 }, (_, i) => ({
          pluginId: "victim-plugin",
          id: `m-${i}-${"x".repeat(80)}`,
          label: `L-${i}-${"y".repeat(80)}`,
          location: i === 0 ? "drawer" : i === 1 ? "chat_header" : "evil_loc",
          icon: "z".repeat(60),
          danger: i === 0,
        })),
      ];
      wMenu.emitMessage({ reqId: reqMenu, ok: true, result: { menus: noisyMenus, error: null } });
      wNoPerm.emitMessage({
        reqId: reqNoPerm,
        ok: true,
        result: { menus: [{ pluginId: "no-menu-perm", id: "sneaky", label: "Sneaky" }], error: null },
      });

      const res = await syncPromise;
      expect(res.errors).toEqual([]);
      expect(res.menus).toHaveLength(32);
      for (const m of res.menus) {
        expect(m.pluginId).toBe("menu-plug");
        expect(m.id.length).toBeLessThanOrEqual(64);
        expect(m.label.length).toBeLessThanOrEqual(64);
        expect((m.icon ?? "").length).toBeLessThanOrEqual(32);
      }
      expect(res.menus[0].location).toBe("drawer");
      expect(res.menus[1].location).toBe("chat_header");
      expect(res.menus[2].location).toBe("message");
      // Plugin without "menus" grant must have 0 menus accepted.
      expect(res.menus.some((m) => m.pluginId === "no-menu-perm")).toBe(false);

      // Separate check proving the 64-entry inspection cap: 64 invalid entries followed by valid entries -> 0 accepted.
      const capHost = new PluginSandboxHost();
      try {
        const capSync = capHost.syncPlugins([
          { id: "cap-plug", source: "return {};", grantedPermissions: ["ui", "menus"], settings: {} },
        ]);
        await Promise.resolve();
        const wCap = FakeWorker.instances[FakeWorker.instances.length - 1];
        const pastCapMenus = [
          ...Array.from({ length: 64 }, () => null),
          { pluginId: "cap-plug", id: "past-64-a", label: "Past 64 A" },
          { pluginId: "cap-plug", id: "past-64-b", label: "Past 64 B" },
        ];
        wCap.emitMessage({
          reqId: wCap.posted[0].reqId as number,
          ok: true,
          result: { menus: pastCapMenus, error: null },
        });
        const capRes = await capSync;
        expect(capRes.menus).toEqual([]);
      } finally {
        capHost.dispose();
      }
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("rejects oversized and excessively nested host-to-worker payloads before cloning", async () => {
    const env = installFakeWorkerEnv();
    const host = new PluginSandboxHost();
    try {
      const syncPromise = host.syncPlugins([
        { id: "wire-cap", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      const worker = FakeWorker.instances[0];
      worker.emitMessage({
        reqId: worker.posted[0].reqId as number,
        ok: true,
        result: { menus: [], error: null },
      });
      await syncPromise;

      const activeCall = host.callHook("wire-cap", "onSendMessage", { text: "small" });
      const activeReqId = worker.posted[1].reqId as number;
      const oversizedCall = host.callHook("wire-cap", "onSendMessage", {
        text: "x".repeat(PLUGIN_WIRE_MAX_BYTES),
      });
      await expect(oversizedCall).rejects.toThrow(/safe payload limit/i);
      expect(worker.posted).toHaveLength(2);
      worker.emitMessage({ reqId: activeReqId, ok: true, result: { action: "default" } });
      await expect(activeCall).resolves.toEqual({ action: "default" });

      const tooDeep: Record<string, unknown> = {};
      let current = tooDeep;
      for (let i = 0; i < 40; i += 1) {
        const next: Record<string, unknown> = {};
        current.next = next;
        current = next;
      }
      const deeplyNestedCall = host.callHook("wire-cap", "onSendMessage", tooDeep);
      await expect(deeplyNestedCall).rejects.toThrow(/safe payload limit/i);
      expect(worker.posted).toHaveLength(2);
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("reports worker startup errors and timeouts to sync, never as separate runtime strikes", async () => {
    vi.useFakeTimers();
    const env = installFakeWorkerEnv();
    const runtimeStrike = vi.fn();
    const host = new PluginSandboxHost(runtimeStrike);
    try {
      const sync = host.syncPlugins([
        { id: "error", source: "return {};", grantedPermissions: ["ui"], settings: {} },
        { id: "timeout", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      FakeWorker.instances[0].emitError("startup error");
      await vi.advanceTimersByTimeAsync(500);
      const { errors } = await sync;
      expect(errors).toHaveLength(2);
      expect(errors).toContainEqual({ id: "error", error: "startup error" });
      expect(errors).toContainEqual({ id: "timeout", error: expect.stringMatching(/450/) });
      expect(runtimeStrike).not.toHaveBeenCalled();
      expect(host.isWorkerAlive).toBe(false);
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("ignores repeated started messages (startedOnce), terminates hung worker, and preserves healthy sibling", async () => {
    vi.useFakeTimers();
    const env = installFakeWorkerEnv();
    const strikes: Array<{ id: string; reason: string }> = [];
    const host = new PluginSandboxHost((id, reason) => strikes.push({ id, reason }));
    try {
      const syncPromise = host.syncPlugins([
        { id: "good", source: "return {};", grantedPermissions: ["ui"], settings: {} },
        { id: "hung", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      const [wGood, wHung] = FakeWorker.instances;
      wGood.emitMessage({ reqId: wGood.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      wHung.emitMessage({ reqId: wHung.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await syncPromise;

      const hungCall = host.callHook("hung", "onSendMessage", { text: "hi" });
      const hungReqId = wHung.posted[1].reqId as number;

      // Worker posts `started: true` once, then keeps spamming `started: true` every 200ms.
      wHung.emitMessage({ reqId: hungReqId, started: true });
      await vi.advanceTimersByTimeAsync(200);
      wHung.emitMessage({ reqId: hungReqId, started: true });
      await vi.advanceTimersByTimeAsync(200);
      wHung.emitMessage({ reqId: hungReqId, started: true });

      // Crossing the 450ms execution budget must STILL kill the worker despite repeated `started`.
      const caught = hungCall.catch((err) => err);
      await vi.advanceTimersByTimeAsync(60);
      const err = await caught;
      expect(isSandboxDisposedError(err)).toBe(true);
      expect(wHung.terminated).toBe(true);
      expect(strikes).toHaveLength(1);
      expect(strikes[0].id).toBe("hung");
      expect(env.revokedUrls).toContain(wHung.url);

      // Healthy sibling worker must remain alive and responsive.
      expect(wGood.terminated).toBe(false);
      const goodCall = host.callHook("good", "onSendMessage", { text: "ok" });
      const goodReqId = wGood.posted[1].reqId as number;
      wGood.emitMessage({ reqId: goodReqId, ok: true, result: { action: "default" } });
      await expect(goodCall).resolves.toEqual({ action: "default" });
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("isolates worker crashes (onerror) and rejects in-flight calls on disposePlugin", async () => {
    const env = installFakeWorkerEnv();
    const strikes: Array<{ id: string; reason: string }> = [];
    const host = new PluginSandboxHost((id, reason) => strikes.push({ id, reason }));
    try {
      const syncPromise = host.syncPlugins([
        { id: "crashy", source: "return {};", grantedPermissions: ["ui"], settings: {} },
        { id: "steady", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      const [wCrash, wSteady] = FakeWorker.instances;
      wCrash.emitMessage({ reqId: wCrash.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      wSteady.emitMessage({ reqId: wSteady.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await syncPromise;

      const crashCall = host.callHook("crashy", "onSendMessage", { text: "boom" });
      wCrash.emitError("Uncaught ReferenceError: boom");
      const crashErr = await crashCall.catch((e) => e);
      expect(isSandboxDisposedError(crashErr)).toBe(true);
      expect(wCrash.terminated).toBe(true);
      expect(strikes).toEqual([{ id: "crashy", reason: "Uncaught ReferenceError: boom" }]);
      expect(wSteady.terminated).toBe(false);

      // Disposing steady mid-call rejects with SandboxDisposedError and revokes its Blob URL.
      const steadyCall = host.callHook("steady", "onSendMessage", { text: "wait" });
      host.disposePlugin("steady", "manual dispose");
      const disposeErr = await steadyCall.catch((e) => e);
      expect(isSandboxDisposedError(disposeErr)).toBe(true);
      expect(wSteady.terminated).toBe(true);
      expect(env.revokedUrls).toContain(wSteady.url);
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("recreates worker and rejects in-flight hooks when grantedPermissions change", async () => {
    const env = installFakeWorkerEnv();
    const host = new PluginSandboxHost();
    try {
      const p1 = host.syncPlugins([
        { id: "perm", source: "return {};", grantedPermissions: ["ui", "messages.send"], settings: {} },
      ]);
      await Promise.resolve();
      const w1 = FakeWorker.instances[0];
      w1.emitMessage({ reqId: w1.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await p1;

      const inflight = host.callHook("perm", "onSendMessage", { text: "secret" });
      const p2 = host.syncPlugins([
        { id: "perm", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      const err = await inflight.catch((e) => e);
      expect(isSandboxDisposedError(err)).toBe(true);
      expect(w1.terminated).toBe(true);
      expect(FakeWorker.instances).toHaveLength(2);
      const w2 = FakeWorker.instances[1];
      w2.emitMessage({ reqId: w2.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await p2;
    } finally {
      host.dispose();
      env.restore();
    }
  });

  it("rejects wrapper breakout source and allows valid JS regex literals", async () => {
    const { assertNoWrapperBreakout } = await import("../sandbox");
    expect(() => assertNoWrapperBreakout("}); evil(); (function(){")).toThrow(/wrapper guard/i);
    // Live-reproduced P0: regex literal immediately after control-flow `)` or block `}`.
    expect(() =>
      assertNoWrapperBreakout("if(c)/{/;a=b/c;},(function(){globalThis.__x=1})()"),
    ).toThrow(/wrapper guard/i);
    expect(() =>
      assertNoWrapperBreakout("while(c)/{/;a=b/c;},(function(){globalThis.__x=1})()"),
    ).toThrow(/wrapper guard/i);
    expect(() =>
      assertNoWrapperBreakout("for(;;)/{/;a=b/c;},(function(){globalThis.__x=1})()"),
    ).toThrow(/wrapper guard/i);
    expect(() =>
      assertNoWrapperBreakout("async function f(y){for await (const x of y)/{/;a=b/c;}},evil()"),
    ).toThrow(/wrapper guard/i);
    expect(() =>
      assertNoWrapperBreakout("{ } /{/;a=b/c;},(function(){globalThis.__x=1})()"),
    ).toThrow(/wrapper guard/i);
    // Excessive ambiguous `}/.../` splits trip the branch budget instead of blowing up CPU.
    expect(() =>
      assertNoWrapperBreakout("{}/a/g;".repeat(20)),
    ).toThrow(/wrapper guard/i);

    // Valid JS division and regex literals must remain accepted.
    expect(() => assertNoWrapperBreakout("const x = (a + b) / c;\nconst y = 2;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("const x = fn(1) / 2;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("const x = obj.if(c) / 2;\nconst y = 3;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("const x = obj.return / 2;\nconst y = 3;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("const x = a++ / 2;\nconst y = 3;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("if (c) /foo/.test(x);")).not.toThrow();
    expect(() => assertNoWrapperBreakout("return { onSendMessage() { const re = /['\"{}]/g; return { action: 'default' }; } };")).not.toThrow();
    expect(() => assertNoWrapperBreakout("const s = `outer ${`inner ${1}`}`; return {};")).not.toThrow();

    // Annex B HTML comment tokens can desync brace depth in classic Worker V8 parsing.
    expect(() => assertNoWrapperBreakout("<!-- }); evil(); (function(){")).toThrow(/wrapper guard/i);
    expect(() => assertNoWrapperBreakout("const a = 1; <!-- }\nevil();")).toThrow(/wrapper guard/i);
    expect(() => assertNoWrapperBreakout("--> }); evil(); (function(){")).toThrow(/wrapper guard/i);
    expect(() => assertNoWrapperBreakout("const a = 1;\n  --> }\nevil();")).toThrow(/wrapper guard/i);
    expect(() => assertNoWrapperBreakout("const a = 1;\n/* c */ --> }\nevil();")).toThrow(/wrapper guard/i);
    expect(() => assertNoWrapperBreakout("const a = 1; /*\n*/ --> }\nevil();")).toThrow(/wrapper guard/i);

    // HTML comment sequences inside strings/templates/regex/JS comments and decrement expressions remain valid.
    expect(() => assertNoWrapperBreakout('const s = "<!--"; const t = \'-->\'; const u = `<!--`;')).not.toThrow();
    expect(() => assertNoWrapperBreakout("const re = /<!--|-->/g;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("// <!-- ignored\n/* --> ignored */ return {};")).not.toThrow();
    expect(() => assertNoWrapperBreakout("let i = 3; while (i --> 0) { } return i;")).not.toThrow();
    expect(() => assertNoWrapperBreakout("let i = 3; const ok = i /* c */ --> 0; return ok;")).not.toThrow();
  });

  it("terminates worker stuck in background loop via independent heartbeat watchdog", async () => {
    vi.useFakeTimers();
    const env = installFakeWorkerEnv();
    const strikes: Array<{ id: string; reason: string }> = [];
    const host = new PluginSandboxHost((id, reason) => strikes.push({ id, reason }));
    try {
      const syncPromise = host.syncPlugins([
        { id: "bg-spin", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      const w = FakeWorker.instances[0];
      w.emitMessage({ reqId: w.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await syncPromise;

      // Advance past heartbeat interval (12s) + heartbeat timeout (1.5s) with no pong reply.
      await vi.advanceTimersByTimeAsync(12_000);
      expect(w.posted.some((m) => m.type === "ping")).toBe(true);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(w.terminated).toBe(true);
      expect(strikes).toHaveLength(1);
      expect(strikes[0].id).toBe("bg-spin");
      expect(strikes[0].reason).toMatch(/heartbeat/i);
    } finally {
      host.dispose();
      env.restore();
      vi.useRealTimers();
    }
  });

  it("uses a single shared heartbeat scheduler across multiple plugins, spares ponging workers, and clears timer when empty", async () => {
    vi.useFakeTimers();
    const env = installFakeWorkerEnv();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const strikes: Array<{ id: string; reason: string }> = [];
    const host = new PluginSandboxHost((id, reason) => strikes.push({ id, reason }));
    try {
      const syncPromise = host.syncPlugins([
        { id: "healthy-plug", source: "return {};", grantedPermissions: ["ui"], settings: {} },
        { id: "hung-plug", source: "return {};", grantedPermissions: ["ui"], settings: {} },
      ]);
      await Promise.resolve();
      expect(FakeWorker.instances).toHaveLength(2);
      expect(setIntervalSpy).not.toHaveBeenCalled();

      const [wHealthy, wHung] = FakeWorker.instances;
      wHealthy.emitMessage({ reqId: wHealthy.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      wHung.emitMessage({ reqId: wHung.posted[0].reqId as number, ok: true, result: { menus: [], error: null } });
      await syncPromise;

      // Advance 12s: shared scheduler pings both loaded plugins.
      await vi.advanceTimersByTimeAsync(12_000);
      const healthyPing = wHealthy.posted.find((m) => m.type === "ping");
      const hungPing = wHung.posted.find((m) => m.type === "ping");
      expect(healthyPing).toBeDefined();
      expect(hungPing).toBeDefined();

      // Healthy plugin replies with pong; hung plugin stays silent.
      wHealthy.emitMessage({ reqId: healthyPing!.reqId as number, pong: true });

      // Advance past 1.5s watchdog deadline: only hung-plug is terminated.
      await vi.advanceTimersByTimeAsync(1_600);
      expect(wHung.terminated).toBe(true);
      expect(wHealthy.terminated).toBe(false);
      expect(strikes).toHaveLength(1);
      expect(strikes[0].id).toBe("hung-plug");
      expect(strikes[0].reason).toMatch(/heartbeat/i);

      // Disposing the last remaining plugin clears the shared timer (no further pings).
      const postedBeforeDispose = wHealthy.posted.length;
      host.disposePlugin("healthy-plug");
      expect(host.isWorkerAlive).toBe(false);
      await vi.advanceTimersByTimeAsync(24_000);
      expect(wHealthy.posted.length).toBe(postedBeforeDispose);
    } finally {
      host.dispose();
      env.restore();
      vi.useRealTimers();
    }
  });
});
