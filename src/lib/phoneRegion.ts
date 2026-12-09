/**
 * Offline approximate phone region lookup by ITU-T E.164 calling code.
 *
 * Respects privacy: callers MUST NOT render the resolved region whenever the
 * phone number is masked/hidden by `hidePhoneMode` or `streamerMode`.
 * Shared numbering plans (+1 NANP, +7 RU/KZ) are clearly handled and every
 * result is marked `approximate: true`.
 */

export type PhoneRegionInfo = {
  iso: string;
  flag: string;
  country: string;
  callingCode: string;
  approximate: true;
};

type PrefixEntry = readonly [prefix: string, iso: string, country: string];

function isoToFlag(iso: string): string {
  if (iso === "TG") return "💎";
  if (!/^[A-Z]{2}$/.test(iso)) return "🌐";
  const a = 0x1f1e6 + (iso.charCodeAt(0) - 65);
  const b = 0x1f1e6 + (iso.charCodeAt(1) - 65);
  return String.fromCodePoint(a, b);
}

// Canadian NANP area codes (subset of major codes for better +1 accuracy).
const CANADA_NANP = new Set([
  "204", "226", "236", "249", "250", "263", "289", "306", "343", "365", "367",
  "368", "403", "416", "418", "431", "437", "438", "450", "468", "474", "506",
  "514", "519", "548", "579", "581", "584", "587", "604", "613", "639", "647",
  "672", "683", "705", "709", "742", "753", "778", "780", "782", "807", "819",
  "825", "867", "873", "902", "905",
]);

// Sorted longest-prefix-first for deterministic matching.
const CALLING_CODES: readonly PrefixEntry[] = [
  // Telegram anonymous Fragment numbers
  ["888", "TG", "Telegram Fragment"],
  // Kazakhstan vs Russia (+7)
  ["76", "KZ", "Казахстан"],
  ["77", "KZ", "Казахстан"],
  // 3-digit calling codes
  ["375", "BY", "Беларусь"],
  ["380", "UA", "Украина"],
  ["998", "UZ", "Узбекистан"],
  ["996", "KG", "Кыргызстан"],
  ["995", "GE", "Грузия"],
  ["994", "AZ", "Азербайджан"],
  ["993", "TM", "Туркменистан"],
  ["992", "TJ", "Таджикистан"],
  ["374", "AM", "Армения"],
  ["373", "MD", "Молдова"],
  ["372", "EE", "Эстония"],
  ["371", "LV", "Латвия"],
  ["370", "LT", "Литва"],
  ["358", "FI", "Финляндия"],
  ["351", "PT", "Португалия"],
  ["353", "IE", "Ирландия"],
  ["354", "IS", "Исландия"],
  ["357", "CY", "Кипр"],
  ["359", "BG", "Болгария"],
  ["381", "RS", "Сербия"],
  ["382", "ME", "Черногория"],
  ["385", "HR", "Хорватия"],
  ["386", "SI", "Словения"],
  ["387", "BA", "Босния и Герцеговина"],
  ["389", "MK", "Северная Македония"],
  ["420", "CZ", "Чехия"],
  ["421", "SK", "Словакия"],
  ["971", "AE", "ОАЭ"],
  ["972", "IL", "Израиль"],
  ["966", "SA", "Саудовская Аравия"],
  ["852", "HK", "Гонконг"],
  ["886", "TW", "Тайвань"],
  // 2-digit calling codes
  ["30", "GR", "Греция"],
  ["31", "NL", "Нидерланды"],
  ["32", "BE", "Бельгия"],
  ["33", "FR", "Франция"],
  ["34", "ES", "Испания"],
  ["36", "HU", "Венгрия"],
  ["39", "IT", "Италия"],
  ["40", "RO", "Румыния"],
  ["41", "CH", "Швейцария"],
  ["43", "AT", "Австрия"],
  ["44", "GB", "Великобритания"],
  ["45", "DK", "Дания"],
  ["46", "SE", "Швеция"],
  ["47", "NO", "Норвегия"],
  ["48", "PL", "Польша"],
  ["49", "DE", "Германия"],
  ["52", "MX", "Мексика"],
  ["54", "AR", "Аргентина"],
  ["55", "BR", "Бразилия"],
  ["56", "CL", "Чили"],
  ["57", "CO", "Колумбия"],
  ["60", "MY", "Малайзия"],
  ["61", "AU", "Австралия"],
  ["62", "ID", "Индонезия"],
  ["63", "PH", "Филиппины"],
  ["64", "NZ", "Новая Зеландия"],
  ["65", "SG", "Сингапур"],
  ["66", "TH", "Таиланд"],
  ["81", "JP", "Япония"],
  ["82", "KR", "Южная Корея"],
  ["84", "VN", "Вьетнам"],
  ["86", "CN", "Китай"],
  ["90", "TR", "Турция"],
  ["91", "IN", "Индия"],
  ["92", "PK", "Пакистан"],
  ["98", "IR", "Иран"],
  ["20", "EG", "Египет"],
  ["27", "ZA", "ЮАР"],
  // 1-digit calling codes
  ["7", "RU", "Россия"],
];

export type PhoneRegionOptions = {
  /** Required privacy gate: returns null whenever the number is masked/hidden. */
  masked: boolean;
  /** Required privacy gate: returns null whenever streamer mode is active. */
  streamerMode: boolean;
  /** Telegram `info.phone` stores international E.164 digits without a leading `+`. */
  assumeE164?: boolean;
};

export function resolvePhoneRegion(
  rawPhone: string | null | undefined,
  opts: PhoneRegionOptions,
): PhoneRegionInfo | null {
  if (!rawPhone || opts.masked || opts.streamerMode) return null;
  const trimmed = rawPhone.trim();
  const hasExplicitIntl = trimmed.startsWith("+") || trimmed.startsWith("00");
  if (!hasExplicitIntl && !opts.assumeE164) return null;
  const normalized = trimmed.startsWith("00") ? trimmed.slice(2) : trimmed;
  const digits = normalized.replace(/\D+/g, "");
  if (digits.length < 7 || digits.length > 15) return null;

  if (digits.startsWith("1") && digits.length >= 10) {
    const area = digits.slice(1, 4);
    const isCanada = CANADA_NANP.has(area);
    const iso = isCanada ? "CA" : "US";
    return {
      iso,
      flag: isCanada ? isoToFlag("CA") : "🌎",
      country: isCanada ? "Канада (NANP)" : "NANP (США / Карибы)",
      callingCode: "+1",
      approximate: true,
    };
  }

  for (const [prefix, iso, country] of CALLING_CODES) {
    if (digits.startsWith(prefix)) {
      const callingCode = prefix === "76" || prefix === "77" ? "+7" : `+${prefix}`;
      return {
        iso,
        flag: isoToFlag(iso),
        country,
        callingCode,
        approximate: true,
      };
    }
  }

  return null;
}
