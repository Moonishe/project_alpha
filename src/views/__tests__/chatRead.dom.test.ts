import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { mountChat, settle, switchDuring } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, lastCallOf } from "../../lib/test-setup/tauri";

describe("Chat markRead lifecycle", () => {
  it("does not send a receipt while the document is hidden", async () => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });

    const view = mountChat({
      slot: "111",
      dialog: { unread: 2 },
      cached: [makeMessage(1)],
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("does not send a receipt when the window is not focused", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);

    const view = mountChat({
      slot: "111",
      dialog: { unread: 2 },
      cached: [makeMessage(1)],
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("sends one receipt and reports onread on the current account", async () => {
    const view = mountChat({
      slot: "111",
      dialog: { unread: 1 },
      cached: [makeMessage(1)],
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(1);
    expect(lastCallOf("mark_read")?.args[0]).toEqual({ slot: "111", peerId: 7 });
    expect(view.handlers.onread).toHaveBeenCalledTimes(1);
    expect(view.handlers.onread).toHaveBeenCalledWith(7);
  });

  it("drops onread when the account switched while mark_read was in flight", async () => {
    const receipt = deferredInvoke("mark_read");
    const view = mountChat({
      slot: "111",
      dialog: { unread: 1 },
      cached: [makeMessage(1)],
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(1);

    const switched = switchDuring(receipt.promise, "222");
    receipt.resolve(undefined);
    await switched;
    await settle();

    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("drops onread when the chat was unmounted while mark_read was in flight", async () => {
    const receipt = deferredInvoke("mark_read");
    const view = mountChat({
      slot: "111",
      dialog: { unread: 1 },
      cached: [makeMessage(1)],
    });
    await settle();

    expect(callsOf("mark_read")).toHaveLength(1);

    view.unmount();
    receipt.resolve(undefined);
    await settle();

    expect(view.handlers.onread).not.toHaveBeenCalled();
  });
});