import { describe, expect, it } from "vitest";
import { buildMenuQuickActions, menuRows, nextMenuIndex, type MenuItem } from "./menu.svelte";

describe("context menu command placement", () => {
  const command = (id: string, extra: Partial<MenuItem> = {}): MenuItem => ({
    quickId: id, label: id, icon: "copy", action() {}, ...extra,
  });

  it("promotes eligible commands once, in configured order, without changing sources", () => {
    const items = [command("copy"), command("edit", { disabled: true }), command("pin"),
      command("group", { submenu: [command("sub")] }), command("none", { icon: undefined })];
    const quick = buildMenuQuickActions(items, ["edit", "pin", "missing", "group", "none", "copy", "copy"]);
    expect(quick.map(item => item.id)).toEqual(["pin", "copy"]);
    expect(quick[0].action).toBe(items[2].action);
    expect(menuRows(items, quick).map(item => item.label)).toEqual(["edit", "group", "none"]);
    expect(items).toHaveLength(5);
    expect(menuRows(items, [])).toBe(items);
  });

  it("never hides similarly named plugin commands or a sixth action", () => {
    const items = "123456".split("").map(id => command(id));
    const other = command("1");
    const plugin = command("1", { quickId: undefined });
    const quick = buildMenuQuickActions(items, items.map(item => item.label));
    expect(quick).toHaveLength(5);
    expect(menuRows([...items, other, plugin], quick)).toEqual([items[5], other, plugin]);
  });

  it("carries group dividers across promoted rows without duplicating secondary actions", () => {
    const personal = command("personal");
    const alt = command("without-author");
    const items = [command("reply"), command("first", { separator: true }),
      command("pin", { holdVariant: personal, separator: true }), personal,
      command("forward", { holdVariant: alt, separator: true }), command("last")];
    const quick = buildMenuQuickActions(items, ["reply", "forward", "pin"]);
    const rows = menuRows(items, quick);
    expect(rows.map(row => [row.label, !!row.separator])).toEqual([
      ["first", false], ["personal", true], ["without-author", true], ["last", false],
    ]);
    expect(rows[2].action).toBe(alt.action);
    expect(items[1].separator).toBe(true);
  });
});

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
