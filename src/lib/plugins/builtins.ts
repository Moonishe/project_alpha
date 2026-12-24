import { INCB_CONSONANT, INCB_EXTEND, INCB_LINKER } from "../indicConjunctData";
import type { PluginPermission, PluginSettingItem } from "./types";

export type BuiltinPluginDef = {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  permissions: PluginPermission[];
  source: string;
};

const INLINE_CALC_SOURCE = `
// @id inline-calc
// @name Калькулятор и конвертер
// @version 1.0.0
// @author project_alpha
// @description Вычисляет выражения (= 2+2*5 или .calc (100+25)/5) и переводит единицы (km->mi, c->f, gb->mb, kg->lb).
// @permissions ui, messages.send, storage

function tokenize(expr) {
  const out = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      let num = "";
      while (i < expr.length && /[0-9.]/.test(expr[i])) num += expr[i++];
      const val = Number(num);
      if (!Number.isFinite(val)) throw new Error("bad number");
      out.push({ t: "num", v: val });
      continue;
    }
    if ("+-*/^%()".includes(ch)) { out.push({ t: "op", v: ch }); i++; continue; }
    throw new Error("unexpected token: " + ch);
  }
  return out;
}

function evalExpr(expr) {
  const tokens = tokenize(expr);
  let pos = 0;
  function peek() { return tokens[pos]; }
  function consume() { return tokens[pos++]; }
  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error("unexpected end");
    if (tok.t === "op" && tok.v === "(") {
      consume();
      const val = parseAddSub();
      if (!peek() || peek().v !== ")") throw new Error("missing )");
      consume();
      return val;
    }
    if (tok.t === "num") { consume(); return tok.v; }
    throw new Error("bad primary");
  }
  function parsePow() {
    let left = parsePrimary();
    if (peek() && peek().t === "op" && peek().v === "^") {
      consume();
      left = Math.pow(left, parseUnary());
    }
    return left;
  }
  function parseUnary() {
    const tok = peek();
    if (tok && tok.t === "op" && (tok.v === "-" || tok.v === "+")) {
      consume();
      return tok.v === "-" ? -parseUnary() : parseUnary();
    }
    return parsePow();
  }
  function parseMulDiv() {
    let left = parseUnary();
    while (peek() && peek().t === "op" && (peek().v === "*" || peek().v === "/" || peek().v === "%")) {
      const op = consume().v;
      const right = parseUnary();
      if ((op === "/" || op === "%") && right === 0) throw new Error("div by zero");
      left = op === "*" ? left * right : op === "/" ? left / right : left % right;
    }
    return left;
  }
  function parseAddSub() {
    let left = parseMulDiv();
    while (peek() && peek().t === "op" && (peek().v === "+" || peek().v === "-")) {
      const op = consume().v;
      const right = parseMulDiv();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }
  const result = parseAddSub();
  if (pos !== tokens.length) throw new Error("trailing tokens");
  return Number(result.toFixed(6));
}

function convertUnit(raw) {
  const m = /^\\s*(-?\\d+(?:\\.\\d+)?)\\s*(km|mi|c|f|kg|lb|gb|mb)\\s*(?:->|to|в)\\s*(km|mi|c|f|kg|lb|gb|mb)\\s*$/i.exec(raw);
  if (!m) return null;
  const v = Number(m[1]);
  const from = m[2].toLowerCase();
  const to = m[3].toLowerCase();
  if (from === "km" && to === "mi") return (v * 0.621371).toFixed(2) + " mi";
  if (from === "mi" && to === "km") return (v / 0.621371).toFixed(2) + " km";
  if (from === "c" && to === "f") return ((v * 9) / 5 + 32).toFixed(1) + " °F";
  if (from === "f" && to === "c") return (((v - 32) * 5) / 9).toFixed(1) + " °C";
  if (from === "kg" && to === "lb") return (v * 2.20462).toFixed(2) + " lb";
  if (from === "lb" && to === "kg") return (v / 2.20462).toFixed(2) + " kg";
  if (from === "gb" && to === "mb") return (v * 1024).toFixed(0) + " MB";
  if (from === "mb" && to === "gb") return (v / 1024).toFixed(3) + " GB";
  return null;
}

return {
  createSettings() {
    return [
      { type: "header", text: "Использование" },
      { type: "text", text: "Начните сообщение с '= 2+2*2' или '.calc 100 km -> mi'" },
      { type: "switch", key: "keepExpression", text: "Оставлять исходное выражение", subtext: "Отправлять как '2+2 = 4'", default: false },
    ];
  },
  onSendMessage(ctx) {
    if (!sdk.hasPermission("messages.send")) return { action: "default" };
    const text = String(ctx.text || "").trim();
    let body = null;
    if (text.startsWith(".calc ")) body = text.slice(6).trim();
    else if (text.startsWith("= ")) body = text.slice(2).trim();
    if (!body) return { action: "default" };
    const converted = convertUnit(body);
    if (converted !== null) {
      const keep = Boolean(sdk.getSetting("keepExpression", false));
      return { action: "modify", text: keep ? body + " = " + converted : converted };
    }
    try {
      const value = evalExpr(body);
      const keep = Boolean(sdk.getSetting("keepExpression", false));
      return { action: "modify", text: keep ? body + " = " + value : String(value) };
    } catch {
      return { action: "default" };
    }
  },
};
`.trim();

