import { describe, expect, it } from "vitest";
import { applyDeletedReplyQuote } from "../deletedReplyQuote";

describe("applyDeletedReplyQuote", () => {
  it("keeps normal replyToId untouched for non-deleted targets", () => {
    expect(
      applyDeletedReplyQuote("Привет", { id: 42, deleted: false, text: "Ок" }, true),
    ).toEqual({
      text: "Привет",
      replyToId: 42,
      quotedDeleted: false,
    });
  });

  it("prepends blockquote with sanitized author and truncated snippet in groups when target is deleted", () => {
    const longText = "x".repeat(140);
    const res = applyDeletedReplyQuote(
      "Ответ",
      { id: 99, deleted: true, senderName: "Alice **Bot**", text: longText },
      true,
    );
    expect(res.quotedDeleted).toBe(true);
    expect(res.replyToId).toBeNull();
    expect(res.text.startsWith("> **Alice Bot**\n> ")).toBe(true);
    expect(res.text).toContain("…\n\nОтвет");
  });

  it("omits author line in DMs and falls back to media label when deleted message had empty text", () => {
    const res = applyDeletedReplyQuote(
      "Жаль",
      { id: 55, deleted: true, senderName: "Bob", text: "", kind: "voice" },
      false,
    );
    expect(res.quotedDeleted).toBe(true);
    expect(res.replyToId).toBeNull();
    expect(res.text).toBe("> [Голосовое сообщение]\n\nЖаль");
  });
});
