import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import { wholeCharacters, toggleMarker } from "../../lib/composerEdits";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

const groupId = -1000000000099;

function renderGroupChat() {
  activateAccount("1");
  stubCommand("cached_history", []);
  stubCommand("history", [
    makeMessage(10, {
      peerId: groupId,
      text: "Check https://example.com and hello",
      entities: [{ kind: "url", offset: 6, length: 19 }],
    }),
  ]);
  return render(Chat, {
    props: {
      dialog: makeDialog({ id: groupId, kind: "group", title: "D3 Group" }),
      slot: "1",
      now: 1_700_000_000,
      onread: vi.fn(),
      onsent: vi.fn(),
      oninfo: vi.fn(),
      onforward: vi.fn(),
      onopenchat: vi.fn(),
      onjumped: vi.fn(),
      ondraft: vi.fn(),
    },
  });
}

describe("D3 composer IME, emoji, mentions, and gesture preservation", () => {
  it("never sends or closes reply while IME composition is active, even if Enter arrives with isComposing=false", async () => {
    const sendCalls = vi.fn(() => ({ queued: false, messages: [makeMessage(11, { peerId: groupId, text: "日本語", outgoing: true })] }));
    stubCommand("submit_outgoing", sendCalls);
    const view = renderGroupChat();
    await view.findByText(/Check/);
    const field = view.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;

    await fireEvent.input(field, { target: { value: "nihon" } });
    await fireEvent.compositionStart(field);
    await fireEvent.compositionUpdate(field, { data: "日本" });
    field.value = "日本語";
    await fireEvent.input(field);
    await fireEvent.keyDown(field, { key: "Enter", isComposing: false });
    await fireEvent.keyDown(field, { key: "Escape", isComposing: false });
    await tick();

    expect(sendCalls).not.toHaveBeenCalled();
    expect(field.value).toBe("日本語");

    await fireEvent.compositionEnd(field, { data: "日本語" });
    await fireEvent.keyDown(field, { key: "Enter", isComposing: false });
    await waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
    view.unmount();
  });

  it("expands @all with 3 consecutive mentions including emoji and a no-username participant cleanly", async () => {
    stubCommand("group_members", [
      { id: 101, firstName: "Alice", lastName: "", username: "alice", isSelf: false, isBot: false },
      { id: 102, firstName: "\u202E꧁Имя꧂ [dev]", lastName: "𓂀𓆣", username: null, isSelf: false, isBot: false },
      { id: 103, firstName: "Bob", lastName: "👨‍💻", username: "bob_dev", isSelf: false, isBot: false },
    ]);
    stubCommand("submit_outgoing", (args: unknown[]) => {
      const payload = args[0] as { submission?: { body?: string } };
      return { queued: false, messages: [makeMessage(20, { peerId: groupId, text: payload.submission?.body ?? "", outgoing: true })] };
    });

    const view = renderGroupChat();
    await view.findByText(/Check/);
    const field = view.getByPlaceholderText("Сообщение") as HTMLTextAreaElement;

    await fireEvent.input(field, { target: { value: "🚀 @all" } });
    await fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));

    const sentText = (callsOf("submit_outgoing")[0]?.args[0] as { submission: { body: string } }).submission.body;
    expect(sentText).toContain("🚀 ");
    expect(sentText).toContain("@alice");
    expect(sentText).toContain("[꧁Имя꧂ \\[dev\\] 𓂀𓆣](tg://user?id=102)");
    expect(sentText).toContain("@bob_dev");
    expect(sentText).not.toContain("\u202E");
    view.unmount();
  });

  it("keeps surrogate-pair and ZWJ emoji grapheme boundaries intact before the cursor", () => {
    const source = "👨‍👩‍👧‍👦🚀 hello";
    const familyLen = "👨‍👩‍👧‍👦".length;
    // Caret inside the ZWJ family cluster snaps past the entire cluster, never splitting it.
    expect(wholeCharacters(source, 2, 2)).toEqual({ start: familyLen, end: familyLen });
    // Selection covering part of the rocket surrogate pair expands to the full emoji.
    const rocketStart = familyLen;
    const rocketEnd = rocketStart + "🚀".length;
    const edit = toggleMarker(source, rocketStart + 1, rocketEnd, "**");
    expect(edit.text).toBe("**🚀**");
    expect(source.slice(0, edit.start)).toBe("👨‍👩‍👧‍👦");
  });

  it("does not hijack pointer clicks on links or message text outside the left selection gutter", async () => {
    const view = renderGroupChat();
    const link = await view.findByRole("link", { name: "https://example.com" });
    const row = link.closest<HTMLElement>("[data-row-key]")!;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 400, bottom: 80, width: 400, height: 80, x: 0, y: 0, toJSON: () => ({}),
    });

    await fireEvent.pointerDown(link, { pointerType: "mouse", button: 0, clientX: 100, clientY: 20 });
    await fireEvent.pointerMove(window, { clientX: 200, clientY: 20 });
    await fireEvent.pointerUp(window, { clientX: 200, clientY: 20 });

    expect(view.container.querySelector(".dragselect")).toBeNull();
    expect(row.classList.contains("selected")).toBe(false);
    view.unmount();
  });
});
