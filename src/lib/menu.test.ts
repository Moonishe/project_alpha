import { describe, expect, it } from "vitest";
import { nextMenuIndex } from "./menu.svelte";

describe("context menu keyboard navigation", () => {
  it("starts at the first actionable item", () => {
    expect(nextMenuIndex(-1, 1, 3)).toBe(0);
    expect(nextMenuIndex(-1, -1, 3)).toBe(2);
  });

  it("moves without leaving the menu", () => {
    expect(nextMenuIndex(0, 1, 3)).toBe(1);
    expect(nextMenuIndex(1, 1, 3)).toBe(2);
    expect(nextMenuIndex(2, 1, 3)).toBe(0);
    expect(nextMenuIndex(0, -1, 3)).toBe(2);
    expect(nextMenuIndex(1, -1, 3)).toBe(0);
  });

  it("has no active item when there are no buttons", () => {
    expect(nextMenuIndex(-1, 1, 0)).toBe(-1);
    expect(nextMenuIndex(0, 1, 0)).toBe(-1);
  });
});
