import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import Main from "../Main.svelte";
import InfoPanel from "../InfoPanel.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { activateAccount, type Dialog } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

const initialWidth = window.innerWidth;
async function resize(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  window.dispatchEvent(new Event("resize"));
  await settle();
}
function peer(kind: Dialog["kind"] = "user") {
  return { id: 7, kind, title: "Alice", photoId: null, username: "alice", phone: null, about: "", members: null,
    online: null, birthday: null, commonChats: null, inviteLink: null, muted: false, media: [], telegramWarnings: null };
}
async function mountMain(kind: Dialog["kind"] = "user") {
  await resize(1440);
  const dialogs = [makeDialog({ id: 7, kind, title: "Alice" })];
  stubCommand("cached_dialogs", dialogs);
  stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
  stubCommand("folders", []); stubCommand("accounts_list", []);
  stubCommand("peer_info", peer(kind)); stubCommand("contact_last_seen", null);
  render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
  render(ContextMenu);
  await settle();
  const row = document.querySelector<HTMLButtonElement>("button.dialog")!;
  await fireEvent.click(row);
  await settle();
  return row;
}
beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup(); vi.useRealTimers();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: initialWidth });
});

describe("profile surface interaction contract", () => {
  it("uses the current muted value in the profile after a real row-menu click, ignoring an obsolete ACK", async () => {
    const row = await mountMain();
    const toggle = screen.getByRole("switch", { name: "Уведомления" });
    await fireEvent.contextMenu(row); await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Выключить уведомления" })); await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    const ack = deferredInvoke<void>("set_muted");
    await fireEvent.click(toggle); await settle();
    expect(callsOf("set_muted").map(({ args }) => args[0])).toEqual([
      { slot: "42", peerId: 7, muted: true }, { slot: "42", peerId: 7, muted: false },
    ]);
    const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    ch.onmessage?.([{ account: "42", event: { type: "dialogMuted", peerId: 7, muted: true } }]);
    flushSync(); await settle(); ack.resolve(); await settle();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(row.querySelector(".muted-icon")).not.toBeNull();
  });

  it("reconciles an older dialog row to the fresh full profile before offering a mute action", async () => {
    const full = deferredInvoke("peer_info");
    const row = await mountMain();
    full.resolve({ ...peer(), muted: true }); await settle();
    const toggle = screen.getByRole("switch", { name: "Уведомления" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(row.querySelector(".muted-icon")).not.toBeNull();
    await fireEvent.click(toggle); await settle();
    expect(callsOf("set_muted").map(({ args }) => args[0])).toEqual([{ slot: "42", peerId: 7, muted: false }]);
  });

  it("keeps an intervening live mute update even if it repeated the visible value", async () => {
    const full = deferredInvoke("peer_info");
    const row = await mountMain();
    const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    ch.onmessage?.([{ account: "42", event: { type: "dialogMuted", peerId: 7, muted: false } }]);
    flushSync(); await settle();
    full.resolve({ ...peer(), muted: true }); await settle();
    expect(row.querySelector(".muted-icon")).toBeNull();
    expect(screen.getByRole("switch", { name: "Уведомления" }).getAttribute("aria-checked")).toBe("true");
  });

  it("preserves a row-menu mute that completes while the full profile is still loading", async () => {
    const full = deferredInvoke("peer_info");
    const row = await mountMain();
    await fireEvent.contextMenu(row); await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Выключить уведомления" })); await settle();
    full.resolve({ ...peer(), muted: false }); await settle();
    expect(row.querySelector(".muted-icon")).not.toBeNull();
    expect(screen.getByRole("switch", { name: "Уведомления" }).getAttribute("aria-checked")).toBe("false");
  });

  it("does not turn a live offline update green when an earlier presence snapshot returns", async () => {
    const snapshot = deferredInvoke("peer_presence");
    await mountMain();
    const now = Math.floor(Date.now() / 1000);
    const ch = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
    ch.onmessage?.([{ account: "42", event: { type: "presence", peerId: 7, presence: { kind: "offline", at: now - 1 } } }]);
    flushSync(); await settle();
    const text = document.querySelector(".profile-presence")?.textContent;
    expect(text).toBeTruthy();
    snapshot.resolve({ kind: "online", at: now + 90 }); await settle();
    expect(document.querySelector(".hero.online")).toBeNull();
    expect(document.querySelector(".profile-presence")?.textContent).toBe(text);
  });

  it("keeps the active QR, its selected theme and keyboard focus across the dock breakpoint", async () => {
    await mountMain();
    await fireEvent.click(screen.getByRole("button", { name: "Показать QR-код профиля" }));
    const theme = screen.getByRole("radio", { name: "Моно" });
    theme.focus(); await fireEvent.click(theme); await settle();
    await resize(1359);
    expect(document.querySelector(".profile-layer .panel")).not.toBeNull();
    expect(screen.getByRole("radio", { name: "Моно" })).toBe(theme);
    expect(theme.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(theme);
  });

  it("can unpin while loading, and re-pin after load failure without retrying peer_info", async () => {
    const pending = deferredInvoke("peer_info");
    await mountMain();
    const panel = document.querySelector(".panel.docked");
    await fireEvent.click(screen.getByRole("button", { name: "Развернуть профиль" })); await settle();
    expect(document.querySelector(".profile-layer .panel")).toBe(panel);
    pending.reject(Error("offline")); await settle();
    await fireEvent.click(screen.getByRole("button", { name: "Закрепить профиль" })); await settle();
    expect(document.querySelector(".dock .panel.docked")).toBe(panel);
    expect(callsOf("peer_info")).toHaveLength(1);
  });

  it.each(["user", "channel"] as const)("focuses the %s conversation from the same chat's dock", async kind => {
    await mountMain(kind);
    const action = screen.getByRole("button", { name: kind === "channel" ? "Открыть канал" : "Написать" });
    action.focus(); await fireEvent.click(action); await settle();
    const target = document.querySelector(kind === "channel" ? ".chat .messages" : ".chat footer textarea");
    expect(target).not.toBeNull(); expect(document.activeElement).toBe(target);
    expect(document.querySelector(".dock .panel.docked")).not.toBeNull();
  });

  it("moves focus out of the narrow sheet into its existing chat, not back to its row", async () => {
    const row = await mountMain();
    await resize(1024);
    row.focus();
    await fireEvent.contextMenu(row); await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Информация" })); await settle();
    const action = screen.getByRole("button", { name: "Написать" });
    action.focus(); await fireEvent.click(action); await settle();
    expect(document.querySelector(".profile-layer .panel")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(".chat footer textarea"));
  });

  it.each([false, true])("waits for the group pane without stealing focus after another gesture (interrupted=%s)", async interrupted => {
    await resize(1280);
    const groupId = -1000000000055;
    const dialogs = [makeDialog({ id: 7, title: "Alice" }), makeDialog({ id: groupId, title: "Проект", kind: "group" })];
    stubCommand("cached_dialogs", dialogs);
    stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
    stubCommand("folders", []); stubCommand("accounts_list", []);
    stubCommand("peer_info", { ...peer("group"), id: groupId, title: "Проект" });
    const discovery = deferredInvoke("forum_topics");
    render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
    render(ContextMenu);
    await settle();
    await fireEvent.click(document.querySelector('[data-dialog-id="7"]')!); await settle();
    const group = document.querySelector<HTMLElement>(`[data-dialog-id="${groupId}"]`)!;
    group.focus(); await fireEvent.contextMenu(group); await settle();
    await fireEvent.click(screen.getByRole("menuitem", { name: "Информация" })); await settle();
    const action = screen.getByRole("button", { name: "Открыть группу" });
    action.focus(); await fireEvent.click(action); await settle();
    expect(callsOf("forum_topics")).toHaveLength(1);
    if (interrupted) {
      group.focus();
      await fireEvent.keyDown(group, { key: "Shift" });
    }
    discovery.resolve(null); await settle();
    const composer = document.querySelector<HTMLElement>(".chat footer textarea");
    expect(composer).not.toBeNull();
    expect(document.activeElement).toBe(interrupted ? group : composer);
  });

  it("expires online without a new now prop; a plain pointer click opens an exact offline timestamp", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-03-01T10:00:00Z")); activateAccount("42");
    const now = Math.floor(Date.now() / 1000), info = peer();
    const summary = { ...info, presence: { kind: "online" as const, at: now + 2 } };
    stubCommand("peer_info", info);
    const view = render(InfoPanel, { props: { peerId: 7, slot: "42", summary, now, onclose: vi.fn() } });
    await settle(); expect(view.container.querySelector(".hero.online")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000); await settle();
    expect(view.container.querySelector(".hero.online")).toBeNull();
    expect(view.container.querySelector(".profile-presence")?.textContent).toContain("недавно");
    await view.rerender({ summary: { ...info, presence: { kind: "offline", at: now - 60 } } });
    const button = view.container.querySelector<HTMLButtonElement>(".activity-peek")!;
    expect(button.textContent).not.toContain("~");
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); await settle();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector(".evidence-row")?.textContent).toContain("Точный статус Telegram");
  });
});
