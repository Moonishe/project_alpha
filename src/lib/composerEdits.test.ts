import { describe, expect, it, vi } from "vitest";
import { wholeCharacters, replacement, toggleLines, toggleMarker, type ComposerEdit } from "./composerEdits";
import { composerLinkTarget, markupLoss, textUrlTargetOk, toMarkup } from "./ipc";

const apply = (source: string, edit: ComposerEdit) =>
  source.slice(0, edit.start) + edit.text + source.slice(edit.end);

describe("composer ranges", () => {
  it("keeps full grapheme boundaries when Intl.Segmenter is unavailable", async () => {
    vi.resetModules();
    vi.stubGlobal("Intl", { Segmenter: undefined });
    try {
      const { wholeCharacters: fallbackWholeCharacters } = await import("./composerEdits");
      for (const cluster of ["е\u0308", "👩‍💻", "🇷🇺", "👍🏽"]) {
        const text = `а${cluster}б`;
        for (let caret = 2; caret < cluster.length + 1; caret++) {
          expect(fallbackWholeCharacters(text, caret, caret)).toEqual({
            start: cluster.length + 1,
            end: cluster.length + 1,
          });
        }
        expect(fallbackWholeCharacters(text, 2, 3)).toEqual({ start: 1, end: cluster.length + 1 });
      }
      // Non-emoji ZWJ must NOT swallow the following base letter (#5).
      expect(fallbackWholeCharacters("a\u200Db", 2, 2)).toEqual({ start: 2, end: 2 });
      expect(fallbackWholeCharacters("a\u200Db", 1, 2)).toEqual({ start: 0, end: 2 });
      expect(fallbackWholeCharacters("👨\u200Db", 3, 3)).toEqual({ start: 3, end: 3 });
      expect(fallbackWholeCharacters("👨\u200Db", 1, 3)).toEqual({ start: 0, end: 3 });
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each(["е\u0308", "👩‍💻", "🇷🇺", "👍🏽", "❤️", "🧑🏼‍🚀"])("respects every caret and partial selection in %s", cluster => {
    const text = "а" + cluster + "б";
    const end = cluster.length + 1;
    for (let i = 1; i < end; i++) {
      const range = wholeCharacters(text, i, i);
      expect(range).toEqual(i === 1 ? { start: 1, end: 1 } : { start: end, end });
      for (let j = i + 1; j <= end; j++) {
        const edit = toggleMarker(text, i, j, "**");
        const formatted = apply(text, edit);
        expect(formatted).toBe("а**" + cluster + "**б");
        expect(formatted.slice(edit.selectStart, edit.selectEnd)).toBe(cluster);
        expect(apply(formatted, toggleMarker(formatted, edit.selectStart, edit.selectEnd, "**"))).toBe(text);
      }
    }
  });

  it("uses native Intl.Segmenter.containing without walking the full draft (#19)", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const containingSpy = vi.spyOn(Intl.Segmenter.prototype, "segment");
    try {
      const range = wholeCharacters("привет мир " + "x".repeat(500), 1, 4);
      expect(range).toEqual({ start: 1, end: 4 });
      expect(containingSpy).toHaveBeenCalledTimes(1);
      expect(seg).toBeTruthy();
    } finally {
      containingSpy.mockRestore();
    }
  });

  it("keeps offsets after a CRLF or CR paste", () => {
    const edit = replacement({ start: 1, end: 4 }, "1\r\n2\r3");
    expect(apply("абвгд", edit)).toBe("а1\n2\n3д");
    expect([edit.selectStart, edit.selectEnd]).toEqual([6, 6]);
  });

  it("toggles a selected wrapper and a collapsed empty pair", () => {
    const empty = toggleMarker("", 0, 0, "**");
    expect(empty).toMatchObject({ text: "****", selectStart: 2, selectEnd: 2 });
    expect(apply(empty.text, toggleMarker(empty.text, 2, 2, "**"))).toBe("");
    expect(apply("**а**б", toggleMarker("**а**б", 0, 5, "**"))).toBe("аб");
  });

  it("keeps blank lines and excludes an unselected line after a newline", () => {
    const text = "\nабв\n  \nгде\nёж";
    const first = toggleLines(text, 2, text.indexOf("ё"), "- ");
    const out = apply(text, first);
    expect(out).toBe("\n- абв\n  \n- где\nёж");
    expect(apply(out, toggleLines(out, first.selectStart, first.selectEnd, "- "))).toBe(text);
  });

  it("creates a marker on an empty last line and toggles it off at the caret", () => {
    const text = "abc\n";
    const edit = toggleLines(text, 4, 4, "## ");
    expect(apply(text, edit)).toBe("abc\n## ");
    expect(edit.selectStart).toBe(7);
    const undo = toggleLines("abc\n## ", 7, 7, "## ");
    expect(undo.selectStart).toBe(4);
    expect(apply("abc\n## ", undo)).toBe(text);
  });
});

describe("composer destinations", () => {
  it.each([
    [" example.org:8443/p(a)?q=(b)#c ", "https://example.org:8443/p%28a%29?q=%28b%29#c"],
    ["localhost:3000", "https://localhost:3000"],
    ["[::1]:8443/x", "https://[::1]:8443/x"],
    ["пример.рф:444/путь", "https://пример.рф:444/путь"],
    ["https://example.org/a%28b%29?q=a%20b", "https://example.org/a%28b%29?q=a%20b"],
    ["TG://resolve?domain=demo", "TG://resolve?domain=demo"],
    ["mailto:a@x,b@y?subject=hello", "mailto:a@x,b@y?subject=hello"],
    ["tel:+100", "tel:+100"],
  ])("preserves the destination of %s", (input, expected) => {
    expect(composerLinkTarget(input)).toBe(expected);
    expect(textUrlTargetOk(expected)).toBe(true);
  });

  it.each(["", "https://", "https:///path", "https://?x", "//hostname", "http://:22", "example.org:65536",
    "https://a(b)", "http://site.test/a b", "https://a\\b", "ftp://a", "javascript:1", "tg://", "tg:///user",
    "tg://?domain=a", "mailto:", "mailto:?subject=x", "mailto:a@b,", "tel:", "tel:+", "https://a/\u0000"])(
    "rejects %s", input => expect(composerLinkTarget(input)).toBeNull(),
  );

  it.each([["a(b(c))", "a(b(c))"], ["a(b", "a%28b"], ["a)b", "a%29b"], [")(", "%29%28"]])(
    "keeps stored text links with %s parseable when editing", (path, encoded) => {
      const spans = [{ kind: "textUrl", offset: 0, length: 1, target: "https://example.com/" + path }];
      expect(toMarkup("а хвост", spans)).toBe("[а](https://example.com/" + encoded + ") хвост");
      expect(markupLoss(spans)).toEqual([]);
    },
  );

  it("counts the expanded address in UTF-16 before accepting it", () => {
    const prefix = "https://a/";
    const target = prefix + "😀".repeat(1017) + "x(";
    expect(composerLinkTarget(target)?.length).toBe(2048);
    expect(composerLinkTarget(target + "x")).toBeNull();
    expect(textUrlTargetOk(target + "x")).toBe(false);
  });
});
