/**
 * Reactive seconds flag. `formatTime` reads it while a row renders, so
 * toggling «Показывать секунды» re-renders already drawn times instead of
 * waiting for an unrelated re-render (P3).
 */
let showSeconds = $state(false);

export function setShowSecondsFlag(on: boolean): void {
  showSeconds = on;
}

export function secondsShown(): boolean {
  return showSeconds;
}