import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import packed from "../assets/adguard_url_tracking.txt?rules";
// Read the SOURCE asset directly: a `?raw` import is already stripped by the
// build plugin under vitest, so only the raw file can prove byte-identity.
const bundled = readFileSync(
  new URL("../assets/adguard_url_tracking.txt", import.meta.url),
  "utf-8",
);
// The build plugin is plain JavaScript with no ambient types; the strip
// function itself is what these tests pin.
// @ts-ignore -- untyped .js build plugin
import { stripFilterComments } from "../../../vite-plugin-adguard-filter.js";

function split(text: string): string[] {
  return text.split(/\r\n|\n|\r/);
}

/** Non-comment, non-blank lines in their original order. */
function ruleLines(text: string): string[] {
  return split(text).filter((line) => line.trim() !== "" && !line.trim().startsWith("!"));
}

describe("stripFilterComments", () => {
  it("keeps the TimeUpdated header and rule lines, dropping comments and blanks", () => {
    const text = [
      "! Title: AdGuard URL Tracking filter",
      "! TimeUpdated: 2026-01-02T03:04:05Z",
      "",
      "||a.example^$removeparam=utm_source",
      "! a plain comment",
      "||b.example^$removeparam=fbclid",
      "",
    ].join("\r\n");

    expect(stripFilterComments(text)).toBe(
      "! TimeUpdated: 2026-01-02T03:04:05Z\n" +
        "||a.example^$removeparam=utm_source\n" +
        "||b.example^$removeparam=fbclid",
    );
  });

  it("still recognises comments and the header after leading whitespace", () => {
    const text = [
      "   ! Title: indented comment",
      "  ! TimeUpdated: 2026-01-02T03:04:05Z",
      "||c.example^",
    ].join("\n");

    // The header is kept verbatim (leading spaces included); the indented
    // comment is dropped and the rule survives untouched.
    expect(stripFilterComments(text)).toBe(
      "  ! TimeUpdated: 2026-01-02T03:04:05Z\n||c.example^",
    );
  });

  it("is idempotent", () => {
    const once = stripFilterComments(bundled);
    expect(stripFilterComments(once)).toBe(once);
  });

  it("keeps every rule of the bundled filter byte-identical", () => {
    const stripped = stripFilterComments(bundled);
    const rules = ruleLines(bundled);

    // Only whole lines are removed: the rule sequence is exactly the source's.
    expect(ruleLines(stripped)).toEqual(rules);
    // No blank lines and no comments survive, except the single TimeUpdated
    // header (which is still the last `!` line rather than a rule).
    expect(split(stripped).every((line) => line.trim() !== "")).toBe(true);
    const comments = split(stripped).filter((line) => line.trim().startsWith("!"));
    expect(comments).toHaveLength(1);
    expect(packed.text()).toBe(stripped);
    expect(packed.header).toBe(comments[0]);
    expect(comments[0]).toMatch(/^!\s*TimeUpdated:/);
    // Byte-for-byte: the header is unchanged and rules join with "\n".
    expect(stripped).toBe(`${comments[0]}\n${rules.join("\n")}`);
  });
});