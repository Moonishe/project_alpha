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