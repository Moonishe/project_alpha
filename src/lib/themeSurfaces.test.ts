/// <reference types="node" />
// tsconfig limits `types` to svelte/vite-client; this test reads app.css from
// disk (vitest stubs CSS imports), so it pulls the node typings in itself.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import chatSource from "../views/Chat.svelte?raw";
import reactionsSource from "../views/chat/ReactionBar.svelte?raw";
import chromeSource from "../views/chat/MessageBubbleChrome.svelte?raw";
import replyQuoteSource from "../views/chat/MessageReplyQuote.svelte?raw";
import dialogListSource from "../views/DialogList.svelte?raw";
import mainSource from "../views/Main.svelte?raw";
import confirmSource from "./Confirm.svelte?raw";
import forumSidebarSource from "./ForumSidebar.svelte?raw";
import iconSource from "./Icon.svelte?raw";
import menuSource from "./ContextMenu.svelte?raw";
import settingsModalSource from "./SettingsModal.svelte?raw";
import toastSource from "./Toast.svelte?raw";
import voiceSource from "./VoiceRecorder.svelte?raw";
import { deriveCustomAccentTokens } from "./settings.svelte";
import {
  componentCss,
  contrastRatio,
  declaration,
  mediaBlock,
  resolveColor,
  ruleBodies,
  ruleBody,
  themeTokens,
} from "./test-setup/styleCheck";

// vitest stubs CSS imports, so the theme tokens come straight from the file.
const appCss = readFileSync(fileURLToPath(new URL("../app.css", import.meta.url)), "utf8");
const menuCss = componentCss(menuSource);
const toastCss = componentCss(toastSource);
const voiceCss = componentCss(voiceSource);
const confirmCss = componentCss(confirmSource);
// Follow CSS ownership after splitting Chat; plain class :global wrappers preserve
// the same DOM selectors and contrast guarantees across component boundaries.
const chatCss = [chatSource, reactionsSource, chromeSource].map(componentCss).join("\n")
  .replace(/:global\((\.[^()]+)\)/g, "$1");
const replyQuoteCss = componentCss(replyQuoteSource);
const dialogListCss = componentCss(dialogListSource);
const forumSidebarCss = componentCss(forumSidebarSource);
const mainCss = componentCss(mainSource);
const settingsModalCss = componentCss(settingsModalSource);

it("keeps SVG and masked icons in the system button color on focus and hover", () => {
  const forced = mediaBlock(componentCss(iconSource), "(forced-colors: active)");
  expect(declaration(ruleBody(forced, ".ox-icon"), "color")).toBe("inherit !important");
  expect(declaration(ruleBody(forced, ".ox-icon-svg"), "--ox-paint")).toBe("currentColor !important");
  expect(declaration(ruleBody(forced, ".ox-icon-pack"), "background")).toBe("currentColor");
});

/**
 * N-05: the context menu and the toast used a hardcoded dark background with
 * `var(--text)` text. In the light theme --text is near-black, so the pair was
 * unreadable. Both surfaces must keep WCAG AA contrast in BOTH themes.
 *
 * F2: the same guarantee extends to the danger/error/primary/link surfaces.
 * The light tokens (--danger, --accent, --link, --text-dim) were too bright
 * for white surfaces; every text pair below must clear 4.5 in both themes.
 *
 * F3: the Confirm danger button painted white on --danger, which is a bright
 * red in the dark theme (2.8). Its text now comes from --danger-text, the
 * same pattern as --accent/--accent-text.
 */
const SURFACES = [
  { name: "ContextMenu", css: menuCss, background: ".menu", text: "button" },
  { name: "Toast", css: toastCss, background: ".toast", text: ".toast" },
  { name: "ContextMenu danger item", css: menuCss, background: ".menu", text: ".danger" },
  { name: "ContextMenu danger item on hover", css: menuCss, background: "button:hover", text: ".danger" },
  { name: "VoiceRecorder error", css: voiceCss, background: ".recorder", text: ".error" },
  { name: "VoiceRecorder primary button", css: voiceCss, background: ".primary", text: ".primary" },
  { name: "Confirm danger button", css: confirmCss, background: ".danger", text: ".danger" },
  { name: "VoiceRecorder mic at rest", css: voiceCss, background: ".mic", text: ".mic" },
  { name: "VoiceRecorder active mic", css: voiceCss, background: ".mic.active", text: ".mic.active" },
  { name: "Settings danger button", css: settingsModalCss, background: ".danger", text: ".danger" },
  { name: "Main account-leave on hover", css: mainCss, background: ".drawer .account-leave:hover", text: ".drawer .account-leave:hover" },
  { name: "Chat own reaction pill", css: chatCss, background: ".reaction.mine", text: ".reaction.mine" },
  { name: "app error text", css: appCss, background: "body", text: ".error" },
  { name: "app link button", css: appCss, background: "body", text: "button.link" },
  { name: "app primary button", css: appCss, background: "button", text: "button" },
];

const ACCENTS = ["glacier", "emerald", "violet", "amber", "rose", "graphite"] as const;

