export type CompiledKeywordRule = {
  raw: string;
  norm: string;
  words: string[];
  stemPrefixes: string[];
  isAutoSelf: boolean;
};

export type CompiledKeywordRadar = {
  rules: readonly CompiledKeywordRule[];
};

const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic lookalikes -> ASCII skeleton
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  і: "i",
  ї: "i",
  // Numeric leetspeak substitutions (always word-like)
  "0": "o",
  "1": "i",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
};

const INTERIOR_SYMBOL_LEET: Record<string, string> = {
  "@": "a",
  "!": "i",
  "$": "s",
};

const COMBINING_RE = /\p{Mn}/gu;
const LETTER_RE = /\p{L}/u;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const WORD_TOKEN_RE = /[\p{L}\p{N}_]+/gu;

/**
 * Normalizes text for anti-evasion keyword matching using NFKD decomposition,
 * combining-mark stripping, case folding, Cyrillic/digit homoglyph mapping,
 * and word-interior symbol leet (`@`, `!`, `$`) without corrupting `@mentions` or `word!`.
 */
export function normalizeRadarText(input: string): string {
  if (!input) return "";
  const decomposed = input
    .replace(/[ёЁ]/g, "е")
    .normalize("NFKD")
    .replace(/\u0438\u0306|\u0418\u0306/g, "й")
    .replace(COMBINING_RE, "")
    .toLowerCase();
  let out = "";
  for (let i = 0; i < decomposed.length; i++) {
    const ch = decomposed[i];
    if (ch in INTERIOR_SYMBOL_LEET) {
      const prev = i > 0 ? decomposed[i - 1] : "";
      const next = i + 1 < decomposed.length ? decomposed[i + 1] : "";
      const flanked =
        WORD_CHAR_RE.test(prev) &&
        WORD_CHAR_RE.test(next) &&
        (LETTER_RE.test(prev) || LETTER_RE.test(next));
      const precededInsideWord = LETTER_RE.test(prev) && (ch === "@" || ch === "$");
      out += flanked || precededInsideWord ? INTERIOR_SYMBOL_LEET[ch] : ch;
    } else {
      out += HOMOGLYPHS[ch] ?? ch;
    }
  }
  return out;
}

function tokenMatchesRuleWord(tok: string, ruleWord: string, stemPrefix: string): boolean {
  if (tok === ruleWord) return true;
  if (
    ruleWord.length >= 5 &&
    tok.startsWith(stemPrefix) &&
    tok.length <= ruleWord.length + 5
  ) {
    return true;
  }
  return false;
}

function buildRule(raw: string, isAutoSelf: boolean): CompiledKeywordRule | null {
  const clean = raw.trim();
  if (!clean) return null;
  const normalized = normalizeRadarText(clean);
  const words = normalized.match(WORD_TOKEN_RE) ?? [];
  if (words.length === 0) return null;
  const norm = words.join(" ");
  if (norm.replace(/\s+/g, "").length < 2) return null;
  const stemPrefixes = words.map((w) => {
    const stemLen = w.length <= 4 ? w.length : Math.max(4, Math.ceil(w.length * 0.6));
    return w.slice(0, stemLen);
  });
  return {
    raw: clean,
    norm,
    words,
    stemPrefixes,
    isAutoSelf,
  };
}

const MAX_CUSTOM_RADAR_RULES = 100;

export function compileKeywordRadar(
  rawWords: string,
  selfName?: string | null,
  selfUsername?: string | null,
): CompiledKeywordRadar {
  const rules: CompiledKeywordRule[] = [];
  const seenNorm = new Set<string>();
  let customCount = 0;

  const push = (token: string, isAutoSelf: boolean) => {
    if (!isAutoSelf && customCount >= MAX_CUSTOM_RADAR_RULES) return;
    const rule = buildRule(token, isAutoSelf);
    if (!rule || seenNorm.has(rule.norm)) return;
    seenNorm.add(rule.norm);
    rules.push(rule);
    if (!isAutoSelf) customCount += 1;
  };

  for (const part of rawWords.split(/[\n\r,;]+/)) {
    push(part, false);
  }

  if (selfUsername) {
    const cleanUser = selfUsername.trim().replace(/^@+/, "");
    if (cleanUser.length >= 3) push(cleanUser, true);
  }
  if (selfName) {
    for (const part of selfName.split(/\s+/)) {
      if (part.trim().length >= 3) push(part, true);
    }
  }

  return { rules };
}

let cachedKey = "";
let cachedCompiled: CompiledKeywordRadar = { rules: [] };

/** Memoized radar rule compiler keyed by current settings and identity strings. */
export function getCompiledKeywordRadar(
  rawWords: string,
  selfName?: string | null,
  selfUsername?: string | null,
): CompiledKeywordRadar {
  const key = `${rawWords}\0${selfName ?? ""}\0${selfUsername ?? ""}`;
  if (key === cachedKey) return cachedCompiled;
  cachedKey = key;
  cachedCompiled = compileKeywordRadar(rawWords, selfName, selfUsername);
  return cachedCompiled;
}

/**
 * Checks whether `text` matches any compiled keyword rule, tolerating Russian case
 * inflections (>= 60% prefix match for >= 5-char rules) and homoglyph/leet obfuscation.
 */
export function matchKeywordRadar(
  text: string,
  compiled: CompiledKeywordRadar,
): string | null {
  if (!text || compiled.rules.length === 0) return null;
  const normalized = normalizeRadarText(text);
  const tokens = normalized.match(WORD_TOKEN_RE);
  if (!tokens || tokens.length === 0) return null;

  for (const rule of compiled.rules) {
    if (rule.words.length === 1) {
      const rw = rule.words[0];
      const sp = rule.stemPrefixes[0];
      for (const tok of tokens) {
        if (tokenMatchesRuleWord(tok, rw, sp)) return rule.raw;
      }
    } else if (tokens.length >= rule.words.length) {
      const n = rule.words.length;
      for (let i = 0; i <= tokens.length - n; i++) {
        let allMatch = true;
        for (let j = 0; j < n; j++) {
          if (!tokenMatchesRuleWord(tokens[i + j], rule.words[j], rule.stemPrefixes[j])) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) return rule.raw;
      }
    }
  }
  return null;
}
