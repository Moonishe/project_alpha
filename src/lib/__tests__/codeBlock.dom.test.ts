import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import RichText from "../RichText.svelte";
import { settings } from "../settings.svelte";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); settings.codeSyntaxHighlight = true; });
const callbacks = { onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn() };
describe("fenced code controls", () => {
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
