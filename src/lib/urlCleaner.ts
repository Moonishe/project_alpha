// Port of exteraless' AdGuard $removeparam link cleaner
// (links/AdGuardRule.kt, links/UrlCleaner.kt, links/LinkCleaner.kt).
// URLs are split by hand — the WHATWG URL API re-encodes and would mangle
// raw percent-encoding, userinfo and ports.

import { fetch as httpFetch } from "@tauri-apps/plugin-http";
// Build-time stripped (vite-plugin-adguard-filter.js): `!` comments and blank
// lines are removed from this ?raw import, keeping only the rules and the
// `! TimeUpdated:` header, so the full ~184 KB raw text never reaches runtime.
// The binding stays alive for resetTrackingFilter()'s re-parse (take-once
// null-out is forbidden); parseFilter() keeps no extra copy after it returns.
import bundledText from "./assets/adguard_url_tracking.txt?raw";
import { compileLinearRegex, type LinearRegex } from "./linearRegex";

const FILTER_URL = "https://filters.adtidy.org/extension/ublock/filters/17.txt";
const OVERRIDE_KEY = "adguard_url_tracking_override";
const MAX_FILTER_LENGTH = 2_000_000;
const MAX_FILTER_RULES = 20_000;
/** The filter download must not hang the settings pane on a dead CDN. */
const FILTER_FETCH_TIMEOUT_MS = 15_000;
/** adtidy redirects the filter URL to a CDN, so a 3xx is legitimate. A small
 * positive cap follows it while reqwest's limited policy still rejects a
 * redirect loop once the cap is exceeded. */
const FILTER_MAX_REDIRECTIONS = 3;
// JavaScript RegExp cannot be interrupted once test() starts. Keep every
// synchronous match bounded; longer links are left byte-for-byte unchanged.
const MAX_CLEAN_URL_LENGTH = 4096;

// ---------------------------------------------------------------------------
// Rule model (AdGuardRule.kt)
// ---------------------------------------------------------------------------

type ParamMatcher =
  | { kind: "all" }
  | { kind: "literal"; name: string }
  | { kind: "pattern"; regex: LinearRegex }
  | { kind: "inverted"; inner: ParamMatcher };

type UrlMatcher =
  | { kind: "any" }
  | { kind: "host"; host: string; hostGlob: string | null; pathGlob: string | null }
  | { kind: "fullRegex"; regex: LinearRegex };

interface AdGuardRule {
  exception: boolean;
  urlMatcher: UrlMatcher;
  paramMatcher: ParamMatcher;
  domainInclude: string[];
  domainExclude: string[];
}

type RegexGroup = {
  hasQuantifier: boolean;
  hasAlternation: boolean;
  prevUnbounded: boolean;
  /** Unbounded quantifiers in this group, separators included. THREE of them
   * anywhere in one group is the catastrophic `.*a.*b.*c` shape; two separated
   * by a mandatory literal (e.g. `\w+_\d+`) stay polynomial-but-bounded. */
  unboundedCount: number;
};

function quantifierLength(source: string, at: number): number {
  const char = source[at];
  if (char === "*" || char === "+" || char === "?") return 1;
  if (char !== "{") return 0;
  return /^\{\d+(?:,\d*)?\}/.exec(source.slice(at))?.[0].length ?? 0;
}

/** An unbounded quantifier (`*`, `+`, open-ended `{n,}`) can repeat without
 * limit; a bounded `{n}`/`{n,m}` or a plain atom separates two of them. */
function isUnboundedQuantifier(source: string, at: number): boolean {
  const char = source[at];
  if (char === "*" || char === "+") return true;
  if (char !== "{") return false;
  const openEnded = /^\{\d+,\}/.test(source.slice(at));
  if (openEnded) return true;
  // Treat wide bounded ranges (e.g. `{0,4096}`) as unbounded to block O(n^3) ReDoS.
  const bounded = /^\{(\d+),(\d+)\}/.exec(source.slice(at));
  if (!bounded) return false;
  const min = Number(bounded[1]);
  const max = Number(bounded[2]);
  return max >= 128 || max - min >= 64;
}

/**
 * Reject the backtracking shapes that can freeze the UI thread before
 * constructing a RegExp from a remote filter: a repeated group containing its
 * own quantifier or alternation (exponential), and two adjacent unbounded
 * quantified atoms with no mandatory separator (polynomial — O(n^3)+ for three
 * or more, a real hang even on the 4096-char budget). Neither shape is needed
 * by the bundled list. A bottom stack frame tracks the top level so
 * out-of-group quantifiers are checked too.
 */
