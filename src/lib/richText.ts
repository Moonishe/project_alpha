export type Piece = {
  text: string;
  styles: Set<string>;
  /** What a click does, if anything. */
  link?: { kind: "url" | "mention" | "mentionId" | "email" | "phone"; value: string };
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
      // The wrapper owns the quote style; nested pieces must not each become
      // a bordered block with their own margins.
      piece.styles.delete("quote");
      const last = groups.at(-1);
      if (last?.quote) {
        last.pieces.push(piece);
      } else {
        groups.push({ quote: true, pieces: [piece] });
      }
    } else {
      groups.push({ quote: false, pieces: [piece] });
    }
  }
  return groups;
}
