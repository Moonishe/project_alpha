import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ChannelFeedModal from "../ChannelFeedModal.svelte";
import type { FeedPost } from "../ipc";
import { saveSettings, settings } from "../settings.svelte";
import { tick } from "svelte";
import { makeDialog } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";

function makePost(overrides: Partial<FeedPost> & { id: number }): FeedPost {
  const peerId = overrides.peerId ?? -10010;
  return {
    peerId,
    peerTitle: overrides.peerTitle ?? "Tech News",
    peerPhotoId: null,
    isLocal: overrides.isLocal ?? false,
    message: {
      id: overrides.id,
      peerId,
      senderId: peerId,
      senderName: overrides.peerTitle ?? "Tech News",
      date: overrides.message?.date ?? 1_700_000_000 + overrides.id,
      text: overrides.message?.text ?? `Post ${overrides.id}`,
      kind: overrides.message?.kind ?? "text",
      outgoing: false,
      edited: false,
      imageW: 0,
      imageH: 0,
      fileName: "",
      fileSize: 0,
      playable: false,
      groupedId: null,
      reactions: [],
      duration: 0,
      entities: [],
      web: null,
      replyToId: null,
      deleted: false,
      deletedAt: null,
      mediaPath: null,
      ephemeral: false,
      forwards: overrides.message?.forwards ?? 0,
    },
  };
}