/** Returns true if the quantifier at `at` has variable repetition count
 * (`*`, `+`, `?`, `{m,}`, or `{m,n}` with `m !== n`) and can therefore branch. */
function isVariableQuantifier(source: string, at: number): boolean {
  const char = source[at];
  if (char === "*" || char === "+" || char === "?") return true;
  if (char !== "{") return false;
  if (/^\{\d+,\}/.test(source.slice(at))) return true;
  const bounded = /^\{(\d+),(\d+)\}/.exec(source.slice(at));
  if (!bounded) return false;
  return Number(bounded[1]) !== Number(bounded[2]);
}

/** At most 2 non-adjacent, non-nested variable-width quantifiers across the
 * entire regex caps worst-case work to O(n^2) on the 4096-char input budget
 * (blocks `a{0,63}` x 8, `a?` x 40, and `.*a.*b.*c` while keeping every real
 * AdGuard tracking regex, which uses <= 2 separated quantifiers). */
const MAX_VARIABLE_QUANTIFIERS = 2;

function hasUnsafeRegexStructure(source: string): boolean {
  const groups: RegexGroup[] = [
    { hasQuantifier: false, hasAlternation: false, prevUnbounded: false, unboundedCount: 0 },
  ];
  let inClass = false;
  let totalVariableQuantifiers = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const group = groups[groups.length - 1];
    if (char === "\\") {
      // Reject backreferences (`\1`..`\9`, `\k<name>`), which can cause exponential matching.
      const next = source[i + 1];
      if (!inClass && next !== undefined && ((next >= "1" && next <= "9") || next === "k")) {
        return true;
      }
      // An escaped atom is a separator unless it is itself quantified; that
      // quantifier is handled at its own index below.
      if (quantifierLength(source, i + 2) === 0) group.prevUnbounded = false;
      i++;
      continue;
    }
    if (inClass) {
      if (char === "]") {
        inClass = false;
        if (quantifierLength(source, i + 1) === 0) group.prevUnbounded = false;
      }
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      groups.push({ hasQuantifier: false, hasAlternation: false, prevUnbounded: false, unboundedCount: 0 });
      continue;
    }
    if (char === ")" && groups.length > 1) {
      const closed = groups.pop()!;
      const repeated = quantifierLength(source, i + 1) > 0;
      if (repeated && (closed.hasQuantifier || closed.hasAlternation)) return true;
      const parent = groups[groups.length - 1];
      parent.hasQuantifier ||= closed.hasQuantifier;
      parent.hasAlternation ||= closed.hasAlternation;
      // A non-repeated group's unbounded quantifiers still count toward the
      // parent's cubic shape: `(.*a)(.*b)(.*c)` is as dangerous as `.*a.*b.*c`.
      parent.unboundedCount += closed.unboundedCount;
      if (parent.unboundedCount >= 3) return true;
      if (!repeated) {
        parent.prevUnbounded = false;
      } else if (isUnboundedQuantifier(source, i + 1)) {
        if (parent.prevUnbounded) return true;
        parent.unboundedCount += 1;
        if (parent.unboundedCount >= 3) return true;
        parent.prevUnbounded = true;
      } else {
        parent.prevUnbounded = false;
      }
      continue;
    }
    if (char === "|") {
      group.hasAlternation = true;
      continue;
    }
    // `?` right after `(` is a group prefix ((?:, (?=, (?<name>); right after
    // a quantifier it is a lazy/possessive modifier. Neither is a new atom, so
    // neither disturbs the adjacent-quantifier tracking.
    if (
      char === "?" &&
      (source[i - 1] === "(" ||
        source[i - 1] === "*" ||
        source[i - 1] === "+" ||
        source[i - 1] === "?" ||
        source[i - 1] === "}")
    ) {
      continue;
    }
    const length = quantifierLength(source, i);
    if (length > 0) {
      const variable = isVariableQuantifier(source, i);
      if (variable) {
        totalVariableQuantifiers += 1;
        // Treat EVERY variable-width quantifier (`*`, `+`, `?`, `{m,}`, `{m,n}` with m!=n)
        // with the same non-adjacency and <= 2 total budget so neither `a{0,63}` x 8
        // nor `a?` x 40 nor `.*a.*b.*c` can produce combinatorial backtracking.
        if (totalVariableQuantifiers > MAX_VARIABLE_QUANTIFIERS || group.prevUnbounded) return true;
        group.unboundedCount += 1;
        if (group.unboundedCount >= 3) return true;
      }
      group.prevUnbounded = variable;
      group.hasQuantifier = true;
      i += length - 1;
      continue;
    }
    // A plain unquantified atom separates two quantified ones.
    if (quantifierLength(source, i + 1) === 0) group.prevUnbounded = false;
  }
  return false;
}

