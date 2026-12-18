export type CodeTokenKind = "plain" | "kw" | "str" | "num" | "cmt" | "fn" | "type" | "attr" | "op" | "punct";

export type CodeToken = Readonly<{ kind: CodeTokenKind; text: string }>;

type Profile = {
  keywords: Set<string>;
  line: string[];
  block: Array<[string, string]>;
  quotes: string[];
  insensitive?: boolean;
  doubledQuotes?: boolean;
  markup?: boolean;
  rustLifetimes?: boolean;
};

const MAX_HIGHLIGHT_CHARS = 16 * 1024;
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_CHARS = 128 * 1024;
const MAX_CACHED_BLOCK_CHARS = 4 * 1024;
const profiles = new Map<string, Profile>();
const languageNames: string[] = [];

function add(names: string, words: string, options: Partial<Omit<Profile, "keywords">> = {}): void {
  languageNames.push(names.split(/\s+/)[0]);
  const profile: Profile = {
    keywords: new Set(words.split(/\s+/).filter(Boolean)),
    line: ["//"],
    block: [["/*", "*/"]],
    quotes: ['"', "'", "`"],
    ...options,
  };
  profile.line.sort((a, b) => b.length - a.length);
  profile.quotes.sort((a, b) => b.length - a.length);
  for (const name of names.split(/\s+/)) profiles.set(name, profile);
}