type TextToolsVariant = "legacy-1.0.0" | "legacy-1.1.0-naive" | "legacy-1.1.0-joinnext" | "legacy-1.1.1" | "legacy-1.1.2" | "current";

// Preserve exact previous factory versions for matching persisted built-ins.
// Custom or user-modified plugins with the same id keep their own source,
// settings and grants.
function textToolsSource(variant: TextToolsVariant): string {
  const legacy = variant === "legacy-1.0.0";
  const version = legacy ? "1.0.0" : variant === "current" ? "1.1.3" : variant === "legacy-1.1.2" ? "1.1.2" : variant === "legacy-1.1.1" ? "1.1.1" : "1.1.0";
  let graphemeHelper =
    variant === "legacy-1.1.0-naive"
      ? `function graphemes(text) {
  if (typeof Intl.Segmenter !== "function") return [...text];
  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
}`
      : variant === "legacy-1.1.0-joinnext"
        ? `function graphemes(text) {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    const parts = [...text]; const out = []; let regional = 0; let joinNext = false;
    for (const part of parts) {
      const cp = part.codePointAt(0); const ri = cp >= 0x1f1e6 && cp <= 0x1f1ff;
      const extend = /\\p{M}/u.test(part) || (cp >= 0x1f3fb && cp <= 0x1f3ff) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || cp === 0x20e3;
      if (out.length && (extend || joinNext || cp === 0x200d || (ri && regional % 2 === 1))) out[out.length - 1] += part;
      else out.push(part);
      if (cp === 0x200d) joinNext = true; else if (joinNext) joinNext = false;
      if (ri) regional++; else if (!extend) regional = 0;
    }
    return out;
  }
  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
}`
        : `function graphemes(text) {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    const parts = [...text]; const out = []; let regional = 0; let extPicState = 0; let prevCp = -1;
    for (const part of parts) {
      const cp = part.codePointAt(0); const ri = cp >= 0x1f1e6 && cp <= 0x1f1ff;
      const tag = cp >= 0xe0020 && cp <= 0xe007f;
      const extend = /\\p{M}/u.test(part) || (cp >= 0x1f3fb && cp <= 0x1f3ff) || tag || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || cp === 0x20e3 || cp === 0x200c;
      const zwj = cp === 0x200d;
      const extPic = /\\p{Extended_Pictographic}/u.test(part);
      const crlf = prevCp === 0x0d && cp === 0x0a;
      if (out.length && (crlf || extend || zwj || (extPicState === 2 && extPic) || (ri && regional % 2 === 1))) out[out.length - 1] += part;
      else out.push(part);
      if (extPic) extPicState = 1; else if (extend) extPicState = extPicState === 1 ? 1 : 0; else if (zwj) extPicState = extPicState === 1 ? 2 : 0; else extPicState = 0;
      if (ri) regional++; else regional = 0;
      prevCp = cp;
    }
    return out;
  }
  return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment);
}`;
  if (variant === "current" || variant === "legacy-1.1.2") {
    // Keep previous factory text byte-for-byte matchable during migrations.
    graphemeHelper = graphemeHelper
      .replace("let prevCp = -1;", `let prevCp = -1; let incbState = 0;
    const consonantRe = /${INCB_CONSONANT}/u, linkerRe = /${INCB_LINKER}/u, extendRe = /${INCB_EXTEND}/u;`)
      .replace("const extend = ", "const consonant = consonantRe.test(part), linker = linkerRe.test(part), incbExtend = extendRe.test(part);\n      const extend = (incbExtend && cp !== 0x200d) || linker || ")
      .replace("(extPicState === 2 && extPic) || ", "(extPicState === 2 && extPic) || (incbState === 2 && consonant) || ")
      .replace("if (ri) regional++; else regional = 0;", "if (consonant) incbState = 1; else if (linker) incbState = incbState ? 2 : 0; else if (!incbExtend) incbState = 0;\n      if (ri) regional++; else regional = 0;");
  }
  if (variant === "current") {
    graphemeHelper = graphemeHelper.replace("function graphemes(text) {", `function hangulType(cp) {
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0xa960 && cp <= 0xa97c)) return "L";
  if ((cp >= 0x1160 && cp <= 0x11a7) || (cp >= 0xd7b0 && cp <= 0xd7c6)) return "V";
  if ((cp >= 0x11a8 && cp <= 0x11ff) || (cp >= 0xd7cb && cp <= 0xd7fb)) return "T";
  if (cp >= 0xac00 && cp <= 0xd7a3) return (cp - 0xac00) % 28 === 0 ? "LV" : "LVT";
  return "";
}
function joinsHangul(prev, cp) {
  const a = hangulType(prev), b = hangulType(cp);
  return (a === "L" && (b === "L" || b === "V" || b === "LV" || b === "LVT")) ||
    ((a === "LV" || a === "V") && (b === "V" || b === "T")) ||
    ((a === "LVT" || a === "T") && b === "T");
}
function graphemes(text) {`).replace("crlf || extend ||", "crlf || joinsHangul(prevCp, cp) || extend ||");
  }
  return `
// @id text-tools
// @name Текстовые команды и каомодзи
// @version ${version}
// @author project_alpha
// @description Команды .shrug, .lenny, .flip, .mock, .wide, .spoiler и копирование текста ${legacy ? "без разметки" : "в одну строку"}.
// @permissions ui, messages.send, menus

sdk.registerMenu({
  id: "copy-plain",
  location: "message",
  ${legacy ? 'label: "Копировать без пробелов",' : 'label: "Копировать в одну строку", hostAction: "copySingleLine",'}
  icon: "copy",
});${legacy ? "" : `
if (sdk.hasPermission("messages.send")) {
  sdk.registerMenu({ id: "help", location: "chat_header", label: "Текстовые команды", icon: "info" });
}
${graphemeHelper}`}

return {
  createSettings() {
    return [
      { type: "header", text: "Команды композера" },
      { type: "text", text: ".shrug · .lenny · .flip <текст> · .mock <текст> · .wide <текст> · .spoiler <текст>" },
    ];
  },
  onSendMessage(ctx) {
    if (!sdk.hasPermission("messages.send")) return { action: "default" };
    const raw = String(ctx.text || "");
    const t = raw.trim();
    if (t === ".shrug") return { action: "modify", text: "¯\\\\_(ツ)_/¯" };
    if (t === ".lenny") return { action: "modify", text: "( ͡° ͜ʖ ͡°)" };
    if (t.startsWith(".flip ")) {
      const arg = t.slice(6);
      return { action: "modify", text: ${legacy ? "[...arg]" : "graphemes(arg)"}.reverse().join("") };
    }
    if (t.startsWith(".mock ")) {
      const arg = t.slice(6);
      const out = [...arg].map((c, i) => (i % 2 === 0 ? c.toLowerCase() : c.toUpperCase())).join("");
      return { action: "modify", text: out };
    }
    if (t.startsWith(".wide ")) {
      const arg = t.slice(6);
      return { action: "modify", text: ${legacy ? "[...arg]" : "graphemes(arg)"}.join(" ") };
    }
    if (t.startsWith(".spoiler ")) {
      return { action: "modify", text: "||" + t.slice(9) + "||" };
    }
    return { action: "default" };
  },
  onMenuAction(menuId, ctx) {
    ${legacy ? `if (menuId !== "copy-plain") return null;
    const cleaned = String(ctx.text || "").replace(/\\s+/g, " ").trim();
    if (!cleaned) return { toast: "Нет текста для копирования" };
    return { copyText: cleaned, toast: "Очищенный текст скопирован" };` : `if (menuId === "help") return { toast: ".shrug · .lenny · .flip · .mock · .wide · .spoiler" };
    return null;`}
  },
};
`.trim();
}

