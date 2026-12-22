import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import SavedSourcesPanel, { type SavedSourceItem, type SavedSourcesPage } from "../SavedSourcesPanel.svelte";
import { settle } from "../test-setup/chat";

function makeSource(overrides: Partial<SavedSourceItem> = {}): SavedSourceItem {
  return {
    peerId: 100,
    title: "Источник 1",
    kind: "channel",
    hiddenAuthor: false,
    topMessageId: 1,
    lastDate: 1_700_000_000,
    lastText: "Последнее сообщение",
    unreadCount: 0,
    pinned: false,
    tags: ["work"],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("SavedSourcesPanel (E4)", () => {
  it("portals to body, renders hidden-author badge, filters by tag, and paginates with error recovery", async () => {
    const invoker = document.createElement("button");
    document.body.appendChild(invoker);
    invoker.focus();

    let callCount = 0;
    let shouldFailNext = true;
    const loadPage = vi.fn(async (cursor: string | null, tag: string | null): Promise<SavedSourcesPage> => {
      callCount += 1;
      if (tag === "news") {
        return {
          items: [makeSource({ peerId: 300, title: "Новости", tags: ["news"] })],
          nextCursor: null,
          hasMore: false,
          availableTags: ["work", "news"],
        };
      }
      if (cursor === "c2") {
        if (shouldFailNext) {
          shouldFailNext = false;
          throw new Error("Сетевой сбой");
        }
        return {
          items: [makeSource({ peerId: 200, topMessageId: 2, title: "Вторая страница" })],
          nextCursor: null,
          hasMore: false,
          availableTags: ["work", "news"],
        };
      }
      return {
        items: [makeSource({ peerId: 100, topMessageId: 1, title: "Анонимный автор", hiddenAuthor: true })],
        nextCursor: "c2",
        hasMore: true,
        availableTags: ["work", "news"],
      };
    });

    const onselectsource = vi.fn();
    const onclose = vi.fn();
    const { unmount } = render(SavedSourcesPanel, {
      props: { slot: "42", loadPage, onselectsource, onclose },
    });
    await settle(6);

    const dialog = screen.getByRole("dialog", { name: "Источники Избранного" });
    expect(dialog.closest(".ss-backdrop")?.parentElement).toBe(document.body);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(screen.getByText("Скрытый автор")).toBeTruthy();

    // Pagination failure keeps page 1 loaded and allows retry.
    await fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await settle(6);
    expect(screen.getByRole("alert").textContent).toContain("Сетевой сбой");
    expect(screen.getByText("Анонимный автор")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await settle(6);
    expect(screen.getByText("Анонимный автор")).toBeTruthy();
    expect(screen.getByText("Вторая страница")).toBeTruthy();

    // Selecting a source invokes callback.
    await fireEvent.click(screen.getByText("Вторая страница"));
    expect(onselectsource).toHaveBeenCalledWith(expect.objectContaining({ peerId: 200 }));

    // Filtering by tag resets pagination and calls loadPage(null, "news").
    await fireEvent.click(screen.getByRole("button", { name: "news" }));
    await settle(6);
    expect(loadPage).toHaveBeenLastCalledWith(null, "news");
    expect(screen.getByText("Новости")).toBeTruthy();
    expect(callCount).toBe(4);

    // Tab trap keeps focus inside dialog; Escape closes; unmount restores invoker.
    const tabEvt = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    dialog.dispatchEvent(tabEvt);
    expect(dialog.contains(document.activeElement)).toBe(true);

    await fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });

  it("ignores stale responses when slot changes", async () => {
    let resolveFirst!: (page: SavedSourcesPage) => void;
    const loadPage = vi.fn((_cursor: string | null, _tag: string | null) => {
      if (loadPage.mock.calls.length === 1) {
        return new Promise<SavedSourcesPage>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        items: [makeSource({ peerId: 999, title: "Новый слот" })],
        nextCursor: null,
        hasMore: false,
        availableTags: [],
      });
    });

    const view = render(SavedSourcesPanel, {
      props: { slot: "42", loadPage, onselectsource: vi.fn(), onclose: vi.fn() },
    });
    await settle(4);

    await view.rerender({ slot: "777", loadPage, onselectsource: vi.fn(), onclose: vi.fn() });
    await settle(6);
    expect(screen.getByText("Новый слот")).toBeTruthy();

    resolveFirst({
      items: [makeSource({ peerId: 111, title: "Старый слот" })],
      nextCursor: null,
      hasMore: false,
      availableTags: [],
    });
    await settle(6);
    expect(screen.queryByText("Старый слот")).toBeNull();
    expect(screen.getByText("Новый слот")).toBeTruthy();
  });

  it("allows continuing rare-tag scan when first page is empty but hasMore is true", async () => {
    let failContinue = true;
    const loadPage = vi.fn(async (cursor: string | null, tag: string | null): Promise<SavedSourcesPage> => {
      if (tag === "Редкий" && cursor === null) {
        return {
          items: [],
          hasMore: true,
          nextCursor: "sd:v2:100:5:999",
          availableTags: ["Редкий"],
        };
      }
      if (tag === "Редкий" && cursor === "sd:v2:100:5:999") {
        if (failContinue) {
          failContinue = false;
          throw new Error("Временный сбой");
        }
        return {
          items: [makeSource({ peerId: 555, topMessageId: 42, title: "Найденный редкий источник", tags: ["Редкий"] })],
          hasMore: false,
          nextCursor: null,
          availableTags: ["Редкий"],
        };
      }
      return {
        items: [makeSource({ peerId: 1, title: "Начальный" })],
        hasMore: false,
        nextCursor: null,
        availableTags: ["Редкий"],
      };
    });

    render(SavedSourcesPanel, {
      props: { slot: "42", loadPage, onselectsource: vi.fn(), onclose: vi.fn() },
    });
    await settle(6);

    await fireEvent.click(screen.getByRole("button", { name: "Редкий" }));
    await settle(6);

    expect(screen.getByText("В просмотренных источниках по этому тегу совпадений пока нет.")).toBeTruthy();
    const searchMoreBtn = screen.getByRole("button", { name: "Искать дальше" });
    await fireEvent.click(searchMoreBtn);
    await settle(6);
    expect(loadPage).toHaveBeenCalledWith("sd:v2:100:5:999", "Редкий");
    expect(screen.getByRole("alert").textContent).toContain("Временный сбой");

    await fireEvent.click(screen.getByRole("button", { name: "Искать дальше" }));
    await settle(6);
    expect(screen.getByText("Найденный редкий источник")).toBeTruthy();
  });

  it("distinguishes 3 consecutive empty pages with hasMore from terminal exhaustion before finding a match on page 4", async () => {
    const emptyPages: Record<string, SavedSourcesPage> = {
      start: { items: [], hasMore: true, nextCursor: "sd:v2:300:3:3", availableTags: ["Редкий"] },
      "sd:v2:300:3:3": { items: [], hasMore: true, nextCursor: "sd:v2:200:2:2", availableTags: ["Редкий"] },
      "sd:v2:200:2:2": { items: [], hasMore: true, nextCursor: "sd:v2:100:1:1", availableTags: ["Редкий"] },
      "sd:v2:100:1:1": {
        items: [makeSource({ peerId: 909, topMessageId: 77, title: "Матч на 4-й странице", tags: ["Редкий"] })],
        hasMore: false,
        nextCursor: null,
        availableTags: ["Редкий"],
      },
    };
    const loadPage = vi.fn(async (cursor: string | null, tag: string | null): Promise<SavedSourcesPage> => {
      if (tag === "Редкий") {
        return emptyPages[cursor ?? "start"];
      }
      return { items: [], hasMore: false, nextCursor: null, availableTags: ["Редкий"] };
    });

    render(SavedSourcesPanel, {
      props: { slot: "42", loadPage, onselectsource: vi.fn(), onclose: vi.fn() },
    });
    await settle(6);

    await fireEvent.click(screen.getByRole("button", { name: "Редкий" }));
    await settle(6);

    for (const expectedCursor of ["sd:v2:300:3:3", "sd:v2:200:2:2", "sd:v2:100:1:1"]) {
      expect(screen.getByText("В просмотренных источниках по этому тегу совпадений пока нет.")).toBeTruthy();
      expect(screen.queryByText("По выбранному тегу источников пока нет.")).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "Искать дальше" }));
      await settle(6);
      expect(loadPage).toHaveBeenLastCalledWith(expectedCursor, "Редкий");
    }

    expect(screen.getByText("Матч на 4-й странице")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Искать дальше" })).toBeNull();
  });

  it("stops when the backend repeats a saved-sources cursor", async () => {
    const loadPage = vi.fn(async (cursor: string | null): Promise<SavedSourcesPage> => ({
      items: [makeSource({ peerId: cursor ? 200 : 100 })],
      nextCursor: cursor ?? "loop",
      hasMore: true,
      availableTags: [],
    }));
    render(SavedSourcesPanel, { props: { slot: "42", loadPage, onselectsource: vi.fn(), onclose: vi.fn() } });
    await settle(6);
    await fireEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await settle(6);
    expect(loadPage).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Загрузить ещё" })).toBeNull();
  });
});