const control = "if else for while do break continue return switch case default try catch finally throw new class static public private protected import export in as true false null";
const js = `${control} const let var function async await yield typeof instanceof void delete this super extends from of with debugger`;
add("js javascript jsx mjs cjs", js);
add("ts typescript tsx mts cts", `${js} interface type enum implements declare namespace keyof readonly unknown never any number string boolean symbol bigint`);
add("py python pyw", "and as assert async await break class continue def del elif else except exec finally for from global if import in is lambda nonlocal not or pass raise return try while with yield False None True", { line: ["#"], block: [], quotes: ['"""', "'''", '"', "'"] });
add("rs rust", "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while", { quotes: ['"', "'"], rustLifetimes: true });
add("c h", `${control} auto char const double enum extern float int long register short signed sizeof static struct typedef union unsigned void volatile inline restrict bool _Bool _Atomic`);
add("cpp c++ cc cxx hpp hxx", `${control} asm auto bool char char8_t char16_t char32_t constexpr consteval constinit decltype double explicit export extern float friend inline int long mutable namespace operator private protected public register reinterpret_cast requires short signed sizeof static static_assert struct template this thread_local throw try typedef typeid typename union unsigned using virtual void volatile wchar_t`);
add("cs csharp", `${control} abstract as base bool byte checked decimal delegate double event explicit extern fixed foreach goto implicit int interface internal is lock long object operator out override params private protected public readonly ref sbyte sealed short sizeof stackalloc string uint ulong unchecked unsafe ushort using virtual volatile var`);
add("java", `${control} abstract assert boolean byte char double final float instanceof int long native package private protected public short synchronized this throws transient transient void volatile implements super`);
add("kt kotlin kts", `${control} as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while suspend inline data sealed companion open override internal lateinit noinline out reified tailrec vararg`);
add("swift", `${control} associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public static struct subscript typealias var weak unowned guard defer where repeat fallthrough`);
add("go golang", `${control} chan const defer fallthrough func go goto interface map package range select struct type var`);
add("sql", "all alter and any as asc begin between by case cast check column commit constraint create cross current_date current_time current_timestamp database default delete desc distinct drop else end except exists foreign from full grant group having in index inner insert intersect into is join key left like limit natural not null offset on or order outer primary procedure references revoke right rollback row rows schema select set table then to transaction trigger union unique update using values view when where with", { line: ["--"], block: [["/*", "*/"]], quotes: ["'", '"', "`"], insensitive: true, doubledQuotes: true });
add("html htm xml xhtml svg", "", { line: [], block: [["<!--", "-->"]], quotes: ['"', "'"], markup: true });
add("css", "important inherit initial unset revert revert-layer none auto block inline flex grid absolute relative fixed sticky transparent currentColor", { line: [], block: [["/*", "*/"]], quotes: ['"', "'"] });
add("scss sass", "@use @import @mixin @include @extend @function @return @if @else @for @each @while @media @supports @keyframes", { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] });
add("sh bash zsh shell", `${control} case esac elif fi function in select then time until do done export local readonly source alias cd echo eval exec exit read set shift test trap type ulimit umask unset`, { line: ["#"], block: [] });
add("ps1 powershell psm1 psd1", `${control} begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in param process return static switch throw trap try until using var while workflow`, { line: ["#"], block: [["<#", "#>"]], quotes: ['"', "'", '`"', "`'", '@"', "@'"] });
add("yaml yml", "true false yes no on off null", { line: ["#"], block: [], quotes: ['"', "'"] });
add("toml", "true false", { line: ["#"], block: [], quotes: ['"""', "'''", '"', "'"] });
add("json", "true false null", { line: [], block: [], quotes: ['"'] });
add("jsonc", "true false null", { line: ["//"], block: [["/*", "*/"]], quotes: ['"'] });
add("dockerfile docker", "add arg cmd copy entrypoint env expose from healthcheck label maintainer onbuild run shell stopsignal user volume workdir as", { line: ["#"], block: [], quotes: ['"', "'"], insensitive: true });
add("rb ruby", `${control} alias and begin BEGIN break case class def defined do else elsif end END ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield`, { line: ["#"], block: [["=begin", "=end"]], quotes: ['"', "'", "`"] });
add("php", `${control} abstract and array as break callable case catch class clone const continue declare default die do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list namespace new or print private protected public require require_once return static switch throw trait try unset use var while xor yield`, { line: ["//", "#"], block: [["/*", "*/"]], quotes: ['"', "'", "`"] });
add("lua", `${control} and break do else elseif end false for function goto if in local nil not or repeat return then true until while`, { line: ["--"], block: [["--[[", "]]" ]], quotes: ['"', "'", "[[", "[=["] });
add("pl perl", `${control} my our local state sub package use require print say strict warnings unless until elsif eq ne lt gt le ge and or not xor`, { line: ["#"], block: [], quotes: ['"', "'", "`"] });
add("r", "break else FALSE for function if in Inf NA NA_integer_ NA_real_ NA_complex_ NA_character_ NaN next NULL repeat return TRUE while", { line: ["#"], block: [], quotes: ['"', "'", "`"] });
add("dart", `${control} abstract as assert async await break case catch class const continue covariant default deferred do dynamic else enum export extends extension external factory false final finally for Function get hide if implements import in interface is late library mixin new null on operator part rethrow return set show static super switch sync this throw true try typedef var void while with yield`);
add("scala sc", `${control} abstract case catch class def do else extends false final finally for forSome if implicit import lazy match new object override package private protected return sealed super this throw trait try true type val var while with yield`);
add("ex exs elixir", `${control} after alias and case catch cond def defdelegate defexception defimpl defmacro defmodule defp defprotocol do else end false fn for if import in nil not or quote raise receive require rescue true try unless unquote use when with` , { line: ["#"], block: [], quotes: ['"', "'", "~r/", "~s/"] });
add("hs haskell lhs", "as case class data default deriving do else foreign if import in infix infixl infixr instance let module newtype of then type where", { line: ["--"], block: [["{-", "-}"]], quotes: ['"', "'"] });
add("fs fsharp fsx", `${control} abstract and as assert asr base begin class default delegate do done downcast downto elif end exception extern false finally fixed for fun function global if in inherit inline interface internal lazy let match member module mutable namespace new not null of open or override private public rec return sig static struct then to true try type upcast use val void when while with yield`, { line: ["//"], block: [["(*", "*)"]], quotes: ['"', "'"] });
add("clj clojure cljs edn", "def defn defmacro fn if if-let do let loop recur quote var when when-not nil true false", { line: [";"], block: [], quotes: ['"'] });
add("erl erlang", "after and andalso band begin bnot bor bsl bsr bxor case catch cond div end fun if let not of or orelse query receive rem try when xor", { line: ["%"], block: [], quotes: ['"', "'"] });
add("groovy", `${control} as assert def in trait var`);
add("sol solidity", `${control} address anonymous assembly bool constant constructor contract emit event external fallback indexed interface payable pragma private pure public returns revert selfdestruct storage string view`);
add("proto protobuf proto3", "bool bytes double enum extend extensions fixed32 fixed64 float group import int32 int64 map message oneof option optional package public repeated required reserved returns rpc service sfixed32 sfixed64 sint32 sint64 string stream uint32 uint64", { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] });
add("gql graphql", "boolean directive enum extend false float implements input int interface mutation null on query repeatable scalar schema subscription true type union upload implements", { line: ["#"], block: [], quotes: ['"""', '"', "'"] });
add("nginx", "accept_mutex access_log alias allow autoindex break client_max_body_size client_body_timeout deny error_log events expires fastcgi_pass gzip http if include index keepalive_timeout listen location log_format map proxy_pass return root server server_name set ssl upstream user worker_connections worker_processes", { line: ["#"], block: [], quotes: ['"', "'"] });
add("mk make makefile", "call define else endef endif ifdef ifeq ifndef ifneq include override sinclude undefine vpath", { line: ["#"], block: [], quotes: ['"', "'"] });
add("ini cfg conf env editorconfig gitignore gitattributes", "false no off on true yes", { line: ["#", ";"], block: [], quotes: ['"', "'"] });
add("m objc objective-c", `${control} auto BOOL bool break case char const continue default do double else enum extern float for goto id if implementation import in inline int interface long nil nonnull nonatomic nullable null_resettable nullable oneway out package protocol property protected public readwrite readonly register restrict return self SEL short signed sizeof static struct super switch typedef typeof union unsigned void volatile while`);
add("pas pascal", "and array begin case const constructor destructor div do downto else end file for function goto if implementation in inherited interface label mod nil not object of or packed procedure program record repeat set shl shr then to type unit until uses var while with", { insensitive: true, quotes: ["'", '"'] });
add("vb vbnet", "addhandler and as boolean byref byte byval call case catch class const continue decimal delegate dim do double each else elseif end enum event exit finally for function get goto handles if implements imports in integer interface is let long module namespace new next not nothing object on optional or overloads overrides partial private property protected public raiseevent readonly redim return select set shared short static string structure sub then throw to try typeof until using when while with writeonly", { insensitive: true, line: ["'"], block: [], quotes: ['"'] });
add("md markdown mdx", "", { line: [], block: [], quotes: ['`', '"', "'"] });