function safeRegExp(source: string, flags = ""): LinearRegex | null {
  if (hasUnsafeRegexStructure(source)) return null;
  return compileLinearRegex(source, flags);
}

function paramMatches(m: ParamMatcher, name: string, value: string | null): boolean {
  switch (m.kind) {
    case "all":
      return true;
    case "literal":
      return m.name === name;
    case "pattern":
      // Kotlin containsMatchIn: unanchored search.
      return m.regex.test(value === null ? name : `${name}=${value}`);
    case "inverted":
      return !paramMatches(m.inner, name, value);
  }
}

const NON_DOCUMENT_TYPES = new Set([
  "xmlhttprequest", "script", "image", "stylesheet", "font", "media", "object",
  "subdocument", "websocket", "webrtc", "ping", "other", "popup", "object-subrequest",
  "csp", "webtransport",
]);
const DOCUMENT_TYPES = new Set(["document", "main_frame", "main-frame", "all"]);
const NEUTRAL_MODIFIERS = new Set(["important", "third-party", "match-case"]);
const DISQUALIFYING_MODIFIER_PREFIXES = [
  "app=", "header=", "method=", "replace=", "csp=", "redirect=",
  "redirect-rule=", "rewrite=", "jsonprune", "removeheader=", "permissions=",
  "cookie=", "stealth=", "to=", "from=", "client=", "ctag=", "dnstype=", "dnsrewrite=",
];
const DISQUALIFYING_MODIFIERS = new Set(["first-party", "specifichide", "generichide", "elemhide"]);

const REGEX_META = new Set("\\.+?()[]{}|^$".split(""));
const WILDCARD_META = new Set("\\.+?()[]{}|".split(""));

function parseParamSpec(spec: string | null): ParamMatcher | null {
  if (spec === null) return { kind: "all" };
  if (spec.startsWith("~")) {
    const inner = parseParamSpec(spec.slice(1));
    if (inner === null || inner.kind === "all") return null;
    return { kind: "inverted", inner };
  }
  if (spec.startsWith("/")) {
    const endSlash = spec.lastIndexOf("/");
    if (endSlash <= 0) return null;
    const body = spec.slice(1, endSlash);
    const flags = spec.slice(endSlash + 1).includes("i") ? "i" : "";
    const regex = safeRegExp(body, flags);
    return regex === null ? null : { kind: "pattern", regex };
  }
  return { kind: "literal", name: spec };
}

/** Index of the LAST `$` that sits outside a /regex/ modifier value. */
function findModifierDollar(s: string): number {
  let inRegex = false;
  let lastDollar = -1;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      i++;
    } else if (c === "/") {
      const prev = i > 0 ? s[i - 1] : " ";
      inRegex = inRegex ? false : prev === "=" || prev === "$" || i === 0;
    } else if (c === "$" && !inRegex) {
      lastDollar = i;
    }
    i++;
  }
  return lastDollar;
}

function splitModifiers(s: string): string[] {
  const out: string[] = [];
  let buf = "";
  let inRegex = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      buf += c + s[i + 1];
      i += 2;
      continue;
    }
    if (c === "/") {
      const prev = buf.length > 0 ? buf[buf.length - 1] : " ";
      inRegex = inRegex ? false : prev === "=";
      buf += c;
    } else if (c === "," && !inRegex) {
      out.push(buf);
      buf = "";
    } else {
      buf += c;
    }
    i++;
  }
  if (buf.length > 0) out.push(buf);
  return out;
}

function normalizeHostGlob(host: string): string {
  // Collapse consecutive `*` so each `*` matches 1+ host characters in linear time.
  let out = "";
  let prevStar = false;
  for (const c of host.toLowerCase()) {
    if (c === "*") {
      if (!prevStar) out += "*";
      prevStar = true;
    } else {
      out += c;
      prevStar = false;
    }
  }
  return out;
}

/** Linear-time O(pattern + text) glob match where each `*` matches 1+ chars. */
function matchHostGlobFrom(pattern: string, host: string, start: number): boolean {
  let pi = 0;
  let hi = start;
  let starPi = -1;
  let starHi = -1;
  const pLen = pattern.length;
  const hLen = host.length;
  while (hi < hLen) {
    if (pi < pLen && pattern[pi] === "*") {
      starPi = pi;
      pi++;
      hi++;
      starHi = hi;
    } else if (pi < pLen && pattern[pi] === host[hi]) {
      pi++;
      hi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starHi++;
      hi = starHi;
    } else {
      return false;
    }
  }
  return pi === pLen;
}

