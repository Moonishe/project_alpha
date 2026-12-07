import { afterEach, describe, expect, it } from "vitest";
import {
  checkPluginOutboundDlp,
  registerPluginDlpHandler,
  scanPluginDlp,
} from "../dlp";

describe("plugin DLP secret, phone & login-code protection", () => {
  afterEach(() => {
    registerPluginDlpHandler(null);
  });

  it("detects API tokens, private keys, phones, and 5-digit Telegram login codes", () => {
    expect(scanPluginDlp("Привет, обычное сообщение 42")).toEqual([]);

    const botToken = scanPluginDlp("123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi");
    expect(botToken.some((f) => f.kind === "api_key")).toBe(true);

    const phone = scanPluginDlp("Мой номер +7 (999) 123-45-67");
    expect(phone.some((f) => f.kind === "phone")).toBe(true);

    const loginCode = scanPluginDlp("Код входа Telegram: 58392");
    expect(loginCode.some((f) => f.kind === "telegram_code")).toBe(true);

    const bareCode = scanPluginDlp("58392");
    expect(bareCode.some((f) => f.kind === "telegram_code")).toBe(true);

    const pk = scanPluginDlp("-----BEGIN RSA PRIVATE KEY-----\nABC");
    expect(pk.some((f) => f.kind === "private_key")).toBe(true);
  });

  it("fails closed when no UI handler is attached and forwards decisions when registered", async () => {
    const blocked = await checkPluginOutboundDlp(
      "leak-bot",
      "Leak Bot",
      "sendMessage",
      "Код входа: 91234",
    );
    expect(blocked.decision).toBe("deny");
    expect(blocked.findings.length).toBeGreaterThan(0);

    registerPluginDlpHandler(async () => "once");
    const allowedOnce = await checkPluginOutboundDlp(
      "leak-bot",
      "Leak Bot",
      "copyToClipboard",
      "+7 900 555 35 35",
    );
    expect(allowedOnce.decision).toBe("once");

    registerPluginDlpHandler(async () => "disable");
    const disabled = await checkPluginOutboundDlp(
      "leak-bot",
      "Leak Bot",
      "insertDraft",
      "sk-testtoken1234567890abcdef",
    );
    expect(disabled.decision).toBe("disable");
  });

  it("detects secrets even when padded past 32 KB", () => {
    const padded = " ".repeat(40_000) + "sk-abcdefghijklmnopqrstuvwxyz123456";
    const findings = scanPluginDlp(padded);
    expect(findings.some((f) => f.kind === "api_key")).toBe(true);
  });

  it("detects long secrets straddling a 32 KB chunk boundary", () => {
    const straddling = " ".repeat(32_700) + "sk-" + "a".repeat(300);
    const findings = scanPluginDlp(straddling);
    expect(findings.some((f) => f.kind === "api_key")).toBe(true);
  });

  it("detects whitespace-padded 5-digit login codes and denies pending prompts when handler unregisters", async () => {
    const paddedCode = " ".repeat(80) + "54321" + " ".repeat(80);
    expect(scanPluginDlp(paddedCode).some((f) => f.kind === "telegram_code")).toBe(true);

    registerPluginDlpHandler(() => new Promise(() => {}));
    const pending = checkPluginOutboundDlp("p1", "P1", "sendMessage", "Код входа: 54321");
    registerPluginDlpHandler(null);
    const settled = await pending;
    expect(settled.decision).toBe("deny");
  });

  it("detects a phone number even after an earlier >15-digit numeric ID and fails closed on sync throw", async () => {
    const text = "Order 12345678901234567890 contact +7 (999) 123-45-67";
    expect(scanPluginDlp(text).some((f) => f.kind === "phone")).toBe(true);

    registerPluginDlpHandler(() => {
      throw new Error("sync boom");
    });
    const res = await checkPluginOutboundDlp("p1", "P1", "sendMessage", text);
    expect(res.decision).toBe("deny");
  });
});
