import { describe, expect, it } from "vitest";
import { firstPreviewUrl, previewDefaults, previewForText } from "../linkPreview";

describe("link preview draft choices", () => {
  it("keeps credentials, code and unfinished URLs away from preview requests", () => {
    expect(firstPreviewUrl("`https://secret.test` ```https://hidden.test``` https://user:pass@private.test https://example.com/a(b)." )).toBe("https://example.com/a(b)");
    expect(firstPreviewUrl("https:// https://user:pass@host.test")).toBeNull();
    expect(firstPreviewUrl("[site](https://example.com/path)" )).toBe("https://example.com/path");
  });
  it("takes an independent send snapshot and discards a rewritten URL", () => {
    const choice = { ...previewDefaults("https://example.com"), disabled: true, aboveText: true, mediaSize: "small" };
    const sent = previewForText("https://example.com text", choice);
    choice.disabled = false;
    expect(sent?.disabled).toBe(true);
    expect(previewForText("https://different.test", choice)).toBeUndefined();
  });
});