function matchWildcardHost(hostGlob: string, host: string): boolean {
  if (matchHostGlobFrom(hostGlob, host, 0)) return true;
  // AdGuard `||` matches the full host or any subdomain boundary (`(?:.+\.)?`).
  for (let i = 1; i < host.length - 1; i++) {
    if (host[i] === "." && matchHostGlobFrom(hostGlob, host, i + 1)) {
      return true;
    }
  }
  return false;
}

function isAdGuardSeparator(ch: string): boolean {
  const c = ch.charCodeAt(0);
  const isAlphaNum =
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  return !(isAlphaNum || ch === "." || ch === "_" || ch === "%" || ch === "~" || ch === "-");
}

const MAX_GLOB_SEP_STEPS = 4096;

/** Match a `*`-free AdGuard segment (literals + `^` separators) anchored at `start`.
 * Returns the ending input index on match, or `-1` on mismatch. */
function matchSegmentAt(seg: string, input: string, start: number): number {
  let si = start;
  for (let pi = 0; pi < seg.length; pi++) {
    const pc = seg[pi];
    if (pc === "^") {
      if (si === input.length) continue;
      if (!isAdGuardSeparator(input[si])) return -1;
      si++;
    } else {
      if (si >= input.length || input[si] !== pc) return -1;
      si++;
    }
  }
  return si;
}

/** Find the earliest occurrence of a `*`-free segment at or after `from`.
 * Uses native linear-time `indexOf` for literal segments (and longest literal anchor
 * when `^` is present), with an explicit work cap for degenerate all-`^` patterns. */
function findSegment(seg: string, input: string, from: number): number {
  if (seg === "") return from;
  if (!seg.includes("^")) {
    const idx = input.indexOf(seg, from);
    return idx === -1 ? -1 : idx + seg.length;
  }

  // Pick the longest literal sub-run inside `seg` as a fast `indexOf` anchor.
  let bestLit = "";
  let bestOffset = 0;
  let runStart = 0;
  for (let i = 0; i <= seg.length; i++) {
    if (i === seg.length || seg[i] === "^") {
      const len = i - runStart;
      if (len > bestLit.length) {
        bestLit = seg.slice(runStart, i);
        bestOffset = runStart;
      }
      runStart = i + 1;
    }
  }

  let steps = 0;
  if (bestLit.length > 0) {
    let searchFrom = from + bestOffset;
    while (searchFrom <= input.length) {
      if (++steps > MAX_GLOB_SEP_STEPS) return -1;
      const hit = input.indexOf(bestLit, searchFrom);
      if (hit === -1) return -1;
      const cand = hit - bestOffset;
      if (cand >= from) {
        const end = matchSegmentAt(seg, input, cand);
        if (end !== -1) return end;
      }
      searchFrom = hit + 1;
    }
    return -1;
  }

  // Segment consists solely of `^` separators.
  for (let cand = from; cand <= input.length; cand++) {
    if (++steps > MAX_GLOB_SEP_STEPS) return -1;
    const end = matchSegmentAt(seg, input, cand);
    if (end !== -1) return end;
  }
  return -1;
}

/**
 * Anchored, bounded-work AdGuard path glob matcher (`*` and `^`).
 * Anchors at index 0 of `pathAndQuery` (after authority) and supports trailing prefix match
 * so `||example.com/checkout` matches `/checkout?a=1` but NOT `/other/checkout?a=1`,
 * while both `*a*a*a*a*b` and `/*aaaa...b` run in linear time without backtracking.
 */
function matchPathGlob(glob: string, input: string): boolean {
  const segments = glob.split("*");
  let pos = matchSegmentAt(segments[0], input, 0);
  if (pos === -1) return false;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "") continue;
    pos = findSegment(seg, input, pos);
    if (pos === -1) return false;
  }
  return true;
}

function parseUrlPattern(pattern: string): UrlMatcher | null {
  if (pattern === "" || pattern === "*") return { kind: "any" };

  if (pattern.length >= 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
    const regex = safeRegExp(pattern.slice(1, -1));
    return regex === null ? null : { kind: "fullRegex", regex };
  }

  if (!pattern.startsWith("||")) return null;
  const body = pattern.slice(2);
  let hostEnd = body.length;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "^" || body[i] === "/") {
      hostEnd = i;
      break;
    }
  }
  const host = body.slice(0, hostEnd);
  if (host === "") return null;
  const rest = body.slice(hostEnd);

  return {
    kind: "host",
    host: host.toLowerCase(),
    hostGlob: host.includes("*") ? normalizeHostGlob(host) : null,
    pathGlob: rest === "" ? null : rest,
  };
}

