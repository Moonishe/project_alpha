import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileLinearRegex } from "./linearRegex";
import {
  cleanTextUrls,
  getTrackingCleaner,
  parseFilter,
  parseTimeUpdated,
  resetTrackingFilter,
  trackingFilterDate,
  updateTrackingFilter,
} from "./urlCleaner";
import bundledText from "./assets/adguard_url_tracking.txt?raw";
import mainSource from "../views/Main.svelte?raw";
import settingsModalSource from "./SettingsModal.svelte?raw";

// The download path goes through the Rust plugin; the test only needs to
// control its response and inspect the client options it was called with.
const http = vi.hoisted(() => ({ fetch: vi.fn(), profiles: vi.fn() }));
vi.mock("./publicAssets", () => ({
  fetchTrackingFilterText: http.fetch,
  fetchExteraProfilesText: http.profiles,
}));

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

  it("skips three separated unbounded quantifiers (cubic backtracking)", () => {
    expect(parseFilter("*$removeparam=/.*a.*b.*c/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/.+x.+y.+z/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/(.*a)(.*b)(.*c)/").ruleCount).toBe(0);
    expect(parseFilter("*$removeparam=/(?:.*a)(?:.*b)(?:.*c)/").ruleCount).toBe(0);
  });

  it("matches a bracketed IPv6 host", () => {
    const cleaner = parseFilter("||[::1]^$removeparam=utm_source");
    expect(cleaner.ruleCount).toBe(1);
    expect(cleaner.clean("http://[::1]:8080/p?utm_source=x&id=1")).toBe(
      "http://[::1]:8080/p?id=1",
    );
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

describe("UrlCleaner host index", () => {
  it("finds an exact-host rule for the host itself and for its subdomains", () => {
    const cleaner = parseFilter("||example.com^$removeparam=x");
    expect(cleaner.clean("https://example.com/?x=1")).toBe("https://example.com/");
    expect(cleaner.clean("https://sub.example.com/?x=1")).toBe("https://sub.example.com/");
  });

  it("still tries a wildcard-host rule against every host", () => {
    const cleaner = parseFilter("||*.example.com^$removeparam=utm_source");
    expect(cleaner.clean("https://a.b.example.com/p?utm_source=x&id=1")).toBe(
      "https://a.b.example.com/p?id=1",
    );
    expect(cleaner.clean("https://example.com/p?utm_source=x")).toBe(
      "https://example.com/p?utm_source=x",
    );
  });

  it("matches a rule host regardless of case", () => {
    const cleaner = parseFilter("||Example.COM^$removeparam=utm_source");
    expect(cleaner.clean("https://EXAMPLE.com/p?utm_source=x&id=1")).toBe(
      "https://EXAMPLE.com/p?id=1",
    );
  });

  it("applies the path pattern of an exact-host rule", () => {
    const cleaner = parseFilter("||example.com/p^$removeparam=utm_source");
    expect(cleaner.clean("https://example.com/p?utm_source=x")).toBe("https://example.com/p");
    expect(cleaner.clean("https://example.com/q?utm_source=x")).toBe(
      "https://example.com/q?utm_source=x",
    );
  });

  it("reaches an exception rule from a subdomain bucket", () => {
    // The global rule would strip utm_source everywhere; only the suffix walk
    // that reaches the example.com bucket can find the exception.
    const cleaner = parseFilter("*$removeparam=utm_source\n@@||example.com^$removeparam");
    expect(cleaner.clean("https://sub.example.com/?utm_source=x")).toBe(
      "https://sub.example.com/?utm_source=x",
    );
    expect(cleaner.clean("https://other.org/?utm_source=x")).toBe("https://other.org/");
  });

  it("walks every dot level of a nested subdomain", () => {
    const cleaner = parseFilter("||example.com^$removeparam=x");
    expect(cleaner.clean("https://a.b.example.com/?x=1")).toBe("https://a.b.example.com/");
  });

  it("counts bucketed and global rules together", () => {
    const cleaner = parseFilter(
      ["||example.com^$removeparam=x", "*$removeparam=/^y/", "||*.z^$removeparam=q"].join("\n"),
    );
    expect(cleaner.ruleCount).toBe(3);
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

describe("tracking filter download", () => {
  const OVERRIDE_KEY = "adguard_url_tracking_override";
  const DOWNLOADED = "! TimeUpdated: 2999-01-01T00:00:00Z\n||example.com^$removeparam=utm_source\n";

  let store: Map<string, string>;

  beforeEach(() => {
    http.fetch.mockReset();
    store = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => store.delete(key),
    });
    // Every test starts from the bundled source, whatever the previous one did.
    resetTrackingFilter();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shares one download across concurrent refreshes and allows retry after failure", async () => {
    http.fetch.mockRejectedValueOnce(new Error("offline"));
    const attempts = await Promise.allSettled([updateTrackingFilter(), updateTrackingFilter()]);
    expect(attempts.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(http.fetch).toHaveBeenCalledTimes(1);
    http.fetch.mockResolvedValueOnce(DOWNLOADED);
    await expect(updateTrackingFilter()).resolves.toMatchObject({ updated: true });
    expect(http.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not reinstall the downloaded list after a manual reset", async () => {
    let finish!: (response: string) => void;
    http.fetch.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    const pending = updateTrackingFilter();
    resetTrackingFilter();
    finish(DOWNLOADED);
    await pending.catch(() => {});
    expect(store.has(OVERRIDE_KEY)).toBe(false);
    expect(getTrackingCleaner()?.ruleCount).toBeGreaterThan(500);
  });

  it("reports a failed reset and keeps the previous filter active", async () => {
    http.fetch.mockResolvedValueOnce(DOWNLOADED);
    await updateTrackingFilter();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: () => { throw new DOMException("write blocked", "InvalidStateError"); },
    });
    expect(() => resetTrackingFilter()).toThrow();
    expect(store.get(OVERRIDE_KEY)).toBe(DOWNLOADED);
    expect(getTrackingCleaner()?.ruleCount).toBe(1);
  });

  it("rejects when localStorage cannot persist the update and keeps the active filter", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: () => { throw new DOMException("quota", "QuotaExceededError"); },
      removeItem: (key: string) => store.delete(key),
    });
    http.fetch.mockResolvedValue(DOWNLOADED);

    await expect(updateTrackingFilter()).rejects.toThrow(
      "Не удалось сохранить обновлённый фильтр",
    );

    // The downloaded source (one rule) must not replace the bundled one.
    expect(getTrackingCleaner()?.ruleCount).toBeGreaterThan(500);
    expect(trackingFilterDate()).toBe(parseTimeUpdated(bundledText));
    expect(store.has(OVERRIDE_KEY)).toBe(false);
  });

  it("downloads the filter through the fixed Rust asset command", async () => {
    http.fetch.mockResolvedValue(DOWNLOADED);

    await updateTrackingFilter();

    expect(http.fetch).toHaveBeenCalledOnce();
  });
  it("defers loading rules until a message contains a URL with query parameters", async () => {
    vi.resetModules();
    const fresh = await import("./urlCleaner");
    const get = vi.spyOn(localStorage, "getItem");
    const plain = "Что нового? https://example.com/path#about";
    expect(fresh.cleanTextUrls(plain)).toBe(plain);
    expect(fresh.cleanTrackingUrl("https://example.com")).toBe("https://example.com");
    expect(get).not.toHaveBeenCalled();
    store.set(OVERRIDE_KEY, DOWNLOADED);
    expect(fresh.cleanTextUrls("https://example.com/?utm_source=ad&keep=x")).toBe("https://example.com/?keep=x");
    expect(get).toHaveBeenCalledWith(OVERRIDE_KEY);
  });

  it("reads trackingFilterDate without eagerly compiling the full rule filter", async () => {
    vi.resetModules();
    const fresh = await import("./urlCleaner");
    expect(fresh.trackingFilterDate()).toBe(parseTimeUpdated(bundledText));
    store.set(OVERRIDE_KEY, DOWNLOADED);
    expect(fresh.trackingFilterDate()).toBe(parseTimeUpdated(DOWNLOADED));
  });

  it("returns null from trackingFilterDate after loading a valid override without TimeUpdated", async () => {
    vi.resetModules();
    store.set(OVERRIDE_KEY, "||example.com^$removeparam=utm_source\n");
    const fresh = await import("./urlCleaner");
    expect(fresh.getTrackingCleaner()?.ruleCount).toBe(1);
    expect(fresh.trackingFilterDate()).toBeNull();
  });
});

describe("Main tracking filter reset", () => {
  it("disables «Сбросить» while a refresh is running", () => {
    expect(settingsModalSource).toMatch(/onclick=\{onresetFilter\}\s+disabled=\{filterBusy\}/);
  });

  it("guards resetFilter against a click that lands while the refresh is busy", () => {
    expect(mainSource).toMatch(/function resetFilter\(\)\s*\{\s*if \(filterBusy\)\s+return;/);
  });

  it("anchors host+path rules and handles adversarial globs and trailing parens in linear time", () => {
    const pathCleaner = parseFilter("||example.com/checkout$removeparam=token");
    expect(pathCleaner.clean("https://example.com/checkout?token=1&keep=2")).toBe(
      "https://example.com/checkout?keep=2",
    );
    expect(pathCleaner.clean("https://example.com/other/checkout?token=1&keep=2")).toBe(
      "https://example.com/other/checkout?token=1&keep=2",
    );

    const evilGlob = parseFilter("||example.com/*a*a*a*a*a*a*a*a*a*b$removeparam=utm_source");
    const longUrl = `https://example.com/${"a".repeat(2000)}c?utm_source=x`;
    const t0 = performance.now();
    expect(evilGlob.clean(longUrl)).toBe(longUrl);
    expect(performance.now() - t0).toBeLessThan(250);

    // Long repeated literal after `*` must also stay linear (no O(k^2) fallback rescan).
    const longLiteralGlob = parseFilter(`||example.com/*${"a".repeat(2000)}b$removeparam=utm_source`);
    const longLiteralUrl = `https://example.com/${"a".repeat(4000)}c?utm_source=x`;
    const tLit = performance.now();
    expect(longLiteralGlob.clean(longLiteralUrl)).toBe(longLiteralUrl);
    expect(performance.now() - tLit).toBeLessThan(250);

    const trailingParens = `https://example.com/path${")".repeat(20_000)}`;
    const t1 = performance.now();
    expect(cleanTextUrls(trailingParens, (u) => pathCleaner.clean(u))).toBe(trailingParens);
    expect(performance.now() - t1).toBeLessThan(250);
  });

  it("rejects exponential optional-quantifier regexes, handles wildcard hosts linearly, and honors ~document", () => {
    // 40 optional atoms and 8 bounded repetitions would both cause exponential backtracking if accepted.
    const optionalBomb = parseFilter(`$removeparam=/^x=${"a?".repeat(40)}b$/`);
    expect(optionalBomb.ruleCount).toBe(0);
    const boundedBomb = parseFilter(`$removeparam=/^x=${"a{0,63}".repeat(8)}b$/`);
    expect(boundedBomb.ruleCount).toBe(0);

    // Even accepted 2-quantifier patterns like `/a+aa+$/` execute on the linear-time
    // Thompson NFA with zero backtracking (no O(L^3) freeze on 3500 `a`s).
    const twoQuant = parseFilter("$removeparam=/a+aa+$/");
    const longParamUrl = `https://example.com/?x=${"a".repeat(3500)}!`;
    const tNfa = performance.now();
    expect(twoQuant.clean(longParamUrl)).toBe(longParamUrl);
    expect(performance.now() - tNfa).toBeLessThan(150);

    // Linear NFA compiler safety & ECMAScript semantics edge cases:
    expect(compileLinearRegex("(".repeat(20_000) + "a" + ")".repeat(20_000))).toBeNull();
    expect(compileLinearRegex("[" + "a".repeat(100_000) + "]")).toBeNull();
    expect(compileLinearRegex("^\\x61$")).toBeNull();
    expect(compileLinearRegex("^\\u0061$")).toBeNull();
    expect(compileLinearRegex("^[\\b]$")).toBeNull();
    expect(compileLinearRegex("^[Z-a]$", "i")?.test("z")).toBe(true);
    expect(compileLinearRegex("^é$", "i")?.test("É")).toBe(true);
    expect(compileLinearRegex("^[]]$")?.test("]")).toBe(false);
    expect(compileLinearRegex("^[^]$")?.test("x")).toBe(true);
    expect(compileLinearRegex("^\\S$")?.test("\u2028")).toBe(false);
    expect(compileLinearRegex("^\\s$")?.test("\u2028")).toBe(true);

    // Adversarial wildcard host glob must evaluate in linear time without freezing.
    const wildcardHost = parseFilter("||*a*a*a*a*a*a*a*a*b^$removeparam=x");
    const evilHostUrl = `https://${"a".repeat(60)}.com/?x=1`;
    const t0 = performance.now();
    expect(wildcardHost.clean(evilHostUrl)).toBe(evilHostUrl);
    expect(performance.now() - t0).toBeLessThan(150);
    // Legitimate wildcard host still matches and strips on subdomain boundary.
    const validWild = parseFilter("||sub*.example.com^$removeparam=utm");
    expect(validWild.clean("https://a.sub42.example.com/?utm=1&keep=2")).toBe(
      "https://a.sub42.example.com/?keep=2",
    );

    // Negated document modifier excludes navigation URLs.
    const negDoc = parseFilter("||example.com^$removeparam=token,~document");
    expect(negDoc.ruleCount).toBe(0);
    expect(negDoc.clean("https://example.com/?token=required")).toBe(
      "https://example.com/?token=required",
    );
  });
});
