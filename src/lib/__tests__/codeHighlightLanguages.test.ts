import { describe, expect, it } from "vitest";
import { tokenizeCodeBlock } from "../codeHighlight";

const cases: Array<[string, string]> = [
  ["javascript", "const"], ["typescript", "interface"], ["python", "def"],
  ["rust", "impl"], ["c", "typedef"], ["cpp", "constexpr"],
  ["csharp", "delegate"], ["java", "synchronized"], ["kotlin", "fun"],
  ["swift", "guard"], ["go", "defer"], ["sql", "SELECT"],
  ["html", "<article"], ["css", "inherit"], ["scss", "@mixin"],
  ["bash", "esac"], ["powershell", "param"], ["yaml", "null"],
  ["toml", "true"], ["json", "false"], ["dockerfile", "FROM"],
  ["ruby", "unless"], ["php", "require_once"], ["lua", "local"],
  ["perl", "sub"], ["r", "NULL"], ["dart", "mixin"],
  ["scala", "sealed"], ["elixir", "defmodule"], ["haskell", "deriving"],
  ["fsharp", "member"], ["clojure", "defn"], ["erlang", "receive"],
  ["groovy", "trait"], ["solidity", "contract"], ["protobuf", "message"],
  ["graphql", "query"], ["nginx", "proxy_pass"], ["makefile", "ifdef"],
  ["ini", "yes"], ["objective-c", "nonatomic"], ["pascal", "BEGIN"],
  ["vbnet", "DIM"],
];

function hasToken(code: string, lang: string, kind: string, text: string): boolean {
  return tokenizeCodeBlock(code, lang).some((token) => token.kind === kind && token.text === text);
}

