import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SRC_DIR = join(ROOT, "src");
const RUST_SRC_DIR = join(ROOT, "src-tauri", "src");

function walkFiles(dir: string, predicate: (rel: string) => boolean, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "target" || entry === "vendor") continue;
      walkFiles(full, predicate, out);
    } else {
      const rel = relative(ROOT, full).replace(/\\/g, "/");
      if (predicate(rel)) out.push(full);
    }
  }
  return out;
}

const NON_COMPOSITE_KEYFRAME_PROP_RE =
  /\b(width|height|top|left|right|bottom|margin|padding|box-shadow|background(?:-color)?)\s*:/g;

/** Extract @keyframes blocks using brace depth so nested rules and single-line blocks never bleed. */
export function extractKeyframeBlocks(css: string): { name: string; body: string }[] {
  const blocks: { name: string; body: string }[] = [];
  const headerRe = /@keyframes\s+([\w-]+)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(css)) !== null) {
    const name = match[1];
    const bodyStart = match.index + match[0].length;
    let depth = 1;
    let i = bodyStart;
    while (i < css.length && depth > 0) {
      const ch = css[i];
      if (ch === "/" && css[i + 1] === "*") {
        const end = css.indexOf("*/", i + 2);
        i = end === -1 ? css.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        while (i < css.length) {
          if (css[i] === "\\") { i += 2; continue; }
          if (css[i] === quote) { i += 1; break; }
          i += 1;
        }
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      i += 1;
    }
    if (depth === 0) {
      blocks.push({ name, body: css.slice(bodyStart, i - 1) });
      headerRe.lastIndex = i;
    }
  }
  return blocks;
}

export function findNonCompositeKeyframes(css: string, label = "inline"): string[] {
  const found: string[] = [];
  for (const { name, body } of extractKeyframeBlocks(css)) {
    const bad = [...body.matchAll(NON_COMPOSITE_KEYFRAME_PROP_RE)].map((x) => x[1]);
    if (bad.length > 0) {
      found.push(`${label} @keyframes ${name}: ${[...new Set(bad)].join(", ")}`);
    }
  }
  return found;
}

