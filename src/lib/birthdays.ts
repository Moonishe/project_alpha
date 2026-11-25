/**
 * Contact birthday date math and formatting helpers for the sidebar pill.
 */

export type BirthdayEntry = {
  peerId: number;
  name: string;
  photoId: string | null;
  day: number;
  month: number;
  year: number | null;
};

export type UpcomingBirthday = BirthdayEntry & {
  daysUntil: number;
};

const MS_PER_DAY = 86_400_000;
const SHORT_DATE_FMT = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" });

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function dateForYear(year: number, month: number, day: number): Date | null {
  if (month === 2 && day === 29 && !isLeapYear(year)) {
    return new Date(year, 1, 28);
  }
  const candidate = new Date(year, month - 1, day);
  if (candidate.getFullYear() !== year || candidate.getMonth() !== month - 1 || candidate.getDate() !== day) {
    return null;
  }
  return candidate;
}

function nextOccurrence(day: number, month: number, now: Date): Date | null {
  if (!Number.isInteger(day) || !Number.isInteger(month) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const today = startOfLocalDay(now);
  let target = dateForYear(today.getFullYear(), month, day);
  if (!target) return null;
  if (target.getTime() < today.getTime()) {
    target = dateForYear(today.getFullYear() + 1, month, day);
  }
  return target;
}

/** Returns the number of calendar days until the next occurrence of (day, month), or Infinity if invalid. */
export function daysUntilBirthday(entry: Pick<BirthdayEntry, "day" | "month">, now?: Date): number;
export function daysUntilBirthday(day: number, month: number, now?: Date): number;
export function daysUntilBirthday(
  entryOrDay: Pick<BirthdayEntry, "day" | "month"> | number,
  monthOrNow?: number | Date,
  maybeNow?: Date,
): number {
  const day = typeof entryOrDay === "number" ? entryOrDay : entryOrDay.day;
  const month = typeof entryOrDay === "number" ? (monthOrNow as number) : entryOrDay.month;
  const now = typeof entryOrDay === "number" ? (maybeNow ?? new Date()) : ((monthOrNow as Date | undefined) ?? new Date());

  const today = startOfLocalDay(now);
  const target = nextOccurrence(day, month, today);
  if (!target) return Infinity;
  return Math.round((target.getTime() - today.getTime()) / MS_PER_DAY);
}

/** Filters and sorts birthdays occurring within `withinDays` (default 30), nearest first. */
export function nearestBirthdays(
  entries: readonly BirthdayEntry[],
  withinDays = 30,
  now: Date = new Date(),
): UpcomingBirthday[] {
  const result: UpcomingBirthday[] = [];
  for (const entry of entries) {
    const daysUntil = daysUntilBirthday(entry, now);
    if (daysUntil >= 0 && daysUntil <= withinDays) {
      result.push({ ...entry, daysUntil });
    }
  }
  result.sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name, "ru"));
  return result;
}

/** Formats a birthday relative to `now` ("сегодня", "завтра", or short Russian date like "15 мая"). */
export function formatBirthdayShort(entry: Pick<BirthdayEntry, "day" | "month">, now?: Date): string;
export function formatBirthdayShort(day: number, month: number, now?: Date): string;
export function formatBirthdayShort(
  entryOrDay: Pick<BirthdayEntry, "day" | "month"> | number,
  monthOrNow?: number | Date,
  maybeNow?: Date,
): string {
  const day = typeof entryOrDay === "number" ? entryOrDay : entryOrDay.day;
  const month = typeof entryOrDay === "number" ? (monthOrNow as number) : entryOrDay.month;
  const now = typeof entryOrDay === "number" ? (maybeNow ?? new Date()) : ((monthOrNow as Date | undefined) ?? new Date());

  const days = daysUntilBirthday(day, month, now);
  if (days === 0) return "сегодня";
  if (days === 1) return "завтра";
  const target = nextOccurrence(day, month, now);
  if (!target) return "";
  return SHORT_DATE_FMT.format(target).replace(/\.$/, "");
}

/** Returns the age the person turns on their upcoming birthday, or `null` if birth year is unknown. */
export function turnsAge(entry: Pick<BirthdayEntry, "day" | "month" | "year">, now?: Date): number | null;
export function turnsAge(
  year: number | null | undefined,
  month: number,
  day: number,
  now?: Date,
): number | null;
export function turnsAge(
  entryOrYear: Pick<BirthdayEntry, "day" | "month" | "year"> | number | null | undefined,
  monthOrNow?: number | Date,
  dayArg?: number,
  maybeNow?: Date,
): number | null {
  const year = typeof entryOrYear === "object" && entryOrYear !== null ? entryOrYear.year : entryOrYear;
  if (typeof year !== "number" || !Number.isInteger(year) || year <= 0) return null;

  const day = typeof entryOrYear === "object" && entryOrYear !== null ? entryOrYear.day : (dayArg as number);
  const month = typeof entryOrYear === "object" && entryOrYear !== null ? entryOrYear.month : (monthOrNow as number);
  const now =
    typeof entryOrYear === "object" && entryOrYear !== null
      ? ((monthOrNow as Date | undefined) ?? new Date())
      : (maybeNow ?? new Date());

  const target = nextOccurrence(day, month, now);
  if (!target) return null;
  const age = target.getFullYear() - year;
  return age > 0 ? age : null;
}
