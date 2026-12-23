import { splitGraphemes } from "./textSanitize";

/** Offsets in a textarea and the Telegram entity format are UTF-16 offsets. */
export type TextRange = { start: number; end: number };
export type ComposerEdit = TextRange & { text: string; selectStart: number; selectEnd: number };

const NATIVE_GRAPHEMES =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** Extend a selection to grapheme boundaries. A caret inside a cluster moves
 * past it so insertion never overwrites the character under the cursor. */
export function wholeCharacters(source: string, start: number, end: number): TextRange {
  if (!source.length) return { start: 0, end: 0 };
  if (NATIVE_GRAPHEMES) {
    const segments = NATIVE_GRAPHEMES.segment(source);
    const first = segments.containing(start);
    if (start === end) {
      const caret = first && first.index < start ? first.index + first.segment.length : start;
      return { start: caret, end: caret };
    }
    const last = segments.containing(end - 1);
    return {
      start: first?.index ?? start,
      end: last ? last.index + last.segment.length : end,
    };
  }
  const segments = splitGraphemes(source);
  let offset = 0;
  let first: { index: number; segment: string } | undefined;
  let last: { index: number; segment: string } | undefined;
  for (const segment of segments) {
    const item = { index: offset, segment };
    if (start >= offset && start < offset + segment.length) first = item;
    if (end > offset && end <= offset + segment.length) last = item;
    offset += segment.length;
  }
  if (start === end) {
    const caret = first && first.index < start ? first.index + first.segment.length : start;
    return { start: caret, end: caret };
  }
  if (segments.length) {
    const rangeStart = first?.index ?? start;
    const rangeEnd = last ? last.index + last.segment.length : end;
    return { start: rangeStart, end: rangeEnd };
  }
  // Older engines still need to keep surrogate pairs intact.
  const split = (i: number) => i > 0 && (source.codePointAt(i - 1) ?? 0) > 0xffff;
  const right = split(end) ? end + 1 : end;
  return { start: start === end ? right : split(start) ? start - 1 : start, end: right };
}

export function replacement(range: TextRange, text: string): ComposerEdit {
  const clean = text.replace(/\r\n?/g, "\n");
  const caret = range.start + clean.length;
  return { ...range, text: clean, selectStart: caret, selectEnd: caret };
}

export function toggleMarker(source: string, from: number, to: number, marker: string): ComposerEdit {
  let { start, end } = wholeCharacters(source, from, to);
  const selected = source.slice(start, end);
  const n = marker.length;
  let text: string;
  let inset = 0;
  if (selected.length >= 2 * n && selected.startsWith(marker) && selected.endsWith(marker)) {
    text = selected.slice(n, -n);
  } else if (start >= n && source.slice(start - n, start) === marker && source.startsWith(marker, end)) {
    start -= n;
    end += n;
    text = selected;
  } else {
    text = marker + selected + marker;
    inset = n;
  }
  return { start, end, text, selectStart: start + inset, selectEnd: start + text.length - inset };
}

export function toggleLines(source: string, from: number, to: number, prefix: string): ComposerEdit {
  const start = from === 0 ? 0 : source.lastIndexOf("\n", from - 1) + 1;
  const probe = to > from && source[to - 1] === "\n" ? to - 1 : to;
  const next = source.indexOf("\n", probe);
  const end = next < 0 ? source.length : next;
  const lines = source.slice(start, end).split("\n");
  const active = lines.filter(line => line.trim());
  const remove = active.length > 0 && active.every(line => line.startsWith(prefix));
  const text = lines.map(line => {
    if (!line.trim() && lines.length > 1) return line;
    return remove ? line.slice(prefix.length) : prefix + line;
  }).join("\n");
  const caret = Math.max(start, Math.min(start + text.length, from + (remove ? -prefix.length : prefix.length)));
  return { start, end, text, selectStart: from === to ? caret : start,
    selectEnd: from === to ? caret : start + text.length };
}

/** Keep the browser's native undo stack. Assigning textarea.value from a
 * reactive update breaks undo/redo in WebView2. Every edit emits a single
 * input event so the binding, typing hooks and draft persistence stay in sync. */
export function applyComposerEdit(field: HTMLTextAreaElement, source: string, edit: ComposerEdit): boolean {
  if (field.disabled || field.readOnly || !field.isConnected || field.value !== source) return false;
  const { start, end, text, selectStart, selectEnd } = edit;
  const next = source.slice(0, start) + text + source.slice(end);
  if (field.maxLength >= 0 && next.length > field.maxLength) return false;
  const doc = field.ownerDocument;
  field.focus({ preventScroll: true });
  if (doc.activeElement !== field || field.value !== source) return false;
  if (next !== source) {
    // Moving the selection separates a collapsed insertion from the user's
    // preceding keystrokes. Otherwise Chromium undoes both in a single step.
    if (start === end && source.length) field.setSelectionRange(0, source.length);
    field.setSelectionRange(start, end);
    try {
      doc.execCommand?.("insertText", false, text);
    } catch {
      // Embedded and test DOMs may not implement editing commands.
    }
    if (field.value === source) {
      field.setRangeText(text, start, end, "end");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (field.value !== next) return false;
  }
  field.setSelectionRange(selectStart, selectEnd);
  return true;
}
