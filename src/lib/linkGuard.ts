import type { Entity } from "./ipc";
import { allowedLinkHref, autoLinkEntities } from "./richText";

export type LinkOpenRequest = {
  href: string;
  label?: string;
};

export type LinkReason =
  | "label-host-mismatch"
  | "lookalike-host"
  | "userinfo"
  | "short-link"
  | "listed-domain";

export type LinkDecision =
  | { kind: "reject" }
  | { kind: "allow"; href: string }
  | { kind: "confirm"; href: string; host: string; reasons: LinkReason[] };

export type SafeLinkOpener = (request: LinkOpenRequest) => void;

export type LinkGuardOptions = {
  mode?: "off" | "warn" | "strict";
  allowlist?: readonly string[];
  listedDomains?: ReadonlySet<string>;
};

export type DomainListSnapshot = {
  version: number;
  expiresAt: number;
  domains: ReadonlySet<string>;
};

export const MAX_DOMAIN_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_DOMAIN_SNAPSHOT_ENTRIES = 50_000;
export const SUPPORTED_DOMAIN_SNAPSHOT_VERSION = 1;

/** Compact public suffix list (ICANN + major private hosting/app suffixes). */
const PUBLIC_SUFFIXES = new Set([
  // Generic & common TLDs
  "com",
  "org",
  "net",
  "edu",
  "gov",
  "mil",
  "int",
  "info",
  "biz",
  "name",
  "pro",
  "app",
  "dev",
  "io",
  "me",
  "tv",
  "cc",
  "co",
  "ai",
  "gg",
  "ly",
  "to",
  "is",
  "gd",
  "gl",
  "at",
  "vc",
  "sh",
  "so",
  "xyz",
  "top",
  "site",
  "online",
  "shop",
  "club",
  "tech",
  "cloud",
  "store",
  "blog",
  "news",
  "live",
  "link",
  "click",
  "page",
  "one",
  "icu",
  "vip",
  "fun",
  "win",
  // Country TLDs
  "ru",
  "su",
  "xn--p1ai", // .рф
  "by",
  "kz",
  "ua",
  "uz",
  "am",
  "az",
  "ge",
  "md",
  "kg",
  "tj",
  "uk",
  "de",
  "fr",
  "it",
  "es",
  "pt",
  "nl",
  "be",
  "ch",
  "se",
  "no",
  "fi",
  "dk",
  "pl",
  "cz",
  "sk",
  "hu",
  "ro",
  "bg",
  "rs",
  "hr",
  "si",
  "ee",
  "lv",
  "lt",
  "ie",
  "eu",
  "us",
  "ca",
  "mx",
  "br",
  "ar",
  "cl",
  "jp",
  "kr",
  "cn",
  "tw",
  "hk",
  "sg",
  "in",
  "id",
  "th",
  "vn",
  "ph",
  "my",
  "au",
  "nz",
  "za",
  "tr",
  "il",
  "ae",
  "sa",
  "eg",
  // Multi-label public suffixes
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "me.uk",
  "net.uk",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "gov.au",
  "com.br",
  "net.br",
  "org.br",
  "com.cn",
  "net.cn",
  "org.cn",
  "co.jp",
  "ne.jp",
  "or.jp",
  "ac.jp",
  "go.jp",
  "com.ua",
  "org.ua",
  "net.ua",
  "kiev.ua",
  "co.za",
  "co.in",
  "net.in",
  "org.in",
  "com.tr",
  "com.mx",
  "co.kr",
  "com.sg",
  "com.hk",
  "co.il",
  "co.nz",
  "org.nz",
  "net.nz",
  "com.tw",
  "org.tw",
  "com.pl",
  "waw.pl",
  "co.id",
  "com.ar",
  "com.my",
  "com.ph",
  "com.vn",
  "co.th",
  "msk.ru",
  "spb.ru",
  "org.ru",
  "net.ru",
  "pp.ru",
  "com.ru",
  // Private section suffixes (each subdomain is an independent origin/site)
  "github.io",
  "gitlab.io",
  "pages.dev",
  "vercel.app",
  "workers.dev",
  "netlify.app",
  "herokuapp.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "web.app",
  "firebaseapp.com",
  "azurewebsites.net",
  "cloudfront.net",
  "s3.amazonaws.com",
  "trycloudflare.com",
  "ngrok.io",
  "ngrok-free.app",
  "t.me",
  "telegram.me",
  "notion.site",
  "fly.dev",
  "onrender.com",
  "railway.app",
  "surge.sh",
  "itch.io",
  "glitch.me",
  "deno.dev",
  "duckdns.org",
  "ddns.net",
  "com.co",
  "net.co",
  "org.co",
  "edu.co",
  "gov.co",
  "co.za",
  "com.ua",
  "org.ua",
  "net.ua",
  "com.sg",
  "com.hk",
  "com.tw",
  "com.my",
  "com.ph",
  "com.vn",
  "co.id",
  "com.tr",
  "com.ar",
  "com.mx",
  "com.pe",
  "com.ve",
  "com.eg",
  "com.sa",
  "com.ng",
  "co.ke",
  "co.th",
  "com.pk",
  "com.bd",
]);

