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

export function validateScheduleInput(
  value: string,
  nowMs = Date.now(),
  minLeadSec = 10,
): number | null {
  if (!value.trim()) return null;
  const ts = Math.floor(new Date(value).getTime() / 1000);
  if (!Number.isFinite(ts) || ts <= Math.floor(nowMs / 1000) + minLeadSec) {
    return null;
  }
  return ts;
}
