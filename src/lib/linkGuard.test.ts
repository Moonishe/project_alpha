import { afterEach, describe, expect, it, vi } from "vitest";
import type { Entity } from "./ipc";
import {
  assessLinkForOpen,
  assessWebLink,
  cleanTextWithEntities,
  describeLinkReasons,
  extractUrlsFromTextAndEntities,
  isPrivateOrLocalHost,
  openCheckedLink,
  parseDomainListSnapshot,
  registrableDomain,
} from "./linkGuard";
import { cleanUrlForOpen, parseFilter } from "./urlCleaner";

describe("assessLinkForOpen", () => {
  const request = { href: "https://example.com/docs?utm_source=tg", label: "other.com" };

  it("keeps the original decision when the address is unchanged or cleanup changes its target", () => {
    const original = assessWebLink(request);
    for (const href of [request.href, "https://other.example/docs", "https://example.com/", "invalid"]) {
      expect(assessLinkForOpen(request, {}, () => href)).toEqual(original);
    }
    const clean = vi.fn();
    expect(assessLinkForOpen({ href: "" }, {}, clean)).toEqual({ kind: "reject" });
    expect(clean).not.toHaveBeenCalled();
  });

  it("checks the cleaned URL with the original label and options", () => {
    const href = "https://example.com/docs";
    const opts = { mode: "strict" } as const;
    const decision = assessLinkForOpen(request, opts, () => href);
    expect(decision).toEqual(assessWebLink({ ...request, href }, opts));
    expect(decision.kind).toBe("confirm");
  });
});

