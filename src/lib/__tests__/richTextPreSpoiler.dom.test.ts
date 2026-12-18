import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";

describe("RichText <pre> inside spoiler", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("observes concealed overlay and releases it on reveal", async () => {
    const targets = new Set<Element>();
    let report!: IntersectionObserverCallback;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: IntersectionObserverCallback) { report = cb; }
      observe(node: Element) { targets.add(node); }
      unobserve(node: Element) { targets.delete(node); }
      disconnect() { targets.clear(); }
    });
    const { container } = render(RichText, {
      props: {
        text: "bold and hidden",
        entities: [{ kind: "bold", offset: 0, length: 4 }, { kind: "spoiler", offset: 9, length: 6 }],
        onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn(),
      },
    });
    const target = container.querySelector<HTMLElement>(".spoiler")!;
    const canvas = container.querySelector<HTMLCanvasElement>(".spoiler-overlay")!;
    expect([...targets]).toEqual([canvas]);
    const bounds = canvas.getBoundingClientRect();
    report([{
      target: canvas, isIntersecting: false, intersectionRatio: 0, time: 0,
      rootBounds: null, boundingClientRect: bounds, intersectionRect: new DOMRect(),
    }], {} as IntersectionObserver);
    await fireEvent.click(target);
    expect(targets.size).toBe(0);
    expect(canvas.classList.contains("revealed")).toBe(true);
  });

  it("hides highlighted code tokens and copy button until spoiler is clicked", async () => {
    const code = "const x = 42;";
    const { container } = render(RichText, {
      props: {
        text: code,
        entities: [
          { kind: "pre", offset: 0, length: code.length },
          { kind: "spoiler", offset: 0, length: code.length },
        ],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });

    expect(container.querySelector(".tok-kw")).toBeNull();
    expect(container.querySelector(".pre-copy-btn")).toBeNull();
    const spoilerEl = container.querySelector(".spoiler") as HTMLElement;
    expect(spoilerEl).not.toBeNull();
    expect(spoilerEl.classList.contains("shown")).toBe(false);

    await fireEvent.click(spoilerEl);

    expect(container.querySelector(".tok-kw")).not.toBeNull();
    expect(container.querySelector(".pre-copy-btn")).not.toBeNull();
  });
});