describe("ChannelFeedModal", () => {
  it("masks feed spoilers and renders typed checklists instead of the flattened cache", async () => {
    const ordinary = makePost({ id: 401 });
    Object.assign(ordinary.message, { text: "PIN 1234", entities: [{ kind: "spoiler", offset: 4, length: 4 }] });
    const check = makePost({ id: 402 });
    Object.assign(check.message, { kind: "todo", text: "", fileName: "Plan PRIVATE_TITLE\n☐ Code PRIVATE_TASK", todo: {
      title: "Plan PRIVATE_TITLE", titleEntities: [{ kind: "spoiler", offset: 5, length: 13 }],
      items: [{ id: 1, text: "Code PRIVATE_TASK", entities: [{ kind: "spoiler", offset: 5, length: 12 }], completed: false }],
    } });
    const old = makePost({ id: 403 });
    Object.assign(old.message, { kind: "todo", text: "", fileName: "Legacy private content" });
    stubCommand("channel_feed", () => [ordinary, check, old]);
    const onopenpost = vi.fn();
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost, onclose: vi.fn() } });
    await screen.findByText("PIN ••••");
    const bodies = Array.from(document.querySelectorAll(".feed-card-body"), el => el.textContent?.trim());
    expect(bodies).toEqual(["PIN ••••", "Plan •••••••••••••\n☐ Code ••••••••••••", "Список дел"]);
    expect(document.body.textContent).not.toContain("PRIVATE_TASK");
    await fireEvent.click(screen.getByText("PIN ••••"));
    expect(onopenpost).toHaveBeenCalledWith(ordinary);
  });

  it("omits whitespace-only todo items so bare checkboxes never render", async () => {
    const check = makePost({ id: 404 });
    Object.assign(check.message, {
      kind: "todo",
      text: "",
      fileName: "",
      todo: {
        title: "   ",
        titleEntities: [],
        items: [
          { id: 1, text: "", entities: [], completed: false },
          { id: 2, text: "   \t  ", entities: [], completed: true },
          { id: 3, text: "Buy milk", entities: [], completed: false },
          { id: 4, text: "Done task", entities: [], completed: true },
        ],
      },
    });
    const allBlank = makePost({ id: 405 });
    Object.assign(allBlank.message, {
      kind: "todo",
      text: "",
      fileName: "",
      todo: {
        title: " ",
        titleEntities: [],
        items: [{ id: 1, text: "   ", entities: [], completed: true }],
      },
    });
    stubCommand("channel_feed", () => [check, allBlank]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText(/Buy milk/);
    const bodies = Array.from(document.querySelectorAll(".feed-card-body"), (el) => el.textContent?.trim());
    expect(bodies).toEqual(["☐ Buy milk\n☑ Done task", "Список дел"]);
    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), { target: { value: "buy milk" } });
    expect(document.querySelectorAll(".feed-card-body")).toHaveLength(1);
  });
  it("clears filters and unfinished category selections across accounts", async () => {
    stubCommand("channel_feed", (args: unknown[]) => [(args[0] as { slot: string }).slot === "0"
      ? makePost({ id: 1 }) : makePost({ id: 2, peerId: -10020, peerTitle: "Other" })]);
    const props = { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() };
    const view = render(ChannelFeedModal, { props });
    await screen.findByText("Post 1");
    await fireEvent.click(screen.getByText("Категория"));
    await fireEvent.input(screen.getByPlaceholderText(/Название категории/), { target: { value: "Private" } });
    await fireEvent.click(screen.getByRole("checkbox"));
    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), { target: { value: "Post 1" } });
    await view.rerender({ ...props, accountSlot: "1" });
    expect(screen.queryByDisplayValue("Private")).toBeNull();
    expect(screen.queryByDisplayValue("Post 1")).toBeNull();
    await screen.findByText("Post 2");
    await fireEvent.click(screen.getByText("Категория"));
    expect(screen.getByText("Создать").hasAttribute("disabled")).toBe(true);
  });

  it("ignores a late refresh failure after switching away and back", async () => {
    let reject!: (e: Error) => void;
    const refresh = new Promise<void>((_, fail) => { reject = fail; });
    stubCommand("refresh_local_channels", () => refresh);
    stubCommand("channel_feed", () => [makePost({ id: 1 })]);
    const props = { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() };
    const view = render(ChannelFeedModal, { props });
    await screen.findByText("Post 1");
    await fireEvent.click(screen.getByText("Обновить локальные"));
    await view.rerender({ ...props, accountSlot: "1" });
    await view.rerender(props);
    await screen.findByText("Post 1");
    reject(new Error("outdated refresh"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("outdated refresh")).toBeNull();
  });

  it("deduplicates the initial page and avoids looping on a repeated page", async () => {
    const page = Array.from({ length: 40 }, (_, i) => makePost({ id: 100 - i }));
    page[1] = page[0];
    page[2] = makePost({ id: 100, peerId: -10020, peerTitle: "Other" });
    stubCommand("channel_feed", () => page);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText("Post 61");
    expect(screen.getAllByText("Post 100")).toHaveLength(2);
    await fireEvent.click(screen.getByText("Показать ещё"));
    await waitFor(() => expect(screen.queryByText("Показать ещё")).toBeNull());
  });

  it("deduplicates overlapping and repeated rows within the next page", async () => {
    const page = Array.from({ length: 40 }, (_, i) => makePost({ id: 100 - i }));
    const next = makePost({ id: 60 });
    const feed = vi.fn().mockReturnValueOnce(page).mockReturnValueOnce([page[39], next, next]);
    stubCommand("channel_feed", () => feed());
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await fireEvent.click(await screen.findByText("Показать ещё"));
    await screen.findByText("Post 60");
    expect(screen.getAllByText("Post 61")).toHaveLength(1);
  });

  it("keeps the category editor and selection open after a storage failure", async () => {
    stubCommand("channel_feed", () => [makePost({ id: 1 })]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText("Post 1");
    await fireEvent.click(screen.getByText("Категория"));
    await fireEvent.input(screen.getByPlaceholderText(/Название категории/), { target: { value: "New" } });
    await fireEvent.click(screen.getByRole("checkbox"));
    const previous = settings.feedCategories;
    try {
      vi.stubGlobal("localStorage", { setItem() { throw new Error("quota"); } });
      await fireEvent.click(screen.getByText("Создать"));
      expect(screen.getByRole("alert").textContent).toContain("сохранить");
      expect(screen.getByDisplayValue("New")).toBeTruthy();
      expect(settings.feedCategories).toEqual(previous);
      vi.unstubAllGlobals();
      await fireEvent.click(screen.getByText("Создать"));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(settings.feedCategories.at(-1)).toMatchObject({ name: "New", peerIds: [-10010] });
    } finally {
      vi.unstubAllGlobals();
      settings.feedCategories = previous;
      saveSettings();
    }
  });

  it("does not request recommendations for the previous account's channel on a slot change", async () => {
    stubCommand("channel_feed", () => [makePost({ id: 1 })]);
    stubCommand("channel_recommendations", () => []);
    const props = { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() };
    const view = render(ChannelFeedModal, { props });
    await screen.findByText("Post 1");
    await fireEvent.click(screen.getByTitle("Фильтровать по каналу"));
    await fireEvent.click(screen.getByText("Рекомендации"));
    await screen.findByText("Нет рекомендаций для выбранного канала.");
    await view.rerender({ ...props, accountSlot: "1" });
    const calls = callsOf("channel_recommendations").map((c) => c.args[0]);
    expect(calls).toEqual([{ slot: "0", peerId: -10010 }]);
  });

  it("renders repeated channel recommendations only once", async () => {
    const channel = { id: -10040, title: "Repeated" };
    stubCommand("channel_feed", () => []);
    stubCommand("channel_recommendations", () => [channel, channel]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await fireEvent.click(screen.getByText("Рекомендации"));
    await screen.findByText("Repeated");
  });


  it("shows posts before the auxiliary list resolves and includes local channels without posts", async () => {
    const local = deferredInvoke("list_local_channels");
    stubCommand("channel_feed", [makePost({ id: 56, peerTitle: "Дневник учёбы" })]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect.soft(screen.queryByText("Post 56")).toBeTruthy();
    local.resolve([{ peerId: -7, title: "Локальный музей", unreadCount: 1 }]);
    await screen.findByText(/Локальный музей/);
    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), { target: { value: "дневник   учебы" } });
    expect(screen.getByText("Post 56")).toBeTruthy();
  });

  it.each([false, true])("publishes only applied bulk reads before reloading a replaced subscription (applied=%s)", async (applied) => {
    const old = { peerId: -7, title: "Local", subscriptionId: "old", unreadCount: 3, lastMsgId: 50, readThroughId: 57 };
    const fresh = { ...old, subscriptionId: "new", unreadCount: 4 };
    stubCommand("list_local_channels", [old]);
    stubCommand("channel_feed", []);
    const read = deferredInvoke("mark_local_channel_read");
    const onlocalchannels = vi.fn();
    const onlocalread = vi.fn();
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn(), onlocalchannels, onlocalread } });
    await fireEvent.click(await screen.findByText("Прочитать все"));
    expect(callsOf("mark_local_channel_read")[0].args[0]).toEqual({ slot: "0", peerId: -7, subscriptionId: "old", maxId: 57 });
    stubCommand("list_local_channels", [fresh]);
    read.resolve(applied);
    await waitFor(() => expect(document.querySelector(".feed-unread-pill")?.textContent?.trim()).toBe("4"));
    expect(onlocalchannels.mock.calls).toEqual([[[old]], [[fresh]]]);
    expect(onlocalread.mock.calls).toEqual(applied ? [[old]] : []);
  });

  it("keeps the feed on a local list failure and retries the missing list only", async () => {
    const local = deferredInvoke("list_local_channels");
    stubCommand("channel_feed", [makePost({ id: 30 })]);
    const dialogs = [makeDialog({ title: "Публикации", kind: "channel", unread: 1 })];
    render(ChannelFeedModal, { props: { accountSlot: "0", dialogs, onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText("Post 30");
    const read = screen.getByRole("button", { name: "Прочитать все" });
    expect.soft(read.hasAttribute("disabled")).toBe(true);
    local.reject(new Error("offline"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect.soft(screen.queryByRole("alert")?.textContent).toContain("локальные каналы");
    expect.soft(read.hasAttribute("disabled")).toBe(true);
    stubCommand("list_local_channels", [{ peerId: -3, title: "Вестник", unreadCount: 1 }]);
    await fireEvent.click(screen.getByText("Повторить"));
    await screen.findByText(/Вестник/);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(read.hasAttribute("disabled")).toBe(false);
    expect(callsOf("channel_feed")).toHaveLength(1);
    expect(callsOf("list_local_channels")).toHaveLength(2);
  });

  it("shows one retry action for a failed next page and leaves loaded cards available", async () => {
    stubCommand("channel_feed", Array.from({ length: 40 }, (_, i) => makePost({ id: i + 41 })));
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    const more = await screen.findByText("Показать ещё");
    const request = deferredInvoke("channel_feed");
    await fireEvent.click(more);
    request.reject(new Error("offline"));
    const again = await screen.findByText("Повторить");
    expect.soft(screen.queryByText("Показать ещё")).toBeNull();
    expect(screen.getByText("Post 41")).toBeTruthy();
    stubCommand("channel_feed", [makePost({ id: 30 })]);
    await fireEvent.click(again);
    await screen.findByText("Post 30");
    expect(callsOf("channel_feed")[2].args).toEqual(callsOf("channel_feed")[1].args);
  });

  it("closes the hidden section immediately when the last channel returns", async () => {
    const onclose = vi.fn();
    settings.feedHiddenPeers = [-10010];
    stubCommand("channel_feed", [makePost({ id: 4 })]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose } });
    await fireEvent.click(await screen.findByTitle("Скрытые каналы"));
    await fireEvent.click(screen.getByTitle("Вернуть канал в ленту"));
    await screen.findByText("Post 4");
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("retries an errored filter without reusing the old cursor or hiding every other channel", async () => {
    const first = Array.from({ length: 40 }, (_, i) => makePost({ id: 50 - i }));
    first[0] = makePost({ id: 50, peerId: -8, peerTitle: "Second" });
    stubCommand("channel_feed", first);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText("Показать ещё");
    const error = deferredInvoke("channel_feed");
    await fireEvent.click(screen.getAllByTitle("Фильтровать по каналу")[0]);
    error.reject({ code: "OFFLINE", message: "No connection" });
    await screen.findByRole("alert");
    expect.soft(screen.queryByText("Показать ещё")).toBeNull();
    expect.soft(screen.queryByText("Post 50")).toBeNull();
    stubCommand("channel_feed", [first[0]]);
    await fireEvent.click(screen.getByText("Повторить"));
    await screen.findByText("Post 50");
    expect(screen.getAllByTitle("Фильтровать по каналу")).toHaveLength(2);
    expect(callsOf("channel_feed").at(-1)?.args[0]).toMatchObject({ peerId: -8 });
  });

  it("masks posts, category drafts and controls, and halts marking before the next channel", async () => {
    stubCommand("channel_feed", [makePost({ id: 42 })]);
    const dialogs = [1, 2].map((id) => makeDialog({ id, title: "Секретный канал", kind: "channel", unread: 3 }));
    const pending = deferredInvoke("mark_read");
    const props = { accountSlot: "0", dialogs, onopenpost: vi.fn(), onclose: vi.fn(), onmarkread: vi.fn() };
    const { container } = render(ChannelFeedModal, { props });
    await screen.findByText("Post 42");
    await fireEvent.click(screen.getByText("Категория"));
    await fireEvent.input(screen.getByPlaceholderText(/Название категории/), { target: { value: "Мой список" } });
    await fireEvent.click(screen.getByText("Прочитать все"));
    const prior = settings.streamerMode;
    try {
      settings.streamerMode = true;
      await tick();
      expect.soft(container.innerHTML).not.toMatch(/Post 42|Tech News|Секретный канал|Мой список/);
      expect.soft(container.querySelector("input")).toBeNull();
      settings.streamerMode = false;
      await tick();
      pending.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect.soft(callsOf("mark_read")).toHaveLength(1);
      expect.soft(props.onmarkread).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("Мой список")).toBeTruthy();
    } finally { settings.streamerMode = prior; }
  });

  it("lets composition and a higher overlay own Escape, then closes the editor before the feed", async () => {
    const onclose = vi.fn();
    stubCommand("channel_feed", [makePost({ id: 5 })]);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose } });
    await fireEvent.click(screen.getByText("Категория"));
    const name = screen.getByPlaceholderText(/Название категории/);
    await fireEvent.keyDown(name, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(name, { key: "Escape", keyCode: 229 });
    const upper = document.createElement("div");
    upper.className = "lock-overlay";
    document.body.appendChild(upper);
    try { await fireEvent.keyDown(name, { key: "Escape" }); } finally { upper.remove(); }
    expect.soft(onclose).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText(/Название категории/)).toBeTruthy();
    await fireEvent.keyDown(name, { key: "Escape" });
    expect.soft(screen.queryByPlaceholderText(/Название категории/)).toBeNull();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
  });

  it("doesn't repeat recommendations on each additional page", async () => {
    stubCommand("channel_feed", Array.from({ length: 40 }, (_, i) => makePost({ id: 100 - i })));
    stubCommand("channel_recommendations", []);
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await fireEvent.click(await screen.findByTitle("Фильтровать по каналу"));
    await fireEvent.click(screen.getByText("Рекомендации"));
    await screen.findByText("Нет рекомендаций для выбранного канала.");
    await fireEvent.click(screen.getByText("Показать ещё"));
    await waitFor(() => expect(screen.queryByText("Показать ещё")).toBeNull());
    expect(callsOf("channel_recommendations")).toHaveLength(1);
  });

  beforeEach(() => {
    resetTauriMock();
  });

  afterEach(() => {
    cleanup();
  });

  it("loads feed, filters locally, paginates with keyset cursor, and opens clicked posts", async () => {
    const firstPage: FeedPost[] = Array.from({ length: 40 }, (_, i) =>
      makePost({
        id: 200 - i,
        peerId: i === 0 ? -10020 : -10010,
        peerTitle: i === 0 ? "Local Mirror" : "Tech News",
        isLocal: i === 0,
        message: {
          ...makePost({ id: 200 - i }).message,
          date: 1_700_001_000 - i * 10,
          text: i === 0 ? "Breaking release" : `News item ${i}`,
          forwards: i === 0 ? 12 : 0,
        },
      }),
    );
    const secondPage: FeedPost[] = [
      makePost({ id: 50, peerId: -10010, peerTitle: "Tech News", isLocal: false }),
    ];

    const feedSpy = vi.fn().mockReturnValueOnce(firstPage).mockReturnValueOnce(secondPage);
    stubCommand("channel_feed", () => feedSpy());

    const onopenpost = vi.fn();
    const onclose = vi.fn();
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost, onclose } });

    await waitFor(() => expect(screen.getByText("Breaking release")).toBeTruthy());
    expect(screen.getByText("Локальный")).toBeTruthy();

    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), {
      target: { value: "Breaking" },
    });
    expect(screen.queryByText("News item 1")).toBeNull();
    expect(screen.getByText("Breaking release")).toBeTruthy();

    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), {
      target: { value: "" },
    });

    await fireEvent.click(screen.getByRole("button", { name: "Показать ещё" }));
    await waitFor(() => expect(callsOf("channel_feed")).toHaveLength(2));
    expect(callsOf("channel_feed")[1].args[0]).toMatchObject({
      slot: "0",
      limit: 40,
      beforeDate: firstPage[39].message.date,
      beforeId: firstPage[39].message.id,
      beforePeerId: firstPage[39].peerId,
      peerId: null,
    });

    await fireEvent.click(screen.getByText("Breaking release"));
    expect(onopenpost).toHaveBeenCalledWith(firstPage[0]);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("reloads channel_feed with peerId=null when switching from a single channel to a category", async () => {
    settings.feedCategories = [{ id: "cat-b", name: "CatB", emoji: "🛰️", peerIds: [-10020] }];
    saveSettings();

    const chA = makePost({
      id: 10,
      peerId: -10010,
      peerTitle: "Channel A",
      message: { ...makePost({ id: 10 }).message, text: "Alpha post" },
    });
    const chB = makePost({
      id: 20,
      peerId: -10020,
      peerTitle: "Channel B",
      message: { ...makePost({ id: 20 }).message, text: "Beta post" },
    });

    stubCommand("channel_feed", (args: unknown[]) => {
      const req = args[0] as { peerId?: number | null };
      if (req.peerId === -10010) return [chA];
      return [chA, chB];
    });

    render(ChannelFeedModal, {
      props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() },
    });

    await waitFor(() => expect(screen.getByText("Alpha post")).toBeTruthy());
    const tabs = screen.getByRole("group", { name: "Фильтр по каналу" });
    const chanABtn = [...tabs.querySelectorAll("button")].find((b) => b.textContent?.includes("Channel A"))!;
    await fireEvent.click(chanABtn);

    await waitFor(() =>
      expect(callsOf("channel_feed").some((c) => (c.args[0] as { peerId?: number | null }).peerId === -10010)).toBe(true),
    );
    expect(screen.queryByText("Beta post")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "🛰️ CatB" }));
    await waitFor(() => expect(screen.getByText("Beta post")).toBeTruthy());
    const lastReq = callsOf("channel_feed").at(-1)!.args[0] as { peerId?: number | null };
    expect(lastReq.peerId).toBeNull();
  });

  it("keeps Escape and focus trap active when a lower overlay survives beneath the feed (R30-1)", async () => {
    const lower = document.createElement("div");
    lower.className = "comments-panel";
    lower.style.zIndex = "20";
    document.body.prepend(lower);

    const onclose = vi.fn();
    stubCommand("channel_feed", [makePost({ id: 77 })]);
    try {
      render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose } });
      await screen.findByText("Post 77");

      const wrap = document.querySelector<HTMLElement>(".channel-feed-wrap.channel-feed-modal")!;
      expect(wrap).not.toBeNull();
      wrap.style.zIndex = "50";

      const dialog = screen.getByRole("dialog", { name: "Лента каналов" });
      const closeBtn = screen.getByRole("button", { name: "Закрыть" });
      closeBtn.focus();
      await fireEvent.keyDown(closeBtn, { key: "Tab" });
      expect(dialog.contains(document.activeElement)).toBe(true);

      await fireEvent.keyDown(window, { key: "Escape" });
      expect(onclose).toHaveBeenCalledOnce();
    } finally {
      lower.remove();
    }
  });

  it("distinguishes remaining pages from final empty state on search and scans older pages (R30-2)", async () => {
    const firstPage = Array.from({ length: 40 }, (_, i) =>
      makePost({
        id: 200 - i,
        message: { ...makePost({ id: 200 - i }).message, date: 1_700_002_000 - i * 10, text: `General ${i}` },
      }),
    );
    const secondPage = [
      makePost({
        id: 10,
        message: { ...makePost({ id: 10 }).message, date: 1_700_000_010, text: "Target needle post" },
      }),
    ];
    const feedSpy = vi.fn().mockReturnValueOnce(firstPage).mockReturnValueOnce(secondPage);
    stubCommand("channel_feed", () => feedSpy());

    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() } });
    await screen.findByText("General 0");

    const searchInput = screen.getByPlaceholderText("Поиск по ленте…");
    await fireEvent.input(searchInput, { target: { value: "needle" } });

    // Must not falsely declare final empty state while hasMore is true
    expect(screen.queryByText("Нет публикаций по выбранным фильтрам.")).toBeNull();
    expect(screen.getByText(/Среди 40 загруженных публикаций совпадений нет/)).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Искать в более ранних" }));
    await screen.findByText("Target needle post");

    // Once all pages are exhausted (hasMore === false), an unmatched query shows final empty text
    await fireEvent.input(searchInput, { target: { value: "nonexistent-xyz" } });
    expect(screen.getByText("Нет публикаций по выбранным фильтрам.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Искать в более ранних" })).toBeNull();
  });

  it("renders long channel chips with ellipsis labels, tooltips, and separate hide button without overlapping empty state", async () => {
    const longTitle = "project_alpha Very Long Channel Updates Feed Name";
    stubCommand("channel_feed", () => [
      makePost({ id: 1, peerId: -10055, peerTitle: longTitle, isLocal: false }),
    ]);

    render(ChannelFeedModal, {
      props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() },
    });

    await waitFor(() => expect(screen.getAllByText(longTitle).length).toBeGreaterThanOrEqual(1));
    const chipBar = screen.getByRole("group", { name: "Фильтр по каналу" });
    const chipLabel = chipBar.querySelector(".feed-chip-label")!;
    expect(chipLabel.textContent).toBe(longTitle);
    expect(chipLabel.getAttribute("title")).toBe(longTitle);
    const hideBtn = chipBar.querySelector<HTMLButtonElement>(".feed-chip-x")!;
    expect(hideBtn.getAttribute("aria-label")).toBe(`Скрыть ${longTitle} из ленты`);

    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), {
      target: { value: "no-match-anywhere" },
    });
    const emptyEl = screen.getByText("Нет публикаций по выбранным фильтрам.");
    expect(chipBar.contains(emptyEl)).toBe(false);
    expect(emptyEl.closest(".feed-list")).toBeTruthy();
  });

  it("searches masked preview text and structured todo cards without revealing spoiler text", async () => {
    const spoilerPost = makePost({ id: 101, peerTitle: "News" });
    Object.assign(spoilerPost.message, {
      text: "Visible secret-code tail",
      entities: [{ kind: "spoiler", offset: 8, length: 11 }],
    });
    const todoPost = makePost({ id: 102, peerTitle: "Tasks" });
    Object.assign(todoPost.message, {
      text: "",
      kind: "todo",
      fileName: "legacy-hidden-needle",
      todo: {
        title: "Release checklist",
        titleEntities: [],
        items: [{ id: 1, text: "Verify launch", entities: [], completed: false }],
      },
    });
    stubCommand("channel_feed", () => [spoilerPost, todoPost]);

    render(ChannelFeedModal, {
      props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() },
    });
    await screen.findByText(/Visible/);

    const searchInput = screen.getByPlaceholderText("Поиск по ленте…");
    await fireEvent.input(searchInput, { target: { value: "secret-code" } });
    expect(screen.getByText("Нет публикаций по выбранным фильтрам.")).toBeTruthy();

    await fireEvent.input(searchInput, { target: { value: "legacy-hidden-needle" } });
    expect(screen.getByText("Нет публикаций по выбранным фильтрам.")).toBeTruthy();

    await fireEvent.input(searchInput, { target: { value: "Verify launch" } });
    expect(screen.getByText(/Release checklist/)).toBeTruthy();
    expect(screen.queryByText(/Visible/)).toBeNull();
  });
});