const SHORT_LINK_DOMAINS = new Set([
  "bit.ly",
  "t.co",
  "tinyurl.com",
  "clck.ru",
  "vk.cc",
  "is.gd",
  "goo.gl",
  "ow.ly",
  "cutt.ly",
  "rb.gy",
  "shorturl.at",
]);

/** Common file extensions that should NOT be mistaken for bare domains in anchor text. */
const FILE_EXTENSIONS = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
  "mp4",
  "mkv",
  "avi",
  "mov",
  "mp3",
  "wav",
  "flac",
  "ogg",
  "zip",
  "rar",
  "7z",
  "tar",
  "gz",
  "bz2",
  "xz",
  "exe",
  "msi",
  "dmg",
  "pkg",
  "apk",
  "ipa",
  "deb",
  "rpm",
  "txt",
  "md",
  "rtf",
  "csv",
  "tsv",
  "json",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "js",
  "mjs",
  "cjs",
  "ts",
  "mts",
  "tsx",
  "jsx",
  "vue",
  "svelte",
  "py",
  "pyc",
  "rs",
  "go",
  "java",
  "class",
  "jar",
  "kt",
  "swift",
  "rb",
  "php",
  "cpp",
  "hpp",
  "cs",
  "vb",
  "sql",
  "sqlite",
  "db",
  "log",
  "bak",
  "tmp",
  "part",
  "crdownload",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "epub",
  "fb2",
  "wasm",
  "dll",
  "dylib",
  "bin",
  "iso",
  "img",
  "ttf",
  "otf",
  "woff",
  "woff2",
  "lock",
  "map",
  "patch",
  "diff",
  "ps1",
  "bat",
  "cmd",
]);

/** Lowercase non-Latin letters that closely mimic ASCII Latin glyphs in URLs. */
const LATIN_HOMOGLYPHS = new Set([
  // Cyrillic
  "\u0430", // а -> a
  "\u0435", // е -> e
  "\u0456", // і -> i
  "\u0458", // ј -> j
  "\u043e", // о -> o
  "\u0440", // р -> p
  "\u0441", // с -> c
  "\u0445", // х -> x
  "\u0443", // у -> y
  "\u04bb", // һ -> h
  "\u0501", // ԁ -> d
  "\u04cf", // ӏ -> l
  "\u0455", // ѕ -> s
  "\u051d", // ԝ -> w
  // Greek
  "\u03b1", // α -> a
  "\u03b5", // ε -> e
  "\u03b9", // ι -> i
  "\u03ba", // κ -> k
  "\u03bd", // ν -> v
  "\u03bf", // ο -> o
  "\u03c1", // ρ -> p
  "\u03c4", // τ -> t
  "\u03c5", // υ -> u
  "\u03c7", // χ -> x
]);

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

function stripIpv6Brackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) {
    return host.slice(1, -1);
  }
  return host;
}

function parseIpv4Octets(host: string): number[] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isIpHost(host: string): boolean {
  const bare = stripIpv6Brackets(host);
  return parseIpv4Octets(bare) !== null || bare.includes(":");
}

export function registrableDomain(host: string): string {
  const h = normalizeHost(host);
  if (!h) return "";
  if (isIpHost(h)) return stripIpv6Brackets(h);

  const labels = h.split(".");
  if (labels.length <= 1) return h;
  if (labels.some((label) => label.length === 0)) return h;

  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    if (PUBLIC_SUFFIXES.has(suffix)) {
      if (i === 0) return h;
      return labels.slice(i - 1).join(".");
    }
  }

  return labels.slice(-2).join(".");
}

