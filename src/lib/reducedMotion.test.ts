import { describe, expect, it } from "vitest";
import progressSource from "./Progress.svelte?raw";
import voiceSource from "./VoiceRecorder.svelte?raw";
import { componentCss, declaration, mediaBlock, ruleBody } from "./test-setup/styleCheck";

/**
 * F12: the loading ring spins and the recorder's dot blinks forever. Under
 * prefers-reduced-motion both must stop. happy-dom does not inject scoped
 * CSS, so the media query is verified against the shipped <style> block —
 * the same source-level approach themeSurfaces uses for contrast. The
 * recorder's JS-driven mic pulse is covered behaviorally in
 * voiceRecorder.dom.test.ts (an inline transform bypasses CSS guards).
 */
const CASES = [
  {
    name: "Progress",
    css: componentCss(progressSource),
    rules: [
      ["svg.spin", "animation"],
      [".bar", "transition"],
    ],
  },
  {
    name: "VoiceRecorder",
    css: componentCss(voiceSource),
    rules: [
      [".dot", "animation"],
      [".mic", "transition"],
    ],
  },
];

describe.each(CASES)("$name under prefers-reduced-motion", ({ css, rules }) => {
  it("turns off its animations and transitions", () => {
    const block = mediaBlock(css, "(prefers-reduced-motion: reduce)");
    for (const [selector, property] of rules) {
      expect(declaration(ruleBody(block, selector), property)).toBe("none");
    }
  });
});
