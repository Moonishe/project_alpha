/**
 * Bundled offline-first changelog and version mapping.
 *
 * Machine SemVer (`0.0.1-alpha.1`) is preserved for Cargo/Tauri updater ordering,
 * while the UI displays compact release versions (`0.001`, `0.002`, ...).
 */
import releaseMeta from "../../release.json";

export interface ChangelogHighlight {
  readonly title: string;
  readonly text: string;
}

export interface ChangelogEntry {
  readonly version: string;
  readonly semver: string;
  readonly title?: string;
  readonly calendar?: {
    readonly russian: string;
    readonly ancientGreek: string;
  };
  readonly layout: "feature" | "compact";
  readonly hero?: "adaptive-gradient" | "craft-and-speed";
  readonly highlights: readonly ChangelogHighlight[];
  readonly changes?: readonly string[];
}

export const CURRENT_RELEASE_META = releaseMeta;
export const LAST_SEEN_VERSION_KEY = "project_alpha.lastSeenVersion";

let sessionSeenVersion: string | null = null;

export const CHANGELOG: Readonly<Record<string, ChangelogEntry>> = {
  "0.0.5 unstable": {
    version: "0.0.5 unstable",
    semver: "0.0.5-unstable.1",
    layout: "feature",
    hero: "craft-and-speed",
    highlights: [
      {
        title: "Профиль, шкала чата и компактная рельса папок",
        text: "Адаптивный профиль с чистыми темами и QR, центрированные маркеры на шкале времени чата, сокращённый столбец папок с круглой кнопкой Настроек снизу и очищенное меню.",
      },
      {
        title: "Приватность спойлеров, SQLite v55 и надёжность",
        text: "Единая защита спойлеров в превью и ленте, дедупликация прочтений и присутствия, чек-листы с entities, счётчики медиа профиля и ротация ключа подписи автообновлений.",
      },
    ],
    changes: [
      "Профиль (InfoPanel): адаптивные горизонтальный и вертикальный макеты, выровненные био и кнопка QR, полноширинный раскрытый плейлист ProfileMusic, сбалансированная галерея ProfileGifts и исправленный контраст иконок при profileAccentBackground.",
      "Шкала времени чата: маркеры и кластеры отцентрированы на треке, вертикальный drag по маркеру плавно переходит в скрабинг, пилюля даты не мигает при наведении.",
      "Боковая панель папок и меню: столбец папок сжат по высоте содержимого, снизу добавлена круглая кнопка-шестерёнка Настроек, из меню убраны лишние кнопки переключения темы и экономии памяти.",
      "Защита спойлеров во всех превью чатов, форумов, ленте каналов и чек-листах, а также сохранение entities в задачах чек-листов.",
      "Дедупликация read-watermark и реакций TheLooker, раздельное хранение присутствия и активности, защита групповых упоминаний в коде и ссылках.",
      "SQLite v52–v55: индексы read_receipts, защита outbox_watermarks и счётчики медиа профиля (peer_media_counts).",
      "Ротация ключа подписи автообновлений Tauri (4F9F2E780CFFF4A1): для обновления с 0.0.4 потребуется одна ручная установка инсталлятора.",
    ],
  },
  "0.0.4 unstable": {
    version: "0.0.4 unstable",
    semver: "0.0.4-unstable.2",
    layout: "feature",
    hero: "craft-and-speed",
    highlights: [
      {
        title: "SecretVault, песочница плагинов и PDF-защита",
        text: "Ключи DeepL/LLM перенесены в защищённое хранилище, Worker-песочница блокирует eval/Function/.constructor, а локальный PDF-просмотрщик ограничен 25 МБ и защищён noforwards.",
      },
      {
        title: "Центр загрузок, анимации и компактный UI",
        text: "Честная отмена save_file с очисткой .part, восстановление анимаций после пробуждения WebView2, переходы папок и панелей, дата и время с секундами в каналах.",
      },
    ],
    changes: [
      "Восстановлены анимации интерфейса после пробуждения WebView2 (motionPolicy/perfEco), добавлены плавные переходы папок, 7 панелей и 6 бэкдропов модалок.",
      "В списке каналов дата выводится сверху (ДД.ММ.ГГ), серое время с секундами под ней, и выровнена галочка «Прочитано/Отправлено».",
      "Перенос ключей DeepL/LLM в SecretVault, редактирование секретов в IPC и защита KEEP_SECRET_SENTINEL.",
      "Запрет самовыдачи прав плагинов и усиленная runtime-песочница Worker без fallback на new Function.",
      "Центр загрузок с дедупликацией, честной отменой save_file (удаление .part) и безопасным открытием файлов только из загрузок/документов.",
      "Локальный zero-network PDF-просмотрщик с предпроверкой и потоковым лимитом 25 МБ + сквозная защита noforwards.",
      "Свайпы ответа/пересылки с подтверждением адресата, свайп-архив и перенос в папки с Undo.",
      "Источники «Избранного» с тегами и серверным курсором, администраторы/журнал/права, очередь отложенных без лимита 6 и пофайловые спойлеры в альбомах.",
      "Синхронная LRC-лирика в плеере, корректный учёт тихих закреплений и глобального мута групп/каналов, плюс полная адаптация под компактные окна 360×360.",
    ],
  },
  "0.0.3 unstable": {
    version: "0.0.3 unstable",
    semver: "0.0.3-unstable.1",
    layout: "feature",
    hero: "craft-and-speed",
    highlights: [
      {
        title: "Инлайн-боты, edit_media и AI-инструменты",
        text: "Ищите гифки и медиа через @gif/@vid/@pic прямо в композере, заменяйте фото и файлы в отправленных сообщениях и сокращайте длинные посты в 1 клик.",
      },
      {
        title: "Кольцевая память, обои и экономия ОЗУ",
        text: "Удобный кружок кэша с мультивыбором категорий, паттерновые и пользовательские обои, спойлеры с частицами, SQLite WAL-пул и сниженный расход памяти.",
      },
    ],
    changes: [
      "Инлайн-боты в композере (@gif, @vid, @pic, @vote…) с быстрой сеткой превью и отправкой результатов.",
      "Замена медиа в уже отправленных сообщениях (фото, видео/GIF, файлы и элементы альбомов) без удаления сообщения.",
      "LaTeX-формулы ($...$ / $$...$$) на MathML и лёгкая подсветка кода на 30+ языках с кнопкой копирования.",
      "Официальные AI-инструменты Telegram: саммари длинных сообщений и AI-редактура текста в композере (строго opt-in).",
      "Всплывающая панель форматирования выделенного текста, живая подсветка Markdown и настройка превью ссылок в 1 клик.",
      "Увеличенная интерактивная кольцевая диаграмма кэша с кликабельными секторами, мультивыбором и защитой БД/удалённых медиа.",
      "Паттерновые и загружаемые обои чата (PNG/SVG в IndexedDB), спойлеры с частицами и строка «кто прочитал» в группах.",
      "Двухпоточный пул чтения SQLite WAL, агрессивная очистка кэшей при простое, возврат плавных анимаций и самовосстановление после Alt+Tab.",
    ],
  },
  "0.0.2 unstable": {
    version: "0.0.2 unstable",
    semver: "0.0.2-unstable.1",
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
  "0.0.1 unstable": {
    version: "0.0.1 unstable",
    semver: "0.0.1-alpha.1",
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
  const zeroSeries = /^0\.0\.(\d+)(?:(?:-unstable\.\d+|\s+unstable))?$/i.exec(clean);
  if (zeroSeries) return Number.parseInt(zeroSeries[1], 10);
  return null;
}

/**
 * True when the version represents an Unstable release (`-unstable.` / `-alpha.` prerelease,
 * `unstable` suffix, or `N % 10 !== 0`).
 */
export function isUnstableVersion(raw: string | null | undefined): boolean {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return true;
  if (clean.includes("-") || /\bunstable\b/i.test(clean)) return true;
  const n = parseBuildNumber(clean);
  if (n !== null) return n % 10 !== 0;
  return false;
}

/**
 * Maps machine SemVer (`0.0.4-unstable.2`, `0.0.10`, legacy `0.0.1-alpha.1` / `0.002`)
 * to the readable version label (`0.0.4 unstable`, `0.0.10`, `0.0.1 unstable`, `0.0.2 unstable`).
 */
export function formatDisplayVersion(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return releaseMeta.displayVersion;
  if (clean === releaseMeta.semver) return releaseMeta.displayVersion;
  const alreadyLabeled = /^(\d+\.\d+\.\d+)\s+unstable$/i.exec(clean);
  if (alreadyLabeled) return `${alreadyLabeled[1]} unstable`;
  const prerelease = /^(\d+\.\d+\.\d+)-(?:unstable|alpha)\.\d+$/i.exec(clean);
  if (prerelease) return `${prerelease[1]} unstable`;
  const stableCore = /^(\d+\.\d+\.\d+)$/.exec(clean);
  if (stableCore) return stableCore[1];
  const n = parseBuildNumber(clean);
  if (n !== null) {
    const major = Math.floor(n / 1000);
    const patch = n % 1000;
    const base = `${major}.0.${patch}`;
    return isUnstableVersion(clean) ? `${base} unstable` : base;
  }
  return clean;
}

/**
 * Formats the user-facing version label cleanly (`0.0.4 unstable`, `0.0.10`, ...).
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
  // Compare normalized identities: alpha.K's display number is K, but its
  // SemVer patch is still 1. Display aliases follow the same rules as stored ones.
  const split = (v: string) => {
    const clean = v.trim() ? normalizeSeenIdentity(v) : "0.0.0";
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
    const n1 = /^\d+$/.test(sa) ? BigInt(sa) : null;
    const n2 = /^\d+$/.test(sb) ? BigInt(sb) : null;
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
  return buildPreviewChangelogEntry(normalizeSeenIdentity(version), []);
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
    layout: "compact",
    highlights: [],
    changes:
      safeNotes.length > 0
        ? safeNotes
        : ["Описание этой версии пока недоступно."],
  };
}

function normalizeSeenIdentity(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().replace(/^v/i, "").split("+")[0] ?? "";
  if (!clean) return releaseMeta.semver;
  if (clean === releaseMeta.displayVersion) return releaseMeta.semver;
  // Migrate readable display markers (`0.0.2 unstable` -> `0.0.2-unstable.1`)
  const labeledUnstable = /^(\d+\.\d+\.\d+)\s+unstable$/i.exec(clean);
  if (labeledUnstable) {
    return labeledUnstable[1] === "0.0.1" ? "0.0.1-alpha.1" : `${labeledUnstable[1]}-unstable.1`;
  }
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
