import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { componentCss, contrastRatio, ruleBody } from "../test-setup/styleCheck";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SRC_DIR = join(ROOT, "src");

function walkSvelte(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "__tests__") continue;
      walkSvelte(full, out);
    } else if (entry.endsWith(".svelte")) {
      out.push(full);
    }
  }
  return out;
}

describe("Visual hygiene invariants (Sprints 1-4)", () => {
  it("forbids undefined CSS custom properties without fallback across all Svelte components", () => {
    const appCss = readFileSync(join(SRC_DIR, "app.css"), "utf8");
    const defined = new Set([...appCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
    // Chat's message CSS styles descendants of MessageBubble, so layout vars
    // declared on its .msg-bubble-col wrapper inherit across the component split.
    const bubbleSource = readFileSync(join(SRC_DIR, "views/chat/MessageBubble.svelte"), "utf8");
    const bubbleVars = new Set(
      [...ruleBody(componentCss(bubbleSource), ".msg-bubble-col").matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)]
        .map((m) => m[1]),
    );
    const broken: string[] = [];

    for (const file of walkSvelte(SRC_DIR)) {
      const txt = readFileSync(file, "utf8");
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const styleIdx = txt.indexOf("<style");
      if (styleIdx < 0) continue;
      const css = txt.slice(styleIdx);
      for (const m of css.matchAll(/var\((--[a-zA-Z0-9_-]+)\s*\)/g)) {
        const name = m[1];
        if (defined.has(name)) continue;
        if (rel === "src/views/Chat.svelte" && bubbleVars.has(name)) continue;
        // Allow component-local variables bound via style:--foo= or --foo: inside the same file.
        const localRe = new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:=]`);
        if (localRe.test(txt)) continue;
        broken.push(`${rel}: ${name}`);
      }
    }

    expect(broken, "Undefined CSS variable without fallback found").toEqual([]);
  });

  it("forbids raw high z-index numbers (>= 50) in Svelte styles so overlays stay on app.css tokens", () => {
    const bad: string[] = [];
    for (const file of walkSvelte(SRC_DIR)) {
      const txt = readFileSync(file, "utf8");
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const styleIdx = txt.indexOf("<style");
      if (styleIdx < 0) continue;
      const css = txt.slice(styleIdx);
      for (const m of css.matchAll(/z-index\s*:\s*(\d+)\s*[;}\r\n]/g)) {
        if (Number(m[1]) >= 50) bad.push(`${rel}: z-index: ${m[1]}`);
      }
    }
    expect(bad, "Use var(--z-*) tokens instead of raw z-index >= 50").toEqual([]);
  });

  it("keeps all Avatar fallback palette colors WCAG AA (>= 4.5:1) against white initials", () => {
    const avatarSrc = readFileSync(join(SRC_DIR, "lib/Avatar.svelte"), "utf8");
    const match = avatarSrc.match(/const COLORS\s*=\s*\[([^\]]+)\]/);
    expect(match, "COLORS palette array missing in Avatar.svelte").toBeTruthy();
    const hexes = [...match![1].matchAll(/#[0-9a-fA-F]{6}/g)].map((m) => m[0]);
    expect(hexes.length).toBeGreaterThanOrEqual(7);
    for (const hex of hexes) {
      expect(contrastRatio(hex, "#ffffff"), `Avatar fill ${hex} vs #ffffff`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
