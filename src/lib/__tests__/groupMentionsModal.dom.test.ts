import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import GroupMentionsModal from "../GroupMentionsModal.svelte";
import { loadGroupMentions, saveGroupMentions } from "../groupMentions";

const group = { id: "a", trigger: "team", usernames: ["alice"], cooldownSec: 30, enabled: true };

function mount(groups = [group]) {
  saveGroupMentions({ enabled: true, groupsOnly: true, groups });
  render(GroupMentionsModal, { props: { onclose: vi.fn() } });
}

function failWrites() {
  const storage = localStorage;
  vi.stubGlobal("localStorage", {
    getItem: storage.getItem.bind(storage),
    setItem() { throw new Error("quota"); },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("GroupMentionsModal", () => {
  it.each(["Добавить группу", "Изменить"])("moves focus into the editor and back to %s", async (label) => {
    mount();
    const action = screen.getByRole("button", { name: label });
    action.focus();
    await fireEvent.click(action);
    expect(document.activeElement).toBe(screen.getByPlaceholderText("команда"));
    await fireEvent.click(screen.getByText("Отмена"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: label }));
  });

  it("preserves the draft on storage failure and persists one normalized group on retry", async () => {
    mount();
    await fireEvent.click(screen.getByText("Добавить группу"));
    await fireEvent.input(screen.getByPlaceholderText("команда"), { target: { value: "@friends" } });
    await fireEvent.input(screen.getByPlaceholderText(/@alice,/), { target: { value: "@alice, @ALICE, @bob" } });
    failWrites();
    await fireEvent.click(screen.getByText("Сохранить группу"));
    expect(screen.getByRole("alert").textContent).toContain("сохранить");
    expect(screen.getByDisplayValue("@friends")).toBeTruthy();
    expect(loadGroupMentions().groups).toHaveLength(1);
    vi.unstubAllGlobals();
    await fireEvent.click(screen.getByText("Сохранить группу"));
    expect(loadGroupMentions().groups[1]).toMatchObject({ trigger: "friends", usernames: ["alice", "bob"] });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("rolls back failed switches and deletion after confirmation", async () => {
    mount();
    failWrites();
    const toggle = screen.getByRole("switch", { name: /Переключить группу/ });
    await fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await fireEvent.click(screen.getByRole("button", { name: "Удалить группу «team»" }));
    expect(screen.getByRole("alertdialog").textContent).toContain("team");
    await fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(screen.getByText("team")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    vi.unstubAllGlobals();
    await fireEvent.click(screen.getByRole("button", { name: "Удалить группу «team»" }));
    await fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(loadGroupMentions().groups).toHaveLength(0);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not accept a duplicate trigger after stripping the prefix and spaces", async () => {
    mount();
    await fireEvent.click(screen.getByText("Добавить группу"));
    await fireEvent.input(screen.getByPlaceholderText("команда"), { target: { value: "/ TEAM" } });
    await fireEvent.input(screen.getByPlaceholderText(/@alice,/), { target: { value: "@bob" } });
    await fireEvent.click(screen.getByText("Сохранить группу"));
    expect(loadGroupMentions().groups).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("уже используется");
  });

  it("treats reserved and duplicate persisted IDs as distinct editable rows", async () => {
    mount([{ ...group, id: "__new__" }, { ...group, id: "__new__", trigger: "friends" }]);
    await fireEvent.click(screen.getAllByText("Изменить")[1]);
    await fireEvent.input(screen.getByPlaceholderText("команда"), { target: { value: "friends2" } });
    await fireEvent.click(screen.getByText("Сохранить группу"));
    const saved = loadGroupMentions().groups;
    expect(saved.map((g) => g.trigger)).toEqual(["team", "friends2"]);
    expect(saved[0].id).not.toBe(saved[1].id);
  });
});