function parseDomains(spec: string | null): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  if (!spec) return { include, exclude };
  for (const raw of spec.split("|")) {
    const d = raw.trim();
    if (d === "") continue;
    if (d.startsWith("~")) exclude.push(d.slice(1).toLowerCase());
    else include.push(d.toLowerCase());
  }
  return { include, exclude };
}

function parseRule(rawLine: string): AdGuardRule | null {
  const line = rawLine.trim();
  if (line === "") return null;
  if (line.startsWith("!") || line.startsWith("[")) return null;
  if (line.includes("##") || line.includes("#@#") || line.includes("#%#") || line.includes("#$#")) {
    return null;
  }

  const exception = line.startsWith("@@");
  const body = exception ? line.slice(2) : line;

  const dollar = findModifierDollar(body);
  if (dollar < 0) return null;
  const pattern = body.slice(0, dollar);
  const mods = splitModifiers(body.slice(dollar + 1));

  let paramSpec: string | null = null;
  let hasRemoveparam = false;
  let domainSpec: string | null = null;
  let denyallowSpec: string | null = null;
  let sawDocumentType = false;
  let sawNonDocumentPositiveType = false;

  for (const m of mods) {
    if (m === "removeparam") {
      hasRemoveparam = true;
      paramSpec = null;
    } else if (m.startsWith("removeparam=")) {
      hasRemoveparam = true;
      paramSpec = m.slice("removeparam=".length);
    } else if (m.startsWith("domain=")) {
      domainSpec = m.slice("domain=".length);
    } else if (m.startsWith("denyallow=")) {
      denyallowSpec = m.slice("denyallow=".length);
    } else if (NEUTRAL_MODIFIERS.has(m)) {
      // neutral: keep the rule
    } else if (DOCUMENT_TYPES.has(m)) {
      sawDocumentType = true;
    } else if (NON_DOCUMENT_TYPES.has(m)) {
      sawNonDocumentPositiveType = true;
    } else if (m.startsWith("~")) {
      const excluded = m.slice(1);
      if (DOCUMENT_TYPES.has(excluded) || DISQUALIFYING_MODIFIERS.has(excluded)) return null;
    } else if (DISQUALIFYING_MODIFIERS.has(m)) {
      return null;
    } else if (DISQUALIFYING_MODIFIER_PREFIXES.some((p) => m.startsWith(p))) {
      return null;
    } else {
      return null;
    }
  }
  if (!hasRemoveparam) return null;
  if (sawNonDocumentPositiveType && !sawDocumentType) return null;

  const paramMatcher = parseParamSpec(paramSpec);
  if (paramMatcher === null) return null;
  const urlMatcher = parseUrlPattern(pattern);
  if (urlMatcher === null) return null;
  const domains = parseDomains(domainSpec);
  const denyallow = parseDomains(denyallowSpec).include;
  return {
    exception,
    urlMatcher,
    paramMatcher,
    domainInclude: domains.include,
    domainExclude: [...domains.exclude, ...denyallow],
  };
}

// ---------------------------------------------------------------------------
// Manual URL split (UrlCleaner.kt ParsedUrl) — no URL API, raw bytes preserved
// ---------------------------------------------------------------------------

type Param = [string, string | null];

class ParsedUrl {
  private constructor(
    readonly host: string,
    readonly params: Param[],
    readonly hadQuery: boolean,
    private readonly scheme: string,
    private readonly authority: string,
    private readonly path: string,
    private readonly fragment: string | null,
  ) {}

  get pathAndQuery(): string {
    return this.hadQuery ? `${this.path}?${rebuildQuery(this.params)}` : this.path;
  }

  rebuild(kept: Param[]): string {
    let out = `${this.scheme}://${this.authority}${this.path}`;
    if (kept.length > 0) out += "?" + rebuildQuery(kept);
    if (this.fragment !== null) out += "#" + this.fragment;
    return out;
  }

