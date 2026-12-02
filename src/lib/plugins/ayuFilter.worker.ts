import type { AyuFilterRequest, AyuFilterResponse, RuleDiagnostic } from "./ayuFilter";

function probeRule(pattern: string, regex: RegExp): void {
  const chars = new Set(["a", "0", " "]);
  for (const match of pattern.matchAll(/([\p{L}\p{N}])(?=[+*{])/gu)) {
    chars.add(match[1]);
    if (chars.size >= 7) break;
  }
  for (const char of chars) {
    const repeated = char.repeat(4096);
    regex.test(repeated + "!");
    regex.test("!" + repeated);
  }
}

export function createAyuFilterHandler(send: (response: AyuFilterResponse) => void) {
  let compiled: { line: number; pattern: string; regex: RegExp }[] = [];
  return (request: AyuFilterRequest): void => {
    if (request.type === "compile") {
      compiled = [];
      const invalid: RuleDiagnostic[] = [];
      const skipped = new Set(request.skippedLines);
      for (const [index, raw] of request.rules.split(/\r?\n/).entries()) {
        const line = index + 1;
        const pattern = raw.trim();
        if (!pattern || pattern.startsWith("#") || skipped.has(line)) continue;
        try {
          compiled.push({ line, pattern, regex: new RegExp(pattern, request.ignoreCase ? "i" : "") });
        } catch (error) {
          invalid.push({ line, kind: "syntax", details: error instanceof Error ? error.message : String(error) });
        }
      }
      send({ type: "compiled", invalid });
      return;
    }

    for (const { line, pattern, regex } of compiled) {
      if (line < request.firstLine) continue;
      send({ type: "progress", line });
      if (request.type === "probe") {
        probeRule(pattern, regex);
      } else if (regex.test(request.text)) {
        send({ type: "done", pattern });
        return;
      }
    }
    send({ type: "done", pattern: null });
  };
}

// The handler is also exercised with real worker threads in the Node tests.
if (typeof self !== "undefined" && typeof document === "undefined") {
  self.onmessage = (event: MessageEvent<AyuFilterRequest>) => handleRequest(event.data);
  const handleRequest = createAyuFilterHandler((message) => self.postMessage(message));
}
