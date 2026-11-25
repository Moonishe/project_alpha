// Source-level style checks. This vitest setup does not inject Svelte's
// scoped CSS into happy-dom (getComputedStyle sees nothing), so readability
// is verified against the shipped <style> block and app.css's theme tokens.

/** The component's scoped CSS text. */
export function componentCss(source: string): string {
  const match = /<style>([\s\S]*?)<\/style>/.exec(source);
  if (!match) throw new Error("no <style> block in the component source");
  return match[1];
}

/** Bodies of ALL rules whose leading selector matches, in source order — a
 * component may declare the same selector more than once (a base rule and a
 * later token override). Same matching rules as `ruleBody`. The closing brace
 * is a lookahead so one match does not swallow the `}` that anchors the next
 * rule. */
export function ruleBodies(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `(?:^|})(?:\\s|/\\*[\\s\\S]*?\\*/)*${escaped}(?:\\s*,[^{}]*?)?\\s*\\{([^}]*)(?=\\})`,
    "g",
  );
  return [...css.matchAll(pattern)].map((match) => match[1]);
}

/** Body of one rule by its leading selector (`.menu`, `button`, ...), first
 * match. The selector must START the rule's selector list; trailing
 * co-selectors (`.danger, .danger .ico { ... }`) are part of the same rule.
 * A selector that only appears mid-list (`body` in `html, body, #app`) does
 * not match, so the standalone rule is found instead. */
export function ruleBody(css: string, selector: string): string {
  const bodies = ruleBodies(css, selector);
  if (bodies.length === 0) throw new Error(`no rule for "${selector}"`);
  return bodies[0];
}

/** One declaration's value from a rule body, or null when absent. */
export function declaration(body: string, property: string): string | null {
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body);
  return match ? match[1].trim() : null;
}

/** Body of an `@media <condition> { ... }` block, brace-balanced so nested
 * rules stay intact. Throws when the block is absent. */
export function mediaBlock(css: string, condition: string): string {
  const escaped = condition.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`@media\\s*${escaped}\\s*\\{`).exec(css);
  if (!header) throw new Error(`no @media ${condition} block`);
  const start = header.index + header[0].length;
  let depth = 1;
  let i = start;
  while (i < css.length && depth > 0) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") depth -= 1;
    i += 1;
  }
  if (depth !== 0) throw new Error(`unbalanced @media ${condition} block`);
  return css.slice(start, i - 1);
}

/** Theme tokens: the dark `:root` defaults, accent overrides, then light overrides. */
export function themeTokens(appCss: string, theme: "light" | "dark", accent?: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const escapedAccent = accent ? accent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : null;
  const blocks = [/:root\s*\{([\s\S]*?)\}/.exec(appCss)?.[1] ?? ""];
  if (escapedAccent) {
    blocks.push(
      new RegExp(`:root\\[data-accent="${escapedAccent}"\\]\\s*\\{([\\s\\S]*?)\\}`).exec(appCss)?.[1] ?? "",
    );
  }
  if (theme === "light") {
    blocks.push(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/.exec(appCss)?.[1] ?? "");
    if (escapedAccent) {
      blocks.push(
        new RegExp(`:root\\[data-theme="light"\\]\\[data-accent="${escapedAccent}"\\]\\s*\\{([\\s\\S]*?)\\}`).exec(
          appCss,
        )?.[1] ?? "",
      );
    }
  }
  for (const block of blocks) {
    for (const match of block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) {
      tokens.set(match[1], match[2].trim());
    }
  }
  return tokens;
}

/** Resolves a `var(--token)` chain to its literal value. A `var(--token,
 * fallback)` uses the token when defined and the literal fallback otherwise. */
export function resolveColor(value: string, tokens: Map<string, string>): string {
  let current = value.trim();
  for (let depth = 0; depth < 5; depth += 1) {
    const match = /^var\(--([\w-]+)(?:\s*,\s*([^)]+))?\)$/.exec(current);
    if (!match) return current;
    const next = tokens.get(match[1]) ?? match[2];
    if (next === undefined) throw new Error(`unknown theme token --${match[1]}`);
    current = next.trim();
  }
  throw new Error("var() chain too deep");
}

function channel(byte: number): number {
  const c = byte / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG contrast ratio of two #rgb / #rrggbb colors (1..21). */
export function contrastRatio(a: string, b: string): number {
  const luminance = (color: string): number => {
    const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
    if (!match) throw new Error(`expected a #rgb or #rrggbb color, got "${color}"`);
    const hex =
      match[1].length === 3
        ? match[1].split("").map((c) => c + c).join("")
        : match[1];
    const n = Number.parseInt(hex, 16);
    return (
      0.2126 * channel((n >> 16) & 255) +
      0.7152 * channel((n >> 8) & 255) +
      0.0722 * channel(n & 255)
    );
  };
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}