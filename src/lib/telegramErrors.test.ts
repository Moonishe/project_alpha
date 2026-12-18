import { describe, expect, it } from "vitest";
import { errorCategory, formatUiError, TELEGRAM_ERRORS } from "./telegramErrors";

describe("Telegram error catalog", () => {
  it("contains the feature RPC failures and stable user-facing categories", () => {
    expect(TELEGRAM_ERRORS).toHaveProperty("FLOOD_WAIT");
    expect(TELEGRAM_ERRORS).toHaveProperty("SLOWMODE_WAIT");
    expect(TELEGRAM_ERRORS).toHaveProperty("CHAT_WRITE_FORBIDDEN");
    expect(TELEGRAM_ERRORS).toHaveProperty("MEDIA_CAPTION_TOO_LONG");
    expect(TELEGRAM_ERRORS).toHaveProperty("MESSAGE_EDIT_TIME_EXPIRED");
    expect(TELEGRAM_ERRORS).toHaveProperty("BOT_RESPONSE_TIMEOUT");
    expect(TELEGRAM_ERRORS).toHaveProperty("INLINE_RESULT_EXPIRED");
    expect(TELEGRAM_ERRORS).toHaveProperty("FILE_PARTS_INVALID");
    expect(errorCategory("FLOOD_WAIT")).toBe("retryable");
    expect(errorCategory("CHAT_WRITE_FORBIDDEN")).toBe("permission");
    expect(errorCategory("MEDIA_CAPTION_TOO_LONG")).toBe("limit");
    expect(errorCategory("UNRECOGNIZED_RPC_CODE")).toBeNull();
  });

  it("formats retry waits in Russian and English without losing the duration", () => {
    const error = { code: "FLOOD_WAIT", message: "", waitSeconds: 61 };
    expect(formatUiError(error)).toContain("2 мин");
    expect(formatUiError(error, "en")).toContain("2 min");
    expect(formatUiError({ ...error, code: "SLOWMODE_WAIT" }, "en")).toBe("You can send another message in 2 min in this chat.");
  });

  it("never exposes a raw duration placeholder when the backend omits waitSeconds", () => {
    const error = { code: "FLOOD_WAIT", message: "", waitSeconds: null };
    expect(formatUiError(error)).not.toContain("{duration}");
    expect(formatUiError(error, "en")).not.toContain("{duration}");
    expect(formatUiError({ ...error, code: "SLOWMODE_WAIT" })).not.toContain("{duration}");
  });

  it("uses the selected translation and preserves an informative unknown-code fallback", () => {
    const error = { code: "PHONE_NUMBER_INVALID", message: "invalid phone", waitSeconds: null };
    expect(formatUiError(error)).toBe(TELEGRAM_ERRORS.PHONE_NUMBER_INVALID.ru);
    expect(formatUiError(error, "en")).toBe(TELEGRAM_ERRORS.PHONE_NUMBER_INVALID.en);
    expect(formatUiError({ ...error, code: "NEW_RPC_ERROR" })).toBe("invalid phone (NEW_RPC_ERROR)");
  });
});
