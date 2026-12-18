// Keep the preference available before the list of rules is first needed.
// Opening a link must still be synchronous when its view is ready.
let onOpen = true;

export function setTrackingSettings(prefs: { onOpen: boolean; onPaste: boolean }): void {
  onOpen = prefs.onOpen;
}

export function shouldCleanOnOpen(): boolean {
  return onOpen;
}