const LEGACY_REGEX_FILTER_SOURCE = `
// @id regex-filter
// @name Regex-фильтр сообщений (AyuFilter)
// @version 1.0.0
// @author project_alpha
// @description Скрывает сообщения по регулярным выражениям (по одному на строку) с возможностью раскрытия.
// @permissions ui, messages.read, filters, render, storage

function compileRules() {
  const raw = String(sdk.getSetting("rules", "") || "");
  const ci = Boolean(sdk.getSetting("caseInsensitive", true));
  const flags = ci ? "i" : "";
  const list = [];
  for (const line of raw.split(/\\r?\\n/)) {
    const pattern = line.trim();
    if (!pattern || pattern.startsWith("#")) continue;
    try {
      list.push({ pattern, re: new RegExp(pattern, flags) });
    } catch {}
  }
  return list;
}

return {
  createSettings() {
    return [
      { type: "header", text: "Правила фильтрации" },
      { type: "textarea", key: "rules", text: "RegEx-правила (по одному на строку)", placeholder: "реклама|ставки\\\\n^купить\\\\b", rows: 5, default: "" },
      { type: "switch", key: "caseInsensitive", text: "Игнорировать регистр", default: true },
      { type: "switch", key: "includePrivate", text: "Применять в личных чатах", default: false },
    ];
  },
  onRenderMessage(ctx) {
    if (!sdk.hasPermission("filters") || !sdk.hasPermission("render")) return null;
    if (ctx.outgoing) return null;
    const includePrivate = Boolean(sdk.getSetting("includePrivate", false));
    if (ctx.chatKind === "user" && !includePrivate) return null;
    const text = String(ctx.text || "");
    if (!text) return null;
    const rules = compileRules();
    for (const rule of rules) {
      if (rule.re.test(text)) {
        return {
          hidden: true,
          hideReason: "Скрыто фильтром: " + rule.pattern,
        };
      }
    }
    return null;
  },
};
`.trim();

