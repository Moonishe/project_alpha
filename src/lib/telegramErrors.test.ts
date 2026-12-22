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

  it("uses the selected translation and hides raw messages for unknown codes", () => {
    const error = { code: "PHONE_NUMBER_INVALID", message: "invalid phone", waitSeconds: null };
    expect(formatUiError(error)).toBe(TELEGRAM_ERRORS.PHONE_NUMBER_INVALID.ru);
    expect(formatUiError(error, "en")).toBe(TELEGRAM_ERRORS.PHONE_NUMBER_INVALID.en);
    expect(formatUiError({ ...error, code: "NEW_RPC_ERROR" })).toBe(
      "Не удалось выполнить действие. Повторите. Код ошибки: NEW_RPC_ERROR",
    );
    expect(formatUiError({ ...error, code: "NEW_RPC_ERROR" })).not.toContain("invalid phone");
    expect(formatUiError({ ...error, code: "NEW_RPC_ERROR" }, "en")).toBe(
      "The action failed. Try again. Error code: NEW_RPC_ERROR",
    );
    expect(formatUiError({ ...error, code: "bad code" })).toContain("UNKNOWN_ERROR");
  });

  it("preserves the confirmed count when only part of a delete request succeeds", () => {
    const error = {
      code: "PARTIAL_DELETE",
      message: "Удалено 100 из 101 сообщений: server failure",
      waitSeconds: null,
    };
    expect(formatUiError(error)).toBe(
      "Удалено 100 из 101 сообщений. Некоторые сообщения не удалось удалить.",
    );
    expect(formatUiError(error, "en")).toBe(
      "Deleted 100 of 101 messages. Some messages could not be deleted.",
    );
    expect(formatUiError(error)).not.toContain("server failure");
    const cacheError = {
      code: "PARTIAL_DELETE_CACHE_FAILED",
      message: "Удалено 100 из 101 сообщений, но не удалось обновить локальный кэш: db failure",
      waitSeconds: null,
    };
    expect(formatUiError(cacheError)).toBe(
      "Удалено 100 из 101 сообщений, но локальный список не обновился. Обновите его.",
    );
    expect(formatUiError(cacheError)).not.toContain("db failure");
  });
});
