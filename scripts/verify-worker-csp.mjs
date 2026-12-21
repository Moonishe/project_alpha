/**
 * Real-browser runtime verifier for project_alpha's production `PluginSandboxHost` + Blob Worker
 * under the exact `Content-Security-Policy` from `src-tauri/tauri.conf.json`.
 *
 * Note: This runs in real Edge/Chromium over `http://127.0.0.1` (not the packaged Tauri WebView2
 * `tauri://` / `http://tauri.localhost` origin). It validates the real browser Worker engine,
 * production `PluginSandboxHost` watchdog/termination, global stripping, and exact CSP string.
 *
 * Usage: node scripts/verify-worker-csp.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "vite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const candidates = [
    "playwright",
    "playwright-core",
    path.join(path.dirname(process.execPath), "node_modules", "playwright"),
    path.join(process.env.APPDATA || "", "npm", "node_modules", "playwright"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "nodejs", "node_modules", "playwright"),
  ];
  for (const id of candidates) {
    if (!id) continue;
    try {
      return req(id);
    } catch {
      // try next
    }
  }
  throw new Error("Playwright not found in local or global node_modules");
}

function loadProductionCsp() {
  const conf = JSON.parse(
    fs.readFileSync(path.join(rootDir, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const csp = conf?.app?.security?.csp;
  if (typeof csp !== "string" || !csp.includes("worker-src")) {
    throw new Error("Could not read production CSP from src-tauri/tauri.conf.json");
  }
  return csp;
}

async function loadSandboxModuleJs() {
  // Bundle the same module graph as the app, including the shared menu rules.
  // Keep the browser probe in memory and leave the release dist/ untouched.
  const result = await build({
    root: rootDir,
    configFile: false,
    publicDir: false,
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      lib: { entry: path.join(rootDir, "src/lib/plugins/sandbox.ts"), formats: ["es"] },
    },
  });
  const files = [result].flat().flatMap((bundle) => bundle.output);
  const entry = files.find((file) => file.type === "chunk" && file.isEntry);
  if (!entry || entry.imports.length || entry.dynamicImports.length) {
    throw new Error("The plugin host probe needs one self-contained ES module");
  }
  return entry.code;
}

async function main() {
  const { chromium } = loadPlaywright();
  const prodCsp = loadProductionCsp();
  const sandboxJs = await loadSandboxModuleJs();

  const clientJs = `
import { PluginSandboxHost, isSandboxDisposedError } from "/sandbox.js";

const PROBE_PLUGIN = {
  id: "csp-probe",
  grantedPermissions: ["ui", "messages.send", "menus"],
  settings: { greeting: "hello" },
  source: \`
    sdk.registerMenu({ id: "m1", label: "Probe", location: "message", when: { hasText: true } });
    return {
      onSendMessage(ctx) {
        const proto = Object.getPrototypeOf(self);
        const blocked = [
          "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport",
          "importScripts", "indexedDB", "caches", "BroadcastChannel",
          "SharedWorker", "Worker", "navigator", "close",
          "postMessage", "onmessage", "addEventListener"
        ];
        const leakedSelf = blocked.filter((k) => typeof self[k] !== "undefined");
        const leakedProto = proto ? blocked.filter((k) => typeof proto[k] !== "undefined") : [];
        let evalErr = null;
        try { eval("1+1"); } catch (e) { evalErr = { name: e.name, message: String(e.message) }; }
        let fnErr = null;
        try { new Function("return 1")(); } catch (e) { fnErr = { name: e.name, message: String(e.message) }; }
        let ctorErr = null;
        try { (() => {}).constructor("return 1")(); } catch (e) { ctorErr = { name: e.name, message: String(e.message) }; }
        return {
          action: "modify",
          text: JSON.stringify({
            input: ctx.text,
            greeting: sdk.getSetting("greeting", ""),
            apiVersion: sdk.apiVersion,
            leakedSelf,
            leakedProto,
            evalErr,
            fnErr,
            ctorErr,
          }),
        };
      },
    };
  \`,
};

const HUNG_PLUGIN = {
  id: "hung-probe",
  grantedPermissions: ["ui", "messages.send"],
  settings: {},
  source: \`
    return {
      onSendMessage() {
        while (true) {}
      },
    };
  \`,
};

window.__runHostChecks = async () => {
  const cspViolations = [];
  window.addEventListener("securitypolicyviolation", (e) => {
    cspViolations.push({ directive: e.violatedDirective, blockedURI: e.blockedURI });
  });

  const strikes = [];
  const host = new PluginSandboxHost((id, reason) => strikes.push({ id, reason }));
  try {
    const syncRes = await host.syncPlugins([PROBE_PLUGIN, HUNG_PLUGIN]);
    const callRes = await host.callHook("csp-probe", "onSendMessage", { text: "ping" });
    const parsed = JSON.parse(callRes.text);

    // Trigger real infinite loop through production PluginSandboxHost's own 450ms watchdog.
    let hungDisposed = false;
    try {
      await host.callHook("hung-probe", "onSendMessage", { text: "hang" });
    } catch (err) {
      hungDisposed = isSandboxDisposedError(err);
    }

    // Sibling real Blob Worker must remain alive and responsive after hung worker termination.
    const siblingAfter = await host.callHook("csp-probe", "onSendMessage", { text: "after-kill" });

    // Plain Blob Worker probe (no PluginSandboxHost lockdown) proves raw production CSP causality.
    const rawCspProbe = await new Promise((resolve) => {
      const code = \`
        let evalErr = null;
        try { eval("1+1"); } catch (e) { evalErr = { name: e.name, message: String(e.message) }; }
        let fnErr = null;
        try { new Function("return 1")(); } catch (e) { fnErr = { name: e.name, message: String(e.message) }; }
        self.postMessage({ evalErr, fnErr });
      \`;
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      const w = new Worker(url);
      w.onmessage = (ev) => {
        w.terminate();
        URL.revokeObjectURL(url);
        resolve(ev.data);
      };
      w.onerror = (ev) => {
        w.terminate();
        URL.revokeObjectURL(url);
        resolve({ evalErr: { name: "Error", message: String(ev.message || "worker error") }, fnErr: null });
      };
    });

    return {
      syncErrors: syncRes.errors,
      syncMenus: syncRes.menus,
      parsed,
      rawCspProbe,
      hungDisposed,
      strikes,
      siblingInput: JSON.parse(siblingAfter.text).input,
      cspViolations,
    };
  } finally {
    host.dispose();
  }
};
`;

  const server = http.createServer((req, res) => {
    if (req.url === "/sandbox.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(sandboxJs);
      return;
    }
    if (req.url === "/app.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(clientJs);
      return;
    }
    const headers = { "Content-Type": "text/html; charset=utf-8" };
    if (req.url !== "/no-csp") {
      headers["Content-Security-Policy"] = prodCsp;
    }
    res.writeHead(200, headers);
    res.end(`<!doctype html><html><head><meta charset="utf-8"><script type="module" src="/app.js"></script></head><body>ok</body></html>`);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const executablePath = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ].find((p) => fs.existsSync(p));

  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  try {
    // 1. Run under exact production CSP from tauri.conf.json
    const cspPage = await browser.newPage();
    await cspPage.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    const cspRes = await cspPage.evaluate(() => window.__runHostChecks());
    await cspPage.close();

    // 2. Negative control without CSP header: proves eval/Function WOULD succeed without CSP,
    //    so their EvalError in the CSP run is specifically enforced by the production CSP.
    const noCspPage = await browser.newPage();
    await noCspPage.goto(`http://127.0.0.1:${port}/no-csp`, { waitUntil: "networkidle" });
    const noCspRes = await noCspPage.evaluate(() => window.__runHostChecks());
    await noCspPage.close();

    const assert = (cond, msg) => {
      if (!cond) throw new Error(`ASSERTION FAILED: ${msg}\nCSP: ${JSON.stringify(cspRes, null, 2)}\nNoCSP: ${JSON.stringify(noCspRes, null, 2)}`);
    };

    assert(cspRes.syncErrors.length === 0, "syncPlugins reported errors under production CSP");
    assert(cspRes.syncMenus.length === 1 && cspRes.syncMenus[0].id === "m1", "menu registration failed");
    assert(cspRes.parsed.apiVersion === 2 && cspRes.syncMenus[0].when?.hasText === true, "conditional v2 menu failed");
    assert(cspRes.parsed.input === "ping" && cspRes.parsed.greeting === "hello", "hook round-trip failed");
    assert(cspRes.parsed.leakedSelf.length === 0, `leaked globals on self: ${cspRes.parsed.leakedSelf}`);
    assert(cspRes.parsed.leakedProto.length === 0, `leaked globals on proto: ${cspRes.parsed.leakedProto}`);
    const isRuntimeOrCspBlock = (err) => err?.name === "TypeError" || err?.name === "EvalError";
    assert(isRuntimeOrCspBlock(cspRes.parsed.evalErr), `eval() not blocked in sandbox (CSP): ${JSON.stringify(cspRes.parsed.evalErr)}`);
    assert(isRuntimeOrCspBlock(cspRes.parsed.fnErr), `new Function() not blocked in sandbox (CSP): ${JSON.stringify(cspRes.parsed.fnErr)}`);
    assert(isRuntimeOrCspBlock(cspRes.parsed.ctorErr), `arrow.constructor() not blocked in sandbox (CSP): ${JSON.stringify(cspRes.parsed.ctorErr)}`);
    assert(isRuntimeOrCspBlock(noCspRes.parsed.evalErr), `eval() not blocked by runtime lockdown (no-CSP): ${JSON.stringify(noCspRes.parsed.evalErr)}`);
    assert(isRuntimeOrCspBlock(noCspRes.parsed.fnErr), `new Function() not blocked by runtime lockdown (no-CSP): ${JSON.stringify(noCspRes.parsed.fnErr)}`);
    assert(isRuntimeOrCspBlock(noCspRes.parsed.ctorErr), `arrow.constructor() not blocked by runtime lockdown (no-CSP): ${JSON.stringify(noCspRes.parsed.ctorErr)}`);
    assert(
      cspRes.rawCspProbe.evalErr?.name === "EvalError" && /Content Security Policy/i.test(cspRes.rawCspProbe.evalErr.message),
      `raw worker eval() not blocked specifically by CSP: ${JSON.stringify(cspRes.rawCspProbe.evalErr)}`,
    );
    assert(
      cspRes.rawCspProbe.fnErr?.name === "EvalError" && /Content Security Policy/i.test(cspRes.rawCspProbe.fnErr.message),
      `raw worker new Function() not blocked specifically by CSP: ${JSON.stringify(cspRes.rawCspProbe.fnErr)}`,
    );
    assert(noCspRes.rawCspProbe.evalErr === null && noCspRes.rawCspProbe.fnErr === null, "no-CSP raw worker control failed to prove CSP causality");
    assert(cspRes.hungDisposed === true, "production PluginSandboxHost watchdog did not terminate spinning Blob Worker");
    assert(cspRes.strikes.length === 1 && cspRes.strikes[0].id === "hung-probe", "watchdog did not emit timeout strike");
    assert(cspRes.siblingInput === "after-kill", "sibling Blob Worker failed after terminating hung worker");

    console.log("PASS verify-worker-csp:", JSON.stringify({
      browser: executablePath ? path.basename(executablePath) : "playwright-chromium",
      productionHostExercised: true,
      conditionalMenuApiVersion: cspRes.parsed.apiVersion,
      cspEnforcedEvalBlock: true,
      noCspControlVerified: true,
      leakedGlobals: 0,
      watchdogTerminatedHungWorker: true,
      siblingAliveAfterKill: true,
    }));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
