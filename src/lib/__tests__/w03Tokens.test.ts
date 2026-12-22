/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deriveCustomAccentTokens } from "../settings.svelte";
import { ICON_PACKS, ICON_PACK_OPTIONS } from "../iconPacks";
import {
  contrastRatio,
  componentCss,
  declaration,
  mediaBlock,
  resolveColor,
  ruleBodies,
  ruleBody,
  themeTokens,
} from "../test-setup/styleCheck";

const appCss = readFileSync(fileURLToPath(new URL("../../app.css", import.meta.url)), "utf8");
const chatCss = componentCss(readFileSync(fileURLToPath(new URL("../../views/Chat.svelte", import.meta.url)), "utf8"));
const dialogListCss = componentCss(readFileSync(fileURLToPath(new URL("../../views/DialogList.svelte", import.meta.url)), "utf8"));
const infoPanelCss = componentCss(readFileSync(fileURLToPath(new URL("../../views/InfoPanel.svelte", import.meta.url)), "utf8"));
const birthdaysCss = componentCss(readFileSync(fileURLToPath(new URL("../BirthdaysPill.svelte", import.meta.url)), "utf8"));
const ACCENTS = ["glacier", "emerald", "violet", "amber", "rose", "graphite"] as const;
const CUSTOM_ACCENTS = ["#0000ff", "#ffff00", "#00ff00", "#ffffff", "#ff2d55", "#111111"] as const;
const DARK_ATMOSPHERES = [
  "apricot",
  "moss",
  "dusk",
  "aurora",
  "amber",
  "glacier",
  "emerald",
  "amethyst",
  "rose",
  "graphite",
  "fog",
] as const;

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

function blendRgb(fg: [number, number, number], alpha: number, bg: [number, number, number]): string {
  return rgbToHex([
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ]);
}

function parseRgbaSlash(value: string): { rgb: [number, number, number]; alpha: number } {
  const m = /rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*(\d+(?:\.\d+)?)%\s*\)/.exec(value.trim());
  if (!m) throw new Error(`expected rgb(r g b / a%), got "${value}"`);
  return {
    rgb: [Number(m[1]), Number(m[2]), Number(m[3])],
    alpha: Number(m[4]) / 100,
  };
}

function resolveColorOrMix(value: string, tokens: Map<string, string>): string {
  const trimmed = value.trim();
  const mix = /^color-mix\(in srgb,\s*([^,]+?)\s+(\d+(?:\.\d+)?)%,\s*(.+?)\s*(?:\s+(\d+(?:\.\d+)?)%)?\)$/.exec(
    trimmed,
  );
  if (mix) {
    const aHex = resolveColorOrMix(mix[1], tokens);
    const bHex = resolveColorOrMix(mix[3], tokens);
    const wA = Number(mix[2]) / 100;
    const wB = mix[4] !== undefined ? Number(mix[4]) / 100 : 1 - wA;
    const norm = wA + wB || 1;
    const a = parseHexRgb(aHex);
    const b = parseHexRgb(bHex);
    return rgbToHex([
      (a[0] * wA + b[0] * wB) / norm,
      (a[1] * wA + b[1] * wB) / norm,
      (a[2] * wA + b[2] * wB) / norm,
    ]);
  }
  return resolveColor(trimmed, tokens);
}

describe("W03 accessible non-text contrast (>= 3:1 WCAG 1.4.11)", () => {
  for (const theme of ["dark", "light"] as const) {
    const tokens = themeTokens(appCss, theme, "glacier");
    for (const surface of ["--bg", "--bg-raised", "--bg-input", "--bg-hover"] as const) {
      it(`keeps --control-border and --control-border-hover >= 3:1 on ${surface} (${theme})`, () => {
        const bg = resolveColor(`var(${surface})`, tokens);
        expect(contrastRatio(resolveColor("var(--control-border)", tokens), bg)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(resolveColor("var(--control-border-hover)", tokens), bg)).toBeGreaterThanOrEqual(3);
      });
    }

    it(`keeps --danger-border-strong and --warning-border-strong >= 3:1 on --bg and --bg-raised (${theme})`, () => {
      for (const surface of ["--bg", "--bg-raised"] as const) {
        const bg = resolveColor(`var(${surface})`, tokens);
        expect(contrastRatio(resolveColor("var(--danger-border-strong)", tokens), bg)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(resolveColor("var(--warning-border-strong)", tokens), bg)).toBeGreaterThanOrEqual(3);
      }
    });
  }

  for (const atm of DARK_ATMOSPHERES) {
    it(`keeps dark --control-border >= 3:1 on atmosphere "${atm}" surfaces`, () => {
      const darkTokens = themeTokens(appCss, "dark", "glacier");
      const border = resolveColor("var(--control-border)", darkTokens);
      const hit = new RegExp(`:root:not\\(\\[data-theme="light"\\]\\)\\[data-atmosphere="${atm}"\\]\\s*\\{([\\s\\S]*?)\\}`).exec(
        appCss,
      );
      expect(hit, `atmosphere ${atm} block missing`).toBeTruthy();
      for (const key of ["bg-raised", "bg-input", "bg-hover"]) {
        const decl = new RegExp(`--${key}\\s*:\\s*(#[0-9a-f]{3,6})`, "i").exec(hit![1]);
        if (decl) {
          expect(contrastRatio(border, decl[1]), `${atm} --${key}`).toBeGreaterThanOrEqual(3);
        }
      }
    });
  }
});

