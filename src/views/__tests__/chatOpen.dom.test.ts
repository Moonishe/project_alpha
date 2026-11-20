import { describe, expect, it, vi } from "vitest";

// Must be hoisted before ipc.ts/Svelte components are imported.
vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { setShowSeconds, type Message } from "../../lib/ipc";
import {
  maybeMessageElement,
  mountChat,
  settle,
  switchDuring,
} from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

describe("Chat open() lifecycle", () => {
  it("stops after getSettings when the account switched while it was pending", async () => {
    const settings = deferredInvoke("get_settings");
    const view = mountChat({ slot: "111" });
    await settle();

    expect(callsOf("get_settings")).toHaveLength(1);
    expect(callsOf("cached_history")).toHaveLength(0);
    expect(view.target.querySelector(".chat")).not.toBeNull();

    const switched = switchDuring(settings.promise, "222");
    settings.resolve(makeSettings());
    await switched;
    await settle();

    expect(callsOf("cached_history")).toHaveLength(0);
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("stops after an unmount while getSettings is pending", async () => {
    const settings = deferredInvoke("get_settings");
    const view = mountChat({ slot: "111" });
    await settle();

    expect(callsOf("get_settings")).toHaveLength(1);
    view.unmount();
    settings.resolve(makeSettings());
    await settle();

    expect(callsOf("cached_history")).toHaveLength(0);
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
  });

  it("does not request the network page when the switch happened during cachedHistory", async () => {
    const cached = deferredInvoke<Message[]>("cached_history");
    const view = mountChat({ slot: "111", dialog: { unread: 1 } });
    await settle();

    expect(callsOf("cached_history")).toHaveLength(1);

    const switched = switchDuring(cached.promise, "222");
    cached.resolve([makeMessage(1)]);
    await switched;
    await settle();

    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
    // The cached rows must not be published into the new context either.
    expect(maybeMessageElement(1)).toBeNull();
  });

  it("does not publish the fresh page when the switch happened during history", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1)],
      dialog: { unread: 1 },
    });
    await settle();

    expect(maybeMessageElement(1)).not.toBeNull();
    expect(callsOf("history")).toHaveLength(1);

    const switched = switchDuring(history.promise, "222");
    history.resolve([makeMessage(2), makeMessage(1)]);
    await switched;
    await settle();

    expect(maybeMessageElement(2)).toBeNull();
    expect(callsOf("mark_read")).toHaveLength(0);
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("loads the cached head and the fresh page on the current account", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "cached one" })],
      dialog: { unread: 1 },
    });
    await settle();

    expect(callsOf("cached_history")).toHaveLength(1);
    expect(callsOf("history")).toHaveLength(1);
    expect(maybeMessageElement(1)).not.toBeNull();

    history.resolve([makeMessage(1, { text: "fresh one" })]);
    await settle();

    expect(document.body.textContent).toContain("fresh one");
    expect(callsOf("mark_read")).toHaveLength(1);
    expect(view.handlers.onread).toHaveBeenCalledWith(7);
  });

  it("re-renders already drawn times when showSeconds toggles", async () => {
    stubCommand("get_settings", () => makeSettings({ showSeconds: true }));
    const message = makeMessage(1);
    mountChat({ slot: "111", cached: [message], dialog: {} });
    await settle();

    const meta = () => maybeMessageElement(1)?.querySelector(".meta")?.textContent ?? "";
    const date = message.date * 1000;
    const withSeconds = new Intl.DateTimeFormat("ru", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(date);
    expect(meta()).toContain(withSeconds);

    setShowSeconds(false);
    flushSync();

    const withoutSeconds = new Intl.DateTimeFormat("ru", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
    expect(meta()).toContain(withoutSeconds);
    expect(meta()).not.toContain(withSeconds);
    setShowSeconds(true);
  });
});