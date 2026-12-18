/** Decorations preserve every source character and never alter textarea metrics. */
export type ComposerMarkupKind = "plain" | "bold" | "italic" | "underline" | "strike" | "code" | "spoiler" | "quote" | "link" | "math";
export type ComposerMarkupRun = { text: string; kind: ComposerMarkupKind };

const MARKERS: ReadonlyArray<readonly [string, ComposerMarkupKind]> = [
  ["```", "code"], ["**", "bold"], ["__", "italic"], ["++", "underline"],
  ["~~", "strike"], ["||", "spoiler"], ["`", "code"], ["*", "italic"], ["_", "italic"], ["$", "math"],
];

export function composerMarkdownRuns(source: string): ComposerMarkupRun[] {
  const runs: ComposerMarkupRun[] = [];
  const push = (text: string, kind: ComposerMarkupKind) => {
    if (!text) return;
    const last = runs.at(-1);
    if (last?.kind === kind) last.text += text;
    else runs.push({ text, kind });
  };
  // A pasted oversized draft stays editable without an expensive preview.
  if (source.length > 32768) return [{ text: source, kind: "plain" }];
  let plainStart = 0;
  const missingClosers = new Set<string>();
  let linksExhausted = false;
  let nextNewline = source.indexOf("\n");
  const escapedAt = (at: number) => {
    let slashes = 0;
    while (at > 0 && source[at - 1] === "\\") { slashes++; at--; }
    return slashes % 2 === 1;
  };
  for (let i = 0; i < source.length;) {
    if (nextNewline >= 0 && i > nextNewline) nextNewline = source.indexOf("\n", i);
    if (source[i] === "\\" && i + 1 < source.length) { i += 2; continue; }
    let end = -1;
    let kind: ComposerMarkupKind = "plain";
    if ((i === 0 || source[i - 1] === "\n") && source[i] === ">") {
      end = source.indexOf("\n", i);
      if (end < 0) end = source.length;
      kind = "quote";
    } else if (source[i] === "[" && !linksExhausted) {
      const firstClose = source.indexOf("]", i + 1);
      const labelEnd = firstClose >= 0 && source[firstClose + 1] === "(" ? firstClose : -1;
      const urlEnd = labelEnd >= 0 ? source.indexOf(")", labelEnd + 2) : -1;
      if (labelEnd < 0 && source.indexOf("](", i + 1) < 0) linksExhausted = true;
      if (labelEnd >= 0 && urlEnd < 0) linksExhausted = true;
      if (labelEnd > i + 1 && urlEnd > labelEnd + 2 && (nextNewline < 0 || nextNewline > urlEnd)) {
        end = urlEnd + 1;
        kind = "link";
      }
    }
    if (end < 0) {
      for (const [marker, candidate] of MARKERS) {
        if (!source.startsWith(marker, i) || missingClosers.has(marker)) continue;
        let close = source.indexOf(marker, i + marker.length);
        while (marker !== "`" && close >= 0 && escapedAt(close)) close = source.indexOf(marker, close + marker.length);
        if (close < 0) missingClosers.add(marker);
        if (close <= i + marker.length) continue;
        if (marker !== "```" && nextNewline >= 0 && nextNewline < close) continue;
        end = close + marker.length;
        kind = candidate;
        break;
      }
    }
    if (end < 0) { i++; continue; }
    push(source.slice(plainStart, i), "plain");
    push(source.slice(i, end), kind);
    i = end;
    plainStart = i;
  }
  push(source.slice(plainStart), "plain");
  return runs;
}
