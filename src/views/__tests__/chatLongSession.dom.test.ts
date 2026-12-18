import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount, formatTime, type ChatUiEvent } from "../../lib/ipc";
import { EST_ROW_H } from "../../lib/windowing";
import { click, messageElement, messageMenuAction, mountChat, pressEnter, query, settle, typeDraft } from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const networkError = { code: "NETWORK", message: "NETWORK" };
const pill = '.message[data-key="1"] .reaction';
const text = () => messageElement(1).querySelector(".rich")?.textContent;
const row = () => makeMessage(1, { outgoing: true, reactions: [{ emoji: "👍", count: 1, mine: false }] });

async function openRow() {
  const view = mountChat({ cached: [row()] });
  await settle();
  return view;
}

function edit() {
  messageMenuAction(1, "Изменить");
  typeDraft("pending edit");
  pressEnter();
  expect(callsOf("edit_message")).toHaveLength(1);
}

afterEach(() => vi.restoreAllMocks());

describe("Chat commands during history changes", () => {
  it("keeps a duplicate canonical edit and its reactions over both late replies", async () => {
    const reaction = deferredInvoke("react");
    const saved = deferredInvoke("edit_message");
    const { component } = await openRow();
    click(pill);
    edit();
    const message = { ...row(), edited: true, text: "canonical", reactions: [{ emoji: "🔥", count: 7, mine: false }] };
    component.receive({ type: "edited", message });
    component.receive({ type: "edited", message });
    saved.resolve({ text: "late local edit", entities: [] });
    reaction.reject(networkError);
    await settle();
    expect(text()).toBe("canonical");
    expect(query(pill)?.textContent).toContain("🔥");
    expect(query(".chat .error")).toBeNull();
  });

  it("only rolls back the last local reaction and respects a subsequent server update", async () => {
    const first = deferredInvoke("react");
    const second = deferredInvoke("react");
    const { component } = await openRow();
    click(pill);
    click(pill);
    second.reject({ code: "REACTION_INVALID", message: "REACTION_INVALID" });
    await settle();
    expect(query(pill + ".mine")).not.toBeNull();
    first.reject(networkError);
    await settle();
    expect(query(pill + ".mine")).not.toBeNull();
    const third = deferredInvoke("react");
    click(pill);
    component.receive({ type: "reactions", peerId: 7, id: 1, reactions: [{ emoji: "❤", count: 5, mine: false }] });
    third.reject(networkError);
    await settle();
    expect(query(pill)?.textContent).toContain("❤");
    expect(query(".chat .error")).toBeNull();
  });

  it("preserves a locally retained deleted message against late edit and reaction replies", async () => {
    const reaction = deferredInvoke("react");
    const saved = deferredInvoke("edit_message");
    const { component } = await openRow();
    click(pill);
    edit();
    component.receive({ type: "deleted", peerId: 7, ids: [1, 1], keepLocally: true });
    saved.resolve({ text: "late local edit", entities: [] });
    reaction.reject(networkError);
    await settle();
    expect(text()).toBe("message 1");
    expect(query(".chat .error")).toBeNull();
  });

  it("ignores matching IDs from another chat and retries an edit after rejection", async () => {
    const saved = deferredInvoke("edit_message");
    const { component } = await openRow();
    edit();
    saved.reject(networkError);
    await settle();
    expect(text()).toBe("message 1");
    const retry = deferredInvoke("edit_message");
    pressEnter();
    component.receive({ type: "edited", message: { ...row(), peerId: 42, edited: true } });
    component.receive({ type: "deleted", peerId: 42, ids: [1] });
    retry.resolve({ text: "retry accepted", entities: [] });
    await settle();
    expect(text()).toBe("retry accepted");
  });

  it.each([["111", 8], ["222", 7]] as const)("isolates stale commands after switching to slot %s chat %i", async (slot, peerId) => {
    const reaction = deferredInvoke("react");
    const saved = deferredInvoke("edit_message");
    const view = await openRow();
    click(pill);
    edit();
    view.unmount();
    mountChat({ slot, dialog: { id: peerId }, cached: [{ ...row(), peerId, text: "other pane" }] });
    await settle();
    reaction.reject(networkError);
    saved.resolve({ text: "previous pane", entities: [] });
    await settle();
    expect(text()).toBe("other pane");
    expect(query(pill + ".mine")).toBeNull();
    expect(query(".chat .error")).toBeNull();
  });

  it("does not let a previous account epoch complete a new edit of the same ID", async () => {
    const abandoned = deferredInvoke("edit_message");
    const { component } = await openRow();
    edit();
    activateAccount("");
    activateAccount("111");
    (component as typeof component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
    await settle();
    const retry = deferredInvoke("edit_message");
    typeDraft("retry");
    pressEnter();
    abandoned.resolve({ text: "abandoned", entities: [] });
    await settle();
    expect(text()).toBe("message 1");
    retry.resolve({ text: "retry accepted", entities: [] });
    await settle();
    expect(text()).toBe("retry accepted");
  });

  it("refreshes a same-size text attachment only on edits, including repeated edits", async () => {
    const file = makeMessage(1, { kind: "document", edited: true, fileName: "notes.txt", fileSize: 3 });
    const { component } = mountChat({ cached: [file] });
    await settle();
    for (const value of ["one", "two", "new"]) {
      if (value !== "one") component.receive({ type: "edited", message: { ...file } });
      await settle();
      stubCommand("read_text_preview", { text: value, truncated: false, totalBytes: 3, ext: "txt" });
      click(".tfp-load-btn");
      await settle();
      component.receive({ type: "reactions", peerId: 7, id: 1, reactions: row().reactions });
      await settle();
      expect(query(".tfp-code")?.textContent).toBe(value);
    }
    expect(callsOf("read_text_preview")).toHaveLength(3);
  });
});

describe("Chat history in a long session", () => {
  it("releases distant previews as a full live window rotates and keeps deleted photos", async () => {
    const { component, target } = await openRow();
    const batch = component as typeof component & { receiveBatch(events: ChatUiEvent[]): void };
    const list = target.querySelector<HTMLElement>(".messages")!;
    let count = 1;
    let y = 0;
    Object.defineProperties(list, {
      scrollHeight: { get: () => Math.max(count * EST_ROW_H, 800) },
      clientHeight: { value: 800 },
      scrollTop: {
        get: () => y,
        set: (value: number) => { y = Math.max(0, Math.min(value, list.scrollHeight - list.clientHeight)); },
      },
    });
    async function append(first: number, length: number) {
      count = Math.min(800, count + length);
      const rows = Array.from({ length }, (_, i) => makeMessage(first + i, {
        kind: "photo", stripped: "AA==", imageW: 150, imageH: 150, deleted: first + i === 802,
        groupedId: first + i >= 1048 && first + i <= 1050 ? "album" : null,
      }));
      const peer = makePeer();
      batch.receiveBatch(rows.map((message) => ({ type: "message", message, peer })));
      await settle();
      return rows;
    }
    await append(2, 799);
    const old = await append(801, 50);
    expect(old[0].stripped).toBe("AA==");
    const current = await append(851, 200);
    expect(old[0].stripped).toBeNull();
    expect(old[1].stripped).toBe("AA==");
    expect(list.querySelector(".album")?.getAttribute("data-count")).toBe("3");
    expect(current.slice(-3).every((message) => message.stripped)).toBe(true);
    const first = Number(list.querySelector<HTMLElement>("[data-row-key]")?.dataset.rowKey);
    expect(current.find((message) => message.id === first - 60)?.stripped).toBe("AA==");

    list.scrollTop = 550 * EST_ROW_H;
    list.dispatchEvent(new Event("scroll"));
    await settle();
    expect(list.querySelector('[data-row-key="801"]')).not.toBeNull();
    await append(1051, 50);
    expect(list.querySelector('[data-row-key="801"]')).not.toBeNull();
    expect(old[1].stripped).toBe("AA==");
  });

  it("retains live outbox times across overlapping receipt loads", async () => {
    const live = 1_710_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(live * 1000);
    const first = deferredInvoke("chat_receipts");
    const cached = [1, 2, 3].map((id) => makeMessage(id, { outgoing: true }));
    const { component } = mountChat({ cached });
    await settle();
    const label = (id: number) => messageElement(id).querySelector(".read-sub")?.textContent;
    component.receive({ type: "readOutbox", peerId: 7, source: "live", maxId: 2 });
    await settle();
    expect(label(2)).toContain(formatTime(live));
    const second = deferredInvoke("chat_receipts");
    component.receive({ type: "resyncRequired" });
    await settle();
    first.reject(networkError);
    clock.mockReturnValue((live + 600) * 1000);
    component.receive({ type: "readOutbox", peerId: 7, source: "live", maxId: 3 });
    second.resolve([{ maxId: 1, at: live - 7200 }]);
    await settle();
    expect(label(1)).toContain(formatTime(live - 7200));
    expect(label(2)).toContain(formatTime(live));
    expect(label(3)).toContain(formatTime(live + 600));
  });

  it("retries visible quotes after a failed logout and ignores the abandoned response", async () => {
    const stale = deferredInvoke("quote_previews");
    const pending = deferredInvoke("quote_previews");
    const reply = makeMessage(2, { replyToId: 1 });
    stubCommand("history", () => [reply]);
    const { component } = mountChat({ cached: [reply] });
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(1);
    activateAccount("");
    activateAccount("111");
    (component as typeof component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
    await settle();
    expect(callsOf("quote_previews")).toHaveLength(2);
    const quoted = () => messageElement(2).querySelector(".q-text")?.textContent;
    stale.resolve([makeMessage(1, { text: "stale preview" })]);
    await settle();
    expect(quoted()).not.toContain("stale preview");
    pending.resolve([makeMessage(1, { text: "restored preview" })]);
    await settle();
    expect(quoted()).toContain("restored preview");
    expect(callsOf("quote_previews")).toHaveLength(2);
  });

  it("queries the pinned fallback only for the active request and account", async () => {
    const stale = deferredInvoke("pinned_summary");
    const latest = deferredInvoke("pinned_summary");
    const { component, unmount } = await openRow();
    component.receive({ type: "resyncRequired" });
    await settle();
    stale.reject(networkError);
    await settle();
    expect(callsOf("shared_media")).toHaveLength(0);
    latest.reject(networkError);
    await settle();
    expect(callsOf("shared_media")).toHaveLength(1);
    const abandoned = deferredInvoke("pinned_summary");
    component.receive({ type: "resyncRequired" });
    await settle();
    expect(callsOf("pinned_summary")).toHaveLength(3);
    unmount();
    activateAccount("222");
    abandoned.reject(networkError);
    await settle();
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("retains the live tail of a batch across a resync boundary and a clock correction", async () => {
    const now = 1_710_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    stubCommand("chat_receipts", [{ maxId: 1, at: now + 120 }]);
    const cached = [1, 2, 3, 4, 5, 6].map((id) => makeMessage(id, { outgoing: true }));
    const { component } = mountChat({ cached });
    await settle();
    const stored = deferredInvoke("chat_receipts");
    const live = (maxId: number): ChatUiEvent => ({ type: "readOutbox", peerId: 7, source: "live", maxId });
    component.receiveBatch([
      live(2), live(3), { type: "resyncRequired" }, live(4), live(4), live(5),
      { type: "readOutbox", peerId: 7, source: "snapshot", maxId: 6 },
    ]);
    await settle();
    const label = (id: number) => messageElement(id).querySelector(".read-sub")?.textContent;
    expect(label(1)).toContain(formatTime(now));
    stored.resolve([{ maxId: 3, at: now - 600 }]);
    await settle();
    expect(label(3)).toContain(formatTime(now - 600));
    expect(label(4)).toContain(formatTime(now));
    expect(label(5)).toContain(formatTime(now));
    expect(label(6)).toBeFalsy();
  });

  it("retains suffix minima for disordered receipts, duplicate IDs and a clock correction", async () => {
    const start = 1_700_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start * 1000);
    stubCommand("chat_receipts", [
      { maxId: 1, at: start + 300 },
      { maxId: 3, at: start + 480 },
      { maxId: 3, at: start + 360 },
    ]);
    const cached = [1, 2, 3, 4, 5].map((id) => makeMessage(id, { outgoing: true }));
    const { component } = mountChat({ cached });
    await settle();
    const read = async (maxId: number, offset: number) => {
      clock.mockReturnValue((start + offset) * 1000);
      component.receive({ type: "readOutbox", peerId: 7, source: "live", maxId });
      await settle();
    };
    const label = (id: number) => messageElement(id).querySelector(".read-sub")?.textContent;
    await read(2, 600);
    expect(label(1)).toContain(formatTime(start + 300));
    expect(label(2)).toContain(formatTime(start + 360));
    await read(4, 720);
    await read(4, 840);
    expect(label(4)).toContain(formatTime(start + 720));
    await read(5, 420);
    expect(label(2)).toContain(formatTime(start + 360));
    expect(label(4)).toContain(formatTime(start + 420));
    expect(label(5)).toContain(formatTime(start + 420));
  });

  it("retries expired misses without requesting recently missed quotes again", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    stubCommand("quote_previews", []);
    const { component } = mountChat({ cached: [makeMessage(1, { replyToId: 50 })] });
    await settle();
    for (const [id, now, replyToId] of [[2, 110_000, 51], [3, 115_000, 52], [4, 115_001, 51]]) {
      clock.mockReturnValue(now);
      component.receive({ type: "message", message: makeMessage(id, { replyToId }), peer: makePeer() });
      await settle();
    }
    const ids = callsOf("quote_previews").flatMap(({ args }) => (args[0] as { ids: number[] }).ids);
    expect(ids.sort()).toEqual([50, 50, 51, 52]);
  });

  it("keeps the latest successful resync after failed and superseded requests", async () => {
    const { component } = await openRow();
    const resync = () => component.receive({ type: "resyncRequired" });
    const stale = deferredInvoke("history");
    resync();
    await settle();
    const failed = deferredInvoke("history");
    resync();
    await settle();
    failed.reject(networkError);
    await settle();
    expect(query(".chat .error")).not.toBeNull();
    expect(text()).toBe("message 1");
    for (const value of ["fresh", "latest"]) {
      stubCommand("history", () => [{ ...row(), text: value, edited: true }]);
      resync();
      await settle();
      expect(text()).toBe(value);
    }
    stale.resolve([{ ...row(), text: "stale", edited: true }]);
    await settle();
    expect(text()).toBe("latest");
    expect(callsOf("history")).toHaveLength(5);
  });
});