export const AYU_FILTER_SETTINGS: PluginSettingItem[] = [
  { type: "header", text: "Правила фильтрации" },
  { type: "textarea", key: "rules", text: "RegEx-правила (по одному на строку)", placeholder: "реклама|ставки\n^купить\\b", rows: 5, default: "" },
  { type: "switch", key: "caseInsensitive", text: "Игнорировать регистр", default: true },
  { type: "switch", key: "includePrivate", text: "Применять в личных чатах", default: false },
];

const REGEX_FILTER_SOURCE = `
// @id regex-filter
// @name Regex-фильтр сообщений (AyuFilter)
// @version 1.1.0
// @author project_alpha
// @description Скрывает сообщения по регулярным выражениям (по одному на строку) с возможностью раскрытия.
// @permissions ui, messages.read, filters, render, storage
// Сопоставление выполняется встроенным воркером AyuFilter.
return { createSettings() { return ${JSON.stringify(AYU_FILTER_SETTINGS)}; } };
`.trim();

export function isBuiltinAyuFilter(plugin: { id: string; source: string }): boolean {
  return plugin.id === "regex-filter" && (plugin.source === REGEX_FILTER_SOURCE || plugin.source === LEGACY_REGEX_FILTER_SOURCE);
}

function messageStatsSource(legacy: boolean): string {
  return `
// @id msg-stats
// @name Статистика сообщения
// @version ${legacy ? "1.0.0" : "1.1.0"}
// @author project_alpha
// @description Показывает количество символов, слов, строк, UTF-16 единиц и ссылок через контекстное меню.
// @permissions ui, messages.read, menus

${legacy ? "" : 'if (sdk.hasPermission("messages.read")) '}sdk.registerMenu({
  id: "inspect-stats",
  location: "message",
  label: "Статистика текста",${legacy ? "" : '\n  when: { hasText: true },'}
  icon: "info",
});

return {
  createSettings() {
    return [
      { type: "text", text: "Откройте контекстное меню любого текстового сообщения и выберите «Статистика текста»." },
    ];
  },
  onMenuAction(menuId, ctx) {
    if (menuId !== "inspect-stats") return null;
    const text = String(ctx.text || "");
    const chars = [...text].length;
    const utf16 = text.length;
    const words = text.trim() ? text.trim().split(/\\s+/).length : 0;
    const lines = text ? text.split(/\\r?\\n/).length : 0;
    const urls = (text.match(/https?:\\/\\/\\S+/gi) || []).length;
    return {
      toast: "Символов: " + chars + " (UTF-16: " + utf16 + ") · Слов: " + words + " · Строк: " + lines + " · Ссылок: " + urls,
    };
  },
};
`.trim();

}

