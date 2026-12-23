import { invoke } from "@tauri-apps/api/core";

export type CurrencyMatch = {
  start: number;
  end: number;
  raw: string;
  amount: number;
  code: string;
};

export type CurrencyRatesSnapshot = {
  base: string;
  updatedAt: number;
  rates: Record<string, number>;
  source: string;
  fiatUpdatedAt?: number | null;
  cryptoUpdatedAt?: number | null;
  fiatSource?: string | null;
  cryptoSource?: string | null;
};

const CRYPTO_CURRENCIES = new Set(["TON", "BTC", "ETH", "USDT"]);

export function isCryptoCurrency(code: string): boolean {
  return CRYPTO_CURRENCIES.has(code.toUpperCase());
}

export function resolveRateGroupFreshness(
  snap: CurrencyRatesSnapshot,
  codes: readonly string[],
): { source: string; updatedAt: number; mixedStale: boolean } {
  const usesCrypto = codes.some((c) => isCryptoCurrency(c));
  const usesFiat = codes.some((c) => !isCryptoCurrency(c));
  const fiatSrc = snap.fiatSource ?? snap.source;
  const fiatTs = snap.fiatUpdatedAt ?? snap.updatedAt;
  const cryptoSrc = snap.cryptoSource ?? snap.source;
  const cryptoTs = snap.cryptoUpdatedAt ?? snap.updatedAt;

  if (usesCrypto && !usesFiat) {
    return { source: cryptoSrc, updatedAt: cryptoTs, mixedStale: false };
  }
  if (!usesCrypto) {
    return { source: fiatSrc, updatedAt: fiatTs, mixedStale: false };
  }
  const rank = (s: string) => (s === "live" ? 2 : s === "cache" ? 1 : 0);
  const worstSource = rank(cryptoSrc) <= rank(fiatSrc) ? cryptoSrc : fiatSrc;
  const oldestTs = Math.min(fiatTs || snap.updatedAt, cryptoTs || snap.updatedAt);
  return {
    source: worstSource,
    updatedAt: oldestTs,
    mixedStale: cryptoSrc !== fiatSrc || cryptoTs !== fiatTs,
  };
}

export const CURRENCY_LABELS: Record<string, string> = {
  RUB: "₽ RUB",
  USD: "$ USD",
  EUR: "€ EUR",
  UAH: "₴ UAH",
  KZT: "₸ KZT",
  GBP: "£ GBP",
  CNY: "¥ CNY",
  JPY: "¥ JPY",
  TRY: "₺ TRY",
  BYN: "Br BYN",
  PLN: "zł PLN",
  CHF: "CHF",
  AED: "AED",
  USDT: "USDT",
  TON: "TON",
  BTC: "BTC",
  ETH: "ETH",
};

export const FALLBACK_RATES: Record<string, number> = {
  USD: 1.0,
  EUR: 0.92,
  RUB: 92.0,
  UAH: 41.2,
  KZT: 495.0,
  GBP: 0.79,
  CNY: 7.24,
  JPY: 153.0,
  TRY: 34.5,
  BYN: 3.28,
  PLN: 4.05,
  CHF: 0.88,
  AED: 3.6725,
  USDT: 1.0,
  TON: 1 / 5.4,
  BTC: 1 / 95000,
  ETH: 1 / 3300,
};

const SYMBOL_TO_CODE: Record<string, string> = {
  $: "USD",
  "€": "EUR",
  "₽": "RUB",
  "₴": "UAH",
  "₸": "KZT",
  "£": "GBP",
  "¥": "CNY",
  "₺": "TRY",
};

const TOKEN_TO_CODE: Record<string, string> = {
  usd: "USD",
  usdt: "USDT",
  eur: "EUR",
  rub: "RUB",
  rur: "RUB",
  uah: "UAH",
  kzt: "KZT",
  gbp: "GBP",
  cny: "CNY",
  jpy: "JPY",
  try: "TRY",
  byn: "BYN",
  pln: "PLN",
  chf: "CHF",
  aed: "AED",
  ton: "TON",
  btc: "BTC",
  eth: "ETH",
  руб: "RUB",
  рублей: "RUB",
  рубля: "RUB",
  рубль: "RUB",
  р: "RUB",
  долл: "USD",
  доллар: "USD",
  долларов: "USD",
  доллара: "USD",
  евро: "EUR",
  грн: "UAH",
  тенге: "KZT",
  тг: "KZT",
  лир: "TRY",
  лиры: "TRY",
  юань: "CNY",
  юаней: "CNY",
  фунт: "GBP",
  фунтов: "GBP",
};

