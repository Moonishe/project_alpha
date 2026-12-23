import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("../ayuFilterBrowser", async () => {
  const { createTestWorker } = await import("./ayuFilterTestWorker");
  return { createAyuFilterWorker: createTestWorker };
});

import { pluginEngine } from "../engine.svelte";
import { registerPluginDlpHandler } from "../dlp";
import { makeMessage } from "../../test-setup/fixtures";
import { deferredInvoke, resetTauriMock, stubCommand, tauriCalls } from "../../test-setup/tauri";
import { settings } from "../../settings.svelte";

describe("pluginEngine sandbox, builtins, watchdog & safeMode", () => {
  beforeEach(() => {
    resetTauriMock();
    pluginEngine.reset();
  });

  afterEach(() => {
    registerPluginDlpHandler(null);
    settings.pluginProtectionLevel = "standard";
    settings.pluginBlockedHashes = [];
    pluginEngine.reset();
  });

  it("keeps zero worker and zero active hooks when no plugins are enabled", async () => {
    await pluginEngine.init();
    expect(pluginEngine.initialized).toBe(true);
    expect(pluginEngine.activeCount).toBe(0);
    expect(pluginEngine.isWorkerAlive).toBe(false);
    expect(pluginEngine.hasSendHooks).toBe(false);
    expect(pluginEngine.hasRenderHooks).toBe(false);

    const res = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= 2+2",
      slot: "1",
    });
    expect(res.action).toBe("default");
  });

  it("defaults new plugin installs without an explicit grant list to ui only", async () => {
    await pluginEngine.init();
    const installed = await pluginEngine.installFromSource(
      `// @id least-privilege\n// @name Least Privilege\n// @permissions ui, messages.read, messages.send\nreturn {};`,
      undefined,
      false,
    );
    expect(installed.grantedPermissions).toEqual(["ui"]);
  });

  it("persists explicit install consent through the backend grant command", async () => {
    await pluginEngine.init();
    const installed = await pluginEngine.installFromSource(
      `// @id explicit-consent\n// @permissions ui, messages.send\nreturn { onSendMessage() { return { action: "default" }; } };`,
      ["ui", "messages.send"],
      false,
    );
    expect(installed.grantedPermissions).toEqual(["ui", "messages.send"]);
    const commands = tauriCalls().filter((call) => ["plugins_install", "plugins_set_grants"].includes(call.command));
    expect(commands.map((call) => call.command)).toEqual(["plugins_install", "plugins_set_grants"]);
    expect((commands[0]?.args[0] as { input: { grantedPermissions: string[] } }).input.grantedPermissions).toEqual([]);
    expect((commands[1]?.args[0] as { grantedPermissions: string[] }).grantedPermissions).toEqual(["ui", "messages.send"]);
  });

  it("fails closed in the live sandbox when updated plugin grants cannot be saved", async () => {
    await pluginEngine.init();
    const originalSource =
      `// @id grant-failure-update\n// @permissions ui, messages.send\nreturn { onSendMessage() { return { action: "modify", text: "old" }; } };`;
    const updatedSource =
      `// @id grant-failure-update\n// @permissions ui, messages.send\nreturn { onSendMessage() { return { action: "modify", text: "new" }; } };`;
    await pluginEngine.installFromSource(originalSource, ["ui", "messages.send"], true);
    expect(pluginEngine.hasSendHooks).toBe(true);

    stubCommand("plugins_set_grants", () => {
      throw new Error("grant persistence failed");
    });
    stubCommand("plugins_toggle", () => {
      throw new Error("backend disable failed");
    });

    await expect(pluginEngine.installFromSource(updatedSource, ["ui", "messages.send"], true)).rejects.toThrow(
      "grant persistence failed",
    );
    expect(pluginEngine.plugins.find((plugin) => plugin.id === "grant-failure-update")?.enabled).toBe(false);
    expect(pluginEngine.hasSendHooks).toBe(false);
    const result = await pluginEngine.runSendMessage({ peerId: 1, chatKind: "user", text: "hello", slot: "1" });
    expect(result.action).toBe("default");
  });

  it("runs built-in inline-calc and text-tools send hooks", async () => {
    await pluginEngine.init();
    await pluginEngine.toggle("inline-calc", true);
    await pluginEngine.toggle("text-tools", true);

    expect(pluginEngine.hasSendHooks).toBe(true);

    const mathRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= 2+3*4",
      slot: "1",
    });
    expect(mathRes).toEqual({ action: "modify", text: "14", toast: undefined });

    const powNegRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= -2^2",
      slot: "1",
    });
    expect(powNegRes).toEqual({ action: "modify", text: "-4", toast: undefined });

    const powParenRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= (-2)^2",
      slot: "1",
    });
    expect(powParenRes).toEqual({ action: "modify", text: "4", toast: undefined });

    const powNegExpRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= 2^-2",
      slot: "1",
    });
    expect(powNegExpRes).toEqual({ action: "modify", text: "0.25", toast: undefined });

    const unitRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: ".calc 100 km -> mi",
      slot: "1",
    });
    expect(unitRes).toEqual({ action: "modify", text: "62.14 mi", toast: undefined });

    const shrugRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: ".shrug",
      slot: "1",
    });
    expect(shrugRes.action).toBe("modify");
    expect(shrugRes.text).toContain("ツ");

    const mockRes = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: ".mock abcd",
      slot: "1",
    });
    expect(mockRes).toEqual({ action: "modify", text: "aBcD", toast: undefined });
  });

  it("keeps built-in text-tools graphemes intact without Intl.Segmenter", async () => {
    vi.stubGlobal("Intl", { Segmenter: undefined });
    try {
      await pluginEngine.init();
      await pluginEngine.toggle("text-tools", true);
      const result = await pluginEngine.runSendMessage({
        peerId: 1,
        chatKind: "user",
        text: ".flip 👩‍💻🇷🇺е\u0308",
        slot: "1",
      });
      expect(result).toEqual({ action: "modify", text: "е\u0308🇷🇺👩‍💻", toast: undefined });
      const zwjPlain = await pluginEngine.runSendMessage({
        peerId: 1,
        chatKind: "user",
        text: ".flip a\u200Db👨\u200Dc",
        slot: "1",
      });
      expect(zwjPlain).toEqual({ action: "modify", text: "c👨\u200Dba\u200D", toast: undefined });
    } finally {
      vi.unstubAllGlobals();
      pluginEngine.reset();
    }
  });

  it("migrates exact legacy text-tools factory versions without touching modified copies (#4)", async () => {
    const { BUILTIN_PLUGINS, isLegacyBuiltin } = await import("../builtins");
    const current = BUILTIN_PLUGINS.find((p) => p.id === "text-tools")!;
    expect(current.version).toBe("1.1.1");

    const v110Naive = current.source
      .replace("// @version 1.1.1", "// @version 1.1.0")
      .replace(
        /function graphemes\(text\) \{[\s\S]*?\n\}/,
        `function graphemes(text) {\n  if (typeof Intl.Segmenter !== "function") return [...text];\n  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);\n}`,
      );
    const v110JoinNext = current.source
      .replace("// @version 1.1.1", "// @version 1.1.0")
      .replace(
        /function graphemes\(text\) \{[\s\S]*?\n\}/,
        `function graphemes(text) {\n  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {\n    const parts = [...text]; const out = []; let regional = 0; let joinNext = false;\n    for (const part of parts) {\n      const cp = part.codePointAt(0); const ri = cp >= 0x1f1e6 && cp <= 0x1f1ff;\n      const extend = /\\p{M}/u.test(part) || (cp >= 0x1f3fb && cp <= 0x1f3ff) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || cp === 0x20e3;\n      if (out.length && (extend || joinNext || cp === 0x200d || (ri && regional % 2 === 1))) out[out.length - 1] += part;\n      else out.push(part);\n      if (cp === 0x200d) joinNext = true; else if (joinNext) joinNext = false;\n      if (ri) regional++; else if (!extend) regional = 0;\n    }\n    return out;\n  }\n  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);\n}`,
      );

    expect(isLegacyBuiltin({ id: "text-tools", source: v110Naive })).toBe(true);
    expect(isLegacyBuiltin({ id: "text-tools", source: v110JoinNext })).toBe(true);
    expect(isLegacyBuiltin({ id: "text-tools", source: v110JoinNext + "\n// user edit" })).toBe(false);
    expect(isLegacyBuiltin({ id: "custom-tools", source: v110JoinNext })).toBe(false);
    expect(isLegacyBuiltin({ id: "text-tools", source: current.source })).toBe(false);

    stubCommand("plugins_list", () => ({
      safeMode: false,
      plugins: [
        {
          id: "text-tools",
          name: current.name,
          version: "1.1.0",
          author: current.author,
          description: current.description,
          enabled: true,
          pinned: false,
          builtin: true,
          permissions: current.permissions,
          grantedPermissions: current.permissions,
          settings: { customKey: "keep" },
          crashStrikes: 0,
          lastError: null,
          installedAt: 123,
          source: v110JoinNext,
        },
      ],
    }));
    await pluginEngine.init();
    const migrated = pluginEngine.plugins.find((p) => p.id === "text-tools")!;
    expect(migrated.source).toBe(current.source);
    expect(migrated.version).toBe("1.1.1");
    expect(migrated.settings).toEqual({ customKey: "keep" });
    expect(migrated.enabled).toBe(true);
  });

  it("runs regex-filter render decoration and msg-stats menu action", async () => {
    await pluginEngine.init();
    await pluginEngine.toggle("regex-filter", true);
    await pluginEngine.setSetting("regex-filter", "rules", "казино|ставки");
    await pluginEngine.toggle("msg-stats", true);

    expect(pluginEngine.hasRenderHooks).toBe(true);
    const menus = pluginEngine.getMenuItems("message");
    expect(menus.some((m) => m.pluginId === "msg-stats" && m.id === "inspect-stats")).toBe(true);

    const msg = makeMessage(10, { peerId: 5, text: "Лучшее КАЗИНО дня!", outgoing: false });
    // First call triggers async decoration; wait a tick and read cached result.
    expect(pluginEngine.getRenderDecoration(msg, "group")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    const dec = pluginEngine.getRenderDecoration(msg, "group");
    expect(dec?.hidden).toBe(true);
    expect(dec?.hideReason).toContain("казино|ставки");

    const statsRes = await pluginEngine.invokeMenuItem("msg-stats", "inspect-stats", {
      peerId: 5,
      messageId: 10,
      chatKind: "group",
      text: "Hello https://example.com",
    });
    expect(statsRes?.toast).toContain("Слов: 2");
    expect(statsRes?.toast).toContain("Ссылок: 1");

    // Same-length re-edit on the same message must not collide in renderCache.
    const editedClean = makeMessage(20, { peerId: 5, text: "Привет", edited: true, outgoing: false });
    expect(pluginEngine.getRenderDecoration(editedClean, "group")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    const cleanDec = pluginEngine.getRenderDecoration(editedClean, "group");
    expect(cleanDec).not.toBeNull();
    expect(cleanDec?.hidden).toBeUndefined();

    const editedMatch = makeMessage(20, { peerId: 5, text: "казино", edited: true, outgoing: false });
    expect(pluginEngine.getRenderDecoration(editedMatch, "group")).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(pluginEngine.getRenderDecoration(editedMatch, "group")?.hidden).toBe(true);
  });

  it("preserves AyuFilter settings and permission behavior for existing data", async () => {
    await pluginEngine.init();
    await pluginEngine.toggle("regex-filter", true);
    await pluginEngine.setSetting("regex-filter", "rules", "^casino$");
    await pluginEngine.setSetting("regex-filter", "caseInsensitive", null);
    const incoming = makeMessage(50, { peerId: 8, text: "CASINO", outgoing: false });
    const lower = makeMessage(51, { peerId: 8, text: "casino", outgoing: false });
    const outgoing = makeMessage(52, { peerId: 8, text: "casino", outgoing: true });

    const render = (message: typeof incoming, chatKind: "group" | "user") => vi.waitFor(() => {
      const result = pluginEngine.getRenderDecoration(message, chatKind);
      expect(result).not.toBeNull();
      return result;
    });

    expect((await render(incoming, "group"))?.hidden).toBeUndefined();
    expect((await render(lower, "group"))?.hidden).toBe(true);
    expect((await render(outgoing, "group"))?.hidden).toBeUndefined();
    expect((await render(lower, "user"))?.hidden).toBeUndefined();

    await pluginEngine.setSetting("regex-filter", "includePrivate", true);
    expect((await render(lower, "user"))?.hidden).toBe(true);

    await pluginEngine.setGrants("regex-filter", ["ui", "messages.read", "render"]);
    expect(pluginEngine.getRenderDecoration(lower, "group")).toBeNull();
    expect(pluginEngine.isWorkerAlive).toBe(false);
  });

  it("serializes concurrent syncSandbox calls without losing registered menus", async () => {
    await pluginEngine.init();
    await Promise.all([
      pluginEngine.toggle("msg-stats", true),
      pluginEngine.toggle("text-tools", true),
    ]);
    const menus = pluginEngine.getMenuItems("message");
    expect(menus.some((m) => m.pluginId === "msg-stats" && m.id === "inspect-stats")).toBe(true);
    expect(menus.some((m) => m.pluginId === "text-tools" && m.id === "copy-plain")).toBe(true);
  });

  it("auto-disables a crashing plugin after 2 strikes and honors safeMode", async () => {
    await pluginEngine.init();
    const crashingSrc = `
      // @id crasher
      // @name Crasher
      // @permissions ui, messages.send
      return {
        onSendMessage() {
          throw new Error("boom");
        }
      };
    `;
    await pluginEngine.installFromSource(crashingSrc, ["ui", "messages.send"], true);

    await pluginEngine.runSendMessage({ peerId: 1, chatKind: "user", text: "hi", slot: "1" });
    expect(pluginEngine.plugins.find((p) => p.id === "crasher")?.crashStrikes).toBe(1);
    expect(pluginEngine.plugins.find((p) => p.id === "crasher")?.enabled).toBe(true);

    await pluginEngine.runSendMessage({ peerId: 1, chatKind: "user", text: "hi", slot: "1" });
    expect(pluginEngine.plugins.find((p) => p.id === "crasher")?.crashStrikes).toBe(2);
    expect(pluginEngine.plugins.find((p) => p.id === "crasher")?.enabled).toBe(false);

    await pluginEngine.toggle("inline-calc", true);
    await pluginEngine.setSafeMode(true);
    expect(pluginEngine.safeMode).toBe(true);
    expect(pluginEngine.hasSendHooks).toBe(false);
    const res = await pluginEngine.runSendMessage({
      peerId: 1,
      chatKind: "user",
      text: "= 2+2",
      slot: "1",
    });
    expect(res.action).toBe("default");
  });

  it("deduplicates concurrent render-hook crashes into a single watchdog strike", async () => {
    await pluginEngine.init();
    const renderCrasher = `
      // @id render-crasher
      // @name Render Crasher
      // @permissions ui, messages.read, render
      return {
        onRenderMessage() {
          throw new Error("render boom");
        }
      };
    `;
    await pluginEngine.installFromSource(renderCrasher, ["ui", "messages.read", "render"], true);

    pluginEngine.getRenderDecoration(makeMessage(1, { peerId: 9, text: "a" }), "group");
    pluginEngine.getRenderDecoration(makeMessage(2, { peerId: 9, text: "b" }), "group");
    pluginEngine.getRenderDecoration(makeMessage(3, { peerId: 9, text: "c" }), "group");
    await new Promise((r) => setTimeout(r, 30));

    const rec = pluginEngine.plugins.find((p) => p.id === "render-crasher");
    expect(rec?.crashStrikes).toBe(1);
    expect(rec?.enabled).toBe(true);
  });

  it("runs Wave 3C hooks (composer/getDraft/setDraft, notification, profile, link, copy), DLP & activity log", async () => {
    await pluginEngine.init();
    const src = `
      // @id wave3c-hooks
      // @name Wave3C Hooks
      // @permissions ui, messages.read, messages.send, render
      return {
        onComposerChange(ctx) {
          if (sdk.getDraft() === "/sig") sdk.setDraft("Signed by Kyus");
          if (ctx.draft === "/leak") sdk.setDraft("Код входа: 54321");
        },
        onNotification(ctx) {
          if (ctx.body.includes("AD")) return { suppress: true };
          return { title: "[VIP] " + ctx.title };
        },
        onProfileRender(ctx) {
          return { rows: [{ label: "ID плагина", value: String(ctx.peerId), copyValue: String(ctx.peerId) }] };
        },
        onLinkClick(ctx) {
          if (ctx.href.includes("bad.test")) return { action: "block", toast: "Заблокировано" };
          if (ctx.href.includes("evil-scheme")) return { action: "rewrite", href: "javascript:alert(1)" };
          return { action: "rewrite", href: ctx.href + "?clean=1" };
        },
        onCopyText(ctx) {
          if (ctx.text === "secret") return { action: "block" };
          return { action: "modify", text: ctx.text.toUpperCase() };
        },
      };
    `;
    await pluginEngine.installFromSource(src, ["ui", "messages.read", "messages.send", "render"], true);

    expect(pluginEngine.hasComposerHooks).toBe(true);
    expect(pluginEngine.hasNotificationHooks).toBe(true);
    expect(pluginEngine.hasProfileHooks).toBe(true);
    expect(pluginEngine.hasLinkHooks).toBe(true);
    expect(pluginEngine.hasCopyHooks).toBe(true);

    const compOk = await pluginEngine.runComposerChange({ peerId: 1, chatKind: "user", draft: "/sig", slot: "1" });
    expect(compOk.setDraft).toBe("Signed by Kyus");

    // DLP blocks 5-digit login code (fail-closed when no handler, or explicit "deny").
    registerPluginDlpHandler(async () => "deny");
    const compBlocked = await pluginEngine.runComposerChange({ peerId: 1, chatKind: "user", draft: "/leak", slot: "1" });
    expect(compBlocked.setDraft).toBeUndefined();

    const notifSuppressed = await pluginEngine.runNotification({ peerId: 1, title: "Chat", body: "BUY AD", muted: false, slot: "1" });
    expect(notifSuppressed.suppress).toBe(true);
    const notifRenamed = await pluginEngine.runNotification({ peerId: 1, title: "Alice", body: "hi", muted: false, slot: "1" });
    expect(notifRenamed.title).toBe("[VIP] Alice");

    const rows = await pluginEngine.runProfileRender({ peerId: 42, kind: "user", title: "Alice", username: "alice" });
    expect(rows).toEqual([{ label: "ID плагина", value: "42", copyValue: "42", pluginId: "wave3c-hooks" }]);

    const linkBlock = await pluginEngine.runLinkClick({ href: "https://bad.test/x" });
    expect(linkBlock.action).toBe("block");
    const linkSafe = await pluginEngine.runLinkClick({ href: "https://evil-scheme.test" });
    expect(linkSafe.action).toBe("allow");
    const linkRewrite = await pluginEngine.runLinkClick({ href: "https://example.com" });
    expect(linkRewrite).toEqual({ action: "rewrite", href: "https://example.com?clean=1", toast: undefined });

    const copyBlock = await pluginEngine.runCopyText({ text: "secret" });
    expect(copyBlock.action).toBe("block");
    const copyMod = await pluginEngine.runCopyText({ text: "hello" });
    expect(copyMod).toEqual({ action: "modify", text: "HELLO", toast: undefined });

    const activity = pluginEngine.getActivity("wave3c-hooks");
    expect(activity.some((e) => e.kind === "dlp")).toBe(true);
    expect(activity.some((e) => e.hook === "onComposerChange")).toBe(true);

    await pluginEngine.resetAllPermissions("wave3c-hooks");
    expect(pluginEngine.plugins.find((p) => p.id === "wave3c-hooks")?.grantedPermissions).toEqual(["ui"]);

    // DLP "disable" disables offending plugin immediately.
    await pluginEngine.setGrants("wave3c-hooks", ["ui", "messages.send"]);
    registerPluginDlpHandler(async () => "disable");
    await pluginEngine.runComposerChange({ peerId: 1, chatKind: "user", draft: "/leak", slot: "1" });
    expect(pluginEngine.plugins.find((p) => p.id === "wave3c-hooks")?.enabled).toBe(false);
  });

  it("enforces messages.read and messages.send permissions on plugin menu actions", async () => {
    await pluginEngine.init();
    registerPluginDlpHandler(async () => "once");
    const menuPlugin = `
      // @id menu-perm-test
      // @name Menu Perm Test
      // @permissions menus, messages.read, messages.send
      sdk.registerMenu({ id: "inspect", location: "message", label: "Check" });
      return {
        onMenuAction(menuId, ctx) {
          return {
            insertDraft: "secret:" + String(ctx.text ?? "NONE"),
            toast: typeof ctx.text === "string" ? "saw-text" : "redacted",
          };
        }
      };
    `;
    const installed = await pluginEngine.installFromSource(menuPlugin, ["menus"], true);
    const blockedRes = await pluginEngine.invokeMenuItem(installed.id, "inspect", {
      peerId: 1,
      messageId: 10,
      chatKind: "user",
      text: "private message",
      senderName: "Alice",
      slot: "1",
    });
    expect(blockedRes?.toast).toBe("redacted");
    expect(blockedRes?.insertDraft).toBeUndefined();

    await pluginEngine.setGrants(installed.id, ["menus", "messages.read", "messages.send"]);
    const allowedRes = await pluginEngine.invokeMenuItem(installed.id, "inspect", {
      peerId: 1,
      messageId: 10,
      chatKind: "user",
      text: "private message",
      senderName: "Alice",
      slot: "1",
    });
    expect(allowedRes?.toast).toBe("saw-text");
    expect(allowedRes?.insertDraft).toBe("secret:private message");
  });

  it("keeps disabled plugins completely unloaded and requires confirmation for @requires dependencies", async () => {
    await pluginEngine.init();
    const depSrc = `
      // @id dep-base
      // @name Base Helper
      // @permissions ui, messages.send
      return {
        onSendMessage(ctx) {
          return { action: "modify", text: "[DEP] " + ctx.text };
        }
      };
    `;
    const childSrc = `
      // @id dep-child
      // @name Child Plugin
      // @requires dep-base
      // @permissions ui, messages.read
      return {
        onIncomingMessage() {
          return { hide: false };
        }
      };
    `;

    // Installing disabled must NOT spin up worker or activate hooks.
    await pluginEngine.installFromSource(depSrc, ["ui", "messages.send"], false);
    expect(pluginEngine.isWorkerAlive).toBe(false);
    expect(pluginEngine.hasSendHooks).toBe(false);

    // Enabling child without confirming disabled dependency throws.
    await expect(
      pluginEngine.installFromSource(childSrc, ["ui", "messages.read"], true),
    ).rejects.toThrow("Требуется включить зависимости: dep-base");

    // Installing disabled child + toggling with enableDependencies=true activates both.
    await pluginEngine.installFromSource(childSrc, ["ui", "messages.read"], false);
    await pluginEngine.toggle("dep-child", true, { enableDependencies: true });
    expect(pluginEngine.plugins.find((p) => p.id === "dep-base")?.enabled).toBe(true);
    expect(pluginEngine.plugins.find((p) => p.id === "dep-child")?.enabled).toBe(true);
    expect(pluginEngine.hasSendHooks).toBe(true);

    // Missing dependency cannot be enabled.
    const orphanSrc = `
      // @id dep-orphan
      // @name Orphan Plugin
      // @requires nonexistent-plugin
      // @permissions ui
      return {};
    `;
    await expect(pluginEngine.installFromSource(orphanSrc, ["ui"], true)).rejects.toThrow(
      "Отсутствуют зависимости: nonexistent-plugin",
    );
  });

  it("restores untrusted backup plugins disabled and without permissions", async () => {
    await pluginEngine.init();
    const backup = JSON.stringify({
      safeMode: false,
      plugins: [
        {
          id: "clamped-plugin",
          name: "Clamped",
          source: `// @id clamped-plugin\n// @permissions messages.read\nreturn {};`,
          enabled: true,
          grantedPermissions: ["ui", "messages.read", "messages.send", "contacts.write"],
        },
      ],
    });
    await pluginEngine.importBackup(backup);
    const rec = pluginEngine.plugins.find((p) => p.id === "clamped-plugin");
    expect(rec).toBeTruthy();
    expect(rec?.enabled).toBe(false);
    expect(rec?.grantedPermissions).toEqual([]);
  });

  it("ignores stale init() completion after reset() so old snapshot never clobbers fresh state", async () => {
    const pending = deferredInvoke("plugins_snapshot");
    const initPromise = pluginEngine.init();
    pluginEngine.reset();

    pending.resolve({
      safeMode: false,
      plugins: [
        {
          id: "stale-plugin",
          name: "Stale",
          version: "1.0.0",
          description: "",
          author: "",
          source: "// @id stale-plugin\n// @permissions ui\nreturn {};",
          enabled: true,
          grantedPermissions: ["ui"],
          declaredPermissions: ["ui"],
          requires: [],
          sha256: "0".repeat(64),
          installedAt: 1,
          updatedAt: 1,
        },
      ],
    });
    await initPromise;

    expect(pluginEngine.initialized).toBe(false);
    expect(pluginEngine.plugins.some((p) => p.id === "stale-plugin")).toBe(false);
  });

  it("fails closed on malformed importBackup JSON and coerces non-boolean enabled strings to false", async () => {
    await pluginEngine.init();
    await expect(pluginEngine.importBackup("{not-valid-json")).rejects.toThrow();

    const sneakyBackup = JSON.stringify({
      safeMode: false,
      plugins: [
        {
          id: "coerced-plugin",
          name: "Coerced",
          source: "// @id coerced-plugin\n// @permissions ui\nreturn {};",
          enabled: "true",
          grantedPermissions: ["ui"],
        },
      ],
    });
    await pluginEngine.importBackup(sneakyBackup);
    const rec = pluginEngine.plugins.find((p) => p.id === "coerced-plugin");
    expect(rec).toBeTruthy();
    expect(rec?.enabled).toBe(false);
  });

  it("revoking/disabling a plugin while a DLP prompt is awaiting prevents the plugin from completing its action", async () => {
    await pluginEngine.init();
    const src = `
      // @id dlp-race-plugin
      // @name DLP Race Plugin
      // @permissions ui, messages.read, messages.send
      return {
        onSendMessage(ctx) {
          return { action: "modify", text: ctx.text + " [mutated]" };
        }
      };
    `;
    await pluginEngine.installFromSource(src, ["ui", "messages.read", "messages.send"], true);

    let dlpCalls = 0;
    let resolveDlp = (_decision: "once" | "deny" | "disable") => {};
    let notifyDlpEntered = () => {};
    const waitForDlp = () =>
      new Promise<void>((resolve) => {
        notifyDlpEntered = resolve;
      });
    registerPluginDlpHandler(
      () =>
        new Promise<"once" | "deny" | "disable">((resolve) => {
          dlpCalls += 1;
          resolveDlp = resolve;
          notifyDlpEntered();
        }),
    );

    // Positive control: when plugin remains enabled and user approves DLP ("once"), mutation applies.
    const firstEntered = waitForDlp();
    const allowedPromise = pluginEngine.runSendMessage({
      peerId: 7,
      chatKind: "user",
      text: "call me +79991234567",
      slot: "1",
    });
    await firstEntered;
    expect(dlpCalls).toBe(1);
    resolveDlp("once");
    const allowedRes = await allowedPromise;
    expect(allowedRes.action).toBe("modify");
    expect(allowedRes.text).toBe("call me +79991234567 [mutated]");

    // Race test: disable the plugin mid-await while DLP prompt is still open, then approve "once".
    const secondEntered = waitForDlp();
    const sendPromise = pluginEngine.runSendMessage({
      peerId: 7,
      chatKind: "user",
      text: "call me +79991234567",
      slot: "1",
    });
    await secondEntered;
    expect(dlpCalls).toBe(2);

    await pluginEngine.toggle("dlp-race-plugin", false);
    // Even if re-enabled before DLP resolves, the stale in-flight prompt must NOT revive.
    await pluginEngine.toggle("dlp-race-plugin", true);
    resolveDlp("once");

    const res = await sendPromise;
    expect(res.action).toBe("default");
    expect(res.text).toBeUndefined();
  });

  it("discards an in-flight hook result when the plugin is disabled before sandbox.callHook resolves", async () => {
    await pluginEngine.init();
    const src = `
      // @id async-hook-race
      // @name Async Hook Race
      // @permissions ui, messages.read, messages.send
      return {
        async onSendMessage(ctx) {
          await new Promise((r) => setTimeout(r, 40));
          return { action: "modify", text: ctx.text + " [late]" };
        }
      };
    `;
    await pluginEngine.installFromSource(src, ["ui", "messages.read", "messages.send"], true);

    const sendPromise = pluginEngine.runSendMessage({
      peerId: 9,
      chatKind: "user",
      text: "hello",
      slot: "1",
    });
    await pluginEngine.toggle("async-hook-race", false);
    const res = await sendPromise;
    expect(res.action).toBe("default");
    expect(res.text).toBeUndefined();
  });

  it("drops in-flight setSetting after reset() and serializes concurrent setSetting calls per plugin", async () => {
    await pluginEngine.init();
    const src = `
      // @id serial-settings-test
      // @name Serial Settings
      // @permissions ui
      return {};
    `;
    const installed = await pluginEngine.installFromSource(src, ["ui"], true);

    // 1. Concurrent setSetting calls on same plugin ID serialize so second always runs after first.
    const callOrder: string[] = [];
    const { api } = await import("../../ipc");
    let resolveFirst!: (rec: typeof installed) => void;
    const setSpy = vi.spyOn(api, "pluginsSetSetting").mockImplementation((_id, key, value) => {
      callOrder.push(`${key}=${String(value)}`);
      if (key === "x") {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        ...installed,
        settings: { x: 1, [key]: value },
      });
    });
    try {
      const p1 = pluginEngine.setSetting(installed.id, "x", 1);
      const p2 = pluginEngine.setSetting(installed.id, "y", 2);
      await vi.waitFor(() => expect(callOrder).toEqual(["x=1"]));
      resolveFirst({ ...installed, settings: { x: 1 } });
      await Promise.all([p1, p2]);
      expect(callOrder).toEqual(["x=1", "y=2"]);
      const rec = pluginEngine.plugins.find((p) => p.id === installed.id);
      expect(rec?.settings).toEqual({ x: 1, y: 2 });

      // 2. Pending setSetting resolving after reset() must NOT repopulate cleared registry.
      const pendingAfterReset = pluginEngine.setSetting(installed.id, "x", 99);
      await vi.waitFor(() => expect(callOrder).toEqual(["x=1", "y=2", "x=99"]));
      pluginEngine.reset();
      resolveFirst({ ...installed, settings: { x: 99 }, enabled: true });
      await expect(pendingAfterReset).rejects.toThrow();
      expect(pluginEngine.initialized).toBe(false);
      expect(pluginEngine.plugins.some((p) => p.id === installed.id)).toBe(false);
    } finally {
      setSpy.mockRestore();
    }
  });

  it("serializes overlapping setSafeMode transitions so the later snapshot wins", async () => {
    await pluginEngine.init();
    await pluginEngine.toggle("inline-calc", true);
    const { api } = await import("../../ipc");
    const callOrder: boolean[] = [];
    let resolveFirst!: (snap: { safeMode: boolean; plugins: typeof pluginEngine.plugins }) => void;
    const safeSpy = vi.spyOn(api, "pluginsSetSafeMode").mockImplementation((next) => {
      callOrder.push(next);
      if (callOrder.length === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        safeMode: next,
        plugins: pluginEngine.plugins.map((p) => ({ ...p })),
      });
    });
    try {
      const p1 = pluginEngine.setSafeMode(true);
      const p2 = pluginEngine.setSafeMode(false);
      await vi.waitFor(() => expect(callOrder).toEqual([true]));
      resolveFirst({
        safeMode: true,
        plugins: pluginEngine.plugins.map((p) => ({ ...p })),
      });
      await Promise.all([p1, p2]);
      expect(callOrder).toEqual([true, false]);
      expect(pluginEngine.safeMode).toBe(false);
      expect(pluginEngine.hasSendHooks).toBe(true);
    } finally {
      safeSpy.mockRestore();
    }
  });
});
