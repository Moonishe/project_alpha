import { describe, expect, it } from "vitest";
import { composerMarkdownRuns } from "./composerMarkdown";

describe("composer Markdown decorations", () => {
  it("preserves source text, whitespace, emoji and every delimiter", () => {
    const source = "**жирный** __курсив__ ++линия++ ~~нет~~ `код` ||секрет||\n> цитата\n[ссылка](https://example.org) $x^2$\n🌍\tё\n";
    const runs = composerMarkdownRuns(source);
    expect(runs.map(run => run.text).join("")).toBe(source);
    expect(runs.filter(run => run.kind !== "plain").map(run => run.kind)).toEqual(["bold", "italic", "underline", "strike", "code", "spoiler", "quote", "link", "math"]);
  });
  it("keeps HTML and incomplete markup literal and ignores escaped delimiters", () => {
    const source = "<img src=x onerror=alert(1)> \\**literal\\** [unfinished]( `$test **";
    const runs = composerMarkdownRuns(source);
    expect(runs.map(run => run.text).join("")).toBe(source);
    expect(runs.some(run => run.kind === "link" || run.kind === "math")).toBe(false);
  });
  it("does not let a bracketed note consume a later link and closes code after a backslash", () => {
    const source = "[note] see [link](https://example.org) `C:\\` then **bold**";
    const runs = composerMarkdownRuns(source);
    expect(runs.map(run => run.text).join("")).toBe(source);
    expect(runs.find(run => run.kind === "link")?.text).toBe("[link](https://example.org)");
    expect(runs.find(run => run.kind === "code")?.text).toBe("`C:\\`");
    expect(runs.some(run => run.kind === "bold")).toBe(true);
  });
  it("does not reinterpret markup inside a code span or fenced block", () => {
    const source = "`**a**`\n```\n||literal||\n```";
    expect(composerMarkdownRuns(source).filter(run => run.kind !== "plain")).toEqual([
      { text: "`**a**`", kind: "code" }, { text: "```\n||literal||\n```", kind: "code" },
    ]);
  });
  it("keeps large pasted drafts editable with a bounded preview", () => {
    const source = "[".repeat(32769);
    expect(composerMarkdownRuns(source)).toEqual([{ text: source, kind: "plain" }]);
    const underLimit = "[".repeat(32760) + " **x**";
    expect(composerMarkdownRuns(underLimit).map(run => run.text).join("")).toBe(underLimit);
  });
});
