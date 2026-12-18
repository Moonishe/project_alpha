/** Small, bounded TeX subset. All markup is built here from fixed MathML tags. */
export type MathSegment = { text: string; mathml?: string; display?: boolean };

const escapeXml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
const symbols: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ϵ", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "ϕ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};
const operators: Record<string, string> = {
  sum: "∑", prod: "∏", int: "∫", iint: "∬", oint: "∮", infty: "∞", partial: "∂", nabla: "∇", times: "×", cdot: "⋅", div: "÷", pm: "±", mp: "∓", le: "≤", leq: "≤", ge: "≥", geq: "≥", neq: "≠", ne: "≠", approx: "≈", equiv: "≡", to: "→", rightarrow: "→", leftarrow: "←", Rightarrow: "⇒", Leftrightarrow: "⇔", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", cup: "∪", cap: "∩", forall: "∀", exists: "∃", ldots: "…", cdots: "⋯", degree: "°",
};
const functions = new Set("sin cos tan cot sec csc sinh cosh tanh log ln exp lim min max det gcd".split(" "));
const tag = (name: string, body: string) => `<${name}>${body}</${name}>`;

class Parser {
  pos = 0;
  nodes = 0;
  depth = 0;
  constructor(readonly source: string) {}
  skip() { while (/\s/.test(this.source[this.pos] ?? "")) this.pos++; }
  fail(): never { throw new Error("Unsupported or malformed formula"); }
  group(): string {
    this.skip();
    if (this.source[this.pos] !== "{") {
      if (++this.depth > 32) this.fail();
      try { return this.atom(); } finally { this.depth--; }
    }
    this.pos++;
    const body = this.sequence("}");
    if (this.source[this.pos++] !== "}") this.fail();
    return body;
  }
  sequence(until = ""): string {
    if (++this.depth > 32) this.fail();
    const out: string[] = [];
    this.skip();
    while (this.pos < this.source.length && (!until || this.source[this.pos] !== until)) {
      if (++this.nodes > 512) this.fail();
      let base = this.atom();
      let sub: string | undefined, sup: string | undefined;
      this.skip();
      while (this.source[this.pos] === "_" || this.source[this.pos] === "^") {
        const script = this.source[this.pos++];
        if (script === "_") { if (sub) this.fail(); sub = this.group(); }
        else { if (sup) this.fail(); sup = this.group(); }
        this.skip();
      }
      base = sub && sup ? tag("msubsup", base + sub + sup) : sub ? tag("msub", base + sub) : sup ? tag("msup", base + sup) : base;
      out.push(base);
      this.skip();
    }
    this.depth--;
    return tag("mrow", out.join(""));
  }
  atom(): string {
    this.skip();
    const ch = this.source[this.pos++];
    if (!ch || ch === "}" || ch === "_" || ch === "^") return this.fail();
    if (ch === "{") { this.pos--; return this.group(); }
    if (ch === "\\") {
      const match = /^[A-Za-z]+/.exec(this.source.slice(this.pos));
      if (!match) {
        const literal = this.source[this.pos++];
        if (literal === "," || literal === ";" || literal === " " || literal === "!") return '<mspace width="0.2em"/>';
        if (literal && "{}|%#$&_".includes(literal)) return tag("mo", escapeXml(literal));
        return this.fail();
      }
      const name = match[0]; this.pos += name.length;
      if (symbols[name]) return tag("mi", symbols[name]);
      if (operators[name]) return tag("mo", operators[name]);
      if (functions.has(name)) return tag("mi", name);
      if (name === "frac" || name === "dfrac" || name === "tfrac") return tag("mfrac", this.group() + this.group());
      if (name === "sqrt") {
        this.skip();
        if (this.source[this.pos] === "[") {
          this.pos++; const degree = this.sequence("]");
          if (this.source[this.pos++] !== "]") this.fail();
          return tag("mroot", this.group() + degree);
        }
        return tag("msqrt", this.group());
      }
      if (["text", "mathrm", "mathbf", "mathit", "operatorname"].includes(name)) {
        this.skip(); if (this.source[this.pos++] !== "{") return this.fail();
        const end = this.source.indexOf("}", this.pos);
        if (end < 0) return this.fail();
        const text = this.source.slice(this.pos, end);
        if (/[{}\\]/.test(text)) return this.fail();
        this.pos = end + 1;
        return tag(name === "text" ? "mtext" : "mi", escapeXml(text));
      }
      if (name === "left" || name === "right") {
        this.skip();
        const delimiter = this.source[this.pos++];
        if (delimiter === ".") return "";
        if (delimiter && "()[]|".includes(delimiter)) return tag("mo", delimiter);
        if (delimiter === "\\" && this.source[this.pos] && "{}|".includes(this.source[this.pos])) return tag("mo", this.source[this.pos++]);
        return this.fail();
      }
      if (name === "begin") {
        const env = /^\{(p?matrix|bmatrix|vmatrix)\}/.exec(this.source.slice(this.pos));
        if (!env) return this.fail();
        this.pos += env[0].length;
        const close = `\\end{${env[1]}}`;
        const end = this.source.indexOf(close, this.pos);
        if (end < 0) return this.fail();
        const body = this.source.slice(this.pos, end);
        const rows = body.split(/\\\\/);
        if (rows.length > 12 || /\\begin/.test(body)) return this.fail();
        const table = tag("mtable", rows.map((row) => {
          const cells: string[] = [];
          let cellStart = 0;
          for (let index = 0; index < row.length; index++) {
            if (row[index] !== "&") continue;
            let slashCount = 0;
            for (let back = index - 1; back >= 0 && row[back] === "\\"; back--) slashCount++;
            if (slashCount % 2) continue;
            cells.push(row.slice(cellStart, index));
            cellStart = index + 1;
          }
          cells.push(row.slice(cellStart));
          if (cells.length > 12) return this.fail();
          return tag("mtr", cells.map((cell) => {
            const parser = new Parser(cell); const parsed = parser.sequence(); this.nodes += parser.nodes;
            if (this.nodes > 512) return this.fail();
            return tag("mtd", parsed);
          }).join(""));
        }).join(""));
        this.pos = end + close.length;
        const brackets = env[1] === "pmatrix" ? "()" : env[1] === "bmatrix" ? "[]" : env[1] === "vmatrix" ? "||" : "";
        return brackets ? tag("mrow", tag("mo", brackets[0]) + table + tag("mo", brackets[1])) : table;
      }
      return this.fail();
    }
    if (/\d/.test(ch)) {
      const rest = /^[\d.]*/.exec(this.source.slice(this.pos))![0]; this.pos += rest.length;
      return tag("mn", ch + rest);
    }
    return tag(/[\p{L}]/u.test(ch) ? "mi" : "mo", escapeXml(ch));
  }
}

