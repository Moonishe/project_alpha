export const CHAT_WEEKDAY_MODES = ["off", "long", "short", "iso"] as const;
export type ChatWeekdayMode = (typeof CHAT_WEEKDAY_MODES)[number];

const weekdayNames = {
  long: new Intl.DateTimeFormat("ru", { weekday: "long" }),
  short: new Intl.DateTimeFormat("ru", { weekday: "short" }),
};

/**
 * Formats a chat day divider label with an optional weekday suffix.
 * Uses the local timezone to match `dayKey` in `src/lib/ipc.ts`.
 */
export function formatChatDay(
  dateLabel: string,
  unixSeconds: number,
  mode: ChatWeekdayMode,
): string {
  if (mode === "off" || !Number.isFinite(unixSeconds)) return dateLabel;
  const day = new Date(unixSeconds * 1000);
  if (Number.isNaN(day.getTime())) return dateLabel;
  const suffix =
    mode === "iso"
      ? String(day.getDay() || 7)
      : weekdayNames[mode].format(day);
  return `${dateLabel}, ${suffix}`;
}
