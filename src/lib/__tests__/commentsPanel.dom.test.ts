import { flushSync, mount, tick, unmount } from "svelte";
import { describe, expect, it, vi } from "vitest";
import CommentsPanel from "../CommentsPanel.svelte";
import type { Message, RepliesPage } from "../ipc";
import { onTestCleanup } from "../test-setup/cleanup";
import { makeMessage } from "../test-setup/fixtures";

import type { LinkOpenRequest } from "../linkGuard";

type ThreadPayload = {
  discussionPeerId: number;
  topMsgId: number;
  replies: Message[];
  hasMore: boolean;
};

function mountPanel(
  overrides: Partial<{
    post: Message;
    loadThread: () => Promise<ThreadPayload>;
    loadMore: (discussionPeerId: number, topMsgId: number, beforeId: number) => Promise<Message[] | RepliesPage>;
    sendComment: (
      discussionPeerId: number,
      topMsgId: number,
      text: string,
      replyToId: number | null,
    ) => Promise<Message>;
    onclose: () => void;
    onlink: (req: string | LinkOpenRequest) => void;
    onmention: (username: string) => void;
    onmentionid: (id: number) => void;
  }> = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const post = overrides.post ?? makeMessage(500, { text: "Channel post text", senderName: "News" });
  const loadThread =
    overrides.loadThread ??
    vi.fn(async () => ({
      discussionPeerId: 9001,
      topMsgId: 100,
      replies: [],
      hasMore: false,
    }));
  const loadMore = overrides.loadMore ?? vi.fn(async () => []);
  const sendComment =
    overrides.sendComment ??
    vi.fn(async (_peerId, _topMsgId, text, replyToId) =>
      makeMessage(999, { text, replyToId, senderName: "Me", outgoing: true }),
    );
  const onclose = overrides.onclose ?? vi.fn();
  const onlink = overrides.onlink ?? vi.fn();
  const onmention = overrides.onmention ?? vi.fn();
  const onmentionid = overrides.onmentionid ?? vi.fn();

  const component = mount(CommentsPanel, {
    target,
    props: {
      post,
      loadThread,
      loadMore,
      sendComment,
      onclose,
      onlink,
      onmention,
      onmentionid,
    },
  });
  flushSync();

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unmount(component);
    flushSync();
  };
  onTestCleanup(dispose);

  return {
    target,
    post,
    loadThread,
    loadMore,
    sendComment,
    onclose,
    unmount: dispose,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function press(target: Element, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

describe("CommentsPanel", () => {
  it("keeps the increment from a send completed while older comments are loading", async () => {
    let finish!: (page: RepliesPage) => void;
    const pending = new Promise<RepliesPage>((resolve) => { finish = resolve; });
    const loadMore = vi.fn(() => pending);
    const { target } = mountPanel({
      post: makeMessage(500, { repliesCount: 100 }),
      loadThread: async () => ({
        discussionPeerId: 77, topMsgId: 10, replies: [makeMessage(50)], hasMore: true,
      }),
      loadMore,
    });
    await settle();
    target.querySelector<HTMLButtonElement>(".load-more-btn")!.click();
    expect(loadMore).toHaveBeenCalledOnce();
    const input = target.querySelector<HTMLTextAreaElement>(".composer-input")!;
    input.value = "New comment";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    press(input, "Enter");
    await settle();
    const count = () => target.querySelector(".comments-count")?.textContent;
    expect(count()).toContain("101 комментарий");
    finish({ rows: [makeMessage(40)], total: 100, nextOffsetId: null, hasMore: false });
    await settle();
    expect(target.querySelectorAll(".comment-row")).toHaveLength(3);
    expect(count()).toContain("101 комментарий");
  });

  it("loads initial thread, reverses to chronological order, shows post summary and comments", async () => {
    const newest = makeMessage(12, { senderName: "Bob", senderId: 2, text: "Second reply" });
    const oldest = makeMessage(10, { senderName: "Alice", senderId: 1, text: "First reply" });
    const view = mountPanel({
      post: makeMessage(500, { text: "Breaking channel post" }),
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [newest, oldest],
        hasMore: false,
      })),
    });

    await settle();

    expect(view.target.querySelector(".post-summary-text")?.textContent).toBe("Breaking channel post");
    expect(view.target.querySelector(".comments-count")?.textContent).toBe("2 комментария");

    const rows = [...view.target.querySelectorAll<HTMLElement>(".comment-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0].dataset.commentId).toBe("10");
    expect(rows[0].textContent).toContain("First reply");
    expect(rows[1].dataset.commentId).toBe("12");
    expect(rows[1].textContent).toContain("Second reply");
    expect(view.target.querySelector('.send-btn')?.getAttribute("aria-label")).toBe("Отправить");
    expect(view.target.querySelector('.reply-btn')?.getAttribute("aria-label")).toBe("Ответить");
  });

  it("pluralizes Russian comment subtitle and groups consecutive replies from the same sender", async () => {
    const c1 = makeMessage(1, { senderName: "Alice", senderId: 7, text: "One" });
    const c2 = makeMessage(2, { senderName: "Alice", senderId: 7, text: "Two" });
    const c3 = makeMessage(3, { senderName: "Bob", senderId: 8, text: "Three" });
    const c4 = makeMessage(4, { senderName: "Bob", senderId: 8, text: "Four" });
    const c5 = makeMessage(5, { senderName: "Carol", senderId: 9, text: "Five" });

    const view5 = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [c5, c4, c3, c2, c1],
        hasMore: false,
      })),
    });
    await settle();

    expect(view5.target.querySelector(".comments-count")?.textContent).toBe("5 комментариев");
    const rows = [...view5.target.querySelectorAll<HTMLElement>(".comment-row")];
    expect(rows).toHaveLength(5);
    // Alice's first message has sender header and no avatar; second has avatar and no sender header
    expect(rows[0].querySelector(".comment-sender")?.textContent?.trim()).toBe("Alice");
    expect(rows[0].querySelector(".avatar")).toBeNull();
    expect(rows[1].classList.contains("grouped")).toBe(true);
    expect(rows[1].querySelector(".comment-sender")).toBeNull();
    expect(rows[1].querySelector(".avatar")).not.toBeNull();
    // Bob's messages follow the same grouping
    expect(rows[2].querySelector(".comment-sender")?.textContent?.trim()).toBe("Bob");
    expect(rows[2].querySelector(".avatar")).toBeNull();
    expect(rows[3].querySelector(".comment-sender")).toBeNull();
    expect(rows[3].querySelector(".avatar")).not.toBeNull();
    // Carol's single message has both sender header and avatar
    expect(rows[4].querySelector(".comment-sender")?.textContent?.trim()).toBe("Carol");
    expect(rows[4].querySelector(".avatar")).not.toBeNull();

    const view1 = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [c1],
        hasMore: false,
      })),
    });
    await settle();
    expect(view1.target.querySelector(".comments-count")?.textContent).toBe("1 комментарий");

    const view0 = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [],
        hasMore: false,
      })),
    });
    await settle();
    expect(view0.target.querySelector(".comments-count")?.textContent).toBe("Комментарии");
  });

  it("replies to a specific comment, sends via Enter, appends new comment, and clears draft", async () => {
    const first = makeMessage(10, { senderName: "Alice", senderId: 1, text: "Original comment" });
    const sendComment = vi.fn(async (_peerId: number, _topMsgId: number, text: string, replyToId: number | null) =>
      makeMessage(15, { senderName: "Me", senderId: 99, text, replyToId, outgoing: true }),
    );
    const view = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [first],
        hasMore: false,
      })),
      sendComment,
    });

    await settle();

    const replyBtn = view.target.querySelector<HTMLButtonElement>(".reply-btn")!;
    replyBtn.click();
    flushSync();

    expect(view.target.querySelector(".reply-chip-label")?.textContent).toBe("Ответ: Alice");

    const textarea = view.target.querySelector<HTMLTextAreaElement>(".composer-input")!;
    textarea.value = "My reply";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    press(textarea, "Enter");
    await settle();

    expect(sendComment).toHaveBeenCalledWith(777, 50, "My reply", 10);
    expect(textarea.value).toBe("");
    expect(view.target.querySelector(".reply-chip")).toBeNull();

    const rows = [...view.target.querySelectorAll<HTMLElement>(".comment-row")];
    expect(rows).toHaveLength(2);
    expect(rows[1].dataset.commentId).toBe("15");
    expect(rows[1].textContent).toContain("My reply");
  });

  it("loads older comments via loadMore button and deduplicates by id", async () => {
    const c20 = makeMessage(20, { text: "Comment 20" });
    const c15 = makeMessage(15, { text: "Comment 15" });
    const c10 = makeMessage(10, { text: "Comment 10" });
    const c05 = makeMessage(5, { text: "Comment 5" });

    const loadMore = vi.fn(async () => [c15, c10, c05]);
    const view = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [c20, c15],
        hasMore: true,
      })),
      loadMore,
    });

    await settle();

    const loadMoreBtn = view.target.querySelector<HTMLButtonElement>(".load-more-btn")!;
    expect(loadMoreBtn).not.toBeNull();
    loadMoreBtn.click();
    await settle();

    expect(loadMore).toHaveBeenCalledWith(777, 50, 15);

    const ids = [...view.target.querySelectorAll<HTMLElement>(".comment-row")].map((r) => r.dataset.commentId);
    expect(ids).toEqual(["5", "10", "15", "20"]);
  });

  it("Escape cancels active replyTarget first, second Escape calls onclose", async () => {
    const first = makeMessage(10, { senderName: "Alice", text: "Hello" });
    const view = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [first],
        hasMore: false,
      })),
    });

    await settle();

    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    onTestCleanup(() => window.removeEventListener("keydown", outer));

    view.target.querySelector<HTMLButtonElement>(".reply-btn")!.click();
    flushSync();
    expect(view.target.querySelector(".reply-chip")).not.toBeNull();

    const textarea = view.target.querySelector<HTMLTextAreaElement>(".composer-input")!;
    press(textarea, "Escape");
    expect(view.target.querySelector(".reply-chip")).toBeNull();
    expect(view.onclose).not.toHaveBeenCalled();
    expect(outer).not.toHaveBeenCalled();

    press(textarea, "Escape");
    expect(view.onclose).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it("retries an initial error in place and does not stack repeated requests", async () => {
    const loadThread = vi.fn().mockRejectedValueOnce(new Error("No network"))
      .mockResolvedValueOnce({ discussionPeerId: 777, topMsgId: 50, replies: [makeMessage(12)], hasMore: false });
    const view = mountPanel({ loadThread });
    await settle();
    const retry = view.target.querySelector<HTMLButtonElement>(".comments-list .load-more-btn")!;
    expect(retry?.textContent).toContain("Повторить");
    retry.click();
    retry.click();
    await settle();
    expect(loadThread).toHaveBeenCalledTimes(2);
    expect(view.target.querySelector(".comments-list")?.textContent).toContain("message 12");
    expect(view.target.querySelector<HTMLTextAreaElement>(".composer-input")?.disabled).toBe(false);
  });

  it("leaves Escape to higher overlays and active IME composition", async () => {
    const { onclose } = mountPanel();
    await settle();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true }));
    const confirm = document.createElement("div");
    confirm.className = "confirm";
    confirm.style.zIndex = "100";
    document.body.append(confirm);
    try {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      confirm.remove();
    }
  });

  it("shows error gracefully when loadThread or sendComment rejects", async () => {
    const failLoad = mountPanel({
      loadThread: vi.fn(async () => {
        throw new Error("Thread unavailable");
      }),
    });
    await settle();

    expect(failLoad.target.querySelector(".comments-note.error")?.textContent).toContain("Thread unavailable");
    expect(failLoad.target.querySelector<HTMLTextAreaElement>(".composer-input")?.disabled).toBe(true);

    const failSend = mountPanel({
      loadThread: vi.fn(async () => ({
        discussionPeerId: 777,
        topMsgId: 50,
        replies: [],
        hasMore: false,
      })),
      sendComment: vi.fn(async () => {
        throw new Error("Slow mode active");
      }),
    });
    await settle();

    expect(failSend.target.querySelector(".comments-note")?.textContent).toBe("Комментариев пока нет");

    const textarea = failSend.target.querySelector<HTMLTextAreaElement>(".composer-input")!;
    textarea.value = "Draft stays";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    press(textarea, "Enter");
    await settle();

    expect(failSend.target.querySelector(".send-error")?.textContent).toContain("Slow mode active");
    expect(textarea.value).toBe("Draft stays");
  });

  it("displays server total separately from visible comments and hides blocked comments while keeping raw pagination cursor (#068, #069, #070)", async () => {
    const blockedReply = makeMessage(12, { peerId: -2002, senderId: 666, senderName: "Spammer", text: "Blocked text" });
    const goodReply = makeMessage(10, { peerId: -2002, senderId: 77, senderName: "Alice", text: "Clean comment" });
    const olderReply = makeMessage(5, { peerId: -2002, senderId: 88, senderName: "Bob", text: "Earlier comment" });
    const loadMore = vi.fn(async () => ({
      rows: [olderReply],
      total: 25,
      nextOffsetId: null,
      hasMore: false,
    }));
    const target = document.createElement("div");
    document.body.append(target);
    const component = mount(CommentsPanel, {
      target,
      props: {
        post: makeMessage(500, { peerId: -1009, text: "Post", repliesCount: 25 }),
        hideBlockedMessages: true,
        hideBlockedReplies: false,
        blockedPeers: new Set([666]),
        loadThread: vi.fn(async () => ({
          discussionPeerId: -2002,
          topMsgId: 50,
          rows: [blockedReply, goodReply],
          total: 25,
          nextOffsetId: 9,
          hasMore: true,
        })),
        loadMore,
        sendComment: vi.fn(async () => goodReply),
        onclose: vi.fn(),
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    flushSync();
    await settle();

    // #068: Shows server total (25) separately from visible count (1).
    expect(target.querySelector(".comments-count")?.textContent).toContain("25 комментариев");
    expect(target.querySelector(".comments-count")?.textContent).toContain("показано 1");
    // #070: Blocked sender is hidden from DOM.
    expect(target.textContent).not.toContain("Blocked text");
    expect(target.textContent).toContain("Clean comment");

    // #069: Load more passes raw server cursor (9), NOT visible oldest ID (10).
    target.querySelector<HTMLButtonElement>(".load-more-btn")?.click();
    await settle();
    expect(loadMore).toHaveBeenCalledWith(-2002, 50, 9);
    expect(target.textContent).toContain("Earlier comment");

    unmount(component);
  });
});
