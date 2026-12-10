/**
 * Guaranteed linear-time O(states * input.length) Thompson NFA regular
 * expression compiler & matcher for untrusted AdGuard URL-cleaning rules.
 *
 * Unlike V8's backtracking RegExp engine, the NFA maintains a deduplicated set
 * of active states per input character and never backtracks, making ReDoS
 * (e.g. `/a+aa+$/`, `/(a+)+$/`, `/a?a?a?...b$/`, `/a{0,63}.../`) mathematically
 * impossible.
 */

export interface LinearRegex {
  test(input: string): boolean;
}

type CharPredicate = (code: number) => boolean;

type NfaState =
  | { op: "char"; match: CharPredicate; out: number }
  | { op: "split"; out1: number; out2: number }
  | { op: "anchorStart"; out: number }
  | { op: "anchorEnd"; out: number }
  | { op: "match" };

type Frag = { start: number; outs: number[] };

type AstNode =
  | { kind: "empty" }
  | { kind: "anchorStart" }
  | { kind: "anchorEnd" }
  | { kind: "char"; match: CharPredicate }
  | { kind: "seq"; items: AstNode[] }
  | { kind: "alt"; branches: AstNode[] }
  | { kind: "repeat"; inner: AstNode; min: number; max: number | null };

const MAX_NFA_STATES = 256;
const MAX_REPEAT_EXPAND = 64;
const MAX_GROUP_DEPTH = 64;
const MAX_CLASS_ENTRIES = 64;
const MAX_ICASE_RANGE_SPAN = 128;

/** ECMA-262 §22.2.2.8.2 non-Unicode case canonicalization (`Canonicalize(ch)`). */
function ecmaCanonicalize(code: number): number {
  if (code >= 97 && code <= 122) return code - 32; // ASCII a-z -> A-Z fast path
  if (code < 128) return code;
  const upper = String.fromCharCode(code).toUpperCase();
  if (upper.length !== 1) return code;
  const uCode = upper.charCodeAt(0);
  // ECMA-262: non-ASCII characters never canonicalize into ASCII.
  if (uCode < 128) return code;
  return uCode;
}

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isWord(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95
  );
}

