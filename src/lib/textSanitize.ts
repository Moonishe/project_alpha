const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const NON_SPACE_ASCII_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const TAB_NEWLINE_RE = /[\u0009\u000A\u000D]+/g;
// Cap consecutive combining marks (Mn/Me) to 2 per base char while preserving variation selectors.
const EXCESS_COMBINING_RE =
  /((?:(?!\uFE0E|\uFE0F)[\p{Mn}\p{Me}]){2})(?:(?!\uFE0E|\uFE0F)[\p{Mn}\p{Me}])+/gu;
const NON_BASE_CHAR_RE = /^[\p{Mn}\p{Me}\p{Z}\p{C}]$/u;

/**
 * Sanitizes a display label (user name, chat title, etc.) by removing bidi
 * override/isolate controls, stripping ASCII control characters (collapsing
 * tabs/newlines to spaces), and capping Zalgo-style combining mark floods
 * while preserving legitimate accents, Cyrillic `ё`/`й`, ZWJ, and emoji VS.
 */
export function sanitizeDisplayLabel(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(BIDI_CONTROL_RE, "")
    .replace(NON_SPACE_ASCII_CONTROL_RE, "")
    .replace(TAB_NEWLINE_RE, " ")
    .replace(EXCESS_COMBINING_RE, "$1");
}

/**
 * Extracts a safe uppercase avatar initial from a display title after
 * sanitizing control characters and skipping leading combining marks/spaces.
 */
export function safeInitial(title: string): string {
  const clean = sanitizeDisplayLabel(title).trim();
  for (const ch of clean) {
    if (!NON_BASE_CHAR_RE.test(ch)) {
      return ch.toUpperCase();
    }
  }
  return "?";
}