  static parse(url: string): ParsedUrl | null {
    const schemeEnd = url.indexOf("://");
    if (schemeEnd <= 0) return null;
    const scheme = url.slice(0, schemeEnd);
    const afterScheme = url.slice(schemeEnd + 3);

    const fragIdx = afterScheme.indexOf("#");
    const beforeFrag = fragIdx < 0 ? afterScheme : afterScheme.slice(0, fragIdx);
    const fragment = fragIdx < 0 ? null : afterScheme.slice(fragIdx + 1);

    const qIdx = beforeFrag.indexOf("?");
    const authAndPath = qIdx < 0 ? beforeFrag : beforeFrag.slice(0, qIdx);
    const query = qIdx < 0 ? "" : beforeFrag.slice(qIdx + 1);

    const slashIdx = authAndPath.indexOf("/");
    const backslashIdx = authAndPath.indexOf("\\");
    const pathStart =
      slashIdx < 0
        ? backslashIdx
        : backslashIdx < 0
          ? slashIdx
          : Math.min(slashIdx, backslashIdx);
    const authority = pathStart < 0 ? authAndPath : authAndPath.slice(0, pathStart);
    const path = pathStart < 0 ? "" : authAndPath.slice(pathStart);

    const at = authority.lastIndexOf("@");
    const hostPort = at < 0 ? authority : authority.slice(at + 1);
    // A bracketed IPv6 literal keeps its colons: the port starts only after
    // the closing `]`, so splitting on the first `:` would leave "["
    // (F-review: host rules never matched IPv6 addresses).
    let host: string;
    if (hostPort.startsWith("[")) {
      const close = hostPort.indexOf("]");
      if (close < 0) return null;
      host = hostPort.slice(0, close + 1);
    } else {
      const colon = hostPort.indexOf(":");
      host = colon < 0 ? hostPort : hostPort.slice(0, colon);
    }
    if (host === "") return null;

    return new ParsedUrl(
      host,
      query === "" ? [] : parseQuery(query),
      qIdx >= 0,
      scheme,
      authority,
      path,
      fragment,
    );
  }
}

function parseQuery(q: string): Param[] {
  const out: Param[] = [];
  for (const piece of q.split("&")) {
    if (piece === "") continue;
    const eq = piece.indexOf("=");
    if (eq < 0) out.push([piece, null]);
    else out.push([piece.slice(0, eq), piece.slice(eq + 1)]);
  }
  return out;
}

function rebuildQuery(params: Param[]): string {
  return params.map(([k, v]) => (v === null ? k : `${k}=${v}`)).join("&");
}

// ---------------------------------------------------------------------------
// Cleaner (UrlCleaner.kt)
// ---------------------------------------------------------------------------

function hostMatches(host: string, rule: string): boolean {
  return host === rule || host.endsWith("." + rule);
}

function ruleMatchesUrl(rule: AdGuardRule, host: string, pathAndQuery: string, fullUrl: string): boolean {
  if (rule.domainInclude.length > 0 && !rule.domainInclude.some((d) => hostMatches(host, d))) {
    return false;
  }
  if (rule.domainExclude.some((d) => hostMatches(host, d))) return false;
  const m = rule.urlMatcher;
  switch (m.kind) {
    case "any":
      return true;
    case "fullRegex":
      return m.regex.test(fullUrl);
    case "host": {
      const hostOk = m.hostGlob ? matchWildcardHost(m.hostGlob, host) : hostMatches(host, m.host);
      return hostOk && (m.pathGlob === null || matchPathGlob(m.pathGlob, pathAndQuery));
    }
  }
}

export interface UrlCleanerImpl {
  clean(url: string): string;
  readonly ruleCount: number;
}

class UrlCleaner implements UrlCleanerImpl {
  // Rules are bucketed once in the constructor: an exact-host rule is only
  // ever consulted for its own host or a subdomain of it, so clean() visits a
  // few buckets instead of scanning every rule of the list. Everything else
  // (any, full-URL regex, wildcard hosts) stays global and is always tried.
  private readonly exactByHost = new Map<string, AdGuardRule[]>();
  private readonly globalRules: AdGuardRule[] = [];
  private readonly totalRules: number;

  constructor(rules: AdGuardRule[]) {
    this.totalRules = rules.length;
    for (const rule of rules) {
      const matcher = rule.urlMatcher;
      if (matcher.kind === "host" && matcher.hostGlob === null) {
        // parseUrlPattern already lower-cases the host; normalize again so a
        // hand-built rule cannot create a second bucket for the same host.
        const key = matcher.host.toLowerCase();
        const bucket = this.exactByHost.get(key);
        if (bucket === undefined) this.exactByHost.set(key, [rule]);
        else bucket.push(rule);
      } else {
        this.globalRules.push(rule);
      }
    }
  }

  get ruleCount(): number {
    return this.totalRules;
  }

