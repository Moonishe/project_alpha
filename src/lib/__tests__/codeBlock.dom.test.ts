import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import RichText from "../RichText.svelte";
import CodeBlock from "../CodeBlock.svelte";
import { settings } from "../settings.svelte";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); settings.codeSyntaxHighlight = true; });
const callbacks = { onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn() };
describe("fenced code controls", () => {
  it("reports a failed retry even while the previous success is still visible", async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const view = render(CodeBlock, { props: { text: "first" } });
    const button = view.getByRole("button", { name: "Копировать код" });
    await fireEvent.click(button);
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("Скопировано"));
    await fireEvent.click(button);
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("Не удалось скопировать"));
  });

  it("ignores a pending copy when the block has been replaced", async () => {
    let finish!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const view = render(CodeBlock, { props: { text: "first" } });
    await fireEvent.click(view.getByRole("button", { name: "Копировать код" }));
    await view.rerender({ text: "second" });
    finish();
    await Promise.resolve();
    await tick();
    await waitFor(() => expect(view.getByRole("status").textContent).toBe(""));
  });

  it("keeps the latest failure when an older copy succeeds late", async () => {
    let finish!: () => void;
    const writeText = vi.fn().mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }))
      .mockRejectedValueOnce(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const view = render(CodeBlock, { props: { text: "first" } });
    const button = view.getByRole("button", { name: "Копировать код" });
    await fireEvent.click(button);
    await fireEvent.click(button);
    finish();
    await Promise.resolve();
    await tick();
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("Не удалось скопировать"));
  });

  it("uses the Telegram language, changes the lexer locally and copies the original code", async () => {
    const text = "def hello():\n  return 42";
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const { container, getByRole } = render(RichText, { props: { text, entities: [{ kind: "pre", offset: 0, length: text.length, target: "python" }], ...callbacks } });
    expect((getByRole("combobox", { name: "Язык кода" }) as HTMLSelectElement).value).toBe("python");
    expect(container.querySelector(".tok-kw")?.textContent).toBe("def");
    const language = getByRole("combobox") as HTMLSelectElement;
    for (const option of language.options) option.selected = option.value === "json";
    await fireEvent.change(language);
    expect(container.querySelector(".tok-kw")).toBeNull();
    await fireEvent.click(getByRole("button", { name: "Копировать код" }));
    expect(writeText).toHaveBeenCalledWith(text);
    expect(getByRole("status").textContent).toBe("Скопировано");
    settings.codeSyntaxHighlight = false; await tick();
    expect(container.querySelector('[class^="tok-"]')).toBeNull();
    expect(container.querySelector(".code-body")?.textContent).toBe(text);
  });
});
