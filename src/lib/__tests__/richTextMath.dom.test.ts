import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";
import { settings } from "../settings.svelte";

afterEach(() => { cleanup(); settings.renderLatex = true; });
const callbacks = { onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn() };
describe("RichText formulas", () => {
  it("renders plain formulas in the MathML namespace and respects the setting", async () => {
    const { container } = render(RichText, { props: { text: "Formula $x^2$", ...callbacks } });
    // happy-dom's HTML parser does not switch to MathML namespaces; Chromium
    // consumes this xmlns-bearing <math> tree natively.
    expect(container.querySelector("math")?.getAttribute("xmlns")).toBe("http://www.w3.org/1998/Math/MathML");
    expect(container.querySelector("msup")).not.toBeNull();
    settings.renderLatex = false;
    await import("svelte").then(({ tick }) => tick());
    expect(container.querySelector("math")).toBeNull();
    expect(container.textContent).toContain("$x^2$");
  });
  it("does not reinterpret code, links or concealed spoilers", () => {
    const { container } = render(RichText, { props: {
      text: "$x$ $y$ $z$",
      entities: [{ kind: "code", offset: 0, length: 3 }, { kind: "textUrl", offset: 4, length: 3, target: "https://example.org" }, { kind: "spoiler", offset: 8, length: 3 }],
      ...callbacks,
    } });
    expect(container.querySelector("math")).toBeNull();
  });
});