describe("W03 focus ring contrast across named & custom accents (>= 3:1)", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const accent of ACCENTS) {
      it(`keeps --focus-ring >= 3:1 across surfaces in ${theme} (${accent})`, () => {
        const tokens = themeTokens(appCss, theme, accent);
        const ring = resolveColorOrMix(tokens.get("focus-ring")!, tokens);
        for (const surface of ["--bg", "--bg-raised", "--bg-input", "--bg-hover"] as const) {
          const bg = resolveColor(`var(${surface})`, tokens);
          expect(contrastRatio(ring, bg), `${theme}/${accent} on ${surface}`).toBeGreaterThanOrEqual(3);
        }
      });
    }

    for (const hex of CUSTOM_ACCENTS) {
      it(`keeps derived --focus-ring >= 3:1 for custom ${theme} accent ${hex}`, () => {
        const tokens = themeTokens(appCss, theme, "glacier");
        const derived = deriveCustomAccentTokens(hex, theme);
        tokens.set("accent", derived.accent);
        const ring = resolveColorOrMix(tokens.get("focus-ring")!, tokens);
        for (const surface of ["--bg", "--bg-raised", "--bg-input"] as const) {
          const bg = resolveColor(`var(${surface})`, tokens);
          expect(contrastRatio(ring, bg), `${theme}/${hex} on ${surface}`).toBeGreaterThanOrEqual(3);
        }
      });
    }
  }
});

