import { describe, expect, it } from "vitest";
import { folderIdAtPoint } from "../folderDrop";

describe("folder drop target", () => {
  it("resolves the containing button in its own strip and rejects foreign or vanished targets", () => {
    const strip = document.createElement("div");
    const folder = document.createElement("button");
    folder.dataset.folderId = "12";
    const icon = document.createElement("span");
    folder.append(icon);
    strip.append(folder);
    document.body.append(strip);
    const foreign = folder.cloneNode(true) as HTMLElement;
    document.body.append(foreign);
    try {
      expect(folderIdAtPoint(10, 20, () => icon, new Set([12]), strip)).toBe(12);
      expect(folderIdAtPoint(10, 20, () => icon, new Set([34]), strip)).toBeNull();
      expect(folderIdAtPoint(10, 20, () => foreign, new Set([12]), strip)).toBeNull();
      folder.remove();
      expect(folderIdAtPoint(10, 20, () => icon, new Set([12]), strip)).toBeNull();
    } finally {
      strip.remove();
      foreign.remove();
    }
  });
});
