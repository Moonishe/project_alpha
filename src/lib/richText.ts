import type { CurrencyMatch } from "./currencyLens";
import type { Entity } from "./ipc";

export type Piece = {
  text: string;
  styles: Set<string>;
  /** What a click does, if anything. */
  link?: { kind: "url" | "mention" | "mentionId" | "email" | "phone"; value: string; label?: string };
  copyUrl?: string;
  /** Telegram's fenced-code language, carried in Entity.target for pre. */
  language?: string;
  spoiler: number;
  currency?: CurrencyMatch;
};

export type CurrencyRun = {
  currency?: CurrencyMatch;
  pieces: Piece[];
};

/** Groups consecutive pieces sharing the exact same currency match into one clickable run. */
export function groupCurrencyRuns(pieces: Piece[]): CurrencyRun[] {
  const runs: CurrencyRun[] = [];
  for (const piece of pieces) {
    const last = runs.at(-1);
    if (piece.currency && last?.currency === piece.currency) {
      last.pieces.push(piece);
    } else {
      runs.push({ currency: piece.currency, pieces: [piece] });
    }
  }
  return runs;
}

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
      const last = groups.at(-1);
      if (last && !last.quote) {
        last.pieces.push(piece);
      } else {
        groups.push({ quote: false, pieces: [piece] });
      }
    }
  }
  return groups;
}

/** Plain links in texts that came without entities (older cache rows). The
 * match is trimmed of trailing sentence punctuation and unmatched closing
 * brackets, so `https://en.wikipedia.org/wiki/Foo_(bar)` keeps its balanced
 * `)` while `(https://x/a)` loses the wrapping one. */
const URL_PATTERN = /(?:https?:\/\/|(?:project-alpha|kyus):\/\/settings\/)[^\s<>"']+/g;

function trimAutoUrl(raw: string): string {
  let end = raw.length;
  let opens = 0;
  let closes = 0;
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < end; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 40) opens += 1;
    else if (ch === 41) closes += 1;
    else if (ch === 91) openBrackets += 1;
    else if (ch === 93) closeBrackets += 1;
  }
  while (end > 0) {
    const ch = raw.charCodeAt(end - 1);
    if (
      ch === 46 || // .
      ch === 44 || // ,
      ch === 59 || // ;
      ch === 58 || // :
      ch === 33 || // !
      ch === 63    // ?
    ) {
      end -= 1;
      continue;
    }
    if (ch === 41 && closes > opens) {
      closes -= 1;
      end -= 1;
      continue;
    }
    if (ch === 93 && closeBrackets > openBrackets) {
      closeBrackets -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return end === raw.length ? raw : raw.slice(0, end);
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