/** One canonical name per lexer family; aliases remain accepted at the boundary. */
export const CODE_LANGUAGES: readonly string[] = Object.freeze(languageNames);

const fallback: Profile = {
  keywords: new Set(`${js} struct enum impl fn pub use mod crate trait mut ref def elif lambda pass None True False true false null undefined self this`.split(/\s+/)),
  line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'", "`"],
};

const cache = new Map<string, { tokens: CodeToken[]; chars: number }>();
let cachedChars = 0;
const numberAt = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)/y;
const identifierAt = /[A-Za-z_$][\w$]*/y;

function normalizeLanguage(lang?: string): string {
  return (lang ?? "").trim().toLowerCase().replace(/^language-/, "").replace(/^\.+/, "");
}

function tokenize(code: string, profile: Profile): CodeToken[] {
  const out: CodeToken[] = [];
  let i = 0;
  let plainStart = 0;
  const emit = (kind: CodeTokenKind, end: number) => {
    if (i > plainStart) out.push({ kind: "plain", text: code.slice(plainStart, i) });
    if (end > i) out.push({ kind, text: code.slice(i, end) });
    i = end;
    plainStart = end;
  };
  const findLongest = (items: string[], at: number): string | undefined => items.find((value) => code.startsWith(value, at));

  while (i < code.length) {
    let marker: string | undefined;
    let endMarker: string | undefined;
    for (const [start, end] of profile.block) {
      if (code.startsWith(start, i) && (!marker || start.length > marker.length)) { marker = start; endMarker = end; }
    }
    if (marker && endMarker) {
      const close = code.indexOf(endMarker, i + marker.length);
      emit("cmt", close < 0 ? code.length : close + endMarker.length);
      continue;
    }
    marker = findLongest(profile.line, i);
    if (marker) {
      let end = code.indexOf("\n", i + marker.length);
      if (end < 0) end = code.length;
      emit("cmt", end);
      continue;
    }
    if (profile.markup && code[i] === "<") {
      const tag = /^<\/?[A-Za-z][\w:.-]*/.exec(code.slice(i));
      if (tag) { emit("kw", i + tag[0].length); continue; }
    }
    if (code[i] === "@") {
      identifierAt.lastIndex = i + 1;
      const atWord = identifierAt.exec(code);
      if (atWord) {
        const word = `@${atWord[0]}`;
        if (profile.keywords.has(profile.insensitive ? word.toLowerCase() : word)) {
          emit("kw", i + word.length);
          continue;
        }
      }
    }
    const quote = findLongest(profile.quotes, i);
    if (quote) {
      if (quote === "'" && profile.rustLifetimes) {
        const lifetime = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(code.slice(i));
        if (lifetime && code[i + lifetime[0].length] !== "'") {
          emit("punct", i + 1);
          continue;
        }
      }
      const closeQuote = quote === "[[" ? "]]" : quote === "[=[" ? "]=]" : quote === '@"' ? '"@' : quote === "@'" ? "'@" : (quote === "~r/" || quote === "~s/") ? "/" : quote;
      const multiline = quote.length > 1 || quote === "`";
      let end = i + quote.length;
      while (end < code.length) {
        if (code[end] === "\\") { end += Math.min(2, code.length - end); continue; }
        if (code.startsWith(closeQuote, end)) {
          if (profile.doubledQuotes && code.startsWith(closeQuote, end + closeQuote.length)) { end += closeQuote.length * 2; continue; }
          end += closeQuote.length;
          break;
        }
        if (!multiline && (code[end] === "\n" || code[end] === "\r")) break;
        end++;
      }
      let next = end;
      while (/\s/.test(code[next] ?? "")) next++;
      emit(code[next] === ":" && quote === '"' ? "attr" : "str", end);
      continue;
    }
    numberAt.lastIndex = i;
    const number = numberAt.exec(code);
    if (number) { emit("num", i + number[0].length); continue; }
    identifierAt.lastIndex = i;
    if (profile.markup) {
      const attr = /^[A-Za-z_:][\w:.-]*(?=\s*=)/.exec(code.slice(i));
      if (attr) { emit("attr", i + attr[0].length); continue; }
    }
    const identifier = identifierAt.exec(code);
    if (identifier) {
      const word = identifier[0];
      const lookup = profile.insensitive ? word.toLowerCase() : word;
      if (profile.keywords.has(lookup)) { emit("kw", i + word.length); continue; }
      let next = i + word.length;
      while (/\s/.test(code[next] ?? "")) next++;
      if (code[next] === "(") { emit("fn", i + word.length); continue; }
      if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) { emit("type", i + word.length); continue; }
      i += word.length;
      continue;
    }
    const op = /^[+\-*/%=!<>|&^~?:]+/.exec(code.slice(i));
    if (op) { emit("op", i + op[0].length); continue; }
    if ("{}()[],.;".includes(code[i])) { emit("punct", i + 1); continue; }
    i++;
  }
  if (plainStart < code.length) out.push({ kind: "plain", text: code.slice(plainStart) });
  return out;
}

/** Heuristic, dependency-free code tokenization for common fenced-code languages. */
export function tokenizeCodeBlock(code: string, lang?: string): readonly CodeToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_CHARS) return [{ kind: "plain", text: code }];
  const normalized = normalizeLanguage(lang);
  const profile = profiles.get(normalized) ?? fallback;
  const key = `${normalized}\0${code}`;
  if (code.length <= MAX_CACHED_BLOCK_CHARS) {
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return hit.tokens; }
  }
  const tokens = tokenize(code, profile);
  if (code.length <= MAX_CACHED_BLOCK_CHARS) {
    cache.set(key, { tokens, chars: code.length });
    cachedChars += code.length;
    while (cache.size > MAX_CACHE_ENTRIES || cachedChars > MAX_CACHE_CHARS) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cachedChars -= cache.get(oldest)?.chars ?? 0;
      cache.delete(oldest);
    }
  }
  return tokens;
}
