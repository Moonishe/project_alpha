import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { activateAccount, type PeerInfo } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../../lib/test-setup/tauri";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { demoCommonGroups, demoPeerInfo, demoPersonalChannel } from "../../../demo/peerInfo";
import { showcase } from "../../../demo/profile";
import Main from "../Main.svelte";
import InfoPanel from "../InfoPanel.svelte";
import ContextMenu from "../../lib/ContextMenu.svelte";
import { clearToast, toastState } from "../../lib/notify.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

const base = (id: number, kind: PeerInfo["kind"], overrides: Partial<PeerInfo> = {}): PeerInfo => ({
  id, kind, title: "Тест профиля", photoId: null, username: null, phone: null, about: "",
  members: null, online: null, birthday: null, commonChats: null, inviteLink: null,
  muted: false, media: [], telegramWarnings: null, ...overrides,
});

beforeEach(() => {
  localStorage.clear();
  activateAccount("42");
  stubCommand("moderation_blocked_peers", { ready: true, revision: 1, peers: [] });
});
afterEach(() => { cleanup(); clearToast(); });

describe("profile kind and capabilities", () => {
  it("resolves the demo personal channel via the actual profile card and displays channel controls", async () => {
    const old = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      const row = makeDialog({ id: 7, kind: "user", title: "Алиса" });
      stubCommand("cached_dialogs", [row]); stubCommand("load_dialogs", { dialogs: [row], done: true, start: 0, resync_id: 1 });
      stubCommand("folders", []); stubCommand("accounts_list", []);
      stubCommand("peer_info", (args: unknown[]) => {
        const { peerId } = args[0] as { peerId: number };
        return peerId === 7 ? base(7, "user", { title: "Алиса", showcase: { ...showcase, music: null, giftCount: 0 } }) : demoPeerInfo(peerId, [], []);
      });
      const { container } = render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
      await settle();
      await fireEvent.click(container.querySelector('[data-dialog-id="7"]')!); await settle();
      await fireEvent.click(screen.getByRole("button", { name: "Личный канал: Линии и формы" })); await settle();
      expect(container.querySelector(".profile-name h2")?.textContent).toBe(demoPersonalChannel.title);
      expect(container.querySelector(".profile-presence")?.textContent).toContain("подписчиков");
      expect(screen.getByRole("button", { name: "Открыть канал" })).not.toBeNull();
      expect(screen.queryByRole("button", { name: "Написать" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Подарить" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Заблокировать" })).toBeNull();
      expect(screen.getByRole("switch", { name: "Уведомления" })).not.toBeNull();
      expect(screen.getByRole("button", { name: "Права и управление чатом" })).not.toBeNull();
      expect(callsOf("peer_info").at(-1)?.args[0]).toMatchObject({ peerId: demoPersonalChannel.id });
    } finally { Object.defineProperty(window, "innerWidth", { configurable: true, value: old }); }
  });

  it.each([
    { kind: "group", peerType: "chat", id: 1002, flags: [] },
    { kind: "group", peerType: "channel", id: -1000000000055, flags: ["megagroup"] },
    { kind: "channel", peerType: "channel", id: 1008, flags: ["broadcast"] },
  ] as const)("preserves $kind controls and suppresses unsupported personal fields", async ({ kind, peerType, id, flags }) => {
    const info = base(id, kind, {
      username: "demo", photoId: "test-photo", members: 3, phone: "79001234567", birthday: "14.03", commonChats: 2,
      technical: { rawId: "55", peerType, flags: [...flags] },
      ...(kind === "channel" ? { linkedDiscussion: { id: -37, title: "Group", photoId: null } } : {}),
    });
    stubCommand("peer_info", info);
    const onopenchat = vi.fn(), ondeletechat = vi.fn();
    const view = render(InfoPanel, { props: { peerId: id, slot: "42", summary: info, onclose: vi.fn(), onopenchat, ondeletechat } });
    await settle();
    const noun = kind === "channel" ? "канал" : "группу";
    const genitive = kind === "channel" ? "канала" : "группы";
    const overview = kind === "channel" ? "О канале" : "О группе";
    expect(view.container.querySelector(".profile-presence")?.textContent).toContain(kind === "channel" ? "подписчика" : "участника");
    expect(screen.getByRole("dialog", { name: overview })).not.toBeNull();
    expect(screen.getByRole("button", { name: overview })).not.toBeNull();
    expect(screen.getByRole("button", { name: `Открыть ${noun}` })).not.toBeNull();
    expect(screen.getByRole("button", { name: `Открыть фотографию ${genitive}` })).not.toBeNull();
    expect(screen.getAllByRole("button", { name: `Скопировать ссылку на ${noun}` })).toHaveLength(1);
    const qr = screen.getByRole("button", { name: `Показать QR-код ${genitive}` });
    await fireEvent.click(qr); await settle();
    expect(screen.getByRole("dialog", { name: `QR-код ${genitive}` })).not.toBeNull();
    await fireEvent.click(screen.getByRole("dialog", { name: `QR-код ${genitive}` }).querySelector("button.sheet-close-btn")!); await settle();
    await fireEvent.click(screen.getByRole("button", { name: `Открыть фотографию ${genitive}` })); await settle();
    expect(screen.getByRole("dialog", { name: `Фотография ${genitive} Тест профиля` })).not.toBeNull();
    await fireEvent.click(screen.getByRole("dialog", { name: `Фотография ${genitive} Тест профиля` }).querySelector("button.control[aria-label='Закрыть']")!); await settle();
    expect(screen.getByRole("button", { name: "Права и управление чатом" })).not.toBeNull();
    const leave = screen.getByRole("button", { name: `Покинуть ${noun}` });
    expect(leave.querySelector('[data-icon-master]')).not.toBeNull();
    await fireEvent.click(leave);
    expect(ondeletechat).toHaveBeenLastCalledWith({ id, kind, title: "Тест профиля" });
    expect(screen.getByRole("switch", { name: "Уведомления" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Подарить" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Заблокировать" })).toBeNull();
    expect(screen.queryByText("День рождения")).toBeNull();
    expect(screen.queryByText("Общие группы")).toBeNull();
    expect(view.container.textContent).not.toContain("79001234567");
    expect(callsOf("contact_last_seen")).toHaveLength(0);
    expect(Boolean(screen.queryByRole("button", { name: "Обсуждение" }))).toBe(kind === "channel");
    expect(Boolean(screen.queryByRole("button", { name: /Участники/ }))).toBe(kind === "group");
    await fireEvent.click(screen.getByRole("button", { name: `Открыть ${noun}` }));
    expect(onopenchat).toHaveBeenLastCalledWith(expect.objectContaining({ id, kind }));
  });

  it("rejects contradictory private profile data while retaining a known channel's partial overview and retry", async () => {
    const peer = base(-1001011, "channel", { title: "Линии и формы" });
    stubCommand("peer_info", base(peer.id, "user", { phone: "79001234567", birthday: "14.03" }));
    const view = render(InfoPanel, { props: { peerId: peer.id, slot: "42", summary: peer, onclose: vi.fn(), onopenchat: vi.fn() } });
    await settle();
    expect(view.container.querySelector(".profile-name h2")?.textContent).toBe(peer.title);
    expect(screen.getByText("Не удалось подтвердить тип профиля.")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Подарить" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Написать" })).toBeNull();
    expect(view.container.textContent).not.toContain("79001234567");
    expect(callsOf("contact_last_seen")).toHaveLength(0);
    stubCommand("peer_info", peer);
    await fireEvent.click(screen.getByRole("button", { name: "Повторить" })); await settle();
    expect(screen.getByRole("button", { name: "Открыть канал" })).not.toBeNull();
  });

  it("rejects an internally inconsistent peer response without a cached summary", async () => {
    stubCommand("peer_info", base(7, "user", { technical: { rawId: "7", peerType: "channel", flags: ["broadcast"] } }));
    const view = render(InfoPanel, { props: { peerId: 7, slot: "42", onclose: vi.fn(), onopenchat: vi.fn() } });
    await settle();
    expect(view.container.textContent).toContain("Не удалось подтвердить тип профиля.");
    expect(screen.queryByRole("button", { name: "Подарить" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Написать" })).toBeNull();
  });

  it("accepts authoritative channel details over a provisional user-shaped route", async () => {
    const peer = base(1008, "channel");
    stubCommand("peer_info", peer);
    render(InfoPanel, { props: { peerId: peer.id, slot: "42", summary: base(peer.id, "user"), onclose: vi.fn(), onopenchat: vi.fn() } });
    await settle();
    expect(screen.getByRole("button", { name: "Открыть канал" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Написать" })).toBeNull();
  });

  it.each([-1000000000077, 77])("never offers a stale stub's destructive intent, restores verified leave after list refresh (%s)", async id => {
    const old = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      const row = makeDialog({ id, kind: "user", title: "Stub" });
      let dialogs = [row];
      stubCommand("cached_dialogs", () => dialogs);
      stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
      stubCommand("folders", []); stubCommand("accounts_list", []);
      stubCommand("peer_info", base(id, "channel", { title: "Actual Channel" }));
      const { container } = render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
      await settle();
      await fireEvent.click(container.querySelector(`[data-dialog-id="${id}"]`)!); await settle();
      expect(screen.queryByRole("button", { name: "Покинуть канал" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Удалить чат" })).toBeNull();
      expect(screen.getByText("Тип чата изменился. Обновите список чатов перед удалением или выходом.")).not.toBeNull();
      expect(callsOf("delete_chat")).toHaveLength(0);
      dialogs = [makeDialog({ id, kind: "channel", title: "Cached Channel" })];
      const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
      channel.onmessage?.([{ account: "42", event: { type: "resyncRequired" } }]);
      flushSync(); await settle();
      await fireEvent.click(screen.getByRole("button", { name: "Покинуть канал" })); await settle();
      const confirmation = document.querySelector(".confirm")!;
      expect(confirmation.textContent).toContain("Покинуть канал");
      expect(confirmation.textContent).toContain("Actual Channel");
      expect(confirmation.textContent).not.toContain("Cached Channel");
      expect(confirmation.textContent).not.toContain("Также удалить у собеседника");
      expect(callsOf("delete_chat")).toHaveLength(0);
      await fireEvent.click(screen.getByRole("button", { name: "Покинуть" })); await settle();
      expect(callsOf("delete_chat")).toHaveLength(1);
      expect(callsOf("delete_chat")[0].args[0]).toMatchObject({ slot: "42", peerId: id });
      expect((callsOf("delete_chat")[0].args[0] as { revoke?: boolean }).revoke).not.toBe(true);
    } finally { Object.defineProperty(window, "innerWidth", { configurable: true, value: old }); }
  });

  it.each([-1000000000077, 77])("blocks stale context-menu destructive actions against a verified channel (%s)", async id => {
    const old = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      let dialogs = [makeDialog({ id, kind: "user", title: "Stub" })];
      stubCommand("cached_dialogs", () => dialogs);
      stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
      stubCommand("folders", []); stubCommand("accounts_list", []);
      stubCommand("peer_info", base(id, "channel", { title: "Actual Channel" }));
      const { container } = render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
      render(ContextMenu);
      await settle();
      const row = () => container.querySelector(`[data-dialog-id="${id}"]`)!;
      await fireEvent.click(row()); await settle();
      expect(screen.getByText("Тип чата изменился. Обновите список чатов перед удалением или выходом.")).not.toBeNull();
      for (const action of ["Удалить чат", "Очистить историю"]) {
        await fireEvent.contextMenu(row()); await settle();
        await fireEvent.click(screen.getByRole("menuitem", { name: action })); await settle();
        expect(document.querySelector(".confirm")).toBeNull();
        expect(toastState.kind).toBe("error");
        expect(toastState.text).toContain("Тип чата изменился");
      }
      expect(callsOf("delete_chat")).toHaveLength(0);
      expect(callsOf("clear_history")).toHaveLength(0);
      dialogs = [makeDialog({ id, kind: "channel", title: "Cached Channel" })];
      const channel = (callsOf("subscribe")[0].args[0] as { onEvent: MockChannel }).onEvent;
      channel.onmessage?.([{ account: "42", event: { type: "resyncRequired" } }]);
      flushSync(); await settle();
      await fireEvent.contextMenu(row()); await settle();
      expect(screen.queryByRole("menuitem", { name: "Удалить чат" })).toBeNull();
      await fireEvent.click(screen.getByRole("menuitem", { name: "Покинуть канал" })); await settle();
      const confirmation = document.querySelector(".confirm")!;
      expect(confirmation.textContent).toContain("Покинуть канал");
      expect(confirmation.textContent).toContain("Actual Channel");
      expect(confirmation.textContent).not.toContain("Также удалить у собеседника");
      await fireEvent.click(screen.getByRole("button", { name: "Покинуть" })); await settle();
      expect(callsOf("delete_chat")).toHaveLength(1);
      expect(callsOf("delete_chat")[0].args[0]).toMatchObject({ slot: "42", peerId: id });
      expect((callsOf("delete_chat")[0].args[0] as { revoke?: boolean }).revoke).not.toBe(true);
    } finally { Object.defineProperty(window, "innerWidth", { configurable: true, value: old }); }
  });

  it("blocks confirmation of a stale user intent when verified channel information arrives while it is open", async () => {
    const old = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      const id = 77;
      const dialogs = [makeDialog({ id, kind: "user", title: "Stub" })];
      stubCommand("cached_dialogs", dialogs);
      stubCommand("load_dialogs", { dialogs, done: true, start: 0, resync_id: 1 });
      stubCommand("folders", []); stubCommand("accounts_list", []);
      const profile = deferredInvoke("peer_info");
      const { container } = render(Main, { props: { me: { id: 42, name: "Me", username: null, phone: null, photoId: null }, onstate: vi.fn() } });
      render(ContextMenu);
      await settle();
      const row = container.querySelector(`[data-dialog-id="${id}"]`)!;
      await fireEvent.click(row); await settle();
      await fireEvent.contextMenu(row); await settle();
      await fireEvent.click(screen.getByRole("menuitem", { name: "Удалить чат" })); await settle();
      expect(document.querySelector(".confirm")?.textContent).toContain("Удалить чат");
      profile.resolve(base(id, "channel", { title: "Actual Channel" })); await settle();
      await fireEvent.click(screen.getByRole("button", { name: "Удалить у себя" })); await settle();
      expect(callsOf("delete_chat")).toHaveLength(0);
      expect(document.querySelector(".confirm")?.textContent).toContain("доступные действия изменились");
    } finally { Object.defineProperty(window, "innerWidth", { configurable: true, value: old }); }
  });

  it("retains the invite-only copy action when no public username is available", async () => {
    const info = base(-7, "group", { inviteLink: "https://t.me/+fixtureInvite" });
    stubCommand("peer_info", info);
    render(InfoPanel, { props: { peerId: info.id, slot: "42", summary: info, onclose: vi.fn(), onopenchat: vi.fn() } });
    await settle();
    expect(screen.getByRole("button", { name: "Скопировать ссылку на группу" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Показать QR-код группы" })).toBeNull();
  });

  it("uses explicit demo metadata for generic, local and common-group routes; unknown peers stay unavailable", () => {
    expect(demoPeerInfo(1008, [{ id: 1008, kind: "channel", title: "Публичный канал" }], [])?.kind).toBe("channel");
    expect(demoPeerInfo(1002, [{ id: 1002, kind: "group", title: "Группа" }], [])?.kind).toBe("group");
    expect(demoPeerInfo(99, [], [{ peerId: 99, title: "Local" }])?.kind).toBe("channel");
    for (const group of demoCommonGroups) expect(demoPeerInfo(group.id, [], [])?.kind).toBe("group");
    expect(demoPeerInfo(-1009999, [], [])?.kind).toBe("group");
    expect(demoPeerInfo(-1234, [], [])).toBeNull();
    expect(demoPeerInfo(1234, [], [])).toBeNull();
    expect(demoPeerInfo(7, [{ id: 7, kind: "not-real" }], [])).toBeNull();
  });
});
