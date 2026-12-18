import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import MessageSummary from "../MessageSummary.svelte";
import type { AiTextResult } from "../ipc";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

async function settle() {
  for (let i = 0; i < 4; i++) { await tick(); flushSync(); await Promise.resolve(); }
}

function makeCache() {
  return { generation: 0, values: new Map<string, AiTextResult>(), pending: new Map<string, Promise<AiTextResult>>() };
}

function props(cache: ReturnType<typeof makeCache>, overrides = {}) {
  return {
    slot: "111", peerId: 7, messageId: 9, revision: "rev-1", requested: false, cache,
    onrequest: vi.fn(), onhide: vi.fn(), oncopy: vi.fn(), onlink: vi.fn(), onmention: vi.fn(), onmentionid: vi.fn(),
    ...overrides,
  };
}

describe("virtualized message summaries", () => {
  beforeEach(() => { stubCommand("summarize_message", { text: "Краткий ответ", entities: [] }); });
  afterEach(() => cleanup());

  it("shares one in-flight request and restores the result after a virtualized remount", async () => {
    const late = deferredInvoke<AiTextResult>("summarize_message");
    const cache = makeCache();
    const first = render(MessageSummary, { props: props(cache) });
    const second = render(MessageSummary, { props: props(cache) });

    await fireEvent.click(first.container.querySelector<HTMLButtonElement>('button')!);
    await fireEvent.click(second.container.querySelector<HTMLButtonElement>('button')!);
    expect(callsOf("summarize_message")).toHaveLength(1);
    late.resolve({ text: "Краткий ответ", entities: [] });
    await settle();
    expect(first.container.textContent).toContain("Краткий ответ");
    expect(second.container.textContent).toContain("Краткий ответ");

    first.unmount();
    second.unmount();
    const restored = render(MessageSummary, { props: props(cache, { requested: true }) });
    await settle();
    expect(restored.container.textContent).toContain("Краткий ответ");
    expect(callsOf("summarize_message")).toHaveLength(1);
  });
});