const HINT_RE = /[$€₽₴₸£¥₺]|(?:usd|usdt|eur|rub|rur|uah|kzt|gbp|cny|jpy|try|byn|pln|chf|aed|ton|btc|eth|руб|долл|евро|грн|тенге|тг|лир|юан|фунт|р\.)/i;
// A three-digit group must end at a digit boundary: 0,01234 is one fraction.
const MONEY_NUMBER = /\d{1,15}(?:[ \u00A0,]\d{3}(?!\d)){0,4}(?:[.,]\d{1,8})?/;
const PREFIX_RE = new RegExp(String.raw`([$€₽₴₸£¥₺])\s?(${MONEY_NUMBER.source})(?:\s?(k|к|тыс\.?|m|млн)(?![\p{L}\p{N}_]))?`, "giu");
const SUFFIX_RE = new RegExp(String.raw`(${MONEY_NUMBER.source})(?:\s?(k|к|тыс\.?|m|млн))?\s?([$€₽₴₸£¥₺]|usdt|usd|eur|rub|rur|uah|kzt|gbp|cny|jpy|try|byn|pln|chf|aed|ton|btc|eth|рублей|рубля|рубль|руб\.?|долларов|доллара|доллар|долл\.?|евро|грн\.?|тенге|тг\.?|лиры|лир|юаней|юань|фунтов|фунт|р\.)`, "gi");

const MAX_MATCHES = 32;
const CACHE_TTL_MS = 6 * 3600 * 1000;

let cachedRates: CurrencyRatesSnapshot | null = null;
let inflightRates: Promise<CurrencyRatesSnapshot> | null = null;

export function hasCurrencyHint(text: string): boolean {
  return text.length >= 2 && HINT_RE.test(text);
}

function normalizeNumber(numRaw: string, multRaw: string | undefined): number | null {
  let s = numRaw.replace(/[ \u00A0]/g, "");
  // Distinguish thousands commas (`1,250` or `1,250.50`) from decimal comma (`49,99`).
  if (!/^0+,\d+$/.test(s) && /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, "");
  } else if (s.includes(",") && !s.includes(".")) {
    s = s.replace(",", ".");
  } else {
    s = s.replace(/,/g, "");
  }
  let val = Number(s);
  if (!Number.isFinite(val) || val <= 0) return null;
  if (multRaw) {
    const m = multRaw.toLowerCase();
    if (m.startsWith("k") || m.startsWith("к") || m.startsWith("тыс")) {
      val *= 1_000;
    } else if (m.startsWith("m") || m.startsWith("млн")) {
      val *= 1_000_000;
    }
  }
  if (!Number.isFinite(val) || val <= 0 || val > 1e14) return null;
  return val;
}

function resolveCurrencyCode(rawToken: string): string | null {
  const sym = SYMBOL_TO_CODE[rawToken];
  if (sym) return sym;
  const cleaned = rawToken.toLowerCase().replace(/\.$/, "");
  return TOKEN_TO_CODE[cleaned] ?? null;
}

function isBoundarySafe(text: string, start: number, end: number): boolean {
  const prev = start > 0 ? text[start - 1] : "";
  const next = end < text.length ? text[end] : "";
  if (prev && /[\p{L}\p{N}_/\\.:]/u.test(prev)) return false;
  // Don't salvage the digits after a decimal comma as a new sum.
  if (prev === "," && start >= 2 && /\d/.test(text[start - 2]) && /\d/.test(text[start])) return false;
  if (next && /[\p{L}\p{N}_/\\:]/u.test(next)) return false;
  if (next === "." && end + 1 < text.length && /\d/.test(text[end + 1])) return false;
  return true;
}

