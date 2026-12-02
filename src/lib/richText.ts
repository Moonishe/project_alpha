import type { Entity } from "./ipc";

export type Piece = {
  text: string;
  styles: Set<string>;
  /** What a click does, if anything. */
  link?: { kind: "url" | "mention" | "mentionId" | "email" | "phone"; value: string; label?: string };
  copyUrl?: string;
  spoiler: number;
};

export type PieceGroup = {
  /** A real blockquote container, not a class repeated on every inline slice. */
  quote: boolean;
  pieces: Piece[];
};

/** Groups adjacent quote slices into one visual blockquote, keeping inline
 * styles/links/spoilers inside it. This is the pure part of RichText rendering. */
export function groupPieces(pieces: Piece[]): PieceGroup[] {
  const groups: PieceGroup[] = [];
  for (const piece of pieces) {
    if (piece.styles.has("quote")) {
      // The wrapper owns the quote style; clone styles so callers may reuse `pieces`.
      const styles = new Set(piece.styles);
      styles.delete("quote");
      const clean: Piece = { ...piece, styles };
      const last = groups.at(-1);
      if (last?.quote) {
        last.pieces.push(clean);
      } else {
        groups.push({ quote: true, pieces: [clean] });
      }
    } else {
      groups.push({ quote: false, pieces: [piece] });
    }
  }
  return groups;
}

/** Plain links in texts that came without entities (older cache rows). The
 * match is trimmed of trailing sentence punctuation and unmatched closing
 * brackets, so `https://en.wikipedia.org/wiki/Foo_(bar)` keeps its balanced
 * `)` while `(https://x/a)` loses the wrapping one. */
const URL_PATTERN = /(?:https?:\/\/|kyus:\/\/settings\/)[^\s<>"']+/g;

function trimAutoUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const before = url;
    url = url.replace(/[.,;:!?\]]+$/, "");
    if (url.endsWith(")")) {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) url = url.slice(0, -1);
    }
    if (url === before) return url;
  }
}

export function autoLinkEntities(source: string): Entity[] {
  // URL_PATTERN cannot match without "://": skip the iterator and its
  // allocations for the ordinary message.
  if (!source.includes("://")) return [];
  const out: Entity[] = [];
  for (const match of source.matchAll(URL_PATTERN)) {
    const url = trimAutoUrl(match[0]);
    if (url === "") continue;
    out.push({ kind: "url", offset: match.index ?? 0, length: url.length });
  }
  return out;
}

/** Schemes the WebView may hand to the OS. Anything else (javascript:, data:,
 * file:, vbscript:, custom app URIs) is refused instead of passed through
 * `openUrl`. A bare host gets https://. Returns null when the link is unsafe. */
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "tel", "tg"]);

export function allowedLinkHref(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  if (!match) return `https://${trimmed}`;
  return ALLOWED_SCHEMES.has(match[1].toLowerCase()) ? trimmed : null;
}
