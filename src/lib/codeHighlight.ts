export type CodeTokenKind = "plain" | "kw" | "str" | "num" | "cmt" | "fn";

export type CodeToken = {
  kind: CodeTokenKind;
  text: string;
};

const MAX_HIGHLIGHT_CHARS = 16 * 1024;

const HASH_COMMENT_LANGS = new Set([
  "py",
  "python",
  "sh",
  "bash",
  "zsh",
  "shell",
  "yaml",
  "yml",
  "toml",
  "rb",
  "ruby",
  "r",
  "ps1",
  "powershell",
  "ini",
  "cfg",
  "conf",
  "env",
  "gitignore",
  "gitattributes",
  "gitmodules",
  "editorconfig",
  "dockerignore",
  "dockerfile",
  "makefile",
  "npmrc",
  "perl",
  "pl",
  "awk",
  "sed",
]);

const TOKEN_RE_WITH_HASH =
  /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|match|struct|enum|impl|fn|pub|use|mod|crate|trait|type|interface|class|extends|import|export|from|try|catch|finally|throw|new|def|class|elif|lambda|yield|pass|None|True|False|true|false|null|undefined|void|self|this|mut|ref|in|of|as)\b|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b|\b[a-zA-Z_]\w*(?=\s*\())/g;

const TOKEN_RE_NO_HASH =
  /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|async|await|return|if|else|for|while|switch|case|break|continue|match|struct|enum|impl|fn|pub|use|mod|crate|trait|type|interface|class|extends|import|export|from|try|catch|finally|throw|new|def|class|elif|lambda|yield|pass|None|True|False|true|false|null|undefined|void|self|this|mut|ref|in|of|as)\b|\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b|\b[a-zA-Z_]\w*(?=\s*\())/g;

function supportsHashComments(lang?: string): boolean {
  if (!lang) return false;
  const clean = lang.trim().toLowerCase().replace(/^\.+/, "");
  return HASH_COMMENT_LANGS.has(clean);
}

const KEYWORDS = new Set([
  "const", "let", "var", "function", "async", "await", "return", "if", "else",
  "for", "while", "switch", "case", "break", "continue", "match", "struct",
  "enum", "impl", "fn", "pub", "use", "mod", "crate", "trait", "type",
  "interface", "class", "extends", "import", "export", "from", "try", "catch",
  "finally", "throw", "new", "def", "elif", "lambda", "yield", "pass", "None",
  "True", "False", "true", "false", "null", "undefined", "void", "self", "this",
  "mut", "ref", "in", "of", "as",
]);

/**
 * Lightweight regex syntax tokenizer for code blocks. Caps highlighting at
 * 16 KB so huge pasted logs remain instantaneous. Treats `#` as a line comment
 * only for languages whose syntax actually uses `#` comments (Python, Shell, YAML, etc.).
 */
export function tokenizeCodeBlock(code: string, lang?: string): CodeToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", text: code }];
  }
  const allowHash = supportsHashComments(lang);
  const re = allowHash ? TOKEN_RE_WITH_HASH : TOKEN_RE_NO_HASH;
  const out: CodeToken[] = [];
  let cursor = 0;
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (start > cursor) {
      out.push({ kind: "plain", text: code.slice(cursor, start) });
    }
    let kind: CodeTokenKind = "plain";
    if (raw.startsWith("//") || raw.startsWith("/*") || (allowHash && raw.startsWith("#"))) {
      kind = "cmt";
    } else if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith("`")) {
      kind = "str";
    } else if (/^(?:0x|\d)/.test(raw)) {
      kind = "num";
    } else if (KEYWORDS.has(raw)) {
      kind = "kw";
    } else {
      kind = "fn";
    }
    out.push({ kind, text: raw });
    cursor = start + raw.length;
  }
  if (cursor < code.length) {
    out.push({ kind: "plain", text: code.slice(cursor) });
  }
  return out;
}