  // Arrow field: `.clean` is passed around as a bare callback (cleanTextUrls).
  clean = (url: string): string => {
    // Only http/https, as LinkCleaner.cleanUrl gates before cleaning. The
    // length gate also bounds every param/host/full-URL RegExp.test below.
    if (url.length > MAX_CLEAN_URL_LENGTH) return url;
    const colon = url.indexOf(":");
    const scheme = (colon < 0 ? "" : url.slice(0, colon)).toLowerCase();
    if (scheme !== "http" && scheme !== "https") return url;

    const parsed = ParsedUrl.parse(url);
    if (parsed === null) return url;

    const host = parsed.host.toLowerCase();
    const pathAndQuery = parsed.pathAndQuery;
    const applicable: AdGuardRule[] = [];
    // A bucket only narrows the candidates: domain include/exclude and the
    // path regex still have to pass for every rule, as before.
    const consider = (rule: AdGuardRule): void => {
      if (ruleMatchesUrl(rule, host, pathAndQuery, url)) applicable.push(rule);
    };
    for (const rule of this.globalRules) consider(rule);
    // `||example.com^` also covers sub.example.com, so walk the host and each
    // dot suffix (sub.example.com → example.com → com).
    let dot = host.indexOf(".");
    let suffix = host;
    for (;;) {
      const bucket = this.exactByHost.get(suffix);
      if (bucket !== undefined) for (const rule of bucket) consider(rule);
      if (dot < 0) break;
      suffix = suffix.slice(dot + 1);
      dot = suffix.indexOf(".");
    }
    if (applicable.length === 0) return url;
    if (applicable.some((r) => r.exception && r.paramMatcher.kind === "all")) return url;

    const exceptions = applicable.filter((r) => r.exception);
    const removals = applicable.filter((r) => !r.exception);
    if (removals.length === 0) return url;

    const dropped: Param[] = [];
    const kept: Param[] = [];
    for (const [k, v] of parsed.params) {
      if (
        removals.some((r) => paramMatches(r.paramMatcher, k, v)) &&
        !exceptions.some((r) => paramMatches(r.paramMatcher, k, v))
      ) {
        dropped.push([k, v]);
      } else {
        kept.push([k, v]);
      }
    }

    const stripDelim =
      parsed.hadQuery && kept.length === 0 && removals.some((r) => r.paramMatcher.kind === "all");

    if (dropped.length === 0 && !stripDelim) return url;
    return parsed.rebuild(kept);
  };
}

export function parseFilter(text: string): UrlCleanerImpl {
  if (text.length > MAX_FILTER_LENGTH) throw new Error("filter too large");
  const rules: AdGuardRule[] = [];
  for (const line of text.split(/\r\n|\n|\r/)) {
    // Apart from bounding memory this keeps pathological remote regex rules
    // out of the synchronous cleaner path.
    if (line.length > 4096) continue;
    const rule = parseRule(line);
    if (rule !== null) rules.push(rule);
    if (rules.length > MAX_FILTER_RULES) throw new Error("too many filter rules");
  }
  return new UrlCleaner(rules);
}

function validatedFilter(text: string): UrlCleanerImpl {
  const parsed = parseFilter(text);
  if (parsed.ruleCount === 0) throw new Error("no usable rules");
  return parsed;
}

/** `! TimeUpdated: <iso>` header, short date part only for display. */
export function parseTimeUpdated(text: string): string | null {
  const match = /^!\s*TimeUpdated:\s*(\S+)/m.exec(text);
  if (match === null) return null;
  return match[1].split("T")[0];
}

/** Full `! TimeUpdated: <iso>` timestamp (including time) for update version checks. */
export function parseTimeUpdatedFull(text: string): string | null {
  const match = /^!\s*TimeUpdated:\s*(\S+)/m.exec(text);
  return match === null ? null : match[1];
}

function activeFilterSourceText(): string {
  return readOverride() ?? bundledText;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<string> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw new Error("filter too large");
    return text;
  }
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let out = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort();
          await reader.cancel().catch(() => {});
          throw new Error("filter too large");
        }
        out += decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released/cancelled.
    }
  }
}

/** Replace every URL substring, keep all other bytes identical. Trailing
 * sentence punctuation is not part of the URL: a comma glued to the link
 * by the regex must survive the clean (and a closing paren only counts as
 * punctuation when the URL has no opening one — wiki-style links). */
