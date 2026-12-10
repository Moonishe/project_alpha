/**
 * Bundled offline-first changelog and Ellada Ancient Greek calendar version mapping.
 *
 * Machine SemVer (`0.0.1-alpha.1`) is preserved for Cargo/Tauri updater ordering,
 * while the UI displays the Ellada four-segment alpha era (`0.0.0.1` · «Исток»).
 */
import releaseMeta from "../../release.json";

export interface ChangelogHighlight {
  readonly title: string;
  readonly text: string;
}

export interface ChangelogEntry {
  readonly version: string;
  readonly semver: string;
  readonly title: string;
  readonly calendar?: {
    readonly russian: string;
    readonly ancientGreek: string;
  };
  readonly layout: "feature" | "compact";
  readonly hero?: "adaptive-gradient";
  readonly highlights: readonly ChangelogHighlight[];
  readonly changes?: readonly string[];
}

export const CURRENT_RELEASE_META = releaseMeta;
export const LAST_SEEN_VERSION_KEY = "project_alpha.lastSeenVersion";

let sessionSeenVersion: string | null = null;

export const CHANGELOG: Readonly<Record<string, ChangelogEntry>> = {
  "0.0.0.2": {
    version: "0.0.0.2",
    semver: "0.0.1-alpha.2",
    title: "Рассвет",
    calendar: {
      russian: "Олимпиада I · Метагейтнион",
      ancientGreek: "Ὀλυμπιὰς Αʹ · Μεταγειτνιών",
    },
    layout: "compact",
    highlights: [
      {
        title: "Раздельные каналы Stable и Unstable",
        text: "Unstable обновляется строго от нестабильных релизов, Stable — только от стабильных.",
      },
      {
        title: "Истории, аватарки и обводка Архива",
        text: "Истории архивных чатов скрыты из основной ленты, в кружках отображаются реальные аватарки, а Архив подсвечивается при незаглушённых историях.",
      },
    ],
    changes: [
      "Плавный анимированный блюр и портал просмотрщика медиа поверх всех панелей.",
      "Список чатов теперь растягивается до 1200 px (с сохранением ширины при открытии дока).",
      "Исправлено уезжание плавающего окна «Настройки» за края экрана при уменьшении окна.",
    ],
  },
  "0.0.0.1": {
    version: "0.0.0.1",
    semver: "0.0.1-alpha.1",
    title: "Исток",
    calendar: {
      russian: "Олимпиада I · Гекатомбеон",
      ancientGreek: "Ὀλυμπιὰς Αʹ · Ἑκατομβαιών",
    },
    layout: "feature",
    hero: "adaptive-gradient",
    highlights: [
      {
        title: "Живые градиенты и стеклянная палитра",
        text: "Иконки, реакции, трей и стекло автоматически калибруются по контрасту OKLCH для тёмной и светлой тем.",
      },
      {
        title: "Тихие обновления прямо в боковом меню",
        text: "Загрузка идёт в фоне с заливкой логотипа α, сохраняет черновики и дожидается конца записи голосового.",
      },
    ],
  },
};

/**
 * Maps machine SemVer (`0.0.1-alpha.1`, `0.0.1-alpha.2`, `0.0.1`) to Ellada display version.
 * Leaves already-formatted 4-segment display versions untouched.
 */
export function formatDisplayVersion(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "");
  if (!clean) return releaseMeta.displayVersion;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) return clean;
  if (clean === releaseMeta.semver) return releaseMeta.displayVersion;
  const alphaMatch = /^0\.0\.1-alpha\.(\d+)$/.exec(clean);
  if (alphaMatch) return `0.0.0.${alphaMatch[1]}`;
  return clean;
}

/**
 * Compares 3- or 4-segment numeric display versions safely (`0.0.0.10 > 0.0.0.2`).
 */
export function compareDisplayVersions(a: string, b: string): number {
  const split = (v: string) => {
    const clean = formatDisplayVersion(v).split("+")[0] ?? "";
    const dash = clean.indexOf("-");
    const core = (dash >= 0 ? clean.slice(0, dash) : clean)
      .split(".")
      .map((seg) => {
        const n = Number.parseInt(seg, 10);
        return Number.isFinite(n) ? n : 0;
      });
    const pre = dash >= 0 ? clean.slice(dash + 1).split(".") : [];
    return { core, pre };
  };
  const pa = split(a);
  const pb = split(b);
  const len = Math.max(pa.core.length, pb.core.length, 4);
  for (let i = 0; i < len; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const preLen = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < preLen; i++) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : null;
    const nb = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa > sb ? 1 : -1;
    }
  }
  return 0;
}

export function getBundledChangelog(version?: string | null): ChangelogEntry {
  const display = formatDisplayVersion(version);
  return CHANGELOG[display] ?? CHANGELOG[releaseMeta.displayVersion];
}

export function buildPreviewChangelogEntry(
  version: string,
  notes: readonly string[],
): ChangelogEntry {
  const display = formatDisplayVersion(version);
  if (CHANGELOG[display]) return CHANGELOG[display];
  const safeNotes = notes.map((line) => line.trim()).filter(Boolean);
  return {
    version: display,
    semver: version,
    title: "Новое обновление",
    calendar: {
      russian: "Эллада · Новая сборка",
      ancientGreek: "Ἑλλάς · Νέα ἔκδοσις",
    },
    layout: "compact",
    highlights: [],
    changes:
      safeNotes.length > 0
        ? safeNotes
        : ["Улучшения стабильности, плавности интерфейса и исправления ошибок."],
  };
}

export function readLastSeenVersion(): string | null {
  let storedVal: string | null = null;
  try {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_SEEN_VERSION_KEY) : null;
    if (stored && stored.trim()) storedVal = formatDisplayVersion(stored);
  } catch {
    // Ignore storage failures in restricted environments.
  }
  if (sessionSeenVersion && storedVal) {
    return compareDisplayVersions(sessionSeenVersion, storedVal) >= 0
      ? sessionSeenVersion
      : storedVal;
  }
  return sessionSeenVersion ?? storedVal;
}

export function markVersionSeen(version: string): void {
  const normalized = formatDisplayVersion(version);
  const prev = readLastSeenVersion();
  const effective =
    prev && compareDisplayVersions(prev, normalized) > 0 ? prev : normalized;
  sessionSeenVersion = effective;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LAST_SEEN_VERSION_KEY, effective);
    }
  } catch {
    // Keep session-level seen marker even if localStorage throws.
  }
}

export function shouldShowWhatsNew(installedVersion: string | null | undefined): boolean {
  const current = formatDisplayVersion(installedVersion);
  const seen = readLastSeenVersion();
  if (!seen) return false;
  return compareDisplayVersions(current, seen) > 0;
}

export function seedInitialSeenVersion(installedVersion: string | null | undefined): void {
  if (!readLastSeenVersion()) {
    markVersionSeen(formatDisplayVersion(installedVersion));
  }
}
