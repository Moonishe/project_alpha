// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyFolderOrder,
  folderOrderKey,
  loadFolderOrder,
  moveFolderInOrder,
  saveFolderOrder,
} from "../folderOrder";

describe("folderOrder", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("builds slot-scoped storage keys", () => {
    expect(folderOrderKey(undefined)).toBe("project_alpha.folderOrder:default");
    expect(folderOrderKey("")).toBe("project_alpha.folderOrder:default");
    expect(folderOrderKey("acc1")).toBe("project_alpha.folderOrder:acc1");
  });

  it("saves and loads folder order independently per slot", () => {
    saveFolderOrder("acc1", [5, 2, 3, 2]);
    saveFolderOrder("acc2", [9, 7]);

    expect(loadFolderOrder("acc1")).toEqual([5, 2, 3]);
    expect(loadFolderOrder("acc2")).toEqual([9, 7]);
    expect(loadFolderOrder(undefined)).toEqual([]);
  });

  it("ignores corrupted or non-integer storage entries", () => {
    localStorage.setItem(folderOrderKey("acc1"), "{not-json");
    expect(loadFolderOrder("acc1")).toEqual([]);

    localStorage.setItem(folderOrderKey("acc1"), JSON.stringify([2, "3", 2.5, null, 4, 2]));
    expect(loadFolderOrder("acc1")).toEqual([2, 4]);
  });

  it("applyFolderOrder preserves original order when orderIds is empty", () => {
    const items = [{ id: 2 }, { id: 3 }, { id: 4 }];
    const result = applyFolderOrder(items, []);
    expect(result).toEqual(items);
    expect(result).not.toBe(items);
  });

  it("applyFolderOrder sorts tracked folders first and appends untracked folders", () => {
    const items = [
      { id: 2, title: "A" },
      { id: 5, title: "New1" },
      { id: 3, title: "B" },
      { id: 6, title: "New2" },
      { id: 4, title: "C" },
    ];
    const result = applyFolderOrder(items, [4, 99, 2, 3]);
    expect(result.map((f) => f.id)).toEqual([4, 2, 3, 5, 6]);
  });

  it("moveFolderInOrder moves folders, clamps bounds, and inserts unknown folders", () => {
    expect(moveFolderInOrder([2, 3, 4, 5], 2, 2)).toEqual([3, 4, 2, 5]);
    expect(moveFolderInOrder([2, 3, 4, 5], 4, 0)).toEqual([4, 2, 3, 5]);
    expect(moveFolderInOrder([2, 3, 4, 5], 2, 99)).toEqual([3, 4, 5, 2]);
    expect(moveFolderInOrder([2, 3, 4, 5], 5, -2)).toEqual([5, 2, 3, 4]);
    expect(moveFolderInOrder([2, 3, 4], 8, 1)).toEqual([2, 8, 3, 4]);
  });
});