const cache = new Map<string, string | null>();
let cacheChars = 0;
/** Returns null on any unsupported macro; never returns partial rendered input. */
export function texToMathML(source: string, display = false): string | null {
  if (!source.trim() || source.length > 2048) return null;
  const key = `${display ? 1 : 0}:${source}`;
  if (cache.has(key)) { const value = cache.get(key)!; cache.delete(key); cache.set(key, value); return value; }
  let result: string | null = null;
  try {
    const parser = new Parser(source);
    const body = parser.sequence();
    result = `<math xmlns="http://www.w3.org/1998/Math/MathML" display="${display ? "block" : "inline"}">${body}</math>`;
  } catch { /* Invalid formulas remain source text. */ }
  cache.set(key, result); cacheChars += key.length + (result?.length ?? 0);
  while (cache.size > 256 || cacheChars > 256 * 1024) {
    const oldest = cache.keys().next().value!;
    cacheChars -= oldest.length + (cache.get(oldest)?.length ?? 0); cache.delete(oldest);
  }
  return result;
}

/** Splits dollar math, skipping escaped dollars and Markdown code spans/fences. */
export function extractMath(text: string): MathSegment[] {
  if (text.length > 32 * 1024 || !text.includes("$")) return [{ text }];
  const out: MathSegment[] = [];
  let plain = 0, i = 0, count = 0;
  const escaped = (at: number) => { let n = 0; while (at > 0 && text[--at] === "\\") n++; return n % 2 === 1; };
  while (i < text.length && count < 32) {
    if (text[i] === "`" && !escaped(i)) {
      const run = /^`+/.exec(text.slice(i))![0];
      const close = text.indexOf(run, i + run.length);
      i = close < 0 ? text.length : close + run.length; continue;
    }
    if (text[i] !== "$" || escaped(i)) { i++; continue; }
    const display = text[i + 1] === "$";
    const width = display ? 2 : 1, start = i + width;
    if ((!display && /\s/.test(text[start] ?? "")) || !text[start]) { i += width; continue; }
    let end = start;
    while (end < text.length && end - start <= 2048) {
      if ((!display && (text[end] === "\n" || text[end] === "\r")) || text[end] === "`") break;
      if (text[end] === "$" && !escaped(end) && (!display || text[end + 1] === "$")) break;
      end++;
    }
    const source = text.slice(start, end);
    // Paired prices ($5 and $10) and trailing whitespace are ordinary prose.
    if (text[end] !== "$" || (display && text[end + 1] !== "$") || (!display && /\s$/.test(source)) || (!display && /^\d[\d.,]*(?:\s+\p{L}+)*$/u.test(source))) { i += width; continue; }
    const after = end + width;
    const mathml = texToMathML(source, display);
    if (plain < i) out.push({ text: text.slice(plain, i) });
    out.push({ text: text.slice(i, after), ...(mathml ? { mathml, display } : {}) });
    i = plain = after; count++;
  }
  if (plain < text.length) out.push({ text: text.slice(plain) });
  return out.length ? out : [{ text }];
}
