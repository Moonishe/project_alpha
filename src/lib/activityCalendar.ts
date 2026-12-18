import type { PublicActivityDay, PublicActivityProvider } from "./ipc";

export type ActivitySource = "chat" | PublicActivityProvider;
export type CalendarDay = PublicActivityDay & { messageId?: number };
export type ActivityProfile = Partial<Record<PublicActivityProvider, string>>;
export const SERVICES = { github: "GitHub", wakatime: "WakaTime" } as const;
const DAY = 86400000;
const fullDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });
const integer = new Intl.NumberFormat("ru-RU");
const plurals = new Intl.PluralRules("ru-RU");

// The IPC supplies calendar dates. Use UTC for arithmetic only, so a local
// midnight near a DST transition never moves a cell to a different weekday.
export function localToday(now = new Date()): string {
  return [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

export function calendarDate(date: string, short = false) {
  return (short ? shortDate : fullDate).format(Date.parse(date)).replace(/ г\.$/, "");
}

export function humanDuration(seconds: number) {
  if (seconds < 60) return seconds > 0 ? "< 1 мин" : "0 мин";
  const minutes = Math.floor(seconds / 60);
  const rest = minutes % 60;
  return [minutes >= 60 ? integer.format(Math.floor(minutes / 60)) + " ч" : "", rest ? rest + " мин" : ""].filter(Boolean).join(" ");
}

export function dayValue(day: CalendarDay, source: ActivitySource): string {
  if (day.value == null) return day.level > 0 ? "Уровень «" + day.level + " из 4»" : "Нет данных";
  if (source === "wakatime") return humanDuration(day.value);
  const forms = source === "github" ? ["действие", "действия", "действий"] : ["сообщение", "сообщения", "сообщений"];
  const rule = plurals.select(day.value);
  return integer.format(day.value) + " " + forms[rule === "one" ? 0 : rule === "few" ? 1 : 2];
}

export function chatDays(rows: readonly { date: string; count: number; messageId: number }[]): CalendarDay[] {
  // A single busy day should not make the other days indistinguishable.
  const scale = [...rows].map(row => row.count).sort((a, b) => a - b);
  const high = scale[Math.floor((scale.length - 1) * 0.9)] || 1;
  return rows.map(({ date, count: value, messageId }) => ({
    date, value, messageId, level: value > 0 ? Math.min(4, Math.ceil(4 * Math.log1p(value) / Math.log1p(high))) : 0,
  }));
}

export function calendarWeeks(rows: readonly CalendarDay[], end: string) {
  const byDate = new Map(rows.map(row => [row.date, row]));
  const last = Date.parse(end);
  const first = last - 364 * DAY;
  const offset = (new Date(first).getUTCDay() + 6) % 7;
  const weeks: (CalendarDay | null)[][] = [];
  for (let w = 0; w < 53; w++) {
    const week: (CalendarDay | null)[] = [];
    for (let i = 0; i < 7; i++) {
      const time = first + (w * 7 + i - offset) * DAY;
      if (time < first || time > last) {
        week.push(null);
        continue;
      }
      const date = new Date(time).toISOString().slice(0, 10);
      week.push(byDate.get(date) ?? { date, value: null, level: 0 });
    }
    weeks.push(week);
  }
  return weeks;
}

export function calendarPages(weeks: (CalendarDay | null)[][], large = false) {
  // Split regular periods at week boundaries to keep the same day visible
  // when zooming in. Only the first and last columns may have empty cells.
  const starts = large ? [0, 7, 14, 21, 27, 34, 40, 47] : [0, 14, 27, 40];
  return starts.map((start, index) => {
    const columns = weeks.slice(start, starts[index + 1]);
    const days = columns.flat().filter((day): day is CalendarDay => day !== null);
    return { columns, days, start: days[0].date, end: days[days.length - 1].date };
  });
}

export function normalizeActivityLogin(service: PublicActivityProvider, input: string) {
  const value = input.trim().replace(/^@/, "");
  const valid = service === "github" ? /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(value)
    : /^[A-Za-z0-9_-]{1,64}$/.test(value) && /[A-Za-z0-9]/.test(value) && value.toLowerCase() !== "current";
  return valid ? value : "";
}

// No remote response is persisted, and opening a saved entry is never an
// instruction to contact that service. slotWipe removes these keys on logout.
export const ACTIVITY_PREFIX = "project_alpha.activity.v1:";
function validSlot(slot: string) {
  return !!slot && !/[\\/:]/.test(slot) && !slot.includes("..");
}
function profileKey(slot: string, peerId: number) {
  return validSlot(slot) && Number.isSafeInteger(peerId) && peerId
    ? ACTIVITY_PREFIX + slot + ":" + peerId : "";
}

export const palettes = { service: "Сервис", theme: "Тема", mono: "Моно", mint: "Мята", iris: "Ирис" } as const;
export type ActivityView = {
  palette: keyof typeof palettes;
  zoom: boolean | null;
  wakaView: "both" | "heatmap" | "stats";
};

// Appearance follows the account, never the peer, date, or public username.
function viewKey(slot: string, source: ActivitySource) {
  return ACTIVITY_PREFIX + slot + ":view:" + source;
}
export function getActivityView(slot: string, source: ActivitySource): ActivityView {
  const view: ActivityView = { palette: "service", zoom: null, wakaView: "both" };
  if (!validSlot(slot)) return view;
  try {
    const value = JSON.parse(localStorage.getItem(viewKey(slot, source)) || "{}");
    if (typeof value?.palette === "string" && Object.hasOwn(palettes, value.palette)
        && !(source === "chat" && value.palette === "theme")) view.palette = value.palette;
    if (typeof value?.zoom === "boolean") view.zoom = value.zoom;
    if (source === "wakatime" && (value?.wakaView === "heatmap" || value?.wakaView === "stats")) view.wakaView = value.wakaView;
  } catch { /* defaults also work with disabled storage */ }
  return view;
}
export function saveActivityView(slot: string, source: ActivitySource, change: Partial<ActivityView>) {
  if (!validSlot(slot)) return;
  const view = { ...getActivityView(slot, source), ...change };
  try {
    const key = viewKey(slot, source);
    if (view.palette === "service" && view.zoom === null && view.wakaView === "both") localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(view));
  } catch { /* keep the transient selection */ }
}

export function getActivityProfile(slot: string, peerId: number): ActivityProfile {
  const result: ActivityProfile = {};
  try {
    const key = profileKey(slot, peerId);
    if (!key) return result;
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    for (const id of ["github", "wakatime"] as const) {
      const valid = typeof value?.[id] === "string" && normalizeActivityLogin(id, value[id]);
      if (valid) result[id] = valid;
    }
  } catch { /* optional local preferences */ }
  return result;
}
export function setActivityLogin(slot: string, peerId: number, service: PublicActivityProvider, value: string) {
  try {
    const key = profileKey(slot, peerId);
    if (!key) return false;
    const profile = getActivityProfile(slot, peerId);
    if (value) {
      const valid = normalizeActivityLogin(service, value);
      if (!valid) return false;
      profile[service] = valid;
    } else delete profile[service];
    if (Object.keys(profile).length) localStorage.setItem(key, JSON.stringify(profile));
    else localStorage.removeItem(key);
    return true;
  } catch { return false; }
}
