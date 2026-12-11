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
  "0.002": {
    version: "0.002",
    semver: "0.0.2-unstable.1",
    title: "Рассвет",
    calendar: {
      russian: "Олимпиада I · Метагейтнион",
      ancientGreek: "Ὀλυμπιὰς Αʹ · Μεταγειτνιών",
    },
    layout: "feature",
    hero: "adaptive-gradient",
    highlights: [
      {
        title: "Быстрая панель чатов и Split-View",
        text: "Закрепляйте чаты в стеклянный док (Alt+1..9) и открывайте второй чат рядом через «Открыть чат рядом».",
      },
      {
        title: "Умный апдейтер, трей и плавный скролл",
        text: "Плавная прокрутка колёсиком, отмена и пропуск обновлений, перевод заметок, меню трея со списком аккаунтов и глубокая оптимизация ОЗУ.",
      },
    ],
    changes: [
      "Новая нумерация версий: Unstable — 0.001, 0.002…; Stable — десятые 0.010, 0.020, 0.100, 0.110.",
      "Quick Chats Dock (док закреплённых чатов для каждого аккаунта с drag-and-drop) и режим «Открыть чат рядом» (Split-View).",
      "ПКМ-меню иконки трея Windows со списком аккаунтов и тумблерами Ghost / Streamer + задачи Windows Taskbar Jump List.",
      "Автоапдейтер: кнопки «Пропустить эту версию», «Отменить загрузку» и перевод заметок релиза с возвратом к оригиналу.",
      "Настраиваемая быстрая строка действий в ПКМ-меню сообщений, раздельный двойной клик для входящих/исходящих и обратимое сворачивание флуда.",
      "Плавная прокрутка колёсиком мыши с регулировкой скорости без влияния на тачпад и с поддержкой Reduced Motion.",
    ],
  },
  "0.001": {
    version: "0.001",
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
        title: "Fluid Liquid Glass 2.0 и живые градиенты",
        text: "Иконки, реакции, трей, стеклянная палитра и пресет «Эллада» автоматически калибруются по контрасту OKLCH для тёмной и светлой тем.",
      },
      {
        title: "Тихие обновления Stable / Unstable",
        text: "Подписанная загрузка в фоне с заливкой α и поддержкой прокси, сохранение черновиков и ожидание конца записи голосового.",
      },
    ],
    changes: [
      "Истории: фильтрация архивных чатов, реальные аватарки в кружках и просмотрщике, акцентная обводка Архива при незаглушённых историях.",
      "Просмотрщик медиа: DOM-портал поверх всех панелей и плавный анимированный блюр при открытии и закрытии.",
      "Настройки и макет: сворачиваемые аккордеоны во всех 6 вкладках, удержание плавающего окна в экране и расширение списка чатов до 1200 px.",
      "15 нативных адаптаций AyuGram (Ghost Mode, очистка метаданных, инспектор каналов, регион номера, суммарные реакции) и быстрые команды .wiki / .gh по ПКМ.",
      "Оптимизация ОЗУ, плавный скролл, фикс иконки Windows и мерцания после Alt+Tab, плюс 5 волн аудита безопасности (DPAPI, SSRF, Outbox, песочница).",
    ],
  },
};

/**
 * Formats a positive monotonic build integer `N` into the 3-decimal display version:
 * `1 -> "0.001"`, `2 -> "0.002"`, `10 -> "0.010"`, `20 -> "0.020"`, `100 -> "0.100"`, `1000 -> "1.000"`.
 */
export function formatBuildNumber(n: number): string {
  const safe = Math.max(0, Math.floor(n));
  const major = Math.floor(safe / 1000);
  const rem = safe % 1000;
  return `${major}.${String(rem).padStart(3, "0")}`;
}

/**
 * Extracts the monotonic build integer `N` from any supported machine SemVer or display version:
 * - `0.0.2-unstable.1` -> 2, `0.0.10` -> 10, `0.0.110` -> 110
 * - `0.001` -> 1, `0.010` -> 10, `0.110` -> 110, `1.000` -> 1000
 * - Legacy `0.0.1-alpha.K` / `0.0.0.K` -> K
 */
export function parseBuildNumber(raw: string | null | undefined): number | null {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return null;
  const threeDec = /^(\d+)\.(\d{3})$/.exec(clean);
  if (threeDec) {
    return Number.parseInt(threeDec[1], 10) * 1000 + Number.parseInt(threeDec[2], 10);
  }
  const legacyAlpha = /^0\.0\.1-alpha\.(\d+)$/.exec(clean);
  if (legacyAlpha) return Number.parseInt(legacyAlpha[1], 10);
  const legacyFour = /^0\.0\.0\.(\d+)$/.exec(clean);
  if (legacyFour) return Number.parseInt(legacyFour[1], 10);
  const zeroSeries = /^0\.0\.(\d+)(?:-unstable\.\d+)?$/.exec(clean);
  if (zeroSeries) return Number.parseInt(zeroSeries[1], 10);
  return null;
}

/**
 * True when the version represents an Unstable release (`-unstable.` / `-alpha.` prerelease
 * or `N % 10 !== 0` in the `0.001 / 0.010` scheme).
 */
