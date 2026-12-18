import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import ComposerSelectionMenu from "./ComposerSelectionMenu.svelte";
import { foreignLayerOpen, layerAboveBirthdaysOpen, layerAboveCompactSearchOpen, layerOpen, modalOpen, overlayAboveDrawerOpen } from "./overlay";

afterEach(() => { cleanup(); document.querySelectorAll("textarea, .confirm, .app-overlays-root").forEach(node => node.remove()); });

function mount(current = true) {
  const editor = document.createElement("textarea");
  editor.value = "А🌍Б";
  document.body.append(editor);
  editor.focus();
  editor.setSelectionRange(1, 3);
  const onformat = vi.fn();
  const onclose = vi.fn();
  const selection = { editor, start: 1, end: 3, isCurrent: () => current };
  render(ComposerSelectionMenu, { props: { selection, onformat, onclose } });
  return { editor, onformat, onclose };
}

describe("composer selection menu", () => {
  it("retains the native selection and uses the existing edit command", async () => {
    const { editor, onformat } = mount();
    const bold = screen.getByRole("button", { name: "Жирный" });
    const pointer = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    bold.dispatchEvent(pointer);
    expect(pointer.defaultPrevented).toBe(true);
    await fireEvent.click(bold);
    expect(onformat).toHaveBeenCalledWith("bold");
    expect(editor.value).toBe("А🌍Б");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([1, 3]);
    expect(document.activeElement).toBe(editor);
  });
  it("rejects a stale snapshot after a dialog or draft change", async () => {
    const { onformat, onclose } = mount(false);
    await fireEvent.click(screen.getByRole("button", { name: "Добавить ссылку" }));
    expect(onformat).not.toHaveBeenCalled();
    expect(onclose).toHaveBeenCalledOnce();
  });
  it("owns one Escape layer while respecting IME, repeat and overlays above it", async () => {
    const { editor, onclose } = mount();
    for (const flags of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) await fireEvent.keyDown(editor, { key: "Escape", ...flags });
    expect(onclose).not.toHaveBeenCalled();
    const confirm = document.createElement("div");
    confirm.className = "confirm";
    confirm.style.zIndex = "90";
    document.body.append(confirm);
    await fireEvent.keyDown(editor, { key: "Escape" });
    expect(onclose).not.toHaveBeenCalled();
    confirm.remove();
    await fireEvent.keyDown(editor, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
    expect(editor.selectionStart).toBe(editor.selectionEnd);
  });
  it("supports keyboard toolbar navigation without requiring pointer input", async () => {
    const { editor } = mount();
    await fireEvent.keyDown(editor, { key: "F10", altKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Жирный" }));
    await fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Курсив" }));
    await fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Добавить ссылку" }));
  });
  it("registers in every keyboard layer and dismisses on scroll or outside pointer", async () => {
    const { editor, onclose } = mount();
    await tick();
    expect([layerOpen(), foreignLayerOpen(), modalOpen(), overlayAboveDrawerOpen(), layerAboveCompactSearchOpen(), layerAboveBirthdaysOpen()]).toEqual([true, true, true, true, true, true]);
    await fireEvent.scroll(editor);
    expect(onclose).toHaveBeenCalledTimes(1);
    await fireEvent.pointerDown(document.body);
    expect(onclose).toHaveBeenCalledTimes(2);
  });
  it("uses the shared portal instead of clipping the menu inside the chat", () => {
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    document.body.append(host);
    mount();
    expect(host.querySelector(".composer-selection-menu")).not.toBeNull();
  });
});
