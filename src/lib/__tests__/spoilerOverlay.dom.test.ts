import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";

describe("spoiler overlay integration", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("composites the hidden text and reveals it on the existing click action", async () => {
    const { container } = render(RichText, {
      props: {
        text: "secret",
        entities: [{ kind: "spoiler", offset: 0, length: 6 }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    const spoiler = container.querySelector<HTMLElement>(".spoiler")!;
    const canvas = spoiler.querySelector<HTMLCanvasElement>(".spoiler-overlay")!;
    expect(canvas.getAttribute("aria-hidden")).toBe("true");
    expect(spoiler.querySelector(".spoiler-copy")?.textContent).toBe("secret");

    await fireEvent.click(spoiler);

    expect(spoiler.classList.contains("shown")).toBe(true);
    expect(canvas.classList.contains("revealed")).toBe(true);
    expect(spoiler.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(spoiler.textContent).toContain("secret");
  });
});
