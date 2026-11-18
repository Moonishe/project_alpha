import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount } from "../../lib/ipc";
import { mountChat, settle, typeDraft } from "../../lib/test-setup/chat";

function onlyDraftCall(view: ReturnType<typeof mountChat>) {
  expect(view.handlers.ondraft).toHaveBeenCalledTimes(1);
  return view.handlers.ondraft.mock.calls[0] as [
    string,
    { slot: string; peerId: number; text: string; revision: number },
  ];
}

describe("Chat draft identity and debounce", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("debounces typing into one publish carrying the captured slot and peer", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    typeDraft("hello draft");
    await settle();
    expect(view.handlers.ondraft).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(399);
    expect(view.handlers.ondraft).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await settle();

    const [text, update] = onlyDraftCall(view);
    expect(text).toBe("hello draft");
    expect(update).toMatchObject({ slot: "111", peerId: 7, text: "hello draft" });
    expect(update.revision).toBeGreaterThan(0);
  });

  it("flushes the pending draft synchronously on pagehide", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    typeDraft("before unload");
    await settle();
    expect(view.handlers.ondraft).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("pagehide"));

    const [text, update] = onlyDraftCall(view);
    expect(text).toBe("before unload");
    expect(update).toMatchObject({ slot: "111", peerId: 7, text: "before unload" });

    // The pending debounce timer was cancelled, not doubled.
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.handlers.ondraft).toHaveBeenCalledTimes(1);
  });

  it("saves only the captured slot:peer on a same-account chat close", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    typeDraft("close me");
    view.unmount();

    const [text, update] = onlyDraftCall(view);
    expect(text).toBe("close me");
    expect(update).toMatchObject({ slot: "111", peerId: 7, text: "close me" });
  });

  it("does not resurrect a purged draft when logout switched the epoch before unmount", async () => {
    const view = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();

    typeDraft("secret draft");
    await settle();

    // Logout/account switch invalidates the draft job before the keyed
    // replacement unmounts this chat.
    activateAccount("222");
    view.unmount();

    expect(view.handlers.ondraft).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(view.handlers.ondraft).not.toHaveBeenCalled();
  });

  it("does not mix identities when a keyed A -> B replacement happens", async () => {
    const first = mountChat({ slot: "111", dialog: { id: 7 } });
    await settle();
    typeDraft("draft a");
    first.unmount();

    const [aText, aUpdate] = onlyDraftCall(first);
    expect(aText).toBe("draft a");
    expect(aUpdate).toMatchObject({ slot: "111", peerId: 7 });

    const second = mountChat({ slot: "222", dialog: { id: 9 } });
    await settle();
    typeDraft("draft b");
    second.unmount();

    const [bText, bUpdate] = onlyDraftCall(second);
    expect(bText).toBe("draft b");
    expect(bUpdate).toMatchObject({ slot: "222", peerId: 9 });

    // The first chat's cleanup never saw the second account's identity.
    for (const [, update] of first.handlers.ondraft.mock.calls) {
      expect(update?.slot).toBe("111");
      expect(update?.peerId).toBe(7);
    }
  });
});