describe("linkGuard assessWebLink", () => {
  it("allows normal URLs with no false positives", () => {
    expect(assessWebLink({ href: "https://example.com/path?a=1#frag" })).toEqual({
      kind: "allow",
      href: "https://example.com/path?a=1#frag",
    });
    expect(
      assessWebLink({
        href: "https://example.com/path",
        label: "https://example.com/other",
      }),
    ).toEqual({
      kind: "allow",
      href: "https://example.com/path",
    });
  });

  it("does not flag ordinary prose or spoiler labels as label-host-mismatch", () => {
    for (const label of ["Подробнее", "нажми сюда", "Открыть документ", "report.pdf", "v1.2"]) {
      expect(assessWebLink({ href: "https://example.com/docs", label })).toEqual({
        kind: "allow",
        href: "https://example.com/docs",
      });
    }
  });

  it("rejects unsafe schemes even in off mode or with allowlist", () => {
    for (const href of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "file:///etc/passwd", "  "]) {
      expect(assessWebLink({ href })).toEqual({ kind: "reject" });
      expect(assessWebLink({ href }, { mode: "off", allowlist: ["alert", "example.com"] })).toEqual({
        kind: "reject",
      });
    }
  });

  it("allows mailto, tel, and tg routes directly", () => {
    expect(assessWebLink({ href: "mailto:user@example.com" })).toEqual({
      kind: "allow",
      href: "mailto:user@example.com",
    });
    expect(assessWebLink({ href: "tel:+123456789" })).toEqual({
      kind: "allow",
      href: "tel:+123456789",
    });
    expect(assessWebLink({ href: "tg://resolve?domain=project_alpha" })).toEqual({
      kind: "allow",
      href: "tg://resolve?domain=project_alpha",
    });
  });

  it("flags label-host-mismatch when visible label looks like another domain or private-suffix subdomain", () => {
    const d1 = assessWebLink({
      href: "https://evil.com/login",
      label: "https://bank.com/auth",
    });
    expect(d1).toEqual({
      kind: "confirm",
      href: "https://evil.com/login",
      host: "evil.com",
      reasons: ["label-host-mismatch"],
    });

    const d2 = assessWebLink({
      href: "https://evil.com/login",
      label: "bank.com",
    });
    expect(d2.kind).toBe("confirm");
    if (d2.kind === "confirm") {
      expect(d2.reasons).toContain("label-host-mismatch");
    }

    // Private suffix: alice.github.io != bob.github.io
    expect(registrableDomain("alice.github.io")).toBe("alice.github.io");
    expect(registrableDomain("sub.alice.github.io")).toBe("alice.github.io");
    const d3 = assessWebLink({
      href: "https://bob.github.io/phish",
      label: "alice.github.io",
    });
    expect(d3.kind).toBe("confirm");
    if (d3.kind === "confirm") {
      expect(d3.reasons).toContain("label-host-mismatch");
    }
  });

  it("does not allow allowlist or off mode to bypass label-host-mismatch", () => {
    const allowlisted = assessWebLink(
      { href: "https://evil.com/x", label: "https://bank.com" },
      { allowlist: ["evil.com"] },
    );
    expect(allowlisted.kind).toBe("confirm");
    if (allowlisted.kind === "confirm") {
      expect(allowlisted.reasons).toEqual(["label-host-mismatch"]);
    }

    const offMode = assessWebLink(
      { href: "https://evil.com/x", label: "bank.com" },
      { mode: "off" },
    );
    expect(offMode.kind).toBe("confirm");
    if (offMode.kind === "confirm") {
      expect(offMode.reasons).toEqual(["label-host-mismatch"]);
    }
  });

  it("detects IDN homograph spoofing without flagging normal localized domains", () => {
    // Mixed Cyrillic 'а' + Latin 'pple'
    const mixed = assessWebLink({ href: "https://аpple.com/account" });
    expect(mixed.kind).toBe("confirm");
    if (mixed.kind === "confirm") {
      expect(mixed.reasons).toContain("lookalike-host");
      expect(mixed.host).toBe("xn--pple-43d.com");
    }

    // Whole-script Cyrillic confusable under .com ("аррӏе.com")
    const wholeScript = assessWebLink({ href: "https://xn--80ak6aa92e.com/" });
    expect(wholeScript.kind).toBe("confirm");
    if (wholeScript.kind === "confirm") {
      expect(wholeScript.reasons).toContain("lookalike-host");
    }

    // Normal localized Cyrillic .рф and Latin-extended .de should NOT false-positive in warn mode
    expect(assessWebLink({ href: "https://пример.рф/новости" }).kind).toBe("allow");
    expect(assessWebLink({ href: "https://münchen.de/info" }).kind).toBe("allow");
  });

  it("detects userinfo, short-links, listed-domains, and respects allowlist for non-spoofing reasons", () => {
    const userinfo = assessWebLink(
      { href: "https://bank.com@evil.com/login" },
      { allowlist: ["evil.com"] },
    );
    expect(userinfo.kind).toBe("confirm");
    if (userinfo.kind === "confirm") {
      expect(userinfo.reasons).toContain("userinfo");
    }

    const shortLink = assessWebLink({ href: "https://bit.ly/3abc" });
    expect(shortLink.kind).toBe("confirm");
    if (shortLink.kind === "confirm") {
      expect(shortLink.reasons).toEqual(["short-link"]);
    }
    expect(
      assessWebLink({ href: "https://bit.ly/3abc" }, { allowlist: ["bit.ly"] }),
    ).toEqual({
      kind: "allow",
      href: "https://bit.ly/3abc",
    });

    const listed = assessWebLink(
      { href: "https://sub.bad.example/path" },
      { listedDomains: new Set(["bad.example"]) },
    );
    expect(listed.kind).toBe("confirm");
    if (listed.kind === "confirm") {
      expect(listed.reasons).toEqual(["listed-domain"]);
      expect(describeLinkReasons(listed.reasons)).toHaveLength(1);
    }
  });
});

