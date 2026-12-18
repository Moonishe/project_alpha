import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
vi.mock("./ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ipc")>();
  return { ...actual, api: { ...actual.api, linkPreview: vi.fn() } };
});
import { api } from "./ipc";
import LinkPreviewBar from "./LinkPreviewBar.svelte";
import { previewDefaults } from "./linkPreview";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });
describe("link preview controls", () => {
  it("debounces and ignores a late response from a previous account", async () => {
    vi.useFakeTimers();
    let resolveOld!: (value: {url: string; site: string; title: string; description: string}) => void;
    vi.mocked(api.linkPreview).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ url: "https://second.test", title: "Current account", site: "", description: "" });
    const view = render(LinkPreviewBar, { props: { slot: "one", options: previewDefaults("https://first.test"), onchange: vi.fn() } });
    await tick();
    await vi.advanceTimersByTimeAsync(399);
    expect(api.linkPreview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await view.rerender({ slot: "two", options: previewDefaults("https://second.test"), onchange: vi.fn() });
    await vi.advanceTimersByTimeAsync(400);
    resolveOld({ url: "https://first.test", title: "Old private account", site: "", description: "" });
    await tick();
    expect(screen.queryByText("Old private account")).toBeNull();
    expect(screen.getByText("Current account")).toBeTruthy();
  });
  it("does not resolve a hidden preview and preserves choices through controls", async () => {
    vi.useFakeTimers();
    const onchange = vi.fn();
    render(LinkPreviewBar, { props: { slot: "one", options: { ...previewDefaults("https://example.com"), disabled: true, aboveText: true, mediaSize: "small" }, onchange } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.linkPreview).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Показать" }));
    expect(onchange).toHaveBeenCalledWith({ url: "https://example.com", disabled: false, aboveText: true, mediaSize: "small" });
  });
  it("clears resolved details when the next account hides its preview", async () => {
    vi.useFakeTimers();
    vi.mocked(api.linkPreview).mockResolvedValueOnce({ url: "https://first.test", title: "First account", site: "", description: "Private first-account description" });
    const view = render(LinkPreviewBar, { props: { slot: "one", options: previewDefaults("https://first.test"), onchange: vi.fn() } });
    await vi.advanceTimersByTimeAsync(400);
    await tick();
    expect(screen.getByText("Private first-account description")).toBeTruthy();
    await view.rerender({ slot: "two", options: { ...previewDefaults("https://second.test"), disabled: true }, onchange: vi.fn() });
    await tick();
    expect(screen.queryByText("Private first-account description")).toBeNull();
    expect(screen.getByText("https://second.test")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.linkPreview).toHaveBeenCalledTimes(1);
  });
});
