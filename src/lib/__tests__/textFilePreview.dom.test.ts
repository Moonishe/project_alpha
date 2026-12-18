import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { activateAccount, forgetMediaUrls } from "../ipc";
import TextFilePreview, { clearTextPreviewCache } from "../TextFilePreview.svelte";
import { settings } from "../settings.svelte";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";

const observers: Array<{ cb: IntersectionObserverCallback; el: Element }> = [];
const prevAutoload = settings.autoloadImages;

function normalizedPreviewText(container: HTMLElement): string | null {
  const code = container.querySelector<HTMLElement>(".tfp-code");
  return code?.textContent?.replace(/\s+/g, " ").trim() ?? null;
}

async function waitForPreviewText(container: HTMLElement, expected: string) {
  await waitFor(() => expect(normalizedPreviewText(container)).toBe(expected));
}

async function waitForPreviewClear(container: HTMLElement) {
  await waitFor(() => expect(normalizedPreviewText(container)).toBeNull());
}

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
  it("refreshes a replaced attachment with the same name and size", async () => {
    settings.autoloadImages = false;
    const props = { peerId: 1002, messageId: 91, slot: "1", fileName: "notes.txt", edited: true, revision: 1 };
    const view = render(TextFilePreview, { props });
    const load = () => fireEvent.click(view.getByRole("button", { name: "Предпросмотр notes.txt" }));
    await load();
    await waitForPreviewText(view.container, "Write-Output 'ok'");
    await view.rerender({ revision: 2 });
    await waitForPreviewClear(view.container);
    await load();
    await waitForPreviewText(view.container, "Write-Output 'ok'");
    expect(callsOf("read_text_preview")).toHaveLength(2);
  });

  it("shares an outstanding manual load across remounts within one account", async () => {
    settings.autoloadImages = false;
    const pending = deferredInvoke("read_text_preview");
    const props = { peerId: 1002, messageId: 88, slot: "1", fileName: "notes.txt" };
    const first = render(TextFilePreview, { props });
    await fireEvent.click(first.getByRole("button", { name: "Предпросмотр notes.txt" }));
    first.unmount();
    const next = render(TextFilePreview, { props });
    await fireEvent.click(next.getByRole("button", { name: "Предпросмотр notes.txt" }));
    expect(callsOf("read_text_preview")).toHaveLength(1);
    pending.resolve({ text: "fixture-result", ext: "txt", totalBytes: 14, truncated: false });
    await waitForPreviewText(next.container, "fixture-result");
  });

  it("ignores an already queued observer callback after leaving the chat", async () => {
    vi.useFakeTimers();
    const view = render(TextFilePreview, {
      props: { peerId: 1002, messageId: 101, slot: "1", fileName: "notes.txt" },
    });
    const first = observers[0];
    view.unmount();
    first.cb([{ isIntersecting: true, target: first.el } as IntersectionObserverEntry], {} as IntersectionObserver);
    await vi.advanceTimersByTimeAsync(200);
    expect(callsOf("read_text_preview")).toHaveLength(0);
  });

  it("ignores a late intersection for the previous file and waits for the current one", async () => {
    vi.useFakeTimers();
    const view = render(TextFilePreview, {
      props: { peerId: 1002, messageId: 102, slot: "1", fileName: "notes.txt" },
    });
    const first = observers[0];
    await view.rerender({ messageId: 103 });
    const current = observers.at(-1)!;
    expect(first).not.toBe(current);
    first.cb([{ isIntersecting: true, target: first.el } as IntersectionObserverEntry], {} as IntersectionObserver);
    await vi.advanceTimersByTimeAsync(200);
    expect(callsOf("read_text_preview")).toHaveLength(0);
    current.cb([{ isIntersecting: true, target: current.el } as IntersectionObserverEntry], {} as IntersectionObserver);
    await vi.advanceTimersByTimeAsync(200);
    expect(callsOf("read_text_preview")[0].args[0]).toMatchObject({ messageId: 103 });
  });

  it("does not download preview on scroll when autoloadImages is off, but allows manual click", async () => {
    vi.useFakeTimers();
    settings.autoloadImages = false;

    const view = render(TextFilePreview, {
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
    await fireEvent.click(view.getByRole("button", { name: "Предпросмотр setup.ps1" }));
    expect(callsOf("read_text_preview")).toHaveLength(1);
    expect((callsOf("read_text_preview")[0]?.args[0] as { background?: boolean })?.background).toBe(false);
    await waitForPreviewText(view.container, "Write-Output 'ok'");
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

  it("clears mounted previews, in-flight loads, and cached results for the cleared slot on forgetMediaUrls", async () => {
    settings.autoloadImages = false;
    let version = 0;
    stubCommand("read_text_preview", () => ({
      text: `content-v${++version}\n`,
      truncated: false,
      totalBytes: 12,
      ext: "txt",
    }));

    const slotA = render(TextFilePreview, {
      props: { peerId: 2001, messageId: 11, slot: "1", fileName: "a.txt" },
    });
    const slotB = render(TextFilePreview, {
      props: { peerId: 2001, messageId: 12, slot: "2", fileName: "b.txt" },
    });

    await fireEvent.click(slotA.getByRole("button", { name: "Предпросмотр a.txt" }));
    await waitForPreviewText(slotA.container, "content-v1");

    activateAccount("2");
    await fireEvent.click(slotB.getByRole("button", { name: "Предпросмотр b.txt" }));
    await waitForPreviewText(slotB.container, "content-v2");

    // Clearing slot 1 wipes mounted slot 1 preview, leaves slot 2 untouched.
    forgetMediaUrls("1");
    await waitForPreviewClear(slotA.container);
    expect(normalizedPreviewText(slotB.container)).toBe("content-v2");

    // Remounting slot 1 fetches fresh content instead of serving old cached text.
    slotA.unmount();
    activateAccount("1");
    const slotARemount = render(TextFilePreview, {
      props: { peerId: 2001, messageId: 11, slot: "1", fileName: "a.txt" },
    });
    await fireEvent.click(slotARemount.getByRole("button", { name: "Предпросмотр a.txt" }));
    await waitForPreviewText(slotARemount.container, "content-v3");

    // In-flight load cancelled by global forgetMediaUrls neither renders nor repopulates cache.
    const pending = deferredInvoke("read_text_preview");
    const slotC = render(TextFilePreview, {
      props: { peerId: 2001, messageId: 13, slot: "1", fileName: "c.txt" },
    });
    await fireEvent.click(slotC.getByRole("button", { name: "Предпросмотр c.txt" }));
    forgetMediaUrls();
    pending.resolve({ text: "stale-in-flight\n", truncated: false, totalBytes: 16, ext: "txt" });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(normalizedPreviewText(slotC.container)).toBeNull();
    expect(normalizedPreviewText(slotB.container)).toBeNull();
  });
});