// ---------------------------------------------------------------------------
// Punycode (RFC 3492) & IDN lookalike inspection
// ---------------------------------------------------------------------------

const PUNYCODE_BASE = 36;
const PUNYCODE_TMIN = 1;
const PUNYCODE_TMAX = 26;
const PUNYCODE_SKEW = 38;
const PUNYCODE_DAMP = 700;
const PUNYCODE_INITIAL_BIAS = 72;
const PUNYCODE_INITIAL_N = 128;

function punycodeAdapt(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / PUNYCODE_DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((PUNYCODE_BASE - PUNYCODE_TMIN) * PUNYCODE_TMAX) >> 1) {
    d = Math.floor(d / (PUNYCODE_BASE - PUNYCODE_TMIN));
    k += PUNYCODE_BASE;
  }
  return Math.floor(k + ((PUNYCODE_BASE - PUNYCODE_TMIN + 1) * d) / (d + PUNYCODE_SKEW));
}

function decodeDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 22; // 0-9 -> 26-35
  if (code >= 65 && code <= 90) return code - 65; // A-Z -> 0-25
  if (code >= 97 && code <= 122) return code - 97; // a-z -> 0-25
  return PUNYCODE_BASE;
}

function decodePunycodeLabel(label: string): string | null {
  if (!label.startsWith("xn--")) return label;
  const input = label.slice(4);
  if (!input) return null;

  const output: number[] = [];
  const delim = input.lastIndexOf("-");
  let index = 0;
  if (delim >= 0) {
    for (let j = 0; j < delim; j++) {
      const code = input.charCodeAt(j);
      if (code >= 0x80) return null;
      output.push(code);
    }
    index = delim + 1;
  }

  let n = PUNYCODE_INITIAL_N;
  let i = 0;
  let bias = PUNYCODE_INITIAL_BIAS;

  while (index < input.length) {
    const oldi = i;
    let w = 1;
    let k = PUNYCODE_BASE;
    for (;;) {
      if (index >= input.length) return null;
      const digit = decodeDigit(input.charCodeAt(index++));
      if (digit >= PUNYCODE_BASE) return null;
      if (digit > Math.floor((0x7fffffff - i) / w)) return null;
      i += digit * w;
      const t = k <= bias ? PUNYCODE_TMIN : k >= bias + PUNYCODE_TMAX ? PUNYCODE_TMAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(0x7fffffff / (PUNYCODE_BASE - t))) return null;
      w *= PUNYCODE_BASE - t;
      k += PUNYCODE_BASE;
    }

    const outLen = output.length + 1;
    bias = punycodeAdapt(i - oldi, outLen, oldi === 0);
    if (Math.floor(i / outLen) > 0x7fffffff - n) return null;
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i, 0, n);
    i++;
  }

  return String.fromCodePoint(...output);
}

type LabelScript = "latin" | "cyrillic" | "greek" | "other";

function classifyCharScript(ch: string): LabelScript | "common" | "invisible" {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff ||
    cp === 0x00ad ||
    cp === 0x034f
  ) {
    return "invisible";
  }
  if ((cp >= 0x30 && cp <= 0x39) || ch === "-" || ch === "_") return "common";
  if (
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x61 && cp <= 0x7a) ||
    (cp >= 0x00c0 && cp <= 0x024f) ||
    (cp >= 0x1e00 && cp <= 0x1eff)
  ) {
    return "latin";
  }
  if (cp >= 0x0400 && cp <= 0x052f) return "cyrillic";
  if ((cp >= 0x0370 && cp <= 0x03ff) || (cp >= 0x1f00 && cp <= 0x1fff)) return "greek";
  if (/\p{L}/u.test(ch)) return "other";
  return "common";
}