function unarySignAllowed(text: string, signAt: number): boolean {
  return signAt === 0 || /[\s([{:=,;]/u.test(text[signAt - 1]);
}

function isMoneyMinus(char: string | undefined): boolean {
  return char === "-" || char === "−";
}

function extractUnsignedCurrencyMatches(text: string): CurrencyMatch[] {
  if (!hasCurrencyHint(text)) return [];
  const candidates: CurrencyMatch[] = [];

  PREFIX_RE.lastIndex = 0;
  for (let m = PREFIX_RE.exec(text); m !== null; m = PREFIX_RE.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!isBoundarySafe(text, start, end)) continue;
    const code = resolveCurrencyCode(m[1]);
    const amount = normalizeNumber(m[2], m[3]);
    if (code && amount !== null) {
      candidates.push({ start, end, raw: m[0], amount, code });
    }
  }

  SUFFIX_RE.lastIndex = 0;
  for (let m = SUFFIX_RE.exec(text); m !== null; m = SUFFIX_RE.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    if (!isBoundarySafe(text, start, end)) continue;
    const code = resolveCurrencyCode(m[3]);
    const amount = normalizeNumber(m[1], m[2]);
    if (code && amount !== null) {
      candidates.push({ start, end, raw: m[0], amount, code });
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);

  const out: CurrencyMatch[] = [];
  let lastEnd = -1;
  for (const item of candidates) {
    if (item.start < lastEnd) continue;
    out.push(item);
    lastEnd = item.end;
    if (out.length >= MAX_MATCHES) break;
  }
  return out;
}

export function extractCurrencyMatches(text: string): CurrencyMatch[] {
  if (!hasCurrencyHint(text)) return [];
  if (!/[-−]/.test(text)) return extractUnsignedCurrencyMatches(text);

  // Strip candidate inner minus in prefix form (`$-50`, `€-19.99`) only when
  // the currency symbol sits at a valid unary boundary (never touching `100€-20`).
  const innerSign = /(?<=^|[\s([{:=,;])([$€₽₴₸£¥₺])[-−](?=\d)/gu;
  const sourceAt: number[] = [];
  let input = "";
  let from = 0;
  for (const sign of text.matchAll(innerSign)) {
    const at = sign.index! + sign[1].length;
    input += text.slice(from, at);
    for (let i = from; i < at; i++) sourceAt.push(i);
    from = at + 1;
  }
  input += text.slice(from);
  for (let i = from; i < text.length; i++) sourceAt.push(i);

  const out: CurrencyMatch[] = [];
  for (const item of extractUnsignedCurrencyMatches(input)) {
    const start = sourceAt[item.start];
    const end = sourceAt[item.end - 1] + 1;
    const innerCount = end - start - (item.end - item.start);
    const outer = start > 0 && isMoneyMinus(text[start - 1]);
    if (innerCount > 1 || (outer && innerCount !== 0)) continue;

    const signedStart = outer ? start - 1 : start;
    const negative = outer || innerCount === 1;
    if (negative && !unarySignAllowed(text, signedStart)) continue;
    if (!isBoundarySafe(text, signedStart, end)) continue;

    const amount = negative && item.amount !== 0 ? -item.amount : item.amount;
    out.push({
      start: signedStart,
      end,
      raw: text.slice(signedStart, end),
      amount,
      code: item.code,
    });
  }
  return out;
}

export function convertAmount(
  amount: number,
  from: string,
  to: string,
  rates: Record<string, number>,
): number | null {
  if (!Number.isFinite(amount)) return null;
  if (from === to) return amount;
  const fromRate = rates[from];
  const toRate = rates[to];
  if (!Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    return null;
  }
  const converted = (amount / fromRate) * toRate;
  return Number.isFinite(converted) ? converted : null;
}

export function formatMoney(amount: number, code: string): string {
  const isCrypto = code === "BTC" || code === "ETH" || code === "TON";
  let digits = 2;
  if (isCrypto) {
    const abs = Math.abs(amount);
    if (abs < 0.01) digits = code === "BTC" ? 8 : 6;
    else if (abs < 10) digits = 4;
  } else if (Math.abs(amount) >= 100 && Math.abs(amount - Math.round(amount)) < 0.005) {
    digits = 0;
  }
  const formatted = new Intl.NumberFormat("ru-RU", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  }).format(amount);
  const symbol = Object.entries(SYMBOL_TO_CODE).find(([, c]) => c === code)?.[0];
  return symbol ? `${formatted} ${symbol}` : `${formatted} ${code}`;
}

let ratesRequestGen = 0;
let lastAppliedRatesGen = 0;

export function resetCurrencyRatesCacheForTest(): void {
  cachedRates = null;
  inflightRates = null;
  ratesRequestGen = 0;
  lastAppliedRatesGen = 0;
}

export async function getCurrencyRates(forceRefresh = false): Promise<CurrencyRatesSnapshot> {
  // A reopened popover must join an ongoing manual refresh before trying the cache.
  if (!forceRefresh && inflightRates) return inflightRates;
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedRates &&
    cachedRates.updatedAt > 0 &&
    cachedRates.updatedAt * 1000 <= now &&
    now - cachedRates.updatedAt * 1000 < CACHE_TTL_MS
  ) {
    return cachedRates;
  }
  const reqGen = ++ratesRequestGen;
  const task = invoke<CurrencyRatesSnapshot>("currency_rates", { forceRefresh })
    .then((snap) => {
      if (snap && snap.rates && Object.keys(snap.rates).length > 0) {
        if (snap.source === "fallback") return cachedRates ?? snap;
        if (reqGen >= lastAppliedRatesGen) {
          lastAppliedRatesGen = reqGen;
          // Keep the original result live for its caller, as in the Rust cache.
          cachedRates = {
            ...snap,
            source: snap.source === "live" ? "cache" : snap.source,
            fiatSource: snap.fiatSource === "live" ? "cache" : snap.fiatSource,
            cryptoSource: snap.cryptoSource === "live" ? "cache" : snap.cryptoSource,
          };
          return snap;
        }
        return cachedRates ?? snap;
      }
      throw new Error("empty rates");
    })
    .catch(() => {
      if (cachedRates) return cachedRates;
      return {
        base: "USD",
        updatedAt: Math.floor(now / 1000),
        rates: FALLBACK_RATES,
        source: "fallback",
        fiatUpdatedAt: Math.floor(now / 1000),
        cryptoUpdatedAt: Math.floor(now / 1000),
        fiatSource: "fallback",
        cryptoSource: "fallback",
      };
    })
    .finally(() => {
      if (inflightRates === task) inflightRates = null;
    });
  inflightRates = task;
  return task;
}
