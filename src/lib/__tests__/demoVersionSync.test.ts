import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..", "..", "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string };
const demoSource = readFileSync(resolve(root, "demo", "demo.ts"), "utf8");

describe("demo version sync", () => {
  it("imports package.json version instead of hardcoding stale unstable versions", () => {
    expect(demoSource).toMatch(/import\s+pkg\s+from\s+["']\.\.\/package\.json["']/);
    expect(demoSource).not.toContain("0.0.2-unstable.1");
    expect(demoSource).not.toMatch(/["']\d+\.\d+\.\d+-unstable\.\d+["']/);
  });

  it("declares plugin:app|version exactly once and returns pkg.version", () => {
    const versionCases = demoSource.match(/case\s+["']plugin:app\|version["']:/g) ?? [];
    expect(versionCases).toHaveLength(1);
    expect(demoSource).toMatch(/case\s+["']get_app_version["']:\s*case\s+["']plugin:app\|version["']:\s*return\s+pkg\.version;/);
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("includes a local minimal PDF sample attachment for offline WebView2 verification", () => {
    expect(demoSource).toContain("%PDF-1.4");
    expect(demoSource).toContain("oxigram-roadmap.pdf");
    expect(demoSource).toContain('case "read_local_pdf_bytes":');
  });
});