function isLookalikeHost(host: string, strict: boolean): boolean {
  if (!host || isIpHost(host)) return false;
  const labels = host.split(".");
  let hasPunycode = false;
  const labelAnalyses: Array<{
    scripts: Set<LabelScript>;
    letters: string[];
    isPunycode: boolean;
  }> = [];

  for (const label of labels) {
    if (!label) continue;
    const isPuny = label.startsWith("xn--");
    if (isPuny) hasPunycode = true;
    const decoded = isPuny ? decodePunycodeLabel(label) : label;
    if (decoded === null) return true;

    const scripts = new Set<LabelScript>();
    const letters: string[] = [];
    for (const ch of decoded) {
      const kind = classifyCharScript(ch);
      if (kind === "invisible") return true;
      if (kind === "common") continue;
      scripts.add(kind);
      letters.push(ch);
    }

    // Any label mixing scripts (e.g. Cyrillic 'а' + Latin 'pple') is a strong
    // homograph signal regardless of mode.
    if (scripts.size > 1) return true;
    labelAnalyses.push({ scripts, letters, isPunycode: isPuny });
  }

  if (!hasPunycode) return false;

  const tld = labelAnalyses.at(-1);
  const tldIsAsciiLatin =
    tld !== undefined && !tld.isPunycode && tld.scripts.size === 1 && tld.scripts.has("latin");

  for (const info of labelAnalyses) {
    if (!info.isPunycode || info.letters.length === 0) continue;
    const isCyrillicOrGreek =
      info.scripts.size === 1 && (info.scripts.has("cyrillic") || info.scripts.has("greek"));
    if (isCyrillicOrGreek && tldIsAsciiLatin) {
      // Whole-script confusable (e.g. xn--80ak6aa92e.com -> "аррӏе.com") or
      // strict mode rejecting non-Latin script punycode under a Latin TLD.
      if (strict || info.letters.every((ch) => LATIN_HOMOGLYPHS.has(ch))) {
        return true;
      }
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Label-host extraction & comparison
// ---------------------------------------------------------------------------

function extractLabelHost(label?: string): string | null {
  if (!label) return null;
  // Strip invisible bidi overrides (e.g. U+202E RTL spoof) before parsing visible host.
  const trimmed = label.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u200B-\u200D\uFEFF]/g, "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname ? normalizeHost(parsed.hostname) : null;
    } catch {
      return null;
    }
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^(?:mailto|tel|tg|javascript|data|file|vbscript):/i.test(trimmed)) {
    return null;
  }

  const authority = trimmed.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes("@")) return null;

  if (authority.startsWith("[")) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      return parsed.hostname ? normalizeHost(parsed.hostname) : null;
    } catch {
      return null;
    }
  }

  const hostPart = authority.replace(/:\d{1,5}$/, "").replace(/\.+$/, "");
  if (parseIpv4Octets(hostPart) !== null) {
    return hostPart;
  }

  if (!hostPart.includes(".") || hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.includes("..")) {
    return null;
  }

  const parts = hostPart.split(".");
  if (parts.some((p) => p.length === 0 || p.length > 63)) return null;

  const tld = parts[parts.length - 1].toLowerCase();
  if (/^\d+$/.test(tld)) return null;
  if (FILE_EXTENSIONS.has(tld) && !trimmed.includes("/")) return null;

  const twoLabelSuffix = parts.length >= 2 ? `${parts[parts.length - 2].toLowerCase()}.${tld}` : "";
  const looksLikeKnownDomain =
    PUBLIC_SUFFIXES.has(tld) ||
    PUBLIC_SUFFIXES.has(twoLabelSuffix) ||
    /^(?:[a-z]{2}|xn--[a-z0-9-]+|[\p{L}]{2,12})$/iu.test(tld);

  if (!looksLikeKnownDomain && !trimmed.includes("/")) return null;
  // Guard against prose tokens like "Dr.Smith" where TLD is neither known nor 2-letter/IDN.
  if (
    !PUBLIC_SUFFIXES.has(tld) &&
    !PUBLIC_SUFFIXES.has(twoLabelSuffix) &&
    !/^[a-z]{2}$/i.test(tld) &&
    !tld.startsWith("xn--") &&
    /^[\x00-\x7f]+$/.test(tld) &&
    !trimmed.includes("/")
  ) {
    return null;
  }

  try {
    const parsed = new URL(`https://${trimmed}`);
    return parsed.hostname ? normalizeHost(parsed.hostname) : null;
  } catch {
    return null;
  }
}

