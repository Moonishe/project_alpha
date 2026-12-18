import type { ActivityFilters, Message } from "./ipc";
import channelAds from "./assets/channel-ads.json";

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

/** Only forward rules that apply to this dialog. Whitelists do not disable custom regexes. */
export function activityFilters(dialog: AdBlockDialogRef, cfg: AdBlockConfig & {
  filterExcludePrivate?: boolean;
  filterExcludeGroups?: boolean;
  adRegexPresets: string[];
  adRegexCustom: string[];
}): ActivityFilters | undefined {
  if (isChatFilterExcluded(dialog.kind, cfg)) return;
  const channelAds = dialog.kind === "channel" && cfg.adBlockEnabled && !cfg.adBlockWhitelist.includes(dialog.id);
  const presetIds = cfg.adRegexPresets ?? [];
  const customRules = cfg.adRegexCustom ?? [];
  if (!channelAds && !presetIds.length && !customRules.length) return;
  return {
    channelAds,
    keywords: channelAds ? cfg.adBlockKeywords : "",
    presetIds: [...presetIds],
    customRules: [...customRules],
  };
}

export type AdDetectionResult = {
  isAd: boolean;
  reason: string;
};

// Keep the original rules and reasons shared with native activity counting.
const HIGH_CONFIDENCE_MARKERS = channelAds.markers.map(({ pattern, reason }) => ({
  pattern: new RegExp(pattern, "iu"), reason,
}));
const PROMO_RE = new RegExp(channelAds.promo, "i");
const EXTERNAL_CTA_RE = new RegExp(channelAds.cta, "i");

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
