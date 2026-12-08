/**
 * Resolves the user's Windows display language (`get_system_locale`) with versioned
 * localStorage caching and browser `navigator.languages` fallback, mapping BCP-47 tags
 * to natural native greetings with explicit `lang` and `dir` (`ltr` | `rtl`).
 */

import { invoke } from "@tauri-apps/api/core";
import { writable, type Readable } from "svelte/store";

export type SystemLocaleSource = "windows-ui" | "windows-locale" | "unavailable";

export type SystemLocalePayload = {
  languages: string[];
  source: SystemLocaleSource;
};

export type Greeting = {
  text: string;
  lang: string;
  dir: "ltr" | "rtl";
};

export const SYSTEM_LOCALE_CACHE_KEY = "project_alpha.systemLocale.cache.v1";
const CACHE_SCHEMA_VERSION = 1;
const MAX_LOCALE_TAGS = 16;
const MAX_LOCALE_TAG_LEN = 128;

/** Opening Greek greeting honoring the `α` (`project_alpha`) brand identity. */
export const GREEK_GREETING: Greeting = {
  text: "Γεια σου",
  lang: "el",
  dir: "ltr",
};

/** Warm continuation when the user's Windows UI language is already Greek (`el-*`). */
export const GREEK_FOLLOWUP_GREETING: Greeting = {
  text: "Καλώς ήρθες",
  lang: "el",
  dir: "ltr",
};

/** Neutral international fallback when no supported locale tag is detected. */
export const DEFAULT_FALLBACK_GREETING: Greeting = {
  text: "Hello",
  lang: "en",
  dir: "ltr",
};

const TRADITIONAL_ZH_REGIONS = new Set(["TW", "HK", "MO"]);
const RTL_SCRIPTS = new Set(["Arab", "Hebr", "Syrc", "Thaa"]);

const PRIMARY_GREETINGS: Record<string, { text: string; lang?: string; dir?: "ltr" | "rtl" }> = {
  // Slavic & Baltic & CIS
  ru: { text: "Привет" },
  uk: { text: "Привіт" },
  be: { text: "Прывітанне" },
  kk: { text: "Сәлем" },
  ky: { text: "Салам" },
  tg: { text: "Салом" },
  tk: { text: "Salam" },
  uz: { text: "Salom" },
  az: { text: "Salam" },
  hy: { text: "Բարև" },
  ka: { text: "გამარჯობა" },
  mn: { text: "Сайн уу" },
  pl: { text: "Cześć" },
  cs: { text: "Ahoj" },
  sk: { text: "Ahoj" },
  bg: { text: "Здравей" },
  hr: { text: "Bok" },
  bs: { text: "Zdravo" },
  sr: { text: "Здраво", lang: "sr-Cyrl" },
  sl: { text: "Živjo" },
  mk: { text: "Здраво" },
  lt: { text: "Labas" },
  lv: { text: "Sveiki" },
  et: { text: "Tere" },
  // Western / Northern / Southern Europe
  en: { text: "Hello" },
  de: { text: "Hallo" },
  fr: { text: "Bonjour" },
  es: { text: "Hola" },
  ca: { text: "Hola" },
  gl: { text: "Ola" },
  eu: { text: "Kaixo" },
  it: { text: "Ciao" },
  pt: { text: "Olá" },
  nl: { text: "Hallo" },
  ro: { text: "Salut" },
  hu: { text: "Szia" },
  sq: { text: "Përshëndetje" },
  fi: { text: "Hei" },
  sv: { text: "Hej" },
  da: { text: "Hej" },
  no: { text: "Hei" },
  nb: { text: "Hei", lang: "nb" },
  nn: { text: "Hei", lang: "nn" },
  is: { text: "Halló" },
  ga: { text: "Dia dhuit" },
  tr: { text: "Merhaba" },
  el: { text: GREEK_FOLLOWUP_GREETING.text, lang: "el" },
  // East / Southeast / South Asia
  ja: { text: "こんにちは" },
  ko: { text: "안녕하세요" },
  zh: { text: "你好", lang: "zh-Hans" },
  vi: { text: "Xin chào" },
  th: { text: "สวัสดี" },
  id: { text: "Halo" },
  ms: { text: "Hai" },
  fil: { text: "Kumusta" },
  tl: { text: "Kumusta", lang: "fil" },
  hi: { text: "नमस्ते" },
  bn: { text: "নমস্কার" },
  ta: { text: "வணக்கம்" },
  te: { text: "నమస్కారం" },
  // Middle East / RTL
  ar: { text: "مرحباً", dir: "rtl" },
  he: { text: "שלום", dir: "rtl" },
  iw: { text: "שלום", lang: "he", dir: "rtl" },
  fa: { text: "سلام", dir: "rtl" },
  ur: { text: "سلام", dir: "rtl" },
  // Africa
  sw: { text: "Habari" },
  af: { text: "Hallo" },
};

