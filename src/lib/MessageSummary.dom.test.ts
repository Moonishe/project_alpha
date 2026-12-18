import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
vi.mock("./ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ipc")>();
  return { ...actual, api: { ...actual.api, summarizeMessage: vi.fn() } };
});
import { api, type AiTextResult } from "./ipc";
import MessageSummary from "./MessageSummary.svelte";

const value: AiTextResult = { text: "Короткий пересказ", entities: [] };
const props = () => ({ slot: "first", peerId: 10, messageId: 11, revision: "original", requested: false,
  cache: { generation: 0, values: new Map<string, AiTextResult>(), pending: new Map<string, Promise<AiTextResult>>() },
  onrequest: vi.fn(), onhide: vi.fn(), oncopy: vi.fn(), onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn() });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe("message summary scope", () => {
  it("does not send a request until the user asks and copies only the visible summary", async () => {
    const base = props();
    render(MessageSummary, { props: base });
    await tick();
    expect(api.summarizeMessage).not.toHaveBeenCalled();
    vi.mocked(api.summarizeMessage).mockResolvedValueOnce(value);
    await fireEvent.click(screen.getByRole("button", { name: "Кратко пересказать" }));
    expect(api.summarizeMessage).toHaveBeenCalledExactlyOnceWith(10, 11, "first");
    expect(base.oncopy).not.toHaveBeenCalled();
    expect(screen.getByText("Короткий пересказ")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Копировать пересказ" }));
    expect(base.oncopy).toHaveBeenCalledExactlyOnceWith("Короткий пересказ");
    await fireEvent.click(screen.getByRole("button", { name: "Скрыть" }));
    expect(screen.queryByText("Короткий пересказ")).toBeNull();
    expect(base.onhide).toHaveBeenCalledTimes(1);
  });

  it.each(["slot", "peerId", "messageId", "revision"] as const)("drops a late summary when %s changes", async field => {
    const old = deferred<AiTextResult>();
    const current = deferred<AiTextResult>();
    vi.mocked(api.summarizeMessage).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const base = { ...props(), requested: true };
    const view = render(MessageSummary, { props: base });
    await tick();
    const next = { ...base, [field]: field === "slot" ? "second" : field === "revision" ? "edited" : 20 };
    await view.rerender(next);
    expect(api.summarizeMessage).toHaveBeenCalledTimes(2);
    old.resolve({ text: "Старый приватный пересказ", entities: [] });
    await tick();
    expect(screen.queryByText("Старый приватный пересказ")).toBeNull();
    current.resolve(value);
    await tick();
    expect(await screen.findByText("Короткий пересказ")).toBeTruthy();
    expect(api.summarizeMessage).toHaveBeenCalledTimes(2);
  });
});
