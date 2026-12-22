import {
  PLUGIN_PERMISSIONS,
  type PluginManifest,
  type PluginPermission,
  type PluginProtectionLevel,
  type PluginScanFinding,
  type PluginScanReport,
} from "./types";

const MAX_PLUGIN_BYTES = 256 * 1024;
const PERM_SET = new Set<string>(PLUGIN_PERMISSIONS);
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

function normalizePermissions(raw: string): PluginPermission[] {
  const tokens = raw
    .split(/[\s,;|]+/)
    .map((t) => t.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
  const out: PluginPermission[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (PERM_SET.has(token) && !seen.has(token)) {
      seen.add(token);
      out.push(token as PluginPermission);
    }
  }
  return out;
}

function extractTag(source: string, tag: string): string {
  const jsdocRe = new RegExp(`@${tag}\\s+(.+?)(?=\\*\\/|\\r?\\n|$)`, "i");
  const m1 = jsdocRe.exec(source);
  if (m1?.[1]) return m1[1].trim();
  const constRe = new RegExp(`(?:const|let|var)\\s+__${tag}__\\s*=\\s*["'\`]([^"'\`\\r\\n]+)["'\`]`, "i");
  const m2 = constRe.exec(source);
  return m2?.[1]?.trim() ?? "";
}

/** Masks comments and literal text while retaining executable template expressions. */
function maskNonExecutableTextForScan(source: string): string {
  type Frame = {
    kind: "code";
    interpolation?: boolean;
    braceDepth?: number;
    canStartRegex: boolean;
    pendingControlParen?: boolean;
    controlParens?: boolean[];
  } | { kind: "template" };
  const frames: Frame[] = [{ kind: "code", canStartRegex: true, controlParens: [] }];
  let out = "";
  let i = 0;
  const blank = (value: string) => value.replace(/[^\r\n\u2028\u2029]/g, " ");
  const controlKeywords = new Set(["catch", "for", "if", "switch", "while", "with"]);
  const expressionPrefixKeywords = new Set([
    "await", "case", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield",
  ]);

  while (i < source.length) {
    const frame = frames[frames.length - 1];
    const ch = source[i];

    if (frame.kind === "template") {
      if (ch === "\\") {
        const next = source[i + 1] ?? "";
        out += blank(ch + next);
        i += next ? 2 : 1;
      } else if (ch === "`") {
        out += " ";
        frames.pop();
        i += 1;
      } else if (ch === "$" && source[i + 1] === "{") {
        out += "  ";
        frames.push({ kind: "code", interpolation: true, braceDepth: 0, canStartRegex: true, controlParens: [] });
        i += 2;
      } else {
        out += blank(ch);
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      let literal = ch;
      i += 1;
      while (i < source.length) {
        const current = source[i];
        literal += current;
        i += 1;
        if (current === "\\" && i < source.length) {
          literal += source[i];
          i += 1;
          continue;
        }
        if (current === quote) break;
      }
      const literalValue = literal.slice(1, -1);
      const context = out.slice(-512);
      const nextCode = source.slice(i);
      const inComputedProperty = /\[[^\]]*$/.test(context) && /^\s*\]/.test(nextCode);
      const inDynamicGlobalLookup = /\b(?:globalThis|self|window)\s*(?:\?\.\s*)?\[[^\]]*$/.test(context);
      const inReflectLookup = /\bReflect\s*\.\s*get\s*\([^)]*$/.test(context);
      const securityRelevantLiteral =
        (literalValue === "constructor" && (inComputedProperty || inReflectLookup)) ||
        inDynamicGlobalLookup ||
        (["eval", "Function", "importScripts"].includes(literalValue) && inReflectLookup);
      out += securityRelevantLiteral ? literal : blank(literal);
      frame.canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      out += " ";
      frame.canStartRegex = false;
      frames.push({ kind: "template" });
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      out += "  ";
      i += 2;
      while (i < source.length && !/[\r\n\u2028\u2029]/.test(source[i])) {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += blank(source[i]);
        i += 1;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === "/" && frame.canStartRegex) {
      // Regex bodies are non-executable text too. Lex them before scanning
      // template interpolation braces: `/}/` must not close `${...}` early.
      let end = i + 1;
      let inCharacterClass = false;
      let closed = false;
      while (end < source.length) {
        const current = source[end];
        if (current === "\\") {
          end += Math.min(2, source.length - end);
          continue;
        }
        if (/[\r\n\u2028\u2029]/.test(current)) break;
        if (current === "[") inCharacterClass = true;
        else if (current === "]") inCharacterClass = false;
        else if (current === "/" && !inCharacterClass) {
          end += 1;
          while (/[a-z]/i.test(source[end] ?? "")) end += 1;
          closed = true;
          break;
        }
        end += 1;
      }
      if (closed) {
        out += blank(source.slice(i, end));
        i = end;
        frame.canStartRegex = false;
        continue;
      }
    }
    if (ch === "/") {
      // A slash after an expression is division; the right operand may start
      // with a regex literal (`1 / /}/.test(...)`).
      out += ch;
      i += 1;
      frame.canStartRegex = true;
      frame.pendingControlParen = false;
      continue;
    }
    if (frame.interpolation && ch === "}") {
      if (frame.braceDepth === 0) {
        out += " ";
        frames.pop();
      } else {
        frame.braceDepth = (frame.braceDepth ?? 0) - 1;
        out += ch;
      }
      i += 1;
      continue;
    }
    if (frame.interpolation && ch === "{") {
      frame.braceDepth = (frame.braceDepth ?? 0) + 1;
      out += ch;
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (/[\w$]/.test(source[i] ?? "")) i += 1;
      const identifier = source.slice(start, i);
      out += identifier;
      frame.canStartRegex = expressionPrefixKeywords.has(identifier);
      frame.pendingControlParen = controlKeywords.has(identifier);
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(source[i + 1] ?? ""))) {
      const start = i;
      i += 1;
      while (/[\w.]/.test(source[i] ?? "")) i += 1;
      out += source.slice(start, i);
      frame.canStartRegex = false;
      frame.pendingControlParen = false;
      continue;
    }
    if (ch === "(") {
      frame.controlParens ??= [];
      frame.controlParens.push(frame.pendingControlParen ?? false);
      frame.pendingControlParen = false;
      frame.canStartRegex = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      frame.canStartRegex = frame.controlParens?.pop() ?? false;
      frame.pendingControlParen = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "{" || ch === "," || ch === ";" || ch === ":" || ch === "?" || ch === "=" ||
        ch === "!" || ch === "~" || ch === "+" || ch === "-" || ch === "*" || ch === "%" || ch === "&" ||
        ch === "|" || ch === "^" || ch === "<" || ch === ">") {
      frame.canStartRegex = true;
      frame.pendingControlParen = false;
      out += ch;
      i += 1;
      if ((ch === "=" && source[i] === ">") || ((ch === "+" || ch === "-") && source[i] === ch)) {
        // Arrow bodies can begin with an expression; ++/-- are postfix when
        // the previous token was an expression, so conservatively treat them
        // as completed expressions here.
        out += source[i];
        i += 1;
        frame.canStartRegex = ch === "=";
      }
      continue;
    }
    if (ch === "]" || ch === "}" || ch === ".") {
      frame.canStartRegex = false;
      frame.pendingControlParen = false;
      out += ch;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    frame.canStartRegex = false;
    frame.pendingControlParen = false;
    out += ch;
    i += 1;
  }
  return out;
}

function extractPermissions(source: string): PluginPermission[] {
  const tagMatch = /@permissions\s+([^\r\n*]+)/i.exec(source);
  if (tagMatch?.[1]) return normalizePermissions(tagMatch[1]);
  const arrMatch = /(?:const|let|var)\s+__permissions__\s*=\s*\[([^\]]*)\]/i.exec(source);
  if (arrMatch?.[1]) return normalizePermissions(arrMatch[1]);
  return [];
}

function inferCapabilities(source: string, declared: PluginPermission[]): PluginPermission[] {
  const set = new Set<PluginPermission>(declared);
  if (/\bonSendMessage\b|\bonComposerChange\b/.test(source)) set.add("messages.send");
  if (/\bonIncomingMessage\b|\bonNotification\b/.test(source)) {
    set.add("messages.read");
    set.add("filters");
  }
  if (/\bonRenderMessage\b|\bonProfileRender\b/.test(source)) {
    set.add("messages.read");
    set.add("render");
  }
  if (/\bregisterMenu\b|\bonMenuAction\b/.test(source)) set.add("menus");
  if (/\bgetSetting\b|\bsetSetting\b|\bcreateSettings\b/.test(source)) set.add("storage");
  if (/\bshowToast\b|\bcopyText\b|\bonLinkClick\b|\bonCopyText\b/.test(source) || set.size === 0) set.add("ui");
  return PLUGIN_PERMISSIONS.filter((p) => set.has(p));
}

function extractRequires(source: string, selfId: string): string[] {
  const tokens: string[] = [];
  const tagRe = /(?:@requires|@depends)\s+([^\r\n*]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(source)) !== null) {
    tokens.push(...(m[1] ?? "").split(/[\s,;|]+/));
  }
  const arrMatch = /(?:const|let|var)\s+__(?:requires|depends)__\s*=\s*\[([^\]]*)\]/i.exec(source);
  if (arrMatch?.[1]) {
    tokens.push(...arrMatch[1].split(/[\s,;|]+/));
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const id = raw.replace(/^["'`]|["'`]$/g, "").trim().toLowerCase();
    if (id && id !== selfId && ID_RE.test(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function parsePluginManifest(source: string): PluginManifest {
  const idRaw = extractTag(source, "id").toLowerCase();
  const name = extractTag(source, "name") || idRaw || "Без названия";
  const version = extractTag(source, "version") || "1.0.0";
  const author = extractTag(source, "author") || "Community";
  const description = extractTag(source, "description") || "";
  const declared = extractPermissions(source);
  const permissions = inferCapabilities(source, declared);
  const requires = extractRequires(source, idRaw);

  return {
    id: idRaw,
    name: name.slice(0, 64),
    version: version.slice(0, 24),
    author: author.slice(0, 64),
    description: description.slice(0, 280),
    permissions,
    requires,
  };
}

const RISKY_RULES: {
  re: RegExp;
  severity: "warn" | "high";
  minLevel?: PluginProtectionLevel;
  pattern: string;
  reason: string;
}[] = [
  { re: /\b__TAURI(?:_INTERNALS)?__\b/, severity: "high", pattern: "__TAURI__", reason: "Попытка прямого доступа к Tauri IPC" },
  { re: /\beval\s*(?:\?\.\s*)?\(|\(\s*0\s*,\s*eval\s*\)/, severity: "high", pattern: "eval()", reason: "Динамическое выполнение кода запрещено" },
  { re: /\bnew\s+Function\b|\bFunction\s*(?:\?\.\s*)?\(|\(\s*0\s*,\s*Function\s*\)\s*\(|\bReflect\s*\.\s*construct\s*\(\s*Function\b/, severity: "high", pattern: "Function()", reason: "Динамический конструктор функций заблокирован" },
  { re: /\b(?:const|let|var)\s+[$\w]+\s*=\s*(?:eval|Function)\b/, severity: "high", pattern: "Dynamic-code alias", reason: "Ссылка на динамическое выполнение кода запрещена" },
  { re: /(?:\bglobalThis|\bself|\bwindow)\s*(?:\?\.\s*)?\[\s*(?:["'`][^"'`]*["'`]\s*\+\s*)+["'`][^"'`]*["'`]\s*\]/, severity: "high", pattern: "Computed global access", reason: "Динамический доступ к глобальному объекту заблокирован" },
  { re: /(?:\bglobalThis|\bself|\bwindow)\s*(?:(?:\.|\?\.)\s*(?:Function|eval)\b|(?:\?\.\s*)?\[\s*["'`](?:Function|eval)["'`]\s*\])/, severity: "high", pattern: "Global dynamic-code access", reason: "Косвенный доступ к динамическому выполнению кода заблокирован" },
  { re: /\bReflect\s*\.\s*get\s*\(\s*(?:globalThis|self|window)\s*,\s*["'`](?:Function|eval)["'`]\s*\)/, severity: "high", pattern: "Reflect.get dynamic-code access", reason: "Косвенный доступ к динамическому выполнению кода заблокирован" },
  {
    re: /\.\s*constructor\b|\[\s*["'`]constructor["'`]\s*\]|\bReflect\s*\.\s*get\s*\([^)]*["'`]constructor["'`]/,
    severity: "high",
    pattern: "constructor()",
    reason: "Доступ к конструктору функций заблокирован",
  },
  { re: /\bimportScripts\s*\(/, severity: "high", pattern: "importScripts", reason: "Загрузка внешних скриптов запрещена" },
  { re: /\bimport\s*(?:(?:\/\*[\s\S]*?\*\/)|(?:\/\/[^\r\n]*(?:\r?\n|$)))?\s*\(/, severity: "high", pattern: "import()", reason: "Динамический импорт модулей заблокирован" },
  { re: /\bfetch\s*\(/, severity: "high", pattern: "fetch()", reason: "Сетевые запросы из песочницы заблокированы" },
  { re: /\bXMLHttpRequest\b/, severity: "high", pattern: "XMLHttpRequest", reason: "Сетевые запросы XHR заблокированы" },
  { re: /\bWebSocket\b/, severity: "high", pattern: "WebSocket", reason: "Прямые сокеты из песочницы заблокированы" },
  {
    re: /\batob\s*\([\s\S]{0,160}(?:\bReflect\b|\bconstructor\b|\[\s*(?:["'`]|[A-Za-z_$]))/,
    severity: "high",
    pattern: "Obfuscated atob()",
    reason: "Обнаружена обфускация base64 с динамическим вызовом",
  },
  {
    re: /\b(?:auth_key|authKey|exportAuthorization|session_string|sessionString|stars?_balance|stars?Balance|sendStarGift|transferGift)\b/i,
    severity: "high",
    minLevel: "standard",
    pattern: "Sensitive Telegram API",
    reason: "Попытка обращения к сессии, авторизации, звёздам или подаркам",
  },
  {
    re: /\b(?:for|while)\s*\([^)]*\)\s*\{[^}]{0,200}\b(?:sendMessage|send_message|invoke)\s*\(/i,
    severity: "high",
    minLevel: "standard",
    pattern: "Send flood loop",
    reason: "Потенциальный цикл массовой рассылки сообщений",
  },
  { re: /\b(window|document|globalThis\.document)\b/, severity: "warn", pattern: "DOM access", reason: "Прямой доступ к DOM недоступен внутри Worker" },
  { re: /\b(localStorage|sessionStorage|indexedDB|cookie)\b/, severity: "warn", pattern: "Storage API", reason: "Прямой доступ к хранилищу браузера недоступен" },
  { re: /\bwhile\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\)/, severity: "warn", pattern: "Infinite loop", reason: "Возможный бесконечный цикл (будет остановлен watchdog через 450мс)" },
];

const LONG_LITERAL_RE = /(["'`])((?:(?!\1)[^\\\r\n]|\\.){48,})\1/g;

export function shannonEntropy(input: string): number {
  if (!input) return 0;
  const freq = new Map<number, number>();
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    freq.set(c, (freq.get(c) ?? 0) + 1);
  }
  let ent = 0;
  const len = input.length;
  for (const count of freq.values()) {
    const p = count / len;
    ent -= p * Math.log2(p);
  }
  return ent;
}

export function hasHighEntropyLiteral(source: string): boolean {
  LONG_LITERAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LONG_LITERAL_RE.exec(source)) !== null) {
    const lit = m[2] ?? "";
    // Ignore natural prose with spaces; look for packed/encoded blobs.
    if (/\s/.test(lit)) continue;
    if (shannonEntropy(lit) >= 4.7) return true;
  }
  return false;
}

/** Computes lowercase hex SHA-256 of plugin source (fallback FNV-1a 64-bit if WebCrypto absent). */
export async function computePluginSha256(source: string): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle && typeof TextEncoder !== "undefined") {
    const bytes = new TextEncoder().encode(source);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export type ScanPluginOptions = {
  level?: PluginProtectionLevel;
  blockedHashes?: readonly string[];
  sha256?: string;
};

function levelIncludes(current: PluginProtectionLevel, min?: PluginProtectionLevel): boolean {
  if (!min || current === "maximum") return true;
  if (current === "standard") return min !== "maximum";
  return min === "optimal";
}

export function scanPluginSource(
  source: string,
  options: ScanPluginOptions = {},
): PluginScanReport {
  const level = options.level ?? "standard";
  const byteLen =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(source).byteLength
      : source.length;
  if (byteLen > MAX_PLUGIN_BYTES) {
    const manifest = parsePluginManifest(source.slice(0, 4096));
    return {
      risk: "high",
      manifest,
      findings: [],
      detectedCapabilities: manifest.permissions,
      valid: false,
      validationError: `Размер плагина превышает лимит ${Math.round(MAX_PLUGIN_BYTES / 1024)} КБ.`,
    };
  }
  const manifest = parsePluginManifest(source);
  const findings: PluginScanFinding[] = [];

  const executableTarget = maskNonExecutableTextForScan(source);
  const dynamicCodePatterns = new Set([
    "eval()",
    "Function()",
    "Dynamic-code alias",
    "constructor()",
    "importScripts",
    "import()",
    "Global dynamic-code access",
    "Reflect.get dynamic-code access",
    "Computed global access",
  ]);
  for (const rule of RISKY_RULES) {
    if (!levelIncludes(level, rule.minLevel)) continue;
    // Scan executable tokens for every rule so documentation strings cannot
    // look like code. The lexer retains quoted property names only where they
    // participate in a computed security-sensitive lookup.
    if (rule.re.test(executableTarget)) {
      findings.push({
        severity: rule.severity,
        pattern: rule.pattern,
        reason: rule.reason,
      });
    }
  }

  if (level !== "optimal" && hasHighEntropyLiteral(source)) {
    findings.push({
      severity: level === "maximum" ? "high" : "warn",
      pattern: "High-entropy payload",
      reason: "Обнаружена длинная строка с высокой энтропией (возможна обфускация)",
    });
  }

  let valid = true;
  let validationError: string | null = null;
  if (!source.trim()) {
    valid = false;
    validationError = "Исходный код плагина пуст.";
  } else if (source.length > MAX_PLUGIN_BYTES) {
    valid = false;
    validationError = `Размер плагина превышает лимит ${Math.round(MAX_PLUGIN_BYTES / 1024)} КБ.`;
  } else if (!ID_RE.test(manifest.id)) {
    valid = false;
    validationError = "Укажите корректный @id (2–48 символов: a-z, 0-9, '-', '_').";
  } else if (
    options.blockedHashes &&
    options.blockedHashes.length > 0 &&
    (!options.sha256 || !/^[0-9a-f]{64}$/i.test(options.sha256))
  ) {
    valid = false;
    validationError = "Не удалось проверить SHA-256 хэш плагина (WebCrypto недоступен).";
  } else if (
    options.sha256 &&
    options.blockedHashes?.some(
      (h) => typeof h === "string" && h.trim().toLowerCase() === options.sha256!.toLowerCase(),
    )
  ) {
    valid = false;
    validationError = "Этот плагин заблокирован по SHA-256 хэшу.";
    findings.unshift({
      severity: "high",
      pattern: "SHA-256 blocklist",
      reason: "Хэш файла находится в локальном чёрном списке",
    });
  }

  const hasHigh = findings.some((f) => f.severity === "high");
  const hasWarn = findings.some((f) => f.severity === "warn");
  const hasSensitivePerm = manifest.permissions.some((p) => p === "messages.send" || p === "messages.read" || p === "filters");
  const risk: PluginScanReport["risk"] = hasHigh
    ? "high"
    : hasWarn || hasSensitivePerm
      ? "medium"
      : "low";

  const hasDynamicCode = findings.some((f) => dynamicCodePatterns.has(f.pattern));
  if (valid && hasDynamicCode) {
    valid = false;
    validationError = "Динамическое выполнение и загрузка кода в плагинах запрещены.";
  } else if (valid && level === "maximum" && hasHigh) {
    valid = false;
    validationError = "Уровень защиты «Максимум» блокирует плагины с опасными вызовами.";
  }

  return {
    risk,
    manifest,
    findings,
    detectedCapabilities: manifest.permissions,
    valid,
    validationError,
  };
}
