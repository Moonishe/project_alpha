/**
 * Pure date/time helpers for scheduled messages and chat date-jump controls,
 * extracted from Chat.svelte so formatting and validation stay unit-tested.
 */

export function toLocalDateTimeInput(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

export function localIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function tomorrowMorningUnix(nowMs = Date.now(), hour = 9): number {
  const next = new Date(nowMs);
  next.setDate(next.getDate() + 1);
  next.setHours(hour, 0, 0, 0);
  return Math.floor(next.getTime() / 1000);
}

/** Must match `MIN_SCHEDULE_LEAD_SECS` in `src-tauri/src/chats.rs`. */
export const MIN_SCHEDULE_LEAD_SEC = 15;
const MAX_UNIX_I32 = 2_147_483_647;

export function validateScheduleInput(
  value: string,
  nowMs = Date.now(),
  minLeadSec = MIN_SCHEDULE_LEAD_SEC,
): number | null {
  if (!value.trim()) return null;
  const ts = Math.floor(new Date(value).getTime() / 1000);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(ts) || ts < nowSec + minLeadSec || ts > MAX_UNIX_I32) {
    return null;
  }
  return ts;
}
