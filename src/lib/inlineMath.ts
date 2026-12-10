const MAX_EXPR_LEN = 80;
const MAX_DEPTH = 64;

type Token =
  | { type: "num"; value: number }
  | { type: "op"; value: "+" | "-" | "*" | "/" | "%" | "^" }
  | { type: "paren"; value: "(" | ")" }
  | { type: "ident"; value: string };

const FUNCTIONS = new Set(["sqrt", "abs", "round", "floor", "ceil"]);
const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
};

function normalizeOperators(raw: string): string {
  return raw.replace(/[×✕]/g, "*").replace(/[÷]/g, "/").replace(/[−–]/g, "-");
}

function tokenize(raw: string): Token[] | null {
  const s = normalizeOperators(raw);
  const tokens: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let end = i;
      let dots = 0;
      while (end < s.length && ((s[end] >= "0" && s[end] <= "9") || s[end] === ".")) {
        if (s[end] === ".") dots += 1;
        end += 1;
      }
      if (dots > 1) return null;
      const numStr = s.slice(i, end);
      if (numStr === ".") return null;
      const value = Number(numStr);
      if (!Number.isFinite(value)) return null;
      tokens.push({ type: "num", value });
      i = end;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      let end = i;
      while (end < s.length && ((s[end] >= "a" && s[end] <= "z") || (s[end] >= "A" && s[end] <= "Z"))) {
        end += 1;
      }
      tokens.push({ type: "ident", value: s.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: "paren", value: ch });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

type EvalOutcome =
  | { status: "ok"; value: string }
  | { status: "syntax" }
  | { status: "eval" };

function evaluateArithmeticDetailed(expr: string): EvalOutcome {
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > MAX_EXPR_LEN) return { status: "syntax" };
  const tokens = tokenize(trimmed);
  if (!tokens || tokens.length === 0) return { status: "syntax" };

  // Require at least one operator or supported function call so plain numbers/words don't compute.
  const hasComputation = tokens.some(
    (t) => t.type === "op" || (t.type === "ident" && FUNCTIONS.has(t.value)),
  );
  if (!hasComputation) return { status: "syntax" };

  let pos = 0;
  let evalFailed = false;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr(depth: number): number | null {
    if (depth > MAX_DEPTH) {
      evalFailed = true;
      return null;
    }
    let left = parseTerm(depth + 1);
    if (left === null) return null;
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "+" && tok.value !== "-")) break;
      consume();
      const right = parseTerm(depth + 1);
      if (right === null) return null;
      left = tok.value === "+" ? left + right : left - right;
      if (!Number.isFinite(left)) {
        evalFailed = true;
        left = 0;
      }
    }
    return left;
  }

  function parseTerm(depth: number): number | null {
    if (depth > MAX_DEPTH) {
      evalFailed = true;
      return null;
    }
    let left = parseUnary(depth + 1);
    if (left === null) return null;
    while (true) {
      const tok = peek();
      if (!tok || tok.type !== "op" || (tok.value !== "*" && tok.value !== "/" && tok.value !== "%")) {
        break;
      }
      consume();
      const right = parseUnary(depth + 1);
      if (right === null) return null;
      if ((tok.value === "/" || tok.value === "%") && right === 0) {
        evalFailed = true;
        left = 0;
        continue;
      }
      left =
        tok.value === "*"
          ? left * right
          : tok.value === "/"
            ? left / right
            : left % right;
      if (!Number.isFinite(left)) {
        evalFailed = true;
        left = 0;
      }
    }
    return left;
  }

  function parseUnary(depth: number): number | null {
    if (depth > MAX_DEPTH) {
      evalFailed = true;
      return null;
    }
    const tok = peek();
    if (tok && tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
      consume();
      const val = parseUnary(depth + 1);
      if (val === null) return null;
      return tok.value === "-" ? -val : val;
    }
    return parsePower(depth + 1);
  }

  function parsePower(depth: number): number | null {
    if (depth > MAX_DEPTH) {
      evalFailed = true;
      return null;
    }
    const base = parsePrimary(depth + 1);
    if (base === null) return null;
    const tok = peek();
    if (tok && tok.type === "op" && tok.value === "^") {
      consume();
      const exp = parseUnary(depth + 1);
      if (exp === null) return null;
      if (Math.abs(exp) > 1000) {
        evalFailed = true;
        return 0;
      }
      const res = Math.pow(base, exp);
      if (!Number.isFinite(res)) {
        evalFailed = true;
        return 0;
      }
      return res;
    }
    return base;
  }

  function parsePrimary(depth: number): number | null {
    if (depth > MAX_DEPTH) {
      evalFailed = true;
      return null;
    }
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "num") {
      consume();
      return tok.value;
    }
    if (tok.type === "paren" && tok.value === "(") {
      consume();
      const inner = parseExpr(depth + 1);
      if (inner === null) return null;
      const close = peek();
      if (!close || close.type !== "paren" || close.value !== ")") return null;
      consume();
      return inner;
    }
    if (tok.type === "ident") {
      consume();
      if (tok.value in CONSTANTS) {
        return CONSTANTS[tok.value];
      }
      if (!FUNCTIONS.has(tok.value)) return null;
      const open = peek();
      if (!open || open.type !== "paren" || open.value !== "(") return null;
      consume();
      const arg = parseExpr(depth + 1);
      if (arg === null) return null;
      const close = peek();
      if (!close || close.type !== "paren" || close.value !== ")") return null;
      consume();
      const fnResult =
        tok.value === "sqrt"
          ? arg < 0
            ? NaN
            : Math.sqrt(arg)
          : tok.value === "abs"
            ? Math.abs(arg)
            : tok.value === "round"
              ? Math.round(arg)
              : tok.value === "floor"
                ? Math.floor(arg)
                : Math.ceil(arg);
      if (!Number.isFinite(fnResult)) {
        evalFailed = true;
        return 0;
      }
      return fnResult;
    }
    return null;
  }

  const result = parseExpr(0);
  if (result === null || pos !== tokens.length) {
    return evalFailed ? { status: "eval" } : { status: "syntax" };
  }
  if (evalFailed || !Number.isFinite(result) || Math.abs(result) > 1e15) {
    return { status: "eval" };
  }
  const cleaned =
    Math.abs(result) < 1e-9 && result !== 0
      ? Number(result.toPrecision(10))
      : Number(result.toFixed(10));
  return { status: "ok", value: Object.is(cleaned, -0) ? "0" : String(cleaned) };
}

