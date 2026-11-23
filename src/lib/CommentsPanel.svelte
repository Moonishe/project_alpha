<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import RichText from "./RichText.svelte";
  import { formatTime, kindLabel, type Message } from "./ipc";

  const NAME_COLORS = ["#ff7a7a", "#ffa94d", "#b794f6", "#6fd388", "#4fd1d9", "#6ab3f3", "#ff85b8"];

  let {
    post,
    loadThread,
    loadMore,
    sendComment,
    onclose,
    onlink,
    onmention,
    onmentionid,
  }: {
    post: Message;
    loadThread: () => Promise<{ discussionPeerId: number; topMsgId: number; replies: Message[]; hasMore: boolean }>;
    loadMore: (discussionPeerId: number, topMsgId: number, beforeId: number) => Promise<Message[]>;
    sendComment: (discussionPeerId: number, topMsgId: number, text: string, replyToId: number | null) => Promise<Message>;
    onclose: () => void;
    onlink: (url: string) => void;
    onmention: (username: string) => void;
    onmentionid: (id: number) => void;
  } = $props();

  let loading = $state(true);
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let discussionPeerId = $state(0);
  let topMsgId = $state(0);
  let replies = $state<Message[]>([]);
  let hasMore = $state(false);
  let loadingMore = $state(false);
  let draft = $state("");
  let sending = $state(false);
  let replyTarget = $state<Message | null>(null);
  let listEl = $state<HTMLDivElement>();
  let inputEl = $state<HTMLTextAreaElement>();

  let alive = true;
  let scrollRaf: number | null = null;

  const postSnippet = $derived(post.text || kindLabel(post.kind) || "");
  const badgeCount = $derived(
    loaded ? replies.length : ((post as Message & { repliesCount?: number }).repliesCount ?? 0),
  );
  const replyById = $derived(new Map(replies.map((r) => [r.id, r])));

  function senderColor(senderId: number | null): string {
    return NAME_COLORS[Math.abs(senderId ?? 0) % NAME_COLORS.length];
  }

  function describeError(err: unknown): string {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
      return err.message;
    }
    if (typeof err === "string") return err;
    return "Не удалось выполнить запрос";
  }

  function mergeChronological(existing: Message[], incoming: Message[]): Message[] {
    const byId = new Map<number, Message>();
    for (const item of existing) byId.set(item.id, item);
    for (const item of incoming) byId.set(item.id, item);
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }

  function scrollToBottom() {
    if (!listEl) return;
    listEl.scrollTop = listEl.scrollHeight;
  }

  async function loadInitial(currentPostId: number) {
    try {
      const res = await loadThread();
      if (!alive || post.id !== currentPostId) return;
      discussionPeerId = res.discussionPeerId;
      topMsgId = res.topMsgId;
      replies = mergeChronological([], [...res.replies].reverse());
      hasMore = res.hasMore;
      loaded = true;
      loading = false;
      await tick();
      if (!alive || post.id !== currentPostId) return;
      scrollToBottom();
    } catch (err) {
      if (!alive || post.id !== currentPostId) return;
      error = describeError(err);
      loading = false;
    }
  }

  $effect(() => {
    const currentPostId = post.id;
    loading = true;
    loaded = false;
    error = null;
    sendError = null;
    replies = [];
    hasMore = false;
    replyTarget = null;
    void loadInitial(currentPostId);
  });

  onDestroy(() => {
    alive = false;
    if (scrollRaf !== null) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    }
    replies = [];
  });

  async function handleLoadMore() {
    if (loadingMore || !hasMore || !loaded || replies.length === 0) return;
    const currentPostId = post.id;
    const oldestId = replies[0].id;
    const prevHeight = listEl?.scrollHeight ?? 0;
    const prevTop = listEl?.scrollTop ?? 0;
    loadingMore = true;
    error = null;
    try {
      const older = await loadMore(discussionPeerId, topMsgId, oldestId);
      if (!alive || post.id !== currentPostId) return;
      if (older.length === 0) {
        hasMore = false;
      } else {
        const prevCount = replies.length;
        replies = mergeChronological(replies, [...older].reverse());
        if (replies.length === prevCount) {
          hasMore = false;
        }
        await tick();
        if (alive && listEl) {
          const delta = listEl.scrollHeight - prevHeight;
          if (delta > 0) listEl.scrollTop = prevTop + delta;
        }
      }
    } catch (err) {
      if (!alive || post.id !== currentPostId) return;
      error = describeError(err);
    } finally {
      if (alive && post.id === currentPostId) loadingMore = false;
    }
  }

  function onListScroll() {
    if (!hasMore || loadingMore || !loaded || scrollRaf !== null) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      if (!alive || !listEl || !hasMore || loadingMore || !loaded) return;
      if (listEl.scrollTop < 80) {
        void handleLoadMore();
      }
    });
  }

  async function handleSend() {
    const text = draft.trim();
    if (!text || sending || !loaded) return;
    const currentPostId = post.id;
    const targetId = replyTarget?.id ?? null;
    sending = true;
    sendError = null;
    try {
      const created = await sendComment(discussionPeerId, topMsgId, text, targetId);
      if (!alive || post.id !== currentPostId) return;
      replies = mergeChronological(replies, [created]);
      draft = "";
      replyTarget = null;
      await tick();
      if (!alive || post.id !== currentPostId) return;
      scrollToBottom();
    } catch (err) {
      if (!alive || post.id !== currentPostId) return;
      sendError = describeError(err);
    } finally {
      if (alive && post.id === currentPostId) sending = false;
    }
  }

  function onComposerKeydown(event: KeyboardEvent) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (replyTarget) {
      replyTarget = null;
    } else {
      onclose();
    }
  }

  function startReply(comment: Message) {
    replyTarget = comment;
    inputEl?.focus();
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="comments-panel"
  role="dialog"
  aria-modal="true"
  aria-label="Комментарии"
  tabindex="-1"
  onkeydown={handleKeydown}
>
  <button class="comments-backdrop" aria-label="Закрыть" onclick={onclose}></button>
  <div class="comments-box">
    <div class="comments-head">
      <div class="comments-title">
        <h2>Комментарии</h2>
        <span class="comments-count">{badgeCount}</span>
      </div>
      <button class="close-btn" aria-label="Закрыть" onclick={onclose}>✕</button>
    </div>

    {#if postSnippet}
      <div class="post-summary" title={postSnippet}>
        <span class="post-summary-text">{postSnippet}</span>
      </div>
    {/if}

    <div class="comments-list" bind:this={listEl} onscroll={onListScroll}>
      {#if loading}
        <p class="comments-note">Загрузка…</p>
      {:else if error && replies.length === 0}
        <p class="comments-note error">{error}</p>
      {:else if replies.length === 0}
        <p class="comments-note">Комментариев пока нет</p>
      {:else}
        {#if hasMore}
          <button
            class="load-more-btn"
            onclick={() => void handleLoadMore()}
            disabled={loadingMore}
          >
            {loadingMore ? "Загрузка…" : "Загрузить ранние"}
          </button>
        {/if}

        {#if error}
          <p class="comments-note error">{error}</p>
        {/if}

        {#each replies as reply (reply.id)}
          {@const parent = reply.replyToId ? replyById.get(reply.replyToId) : undefined}
          <article class="comment-row" data-comment-id={reply.id}>
            <Avatar
              peerId={reply.senderId ?? 0}
              photoId={null}
              title={reply.senderName || "?"}
              size={32}
            />
            <div class="comment-body">
              <div class="comment-meta">
                <span class="comment-sender" style:color={senderColor(reply.senderId)}>
                  {reply.senderName || "Пользователь"}
                </span>
                <span class="comment-time">{formatTime(reply.date)}</span>
              </div>

              {#if reply.replyToId && reply.replyToId !== topMsgId}
                <div class="comment-reply-quote">
                  {#if parent}
                    <span class="reply-quote-author">{parent.senderName}:</span>
                    <span class="reply-quote-text">{parent.text || kindLabel(parent.kind) || ""}</span>
                  {:else}
                    <span class="reply-quote-text">Ответ #{reply.replyToId}</span>
                  {/if}
                </div>
              {/if}

              <div class="comment-text">
                {#if reply.text}
                  <RichText
                    text={reply.text}
                    entities={reply.entities}
                    {onlink}
                    {onmention}
                    {onmentionid}
                  />
                {:else}
                  <span class="comment-kind">{kindLabel(reply.kind) ?? ""}</span>
                {/if}
              </div>

              <div class="comment-actions">
                <button class="reply-btn" onclick={() => startReply(reply)}>Ответить</button>
              </div>
            </div>
          </article>
        {/each}
      {/if}
    </div>

    {#if sendError}
      <p class="send-error">{sendError}</p>
    {/if}

    {#if replyTarget}
      <div class="reply-chip">
        <span class="reply-chip-label">Ответ: {replyTarget.senderName}</span>
        <button
          class="reply-chip-cancel"
          aria-label="Отменить ответ"
          onclick={() => (replyTarget = null)}
        >
          ✕
        </button>
      </div>
    {/if}

    <div class="comments-composer">
      <textarea
        bind:this={inputEl}
        bind:value={draft}
        class="composer-input"
        placeholder="Написать комментарий…"
        rows="2"
        disabled={sending || !loaded}
        onkeydown={onComposerKeydown}
      ></textarea>
      <button
        class="send-btn"
        onclick={() => void handleSend()}
        disabled={sending || !loaded || !draft.trim()}
      >
        {sending ? "…" : "Отправить"}
      </button>
    </div>
  </div>
</div>

<style>
  .comments-panel {
    position: fixed;
    inset: 0;
    z-index: 35;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .comments-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    border-radius: 0;
    background: rgb(0 0 0 / 45%);
    padding: 0;
  }

  .comments-box {
    position: relative;
    width: min(520px, calc(100% - 32px));
    max-height: min(640px, calc(100% - 48px));
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 16px 18px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--bg-raised);
    color: var(--text);
    box-shadow: 0 10px 40px rgb(0 0 0 / 50%);
  }

  .comments-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .comments-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .comments-title h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 600;
  }

  .comments-count {
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--bg-hover);
    color: var(--text-dim);
    font-size: 12px;
    font-weight: 600;
  }

  .close-btn {
    border: none;
    background: transparent;
    color: var(--text-dim);
    font-size: 16px;
    line-height: 1;
    padding: 4px 6px;
    border-radius: 6px;
    cursor: pointer;
  }

  .close-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .post-summary {
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--bg);
    border-left: 3px solid var(--accent);
    color: var(--text-dim);
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .comments-list {
    flex: 1 1 auto;
    min-height: 160px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-right: 4px;
  }

  .comments-note {
    margin: 12px 0;
    color: var(--text-dim);
    font-size: 13px;
    text-align: center;
  }

  .comments-note.error,
  .send-error {
    color: var(--danger);
    font-size: 13px;
    margin: 0;
  }

  .load-more-btn {
    align-self: center;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--accent);
    padding: 5px 12px;
    border-radius: 8px;
    font-size: 12px;
    cursor: pointer;
  }

  .load-more-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .load-more-btn:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .comment-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 6px 8px;
    border-radius: 8px;
  }

  .comment-row:hover {
    background: var(--bg-hover);
  }

  .comment-body {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .comment-meta {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }

  .comment-sender {
    font-size: 13px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .comment-time {
    flex: none;
    font-size: 11px;
    color: var(--text-dim);
  }

  .comment-reply-quote {
    padding: 3px 8px;
    border-left: 2px solid var(--accent);
    background: var(--bg);
    border-radius: 4px;
    font-size: 12px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reply-quote-author {
    font-weight: 600;
    color: var(--text);
    margin-right: 4px;
  }

  .comment-text {
    font-size: 13.5px;
    line-height: 1.38;
    color: var(--text);
    word-break: break-word;
  }

  .comment-kind {
    color: var(--text-dim);
    font-style: italic;
  }

  .comment-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .reply-btn {
    border: none;
    background: transparent;
    color: var(--text-dim);
    font-size: 12px;
    padding: 2px 0;
    cursor: pointer;
  }

  .reply-btn:hover {
    color: var(--accent);
  }

  .reply-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 8px;
    background: var(--bg-hover);
    border-left: 3px solid var(--accent);
    font-size: 12.5px;
    color: var(--text);
  }

  .reply-chip-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reply-chip-cancel {
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    font-size: 13px;
    padding: 0 4px;
  }

  .reply-chip-cancel:hover {
    color: var(--text);
  }

  .comments-composer {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--border);
  }

  .composer-input {
    flex: 1 1 auto;
    min-width: 0;
    resize: none;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg-input, var(--bg));
    color: var(--text);
    padding: 8px 10px;
    font: inherit;
    font-size: 13.5px;
    line-height: 1.35;
  }

  .composer-input::placeholder {
    color: var(--text-dim);
  }

  .composer-input:disabled {
    opacity: 0.6;
  }

  .send-btn {
    flex: none;
    border: none;
    border-radius: 8px;
    background: var(--accent);
    color: var(--accent-text);
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .send-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
