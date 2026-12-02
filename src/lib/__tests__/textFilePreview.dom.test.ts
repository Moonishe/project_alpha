import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { activateAccount } from "../ipc";
import TextFilePreview, { clearTextPreviewCache } from "../TextFilePreview.svelte";
import { settings } from "../settings.svelte";
import { callsOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

const observers: Array<{ cb: IntersectionObserverCallback; el: Element }> = [];
const prevAutoload = settings.autoloadImages;

beforeEach(() => {
  clearTextPreviewCache();
  resetTauriMock();
  activateAccount("1");
  settings.autoloadImages = true;
  observers.length = 0;
  vi.stubGlobal(
    "IntersectionObserver",
    class MockIntersectionObserver {
      private cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        observers.push({ cb: this.cb, el });
      }
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    },
  );
  stubCommand("read_text_preview", () => ({
    text: "Write-Output 'ok'\n",
    truncated: false,
    totalBytes: 18,
    ext: "ps1",
  }));
});

afterEach(() => {
  settings.autoloadImages = prevAutoload;
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("TextFilePreview autoload gating", () => {
  it("does not download preview on scroll when autoloadImages is off, but allows manual click", async () => {
    vi.useFakeTimers();
    settings.autoloadImages = false;

    const { getByRole, findByText } = render(TextFilePreview, {
      props: {
        peerId: 1001,
        messageId: 77,
        slot: "1",
        fileName: "setup.ps1",
      },
    });

    for (const item of observers) {
      item.cb(
        [{ isIntersecting: true, target: item.el } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
    await vi.advanceTimersByTimeAsync(250);
    expect(callsOf("read_text_preview")).toHaveLength(0);

    vi.useRealTimers();
    await fireEvent.click(getByRole("button", { name: "Предпросмотр setup.ps1" }));
    expect(callsOf("read_text_preview")).toHaveLength(1);
    expect((callsOf("read_text_preview")[0]?.args[0] as { background?: boolean })?.background).toBe(false);
    expect(await findByText(/Write-Output/)).toBeTruthy();
  });

  it("passes background=true on scroll autoload when enabled", async () => {
    vi.useFakeTimers();
    settings.autoloadImages = true;

    render(TextFilePreview, {
      props: {
        peerId: 1002,
        messageId: 88,
        slot: "1",
        fileName: "notes.txt",
      },
    });

    for (const item of observers) {
      item.cb(
        [{ isIntersecting: true, target: item.el } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(callsOf("read_text_preview")).toHaveLength(1);
    expect((callsOf("read_text_preview")[0]?.args[0] as { background?: boolean })?.background).toBe(true);
  });
});
