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

/**
 * Strips JS comments outside string literals so comment-obfuscated syntax like
 * `import/*x* /(...)` or `eval/*x* /(...)` cannot evade static RISKY_RULES.
 */
function stripJsCommentsForScan(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === "\\" && i < n) {
          out += source[i];
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      out += " ";
      i += 2;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      out += " ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      if (i < n) i += 2;
      continue;
    }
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
  { re: /\beval\s*\(|\(\s*0\s*,\s*eval\s*\)/, severity: "high", pattern: "eval()", reason: "Динамическое выполнение кода запрещено" },
  { re: /\bnew\s+Function\b|\bFunction\s*\(|\bReflect\s*\.\s*construct\s*\(\s*Function\b/, severity: "high", pattern: "Function()", reason: "Динамический конструктор функций заблокирован" },
  { re: /(?:\bglobalThis|\bself|\bwindow)\s*\[\s*(?:["'`][^"'`]*["'`]\s*\+\s*)+["'`][^"'`]*["'`]\s*\]/, severity: "high", pattern: "Computed global access", reason: "Динамический доступ к глобальному объекту заблокирован" },
  { re: /\.\s*constructor\s*\(/, severity: "high", pattern: "constructor()", reason: "Косвенный вызов конструктора функций заблокирован" },
  { re: /\bimportScripts\s*\(/, severity: "high", pattern: "importScripts", reason: "Загрузка внешних скриптов запрещена" },
  { re: /\bimport\s*\(/, severity: "high", pattern: "import()", reason: "Динамический импорт модулей заблокирован" },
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

  const scanTarget = stripJsCommentsForScan(source);
  for (const rule of RISKY_RULES) {
    if (!levelIncludes(level, rule.minLevel)) continue;
    if (rule.re.test(scanTarget) || rule.re.test(source)) {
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

  if (valid && level === "maximum" && hasHigh) {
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
