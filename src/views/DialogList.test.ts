import { describe, expect, it } from "vitest";

describe("DialogList folder preference identity", () => {
  it("scopes a stored folder to its account slot", async () => {
    const componentModule = await import("./DialogList.svelte");
    const folderPreferenceKey = (
      componentModule as unknown as {
        folderPreferenceKey?: (slot: string | undefined) => string | null;
      }
    ).folderPreferenceKey;

    expect(folderPreferenceKey).toBeTypeOf("function");
    expect(folderPreferenceKey?.("123")).toBe("123:folder");
    expect(folderPreferenceKey?.(undefined)).toBeNull();
  }, 15_000);
});