describe("codeHighlight language profiles", () => {
  it.each(cases)("recognizes %s keywords", (lang, keyword) => {
    const tokens = tokenizeCodeBlock(keyword, lang);
    expect(tokens.some((token) => token.kind === "kw")).toBe(true);
    expect(tokens.map((token) => token.text).join("")).toBe(keyword);
  });

  it.each([
    [".TSX", "interface"], ["language-python", "def"], [" C++ ", "constexpr"],
    ["cs", "delegate"], ["fsx", "member"], ["xml", "<node"],
  ])("normalizes language alias %s", (lang, code) => {
    expect(tokenizeCodeBlock(code, lang)).toEqual(tokenizeCodeBlock(code, ({ ".TSX": "typescript", "language-python": "py", " C++ ": "cpp", cs: "csharp", fsx: "fsharp", xml: "html" } as Record<string, string>)[lang]));
    expect(tokenizeCodeBlock(code, lang).some((token) => token.kind === "kw")).toBe(true);
  });

  it("keeps keywords specific to the selected language", () => {
    expect(hasToken("select", "sql", "kw", "select")).toBe(true);
    expect(hasToken("select", "javascript", "kw", "select")).toBe(false);
    expect(hasToken("def", "python", "kw", "def")).toBe(true);
    expect(hasToken("def", "json", "kw", "def")).toBe(false);
    expect(hasToken("return-value", "javascript", "kw", "return")).toBe(true);
  });

  it("closes Elixir sigil strings at their delimiter and preserves Rust lifetimes", () => {
    const elixir = "~r/foo\\/bar/ + after";
    const elixirTokens = tokenizeCodeBlock(elixir, "elixir");
    expect(elixirTokens.map((token) => token.text).join("")).toBe(elixir);
    expect(elixirTokens[0]).toEqual({ kind: "str", text: "~r/foo\\/bar/" });
    expect(elixirTokens.some((token) => token.kind === "kw" && token.text === "after")).toBe(true);

    const rust = "fn borrow<'a>(value: &'a str) -> &'a str { value }";
    const rustTokens = tokenizeCodeBlock(rust, "rust");
    expect(rustTokens.map((token) => token.text).join("")).toBe(rust);
    expect(rustTokens.filter((token) => token.kind === "str").map((token) => token.text).join("")).not.toContain("'a");
  });

  it("recognizes protobuf uint64 without consuming a trailing backtick", () => {
    expect(tokenizeCodeBlock("uint64`", "protobuf")).toEqual([
      { kind: "kw", text: "uint64" }, { kind: "plain", text: "`" },
    ]);
  });

  it("distinguishes attributes, types, operators and punctuation while retaining source", () => {
    const source = 'const node: Widget = {"key": 2};';
    const tokens = tokenizeCodeBlock(source, "ts");
    expect(tokens.map((token) => token.text).join("")).toBe(source);
    expect(tokens).toContainEqual({ kind: "type", text: "Widget" });
    expect(tokens).toContainEqual({ kind: "attr", text: '"key"' });
    expect(tokens).toContainEqual({ kind: "op", text: "=" });
    expect(tokens).toContainEqual({ kind: "punct", text: "{" });
    expect(tokenizeCodeBlock('<div data-value="x">', "html")).toContainEqual({ kind: "attr", text: "data-value" });
  });

  it.each([
    ["python", "# comment"], ["sql", "-- comment"], ["lua", "--[[ comment ]]"],
    ["html", "<!-- comment -->"], ["fsharp", "(* comment *)"],
    ["haskell", "{- comment -}"], ["clojure", "; comment"],
    ["erlang", "% comment"], ["powershell", "<# comment #>"],
  ])("recognizes %s comments", (lang, code) => {
    expect(tokenizeCodeBlock(code, lang)).toEqual([{ kind: "cmt", text: code }]);
  });

  it("does not treat hash colors, private fields, JSON or unknown-language text as comments", () => {
    for (const [code, lang] of [["color: #ff00aa", "css"], ["class A { #x = 1 }", "js"], ["# text // text", "json"], ["# text", "unknown"]]) {
      expect(tokenizeCodeBlock(code, lang).some((token) => token.kind === "cmt")).toBe(false);
    }
  });

  it.each([
    ["python", '"""a\n# string\nb"""'], ["toml", "'''a\n# string\nb'''"],
    ["sql", "'it''s -- a string'"], ["lua", "[=[a\n-- string\nb]=]"],
    ["javascript", '`a\n// string\nb`'],
  ])("keeps multiline or escaped %s strings intact", (lang, code) => {
    expect(tokenizeCodeBlock(code, lang)).toEqual([{ kind: "str", text: code }]);
  });

  it("preserves Unicode, CRLF and escaping exactly", () => {
    const source = 'const привет = "🙂\\\"#";\r\n/* 猫 */ fn(0xff, 1.2e-3)\r\n';
    const tokens = tokenizeCodeBlock(source, "js");
    expect(tokens.map((token) => token.text).join("")).toBe(source);
    expect(tokens.filter((token) => token.kind === "num").map((token) => token.text)).toEqual(["0xff", "1.2e-3"]);
    expect(hasToken(source, "js", "fn", "fn")).toBe(true);
  });

  it("handles incomplete comments and strings without losing text", () => {
    for (const code of ['"unfinished\r\nconst x = 1', "/* ".repeat(5461)]) {
      const tokens = tokenizeCodeBlock(code, "js");
      expect(tokens.map((token) => token.text).join("")).toBe(code);
      expect(tokens.length).toBeGreaterThan(0);
    }
  });

  it("bypasses very large inputs and handles empty blocks", () => {
    expect(tokenizeCodeBlock("", "python")).toEqual([]);
    const source = "x".repeat(16 * 1024 + 1);
    expect(tokenizeCodeBlock(source, "python")).toEqual([{ kind: "plain", text: source }]);
  });

  it("reuses immutable cached results and keeps languages isolated", () => {
    const first = tokenizeCodeBlock("def", "python");
    const second = tokenizeCodeBlock("def", "python");
    expect(second).toBe(first);
    expect(tokenizeCodeBlock("def", "json")).toEqual([{ kind: "plain", text: "def" }]);
    for (let n = 0; n < 300; n++) tokenizeCodeBlock(`const value${n} = ${n}`, "js");
    expect(tokenizeCodeBlock("def", "python")).toEqual([{ kind: "kw", text: "def" }]);
  });
});
