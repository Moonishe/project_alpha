import { describe, expect, it } from "vitest";
import { cleanTextUrls, parseFilter, parseTimeUpdated } from "./urlCleaner";
import bundledText from "./assets/adguard_url_tracking.txt?raw";

describe("AdGuard rule parser", () => {
  it("keeps a literal removeparam rule", () => {
    expect(parseFilter("||example.com^$removeparam=utm_source").ruleCount).toBe(1);
  });

  it("keeps a regex removeparam rule with flags", () => {
    expect(parseFilter("*$removeparam=/^fbclid/i").ruleCount).toBe(1);
  });

  it("keeps an exception rule with All params", () => {
    expect(parseFilter("@@||example.com^$removeparam").ruleCount).toBe(1);
  });

  it("keeps a rule with domain include/exclude", () => {
    expect(
      parseFilter("||example.com^$removeparam,domain=example.com|~sub.example.com").ruleCount,
    ).toBe(1);
  });

  it("drops a rule with a non-document content type", () => {
    expect(parseFilter("||x.com^$removeparam,script").ruleCount).toBe(0);
  });

  it("drops a rule with a redirect modifier", () => {
    expect(parseFilter("||x.com^$removeparam,redirect=").ruleCount).toBe(0);
  });

  it("skips a full-URL regex with a nested quantifier", () => {
    expect(parseFilter("/(a+)+/$removeparam").ruleCount).toBe(0);
  });

  it("skips a parameter regex with a nested quantifier", () => {
    expect(parseFilter("*$removeparam=/(?:utm_\\w+)+/").ruleCount).toBe(0);
  });

  it("skips a repeated group with ambiguous alternation", () => {
    expect(parseFilter("/(a|aa)+/$removeparam").ruleCount).toBe(0);
  });

  it("skips a parameter regex with adjacent unbounded quantifiers", () => {
    expect(parseFilter("*$removeparam=/a*a*/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/.*.*/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/\\d+\\d+/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/.*.*.*/").ruleCount).toBe(0);
  });

  it("skips adjacent unbounded quantifiers even when lazy", () => {
    expect(parseFilter("*$removeparam=/a*?a*?/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/\\d+?\\d+?/").ruleCount).toBe(0);
  });

  it("keeps separated or bounded quantifiers", () => {
    expect(parseFilter("*$removeparam=/\\w+_\\d+/").ruleCount).toBe(1);
    expect(parseFilter("*$removeparam=/a{6}b{6}/").ruleCount).toBe(1);
    expect(parseFilter("*$removeparam=/^utm_custom\\d+/").ruleCount).toBe(1);
    expect(parseFilter("*$removeparam=/a{6}a*/").ruleCount).toBe(1);
    expect(parseFilter("*$removeparam=/a*_b*/").ruleCount).toBe(1);
  });

  it("collapses redundant host-glob wildcards without changing matching", () => {
    const cleaner = parseFilter("||**.example.com^$removeparam=utm_source");
    expect(cleaner.ruleCount).toBe(1);
    expect(cleaner.clean("https://a.b.example.com/p?utm_source=x&id=1")).toBe(
      "https://a.b.example.com/p?id=1",
    );
  });

  it("drops cosmetic rules", () => {
    expect(parseFilter("example.com##.banner").ruleCount).toBe(0);
  });

  it("drops comments and headers", () => {
    expect(parseFilter("! a comment\n[Adblock Plus 2.0]\n").ruleCount).toBe(0);
  });
});

