import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { settings } from "../settings.svelte";
import { saveGroupMentions } from "../groupMentions";
import { stubCommand } from "../test-setup/tauri";
import { makeDialog } from "../test-setup/fixtures";
import BlockedUsersModal from "../BlockedUsersModal.svelte";
import GroupMentionsModal from "../GroupMentionsModal.svelte";
import MessageCleanerModal from "../MessageCleanerModal.svelte";
import MirrorModal from "../MirrorModal.svelte";
import PluginDlpModal from "../PluginDlpModal.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

const dialogs = [makeDialog({ id: 10, title: "Alice" }), makeDialog({ id: 20, title: "Bob" })];
const previous = settings.streamerMode;

describe("masked and stacked keyboard layers", () => {
  it("ignores inert and hidden layers without ignoring a visible sibling", async () => {
    const { layerOpen, foreignLayerOpen, modalOpen, overlayAboveDrawerOpen,
      layerAboveCompactSearchOpen, layerAboveBirthdaysOpen } = await import("../overlay");
    const host = document.createElement("div");
    host.innerHTML = '<div inert><div class="poll-modal"></div></div><section hidden><div class="confirm"></div></section>';
    document.body.append(host);
    try {
      const readers = [layerOpen, foreignLayerOpen, modalOpen, overlayAboveDrawerOpen,
        layerAboveCompactSearchOpen, layerAboveBirthdaysOpen];
      for (const read of readers) expect.soft(read()).toBe(false);
      expect.soft(overlayAboveDrawerOpen(host.querySelector(".poll-modal"))).toBe(true);
      const shown = document.createElement("div");
      shown.className = "modal";
      host.append(shown);
      for (const read of readers) expect.soft(read()).toBe(true);
      expect(overlayAboveDrawerOpen(shown)).toBe(false);
    } finally {
      host.remove();
    }
  });

  it("only cancels a foreground confirmation on a fresh Escape", async () => {
    const { default: Confirm } = await import("../Confirm.svelte");
    const first = vi.fn();
    const second = vi.fn();
    const hidden = render(Confirm, { title: "Hidden", text: "One", confirmLabel: "OK", onconfirm: vi.fn(), oncancel: first });
    hidden.container.setAttribute("inert", "");
    await fireEvent.keyDown(window, { key: "Escape" });
    expect.soft(first).not.toHaveBeenCalled();
    render(Confirm, { title: "Visible", text: "Two", confirmLabel: "OK", onconfirm: vi.fn(), oncancel: second });
    hidden.container.removeAttribute("inert");
    for (const flags of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      await fireEvent.keyDown(window, { key: "Escape", ...flags });
    }
    expect.soft(first).not.toHaveBeenCalled();
    expect.soft(second).not.toHaveBeenCalled();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect.soft(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
beforeEach(() => {
  settings.streamerMode = false;
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  settings.streamerMode = previous;
});

async function mask(on: boolean) {
  settings.streamerMode = on;
  await tick();
}

describe("streamer mode in open tools", () => {
  it("dismisses the cleaner confirmation but keeps the original selection", async () => {
    render(MessageCleanerModal, { props: { dialogs, initialPeerId: 10, slot: "1", onclose: vi.fn() } });
    expect(document.body.textContent).toContain("Alice");
    await fireEvent.click(screen.getByRole("button", { name: "Удалить мои сообщения" }));
    expect(screen.getByText("Удалить свои сообщения?")).toBeTruthy();
    await mask(true);
    expect.soft(document.body.textContent).not.toMatch(/Alice|Bob|Удалить свои сообщения|Удалить мои сообщения/);
    await mask(false);
    expect(document.querySelector<HTMLInputElement>(".dialog-row input")?.checked).toBe(true);
    expect(screen.queryByText("Удалить свои сообщения?")).toBeNull();
  });

  it("hides both mirror selectors and restores the chosen source", async () => {
    render(MirrorModal, { props: { dialogs, accountSlot: "1", onclose: vi.fn() } });
    const source = document.querySelector<HTMLSelectElement>("select")!;
    await tick();
    // happy-dom does not match :checked for options. Svelte reads this
    // selector on change, so use the browser's selected option in the mock.
    source.selectedIndex = Array.from(source.options).findIndex((o) => o.value === "20");
    const query = source.querySelector.bind(source);
    const checked = vi.spyOn(source, "querySelector").mockImplementation((selector: string) =>
      selector === ":checked" ? source.options[source.selectedIndex] : query(selector));
    await fireEvent.change(source);
    checked.mockRestore();
    expect(source.value).toBe("20");
    await mask(true);
    expect.soft(document.body.textContent).not.toMatch(/Alice|Bob|Подготовить|Начать/);
    await mask(false);
    expect(document.querySelector("select")?.value).toBe("20");
  });

  it("hides the blocked list and its usernames", async () => {
    stubCommand("moderation_blocked_details", () => [
      { id: 101, name: "Alice", username: "alice", isBot: false, blockedDate: 300 },
    ]);
    render(BlockedUsersModal, { props: { slot: "1", onclose: vi.fn() } });
    await screen.findByText("Alice");
    await mask(true);
    expect.soft(document.body.textContent).not.toMatch(/alice|Разблокировать/i);
    await mask(false);
    expect(screen.getByText("@alice")).toBeTruthy();
  });

  it("restores unsaved group mention edits only after unmasking", async () => {
    saveGroupMentions({ enabled: true, groupsOnly: true,
      groups: [{ id: "a", trigger: "team", usernames: ["alice"], cooldownSec: 30, enabled: true }] });
    render(GroupMentionsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Изменить" }));
    await fireEvent.input(document.querySelector("textarea")!, { target: { value: "@alice, @bobby" } });
    await mask(true);
    expect.soft(document.querySelector("textarea")).toBeNull();
    expect.soft(document.body.textContent).not.toMatch(/alice|bobby/);
    await mask(false);
    expect(document.querySelector("textarea")?.value).toBe("@alice, @bobby");
  });

  it("retains a deny action but requires a visible preview to allow an operation", async () => {
    const onresolve = vi.fn();
    render(PluginDlpModal, { props: { onresolve, prompt: { id: 1, pluginId: "demo", pluginName: "Demo",
      action: "copyToClipboard", findings: [{ kind: "phone", label: "Телефон", preview: "private preview" }] } } });
    expect(screen.getByText("private preview")).toBeTruthy();
    await mask(true);
    expect.soft(document.body.textContent).not.toContain("private preview");
    expect.soft((screen.getByText("Один раз") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Запретить")).toBeTruthy();
    await mask(false);
    expect(screen.getByText("private preview")).toBeTruthy();
    await fireEvent.click(screen.getByText("Один раз"));
    expect(onresolve).toHaveBeenCalledWith("once");
  });
});