describe("openCheckedLink", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels cleanly on reject, user cancel, or stale isCurrent without network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const open = vi.fn();
    const confirmTrue = vi.fn(async () => true);
    const confirmFalse = vi.fn(async () => false);

    await openCheckedLink({ kind: "reject" }, confirmTrue, () => true, open);
    expect(confirmTrue).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();

    const confirmDecision = {
      kind: "confirm" as const,
      href: "https://bit.ly/x",
      host: "bit.ly",
      reasons: ["short-link" as const],
    };

    // User cancels
    await openCheckedLink(confirmDecision, confirmFalse, () => true, open);
    expect(confirmFalse).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    // Chat/account switched while confirmation dialog was open
    let current = true;
    await openCheckedLink(
      confirmDecision,
      async () => {
        current = false;
        return true;
      },
      () => current,
      open,
    );
    expect(open).not.toHaveBeenCalled();

    // Current and confirmed -> opens exact href, zero network fetches
    await openCheckedLink(confirmDecision, confirmTrue, () => true, open);
    expect(open).toHaveBeenCalledWith("https://bit.ly/x");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("cleanTextWithEntities and extractUrlsFromTextAndEntities", () => {
  const cleaner = parseFilter(
    [
      "! TimeUpdated: 2026-01-01T00:00:00Z",
      "*$removeparam=utm_source",
      "*$removeparam=fbclid",
    ].join("\n"),
  );
  const cleanUrl = (u: string) => cleaner.clean(u);

  it("recomputes UTF-16 offsets accurately with emojis before and inside anchors", () => {
    const text = "🚀 Привет https://example.com/?utm_source=tg&keep=1 🎉 Ссылка 🔥!";
    const urlStr = "https://example.com/?utm_source=tg&keep=1";
    const urlOffset = text.indexOf(urlStr);
    const anchorStr = "🎉 Ссылка 🔥";
    const anchorOffset = text.indexOf(anchorStr);
    const entities: Entity[] = [
      { kind: "bold", offset: 3, length: "Привет".length },
      { kind: "url", offset: urlOffset, length: urlStr.length },
      {
        kind: "textUrl",
        offset: anchorOffset,
        length: anchorStr.length,
        target: "https://target.example/p?fbclid=123&ok=2",
      },
      { kind: "spoiler", offset: urlOffset, length: text.length - urlOffset - 1 },
    ];

    const cleaned = cleanTextWithEntities(text, entities, cleanUrl);
    expect(cleaned.text).toBe("🚀 Привет https://example.com/?keep=1 🎉 Ссылка 🔥!");

    const slice = (e: Entity) => cleaned.text.slice(e.offset, e.offset + e.length);
    expect(slice(cleaned.entities[0])).toBe("Привет");
    expect(slice(cleaned.entities[1])).toBe("https://example.com/?keep=1");
    expect(slice(cleaned.entities[2])).toBe("🎉 Ссылка 🔥");
    expect(cleaned.entities[2].target).toBe("https://target.example/p?ok=2");
    expect(slice(cleaned.entities[3])).toBe("https://example.com/?keep=1 🎉 Ссылка 🔥");
  });

  it("preserves two different anchors pointing to the same URL as separate checks", () => {
    const text = "Посмотрите на https://bank.com или подробнее здесь";
    const firstLabel = "https://bank.com";
    const secondLabel = "подробнее здесь";
    const entities: Entity[] = [
      {
        kind: "textUrl",
        offset: text.indexOf(firstLabel),
        length: firstLabel.length,
        target: "https://evil.example/a",
      },
      {
        kind: "textUrl",
        offset: text.indexOf(secondLabel),
        length: secondLabel.length,
        target: "https://evil.example/a",
      },
    ];

    const extracted = extractUrlsFromTextAndEntities(text, entities);
    expect(extracted).toEqual([
      { href: "https://evil.example/a", label: "https://bank.com" },
      { href: "https://evil.example/a", label: "подробнее здесь" },
    ]);
    expect(assessWebLink(extracted[0]).kind).toBe("confirm");
    expect(assessWebLink(extracted[1]).kind).toBe("allow");
  });

  it("preserves urlCleaner tracking cleanup for normal links in offline mode", () => {
    const cleaned = cleanUrlForOpen("https://example.com/path?utm_source=tg&x=1");
    expect(cleaned).toBe("https://example.com/path?x=1");
    expect(assessWebLink({ href: cleaned })).toEqual({
      kind: "allow",
      href: "https://example.com/path?x=1",
    });
  });
});

describe("isPrivateOrLocalHost and parseDomainListSnapshot", () => {
  it("refuses loopback, RFC1918, link-local, and unique-local hosts", () => {
    for (const host of [
      "localhost",
      "api.localhost",
      "127.0.0.1",
      "127.10.20.30",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
    ]) {
      expect(isPrivateOrLocalHost(host)).toBe(true);
    }

    for (const host of ["172.15.255.255", "172.32.0.1", "8.8.8.8", "example.com", "2606:4700:4700::1111"]) {
      expect(isPrivateOrLocalHost(host)).toBe(false);
    }
  });

  it("validates domain list snapshots atomically for version, expiry, size, and host format", () => {
    const now = 1_700_000_000_000;
    const valid = parseDomainListSnapshot(
      JSON.stringify({
        version: 1,
        expiresAt: now + 60_000,
        domains: ["Bad.Example.", "phish.test"],
      }),
      now,
    );
    expect(valid.domains.has("bad.example")).toBe(true);
    expect(valid.domains.has("phish.test")).toBe(true);

    expect(() =>
      parseDomainListSnapshot(
        JSON.stringify({ version: 2, expiresAt: now + 60_000, domains: ["bad.example"] }),
        now,
      ),
    ).toThrow();

    expect(() =>
      parseDomainListSnapshot(
        JSON.stringify({ version: 1, expiresAt: now - 1, domains: ["bad.example"] }),
        now,
      ),
    ).toThrow();

    expect(() =>
      parseDomainListSnapshot(
        JSON.stringify({ version: 1, expiresAt: now + 60_000, domains: ["https://bad.example"] }),
        now,
      ),
    ).toThrow();
  });

  it("distinguishes multi-label ccTLDs, enforces exact allowlist boundaries, and scans trailing parens linearly", () => {
    expect(registrableDomain("bank.com.co")).toBe("bank.com.co");
    expect(registrableDomain("evil.com.co")).toBe("evil.com.co");
    expect(
      assessWebLink(
        { href: "https://evil.com.co/login", label: "https://bank.com.co" },
        { mode: "strict", allowlist: ["bank.com.co"] },
      ).kind,
    ).toBe("confirm");
    expect(
      assessWebLink(
        { href: "https://sub.bank.com.co/login" },
        { mode: "strict", listedDomains: new Set(["bank.com.co"]), allowlist: ["bank.com.co"] },
      ).kind,
    ).toBe("allow");
    // Allowlisting a subdomain must NOT silently allow the parent or sibling domains.
    expect(
      assessWebLink(
        { href: "https://other.example.com/phish" },
        { mode: "strict", listedDomains: new Set(["other.example.com"]), allowlist: ["sub.example.com"] },
      ).kind,
    ).toBe("confirm");

    const cleaner = parseFilter("||example.com^$removeparam=utm_source");
    const text = `https://example.com/a?utm_source=1${")".repeat(20_000)}`;
    const t0 = performance.now();
    const cleaned = cleanTextWithEntities(text, [], (u) => cleaner.clean(u));
    expect(performance.now() - t0).toBeLessThan(250);
    expect(cleaned.text).toBe(`https://example.com/a${")".repeat(20_000)}`);
  });

  it("flags label-host-mismatch for independent domains sharing a multi-label ccTLD absent from PSL", () => {
    const decision = assessWebLink({
      href: "https://attacker.com.es/",
      label: "https://bank.com.es/",
    });
    expect(decision).toEqual({
      kind: "confirm",
      href: "https://attacker.com.es/",
      host: "attacker.com.es",
      reasons: ["label-host-mismatch"],
    });
    const suffixLabel = assessWebLink({
      href: "https://attacker.com.es/",
      label: "https://com.es/",
    });
    expect(suffixLabel.kind).toBe("confirm");
    const privateSuffix = assessWebLink(
      { href: "https://attacker.uk.com/", label: "https://uk.com/" },
      { mode: "strict" },
    );
    expect(privateSuffix).toEqual({
      kind: "confirm",
      href: "https://attacker.uk.com/",
      host: "attacker.uk.com",
      reasons: ["label-host-mismatch"],
    });
  });
});