const TAG_CHAR_RE = /^[A-Za-z0-9_-]+$/;
const PRIMARY_SUBTAG_RE = /^[A-Za-z]{2,8}$/;
const SCRIPT_SUBTAG_RE = /^[A-Za-z]{4}$/;
const REGION_SUBTAG_RE = /^(?:[A-Za-z]{2}|[0-9]{3})$/;

/** Validates and normalizes a raw locale tag (`_` → `-`, ASCII-only, bounded length). */
export function sanitizeLocaleTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LOCALE_TAG_LEN || !TAG_CHAR_RE.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.replace(/_/g, "-");
  const parts = normalized.split("-");
  if (!PRIMARY_SUBTAG_RE.test(parts[0] ?? "")) return null;
  for (let i = 1; i < parts.length; i += 1) {
    if (!parts[i] || parts[i].length > 32) return null;
  }
  return normalized;
}

/** Deduplicates (case-insensitively) and caps a raw list of locale tags. */
export function sanitizeLocaleList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = sanitizeLocaleTag(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_LOCALE_TAGS) break;
  }
  return out;
}

type ParsedLocale = {
  language: string;
  explicitScript?: string;
  script?: string;
  region?: string;
};

function parseLocaleTag(tag: string): ParsedLocale | null {
  const clean = sanitizeLocaleTag(tag);
  if (!clean) return null;

  let canonical = clean;
  if (typeof Intl !== "undefined" && typeof Intl.getCanonicalLocales === "function") {
    try {
      const list = Intl.getCanonicalLocales(clean);
      if (list[0]) canonical = list[0];
    } catch {
      // Fall through to structured subtag parsing.
    }
  }

  if (typeof Intl !== "undefined" && typeof Intl.Locale === "function") {
    try {
      const loc = new Intl.Locale(canonical);
      const language = loc.language.toLowerCase();
      const explicitScript = loc.script;
      let script = explicitScript;
      let region = loc.region?.toUpperCase();
      if (!explicitScript && typeof loc.maximize === "function") {
        try {
          const max = loc.maximize();
          script = max.script ?? script;
          region = region ?? max.region?.toUpperCase();
        } catch {
          // Keep explicit subtags on maximize failure.
        }
      }
      return { language, explicitScript, script, region };
    } catch {
      // Fall through to manual BCP-47 subtag extraction.
    }
  }

  const parts = canonical.split("-");
  const language = parts[0].toLowerCase();
  let explicitScript: string | undefined;
  let region: string | undefined;
  let idx = 1;
  // Stop scanning at BCP-47 singleton extensions (`-u-...`, `-t-...`, `-x-...`).
  while (idx < parts.length && parts[idx].length > 1) {
    const sub = parts[idx];
    if (!explicitScript && SCRIPT_SUBTAG_RE.test(sub)) {
      explicitScript = sub[0].toUpperCase() + sub.slice(1).toLowerCase();
      idx += 1;
      continue;
    }
    if (!region && REGION_SUBTAG_RE.test(sub)) {
      region = sub.toUpperCase();
      idx += 1;
      continue;
    }
    idx += 1;
  }
  return { language, explicitScript, script: explicitScript, region };
}

function matchSingleLocale(tag: string): Greeting | null {
  const parsed = parseLocaleTag(tag);
  if (!parsed) return null;
  const { language, explicitScript, script, region } = parsed;

  if (language === "el") {
    return { ...GREEK_FOLLOWUP_GREETING };
  }

  // Script-sensitive languages: explicit script always wins over region heuristics.
  if (language === "zh") {
    const isHant =
      explicitScript === "Hant" ||
      (!explicitScript && (script === "Hant" || (region !== undefined && TRADITIONAL_ZH_REGIONS.has(region))));
    return { text: "你好", lang: isHant ? "zh-Hant" : "zh-Hans", dir: "ltr" };
  }
  if (language === "sr") {
    const isLatn = explicitScript === "Latn" || (!explicitScript && script === "Latn");
    return isLatn
      ? { text: "Zdravo", lang: "sr-Latn", dir: "ltr" }
      : { text: "Здраво", lang: "sr-Cyrl", dir: "ltr" };
  }
  if (language === "uz") {
    const isCyrl = explicitScript === "Cyrl" || (!explicitScript && script === "Cyrl");
    return isCyrl
      ? { text: "Салом", lang: "uz-Cyrl", dir: "ltr" }
      : { text: "Salom", lang: "uz-Latn", dir: "ltr" };
  }
  if (language === "az") {
    const eff = explicitScript ?? script;
    if (eff === "Arab") return { text: "سلام", lang: "az-Arab", dir: "rtl" };
    if (eff === "Cyrl") return { text: "Салам", lang: "az-Cyrl", dir: "ltr" };
    return { text: "Salam", lang: "az-Latn", dir: "ltr" };
  }

  const entry = PRIMARY_GREETINGS[language];
  if (!entry) return null;

  const dir: "ltr" | "rtl" =
    explicitScript && RTL_SCRIPTS.has(explicitScript)
      ? "rtl"
      : (entry.dir ?? "ltr");
  return {
    text: entry.text,
    lang: entry.lang ?? language,
    dir,
  };
}