export function cleanTextUrls(text: string, clean: (url: string) => string): string {
  return text.replace(/https?:\/\/[^\s<>"']+/g, (match) => {
    // O(N) single-pass parenthesis balance so pathological trailing `)))...` cannot stall the UI.
    let balance = 0;
    for (let i = 0; i < match.length; i++) {
      const ch = match[i];
      if (ch === "(") balance++;
      else if (ch === ")") balance--;
    }
    let end = match.length;
    while (end > 0 && ".,;:!?)".includes(match[end - 1])) {
      if (match[end - 1] === ")") {
        // Balanced nested parentheses belong to the URL; only an unmatched
        // final closer is sentence punctuation.
        if (balance >= 0) break;
        balance++;
      }
      end--;
    }
    const url = match.slice(0, end);
    return clean(url) + match.slice(end);
  });
}

// ---------------------------------------------------------------------------
// Filter source + gates (LinkCleaner.kt)
// ---------------------------------------------------------------------------

let settings = { onOpen: true, onPaste: true };

export function setTrackingSettings(prefs: { onOpen: boolean; onPaste: boolean }): void {
  settings = { onOpen: prefs.onOpen, onPaste: prefs.onPaste };
}

let cleaner: UrlCleanerImpl | null = null;
let loaded = false;
let activeDate: string | null = null;

function readOverride(): string | null {
  try {
    return localStorage.getItem(OVERRIDE_KEY);
  } catch {
    return null;
  }
}

function invalidate(): void {
  cleaner = null;
  loaded = false;
  activeDate = null;
}

export function getTrackingCleaner(): UrlCleanerImpl | null {
  if (loaded) return cleaner;
  loaded = true;
  const override = readOverride();
  if (override !== null) {
    try {
      activeDate = parseTimeUpdated(override);
      cleaner = validatedFilter(override);
      return cleaner;
    } catch {
      // A truncated/corrupt override must not disable tracking cleanup.
      cleaner = null;
      activeDate = null;
    }
  }
  try {
    activeDate = parseTimeUpdated(bundledText);
    cleaner = validatedFilter(bundledText);
  } catch {
    cleaner = null;
    activeDate = null;
  }
  return cleaner;
}

/** Date of the active filter source (override wins), for the settings UI. */
export function trackingFilterDate(): string | null {
  if (loaded) return activeDate;
  const override = readOverride();
  if (override !== null) {
    const overrideDate = parseTimeUpdated(override);
    if (overrideDate !== null) return overrideDate;
  }
  return parseTimeUpdated(bundledText);
}

export function cleanUrlForOpen(url: string): string {
  if (!settings.onOpen) return url;
  return getTrackingCleaner()?.clean(url) ?? url;
}

export async function updateTrackingFilter(): Promise<{ updated: boolean; date: string | null }> {
  const currentSource = activeFilterSourceText();
  const currentFull = parseTimeUpdatedFull(currentSource);
  // A dead CDN used to leave the request open forever; abort it instead.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FILTER_FETCH_TIMEOUT_MS);
  let downloaded: string;
  try {
    const response = await httpFetch(FILTER_URL, {
      method: "GET",
      maxRedirections: FILTER_MAX_REDIRECTIONS,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_FILTER_LENGTH) {
      throw new Error("filter too large");
    }
    // Stream with a hard running byte cap so chunked responses without
    // Content-Length abort before buffering unbounded payloads into RAM.
    downloaded = await readBoundedResponseText(response, MAX_FILTER_LENGTH, controller);
  } finally {
    clearTimeout(timer);
  }
  if (downloaded.length > MAX_FILTER_LENGTH) throw new Error("filter too large");
  const next = validatedFilter(downloaded);
  const downloadedDate = parseTimeUpdated(downloaded);
  const downloadedFull = parseTimeUpdatedFull(downloaded);
  if (downloadedDate === null || downloadedFull === null) throw new Error("not a filter list");
  if (downloadedFull === currentFull && downloaded === currentSource) {
    return { updated: false, date: downloadedDate };
  }
  try {
    localStorage.setItem(OVERRIDE_KEY, downloaded);
  } catch (err) {
    // Quota/private-mode failure must be an explicit error, not a silent
    // "already current": the caller shows a toast and the last known-good
    // source stays active, but nothing was actually persisted or updated.
    throw new Error(
      "Не удалось сохранить обновлённый фильтр: в локальном хранилище нет места. Продолжает работать прежний фильтр.",
      { cause: err },
    );
  }
  cleaner = next;
  loaded = true;
  activeDate = downloadedDate;
  return { updated: true, date: downloadedDate };
}

export function resetTrackingFilter(): void {
  try {
    localStorage.removeItem(OVERRIDE_KEY);
  } catch {
    // No storage (tests): nothing to reset.
  }
  invalidate();
  getTrackingCleaner();
}