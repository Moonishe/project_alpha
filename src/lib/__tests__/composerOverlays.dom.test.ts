import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import RichEditorModal from "../RichEditorModal.svelte";
import CreatePollModal from "../CreatePollModal.svelte";
import { tick } from "svelte";

const answer = (i: number) => screen.getByPlaceholderText("Вариант " + i) as HTMLInputElement;
const input = (el: HTMLElement, value: string) => fireEvent.input(el, { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

afterEach(() => cleanup());

describe("composer overlays", () => {
  it.each(["poll", "rich"])("keeps %s open while composing and on a held Escape", async kind => {
    const onclose = vi.fn();
    if (kind === "rich") render(RichEditorModal, { props: { onclose, onsend: vi.fn(), initial: "текст" } });
    else render(CreatePollModal, { props: { onclose, onsubmit: vi.fn() } });
    await fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    await fireEvent.keyDown(window, { key: "Escape", repeat: true });
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("retains focus on the newest poll option and the next one on removal", async () => {
    render(CreatePollModal, { props: { onclose: vi.fn(), onsubmit: vi.fn() } });
    await click("Добавить вариант");
    await tick();
    expect(document.activeElement).toBe(answer(3));
    await input(answer(3), "three");
    await click("Удалить вариант 2");
    await tick();
    expect(document.activeElement).toBe(answer(2));
    expect(answer(2).value).toBe("three");
  });

  it("prevents silently assigning another correct answer after deleting the selected one", async () => {
    const onsubmit = vi.fn();
    render(CreatePollModal, { props: { onclose: vi.fn(), onsubmit } });
    await input(screen.getByPlaceholderText("Задайте вопрос…"), "Which?");
    await click("Добавить вариант");
    for (const i of [1, 2, 3]) await input(answer(i), "a" + i);
    await fireEvent.click(screen.getByLabelText("Режим викторины"));
    await fireEvent.click(screen.getByLabelText("Правильный ответ 2"));
    await click("Удалить вариант 2");
    await click("Создать");
    expect(onsubmit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/правильный ответ/);
    const radio = screen.getByLabelText("Правильный ответ 1");
    expect(document.activeElement).toBe(radio);
    expect(radio.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    await fireEvent.click(screen.getByLabelText("Правильный ответ 1"));
    await click("Создать");
    expect(onsubmit).toHaveBeenCalledWith(expect.objectContaining({ options: ["a1", "a3"], correctOption: 0 }));
  });

  it("toggles markdown without damaging a split emoji selection", async () => {
    render(RichEditorModal, { props: { onclose: vi.fn(), onsend: vi.fn(), initial: "А🌍Б" } });
    const field = screen.getByLabelText("Текст Markdown") as HTMLTextAreaElement;
    field.setSelectionRange(2, 3);
    await click("Жирный");
    expect(field.value).toBe("А**🌍**Б");
    await click("Жирный");
    expect(field.value).toBe("А🌍Б");
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("🌍");
  });

  it("formats only once per shortcut, including on a Cyrillic layout", async () => {
    const onchange = vi.fn();
    render(RichEditorModal, { props: { onclose: vi.fn(), onsend: vi.fn(), initial: "Абв", onchange } });
    const field = screen.getByLabelText("Текст Markdown") as HTMLTextAreaElement;
    field.setSelectionRange(0, 3);
    const bold = { key: "и", code: "KeyB", ctrlKey: true };
    for (const skip of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { altKey: true }]) {
      await fireEvent.keyDown(field, { ...bold, ...skip });
    }
    expect(onchange).not.toHaveBeenCalled();
    await fireEvent.keyDown(field, bold);
    expect(field.value).toBe("**Абв**");
    expect(onchange.mock.calls).toEqual([["**Абв**"]]);
    await click("Жирный");
    expect(onchange.mock.calls).toEqual([["**Абв**"], ["Абв"]]);
    await fireEvent.keyDown(field, { key: "ш", code: "KeyI", ctrlKey: true });
    expect(field.value).toBe("_Абв_");
    expect(onchange).toHaveBeenCalledTimes(3);
  });

  it("rejects a too-long edit as a whole and clears the error on input", async () => {
    const onchange = vi.fn();
    const initial = "я".repeat(32768);
    render(RichEditorModal, { props: { onclose: vi.fn(), onsend: vi.fn(), initial, onchange } });
    const field = screen.getByLabelText("Текст Markdown") as HTMLTextAreaElement;
    field.setSelectionRange(0, 3);
    await click("Жирный");
    expect(field.value).toBe(initial);
    expect(onchange).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/не хватает места/);
    await input(field, "коротко");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onchange.mock.calls).toEqual([["коротко"]]);
  });

  it("formats whole selected lines without adding a blank first line", async () => {
    render(RichEditorModal, { props: { onclose: vi.fn(), onsend: vi.fn(), initial: "абв\nгде\nё" } });
    const field = screen.getByLabelText("Текст Markdown") as HTMLTextAreaElement;
    field.setSelectionRange(1, 8);
    await click("Список");
    expect(field.value).toBe("- абв\n- где\nё");
    await click("Список");
    expect(field.value).toBe("абв\nгде\nё");
  });
});
