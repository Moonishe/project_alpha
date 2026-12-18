import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import ChatComposer from "./ChatComposer.svelte";

afterEach(cleanup);

it("reports native UTF-16 selection and composition without manufacturing input events", async () => {
  const oninput = vi.fn();
  const onselection = vi.fn();
  render(ChatComposer, { props: { value: "А🌍Б", oninput, onselection } });
  const field = screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  field.focus();
  field.setSelectionRange(1, 3);
  await fireEvent.select(field);
  expect(onselection).toHaveBeenLastCalledWith({ start: 1, end: 3, composing: false });
  await fireEvent.compositionStart(field);
  expect(onselection).toHaveBeenLastCalledWith({ start: 1, end: 3, composing: true });
  await fireEvent.compositionEnd(field);
  expect(onselection).toHaveBeenLastCalledWith({ start: 1, end: 3, composing: false });
  expect(oninput).not.toHaveBeenCalled();
  await fireEvent.input(field, { target: { value: "新しい" } });
  expect(oninput).toHaveBeenCalledOnce();
});

it("keeps oversized existing drafts editable while showing the limit state", () => {
  render(ChatComposer, { props: { value: "x".repeat(4200) } });
  const field = screen.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;
  expect(field.maxLength).toBe(4200);
  expect(document.querySelector(".composer-counter.danger")?.textContent).toBe("4200/4096");
});