/** Complete ECMA-262 WhiteSpace + LineTerminator code-unit set (`\s`). */
function isSpace(c: number): boolean {
  return (
    c === 0x20 ||
    (c >= 0x09 && c <= 0x0d) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function isDot(c: number): boolean {
  return c !== 10 && c !== 13 && c !== 0x2028 && c !== 0x2029;
}

const UNSUPPORTED_ESCAPES = new Set([
  "b", "B", "c", "f", "k", "p", "P", "u", "v", "x",
]);

function escapePredicate(ch: string, ignoreCase: boolean): CharPredicate | null {
  switch (ch) {
    case "d":
      return isDigit;
    case "D":
      return (c) => !isDigit(c);
    case "w":
      return isWord;
    case "W":
      return (c) => !isWord(c);
    case "s":
      return isSpace;
    case "S":
      return (c) => !isSpace(c);
    case "n":
      return (c) => c === 10;
    case "r":
      return (c) => c === 13;
    case "t":
      return (c) => c === 9;
    default: {
      if ((ch >= "0" && ch <= "9") || UNSUPPORTED_ESCAPES.has(ch)) {
        // Reject octals/backrefs/hex/unicode/control/boundary escapes rather than silently miscompiling them.
        return null;
      }
      const code = ch.charCodeAt(0);
      if (ignoreCase) {
        const canon = ecmaCanonicalize(code);
        return (c) => ecmaCanonicalize(c) === canon;
      }
      return (c) => c === code;
    }
  }
}

function parseRegexAst(source: string, ignoreCase: boolean): AstNode | null {
  let pos = 0;
  let groupDepth = 0;

  function parseAlt(): AstNode | null {
    const first = parseSeq();
    if (!first) return null;
    const branches: AstNode[] = [first];
    while (pos < source.length && source[pos] === "|") {
      pos++;
      const next = parseSeq();
      if (!next) return null;
      branches.push(next);
    }
    return branches.length === 1 ? branches[0] : { kind: "alt", branches };
  }

  function parseSeq(): AstNode | null {
    const items: AstNode[] = [];
    while (pos < source.length && source[pos] !== "|" && source[pos] !== ")") {
      const atom = parseQuant();
      if (!atom) return null;
      items.push(atom);
    }
    if (items.length === 0) return { kind: "empty" };
    return items.length === 1 ? items[0] : { kind: "seq", items };
  }

  function parseQuant(): AstNode | null {
    const atom = parseAtom();
    if (!atom) return null;
    if (pos >= source.length) return atom;
    const c = source[pos];
    let min: number;
    let max: number | null;
    if (c === "*") {
      pos++;
      min = 0;
      max = null;
    } else if (c === "+") {
      pos++;
      min = 1;
      max = null;
    } else if (c === "?") {
      pos++;
      min = 0;
      max = 1;
    } else if (c === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(pos));
      if (!m) return atom;
      pos += m[0].length;
      min = Number(m[1]);
      if (m[2] === undefined) {
        max = min;
      } else if (m[2] === "") {
        max = null;
      } else {
        max = Number(m[2]);
        if (max < min) return null;
      }
      if (min > MAX_REPEAT_EXPAND || (max !== null && max > MAX_REPEAT_EXPAND)) {
        return null;
      }
    } else {
      return atom;
    }
    // Consume optional lazy modifier (`*?`, `+?`, `??`, `{m,n}?`); boolean match is identical.
    if (pos < source.length && source[pos] === "?") pos++;
    // Reject stacked quantifiers like `a**` or `a++`.
    if (
      pos < source.length &&
      (source[pos] === "*" || source[pos] === "+" || source[pos] === "?")
    ) {
      return null;
    }
    if (atom.kind === "anchorStart" || atom.kind === "anchorEnd") return null;
    return { kind: "repeat", inner: atom, min, max };
  }

  function parseCharClass(): AstNode | null {
    pos++; // consume '['
    let negated = false;
    if (pos < source.length && source[pos] === "^") {
      negated = true;
      pos++;
    }
    const preds: CharPredicate[] = [];
    let entries = 0;
    while (pos < source.length && source[pos] !== "]") {
      if (++entries > MAX_CLASS_ENTRIES) return null;
      const item = readClassAtom();
      if (!item) return null;
      if (
        item.singleCode !== null &&
        pos + 1 < source.length &&
        source[pos] === "-" &&
        source[pos + 1] !== "]"
      ) {
        pos++; // consume '-'
        const endItem = readClassAtom();
        if (!endItem || endItem.singleCode === null) return null;
        const lo = item.singleCode;
        const hi = endItem.singleCode;
        if (hi < lo) return null;
        if (ignoreCase) {
          if (hi - lo > MAX_ICASE_RANGE_SPAN) return null;
          const canonMembers = new Set<number>();
          for (let code = lo; code <= hi; code++) {
            canonMembers.add(ecmaCanonicalize(code));
          }
          preds.push((c) => canonMembers.has(ecmaCanonicalize(c)));
        } else {
          preds.push((c) => c >= lo && c <= hi);
        }
      } else {
        preds.push(item.pred);
      }
    }
    if (pos >= source.length || source[pos] !== "]") return null;
    pos++; // consume ']'
    const match: CharPredicate = negated
      ? (c) => !preds.some((p) => p(c))
      : (c) => preds.some((p) => p(c));
    return { kind: "char", match };
  }

  function readClassAtom(): { pred: CharPredicate; singleCode: number | null } | null {
    if (pos >= source.length) return null;
    const ch = source[pos++];
    if (ch === "\\") {
      if (pos >= source.length) return null;
      const esc = source[pos++];
      if (esc === "d" || esc === "D" || esc === "w" || esc === "W" || esc === "s" || esc === "S") {
        const pred = escapePredicate(esc, ignoreCase);
        return pred ? { pred, singleCode: null } : null;
      }
      if ((esc >= "0" && esc <= "9") || UNSUPPORTED_ESCAPES.has(esc)) {
        return null;
      }
      const literal = esc === "n" ? 10 : esc === "r" ? 13 : esc === "t" ? 9 : esc.charCodeAt(0);
      if (ignoreCase) {
        const canon = ecmaCanonicalize(literal);
        return { pred: (c) => ecmaCanonicalize(c) === canon, singleCode: literal };
      }
      return { pred: (c) => c === literal, singleCode: literal };
    }
    const code = ch.charCodeAt(0);
    if (ignoreCase) {
      const canon = ecmaCanonicalize(code);
      return { pred: (c) => ecmaCanonicalize(c) === canon, singleCode: code };
    }
    return { pred: (c) => c === code, singleCode: code };
  }

  function parseAtom(): AstNode | null {
    if (pos >= source.length) return null;
    const ch = source[pos];
    if (ch === "^") {
      pos++;
      return { kind: "anchorStart" };
    }
    if (ch === "$") {
      pos++;
      return { kind: "anchorEnd" };
    }
    if (ch === ".") {
      pos++;
      return { kind: "char", match: isDot };
    }
    if (ch === "[") {
      return parseCharClass();
    }
    if (ch === "(") {
      if (++groupDepth > MAX_GROUP_DEPTH) return null;
      pos++;
      if (source[pos] === "?") {
        if (source[pos + 1] === ":") {
          pos += 2;
        } else {
          // Lookarounds and named groups are unsupported in linear NFA subset.
          return null;
        }
      }
      const inner = parseAlt();
      groupDepth--;
      if (!inner || pos >= source.length || source[pos] !== ")") return null;
      pos++;
      return inner;
    }
    if (ch === "\\") {
      pos++;
      if (pos >= source.length) return null;
      const pred = escapePredicate(source[pos++], ignoreCase);
      return pred ? { kind: "char", match: pred } : null;
    }
    if (
      ch === "*" ||
      ch === "+" ||
      ch === "?" ||
      ch === ")" ||
      (ch === "{" && /^\{\d+(?:,\d*)?\}/.test(source.slice(pos)))
    ) {
      return null;
    }
    pos++;
    const code = ch.charCodeAt(0);
    if (ignoreCase) {
      const canon = ecmaCanonicalize(code);
      return { kind: "char", match: (c) => ecmaCanonicalize(c) === canon };
    }
    return { kind: "char", match: (c) => c === code };
  }

  const ast = parseAlt();
  if (!ast || pos !== source.length) return null;
  return ast;
}

export function compileLinearRegex(source: string, flags = ""): LinearRegex | null {
  for (const f of flags) {
    if (f !== "i") return null;
  }
  const ignoreCase = flags.includes("i");
  const ast = parseRegexAst(source, ignoreCase);
  if (!ast) return null;

  const states: NfaState[] = [];
  let overflow = false;

  function addState(st: NfaState): number {
    if (states.length >= MAX_NFA_STATES) {
      overflow = true;
      return -1;
    }
    states.push(st);
    return states.length - 1;
  }

  function patch(outs: number[], target: number): void {
    for (const idx of outs) {
      const st = states[idx];
      if (!st) continue;
      if (st.op === "split") {
        if (st.out1 === -1) st.out1 = target;
        if (st.out2 === -1) st.out2 = target;
      } else if (st.op === "char" || st.op === "anchorStart" || st.op === "anchorEnd") {
        if (st.out === -1) st.out = target;
      }
    }
  }

  function emit(node: AstNode): Frag | null {
    if (overflow) return null;
    switch (node.kind) {
      case "empty": {
        const s = addState({ op: "split", out1: -1, out2: -2 });
        return overflow ? null : { start: s, outs: [s] };
      }
      case "anchorStart": {
        const s = addState({ op: "anchorStart", out: -1 });
        return overflow ? null : { start: s, outs: [s] };
      }
      case "anchorEnd": {
        const s = addState({ op: "anchorEnd", out: -1 });
        return overflow ? null : { start: s, outs: [s] };
      }
      case "char": {
        const s = addState({ op: "char", match: node.match, out: -1 });
        return overflow ? null : { start: s, outs: [s] };
      }
      case "seq": {
        let acc = emit(node.items[0]);
        if (!acc) return null;
        for (let i = 1; i < node.items.length; i++) {
          const next = emit(node.items[i]);
          if (!next) return null;
          patch(acc.outs, next.start);
          acc = { start: acc.start, outs: next.outs };
        }
        return acc;
      }
      case "alt": {
        let acc = emit(node.branches[0]);
        if (!acc) return null;
        for (let i = 1; i < node.branches.length; i++) {
          const rhs = emit(node.branches[i]);
          if (!rhs) return null;
          const s = addState({ op: "split", out1: acc.start, out2: rhs.start });
          if (overflow) return null;
          acc = { start: s, outs: [...acc.outs, ...rhs.outs] };
        }
        return acc;
      }
      case "repeat": {
        const parts: Frag[] = [];
        for (let i = 0; i < node.min; i++) {
          const f = emit(node.inner);
          if (!f) return null;
          parts.push(f);
        }
        if (node.max === null) {
          const body = emit(node.inner);
          if (!body) return null;
          const s = addState({ op: "split", out1: body.start, out2: -1 });
          if (overflow) return null;
          patch(body.outs, s);
          parts.push({ start: s, outs: [s] });
        } else {
          for (let i = node.min; i < node.max; i++) {
            const body = emit(node.inner);
            if (!body) return null;
            const s = addState({ op: "split", out1: body.start, out2: -1 });
            if (overflow) return null;
            parts.push({ start: s, outs: [...body.outs, s] });
          }
        }
        if (parts.length === 0) return emit({ kind: "empty" });
        let acc = parts[0];
        for (let i = 1; i < parts.length; i++) {
          patch(acc.outs, parts[i].start);
          acc = { start: acc.start, outs: parts[i].outs };
        }
        return acc;
      }
    }
  }

  const root = emit(ast);
  if (!root || overflow) return null;
  const matchId = addState({ op: "match" });
  if (overflow) return null;
  patch(root.outs, matchId);

  const startState = root.start;
  const stateCount = states.length;
  const marksA = new Int32Array(stateCount);
  const marksB = new Int32Array(stateCount);
  const listA: number[] = [];
  const listB: number[] = [];
  let gen = 0;

  function addClosure(
    stateId: number,
    pos: number,
    len: number,
    list: number[],
    marks: Int32Array,
    stepGen: number,
  ): boolean {
    const stack: number[] = [stateId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id < 0 || marks[id] === stepGen) continue;
      marks[id] = stepGen;
      const st = states[id];
      if (st.op === "match") return true;
      if (st.op === "split") {
        if (st.out2 >= 0) stack.push(st.out2);
        if (st.out1 >= 0) stack.push(st.out1);
      } else if (st.op === "anchorStart") {
        if (pos === 0 && st.out >= 0) stack.push(st.out);
      } else if (st.op === "anchorEnd") {
        if (pos === len && st.out >= 0) stack.push(st.out);
      } else {
        list.push(id);
      }
    }
    return false;
  }

  return {
    test(input: string): boolean {
      const len = input.length;
      let cur = listA;
      let next = listB;
      let curMarks = marksA;
      let nextMarks = marksB;
      cur.length = 0;

      for (let pos = 0; pos <= len; pos++) {
        gen = (gen + 1) | 0;
        if (gen <= 0) {
          marksA.fill(0);
          marksB.fill(0);
          gen = 1;
        }
        // Seed unanchored start at every position `pos` (only `^`-free paths survive past pos=0).
        if (addClosure(startState, pos, len, cur, curMarks, gen)) return true;
        if (pos === len) break;

        const code = input.charCodeAt(pos);
        next.length = 0;
        gen = (gen + 1) | 0;
        if (gen <= 0) {
          marksA.fill(0);
          marksB.fill(0);
          gen = 1;
        }
        for (let i = 0; i < cur.length; i++) {
          const st = states[cur[i]];
          if (st.op === "char" && st.match(code)) {
            if (addClosure(st.out, pos + 1, len, next, nextMarks, gen)) return true;
          }
        }
        // Swap cur and next buffers without allocating.
        const tmpList = cur;
        cur = next;
        next = tmpList;
        const tmpMarks = curMarks;
        curMarks = nextMarks;
        nextMarks = tmpMarks;
      }
      return false;
    },
  };
}
