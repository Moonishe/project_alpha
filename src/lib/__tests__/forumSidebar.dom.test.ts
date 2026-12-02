import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import ForumSidebar from "../ForumSidebar.svelte";
import { forumDraftKey, mergeForumTopics, type ForumTopic } from "../forum";

function topic(id: number, title: string, extra: Partial<ForumTopic> = {}): ForumTopic {
  return {
    id, title, iconColor: 0, iconEmojiId: null, topMessageId: 0, lastDate: 0,
    readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false,
    hidden: false, preview: "", ...extra,
  };
}

describe("Forum sidebar", () => {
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
