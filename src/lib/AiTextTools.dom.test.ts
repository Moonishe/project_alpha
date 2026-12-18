import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
vi.mock("./ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ipc")>();
  return { ...actual, api: { ...actual.api, composeTextWithAi: vi.fn() } };
});
import { api, type AiTextResult } from "./ipc";
import AiTextTools from "./AiTextTools.svelte";

const value: AiTextResult = { text: "Исправленный текст", entities: [] };
const props = () => ({ slot: "first", text: "Исходный текст", enabled: true, provider: "Local LLM", onapply: vi.fn(), onclose: vi.fn() });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const generate = () => fireEvent.click(screen.getByRole("button", { name: "Подготовить вариант" }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe("AI draft privacy and application", () => {
  it("waits for explicit opt-in and an explicit generate action", async () => {
    const base = props();
    const view = render(AiTextTools, { props: { ...base, enabled: false } });
    await tick();
    expect(api.composeTextWithAi).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Подготовить вариант" }) as HTMLButtonElement).disabled).toBe(true);
    await view.rerender(base);
    expect(api.composeTextWithAi).not.toHaveBeenCalled();
    vi.mocked(api.composeTextWithAi).mockResolvedValueOnce(value);
    await generate();
    expect(api.composeTextWithAi).toHaveBeenCalledExactlyOnceWith("first", "Исходный текст", [], { kind: "proofread" });
    expect(base.onapply).not.toHaveBeenCalled();
    expect(screen.getByText("Исправленный текст")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Применить к черновику" }));
    expect(base.onapply).toHaveBeenCalledExactlyOnceWith(value, "Исходный текст");
  });

  it.each(["slot", "text", "enabled"] as const)("discards an in-flight result when %s changes", async field => {
    const pending = deferred<AiTextResult>();
    vi.mocked(api.composeTextWithAi).mockReturnValueOnce(pending.promise);
    const base = props();
    const view = render(AiTextTools, { props: base });
    await generate();
    const next = { ...base, [field]: field === "enabled" ? false : field === "slot" ? "second" : "Другой текст" };
    await view.rerender(next);
    pending.resolve(value);
    await tick();
    expect(screen.queryByText("Исправленный текст")).toBeNull();
    expect(screen.queryByRole("button", { name: "Применить к черновику" })).toBeNull();
    expect(base.onapply).not.toHaveBeenCalled();
  });

  it("keeps the sheet open during IME cancellation and held Escape", async () => {
    const base = props();
    render(AiTextTools, { props: base });
    await fireEvent.keyDown(window, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
    await fireEvent.keyDown(window, { key: "Escape", repeat: true });
    expect(base.onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(base.onclose).toHaveBeenCalledTimes(1);
  });

  it("leaves Escape to a security overlay above the editor", async () => {
    const base = props();
    render(AiTextTools, { props: base });
    const curtain = document.createElement("div");
    curtain.className = "security-curtain";
    document.body.append(curtain);
    try {
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(base.onclose).not.toHaveBeenCalled();
    } finally { curtain.remove(); }
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(base.onclose).toHaveBeenCalledTimes(1);
  });
});