const LEGACY_TEXT_TOOLS_SOURCES = new Set([
  textToolsSource("legacy-1.0.0"),
  textToolsSource("legacy-1.0.0").replace("// @author project_alpha", "// @author kyus"),
  textToolsSource("legacy-1.1.0-naive"),
  textToolsSource("legacy-1.1.0-joinnext"),
  textToolsSource("legacy-1.1.1"),
  textToolsSource("legacy-1.1.2"),
]);
const LEGACY_MSG_STATS = messageStatsSource(true);

export function isLegacyBuiltin(plugin: { id: string; source: string }): boolean {
  return (plugin.id === "text-tools" && LEGACY_TEXT_TOOLS_SOURCES.has(plugin.source)) ||
    (plugin.id === "msg-stats" && plugin.source === LEGACY_MSG_STATS);
}

export const BUILTIN_PLUGINS: readonly BuiltinPluginDef[] = [
  {
    id: "inline-calc",
    name: "Калькулятор и конвертер",
    version: "1.0.0",
    author: "project_alpha",
    description: "Вычисляет выражения (= 2+2*5 или .calc) и переводит единицы (km->mi, c->f, gb->mb, kg->lb).",
    permissions: ["ui", "messages.send", "storage"],
    source: INLINE_CALC_SOURCE,
  },
  {
    id: "text-tools",
    name: "Текстовые команды и каомодзи",
    version: "1.1.3",
    author: "project_alpha",
    description: "Команды .shrug, .lenny, .flip, .mock, .wide, .spoiler и пункт меню очистки текста.",
    permissions: ["ui", "messages.send", "menus"],
    source: textToolsSource("current"),
  },
  {
    id: "regex-filter",
    name: "Regex-фильтр сообщений (AyuFilter)",
    version: "1.1.0",
    author: "project_alpha",
    description: "Локально скрывает сообщения по RegEx-правилам с кнопкой раскрытия.",
    permissions: ["ui", "messages.read", "filters", "render", "storage"],
    source: REGEX_FILTER_SOURCE,
  },
  {
    id: "msg-stats",
    name: "Статистика сообщения",
    version: "1.1.0",
    author: "project_alpha",
    description: "Подсчёт символов, UTF-16 единиц, слов, строк и ссылок через меню сообщения.",
    permissions: ["ui", "messages.read", "menus"],
    source: messageStatsSource(false),
  },
];
