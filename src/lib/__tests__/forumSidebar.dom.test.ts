import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import { settings } from "../settings.svelte";
import ForumSidebar from "../ForumSidebar.svelte";
import { forumDraftKey, mergeForumPage, mergeForumTopics, type ForumTopic } from "../forum";

function topic(id: number, title: string, extra: Partial<ForumTopic> = {}): ForumTopic {
  return {
    id, title, iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
    readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false,
    hidden: false, preview: "", ...extra,
  };
}

describe("Forum sidebar", () => {
  it("accepts server-side message deletions without reverting the read position", () => {
    const current = [topic(21, "Чат", { topMessageId: 700, readInboxMaxId: 698, readOutboxMaxId: 679, unread: 1 })];
    const older = topic(21, "Новая тема", { topMessageId: 696, readInboxMaxId: 670, readOutboxMaxId: 673, unread: 4 });
    expect(mergeForumPage(current, current, { topics: [older], next: null, deletedIds: [] })).toEqual([
      { ...older, readInboxMaxId: 698, readOutboxMaxId: 679, unread: 0 },
    ]);
  });

  it("hides names, previews, tooltips and backend details while keeping the active topic usable", async () => {
    const onselect = vi.fn();
    const before = settings.streamerMode;
    settings.streamerMode = true;
    try {
      const view = render(ForumSidebar, { props: {
        title: "Учебный чат", topics: [topic(98765, "Собрание", { preview: "Адрес встречи", hidden: true })],
        activeTopicId: 98765, error: "Ошибка Учебный чат", onselect,
      } });
      expect.soft(view.container.innerHTML).not.toMatch(/Учебный чат|Собрание|Адрес встречи|98765/);
      await fireEvent.click(view.container.querySelector("button[aria-current]")!);
      expect(onselect).toHaveBeenCalledWith(98765);
      settings.streamerMode = false;
      await tick();
      expect(view.getByText("Собрание")).toBeTruthy();
      expect(view.getByText("Адрес встречи")).toBeTruthy();
    } finally { settings.streamerMode = before; }
  });

  it("keeps anonymous topic labels stable after a reorder", async () => {
    const before = settings.streamerMode;
    settings.streamerMode = true;
    try {
      const a = topic(1, "Общая"), b = topic(78, "Заметки");
      const props = { topics: [a, b], activeTopicId: 78, onselect: vi.fn() };
      const view = render(ForumSidebar, { props });
      const current = () => view.container.querySelector(".topic[aria-current] .topic-label")?.textContent;
      const label = current();
      expect(label).toBeTruthy();
      await view.rerender({ ...props, topics: [b, a] });
      expect(current()).toBe(label);
    } finally { settings.streamerMode = before; }
  });

  it("moves focus with arrows, Home and End, skipping closed destinations without sending", async () => {
    const onselect = vi.fn();
    const view = render(ForumSidebar, { props: { sendTarget: true, onselect,
      topics: [topic(1, "Общая"), topic(2, "Архив", { closed: true }), topic(3, "Планы")],
    } });
    const first = view.getByRole("button", { name: "Общая" });
    const last = view.getByRole("button", { name: "Планы" });
    first.focus();
    await fireEvent.keyDown(first, { key: "ArrowDown" });
    expect.soft(document.activeElement).toBe(last);
    await fireEvent.keyDown(last, { key: "Home" });
    expect.soft(document.activeElement).toBe(first);
    await fireEvent.keyDown(first, { key: "End" });
    expect.soft(document.activeElement).toBe(last);
    expect(onselect).not.toHaveBeenCalled();
  });

  it("opens the chosen topic and returns to the whole chat", async () => {
    const onselect = vi.fn();
    const view = render(ForumSidebar, {
      props: { topics: [topic(1, "Общая"), topic(12, "Задачи", { unread: 3 })], activeTopicId: 1, onselect },
    });
    const general = view.getByRole("button", { name: "Общая" });
    expect(general.getAttribute("aria-current")).toBe("true");
    await fireEvent.click(view.getByRole("button", { name: /Задачи/ }));
    expect(onselect).toHaveBeenCalledWith(12);
    await fireEvent.click(view.getByRole("button", { name: "Все сообщения" }));
    expect(onselect).toHaveBeenLastCalledWith(null);
  });

  it("retries a failed next page while keeping the open topics usable", async () => {
    const onnext = vi.fn();
    const view = render(ForumSidebar, {
      props: { topics: [topic(13, "Архив", { closed: true })], error: "Нет соединения", hasMore: true, onnext, onselect: vi.fn() },
    });
    expect(view.getByRole("alert").textContent).toContain("Нет соединения");
    const archive = view.getByRole("button", { name: /Архив/ });
    expect(archive.hasAttribute("disabled")).toBe(false);
    await fireEvent.click(view.getByRole("button", { name: "Повторить" }));
    expect(onnext).toHaveBeenCalledOnce();
  });
});

describe("Forum local state", () => {
  it("keeps whole chat, General and each account's topic drafts separate", () => {
    const peer = -1000000000012;
    expect(forumDraftKey("a", peer, null)).toBe(`a:${peer}`);
    expect(new Set([
      forumDraftKey("a", peer, null), forumDraftKey("a", peer, 1),
      forumDraftKey("a", peer, 12), forumDraftKey("b", peer, 12),
    ]).size).toBe(4);
  });

  it("reconciles repeated topics and explicit deletions across server pages", () => {
    const general = topic(1, "Общая");
    const old = topic(12, "Планы");
    const updated = topic(12, "Задачи", { unread: 2 });
    const newer = topic(14, "Объявления");
    expect(mergeForumTopics([general, old], [updated, newer], [1])).toEqual([updated, newer]);
  });
});