describe("Architectural invariants (promoted from prose)", () => {
  it("registers every #[tauri::command] in generate_handler![] and matches all frontend invoke() calls", () => {
    const libRs = readFileSync(join(RUST_SRC_DIR, "lib.rs"), "utf8");
    const handlerMatch = libRs.match(/generate_handler!\s*\[([\s\S]*?)\]/);
    expect(handlerMatch, "generate_handler![] missing in src-tauri/src/lib.rs").toBeTruthy();

    const registered = new Set<string>();
    for (const m of handlerMatch![1].matchAll(/(?:[\w:]+::)?(\w+)/g)) {
      if (m[1] !== "commands" && m[1] !== "crate") registered.add(m[1]);
    }

    const declared = new Set<string>();
    const rustFiles = walkFiles(RUST_SRC_DIR, (rel) => rel.endsWith(".rs"));
    const cmdRe = /#\[tauri::command(?:\([^)]*\))?\]\s*(?:#\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/g;
    for (const file of rustFiles) {
      const txt = readFileSync(file, "utf8");
      for (const m of txt.matchAll(cmdRe)) declared.add(m[1]);
    }

    const unregisteredRust = [...declared].filter((c) => !registered.has(c)).sort();
    expect(unregisteredRust, "Declared #[tauri::command] missing from generate_handler![]").toEqual([]);

    const missingInRust: string[] = [];
    const frontendFiles = walkFiles(
      SRC_DIR,
      (rel) => (rel.endsWith(".ts") || rel.endsWith(".svelte")) && !rel.includes(".test."),
    );
    const invokeRe = /\binvoke(?:<[^>]+>)?\(\s*["']([a-z0-9_]+)["']/g;
    for (const file of frontendFiles) {
      const txt = readFileSync(file, "utf8");
      for (const m of txt.matchAll(invokeRe)) {
        if (!registered.has(m[1])) {
          missingInRust.push(`${relative(ROOT, file).replace(/\\/g, "/")}: ${m[1]}`);
        }
      }
    }
    expect(missingInRust, "Frontend invoke() targets unregistered Tauri command").toEqual([]);
  });

  it("guards 100% of shared generated-types.ts / ipc.ts mirrors in type-equivalence.ts", () => {
    const genTxt = readFileSync(join(SRC_DIR, "lib/generated-types.ts"), "utf8");
    const ipcTxt = readFileSync(join(SRC_DIR, "lib/ipc.ts"), "utf8");
    const eqTxt = readFileSync(join(SRC_DIR, "lib/type-equivalence.ts"), "utf8");

    const genTypes = new Set([...genTxt.matchAll(/^export\s+type\s+(\w+)/gm)].map((m) => m[1]));
    const ipcTypes = new Set([...ipcTxt.matchAll(/^export\s+(?:type|interface)\s+(\w+)/gm)].map((m) => m[1]));
    const eqRefs = new Set([...eqTxt.matchAll(/\bgen\.(\w+)/g)].map((m) => m[1]));

    const unguarded = [...genTypes].filter((t) => ipcTypes.has(t) && !eqRefs.has(t)).sort();
    expect(unguarded, "Hand-written ipc.ts mirror missing compile-time Eq guard in type-equivalence.ts").toEqual([]);
  });

  it("enforces WebView2/Chromium glass, BackdropRoot, and composite-animation budgets", () => {
    const uiFiles = walkFiles(
      SRC_DIR,
      (rel) => (rel.endsWith(".css") || rel.endsWith(".svelte") || rel.endsWith(".ts")) && !rel.includes(".test."),
    );

    const plusLighter: string[] = [];
    const objBBoxFilter: string[] = [];
    const hotRowBackdrop: string[] = [];
    const nonCompositeKeyframes: string[] = [];
    const rawScrollbarHex: string[] = [];

    for (const file of uiFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const txt = readFileSync(file, "utf8");

      if (/mix-blend-mode\s*:\s*plus-lighter/i.test(txt)) plusLighter.push(rel);
      if (/(?:filterUnits|primitiveUnits)\s*=\s*["']objectBoundingBox["']/.test(txt)) objBBoxFilter.push(rel);
      if (/#2f3b4a/i.test(txt)) rawScrollbarHex.push(rel);

      if (rel.endsWith(".css") || rel.endsWith(".svelte")) {
        for (const m of txt.matchAll(/([^{};]+)\{([^{}]*backdrop-filter\s*:\s*(?!none\b)[^;{}]+;[^{}]*)\}/g)) {
          const sel = m[1].replace(/\s+/g, " ").trim();
          if (/(^|[\s,>])(\.dialog\b|\.msg\b|\.message\b|\.bubble\b)/.test(sel)) {
            hotRowBackdrop.push(`${rel} -> ${sel}`);
          }
        }
        nonCompositeKeyframes.push(...findNonCompositeKeyframes(txt, rel));
      }
    }

    expect(plusLighter, "mix-blend-mode: plus-lighter breaks Chromium BackdropRoot").toEqual([]);
    expect(objBBoxFilter, "SVG filter must use userSpaceOnUse, not objectBoundingBox").toEqual([]);
    expect(hotRowBackdrop, "No active backdrop-filter on hot repeating chat/dialog rows").toEqual([]);
    expect(nonCompositeKeyframes, "@keyframes must animate composite properties only").toEqual([]);
    expect(rawScrollbarHex, "Use --scrollbar-thumb token instead of hardcoded #2f3b4a").toEqual([]);
  });

  it("parses single-line safe @keyframes without bleeding and flags real height animations", () => {
    const safeSingleLine = `
      @keyframes attachment-reveal { from { opacity: 0; } to { opacity: 1; } }
      .attachment-skeleton span { height: 48px; padding: 12px; background: var(--bg-raised); }
    `;
    expect(extractKeyframeBlocks(safeSingleLine)).toEqual([
      { name: "attachment-reveal", body: " from { opacity: 0; } to { opacity: 1; } " },
    ]);
    expect(findNonCompositeKeyframes(safeSingleLine, "safe.svelte")).toEqual([]);

    const unsafeNested = `
      @keyframes panel-grow {
        0% { height: 0; opacity: 0; }
        100% { height: 120px; opacity: 1; }
      }
    `;
    expect(findNonCompositeKeyframes(unsafeNested, "bad.svelte")).toEqual([
      "bad.svelte @keyframes panel-grow: height",
    ]);
  });

  it("requires Escape handling on all role='dialog' components and aria-modal on modal dialogs", () => {
    const svelteFiles = walkFiles(SRC_DIR, (rel) => rel.endsWith(".svelte") && !rel.includes(".test."));
    const missingEscape: string[] = [];
    const missingAriaModal: string[] = [];

    for (const file of svelteFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const txt = readFileSync(file, "utf8");
      if (!txt.includes('role="dialog"')) continue;

      const hasEscape = /\b(Escape|onEscape|pushOverlay|overlay)\b/.test(txt);
      if (!hasEscape) missingEscape.push(rel);

      const isModal = /(?:Modal|Picker|Confirm|SendFiles)\.svelte$/.test(rel);
      if (isModal && !txt.includes("aria-modal")) missingAriaModal.push(rel);
    }

    expect(missingEscape, "role='dialog' component must handle Escape").toEqual([]);
    expect(missingAriaModal, "Modal dialog component must declare aria-modal").toEqual([]);
  });

  it("keeps overlay.ts selector lists structurally consistent across keyboard layers", () => {
    const ov = readFileSync(join(SRC_DIR, "lib/overlay.ts"), "utf8");
    const lists = new Map<string, Set<string>>();
    for (const m of ov.matchAll(
      /const\s+(LAYERS|FOREIGN|MODALS|OVERLAY_ABOVE_DRAWER|LAYER_ABOVE_COMPACT_SEARCH|LAYER_ABOVE_BIRTHDAYS)\s*=\s*"([^"]+)"/g,
    )) {
      lists.set(m[1], new Set(m[2].split(",").map((s) => s.trim()).filter(Boolean)));
    }
    expect(lists.size).toBe(6);

    const aboveDrawerSimple = [...lists.get("OVERLAY_ABOVE_DRAWER")!].filter((s) => !s.includes(":not("));
    expect(aboveDrawerSimple.filter((s) => !lists.get("LAYERS")!.has(s)), "Missing from LAYERS").toEqual([]);
    expect(
      aboveDrawerSimple.filter((s) => !lists.get("LAYER_ABOVE_COMPACT_SEARCH")!.has(s)),
      "Missing from LAYER_ABOVE_COMPACT_SEARCH",
    ).toEqual([]);
    expect(
      aboveDrawerSimple.filter((s) => s !== ".hold-desc-popover" && !lists.get("MODALS")!.has(s)),
      "Missing from MODALS",
    ).toEqual([]);
    expect(
      aboveDrawerSimple.filter((s) => s !== ".bday-popover" && !lists.get("LAYER_ABOVE_BIRTHDAYS")!.has(s)),
      "Missing from LAYER_ABOVE_BIRTHDAYS",
    ).toEqual([]);
  });

  it("enforces compact AGENTS.md prose budget and blocks stale plan/spec sprawl", () => {
    const agentsPath = join(ROOT, "AGENTS.md");
    expect(existsSync(agentsPath), "Root AGENTS.md must exist").toBe(true);
    const bytes = Buffer.byteLength(readFileSync(agentsPath, "utf8"), "utf8");
    expect(bytes, "AGENTS.md exceeded 3072-byte irreducible-judgment budget").toBeLessThanOrEqual(3072);

    const staleDirs = [join(ROOT, "docs/superpowers"), join(ROOT, "docs/redesign-ios27")];
    const staleFound = staleDirs.filter((d) => existsSync(d)).map((d) => relative(ROOT, d).replace(/\\/g, "/"));
    expect(staleFound, "Stale prose directories must not return to tracked docs/").toEqual([]);
  });

  it("keeps production code, scripts, README, AGENTS.md, and docs free of machine-local user paths and broken assets", () => {
    const checkedFiles = [
      ...walkFiles(SRC_DIR, (rel) => /\.(ts|svelte|css|js)$/.test(rel) && !rel.includes(".test.")),
      ...walkFiles(RUST_SRC_DIR, (rel) => rel.endsWith(".rs")),
      ...walkFiles(join(ROOT, "scripts"), (rel) => /\.(mjs|js|ts)$/.test(rel)),
      ...walkFiles(join(ROOT, "docs"), (rel) => rel.endsWith(".md")),
      join(ROOT, "README.md"),
      join(ROOT, "README.ru.md"),
      ...(existsSync(join(ROOT, "AGENTS.md")) ? [join(ROOT, "AGENTS.md")] : []),
    ];

    const localPathRe = /(?:[A-Za-z]:[\\/]+Users[\\/]|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\/)/;
    const leaks: string[] = [];
    for (const file of checkedFiles) {
      if (!existsSync(file)) continue;
      let txt = readFileSync(file, "utf8");
      // Unit-test modules inside Rust files legitimately construct fake path fixtures.
      if (file.endsWith(".rs")) {
        const cfgTestIdx = txt.indexOf("#[cfg(test)]");
        if (cfgTestIdx !== -1) txt = txt.slice(0, cfgTestIdx);
      }
      if (localPathRe.test(txt)) leaks.push(relative(ROOT, file).replace(/\\/g, "/"));
    }
    expect(leaks, "Hardcoded machine-local user path found in tracked file").toEqual([]);

    const missingAssets: string[] = [];
    for (const readme of ["README.md", "README.ru.md"]) {
      const txt = readFileSync(join(ROOT, readme), "utf8");
      for (const m of txt.matchAll(/docs\/[\w./-]+/g)) {
        if (!existsSync(join(ROOT, m[0]))) missingAssets.push(`${readme} -> ${m[0]}`);
      }
    }
    expect(missingAssets, "README links to missing docs/ asset").toEqual([]);
  });
});
