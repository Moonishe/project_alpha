import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import CreatePollModal from "../CreatePollModal.svelte";

describe("CreatePollModal", () => {
  afterEach(() => {
    cleanup();
  });

  it("validates minimum options, supports quiz mode, and submits trimmed payload", async () => {
    const onsubmit = vi.fn();
    const onclose = vi.fn();
    render(CreatePollModal, { props: { onsubmit, onclose } });

    const qInput = screen.getByPlaceholderText("Задайте вопрос…") as HTMLInputElement;
    await fireEvent.input(qInput, { target: { value: "  Язык?  " } });

    const opt1 = screen.getByPlaceholderText("Вариант 1") as HTMLInputElement;
    await fireEvent.input(opt1, { target: { value: "Rust" } });
    await fireEvent.click(screen.getByRole("button", { name: "Создать" }));

    expect(screen.getByRole("alert").textContent).toContain("минимум 2 варианта");
    expect(onsubmit).not.toHaveBeenCalled();

    const opt2 = screen.getByPlaceholderText("Вариант 2") as HTMLInputElement;
    await fireEvent.input(opt2, { target: { value: "TypeScript" } });

    // Add a 3rd option and toggle Quiz mode, selecting option 1 as correct
    await fireEvent.click(screen.getByRole("button", { name: "Добавить вариант" }));
    const opt3 = screen.getByPlaceholderText("Вариант 3") as HTMLInputElement;
    await fireEvent.input(opt3, { target: { value: "Go" } });

    const quizCheckbox = screen.getByLabelText("Режим викторины") as HTMLInputElement;
    await fireEvent.click(quizCheckbox);

    await fireEvent.click(screen.getByRole("button", { name: "Создать" }));

    expect(onsubmit).toHaveBeenCalledWith({
      question: "Язык?",
      options: ["Rust", "TypeScript", "Go"],
      anonymous: true,
      multipleChoice: false,
      quiz: true,
      correctOption: 0,
    });

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("maps duplicate and blank-prefixed quiz option indices accurately", async () => {
    const onsubmit = vi.fn();
    render(CreatePollModal, { props: { onsubmit, onclose: vi.fn() } });

    await fireEvent.input(screen.getByPlaceholderText("Задайте вопрос…"), {
      target: { value: "Quiz?" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Добавить вариант" }));
    await fireEvent.click(screen.getByRole("button", { name: "Добавить вариант" }));

    // Option 1 blank, Option 2 & 3 have duplicate text "Same", Option 4 "Other", mark Option 3 as correct.
    await fireEvent.input(screen.getByPlaceholderText("Вариант 1"), { target: { value: "   " } });
    await fireEvent.input(screen.getByPlaceholderText("Вариант 2"), { target: { value: "Same" } });
    await fireEvent.input(screen.getByPlaceholderText("Вариант 3"), { target: { value: "Same" } });
    await fireEvent.input(screen.getByPlaceholderText("Вариант 4"), { target: { value: "Other" } });

    await fireEvent.click(screen.getByLabelText("Режим викторины"));
    const radios = screen.getAllByRole("radio");
    await fireEvent.click(radios[2]);
    await fireEvent.click(screen.getByRole("button", { name: "Создать" }));

    expect(onsubmit).toHaveBeenCalledWith({
      question: "Quiz?",
      options: ["Same", "Same", "Other"],
      anonymous: true,
      multipleChoice: false,
      quiz: true,
      correctOption: 1,
    });
  });
});