describe("W03 semantic text contrast & readable glass backing (>= 4.5:1)", () => {
  for (const theme of ["dark", "light"] as const) {
    const tokens = themeTokens(appCss, theme, "glacier");
    it(`keeps danger, ok, and warning semantic pairs >= 4.5:1 (${theme})`, () => {
      const raised = parseHexRgb(resolveColor("var(--bg-raised)", tokens));
      const dangerBgRaw = resolveColor("var(--danger-bg)", tokens);
      const dangerBg = dangerBgRaw.startsWith("#")
        ? dangerBgRaw
        : (() => {
            const p = parseRgbaSlash(dangerBgRaw);
            return blendRgb(p.rgb, p.alpha, raised);
          })();
      const okBgRaw = resolveColor("var(--ok-bg)", tokens);
      const okBg = okBgRaw.startsWith("#")
        ? okBgRaw
        : (() => {
            const p = parseRgbaSlash(okBgRaw);
            return blendRgb(p.rgb, p.alpha, raised);
          })();
      const warningBg = resolveColor("var(--warning-bg)", tokens);

      expect(contrastRatio(resolveColor("var(--danger)", tokens), dangerBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(resolveColor("var(--text)", tokens), dangerBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(resolveColor("var(--ok)", tokens), okBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(resolveColor("var(--warning-fg)", tokens), warningBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(resolveColor("var(--warning-fg)", tokens), resolveColor("var(--bg-raised)", tokens))).toBeGreaterThanOrEqual(4.5);
    });

    it(`keeps --readable-surface-bg >= 4.5:1 for --text and --text-dim over extreme #000 and #fff wallpapers (${theme})`, () => {
      const backing = parseRgbaSlash(resolveColor("var(--readable-surface-bg)", tokens));
      const text = resolveColor("var(--text)", tokens);
      const textDim = resolveColor("var(--text-dim)", tokens);
      for (const wp of [[0, 0, 0], [255, 255, 255]] as [number, number, number][]) {
        const comp = blendRgb(backing.rgb, backing.alpha, wp);
        expect(contrastRatio(text, comp)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(textDim, comp)).toBeGreaterThanOrEqual(4.5);
      }
    });

    for (const accent of ACCENTS) {
      it(`keeps .ui-choice selected text >= 4.5:1 in ${theme} (${accent})`, () => {
        const t = themeTokens(appCss, theme, accent);
        const selBg = resolveColorOrMix("color-mix(in srgb, var(--accent) 18%, var(--bg-raised))", t);
        expect(contrastRatio(resolveColor("var(--text)", t), selBg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("W03 scale-bound typography, spacing, and hit-target tokens", () => {
  const root = themeTokens(appCss, "dark");

  it("defines scale-bound typography clamped >= 12px and removes sub-12px .ghost-subhead", () => {
    for (const tok of ["fs-xs", "fs-sm", "fs-body", "fs-md", "fs-lg", "fs-xl"]) {
      const val = root.get(tok);
      expect(val, `--${tok}`).toMatch(/^max\(12px,\s*calc\((\d+)px \* var\(--text-scale, var\(--scale, 1\)\)\)\)$/);
    }
    expect(root.get("fs-heading")).toBe("var(--fs-lg)");
    expect(declaration(ruleBody(appCss, ".ghost-subhead"), "font-size")).toBe("var(--fs-xs)");
    for (const selector of [".bday-error-bar", ".bday-date", ".bday-age"]) {
      expect(declaration(ruleBody(birthdaysCss, selector), "font-size")).toBe("var(--fs-xs)");
    }
  });

  it("defines icon, spacing, and scale-bound target floors matching W03", () => {
    expect(root.get("icon-sm")).toBe("16px");
    expect(root.get("icon-md")).toBe("18px");
    expect(root.get("icon-lg")).toBe("20px");
    expect(Number.parseInt(root.get("gap-group")!, 10)).toBeGreaterThanOrEqual(8);
    expect(Number.parseInt(root.get("gap-group")!, 10)).toBeLessThanOrEqual(12);
    expect(Number.parseInt(root.get("gap-section")!, 10)).toBeGreaterThanOrEqual(16);
    expect(Number.parseInt(root.get("gap-section")!, 10)).toBeLessThanOrEqual(24);
    expect(root.get("hit-min")).toBe("max(32px, calc(32px * var(--ui-scale, 1)))");
    expect(root.get("hit-touch")).toBe("max(44px, calc(44px * var(--ui-scale, 1)))");
    expect(root.get("ctrl-h")).toBe("max(36px, calc(36px * var(--ui-scale, 1)))");
    expect(root.get("ctrl-h-sm")).toBe("var(--hit-min)");
    expect(declaration(ruleBody(appCss, ".os-range"), "height")).toBe("var(--hit-min)");
    expect(declaration(ruleBody(appCss, ".btn-quiet"), "min-width")).toBe("var(--hit-min)");
  });
});

describe("W03 keyboard focus-visible and shared semantic classes", () => {
  it("widens global :focus-visible and uses --focus-ring on shared controls", () => {
    const match = /button:focus-visible,[\s\S]*?\{([^}]*)\}/.exec(appCss);
    expect(match).toBeTruthy();
    const sel = match![0].slice(0, match![0].indexOf("{"));
    for (const token of [
      "a[href]:focus-visible",
      '[role="button"]:focus-visible',
      '[role="tab"]:focus-visible',
      '[role="switch"]:focus-visible',
      '[role="radio"]:focus-visible',
      '[role="menuitem"]:focus-visible',
      '[role="option"]:focus-visible',
      '[tabindex]:not([tabindex="-1"]):focus-visible',
    ]) {
      expect(sel).toContain(token);
    }
    expect(declaration(ruleBody(appCss, ".btn-quiet:focus-visible"), "outline")).toContain("var(--focus-ring");
    expect(declaration(ruleBody(appCss, ".sheet-close-btn:focus-visible"), "outline")).toContain("var(--focus-ring");
    expect(declaration(ruleBody(appCss, ".sr-only-input:focus-visible + .os-switch"), "outline")).toContain("var(--focus-ring");
    expect(declaration(ruleBody(appCss, ".os-select:focus-visible"), "outline")).toContain("var(--focus-ring");
    expect(declaration(ruleBody(appCss, ".os-radio:focus-visible"), "outline")).toContain("var(--focus-ring");
  });

  it("defines distinct non-interactive Status, Action, Selection, Explanation, and Danger rules", () => {
    const status = ruleBody(appCss, ".ui-status");
    expect(declaration(status, "cursor")).toBe("default");
    expect(declaration(status, "border")).toBe("0");
    expect(declaration(status, "background")).toBe("transparent");
    expect(declaration(status, "outline")).toBe("none");
    for (const mod of [".ui-status--on", ".ui-status--partial", ".ui-status--off", ".ui-status--checking", ".ui-status--warning", ".ui-status--danger"]) {
      expect(ruleBodies(appCss, mod).length).toBeGreaterThanOrEqual(1);
    }

    const action = ruleBody(appCss, ".ui-action");
    expect(declaration(action, "min-width")).toBe("var(--hit-min)");
    expect(declaration(action, "min-height")).toBe("var(--hit-min)");
    expect(declaration(ruleBody(appCss, ".ui-action:focus-visible"), "outline")).toContain("var(--focus-ring");
    expect(declaration(ruleBody(appCss, '.ui-action:is([aria-busy="true"], .is-pending)'), "cursor")).toBe("progress");
    expect(declaration(ruleBody(appCss, '.ui-action:is(:disabled, [aria-disabled="true"])'), "cursor")).toBe("not-allowed");

    expect(appCss).toMatch(/\.ui-choice:is\(\s*\[aria-selected="true"\],\s*\[aria-pressed="true"\]/);
    expect(appCss).toContain("box-shadow: inset 3px 0 0 var(--accent);");

    const note = ruleBody(appCss, ".ui-note");
    expect(declaration(note, "border")).toBe("0");
    expect(declaration(note, "color")).toBe("var(--text-dim)");

    const danger = ruleBody(appCss, ".ui-danger-zone");
    expect(declaration(danger, "margin-top")).toBe("var(--gap-section)");
    expect(declaration(danger, "background")).toBe("var(--danger-bg)");
    expect(declaration(danger, "border")).toContain("var(--danger-border-strong)");

    expect(declaration(ruleBody(appCss, ".ui-readable-backing"), "background-color")).toBe("var(--readable-surface-bg)");
  });

  it("includes coarse-pointer 44px upgrade, forced-colors focus/state guards, and reduced-motion opt-out", () => {
    const coarse = mediaBlock(appCss, "(pointer: coarse)");
    expect(coarse).toContain("min-height: var(--hit-touch)");
    expect(coarse).toContain("min-width: var(--hit-touch)");
    expect(coarse).toContain(".sheet-close-btn");
    expect(coarse).toContain(".os-select");
    const optIn = ruleBody(coarse, ".ui-hit-target");
    expect(declaration(optIn, "min-width")).toBe("var(--hit-touch) !important");
    expect(declaration(optIn, "min-height")).toBe("var(--hit-touch) !important");

    for (const [css, selector] of [
      [chatCss, ".header-icon-btn"],
      [dialogListCss, ".icon"],
      [infoPanelCss, ".sheet-layout-btn"],
    ] as const) {
      const target = ruleBody(mediaBlock(css, "(pointer: coarse)"), selector);
      expect(declaration(target, "min-width")).toBe("var(--hit-touch)");
      expect(declaration(target, "min-height")).toBe("var(--hit-touch)");
    }

    const touchMarkup = [
      ["CodeBlock.svelte", "pre-copy-btn"],
      ["CurrencyPopover.svelte", "cl-icon-btn"],
      ["InlineBotOverlay.svelte", "inline-close"],
      ["FloatingRoundWindow.svelte", "ctrl-btn"],
      ["DownloadCenterModal.svelte", "dl-tab"],
      ["CustomNotificationPopup.svelte", "reply-send"],
      ["ChannelFeedModal.svelte", "feed-action"],
      ["../views/Chat.svelte", "cs-x"],
    ] as const;
    for (const [name, expectedClass] of touchMarkup) {
      const source = readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
      const buttons = [...source.matchAll(/<button\b[\s\S]*?<\/button>/g)].map(([markup]) => markup);
      expect(buttons.some((markup) => {
        const classes = markup.match(/\bclass="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];
        return classes.includes(expectedClass) && classes.includes("ui-hit-target");
      })).toBe(true);
    }

    const forcedMatches = [...appCss.matchAll(/@media\s*\(forced-colors:\s*active\)\s*\{/g)];
    expect(forcedMatches.length).toBeGreaterThanOrEqual(2);
    expect(appCss).toContain("outline: 2px solid Highlight;");
    expect(appCss).toContain("border: 2px solid CanvasText;");

    expect(appCss).toMatch(/\.ui-action,\s*\.ui-choice\s*\{\s*transition:\s*none;/);
  });

  it("preserves Alpha and Hellas icon pack definitions untouched", () => {
    expect(ICON_PACKS).toContain("default");
    expect(ICON_PACKS).toContain("hellas");
    expect(ICON_PACK_OPTIONS.find((p) => p.id === "default")?.label).toBe("Альфа");
    expect(ICON_PACK_OPTIONS.find((p) => p.id === "hellas")?.label).toBe("Эллада");
  });
});
