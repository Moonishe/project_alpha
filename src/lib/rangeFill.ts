/** Read the native, step-aligned value after Svelte updates the input.
 * Pass the reactive value (and bounds when dynamic) to invalidate on resets,
 * preset selection and playback ticks. Native input also covers a live drag
 * while a plugin defers persistence until change.
 */
export function rangeFill(input: HTMLInputElement, _value: number | readonly number[]) {
  function paint() {
    const min = Number(input.min || 0);
    const max = Number(input.max || 100);
    const fraction = (input.valueAsNumber - min) / (max - min);
    const fill = max > min && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
    input.style.setProperty("--range-fill", String(fill));
  }

  paint();
  input.addEventListener("input", paint);
  return {
    // An action's update can run before the compiled value / bind:value assignment.
    // Read after that DOM flush, still before the next browser paint.
    update() {
      queueMicrotask(paint);
    },
    destroy() {
      input.removeEventListener("input", paint);
    },
  };
}