it("keeps the unread divider transparent outside its themed label", () => {
  const divider = ruleBody(chatCss, ".unread-divider");
  expect(declaration(divider, "background")).toBeNull();
  expect(ruleBodies(chatCss, ':global(:root[data-theme="light"]) .unread-divider')).toEqual([]);

  const label = ruleBody(chatCss, ".unread-divider span");
  expect(declaration(label, "background")).toContain("var(--bg-raised)");
  expect(declaration(label, "background")).toContain("var(--accent)");
  expect(declaration(label, "color")).toBe("var(--text)");
});

describe.each(SURFACES)("$name surface", ({ css, background, text }) => {
  for (const accent of ACCENTS) {
    for (const theme of ["light", "dark"] as const) {
      it(`keeps text readable in the ${theme} theme (${accent})`, () => {
        const tokens = themeTokens(appCss, theme, accent);
        const bg = resolveColor(declaration(ruleBody(css, background), "background") ?? "", tokens);
        const color = resolveColor(declaration(ruleBody(css, text), "color") ?? "", tokens);
        expect(contrastRatio(bg, color)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

/**
 * Token pairs without a single owning rule: chat links live on the bubble
 * background (RichText's `a` uses --link), placeholders and dim captions sit
 * on --bg-input / --bg-raised / --bg-hover. Checked in both themes so a token
 * tweak for one theme cannot silently break the other.
 */
const PAIRS: [fg: string, bg: string, usage: string][] = [
  ["--link", "--bubble-in", "chat link on an incoming bubble"],
  ["--link", "--bg-raised", "link on a raised panel"],
  ["--accent", "--bg-raised", "accent text (online status, link button)"],
  ["--accent", "--bg", "accent text on the base background"],
  ["--text-dim", "--bg-input", "input placeholder"],
  ["--text-dim", "--bg-raised", "dim caption on a raised surface"],
  ["--text-dim", "--bg-hover", "dim icon on a hovered menu row"],
  ["--text-dim", "--bg", "dim caption on the base background"],
  ["--ok", "--bg", "success text on the base background"],
  ["--ok", "--bg-raised", "success text on a raised surface"],
];

describe("theme token pairs", () => {
  for (const [fg, bg, usage] of PAIRS) {
    for (const accent of ACCENTS) {
      for (const theme of ["light", "dark"] as const) {
        it(`keeps ${fg} on ${bg} (${usage}) at AA in the ${theme} theme (${accent})`, () => {
          const tokens = themeTokens(appCss, theme, accent);
          const color = resolveColor(`var(${fg})`, tokens);
          const surface = resolveColor(`var(${bg})`, tokens);
          expect(contrastRatio(color, surface)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
});

/**
 * Outgoing bubbles swap --link locally (Chat.svelte's `.message.out`), and the
 * light theme layers its own rule on top: the pale link that reads on the dark
 * bubble (#a9d4ff on #2b5278) is unreadable on the mid-blue light bubble
 * (#3d8ee6). Resolve the override chain the way the cascade does — theme
 * tokens, then every `.message.out` rule, then the light-only rule — and check
 * the resulting link against the bubble in BOTH themes.
 */
const OUT_LINK_LIGHT_RULE = ':global(:root[data-theme="light"]) .message.out';

function outBubbleLink(theme: "light" | "dark", accent: string): string {
  const tokens = themeTokens(appCss, theme, accent);
  const rules = ruleBodies(chatCss, ".message.out");
  if (theme === "light") rules.push(...ruleBodies(chatCss, OUT_LINK_LIGHT_RULE));
  for (const body of rules) {
    const override = declaration(body, "--link");
    if (override !== null) tokens.set("link", override);
  }
  return resolveColor("var(--link)", tokens);
}

describe("outgoing bubble link", () => {
  for (const accent of ACCENTS) {
    for (const theme of ["light", "dark"] as const) {
      it(`keeps the link readable on the out bubble in the ${theme} theme (${accent})`, () => {
        const tokens = themeTokens(appCss, theme, accent);
        const bubble = resolveColor("var(--bubble-out)", tokens);
        expect(contrastRatio(bubble, outBubbleLink(theme, accent))).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

it("keeps dark outgoing links, timestamps and file sizes readable on the bubble highlight", () => {
  const tokens = themeTokens(appCss, "dark");
  const link = outBubbleLink("dark", "glacier");
  const timestamp = declaration(ruleBody(chatCss, ".message.out .meta"), "color")!;
  const fileSize = declaration(ruleBody(chatCss, ".message.out .file-size"), "color")!;
  const gradient = declaration(ruleBody(chatCss, ".message.out:not(.round-bubble)"), "background-image")!;
  const whiteShare = Number(gradient.match(/rgb\(255 255 255 \/ (\d+)%\)/)![1]) / 100;
  const bubbles = [
    ...ACCENTS.map((accent) => resolveColor("var(--bubble-out)", themeTokens(appCss, "dark", accent))),
    ...["#00ff00", "#ffdb00", "#ff00ff", "#00ffff", "#ffffff"].map((hex) => deriveCustomAccentTokens(hex, "dark").bubbleOut),
  ];

  for (const bubble of bubbles) {
    const top = `#${bubble.slice(1).match(/../g)!.map((byte) => {
      const channel = Number.parseInt(byte, 16);
      return Math.round(channel + (255 - channel) * whiteShare).toString(16).padStart(2, "0");
    }).join("")}`;
    for (const ink of [link, timestamp, fileSize]) {
      expect(contrastRatio(top, resolveColor(ink, tokens)), `text ${ink} on ${bubble}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

/**
 * The own-reaction pill on an outgoing bubble flips to a white background;
 * its text is --bubble-out, which is too bright on white in the light theme.
 * The read ticks sit directly on the out bubble; the pale blue is unreadable
 * on the mid-blue light bubble. Both resolve their light overrides through
 * the cascade, like the out-bubble link above.
 */
const OUT_REACTION_LIGHT_RULE = ':global(:root[data-theme="light"]) .message.out .reaction.mine';
const OUT_TICKS_LIGHT_RULE = ':global(:root[data-theme="light"]) .message.out:not(.media-only) .ticks.read';

function cascadeColor(theme: "light" | "dark", accent: string, baseSelector: string, lightSelector: string): string {
  const tokens = themeTokens(appCss, theme, accent);
  const bodies = ruleBodies(chatCss, baseSelector);
  if (theme === "light") bodies.push(...ruleBodies(chatCss, lightSelector));
  let value: string | null = null;
  for (const body of bodies) {
    const override = declaration(body, "color");
    if (override !== null) value = override;
  }
  if (value === null) throw new Error(`no color declaration for ${baseSelector}`);
  return resolveColor(value, tokens);
}

describe("outgoing bubble reaction and ticks", () => {
  for (const accent of ACCENTS) {
    for (const theme of ["light", "dark"] as const) {
      it(`keeps the own-reaction text readable in the ${theme} theme (${accent})`, () => {
        const color = cascadeColor(theme, accent, ".message.out .reaction.mine", OUT_REACTION_LIGHT_RULE);
        expect(contrastRatio("#ffffff", color)).toBeGreaterThanOrEqual(4.5);
      });
      it(`keeps the read ticks readable on the out bubble in the ${theme} theme (${accent})`, () => {
        const tokens = themeTokens(appCss, theme, accent);
        const bubble = resolveColor("var(--bubble-out)", tokens);
        const color = cascadeColor(theme, accent, ".ticks.read", OUT_TICKS_LIGHT_RULE);
        expect(contrastRatio(bubble, color)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

/**
 * MED-3: timestamp, file size and reply preview on an outgoing bubble were
 * semi-transparent white (2.2–3.4 on the mid-blue light bubble). The light
 * overrides paint deep-navy ink; this guards those four rules directly.
 */
describe("outgoing bubble meta, size and quote (light)", () => {
  const cases: [string, string, string][] = [
    [chatCss, ':global(:root[data-theme="light"]) .message.out:not(.media-only) .meta', ".meta"],
    [chatCss, ':global(:root[data-theme="light"]) .message.out .file-size', ".file-size"],
    [replyQuoteCss, ':global(:root[data-theme="light"]) .quote.outgoing .q-name', ".q-name"],
    [replyQuoteCss, ':global(:root[data-theme="light"]) .quote.outgoing .q-text', ".q-text"],
  ];
  for (const accent of ACCENTS) {
    const tokens = themeTokens(appCss, "light", accent);
    const bubble = resolveColor("var(--bubble-out)", tokens);
    for (const [css, selector, name] of cases) {
      it(`keeps ${name} readable on the light out bubble (${accent})`, () => {
        const bodies = ruleBodies(css, selector);
        expect(bodies.length).toBe(1);
        const color = resolveColor(declaration(bodies[0], "color")!, tokens);
        expect(contrastRatio(bubble, color)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe("active dialog contrast in light palettes and custom accents", () => {
  const lightActiveBody = ruleBody(
    dialogListCss,
    ':global(:root[data-theme="light"]) .dialog.active .preview',
  );
  const inkHex = declaration(lightActiveBody, "color")!;

  for (const accent of ACCENTS) {
    it(`keeps active dialog metadata readable in light theme (${accent})`, () => {
      const tokens = themeTokens(appCss, "light", accent);
      const bg = resolveColor("var(--bg-active)", tokens);
      const ink = resolveColor(inkHex, tokens);
      expect(contrastRatio(bg, ink)).toBeGreaterThanOrEqual(4.5);
    });
  }

  for (const hex of ["#0000ff", "#ffff00", "#00ff00", "#ffffff", "#ff2d55"]) {
    it(`keeps active dialog readable for custom light accent ${hex}`, () => {
      const derived = deriveCustomAccentTokens(hex, "light");
      expect(contrastRatio(derived.bgActive, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    });
  }

  it("resets global button accent background on ForumSidebar .topic rows", () => {
    const topic = ruleBody(forumSidebarCss, ".topic");
    expect(declaration(topic, "background")).toBe("transparent");
  });
});
