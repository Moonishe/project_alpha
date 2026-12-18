import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineBotSuggestions, parseInlineBotQuery, rememberInlineBot } from "../inlineBotQuery";
beforeEach(() => { const values = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), clear: () => values.clear() }); });
afterEach(() => vi.unstubAllGlobals());
describe("inline bot query privacy", () => {
  it("recognizes a leading bot only, preserving query whitespace and normalizing its username", () => {
    expect(parseInlineBotQuery("@GIF cat\n dog")).toEqual({ username: "gif", query: "cat\n dog" });
    expect(parseInlineBotQuery("@gif ")).toEqual({ username: "gif", query: "" });
    expect(parseInlineBotQuery("@g")).toEqual({ username: "g", query: null });
    for (const text of ["hi @gif cat", " @gif cat", "@a cat", "@bot-name cat", "@бот cat"]) expect(parseInlineBotQuery(text)).toBeNull();
  });
  it("keeps recent bots account scoped and tolerates corrupt optional storage", () => {
    rememberInlineBot("111", "my_bot"); expect(inlineBotSuggestions("111", "my")).toEqual(["my_bot"]);
    expect(inlineBotSuggestions("222", "my")).toEqual([]);
    localStorage.setItem("alpha.inline-bots.222", "bad json"); expect(inlineBotSuggestions("222", "g")).toEqual(["gif"]);
    localStorage.setItem("alpha.inline-bots.222", '["../bad",1,"safe_bot"]'); expect(inlineBotSuggestions("222", "")).toContain("safe_bot");
    expect(inlineBotSuggestions("222", "")).not.toContain("../bad");
  });
});
