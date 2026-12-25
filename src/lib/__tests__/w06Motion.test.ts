/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import contextMenuSource from "../ContextMenu.svelte?raw";
import quickChatsDockSource from "../QuickChatsDock.svelte?raw";
import settingsModalSource from "../SettingsModal.svelte?raw";
import welcomeIntroSource from "../WelcomeIntro.svelte?raw";
import dialogListSource from "../../views/DialogList.svelte?raw";
import mainSource from "../../views/Main.svelte?raw";
import chatSource from "../../views/Chat.svelte?raw";
import { componentCss, declaration, mediaBlock, ruleBody } from "../test-setup/styleCheck";

const appCss = readFileSync(fileURLToPath(new URL("../../app.css", import.meta.url)), "utf8");
const menuCss = componentCss(contextMenuSource);
const quickChatsDockCss = componentCss(quickChatsDockSource);
const settingsCss = componentCss(settingsModalSource);
const welcomeIntroCss = componentCss(welcomeIntroSource);
const dialogListCss = componentCss(dialogListSource);
const mainCss = componentCss(mainSource);
const chatCss = componentCss(chatSource);

function mediaBlocks(css: string, condition: string): string[] {
  const escaped = condition.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`@media\\s*${escaped}\\s*\\{`, "g");
  const blocks: string[] = [];
  for (const match of css.matchAll(header)) {
    let depth = 1;
    let i = match.index! + match[0].length;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
      i += 1;
    }
    if (depth === 0) blocks.push(css.slice(match.index!, i));
  }
  return blocks;
}