export function isUnstableVersion(raw: string | null | undefined): boolean {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return true;
  if (clean.includes("-")) return true;
  const n = parseBuildNumber(clean);
  if (n !== null) return n % 10 !== 0;
  return false;
}

/**
 * Maps machine SemVer (`0.0.2-unstable.1`, `0.0.10`, `0.0.110`, legacy `0.0.1-alpha.1`)
 * to the compact 3-decimal display version (`0.002`, `0.010`, `0.110`, `0.001`).
 */
export function formatDisplayVersion(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return releaseMeta.displayVersion;
  const n = parseBuildNumber(clean);
  if (n !== null) return formatBuildNumber(n);
  if (clean === releaseMeta.semver) return releaseMeta.displayVersion;
  return clean;
}

/**
 * Formats the user-facing version label cleanly (`0.001`, `0.002`, `0.010`, `0.020`, `0.100`, `0.110`).
 */
export function formatVersionBadge(semverOrRaw: string | null | undefined, displayOverride?: string): string {
  if (displayOverride && displayOverride.trim()) return formatDisplayVersion(displayOverride);
  return formatDisplayVersion(semverOrRaw);
}

/**
 * Compares display or SemVer versions monotonically (`0.010 > 0.009 > 0.002 > 0.001`,
 * `0.0.1-unstable.1 > 0.0.1-alpha.1`).
 */
export function compareDisplayVersions(a: string, b: string): number {
  const na = parseBuildNumber(a);
  const nb = parseBuildNumber(b);
  if (na !== null && nb !== null) {
    if (na !== nb) return na > nb ? 1 : -1;
    // Tie-break same build number: stable > unstable.<M> (numeric M) > legacy alpha.<M>.
    const parsePre = (raw: string): [number, number] => {
      const c = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
      const alphaM = /-alpha\.(\d+)$/.exec(c);
      if (alphaM) return [0, Number.parseInt(alphaM[1], 10)];
      const unsM = /-unstable\.(\d+)$/.exec(c);
      if (unsM) return [1, Number.parseInt(unsM[1], 10)];
      return [2, 0];
    };
    const [ra, subA] = parsePre(a);
    const [rb, subB] = parsePre(b);
    if (ra !== rb) return ra > rb ? 1 : -1;
    if (subA !== subB) return subA > subB ? 1 : -1;
    return 0;
  }
  const toCanonicalSemver = (v: string): string => {
    const clean = (v.split("+")[0] ?? "").trim().replace(/^v/i, "");
    const n = parseBuildNumber(clean);
    if (n !== null) {
      if (clean.includes("-")) return clean;
      return `0.0.${n}`;
    }
    return clean;
  };
  const split = (v: string) => {
    const clean = toCanonicalSemver(v);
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
  const len = Math.max(pa.core.length, pb.core.length, 3);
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
    const n1 = /^\d+$/.test(sa) ? Number.parseInt(sa, 10) : null;
    const n2 = /^\d+$/.test(sb) ? Number.parseInt(sb, 10) : null;
    if (n1 !== null && n2 !== null) {
      if (n1 !== n2) return n1 > n2 ? 1 : -1;
    } else if (n1 !== null) {
      return -1;
    } else if (n2 !== null) {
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
  const normalizedTarget = normalizeSeenIdentity(version);
  const bundled = CHANGELOG[display];
  if (bundled && normalizeSeenIdentity(bundled.semver) === normalizedTarget) {
    return bundled;
  }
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

function normalizeSeenIdentity(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return releaseMeta.semver;
  // Migrate legacy 4-segment display markers (`0.0.0.1` -> `0.0.1-alpha.1`)
  const legacyFour = /^0\.0\.0\.(\d+)$/.exec(clean);
  if (legacyFour) return `0.0.1-alpha.${Number.parseInt(legacyFour[1], 10)}`;
  // Migrate compact 3-decimal display markers (`0.001` -> `0.0.1-alpha.1`, `0.002` -> `0.0.2-unstable.1`, `0.010` -> `0.0.10`)
  const threeDec = /^(\d+)\.(\d{3})$/.exec(clean);
  if (threeDec) {
    const n = Number.parseInt(threeDec[1], 10) * 1000 + Number.parseInt(threeDec[2], 10);
    if (n === 1) return "0.0.1-alpha.1";
    return n % 10 === 0 ? `0.0.${n}` : `0.0.${n}-unstable.1`;
  }
  return clean;
}

export function readLastSeenVersion(): string | null {
  let storedVal: string | null = null;
  try {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem(LAST_SEEN_VERSION_KEY) : null;
    if (stored && stored.trim()) storedVal = normalizeSeenIdentity(stored);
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
  const normalized = normalizeSeenIdentity(version);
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
  const current = normalizeSeenIdentity(installedVersion);
  const seen = readLastSeenVersion();
  if (!seen) return false;
  return compareDisplayVersions(current, seen) > 0;
}

export function seedInitialSeenVersion(installedVersion: string | null | undefined): void {
  if (!readLastSeenVersion()) {
    markVersionSeen(normalizeSeenIdentity(installedVersion));
  }
}