/**
 * Picks the first supported native greeting from an ordered BCP-47 preference list.
 * Falls back to neutral `{ text: "Hello", lang: "en", dir: "ltr" }` when nothing matches.
 */
export function resolveGreetingForLocales(locales: readonly string[]): Greeting {
  for (const raw of locales) {
    const matched = matchSingleLocale(raw);
    if (matched) return matched;
  }
  return { ...DEFAULT_FALLBACK_GREETING };
}

function readBrowserLocales(): string[] {
  if (typeof navigator === "undefined") return [];
  const raw: unknown[] = [];
  if (Array.isArray(navigator.languages)) raw.push(...navigator.languages);
  if (typeof navigator.language === "string") raw.push(navigator.language);
  return sanitizeLocaleList(raw);
}

function readCachedSystemLocales(): string[] {
  try {
    const raw = localStorage.getItem(SYSTEM_LOCALE_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { v?: unknown; languages?: unknown };
    if (!parsed || parsed.v !== CACHE_SCHEMA_VERSION) return [];
    return sanitizeLocaleList(parsed.languages);
  } catch {
    return [];
  }
}

function writeCachedSystemLocales(languages: readonly string[]): void {
  if (languages.length === 0) return;
  try {
    localStorage.setItem(
      SYSTEM_LOCALE_CACHE_KEY,
      JSON.stringify({ v: CACHE_SCHEMA_VERSION, languages: [...languages] }),
    );
  } catch {
    // Ignore QuotaExceededError / SecurityError in restricted WebView states.
  }
}

let freshSystemLocales: string[] = [];

/** Returns the current best-known preference chain: fresh OS -> cached OS -> navigator -> ["en"]. */
export function getPreferredLocales(): string[] {
  if (freshSystemLocales.length > 0) return [...freshSystemLocales];
  const cached = readCachedSystemLocales();
  if (cached.length > 0) return cached;
  const browser = readBrowserLocales();
  if (browser.length > 0) return browser;
  return ["en"];
}

const localeStore = writable<string[]>(getPreferredLocales());

/** Reactive preferred locale list updated once `initSystemLocale()` completes. */
export const systemLocales: Readable<string[]> = { subscribe: localeStore.subscribe };

/** Returns the best currently resolved local greeting snapshot without awaiting IPC. */
export function getCurrentLocalGreeting(): Greeting {
  return resolveGreetingForLocales(getPreferredLocales());
}

/**
 * Queries the authoritative Windows display language (`get_system_locale`) on Tauri.
 * Always persists non-empty OS results into the versioned cache; updates the live store
 * only when `shouldApply()` permits (avoiding mid-morph text swaps).
 */
export async function initSystemLocale(options?: {
  shouldApply?: () => boolean;
}): Promise<string[]> {
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (inTauri) {
    try {
      const payload = await invoke<SystemLocalePayload>("get_system_locale");
      if (
        payload &&
        (payload.source === "windows-ui" || payload.source === "windows-locale")
      ) {
        const clean = sanitizeLocaleList(payload.languages);
        if (clean.length > 0) {
          writeCachedSystemLocales(clean);
          if (!options?.shouldApply || options.shouldApply()) {
            freshSystemLocales = clean;
            localeStore.set([...clean]);
          }
          return clean;
        }
      }
    } catch {
      // Fall back to cached OS tags or browser navigator.languages.
    }
  }
  const fallback = getPreferredLocales();
  if (!options?.shouldApply || options.shouldApply()) {
    localeStore.set(fallback);
  }
  return fallback;
}

/** Resets in-memory fresh OS tags between isolated unit tests. */
export function _resetSystemLocaleForTests(): void {
  freshSystemLocales = [];
  localeStore.set(getPreferredLocales());
}
