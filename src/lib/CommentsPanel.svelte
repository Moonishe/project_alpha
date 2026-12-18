<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { mediaKeyBlocked } from "./mediaOverlay";
  import Icon from "./Icon.svelte";
  import RichText from "./RichText.svelte";
  import { formatTime, kindLabel, type Message, type RepliesPage } from "./ipc";
  import { hiddenByBlockList } from "./moderation";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import type { LinkOpenRequest } from "./linkGuard";

  const NAME_COLORS = ["#ff7a7a", "#ffa94d", "#b794f6", "#6fd388", "#4fd1d9", "#6ab3f3", "#ff85b8"];
  const NAME_COLORS_LIGHT = ["#c92a2a", "#a84e00", "#6741d9", "#1b7238", "#0b7285", "#1864ab", "#b82362"];

  type ThreadLoadResult = {
    discussionPeerId: number;
    topMsgId: number;
    rows?: Message[];
    replies?: Message[];
    total?: number;
    nextOffsetId?: number | null;
    hasMore: boolean;
  };

  let {
    post,
    loadThread,
    loadMore,
    sendComment,
    onclose,
    onlink,
    onmention,
    onmentionid,
    hideBlockedMessages = false,
    hideBlockedReplies = false,
    blockedPeers = new Set<number>(),
  }: {
    post: Message;
    loadThread: () => Promise<ThreadLoadResult>;
    loadMore: (discussionPeerId: number, topMsgId: number, beforeId: number) => Promise<RepliesPage | Message[]>;
    sendComment: (discussionPeerId: number, topMsgId: number, text: string, replyToId: number | null) => Promise<Message>;
    onclose: () => void;
    onlink: (request: string | LinkOpenRequest) => void;
    onmention: (username: string) => void;
    onmentionid: (id: number) => void;
    hideBlockedMessages?: boolean;
    hideBlockedReplies?: boolean;
    blockedPeers?: ReadonlySet<number>;
  } = $props();

  let loading = $state(true);
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let sendError = $state<string | null>(null);
  let discussionPeerId = $state(0);
  let topMsgId = $state(0);
  let replies = $state<Message[]>([]);
  let serverTotal = $state<number | null>(null);
  let nextOffsetId = $state<number | null>(null);
  let hasMore = $state(false);
  let loadingMore = $state(false);
  let draft = $state("");
  let sending = $state(false);
  let replyTarget = $state<Message | null>(null);
  let highlightedCommentId = $state<number | null>(null);
  let jumpNotice = $state<string | null>(null);
  let jumpingToId = $state<number | null>(null);
  let listEl = $state<HTMLDivElement>();
  let inputEl = $state<HTMLTextAreaElement>();
  let boxEl = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let threadGen = 0;

  let alive = true;
  let scrollRaf: number | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  const MAX_JUMP_PAGES = 10;

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    boxEl?.focus();
    return () => {
      const active = document.activeElement;
      if ((!active || active === document.body || boxEl?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  const postSnippet = $derived(post.text || kindLabel(post.kind) || "");
  // #070: Apply shared block-list filter to visible comments ONLY, keeping raw `replies` & `nextOffsetId` intact.
  const visibleReplies = $derived.by(() => {
    if (!hideBlockedMessages || blockedPeers.size === 0) return replies;
    const rawById = new Map(replies.map((r) => [r.id, r]));
    return replies.filter((reply) => {
      const parent = reply.replyToId ? rawById.get(reply.replyToId) : undefined;
      return !hiddenByBlockList(reply, blockedPeers, hideBlockedReplies, parent ?? null);
    });
  });
  // #068: Keep authoritative server total separate from loaded/visible count.
  const totalCount = $derived(
    serverTotal !== null
      ? Math.max(serverTotal, replies.length)
      : loaded
        ? Math.max(post.repliesCount ?? 0, replies.length)
        : (post.repliesCount ?? 0),
  );
  const replyById = $derived(new Map(visibleReplies.map((r) => [r.id, r])));

  function commentCountLabel(total: number, shown: number, isLoaded: boolean): string {
    if (total <= 0) return "Комментарии";
    const tens = total % 100;
    const ones = total % 10;
    let base: string;
    if (tens >= 11 && tens <= 14) base = `${total} комментариев`;
    else if (ones === 1) base = `${total} комментарий`;
    else if (ones >= 2 && ones <= 4) base = `${total} комментария`;
    else base = `${total} комментариев`;
    if (isLoaded && shown < total) {
      return `${base} · показано ${shown}`;
    }
    return base;
  }

  function sameSender(a: Message | undefined, b: Message | undefined): boolean {
    return Boolean(a && b && a.senderId != null && b.senderId != null && a.senderId === b.senderId);
  }

  function senderColorIndex(senderId: number | null): number {
    return Math.abs(senderId ?? 0) % NAME_COLORS.length;
  }

  function senderColor(senderId: number | null): string {
    return NAME_COLORS[senderColorIndex(senderId)];
  }

  function senderColorLight(senderId: number | null): string {
    return NAME_COLORS_LIGHT[senderColorIndex(senderId)];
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
    for (const item of incoming) {
      byId.set(item.id, item.stripped ? { ...item, stripped: null } : item);
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }

  function scrollToBottom() {
    if (!listEl) return;
    listEl.scrollTop = listEl.scrollHeight;
  }

  function normalizeMorePage(res: RepliesPage | Message[], beforeId: number): RepliesPage {
    if (Array.isArray(res)) {
      const oldest = res.reduce((min, m) => (m.id > 0 && m.id < min ? m.id : min), Number.MAX_SAFE_INTEGER);
      const next = oldest < beforeId ? oldest : null;
      return { rows: res, total: Math.max(serverTotal ?? 0, mergeChronological(replies, res).length), nextOffsetId: next, hasMore: res.length > 0 && next !== null };
    }
    return res;
  }

  async function loadInitial(currentPeerId: number, currentPostId: number, gen: number) {
    try {
      const res = await loadThread();
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      const incoming = res.rows ?? res.replies ?? [];
      discussionPeerId = res.discussionPeerId;
      topMsgId = res.topMsgId;
      replies = mergeChronological([], [...incoming].reverse());
      serverTotal = typeof res.total === "number" ? res.total : (post.repliesCount ?? incoming.length);
      const fallbackOldest = replies[0]?.id ?? null;
      nextOffsetId = res.nextOffsetId !== undefined ? res.nextOffsetId : (res.hasMore ? fallbackOldest : null);
      hasMore = res.hasMore && nextOffsetId !== null;
      loaded = true;
      loading = false;
      await tick();
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      scrollToBottom();
    } catch (err) {
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      error = describeError(err);
      loading = false;
    }
  }

  function retryInitial() {
    if (!alive || loading || loaded) return;
    loading = true;
    error = null;
    void loadInitial(post.peerId, post.id, ++threadGen);
  }

  let lastThreadKey: string | null = null;

  $effect(() => {
    const currentPeerId = post.peerId;
    const currentPostId = post.id;
    const key = `${currentPeerId}:${currentPostId}`;
    if (key === lastThreadKey) return;
    lastThreadKey = key;
    if (scrollRaf !== null) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    }
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    const gen = ++threadGen;
    loading = true;
    loaded = false;
    loadingMore = false;
    sending = false;
    error = null;
    sendError = null;
    jumpNotice = null;
    highlightedCommentId = null;
    jumpingToId = null;
    replies = [];
    serverTotal = null;
    nextOffsetId = null;
    hasMore = false;
    replyTarget = null;
    draft = "";
    void loadInitial(currentPeerId, currentPostId, gen);
  });

  onDestroy(() => {
    alive = false;
    threadGen += 1;
    if (scrollRaf !== null) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = null;
    }
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    replies = [];
  });

  async function handleLoadMore() {
    if (loadingMore || !hasMore || !loaded || nextOffsetId === null) return;
    const currentPeerId = post.peerId;
    const currentPostId = post.id;
    const gen = threadGen;
    const beforeId = nextOffsetId;
    const totalAtRequest = serverTotal;
    loadingMore = true;
    error = null;
    try {
      const raw = await loadMore(discussionPeerId, topMsgId, beforeId);
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      const prevHeight = listEl?.scrollHeight ?? 0;
      const prevTop = listEl?.scrollTop ?? 0;
      const page = normalizeMorePage(raw, beforeId);
      if (page.rows.length > 0) {
        replies = mergeChronological(replies, [...page.rows].reverse());
      }
      if (typeof page.total === "number" && page.total >= 0) {
        // A send may have completed since this page was requested.
        const localFloor = serverTotal === totalAtRequest ? 0 : (serverTotal ?? 0);
        serverTotal = Math.max(page.total, replies.length, localFloor);
      }
      // #069: Advance strictly by raw server cursor (independent of visible/filtered row count).
      const nextCursor = page.nextOffsetId !== null && page.nextOffsetId < beforeId ? page.nextOffsetId : null;
      nextOffsetId = nextCursor;
      hasMore = page.hasMore && nextCursor !== null;
      if (page.rows.length > 0) {
        await tick();
        if (alive && threadGen === gen && listEl) {
          const delta = listEl.scrollHeight - prevHeight;
          if (delta > 0) listEl.scrollTop = prevTop + delta;
        }
      }
    } catch (err) {
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      error = describeError(err);
    } finally {
      if (alive && threadGen === gen && post.peerId === currentPeerId && post.id === currentPostId) {
        loadingMore = false;
      }
    }
  }

  function onListScroll() {
    if (error || !hasMore || loadingMore || !loaded || scrollRaf !== null) return;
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
    const currentPeerId = post.peerId;
    const currentPostId = post.id;
    const gen = threadGen;
    const targetId = replyTarget?.id ?? null;
    const countAtStart = totalCount;
    sending = true;
    sendError = null;
    try {
      const created = await sendComment(discussionPeerId, topMsgId, text, targetId);
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      const alreadyHad = replies.some((r) => r.id === created.id);
      replies = mergeChronological(replies, [created]);
      if (!alreadyHad) {
        serverTotal = Math.max(countAtStart + 1, serverTotal ?? 0, replies.length);
      }
      draft = "";
      if ((replyTarget?.id ?? null) === targetId) replyTarget = null;
      await tick();
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      scrollToBottom();
    } catch (err) {
      if (!alive || threadGen !== gen || post.peerId !== currentPeerId || post.id !== currentPostId) return;
      sendError = describeError(err);
    } finally {
      if (alive && threadGen === gen && post.peerId === currentPeerId && post.id === currentPostId) {
        sending = false;
      }
    }
  }

  function onComposerKeydown(event: KeyboardEvent) {
    if (event.key === "Enter" && !event.shiftKey && !event.repeat && !mediaKeyBlocked(event, boxEl)) {
      event.preventDefault();
      event.stopPropagation();
      void handleSend();
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if ((event.key !== "Tab" && event.key !== "Escape") || mediaKeyBlocked(event, boxEl)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (replyTarget) {
        replyTarget = null;
      } else {
        onclose();
      }
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, boxEl);
    }
  }

  function startReply(comment: Message) {
    replyTarget = comment;
    inputEl?.focus();
  }

  function revealLoadedComment(targetId: number) {
    const row = listEl?.querySelector<HTMLElement>(`[data-comment-id="${targetId}"]`);
    if (row) {
      const reduced =
        document.documentElement.dataset.reducedMotion === "true" ||
        (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      row.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
    }
    highlightedCommentId = targetId;
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (highlightedCommentId === targetId) highlightedCommentId = null;
    }, 1800);
  }

  async function jumpToComment(targetId: number) {
    if (!loaded || jumpingToId !== null) return;
    const currentPeerId = post.peerId;
    const currentPostId = post.id;
    const gen = threadGen;
    const isCurrent = () =>
      alive && threadGen === gen && post.peerId === currentPeerId && post.id === currentPostId;

    jumpNotice = null;
    if (replyById.has(targetId)) {
      revealLoadedComment(targetId);
      return;
    }
    if (replies.some((r) => r.id === targetId)) {
      jumpNotice = "Исходный комментарий скрыт чёрным списком";
      return;
    }

    jumpingToId = targetId;
    try {
      for (let page = 0; page < MAX_JUMP_PAGES; page += 1) {
        if (!isCurrent() || !hasMore || nextOffsetId === null || nextOffsetId <= targetId) break;
        const prevCursor = nextOffsetId;
        await handleLoadMore();
        if (!isCurrent()) return;
        if (error) return;
        if (replyById.has(targetId)) {
          await tick();
          if (!isCurrent()) return;
          revealLoadedComment(targetId);
          return;
        }
        if (replies.some((r) => r.id === targetId)) {
          jumpNotice = "Исходный комментарий скрыт чёрным списком";
          return;
        }
        if (nextOffsetId === prevCursor) break;
      }
      if (!isCurrent()) return;
      jumpNotice =
        hasMore && nextOffsetId !== null && nextOffsetId > targetId
          ? "Исходный комментарий находится слишком далеко в истории — загрузите более ранние"
          : "Исходный комментарий недоступен или удалён";
    } finally {
      if (isCurrent() && jumpingToId === targetId) {
        jumpingToId = null;
      }
    }
  }
</script>

<svelte:window onkeydowncapture={handleKeydown} />

<div
  class="comments-panel"
  role="dialog"
  aria-modal="true"
  aria-label="Комментарии"
>
  <button
    class="comments-backdrop"
    type="button"
    tabindex="-1"
    aria-hidden="true"
    onclick={onclose}
  ></button>
  <div class="comments-box glass-panel-static" tabindex="-1" bind:this={boxEl}>
    <header class="comments-head">
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" onclick={onclose}>
        <Icon name="chevron-left" size={16} />
      </button>
      <div class="comments-title">
        <h2>Комментарии</h2>
        <span class="comments-count">{commentCountLabel(totalCount, visibleReplies.length, loaded)}</span>
      </div>
    </header>

    {#if postSnippet}
      <div class="post-summary" title={postSnippet}>
        <span class="post-summary-accent" aria-hidden="true"></span>
        <div class="post-summary-body">
          {#if post.senderName}
            <span class="post-summary-author">{sanitizeDisplayLabel(post.senderName)}</span>
          {/if}
          <span class="post-summary-text">{postSnippet}</span>
        </div>
      </div>
    {/if}

    <div class="comments-list" bind:this={listEl} onscroll={onListScroll}>
      {#if loading}
        <p class="comments-note">Загрузка…</p>
      {:else if error && visibleReplies.length === 0 && !hasMore}
        <p class="comments-note error" role="alert">{error}</p>
        <button type="button" class="load-more-btn" onclick={retryInitial}>Повторить</button>
      {:else if visibleReplies.length === 0 && !hasMore}
        <p class="comments-note">{replies.length > 0 ? "Комментарии скрыты чёрным списком" : "Комментариев пока нет"}</p>
      {:else}
        {#if hasMore}
          <button
            type="button"
            class="load-more-btn"
            onclick={() => void handleLoadMore()}
            disabled={loadingMore}
          >
            {loadingMore ? "Загрузка…" : "Загрузить ранние"}
          </button>
        {/if}

        {#if error}
          <p class="comments-note error" role="alert">{error}</p>
        {/if}

        {#if jumpNotice}
          <div class="jump-notice" role="status">
            <span>{jumpNotice}</span>
            <button
              type="button"
              class="jump-notice-close"
              aria-label="Скрыть уведомление"
              onclick={() => (jumpNotice = null)}
            ><Icon name="close" size={12} /></button>
          </div>
        {/if}

        {#if visibleReplies.length === 0}
          <p class="comments-note">Комментарии на этой странице скрыты чёрным списком</p>
        {/if}

        {#each visibleReplies as reply, index (reply.id)}
          {@const parent = reply.replyToId ? replyById.get(reply.replyToId) : undefined}
          {@const isFirstInGroup = !sameSender(visibleReplies[index - 1], reply)}
          {@const isLastInGroup = !sameSender(reply, visibleReplies[index + 1])}
          <article
            class="comment-row"
            class:group-start={isFirstInGroup}
            class:group-end={isLastInGroup}
            class:grouped={!isFirstInGroup}
            class:highlighted={highlightedCommentId === reply.id}
            data-comment-id={reply.id}
          >
            <div class="comment-avatar-slot">
              {#if isLastInGroup}
                <Avatar
                  peerId={reply.senderId ?? 0}
                  photoId={null}
                  title={sanitizeDisplayLabel(reply.senderName) || "?"}
                  size={32}
                />
              {/if}
            </div>

            <div class="comment-bubble" class:bubble-tail={isLastInGroup}>
              {#if isFirstInGroup}
                <div class="comment-meta">
                  <span
                    class="comment-sender"
                    style:--sender-color={senderColor(reply.senderId)}
                    style:--sender-color-light={senderColorLight(reply.senderId)}
                  >
                    {sanitizeDisplayLabel(reply.senderName) || "Пользователь"}
                  </span>
                </div>
              {/if}

              {#if reply.replyToId && reply.replyToId !== topMsgId}
                {@const targetReplyId = reply.replyToId}
                <button
                  type="button"
                  class="comment-reply-quote"
                  disabled={jumpingToId !== null}
                  title="Перейти к исходному комментарию"
                  aria-label={parent
                    ? `Перейти к комментарию: ${sanitizeDisplayLabel(parent.senderName) || "Пользователь"}`
                    : `Перейти к комментарию #${targetReplyId}`}
                  onclick={() => void jumpToComment(targetReplyId)}
                >
                  {#if parent}
                    <span class="reply-quote-author">{sanitizeDisplayLabel(parent.senderName)}</span>
                    <span class="reply-quote-text">{sanitizeDisplayLabel(parent.text) || kindLabel(parent.kind) || ""}</span>
                  {:else}
                    <span class="reply-quote-text">{jumpingToId === targetReplyId ? `Поиск #${targetReplyId}…` : `Ответ #${targetReplyId}`}</span>
                  {/if}
                </button>
              {/if}

              <div class="comment-content">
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
                <span class="comment-time">{formatTime(reply.date)}</span>
              </div>
            </div>

            <button
              type="button"
              class="reply-btn"
              aria-label="Ответить"
              title="Ответить"
              onclick={() => startReply(reply)}
            >
              <Icon name="reply" size={15} />
            </button>
          </article>
        {/each}
      {/if}
    </div>

    <div class="comments-footer">
      {#if sendError}
        <p class="send-error" role="alert">{sendError}</p>
      {/if}

      {#if replyTarget}
        <div class="reply-chip">
          <span class="reply-chip-bar" aria-hidden="true"></span>
          <div class="reply-chip-info">
            <span class="reply-chip-label">Ответ: {sanitizeDisplayLabel(replyTarget.senderName)}</span>
            {#if replyTarget.text}
              <span class="reply-chip-preview">{sanitizeDisplayLabel(replyTarget.text)}</span>
            {/if}
          </div>
          <button
            type="button"
            class="reply-chip-cancel"
            aria-label="Отменить ответ"
            onclick={() => (replyTarget = null)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      {/if}

      <div class="comments-composer">
        <div class="composer-pill">
          <textarea
            bind:this={inputEl}
            bind:value={draft}
            class="composer-input"
            placeholder="Написать комментарий…"
            aria-label="Написать комментарий"
            rows="1"
            disabled={!loaded}
            readonly={sending}
            onkeydown={onComposerKeydown}
          ></textarea>
        </div>
        <button
          type="button"
          class="send-btn"
          aria-label="Отправить"
          onclick={() => void handleSend()}
          disabled={sending || !loaded || !draft.trim()}
        >
          {#if sending}
            <span class="send-dots" aria-hidden="true">…</span>
          {:else}
            <Icon name="send" size={16} tone="solid" />
          {/if}
        </button>
      </div>
    </div>
  </div>
</div>

<style>
  .comments-panel {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
  }

  .comments-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    border-radius: 0;
    background: color-mix(in srgb, var(--scrim) 72%, transparent);
    padding: 0;
    animation: ui-backdrop-in calc(170ms * var(--anim-speed-scale, 1)) ease both;
  }

  .comments-box {
    position: fixed;
    inset: 10px 10px 10px auto;
    width: min(460px, calc(100% - 20px));
    border-radius: var(--radius-sheet, 20px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    color: var(--text);
    animation: comments-in calc(210ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  @keyframes comments-in {
    from {
      opacity: 0;
      transform: translateX(18px);
    }
    to {
      opacity: 1;
      transform: translateX(0);
    }
  }

  :global(:root[data-reduced-motion="true"]) .comments-backdrop,
  :global(:root[data-reduced-motion="true"]) .comments-box {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .reply-btn,
  :global(:root[data-reduced-motion="true"]) .reply-chip-cancel,
  :global(:root[data-reduced-motion="true"]) .send-btn,
  :global(:root[data-reduced-motion="true"]) .comment-bubble,
  :global(:root[data-reduced-motion="true"]) .comment-reply-quote {
    transition: none;
  }

  .comments-head {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.30));
    border-bottom: 1px solid var(--contour-edge);
    box-shadow: inset 0 1px 0 var(--contour-mid);
    z-index: 2;
  }

  .comments-title {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .comments-title h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.2;
  }

  .comments-count {
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.2;
  }

  .post-summary {
    flex: none;
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: stretch;
    gap: 10px;
    padding: 8px 14px;
    background: var(--quote-tint, color-mix(in srgb, var(--accent) 9%, transparent));
    border-bottom: 1px solid var(--contour-edge);
  }

  .post-summary-accent {
    flex: none;
    width: 3px;
    border-radius: 2px;
    background: var(--accent);
  }

  .post-summary-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .post-summary-author {
    max-width: 100%;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .post-summary-text {
    max-width: 100%;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .comments-list {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    padding: 12px 12px 10px;
  }

  .comments-note {
    margin: auto 0;
    padding: 16px 0;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    text-align: center;
  }

  .comments-note.error,
  .send-error {
    color: var(--danger);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    margin: 0;
  }

  .load-more-btn {
    align-self: center;
    margin-bottom: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--glass-bg, var(--bg-input));
    color: var(--accent);
    padding: 5px 14px;
    border-radius: 999px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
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
    align-items: flex-end;
    gap: 8px;
    margin-top: 8px;
    max-width: 100%;
    content-visibility: auto;
    contain-intrinsic-size: auto 72px;
  }

  .comment-row.group-start {
    margin-top: 10px;
  }

  .comment-row:first-child {
    margin-top: 0;
  }

  .comment-row.grouped {
    margin-top: 3px;
  }

  .comment-avatar-slot {
    flex: none;
    width: 32px;
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }

  .comment-bubble {
    min-width: 0;
    max-width: calc(100% - 76px);
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 11px 6px;
    border-radius: var(--bubble-radius, 18px);
    background: var(--bubble-in);
    border: 1px solid var(--contour-edge);
    box-shadow: 0 1px 2px rgb(0 0 0 / 10%);
    transition: border-color 180ms ease, background-color 180ms ease;
  }

  .comment-row.highlighted .comment-bubble {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, var(--bubble-in));
  }

  .jump-notice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
    padding: 6px 10px;
    border-radius: 10px;
    border: 1px solid var(--contour-edge);
    background: var(--quote-tint, color-mix(in srgb, var(--accent) 10%, transparent));
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }

  .jump-notice-close {
    flex: none;
    border: none;
    background: transparent;
    color: inherit;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .jump-notice-close:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .jump-notice-close:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .comment-row.grouped .comment-bubble {
    border-top-left-radius: var(--bubble-inner-radius, 6px);
  }

  .comment-bubble.bubble-tail {
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  :global(:root[data-hide-bubble-tails="true"]) .comment-row.grouped .comment-bubble,
  :global(:root[data-hide-bubble-tails="true"]) .comment-bubble.bubble-tail {
    border-radius: var(--bubble-radius, 18px);
  }

  .comment-meta {
    min-width: 0;
    max-width: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .comment-sender {
    max-width: 100%;
    color: var(--sender-color);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .comment-reply-quote {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 1px;
    width: 100%;
    max-width: 100%;
    overflow: hidden;
    padding: 3px 8px;
    border: none;
    border-left: 2.5px solid var(--accent);
    background: var(--quote-tint, color-mix(in srgb, var(--accent) 10%, transparent));
    border-radius: 6px;
    font: inherit;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    text-align: left;
    cursor: pointer;
    min-width: 0;
    transition: background-color 140ms ease;
  }

  .comment-reply-quote:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .comment-reply-quote:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .comment-reply-quote:disabled {
    opacity: 0.7;
    cursor: wait;
  }

  .reply-quote-author {
    max-width: 100%;
    font-weight: 600;
    color: var(--accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .reply-quote-text {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .comment-content {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 6px 10px;
  }

  .comment-text {
    flex: 1 1 auto;
    min-width: 0;
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
    line-height: 1.38;
    color: var(--text);
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .comment-kind {
    color: var(--text-dim);
    font-style: italic;
  }

  .comment-time {
    flex: none;
    margin-left: auto;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.2;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .reply-btn {
    flex: none;
    align-self: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    opacity: 0;
    transition: opacity 140ms ease, background-color 140ms ease, color 140ms ease;
  }

  .comment-row:hover .reply-btn,
  .comment-row:focus-within .reply-btn,
  .reply-btn:focus-visible {
    opacity: 1;
  }

  .reply-btn:hover {
    background: var(--bg-hover);
    color: var(--accent);
  }

  @media (hover: none) {
    .reply-btn {
      opacity: 0.78;
    }
  }

  .comments-footer {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 12px 12px;
    border-top: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--glass-bg, transparent) 60%, transparent);
  }

  .reply-chip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    overflow: hidden;
    padding: 6px 8px 6px 10px;
    border-radius: 12px;
    background: var(--quote-tint, color-mix(in srgb, var(--accent) 10%, transparent));
    border: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
  }

  .reply-chip-bar {
    flex: none;
    width: 3px;
    align-self: stretch;
    border-radius: 2px;
    background: var(--accent);
  }

  .reply-chip-info {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .reply-chip-label {
    max-width: 100%;
    font-weight: 600;
    color: var(--accent);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .reply-chip-preview {
    max-width: 100%;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .reply-chip-cancel {
    flex: none;
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .reply-chip-cancel:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .comments-composer {
    display: flex;
    align-items: flex-end;
    gap: 8px;
  }

  .composer-pill {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    border-radius: 22px;
    padding: 6px 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.30));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 12%),
      inset 0 -1px 0 rgb(0 0 0 / 18%);
  }

  .composer-pill:focus-within {
    border-color: var(--accent);
    box-shadow: var(--glass-shadow), 0 0 0 1.5px var(--accent);
  }

  .composer-input {
    width: 100%;
    min-width: 0;
    resize: none;
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
    padding: 4px 0;
    margin: 0;
    font: inherit;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    field-sizing: content;
    min-height: 28px;
    max-height: 110px;
  }

  .composer-input::placeholder {
    color: var(--text-dim);
  }

  .composer-input:disabled {
    opacity: 0.6;
  }

  .send-btn {
    flex: none;
    width: 40px;
    height: 40px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: opacity 140ms ease, transform 140ms ease;
  }

  .send-btn:hover:not(:disabled) {
    filter: brightness(1.06);
  }

  .send-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .send-dots {
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1;
  }

  :global(:root[data-theme="light"]) .comment-sender {
    color: var(--sender-color-light);
  }

  :global(:root[data-theme="light"]) .comment-bubble {
    box-shadow: 0 1px 2px rgb(15 28 46 / 6%);
  }

  :global(:root[data-theme="light"]) .post-summary {
    background: var(--quote-tint, color-mix(in srgb, var(--accent) 8%, rgb(255 255 255 / 52%)));
  }

  :global(:root[data-theme="light"]) .load-more-btn {
    background: rgb(255 255 255 / 82%);
    border-color: var(--contour-edge);
  }

  :global(:root[data-theme="light"]) .load-more-btn:hover:not(:disabled) {
    background: rgb(255 255 255 / 96%);
  }

  :global(:root[data-theme="light"]) .reply-chip {
    background: color-mix(in srgb, var(--accent) 8%, rgb(255 255 255 / 72%));
    border-color: color-mix(in srgb, var(--accent) 24%, var(--contour-edge));
  }

  :global(:root[data-theme="light"]) .comments-head {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(255 255 255 / 68%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .composer-pill {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 86%) 0%, rgb(255 255 255 / 72%) 100%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .comments-footer {
    background: rgb(255 255 255 / 55%);
  }

  @media (prefers-reduced-motion: reduce) {
    .comments-backdrop,
    .comments-box {
      animation: none;
    }
    .reply-btn,
    .reply-chip-cancel,
    .send-btn,
    .comment-bubble,
    .comment-reply-quote {
      transition: none;
    }
  }
</style>
