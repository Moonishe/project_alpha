import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import InlineBotOverlay from "../InlineBotOverlay.svelte";
import InlineBotTile from "../InlineBotTile.svelte";
import type { InlineBotPage, InlineBotResult } from "../ipc";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
const observers: TestObserver[] = [];
class TestObserver {
  elements: Element[] = [];
  constructor(public callback: IntersectionObserverCallback) { observers.push(this); }
  observe(element: Element) { this.elements.push(element); }
  unobserve(element: Element) { this.elements = this.elements.filter(e => e !== element); }
  disconnect() { this.elements = []; }
}
const result = (id: string, title = id): InlineBotResult => ({ id, title, kind: "article", description: "Ответ бота", url: null, hasThumb: false, animated: false, width: 0, height: 0 });
const page = (results = [result("a"), result("b")], extra: Partial<InlineBotPage> = {}): InlineBotPage => ({ queryId: "9223372036854775807", nextOffset: null, gallery: false, switchPm: null, switchWebview: null, results, ...extra });
const props = (extra = {}) => ({ text: "@gif cat", slot: "111", peerId: 7, onreplace: vi.fn(), onselect: vi.fn(async () => {}), onopenchat: vi.fn(), onopenwebview: vi.fn(), ...extra });
async function settle() { for (let i = 0; i < 4; i++) { await tick(); flushSync(); await Promise.resolve(); } }
async function debounce() { await settle(); await vi.advanceTimersByTimeAsync(225); await settle(); }
beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); observers.length = 0; vi.stubGlobal("IntersectionObserver", TestObserver); stubCommand("query_inline_bot", page()); stubCommand("cancel_inline_bot_query", undefined); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("inline bot composer", () => {
  it("debounces only a leading bot query and sends the selected opaque query ID through keyboard navigation", async () => {
    const config = props({ text: "ordinary @gif cat" });
    const view = render(InlineBotOverlay, { props: config });
    await debounce(); expect(callsOf("query_inline_bot")).toHaveLength(0);
    await view.rerender({ ...config, text: "@gif cat" });
    await debounce();
    expect(callsOf("query_inline_bot")[0].args[0]).toMatchObject({ slot: "111", botUsername: "gif", peerId: 7, query: "cat", offset: "" });
    const root = view.getByRole("dialog", { name: "Результаты inline-бота" });
    await fireEvent.keyDown(root, { key: "ArrowDown" });
    await fireEvent.keyDown(root, { key: "Enter" }); await settle();
    expect(config.onselect).toHaveBeenCalledWith("9223372036854775807", result("b"), "gif");
    expect(view.queryByRole("dialog")).toBeNull();
  });

  it("leaves Enter and Shift+Enter to the composer when no result can be selected", async () => {
    stubCommand("query_inline_bot", page([]));
    const config = props(); const view = render(InlineBotOverlay, { props: config }); await debounce();
    const root = view.getByRole("dialog", { name: "Результаты inline-бота" });
    expect(await fireEvent.keyDown(root, { key: "Enter" })).toBe(true);
    expect(await fireEvent.keyDown(root, { key: "Enter", shiftKey: true })).toBe(true);
    expect(config.onselect).not.toHaveBeenCalled();
    expect(view.getByRole("dialog", { name: "Результаты inline-бота" })).toBeTruthy();
  });

  it("keeps grid selection valid when ArrowUp moves farther than the result count", async () => {
    stubCommand("query_inline_bot", page([result("a"), result("b")], { gallery: true }));
    const config = props(); const view = render(InlineBotOverlay, { props: config }); await debounce();
    const root = view.getByRole("dialog", { name: "Результаты inline-бота" });
    await fireEvent.keyDown(root, { key: "ArrowUp" }); await settle();
    expect(view.container.querySelectorAll('button[aria-pressed="true"]')).toHaveLength(1);
  });

  it("cancels a replaced request and ignores its response after switching accounts", async () => {
    const late = deferredInvoke<InlineBotPage>("query_inline_bot");
    const config = props(); const view = render(InlineBotOverlay, { props: config });
    await debounce();
    await view.rerender({ ...config, slot: "222", text: "@gif dog" }); await debounce();
    expect(callsOf("cancel_inline_bot_query")[0].args[0]).toMatchObject({ slot: "111" });
    late.resolve(page([result("private", "Old account result")])); await settle();
    expect(view.queryByText("Old account result")).toBeNull();
    expect(callsOf("query_inline_bot")[1].args[0]).toMatchObject({ slot: "222", query: "dog" });
  });

  it("keeps pagination query IDs with their individual results and deduplicates repeated entries", async () => {
    stubCommand("query_inline_bot", (args: unknown[]) => (args[0] as { offset: string }).offset ? page([result("b"), result("c")], { queryId: "2" }) : page(undefined, { nextOffset: "next" }));
    const config = props(); const view = render(InlineBotOverlay, { props: config }); await debounce();
    await fireEvent.click(view.getByRole("button", { name: "Показать ещё" })); await settle();
    expect(view.getAllByRole("button", { name: /^Статья:/ })).toHaveLength(3);
    await fireEvent.click(view.getByRole("button", { name: "Статья: c" })); await settle();
    expect(config.onselect).toHaveBeenCalledWith("2", result("c"), "gif");
  });

  it("stops pagination when an inline bot repeats a previously loaded cursor", async () => {
    stubCommand("query_inline_bot", (args: unknown[]) => (args[0] as { offset: string }).offset
      ? page([], { nextOffset: "loop" })
      : page([], { nextOffset: "loop" }));
    const view = render(InlineBotOverlay, { props: props() }); await debounce();
    await fireEvent.click(view.getByRole("button", { name: "Показать ещё" })); await settle();
    expect(callsOf("query_inline_bot")).toHaveLength(2);
    expect(view.queryByRole("button", { name: "Показать ещё" })).toBeNull();
  });

  it("caps successful empty-page cursor chains", async () => {
    stubCommand("query_inline_bot", (args: unknown[]) => {
      const offset = (args[0] as { offset: string }).offset;
      return page([], { nextOffset: `next-${offset || "start"}` });
    });
    const view = render(InlineBotOverlay, { props: props() }); await debounce();
    for (let index = 0; index < 40; index++) {
      const more = view.queryByRole("button", { name: "Показать ещё" });
      if (!more) break;
      await fireEvent.click(more); await settle();
    }
    expect(callsOf("query_inline_bot")).toHaveLength(32);
    expect(view.queryByRole("button", { name: "Показать ещё" })).toBeNull();
  });

  it("does not navigate after a StartBot response belongs to an older chat", async () => {
    stubCommand("query_inline_bot", page([], { switchPm: { text: "Открыть бота", value: "start" } }));
    const late = deferredInvoke<number>("start_inline_bot");
    const config = props(); const view = render(InlineBotOverlay, { props: config }); await debounce();
    await fireEvent.click(view.getByRole("button", { name: "Открыть бота" }));
    await view.rerender({ ...config, peerId: 8 }); await settle();
    late.resolve(42); await settle(); expect(config.onopenchat).not.toHaveBeenCalled();
  });

  it("does not download a thumbnail before visibility and drops a late thumbnail from another account", async () => {
    const late = deferredInvoke<[string, string]>("inline_bot_result_media");
    stubCommand("inline_bot_result_media", null);
    const config = { slot: "111", peerId: 7, queryId: "1", result: { ...result("a"), hasThumb: true }, pool: null, onclick: vi.fn(), onfocus: vi.fn() };
    const view = render(InlineBotTile, { props: config }); await settle();
    expect(callsOf("inline_bot_result_media")).toHaveLength(0);
    const first = observers[0];
    first.callback([{ target: first.elements[0], isIntersecting: true } as IntersectionObserverEntry], first as unknown as IntersectionObserver); await settle();
    expect(callsOf("inline_bot_result_media")[0].args[0]).toMatchObject({ slot: "111", peerId: 7, queryId: "1", resultId: "a", animated: false });
    await view.rerender({ ...config, slot: "222" }); await settle();
    late.resolve(["asset://private.jpg", "jpg"]); await settle();
    expect(view.container.querySelector("img")).toBeNull();
  });
});
