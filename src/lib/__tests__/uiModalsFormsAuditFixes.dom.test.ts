import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { activateAccount, type Dialog, type Folder, type ProfileGift, type ProfileGiftPage } from "../ipc";
import { makeDialog, makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";
import { saveGroupMentions, loadGroupMentions } from "../groupMentions";
import { beginMessageCacheEviction, clearEvictedMediaCache } from "../messageMediaCache.svelte";
import { toastState } from "../notify.svelte";
import { settings } from "../settings.svelte";

import MirrorModal from "../MirrorModal.svelte";
import MessageCleanerModal from "../MessageCleanerModal.svelte";
import FolderManagerModal from "../FolderManagerModal.svelte";
import GroupMentionsModal from "../GroupMentionsModal.svelte";
import BlockedUsersModal from "../BlockedUsersModal.svelte";
import SignedGiftModal from "../SignedGiftModal.svelte";
import ProfileGifts from "../ProfileGifts.svelte";
import ProfileActivity from "../ProfileActivity.svelte";
import ActivityCalendar from "../ActivityCalendar.svelte";
import SendFiles from "../SendFiles.svelte";
import TextFilePreview, { clearTextPreviewCache } from "../TextFilePreview.svelte";
import CreatePollModal from "../CreatePollModal.svelte";
import ScheduleSendModal from "../ScheduleSendModal.svelte";
import InstantViewModal from "../InstantViewModal.svelte";

async function settle(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

async function selectOptionValue(select: HTMLSelectElement, value: string) {
  const idx = Array.from(select.options).findIndex((o) => o.value === value);
  if (idx < 0) throw new Error(`Option ${value} not found`);
  select.selectedIndex = idx;
  const orig = select.querySelector.bind(select);
  const spy = vi.spyOn(select, "querySelector").mockImplementation((s: string) =>
    s === ":checked" ? select.options[select.selectedIndex] : orig(s));
  await fireEvent.change(select);
  spy.mockRestore();
  await settle();
}

function makeFolder(id: number, overrides: Partial<Folder> = {}): Folder {
  return {
    id,
    title: `Папка ${id}`,
    emoticon: "📁",
    contacts: false,
    nonContacts: false,
    groups: false,
    channels: false,
    bots: false,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    pinnedPeers: [],
    exclude: [],
    ...overrides,
  };
}

function makeGift(key: string): ProfileGift {
  return {
    key, title: key, number: null, artwork: null, animation: null, pattern: null,
    patternAnimation: null, patternColor: null, textColor: null, modelRarity: null,
    symbolRarity: null, backdropRarity: null, issued: null, supply: null, date: 0,
    pinned: false, model: null, symbol: null, backdrop: null, center: null,
    edge: null, sender: null, senderId: null, anonymous: false, stars: null, slug: null,
  };
}

const prevHideBots = settings.hideBotsInBlacklist;
const prevAutoload = settings.autoloadImages;
const prevCompressed = settings.sendImagesCompressed;

beforeEach(() => {
  localStorage.clear();
  resetTauriMock();
  clearTextPreviewCache();
  clearEvictedMediaCache();
  activateAccount("slot-1");
  settings.streamerMode = false;
  settings.hideBotsInBlacklist = false;
  settings.autoloadImages = false;
  settings.sendImagesCompressed = true;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  settings.hideBotsInBlacklist = prevHideBots;
  settings.autoloadImages = prevAutoload;
  settings.sendImagesCompressed = prevCompressed;
  localStorage.clear();
});

describe("R33-1: MirrorModal explicit selection & review step", () => {
  it("does not preselect source or recipient and requires explicit review confirmation before forwarding", async () => {
    const dialogs = [makeDialog({ id: 10, title: "Личный чат" }), makeDialog({ id: 20, title: "Общая группа" })];
    stubCommand("history", [makeMessage(1, { peerId: 10 }), makeMessage(2, { peerId: 10 })]);
    stubCommand("forward_messages", { rows: [], skipped: 0, forwardedSourceIds: [1, 2] });

    render(MirrorModal, { props: { dialogs, accountSlot: "slot-1", onclose: vi.fn() } });
    await settle();

    const selects = document.querySelectorAll<HTMLSelectElement>("select");
    expect(selects[0].value).toBe("0");
    expect(selects[1].value).toBe("0");

    // Pressing Prepare without selecting chats blocks scan & forwarding.
    await fireEvent.click(screen.getByRole("button", { name: "Подготовить" }));
    await settle();
    expect(callsOf("history")).toHaveLength(0);
    expect(callsOf("forward_messages")).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toContain("Выберите разные чаты");

    // Select source and target, prepare -> shows review summary without sending!
    await selectOptionValue(selects[0], "10");
    await selectOptionValue(selects[1], "20");
    await fireEvent.click(screen.getByRole("button", { name: "Подготовить" }));
    await settle();

    expect(callsOf("history")).toHaveLength(1);
    expect(callsOf("forward_messages")).toHaveLength(0);

    const review = screen.getByRole("region", { name: "Проверка перед копированием" });
    expect(review.textContent).toContain("slot-1");
    expect(review.textContent).toContain("Личный чат");
    expect(review.textContent).toContain("Общая группа");
    expect(review.textContent).toContain("За всё время");
    expect(review.textContent).toContain("Все типы");
    expect(review.textContent).toContain("2");

    // Explicit confirmation starts forwarding.
    const confirmBtn = screen.getByRole("button", { name: "Копировать 2 сообщ. в «Общая группа»" });
    await fireEvent.click(confirmBtn);
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(1);
    expect(callsOf("forward_messages")[0].args[0]).toMatchObject({ ids: [1, 2], toPeerId: 20 });
  });
});

describe("R33-2: MessageCleanerModal local-only deletion guard on channels/supergroups", () => {
  it("disables local-only deletion for channels and supergroups and lets user remove incompatible chats", async () => {
    const user = makeDialog({ id: 50, kind: "user", title: "Алиса" });
    const supergroup = makeDialog({ id: -1001234567890, kind: "group", title: "Супергруппа" });
    stubCommand("cleaner_purge_own", () => undefined);

    const { container } = render(MessageCleanerModal, {
      props: { dialogs: [user, supergroup], initialPeerId: 50, slot: "slot-1", onclose: vi.fn() },
    });
    await settle();

    const sgCheckbox = [...container.querySelectorAll<HTMLLabelElement>("label.dialog-row")]
      .find((el) => el.textContent?.includes("Супергруппа"))!
      .querySelector<HTMLInputElement>("input")!;
    await fireEvent.click(sgCheckbox);
    await fireEvent.click(screen.getByLabelText("Удалить также у собеседника (если возможно)"));

    const deleteBtn = screen.getByRole("button", { name: "Удалить мои сообщения" }) as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("только для всех");

    // Removing incompatible chats re-enables local-only delete for remaining user chat.
    await fireEvent.click(screen.getByRole("button", { name: /Убрать каналы \(1\)/ }));
    expect(deleteBtn.disabled).toBe(false);
    expect(callsOf("cleaner_purge_own")).toHaveLength(0);
  });
});

describe("R06-1 & R06-2: FolderManagerModal search scope, unloaded manual peers & dirty-state confirm", () => {
  it("indicates loaded search scope, surfaces unloaded manual selections, and confirms discarding dirty drafts", async () => {
    const dialogs: Dialog[] = [makeDialog({ id: 101, title: "Алиса" })];
    const folder = makeFolder(2, { title: "Работа", include: [101, 999], exclude: [888] });
    const onclose = vi.fn();

    render(FolderManagerModal, {
      props: { folders: [folder], dialogs, selfId: 1, slot: "slot-1", onupdated: vi.fn(), onclose },
    });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Изменить папку «Работа»" }));
    await settle();

    // R06-1: scope indicator and unloaded manual selection chips.
    expect(document.body.textContent).toContain("Поиск по загруженным чатам (1)");
    const removeInc = screen.getByRole("button", { name: "Убрать чат #999 из включённых" });
    expect(removeInc).toBeTruthy();
    expect(screen.getByRole("button", { name: "Убрать чат #888 из исключённых" })).toBeTruthy();

    const search = screen.getByRole("searchbox");
    await fireEvent.input(search, { target: { value: "несуществующий" } });
    await settle();
    expect(document.body.textContent).toContain("В загруженных чатах (1) ничего не найдено");

    // Clear search and modify draft -> R06-2 dirty confirmation on Cancel & Escape.
    await fireEvent.input(search, { target: { value: "" } });
    await fireEvent.click(removeInc);
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    const confirmDialog = screen.getByRole("alertdialog");
    expect(confirmDialog.textContent).toContain("Отменить изменения папки");
    await fireEvent.click(within(confirmDialog).getByRole("button", { name: "Отмена" }));

    // Still in editor; confirm discard via header Close -> calls onclose.
    await fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Не сохранять" }));
    expect(onclose).toHaveBeenCalledOnce();
  });
});

describe("R07-1: GroupMentionsModal delete confirmation", () => {
  it("asks for confirmation naming the mention group before deleting", async () => {
    saveGroupMentions({
      enabled: true,
      groupsOnly: true,
      groups: [{ id: "g1", trigger: "devteam", usernames: ["alice", "bob"], cooldownSec: 30, enabled: true }],
    });

    render(GroupMentionsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Удалить группу «devteam»" }));

    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("devteam");
    expect(loadGroupMentions().groups).toHaveLength(1);

    // Cancelling preserves the group.
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(loadGroupMentions().groups).toHaveLength(1);

    // Confirming removes the group.
    await fireEvent.click(screen.getByRole("button", { name: "Удалить группу «devteam»" }));
    await fireEvent.click(screen.getByRole("button", { name: "Удалить" }));
    expect(loadGroupMentions().groups).toHaveLength(0);
  });
});

describe("R07-2 & R07-3: BlockedUsersModal accessible names & focus restoration", () => {
  it("labels each Unblock button with the user's name and restores focus to the adjacent button", async () => {
    stubCommand("moderation_blocked_details", () => [
      { id: 101, name: "Алиса", username: "alice", isBot: false, blockedDate: 300 },
      { id: 202, name: "Борис", username: "boris", isBot: false, blockedDate: 200 },
    ]);
    stubCommand("moderation_set_peer_blocked", () => ({ peers: [202], revision: 2, ready: true }));

    render(BlockedUsersModal, { props: { slot: "slot-1", onclose: vi.fn() } });
    const aliceBtn = await screen.findByRole("button", { name: "Разблокировать Алиса" });
    const borisBtn = screen.getByRole("button", { name: "Разблокировать Борис" });

    aliceBtn.focus();
    await fireEvent.click(aliceBtn);
    await waitFor(() => {
      expect(document.activeElement).toBe(borisBtn);
    });
  });
});

describe("R19-1: SignedGiftModal polite live announcement on quote success", () => {
  it("announces the returned price via aria-live='polite' when quote lookup succeeds", async () => {
    stubCommand("quote_signed_gift", { token: "tok", slug: "StarGift-7", stars: "500", expiresInSeconds: 60 });
    const { container } = render(SignedGiftModal, {
      props: { slot: "slot-1", recipientId: 42, recipientName: "Ира", onclose: vi.fn() },
    });

    await fireEvent.input(screen.getByLabelText("Ссылка на подарок"), {
      target: { value: "https://t.me/nft/StarGift-7" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Узнать цену" }));
    await screen.findByRole("button", { name: /Подтвердить оплату/ });

    const live = container.querySelector('[role="status"][aria-live="polite"]');
    expect(live?.textContent).toContain("StarGift-7");
    expect(live?.textContent).toContain("500");
  });
});

describe("R19-2: ProfileGifts collection loading and retry on error", () => {
  it("shows collection loading status and error with Retry without breaking the gift grid", async () => {
    const page: ProfileGiftPage = { gifts: [makeGift("Солнце"), makeGift("Луна")], nextOffset: null, total: 2 };
    stubCommand("profile_gifts", page);
    const pendingCollections = deferredInvoke("profile_gift_collections");

    render(ProfileGifts, {
      props: {
        slot: "slot-1",
        peerId: 7,
        count: 2,
        current: () => true,
        oncopy: vi.fn(),
        copied: null,
      },
    });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Коллекции подарков" }));
    expect(screen.getByRole("status").textContent).toContain("Загружаем коллекции");

    pendingCollections.reject(new Error("timeout"));
    await settle();

    expect(screen.getByRole("alert").textContent).toContain("Не удалось загрузить коллекции");
    expect(document.querySelectorAll(".gift-tile")).toHaveLength(2);

    stubCommand("profile_gift_collections", [{ id: 1, title: "Избранные", count: 1, icon: null, animation: null }]);
    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await settle();

    expect(screen.getByRole("button", { name: /Избранные/ })).toBeTruthy();
  });
});

describe("R20-1 & R20-2: ProfileActivity partial WakaTime warning & ActivityCalendar aligned period", () => {
  it("shows partial WakaTime warning with Retry while keeping available weekly stats", async () => {
    stubCommand("chat_activity", []);
    stubCommand("public_activity", {
      provider: "wakatime",
      username: "coder",
      total: null,
      days: [],
      week: { totalSeconds: 7200, languages: [{ name: "TypeScript", percent: 100 }] },
    });

    const { container } = render(ProfileActivity, {
      props: { slot: "slot-1", peerId: 7, kind: "user", current: () => true },
    });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "WakaTime" }));
    await fireEvent.input(screen.getByPlaceholderText("Имя пользователя"), { target: { value: "coder" } });
    await fireEvent.submit(container.querySelector("form")!);
    await settle();

    expect(container.querySelector(".week-card")?.textContent).toContain("TypeScript");
    expect(container.querySelector(".partial-notice")?.textContent).toContain("Годовая карта WakaTime недоступна");

    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await settle();
    expect(callsOf("public_activity")).toHaveLength(2);
  });

  it("aligns public-service totals and period label with the visible 365-day calendar window", async () => {
    const rows = [
      { date: "2024-01-01", level: 4, value: 3600 }, // outside 365-day window ending 2026-05-01
      { date: "2026-05-01", level: 4, value: 1800 },
    ];
    const { container } = render(ActivityCalendar, {
      props: { slot: "slot-1", current: () => true, source: "wakatime", rows, total: 5400 },
    });
    await settle();

    const totalsText = container.querySelector(".totals")?.textContent ?? "";
    // Headline computes visible window sum (1800s = 30 мин), not 5400s (1 ч 30 мин), and shows the visible range.
    expect(totalsText).toContain("30 мин");
    expect(totalsText).not.toContain("1 ч 30 мин");
    expect(totalsText).toContain("Время в коде ·");
  });
});

describe("R21-1: SendFiles accessible identity on compressed photo attachments", () => {
  it("preserves file name, position, labelled group, and image alt in compressed photo mode", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const f1 = new File(["img1"], "vacation.jpg", { type: "image/jpeg" });
    const f2 = new File(["img2"], "receipt.png", { type: "image/png" });

    render(SendFiles, {
      props: {
        files: [f1, f2],
        onsend: vi.fn(),
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    const groups = screen.getAllByRole("group");
    expect(groups.some((g) => g.getAttribute("aria-labelledby") && document.getElementById(g.getAttribute("aria-labelledby")!)?.textContent?.includes("vacation.jpg"))).toBe(true);
    expect(groups.some((g) => g.getAttribute("aria-labelledby") && document.getElementById(g.getAttribute("aria-labelledby")!)?.textContent?.includes("receipt.png"))).toBe(true);
    expect(screen.getByAltText("vacation.jpg")).toBeTruthy();
    expect(screen.getByAltText("receipt.png")).toBeTruthy();

    // Moving announces new position in polite status region.
    const moveRight = screen.getAllByRole("button", { name: "Переместить вправо" })[0];
    expect(moveRight.getAttribute("aria-describedby")).toBeTruthy();
    await fireEvent.click(moveRight);
    expect(screen.getByRole("status").textContent).toContain("vacation.jpg: позиция 2 из 2");

    vi.unstubAllGlobals();
  });
});

describe("R21-2: TextFilePreview displays actionable error reason", () => {
  it("shows the specific backend error and cache-blocked reason alongside Retry", async () => {
    stubCommand("read_text_preview", () => { throw new Error("Файл повреждён"); });
    const view = render(TextFilePreview, {
      props: { peerId: 55, messageId: 77, slot: "slot-1", fileName: "log.txt" },
    });
    await fireEvent.click(view.getByRole("button", { name: "Предпросмотр log.txt" }));
    await settle();

    expect(view.getByRole("alert").textContent).toContain("Файл повреждён");
    expect(view.getByRole("button", { name: "Повторить" })).toBeTruthy();

    const finishEviction = beginMessageCacheEviction("slot-1", 55, [77]);
    try {
      await fireEvent.click(view.getByRole("button", { name: "Повторить" }));
      await settle();
      const alert = view.getByRole("alert");
      expect(alert.textContent).toContain("Загрузка заблокирована настройками кэша");
      expect(alert.textContent).toContain("настройках кэша");
    } finally {
      finishEviction?.([]);
    }
  });
});

describe("R23-1: CreatePollModal dirty-state confirmation on close", () => {
  it("confirms before discarding an in-progress poll on Escape, Cancel, or backdrop click", async () => {
    const onclose = vi.fn();
    render(CreatePollModal, { props: { onsubmit: vi.fn(), onclose } });

    await fireEvent.input(screen.getByPlaceholderText("Задайте вопрос…"), { target: { value: "Куда пойдём?" } });
    await fireEvent.keyDown(window, { key: "Escape" });

    expect(onclose).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog").textContent).toContain("Отменить создание опроса");

    // Escape cancels the confirmation and keeps the poll draft intact.
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect((screen.getByPlaceholderText("Задайте вопрос…") as HTMLInputElement).value).toBe("Куда пойдём?");

    // Confirming discard calls onclose.
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    await fireEvent.click(screen.getByRole("button", { name: "Не сохранять" }));
    expect(onclose).toHaveBeenCalledOnce();
  });
});

describe("R23-2: ScheduleSendModal input validation linkage", () => {
  it("sets aria-invalid and aria-describedby on the datetime-local input when validation fails", async () => {
    render(ScheduleSendModal, {
      props: { initialValue: "2020-01-01T00:00", onschedule: vi.fn(), oninvalid: vi.fn(), onclose: vi.fn() },
    });

    const input = screen.getByLabelText("Дата и время") as HTMLInputElement;
    expect(input.hasAttribute("aria-invalid")).toBe(false);

    await fireEvent.click(screen.getByRole("button", { name: "Запланировать" }));
    const alert = screen.getByRole("alert");
    expect(alert.id).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);

    await fireEvent.input(input, { target: { value: "2030-01-01T12:00" } });
    expect(input.hasAttribute("aria-invalid")).toBe(false);
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });
});

describe("R40-2: InstantViewModal clipboard rejection feedback", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("clears copy feedback when navigating to another article", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    stubCommand("load_instant_view", () => null);
    const props = { url: "https://example.org/a", slot: "slot-1", onclose: vi.fn(), onlink: vi.fn() };
    const view = render(InstantViewModal, { props });
    await fireEvent.click(screen.getByRole("button", { name: "Копировать ссылку" }));
    expect(screen.getByRole("status").textContent).toContain("Скопировано");
    await view.rerender({ ...props, url: "https://example.org/b" });
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it.each(["slot", "retry"])("ignores a late clipboard error after a %s change", async (change) => {
    let fail!: (reason: Error) => void;
    const writeText = vi.fn().mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }))
      .mockResolvedValueOnce(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    stubCommand("load_instant_view", () => null);
    const props = { url: "https://example.org/a", slot: "slot-1", onclose: vi.fn(), onlink: vi.fn() };
    const view = render(InstantViewModal, { props });
    const button = screen.getByRole("button", { name: "Копировать ссылку" });
    await fireEvent.click(button);
    if (change === "slot") await view.rerender({ ...props, slot: "slot-2" });
    else await fireEvent.click(button);
    const toastSeq = toastState.seq;
    fail(new Error("denied"));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(toastState.seq).toBe(toastSeq);
    expect(screen.getByRole("status").textContent).toBe(change === "slot" ? "" : "Скопировано в буфер обмена");
  });

  it("shows error toast and alert when navigator.clipboard.writeText rejects", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    stubCommand("load_instant_view", {
      url: "https://example.org/article",
      displayUrl: "example.org/article",
      siteName: "Example",
      title: "Article",
      description: null,
      author: null,
      views: 10,
      content: { rtl: false, blocks: [] },
    });

    render(InstantViewModal, {
      props: { url: "https://example.org/article", slot: "slot-1", onclose: vi.fn(), onlink: vi.fn() },
    });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Копировать ссылку" }));
    await settle();

    expect(screen.getByRole("alert").textContent).toContain("Не удалось скопировать");
    expect(toastState.kind).toBe("error");
    expect(toastState.text).toContain("Не удалось скопировать");
  });
});
