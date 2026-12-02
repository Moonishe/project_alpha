import type { Message } from "./ipc";

export type AdBlockDialogRef = {
  id: number;
  kind: string;
  username?: string | null;
};

export type AdBlockConfig = {
  adBlockEnabled: boolean;
  adBlockKeywords: string;
  adBlockWhitelist: number[];
  filterExcludeChannels?: boolean;
};

export function isChatFilterExcluded(
  kind: string,
  cfg: {
    filterExcludePrivate?: boolean;
    filterExcludeGroups?: boolean;
    filterExcludeChannels?: boolean;
  },
): boolean {
  if ((kind === "user" || kind === "saved") && cfg.filterExcludePrivate) return true;
  if (kind === "group" && cfg.filterExcludeGroups) return true;
  if (kind === "channel" && cfg.filterExcludeChannels) return true;
  return false;
}

export type AdDetectionResult = {
  isAd: boolean;
  reason: string;
};

const HIGH_CONFIDENCE_MARKERS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /(^|[\s(])#реклама(?=$|[\s.,!?;:)])/iu, reason: "Хэштег #реклама" },
  { pattern: /(^|[\s(])#ad(?=$|[\s.,!?;:)])/iu, reason: "Хэштег #ad" },
  { pattern: /(^|[\s(])#партнерский(?=$|[\s.,!?;:)])/iu, reason: "Хэштег #партнерский" },
  { pattern: /(^|[\s(])#promo(?=$|[\s.,!?;:)])/iu, reason: "Хэштег #promo" },
  { pattern: /(^|[\s(])erid\s*:\s*[a-z0-9_-]{4,}/iu, reason: "Маркировка erid:" },
  { pattern: /(^|[\s«"(])о рекламодателе(?=$|[\s»".,!?;:)])/iu, reason: "Метка «о рекламодателе»" },
];

const PROMO_RE = /(промокод|promo\s*code|скидк[аи]\s+по\s+коду)/i;
const EXTERNAL_CTA_RE =
  /(t\.me\/\+|t\.me\/[a-z0-9_]+bot\b|https?:\/\/\S+|переходи(?:те)?|подписывай(?:тесь|ся)|регистрируй(?:тесь|ся)|забирай\s+бонус)/i;

/**
 * Pure ad-detection heuristic for channel messages.
 */
export function isAdMessage(
  msg: Message,
  dialog: AdBlockDialogRef | null,
  cfg: AdBlockConfig,
): AdDetectionResult {
  if (!cfg.adBlockEnabled || cfg.filterExcludeChannels) return { isAd: false, reason: "" };
  if (!dialog || dialog.kind !== "channel") return { isAd: false, reason: "" };
  if (cfg.adBlockWhitelist.includes(dialog.id)) return { isAd: false, reason: "" };

  const text = (msg.text || "").trim();
  if (!text) return { isAd: false, reason: "" };

  for (const marker of HIGH_CONFIDENCE_MARKERS) {
    if (marker.pattern.test(text)) {
      return { isAd: true, reason: marker.reason };
    }
  }

  if (PROMO_RE.test(text) && EXTERNAL_CTA_RE.test(text)) {
    return { isAd: true, reason: "Промокод и внешняя ссылка / CTA" };
  }

  const rawKeywords = cfg.adBlockKeywords.trim();
  if (rawKeywords) {
    const lower = text.toLowerCase();
    const keywords = rawKeywords
      .split(/[,;\n]+/)
      .map((k) => k.trim().toLowerCase())
      .filter((k) => k.length >= 2);
    for (const kw of keywords) {
      if (lower.includes(kw)) {
        return { isAd: true, reason: `Ключевое слово: ${kw}` };
      }
    }
  }

  return { isAd: false, reason: "" };
}