describe("W06 motion timing & feedback targets", () => {
  it("removes glass blur in eco and reduced-transparency modes and uses system colors in forced-colors", () => {
    const dockEco = ruleBody(quickChatsDockCss, ':global(:root[data-eco="true"]) .quick-chats-dock');
    expect(dockEco).toContain("backdrop-filter: none");
    const dockTransparency = mediaBlock(quickChatsDockCss, "(prefers-reduced-transparency: reduce)");
    expect(dockTransparency).toMatch(/\.quick-chats-dock\s*\{[^}]*backdrop-filter:\s*none/s);
    const dockForcedColors = mediaBlock(quickChatsDockCss, "(forced-colors: active)");
    expect(dockForcedColors).toContain("background: Canvas");
    expect(dockForcedColors).toContain("border-color: CanvasText");
    expect(dockForcedColors).toContain("color: ButtonText");

    const welcomeEco = ruleBody(welcomeIntroCss, ':global(:root[data-eco="true"]) .welcome-capsule-bg');
    expect(welcomeEco).toContain("backdrop-filter: none");
    const welcomeTransparency = mediaBlock(welcomeIntroCss, "(prefers-reduced-transparency: reduce)");
    expect(welcomeTransparency).toMatch(/\.welcome-capsule-bg\s*\{[^}]*backdrop-filter:\s*none/s);
    const welcomeForcedColors = mediaBlock(welcomeIntroCss, "(forced-colors: active)");
    expect(welcomeForcedColors).toContain("background: Canvas");
    expect(welcomeForcedColors).toContain("border-color: CanvasText");
  });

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
    expect(settingsModalSource).toContain("void stagePanel?.offsetWidth;");
    expect(settingsModalSource).toContain("if (isUiMotionAllowed()) enteringTab = true;");
  });

  it("keeps message selection calm when many row controls mount together", () => {
    const rowCheck = ruleBody(chatCss, ".row-check");
    expect(rowCheck).toContain("animation: row-check-fade-in calc(120ms * var(--anim-speed-scale, 1)) ease-out both");
    expect(rowCheck).toContain("background-color calc(150ms * var(--anim-speed-scale, 1))");
    expect(rowCheck).not.toContain("transform:");
    expect(declaration(ruleBody(chatCss, ".row-check:hover"), "transform")).toBeNull();
    expect(declaration(ruleBody(chatCss, ".row-check.on"), "transform")).toBeNull();
    expect(declaration(ruleBody(chatCss, ".row-check.on"), "animation")).toBeNull();
    expect(chatCss).not.toContain("@keyframes row-check-in");
    expect(chatCss).not.toContain("@keyframes check-pop");
    expect(chatCss).toMatch(/@keyframes row-check-fade-in\s*\{[\s\S]*?opacity:\s*0[\s\S]*?opacity:\s*1/);
  });

  it("keeps chat jump/reaction badges restrained and uses opacity-only reduced motion", () => {
    const orb = ruleBody(chatCss, ".to-bottom");
    const reactions = ruleBody(chatCss, ".to-reactions");
    const chevron = ruleBody(chatCss, ".orb-chevron");
    const badge = ruleBody(chatCss, ".badge");
    expect(orb).toContain("animation: orb-pop-in 160ms cubic-bezier(0.16, 1, 0.3, 1) backwards");
    expect(reactions).toContain("animation: orb-pop-in 160ms cubic-bezier(0.16, 1, 0.3, 1) backwards");
    expect(chevron).toContain("transition: transform 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1))");
    expect(badge).toContain("animation: badge-pop 120ms ease-out both");
    expect(chatCss).toMatch(/@keyframes orb-pop-in\s*\{[\s\S]*?translateY\(5px\) scale\(0\.95\)[\s\S]*?opacity:\s*1[\s\S]*?transform:\s*none/);
    expect(chatCss).toMatch(/@keyframes badge-pop\s*\{\s*from\s*\{\s*opacity:\s*0;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*\}\s*\}/);

    const reduced = mediaBlocks(chatCss, "(prefers-reduced-motion: reduce)");
    expect(reduced.some((block) => /\.to-bottom,\s*\.to-reactions,\s*\.badge\s*\{\s*animation:\s*motion-fade-in 110ms ease-out both !important;/.test(block))).toBe(true);
    expect(chatCss).toMatch(/@keyframes motion-fade-in\s*\{\s*from\s*\{\s*opacity:\s*0;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*\}\s*\}/);
  });

  it("keeps default release easing non-bouncy and jelly opt-in", () => {
    expect(declaration(ruleBody(appCss, ":root"), "--ease-release")).toBe("var(--ease-out-expo)");
    expect(declaration(ruleBody(appCss, ':root[data-press-style="jelly"]'), "--ease-release")).toBe(
      "cubic-bezier(0.34, 1.36, 0.64, 1)",
    );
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

    const backdropClasses = [
      ".ss-backdrop",
      ".aa-backdrop",
      ".sq-backdrop",
      ".dl-backdrop",
      ".local-pdf-backdrop",
      ".round-report-backdrop",
      ".spam-confirm-backdrop",
      ".hidden-pin-backdrop",
      ".qs-fallback-backdrop",
      ".whats-new-err-backdrop",
      ".confirm-backdrop",
    ];
    const backdropAnimMatch = appCss.match(/:where\([^)]*\.modal-backdrop[^)]*\)\s*\{\s*animation:\s*ui-backdrop-in/);
    expect(backdropAnimMatch).toBeTruthy();
    const ecoOptOutMatch = appCss.match(/:root:is\(\[data-reduced-motion="true"\],\s*\[data-eco="true"\],\s*\[data-bg-idle="true"\]\)\s*:where\(([\s\S]*?)\)\s*\{/);
    expect(ecoOptOutMatch).toBeTruthy();
    const reduced = mediaBlock(appCss, "(prefers-reduced-motion: reduce)");
    expect(reduced).toBeTruthy();
    for (const cls of backdropClasses) {
      expect(backdropAnimMatch![0], `${cls} in ui-backdrop-in`).toContain(cls);
      expect(ecoOptOutMatch![1], `${cls} in eco/bg-idle opt-out`).toContain(cls);
      expect(appCss.slice(appCss.indexOf("@media (prefers-reduced-motion: reduce)", appCss.indexOf("ui-backdrop-in"))), `${cls} in prefers-reduced-motion opt-out`).toContain(cls);
    }

    for (const rel of [
      "../ArchiveUndo.svelte",
      "../LinkPreviewBar.svelte",
      "../InlineBotOverlay.svelte",
      "../ComposerSelectionMenu.svelte",
      "../EphemeralChatOverlay.svelte",
      "../QuickChatsDock.svelte",
      "../ForumSidebar.svelte",
    ]) {
      const css = componentCss(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));
      expect(css, `${rel} enter animation`).toMatch(/animation:\s*[a-z0-9-]+-in\b/);
      expect(css, `${rel} reduced-motion opt-out`).toContain("@media (prefers-reduced-motion: reduce)");
    }
  });
});