describe("UrlCleaner", () => {
  const cleaner = parseFilter(
    [
      "||example.com^$removeparam=utm_source",
      "*$removeparam=/^fbclid/i",
      "@@||keep.example.com^$removeparam",
    ].join("\n"),
  );

  it("strips a tracking param, keeps the rest and the fragment", () => {
    expect(cleaner.clean("https://example.com/p?utm_source=a&id=7#frag")).toBe(
      "https://example.com/p?id=7#frag",
    );
  });

  it("strips a regex-matched param on any host", () => {
    expect(cleaner.clean("https://other.org/x?FBclid=abc&ok=1")).toBe(
      "https://other.org/x?ok=1",
    );
  });

  it("an exception host keeps all params", () => {
    expect(cleaner.clean("https://keep.example.com/?utm_source=a")).toBe(
      "https://keep.example.com/?utm_source=a",
    );
  });

  it("All-param removal strips the query delimiter when nothing is kept", () => {
    const all = parseFilter("||example.com^$removeparam");
    expect(all.clean("https://example.com/?utm_source=a")).toBe("https://example.com/");
  });

  it("identity for a host without rules", () => {
    const only = parseFilter("||example.com^$removeparam=utm_source");
    expect(only.clean("https://other.org/?utm_source=a")).toBe("https://other.org/?utm_source=a");
  });

  it("identity when there is nothing to drop", () => {
    expect(cleaner.clean("https://example.com/p?id=7")).toBe("https://example.com/p?id=7");
  });

  it("identity for non-http schemes", () => {
    expect(cleaner.clean("ftp://example.com/?utm_source=a")).toBe(
      "ftp://example.com/?utm_source=a",
    );
  });

  it("leaves an oversized URL unchanged instead of running synchronous regex rules", () => {
    const oversized = `https://example.com/${"a".repeat(10_000)}?utm_source=a`;
    expect(parseFilter("/a+$/$removeparam\n||example.com^$removeparam=utm_source").clean(oversized)).toBe(
      oversized,
    );
  });

  it("preserves port and userinfo", () => {
    expect(cleaner.clean("https://user@example.com:8443/p?utm_source=a")).toBe(
      "https://user@example.com:8443/p",
    );
  });

  it("domain include/exclude gates the rule", () => {
    const gated = parseFilter(
      "||example.com^$removeparam,domain=example.com|~sub.example.com",
    );
    expect(gated.clean("https://example.com/?utm_source=a")).toBe("https://example.com/");
    expect(gated.clean("https://sub.example.com/?utm_source=a")).toBe(
      "https://sub.example.com/?utm_source=a",
    );
  });
});

describe("cleanTextUrls", () => {
  const clean = parseFilter("||example.com^$removeparam=utm_source").clean;

  it("cleans only matched URL substrings, keeps everything else byte-identical", () => {
    const text = "see https://example.com/?utm_source=a and https://keep.org/x ok";
    expect(cleanTextUrls(text, clean)).toBe(
      "see https://example.com/ and https://keep.org/x ok",
    );
  });

  it("text without URLs is unchanged", () => {
    const text = "просто текст, 12345 и символы: <>\"'";
    expect(cleanTextUrls(text, clean)).toBe(text);
  });

  it("trailing sentence punctuation survives the clean", () => {
    const fb = parseFilter("||site.com^$removeparam=fbclid").clean;
    expect(cleanTextUrls("see https://site.com/?fbclid=x, ok", fb)).toBe("see https://site.com/, ok");
    expect(cleanTextUrls("link https://site.com/?fbclid=x.", fb)).toBe("link https://site.com/.");
  });

  it("a wiki-style closing paren stays part of the URL", () => {
    const wiki = parseFilter("||wiki.org^$removeparam=utm_source").clean;
    expect(cleanTextUrls("https://wiki.org/A_(b)?utm_source=x", wiki)).toBe("https://wiki.org/A_(b)");
    // A lone trailing paren IS punctuation.
    expect(cleanTextUrls("(https://site.com/p)", parseFilter("*$removeparam").clean)).toBe("(https://site.com/p)");
  });
});

describe("bundled filter", () => {
  it("parses more than 500 rules", () => {
    expect(parseFilter(bundledText).ruleCount).toBeGreaterThan(500);
  });

  it("has a TimeUpdated header", () => {
    expect(parseTimeUpdated(bundledText)).not.toBeNull();
  });
});