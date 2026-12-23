import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import LinkPreviewBar from "../LinkPreviewBar.svelte";
import { previewDefaults } from "../linkPreview";
import { callsOf, stubCommand } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

async function settle() {
  for (let i = 0; i < 4; i++) { await tick(); flushSync(); await Promise.resolve(); }
}

describe("link preview controls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubCommand("link_preview", { url: "https://example.org", site: "Example", title: "Title", description: "Description" });
  });

  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it("does not fetch again when only display settings change", async () => {
    const options = previewDefaults("https://example.org");
    const onchange = vi.fn();
    const props = { slot: "111", options, onchange };
    const view = render(LinkPreviewBar, { props });
    await settle();
    await vi.advanceTimersByTimeAsync(425);
    await settle();
    expect(callsOf("link_preview")).toHaveLength(1);

    await fireEvent.click(view.getByRole("button", { name: "Под текстом" }));
    const nextOptions = onchange.mock.calls[0][0];
    await view.rerender({ ...props, options: nextOptions });
    await settle();
    await vi.advanceTimersByTimeAsync(425);
    await settle();
    expect(callsOf("link_preview")).toHaveLength(1);
  });

  it("keeps the controls renderable and skips IPC when the stored URL is malformed", async () => {
    const malformed = "https://[unfinished";
    const view = render(LinkPreviewBar, {
      props: { slot: "111", options: previewDefaults(malformed), onchange: vi.fn() },
    });
    await settle();

    expect(view.container.textContent).toContain(malformed);
    expect(view.getByRole("button", { name: "Скрыть" })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(500);
    expect(callsOf("link_preview")).toHaveLength(0);
  });
});
