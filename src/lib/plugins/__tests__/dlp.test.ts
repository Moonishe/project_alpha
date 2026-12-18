import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkPluginOutboundDlp,
  DLP_PROMPT_TIMEOUT_MS,
  isDlpPromptExpired,
  registerPluginDlpHandler,
  scanPluginDlp,
  type PluginDlpDecision,
  type PluginDlpPrompt,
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

  it("detects a >32 KB JWT, scans dot-less eyJ floods linearly, and fails closed past 512 KB", async () => {
    const hugeJwt = `eyJ${"A".repeat(20_000)}.eyJ${"B".repeat(20_000)}.${"C".repeat(20)}`;
    expect(hugeJwt.length).toBeGreaterThan(32_768);
    const findings = scanPluginDlp(`prefix ${hugeJwt} suffix`);
    expect(findings.some((f) => f.kind === "jwt")).toBe(true);

    // 524 KB dot-less `eyJAAAAAAAAAA-` flood must finish in linear time (no O(n^2) regex blowup).
    const flood = "eyJAAAAAAAAAA-".repeat(37_449);
    const t0 = performance.now();
    expect(scanPluginDlp(flood)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(150);

    // Padding past 512 KB with a trailing private key must fail closed rather than auto-allowing.
    const paddedSecret = `${"x".repeat(512 * 1024)}\n-----BEGIN PRIVATE KEY-----`;
    const blocked = await checkPluginOutboundDlp("p1", "P1", "sendMessage", paddedSecret);
    expect(blocked.decision).toBe("deny");
  });

  it("marks timed-out DLP prompts expired, aborts their signal, and ignores stale approvals (R29-1)", async () => {
    vi.useFakeTimers();
    try {
      let capturedPrompt: PluginDlpPrompt | null = null;
      let resolveUi!: (d: PluginDlpDecision) => void;
      let abortEvents = 0;

      registerPluginDlpHandler((prompt) => {
        capturedPrompt = prompt;
        prompt.signal?.addEventListener("abort", () => {
          abortEvents += 1;
        });
        return new Promise<PluginDlpDecision>((resolve) => {
          resolveUi = resolve;
        });
      });

      const pending = checkPluginOutboundDlp("p1", "P1", "sendMessage", "Код входа: 54321");
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedPrompt).not.toBeNull();
      expect(isDlpPromptExpired(capturedPrompt!)).toBe(false);
      expect(capturedPrompt!.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(DLP_PROMPT_TIMEOUT_MS);
      const res = await pending;
      expect(res.decision).toBe("deny");
      expect(res.expired).toBe(true);
      expect(capturedPrompt!.expired).toBe(true);
      expect(capturedPrompt!.signal?.aborted).toBe(true);
      expect(isDlpPromptExpired(capturedPrompt!)).toBe(true);
      expect(abortEvents).toBe(1);

      // Stale decision submitted after timeout must not override deny.
      resolveUi("once");
      await Promise.resolve();
      expect(res.decision).toBe("deny");
    } finally {
      vi.useRealTimers();
    }
  });
});
