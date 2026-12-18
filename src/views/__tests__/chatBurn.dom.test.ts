import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount } from "../../lib/ipc";
import {
  click,
  maybeMessageElement,
  messageElement,
  mountChat,
  openContextMenu,
  query,
  runMenuAction,
  settle,
} from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../../lib/test-setup/tauri";

function ephemeralAlbum() {
  return [
    makeMessage(1, {
      text: "first secret",
      ephemeral: true,
      groupedId: "album-1",
      outgoing: true,
    }),
    makeMessage(2, {
      text: "second secret",
      ephemeral: true,
      groupedId: "album-1",
      outgoing: true,
    }),
  ];
}

describe("Chat burn lifecycle", () => {
  it("discards an album burn confirmation after the account epoch changes", async () => {
    mountChat({ slot: "111", cached: ephemeralAlbum() });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    activateAccount("");
    activateAccount("111");
    click(".confirm .danger");
    await settle();
    expect(callsOf("burn_ephemeral")).toHaveLength(0);
    expect(maybeMessageElement(1)).not.toBeNull();
  });

  it.each([false, true])("removes a null burn despite saveDeleted (early push %s)", async (early) => {
    const burn = deferredInvoke<string | null>("burn_ephemeral");
    const history = deferredInvoke("history");
    deferredInvoke("get_settings").resolve(makeSettings({ saveDeleted: true, saveTtl: false }));
    const cached = [ephemeralAlbum()[0]];
    const view = mountChat({ slot: "111", cached });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    if (early) view.component.receive({ type: "deleted", peerId: null, ids: [1] });
    burn.resolve(null);
    await settle();
    expect(maybeMessageElement(1)).toBeNull();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1] });
    history.resolve(cached);
    await settle();
    expect(maybeMessageElement(1)).toBeNull();
  });

  it("keeps only the returned path when the settings snapshot is stale", async () => {
    const first = deferredInvoke<string | null>("burn_ephemeral");
    const second = deferredInvoke<string | null>("burn_ephemeral");
    const history = deferredInvoke("history");
    deferredInvoke("get_settings").resolve(makeSettings({ saveDeleted: false, saveTtl: false }));
    const cached = ephemeralAlbum();
    const view = mountChat({ slot: "111", cached });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    view.component.receive({ type: "deleted", peerId: null, ids: [1, 2] });
    first.resolve("/tmp/first.jpg");
    await settle();
    second.resolve(null);
    await settle();
    history.resolve([...cached].reverse());
    await settle();
    expect(view.target.textContent).toContain("first secret");
    expect(view.target.textContent).not.toContain("second secret");
    expect(query(".deleted-chip")).not.toBeNull();
  });

  it("honors null despite saveTtl and leaves the failed part available", async () => {
    const first = deferredInvoke<string | null>("burn_ephemeral");
    const second = deferredInvoke<string | null>("burn_ephemeral");
    deferredInvoke("get_settings").resolve(makeSettings({ saveTtl: true }));
    const view = mountChat({ slot: "111", cached: ephemeralAlbum() });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    first.resolve(null);
    await settle();
    second.reject(new Error("burn unavailable"));
    await settle();
    expect(view.target.textContent).not.toContain("first secret");
    expect(view.target.textContent).toContain("second secret");
    expect(query(".deleted-chip")).toBeNull();
  });

  it("keeps the pending row when history omits it before the path arrives", async () => {
    const history = deferredInvoke("history");
    const burn = deferredInvoke<string | null>("burn_ephemeral");
    const view = mountChat({ slot: "111", cached: [ephemeralAlbum()[0]] });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    history.resolve([makeMessage(3)]);
    await settle();
    burn.resolve("/tmp/first.jpg");
    await settle();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1], keepLocally: false });
    await settle();
    expect(messageElement(1).querySelector(".deleted-chip")).not.toBeNull();
  });

  it("stops the remaining burns and publishes nothing after an account switch", async () => {
    const firstBurn = deferredInvoke<string | null>("burn_ephemeral");
    const secondBurn = deferredInvoke<string | null>("burn_ephemeral");
    const view = mountChat({ slot: "111", cached: ephemeralAlbum() });
    await settle();

    // The album bubble opens one burn confirmation carrying both ids.
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    expect(query(".confirm h2")?.textContent).toContain("Сжечь 2 сообщ.");
    click(".confirm .danger");

    await settle(2);
    expect(callsOf("burn_ephemeral")).toHaveLength(1);
    expect(callsOf("burn_ephemeral")[0].args[0]).toEqual({
      peerId: 7,
      messageId: 1,
      slot: "111",
    });

    // The account changes while the first irreversible RPC is in flight.
    activateAccount("222");
    firstBurn.resolve("/tmp/first.jpg");
    await settle();

    // Revalidated before every RPC: the second burn must never fire.
    expect(callsOf("burn_ephemeral")).toHaveLength(1);
    expect(secondBurn.settled).toBe(false);

    // No result may leak: the album bubble is still drawn with both rows and
    // was not turned into a chip or an error.
    expect(maybeMessageElement(1)).not.toBeNull();
    expect(document.querySelectorAll(".message")).toHaveLength(1);
    expect(query(".deleted-chip")).toBeNull();
    expect(query(".error[role=alert]")).toBeNull();
    expect(view.target.textContent).toContain("first secret");
    expect(view.target.textContent).toContain("second secret");
  });

  it("does not start a second burn for an album still awaiting a response", async () => {
    const pending = deferredInvoke<string | null>("burn_ephemeral");
    mountChat({ slot: "111", cached: ephemeralAlbum() });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    const items = openContextMenu(messageElement(1));
    expect(items.some(item => item.label === "Сжечь сейчас" && !item.disabled)).toBe(false);
    pending.resolve(null);
    await settle();
  });

  it("drops abandoned burn markers when the current account resumes after logout failed", async () => {
    const pending = deferredInvoke<string | null>("burn_ephemeral");
    const cached = ephemeralAlbum();
    const view = mountChat({ slot: "111", cached });
    await settle();
    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);
    activateAccount("");
    activateAccount("111");
    deferredInvoke("cached_history").resolve([...cached].reverse());
    const resumed = view.component as typeof view.component & { resumeAfterFailedLogout: () => void };
    resumed.resumeAfterFailedLogout();
    await settle();
    pending.reject(new Error("interrupted"));
    await settle();
    expect(maybeMessageElement(1)).not.toBeNull();
    view.component.receive({ type: "deleted", peerId: 7, ids: [1, 2] });
    await settle();
    expect(maybeMessageElement(1)).toBeNull();
  });

  it("burns both ids and removes them when no switch happens", async () => {
    const firstBurn = deferredInvoke<string | null>("burn_ephemeral");
    const secondBurn = deferredInvoke<string | null>("burn_ephemeral");
    const view = mountChat({ slot: "111", cached: ephemeralAlbum() });
    await settle();

    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);

    expect(callsOf("burn_ephemeral")).toHaveLength(1);
    firstBurn.resolve(null);
    await settle();
    expect(callsOf("burn_ephemeral")).toHaveLength(2);
    expect(callsOf("burn_ephemeral")[1].args[0]).toEqual({
      peerId: 7,
      messageId: 2,
      slot: "111",
    });

    secondBurn.resolve(null);
    await settle();

    // The two rows formed one album bubble; deleting both removes it.
    expect(document.querySelectorAll(".message")).toHaveLength(0);
    expect(view.target.textContent).not.toContain("first secret");
    expect(view.handlers.onread).not.toHaveBeenCalled();
  });

  it("keeps preserved media rows as chips when save_ttl is on", async () => {
    const firstBurn = deferredInvoke<string | null>("burn_ephemeral");
    const secondBurn = deferredInvoke<string | null>("burn_ephemeral");
    // open()'s snapshot, applied before the first burn.
    deferredInvoke("get_settings").resolve(makeSettings({ saveTtl: true }));
    const view = mountChat({
      slot: "111",
      cached: ephemeralAlbum(),
    });
    await settle();

    openContextMenu(messageElement(1));
    runMenuAction("Сжечь сейчас");
    click(".confirm .danger");
    await settle(2);

    firstBurn.resolve("/tmp/first.jpg");
    await settle();
    secondBurn.resolve("/tmp/second.jpg");
    await settle();

    expect(callsOf("burn_ephemeral")).toHaveLength(2);
    // The album bubble survives: both rows became deleted chips backed by
    // their preserved media paths (preserve-first).
    expect(maybeMessageElement(1)).not.toBeNull();
    expect(
      maybeMessageElement(1)?.querySelectorAll(".deleted-chip").length,
    ).toBeGreaterThan(0);
  });
});