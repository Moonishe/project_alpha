import { cleanup, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import RichText from "../RichText.svelte";

afterEach(cleanup);

describe("RichText email target defense-in-depth", () => {
  it.each([
    "user@example.com?body=injected",
    "user@example.com#frag",
    "user@example.com extra",
    "user@example.com\ncc=evil",
    "user@example.com\u0000evil",
  ])("does not render malformed email target as a clickable mailto link: %s", (target) => {
    const text = "Contact us";
    const { container } = render(RichText, {
      props: {
        text,
        entities: [{ kind: "email", offset: 0, length: text.length, target }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain(text);
  });

  it("keeps well-formed email entities clickable with mailto href", () => {
    const text = "support@example.com";
    const { container } = render(RichText, {
      props: {
        text,
        entities: [{ kind: "email", offset: 0, length: text.length }],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("mailto:support@example.com");
  });
});