function hostsMatchForLabel(labelHost: string, targetHost: string): boolean {
  if (isIpHost(labelHost) || isIpHost(targetHost)) {
    return stripIpv6Brackets(labelHost) === stripIpv6Brackets(targetHost);
  }
  const normLabel = normalizeHost(labelHost);
  const normTarget = normalizeHost(targetHost);
  if (!normLabel || !normTarget) return false;
  // Without a complete ICANN+private PSL, require exact normalized host equality so
  // unrelated sites sharing any unlisted public/private suffix (e.g. `com.es`, `uk.com`)
  // can never bypass the label-host-mismatch warning.
  return normLabel === normTarget;
}

function isHostInList(host: string, list: readonly string[] | ReadonlySet<string>): boolean {
  if (list instanceof Set) {
    if (list.has(host)) return true;
    // Check every dot-separated parent suffix so listed subdomains cover all descendants.
    let dot = host.indexOf(".");
    while (dot !== -1 && dot + 1 < host.length) {
      if (list.has(host.slice(dot + 1))) return true;
      dot = host.indexOf(".", dot + 1);
    }
    return false;
  }
  for (const entry of list) {
    const normalized = normalizeHost(entry);
    if (!normalized) continue;
    // Match exact host or subdomain boundary (never collapse unrelated registrable sites via partial PSL).
    if (host === normalized || host.endsWith("." + normalized)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Public Link Guard API
// ---------------------------------------------------------------------------

function preservesCanonicalTarget(originalHref: string, cleanedHref: string): boolean {
  try {
    const original = new URL(originalHref);
    const cleaned = new URL(cleanedHref);
    return (
      original.protocol === cleaned.protocol &&
      original.hostname === cleaned.hostname &&
      original.port === cleaned.port &&
      original.pathname === cleaned.pathname &&
      original.username === cleaned.username &&
      original.password === cleaned.password
    );
  } catch {
    return false;
  }
}

/** Keep the checked target intact when removing tracking parameters. */
export function assessLinkForOpen(
  request: LinkOpenRequest,
  opts: LinkGuardOptions,
  clean: (href: string) => string,
): LinkDecision {
  const original = assessWebLink(request, opts);
  if (original.kind === "reject") return original;
  const href = clean(original.href);
  if (href === original.href || !preservesCanonicalTarget(original.href, href)) return original;
  return assessWebLink({ href, label: request.label }, opts);
}

export function assessWebLink(
  request: LinkOpenRequest,
  opts?: LinkGuardOptions,
): LinkDecision {
  const safeHref = allowedLinkHref(request.href);
  if (safeHref === null) return { kind: "reject" };

  let url: URL;
  try {
    url = new URL(safeHref);
  } catch {
    return { kind: "reject" };
  }

  const protocol = url.protocol.toLowerCase();
  if (protocol === "mailto:" || protocol === "tel:" || protocol === "tg:") {
    const spoofedHost = extractLabelHost(request.label);
    const isTgMirrorLabel =
      protocol === "tg:" &&
      spoofedHost !== null &&
      (spoofedHost === "t.me" || spoofedHost === "telegram.me" || spoofedHost === "telegram.dog");
    if (spoofedHost !== null && !isTgMirrorLabel) {
      return {
        kind: "confirm",
        href: safeHref,
        host: protocol.slice(0, -1),
        reasons: ["label-host-mismatch"],
      };
    }
    return { kind: "allow", href: safeHref };
  }
  if (protocol !== "http:" && protocol !== "https:") {
    return { kind: "reject" };
  }

  const host = normalizeHost(url.hostname);
  if (!host || isPrivateOrLocalHost(host)) return { kind: "reject" };

  const mode = opts?.mode ?? "warn";
  const labelHost = extractLabelHost(request.label);
  // Bidi override/isolate controls inside a link label can visually reverse the
  // displayed domain even when stripped characters match the href host.
  const labelHasBidiSpoof = Boolean(
    request.label && /[\u202A-\u202E\u2066-\u2069]/.test(request.label),
  );
  const labelMismatch =
    (labelHost !== null && !hostsMatchForLabel(labelHost, host)) ||
    (labelHasBidiSpoof && labelHost !== null);

  if (mode === "off") {
    if (labelMismatch) {
      return {
        kind: "confirm",
        href: url.href,
        host,
        reasons: ["label-host-mismatch"],
      };
    }
    return { kind: "allow", href: url.href };
  }

  const reasons: LinkReason[] = [];
  if (labelMismatch) reasons.push("label-host-mismatch");
  if (url.username !== "" || url.password !== "") reasons.push("userinfo");
  if (isLookalikeHost(host, mode === "strict")) reasons.push("lookalike-host");
  if (isHostInList(host, SHORT_LINK_DOMAINS)) reasons.push("short-link");
  if (opts?.listedDomains && isHostInList(host, opts.listedDomains)) {
    reasons.push("listed-domain");
  }

  if (reasons.length === 0) {
    return { kind: "allow", href: url.href };
  }

  const hasSpoofing = reasons.includes("label-host-mismatch") || reasons.includes("userinfo");
  if (!hasSpoofing && opts?.allowlist && isHostInList(host, opts.allowlist)) {
    return { kind: "allow", href: url.href };
  }

  return {
    kind: "confirm",
    href: url.href,
    host,
    reasons,
  };
}

export async function openCheckedLink(
  decision: LinkDecision,
  confirm: (decision: Extract<LinkDecision, { kind: "confirm" }>) => Promise<boolean>,
  isCurrent: () => boolean,
  open: (href: string) => void | Promise<void>,
): Promise<void> {
  if (decision.kind === "reject" || !isCurrent()) return;
  if (decision.kind === "confirm" && !(await confirm(decision))) return;
  if (isCurrent()) await open(decision.href);
}

const REASON_DESCRIPTIONS: Record<LinkReason, string> = {
  "label-host-mismatch": "Текст ссылки показывает другой домен, чем фактический адрес.",
  "lookalike-host": "Домен содержит похожие символы из разных алфавитов или Punycode (IDN).",
  userinfo: "В адресе указаны логин или пароль перед доменом — это может маскировать настоящий сайт.",
  "short-link": "Сокращённая ссылка скрывает конечный адрес перехода.",
  "listed-domain": "Домен найден в локальном списке подозрительных или нежелательных сайтов.",
};

export function describeLinkReasons(reasons: readonly LinkReason[]): string[] {
  const seen = new Set<LinkReason>();
  const out: string[] = [];
  for (const reason of reasons) {
    if (seen.has(reason)) continue;
    seen.add(reason);
    out.push(REASON_DESCRIPTIONS[reason]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text + entity cleaning with UTF-16 offset preservation
// ---------------------------------------------------------------------------

type TextEdit = {
  start: number;
  end: number;
  replacement: string;
};

function findCleanUrlMatches(text: string): TextEdit[] {
  const edits: TextEdit[] = [];
  const regex = /https?:\/\/[^\s<>"']+/g;
  for (const match of text.matchAll(regex)) {
    const start = match.index ?? 0;
    const raw = match[0];
    let balance = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "(") balance++;
      else if (ch === ")") balance--;
    }
    let endOffset = raw.length;
    while (endOffset > 0 && ".,;:!?)".includes(raw[endOffset - 1])) {
      if (raw[endOffset - 1] === ")") {
        if (balance >= 0) break;
        balance++;
      }
      endOffset--;
    }
    if (endOffset > 0) {
      edits.push({ start, end: start + endOffset, replacement: raw.slice(0, endOffset) });
    }
  }
  return edits;
}

function mapBoundary(pos: number, edits: readonly TextEdit[]): number {
  let shifted = pos;
  for (const edit of edits) {
    const oldLen = edit.end - edit.start;
    const newLen = edit.replacement.length;
    if (pos <= edit.start) {
      break;
    } else if (pos >= edit.end) {
      shifted += newLen - oldLen;
    } else {
      const clampedOffset = Math.min(pos - edit.start, newLen);
      shifted += clampedOffset - (pos - edit.start);
      break;
    }
  }
  return shifted;
}

export function cleanTextWithEntities(
  text: string,
  entities: readonly Entity[],
  cleanUrl: (url: string) => string,
): { text: string; entities: Entity[] } {
  const edits: TextEdit[] = [];

  const sortedUrlEntities = entities
    .filter((entity) => entity.kind === "url")
    .map((entity) => {
      const start = Math.max(0, Math.min(text.length, entity.offset));
      const end = Math.max(start, Math.min(text.length, entity.offset + entity.length));
      return { start, end };
    })
    .filter((span) => span.end > span.start)
    .sort((a, b) => a.start - b.start);

  for (const span of sortedUrlEntities) {
    const prev = edits.at(-1);
    if (prev && span.start < prev.end) continue;
    const raw = text.slice(span.start, span.end);
    const cleaned = cleanUrl(raw);
    edits.push({ start: span.start, end: span.end, replacement: cleaned });
  }

  for (const match of findCleanUrlMatches(text)) {
    const overlapsUrlEntity = sortedUrlEntities.some(
      (span) => match.start < span.end && match.end > span.start,
    );
    if (overlapsUrlEntity) continue;
    const cleaned = cleanUrl(match.replacement);
    if (cleaned !== match.replacement) {
      edits.push({ start: match.start, end: match.end, replacement: cleaned });
    }
  }

  const changedEdits = edits
    .filter((edit) => edit.replacement !== text.slice(edit.start, edit.end))
    .sort((a, b) => a.start - b.start);

  let nextText = text;
  if (changedEdits.length > 0) {
    let cursor = 0;
    let built = "";
    for (const edit of changedEdits) {
      built += text.slice(cursor, edit.start) + edit.replacement;
      cursor = edit.end;
    }
    built += text.slice(cursor);
    nextText = built;
  }

  const nextEntities: Entity[] = [];
  for (const entity of entities) {
    const origStart = Math.max(0, Math.min(text.length, entity.offset));
    const origEnd = Math.max(origStart, Math.min(text.length, entity.offset + entity.length));
    const newStart = changedEdits.length > 0 ? mapBoundary(origStart, changedEdits) : origStart;
    const newEnd = changedEdits.length > 0 ? mapBoundary(origEnd, changedEdits) : origEnd;
    const newLength = Math.max(0, newEnd - newStart);
    if (origEnd > origStart && newLength === 0) continue;

    const updated: Entity = {
      ...entity,
      offset: newStart,
      length: newLength,
    };
    if (entity.kind === "textUrl" && entity.target !== undefined) {
      updated.target = cleanUrl(entity.target);
    }
    nextEntities.push(updated);
  }

  return { text: nextText, entities: nextEntities };
}

// ---------------------------------------------------------------------------
// Extraction, local/private IP refusal, and snapshot validation
// ---------------------------------------------------------------------------

export function extractUrlsFromTextAndEntities(
  text: string,
  entities: readonly Entity[],
  excludeSpoilers = false,
): LinkOpenRequest[] {
  const spoilers = excludeSpoilers ? entities.filter((e) => e.kind === "spoiler" && e.length > 0) : [];
  const hidden = (start: number, end: number) => spoilers.some(
    (e) => start < e.offset + e.length && e.offset < end,
  );
  const items: Array<{ offset: number; request: LinkOpenRequest }> = [];
  const coveredSpans: Array<{ start: number; end: number }> = [];

  for (const entity of entities) {
    if (entity.kind !== "url" && entity.kind !== "textUrl") continue;
    const start = Math.max(0, Math.min(text.length, entity.offset));
    const end = Math.max(start, Math.min(text.length, entity.offset + entity.length));
    // Keep hidden explicit spans covered; do not synthesize a replacement link.
    if (hidden(start, end)) {
      coveredSpans.push({ start, end });
      continue;
    }
    const whole = text.slice(start, end);
    const href = entity.kind === "textUrl" ? (entity.target ?? whole) : (entity.target ?? whole);
    if (!href.trim()) continue;
    coveredSpans.push({ start, end });
    items.push({
      offset: start,
      request: whole ? { href, label: whole } : { href },
    });
  }

  for (const auto of autoLinkEntities(text)) {
    const start = auto.offset;
    const end = auto.offset + auto.length;
    const overlaps = coveredSpans.some((span) => start < span.end && end > span.start);
    if (overlaps || hidden(start, end)) continue;
    const whole = text.slice(start, end);
    items.push({
      offset: start,
      request: { href: whole, label: whole },
    });
  }

  items.sort((a, b) => a.offset - b.offset);

  const seen = new Set<string>();
  const out: LinkOpenRequest[] = [];
  for (const { request } of items) {
    const key = `${request.href}\0${request.label ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(request);
  }
  return out;
}

/** A delivered webpage can describe a concealed target, even when the
 * visible text contains only a label. Without a matching visible link we
 * cannot safely attribute the website metadata to public text.
 */
export function isWebPreviewConcealed(
  text: string,
  entities: readonly Entity[],
  url: string,
  visibleLinks?: readonly LinkOpenRequest[],
): boolean {
  return entities.some((e) => e.kind === "spoiler" && e.length > 0) &&
    !(visibleLinks ?? extractUrlsFromTextAndEntities(text, entities, true)).some((link) => link.href === url);
}

function isPrivateIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIndex = raw.indexOf("%");
  const addr = zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw;
  if (!addr || !addr.includes(":")) return null;

  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let idx = 0; idx < tokens.length; idx++) {
      const token = tokens[idx];
      if (token.includes(".")) {
        if (idx !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrLocalHost(host: string): boolean {
  const bare = stripIpv6Brackets(normalizeHost(host));
  if (!bare) return true;

  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local")) {
    return true;
  }

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4 !== null) {
    return isPrivateIpv4Octets(ipv4);
  }

  if (bare.includes(":")) {
    const groups = parseIpv6Groups(bare);
    if (!groups) return true;
    // :: and ::1
    const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0);
    if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true;
    // fc00::/7 (unique local)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((groups[0] & 0xff00) === 0xff00) return true;
    // ::ffff:0:0/96 (IPv4-mapped), ::/96 (legacy IPv4-compatible), 64:ff9b::/96 (NAT64)
    const isIpv4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    const isIpv4Compat = groups.slice(0, 6).every((g) => g === 0) && (groups[6] !== 0 || groups[7] > 1);
    const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
    if (isIpv4Mapped || isIpv4Compat || isNat64) {
      return isPrivateIpv4Octets([
        groups[6] >> 8,
        groups[6] & 0xff,
        groups[7] >> 8,
        groups[7] & 0xff,
      ]);
    }
  }

  return false;
}

export function parseDomainListSnapshot(
  jsonText: string,
  nowMs: number = Date.now(),
): DomainListSnapshot {
  if (typeof jsonText !== "string" || jsonText.length === 0) {
    throw new Error("Domain snapshot is empty");
  }
  if (new TextEncoder().encode(jsonText).byteLength > MAX_DOMAIN_SNAPSHOT_BYTES) {
    throw new Error("Domain snapshot exceeds maximum allowed size");
  }

  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (err) {
    throw new Error("Domain snapshot is not valid JSON", { cause: err });
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Domain snapshot must be a JSON object");
  }

  const obj = raw as Record<string, unknown>;
  if (obj.version !== SUPPORTED_DOMAIN_SNAPSHOT_VERSION) {
    throw new Error(`Unsupported domain snapshot version: ${String(obj.version)}`);
  }

  if (typeof obj.expiresAt !== "number" || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= 0) {
    throw new Error("Domain snapshot has invalid expiresAt");
  }
  if (obj.expiresAt <= nowMs) {
    throw new Error("Domain snapshot is expired");
  }

  if (!Array.isArray(obj.domains)) {
    throw new Error("Domain snapshot domains must be an array");
  }
  if (obj.domains.length > MAX_DOMAIN_SNAPSHOT_ENTRIES) {
    throw new Error("Domain snapshot exceeds maximum entry count");
  }

  const domains = new Set<string>();
  for (const item of obj.domains) {
    if (typeof item !== "string") {
      throw new Error("Domain snapshot contains a non-string domain entry");
    }
    let candidate = item.trim();
    if (/[\s/@?#\\:%]/.test(candidate)) {
      throw new Error(`Domain snapshot contains invalid domain: ${item}`);
    }
    if (/[^\x00-\x7f]/.test(candidate)) {
      try {
        candidate = new URL(`https://${candidate}`).hostname;
      } catch {
        throw new Error(`Domain snapshot contains invalid domain: ${item}`);
      }
    }
    const normalized = normalizeHost(candidate);
    if (
      !normalized ||
      normalized.length > 253 ||
      /[\s/@?#]/.test(normalized) ||
      !normalized.includes(".") ||
      normalized.includes("..")
    ) {
      throw new Error(`Domain snapshot contains invalid domain: ${item}`);
    }
    domains.add(normalized);
  }

  return {
    version: SUPPORTED_DOMAIN_SNAPSHOT_VERSION,
    expiresAt: obj.expiresAt,
    domains,
  };
}
