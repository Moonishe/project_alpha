/// <reference types="node" />
// Source-level, like reducedMotion.test.ts: happy-dom does not inject scoped
// CSS, so the shipped <style> block is the only honest place to check which
// box paints the chat wallpaper.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import chatSource from "../Chat.svelte?raw";
import { componentCss, declaration, ruleBody, themeTokens } from "../../lib/test-setup/styleCheck";

// vitest stubs CSS imports, so the theme tokens come straight from the file.
const appCss = readFileSync(fileURLToPath(new URL("../../app.css", import.meta.url)), "utf8");
const css = componentCss(chatSource);

/**
 * Wave A #4: the pinned bar and the chat search bar shrink `.scroll-area`
 * (flex: none siblings before flex: 1). With --chat-bg painted there, the
 * pattern's origin and the gradient extents moved on every show/hide, so the
 * wallpaper jumped. .chat is window-sized (height: 100%) and never resizes.
 */
describe("chat background layer", () => {
  it("paints --chat-bg on the window-sized .chat box", () => {
    expect(declaration(ruleBody(css, ".chat"), "background")).toBe("var(--chat-bg)");
  });

  it("does not paint it on the resizable .scroll-area", () => {
    // ruleBody throws only when the RULE is missing; the rule stays, so the
    // declaration lookup is what says "no background here".
    expect(declaration(ruleBody(css, ".scroll-area"), "background")).toBeNull();
  });

  it("still resolves --chat-bg in both themes (themeSurfaces is untouched)", () => {
    // No hex value was introduced by the move: the same token, one layer up.
    for (const theme of ["light", "dark"] as const) {
      expect(themeTokens(appCss, theme).get("chat-bg")).toBeTruthy();
    }
  });
});