export function evaluateArithmetic(expr: string): string | null {
  const outcome = evaluateArithmeticDetailed(expr);
  return outcome.status === "ok" ? outcome.value : null;
}

export type InlineMathMatch = {
  /** Start UTF-16 index in `draft` of the expression substring. */
  start: number;
  /** End UTF-16 index (right after `=`). */
  end: number;
  /** Raw expression before `=`. */
  expr: string;
  /** Formatted numeric answer. */
  value: string;
};

const TRAILING_MATH_RE = /(?:^|[\s:;,.=])([0-9a-zA-Z.+\-*/%^()×✕÷−– ]{2,80})=$/;

/**
 * Extracts a trailing `expr=` arithmetic expression from the composer draft.
 * Skips prose prefixes (`Total `, `v1.2.3 `) until the first syntactically valid
 * math segment; if that whole segment fails evaluation (e.g. `10 / 0 + 1=`),
 * rejects it immediately instead of salvaging a shorter suffix (`0 + 1=`).
 */
export function extractTrailingInlineMath(draft: string): InlineMathMatch | null {
  if (!draft || !draft.endsWith("=")) return null;
  const m = TRAILING_MATH_RE.exec(draft);
  if (!m) return null;
  const rawExpr = m[1];
  const prefixLen = m[0].length - rawExpr.length - 1; // exclude trailing '='
  const rawStart = m.index + prefixLen;

  for (let i = 0; i < rawExpr.length; i += 1) {
    if (/\s/.test(rawExpr[i])) continue;
    if (i > 0 && !/\s/.test(rawExpr[i - 1])) continue;
    const expr = rawExpr.slice(i).trim();
    if (!expr) break;
    const outcome = evaluateArithmeticDetailed(expr);
    if (outcome.status === "ok") {
      const before = draft.slice(0, rawStart + i).trimEnd();
      if (
        before.length > 0 &&
        (/[+\-*/%^×✕÷−–(]$/.test(before) ||
          (/[0-9)]$/.test(before) && /^[+\-*/%^×✕÷−–]/.test(expr)))
      ) {
        return null;
      }
      return {
        start: rawStart + i,
        end: draft.length,
        expr,
        value: outcome.value,
      };
    }
    if (outcome.status === "eval") {
      return null;
    }
  }
  return null;
}
