/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import contextMenuSource from "../ContextMenu.svelte?raw";
import settingsModalSource from "../SettingsModal.svelte?raw";
import dialogListSource from "../../views/DialogList.svelte?raw";
import mainSource from "../../views/Main.svelte?raw";
import { componentCss, declaration, mediaBlock, ruleBody } from "../test-setup/styleCheck";

const appCss = readFileSync(fileURLToPath(new URL("../../app.css", import.meta.url)), "utf8");
const menuCss = componentCss(contextMenuSource);
const settingsCss = componentCss(settingsModalSource);
const dialogListCss = componentCss(dialogListSource);
const mainCss = componentCss(mainSource);

describe("W06 motion timing & feedback targets", () => {
  it("contains zero `transition: all` declarations across core UI stylesheets", () => {
    for (const [name, css] of [
      ["app.css", appCss],
      ["ContextMenu.svelte", menuCss],
      ["SettingsModal.svelte", settingsCss],
      ["DialogList.svelte", dialogListCss],
      ["Main.svelte", mainCss],
    ] as const) {
      expect(css, name).not.toMatch(/transition\s*:\s*all\b/i);
    }
  });

  it("keeps DialogList row hover/select at 90–140ms and folder indicator/icon at 160–200ms with reduced-motion opt-out", () => {
    const dialogTransition = declaration(ruleBody(dialogListCss, ".dialog"), "transition") ?? "";
    expect(dialogTransition).toContain("background-color calc(120ms * var(--anim-speed-scale, 1)) var(--ease-ui)");

    const pillTransition = declaration(ruleBody(dialogListCss, ".folder-pill"), "transition") ?? "";
    expect(pillTransition).toContain("calc(180ms * var(--anim-speed-scale, 1))");

    const icoTransition = declaration(ruleBody(dialogListCss, ".tab-ico"), "transition") ?? "";
    expect(icoTransition).toContain("calc(180ms * var(--anim-speed-scale, 1))");

    expect(dialogListCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.dialog,[\s\S]*\.archive,[\s\S]*\.folder-pill,[\s\S]*\.tab-ico\s*\{\s*transition:\s*none;/);
    expect(dialogListSource).toContain('behavior: isUiMotionAllowed() ? "smooth" : "instant"');
  });

  it("keeps ContextMenu entrance <= 100ms without blocking exit/first click", () => {
    const anim = declaration(ruleBody(menuCss, ".menu.glass-wrap.placed"), "animation") ?? "";
    expect(anim).toContain("menu-pop calc(95ms * var(--anim-speed-scale, 1))");
    expect(menuCss).toMatch(/@keyframes menu-pop\s*\{\s*from\s*\{\s*transform:\s*scale\(0\.98\);/);
  });

  it("keeps SettingsModal entrance at 0.98->1 / 200ms, prevents scrollbar jump, tightens category shift to 4px / 120ms, and scopes collapse to 180/150ms", () => {
    expect(declaration(ruleBody(settingsCss, ".settings-hub"), "animation")).toContain(
      "settings-hub-in calc(200ms * var(--anim-speed-scale, 1))",
    );
    expect(settingsCss).toMatch(/@keyframes settings-hub-in\s*\{[\s\S]*?scale\(0\.98\)/);
    expect(declaration(ruleBody(settingsCss, ".hub-stage"), "scrollbar-gutter")).toBe("stable");

    expect(declaration(ruleBody(settingsCss, ".stage-panel.entering"), "animation")).toContain(
      "stage-enter-y calc(120ms * var(--anim-speed-scale, 1))",
    );
    expect(settingsCss).toMatch(/@keyframes stage-enter-y\s*\{[\s\S]*?translate3d\(0,\s*calc\(var\(--dir,\s*1\)\s*\*\s*4px\),\s*0\)/);
    expect(settingsCss).toMatch(/@keyframes stage-enter-x\s*\{[\s\S]*?translate3d\(calc\(var\(--dir,\s*1\)\s*\*\s*4px\),\s*0,\s*0\)/);

    const collapse = declaration(ruleBody(settingsCss, ".smooth-collapse"), "transition") ?? "";
    expect(collapse).toContain("grid-template-rows calc(180ms * var(--anim-speed-scale, 1))");
    expect(collapse).toContain("opacity calc(150ms * var(--anim-speed-scale, 1))");

    expect(settingsModalSource).toContain("if (seq !== tabSwitchSeq) return;");
    expect(settingsModalSource).toContain("if (isUiMotionAllowed()) enteringTab = true;");
  });

  it("keeps shared switch/radio/control transitions aligned to W06 timings and keeps drag grid static", () => {
    const sw = declaration(ruleBody(appCss, ".os-switch"), "transition") ?? "";
    expect(sw).toContain("background-color calc(160ms * var(--anim-speed-scale, 1)) var(--ease-ui)");
    expect(declaration(ruleBody(appCss, ".os-switch::after"), "transition")).toContain(
      "calc(180ms * var(--anim-speed-scale, 1))",
    );
    expect(declaration(ruleBody(appCss, ".os-radio::after"), "transition")).toContain(
      "calc(180ms * var(--anim-speed-scale, 1))",
    );
    expect(declaration(ruleBody(appCss, ".sheet-close-btn"), "transition")).toContain("var(--dur-ui)");
    expect(declaration(ruleBody(appCss, ".os-select"), "transition")).toContain("var(--dur-ui)");
    expect(declaration(ruleBody(mainCss, ".layout.resizing"), "transition")).toBe("none");

    const reduced = mediaBlock(appCss, "(prefers-reduced-motion: reduce)");
    expect(reduced).toBeTruthy();
  });
});
