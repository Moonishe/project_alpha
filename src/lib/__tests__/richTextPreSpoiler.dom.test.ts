import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";

describe("RichText <pre> inside spoiler", () => {
  afterEach(() => {
    cleanup();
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
