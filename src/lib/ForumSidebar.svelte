<script lang="ts">
  import CustomEmoji from "./CustomEmoji.svelte";
  import Icon from "./Icon.svelte";
  import { formatCount } from "./ipc";
  import { GENERAL_TOPIC_ID, type ForumTopic } from "./forum";
  import { sanitizeDisplayLabel } from "./textSanitize";

  let {
    topics,
    activeTopicId = null,
    title = "Темы",
    slot,
    loading = false,
    showPreviews = true,
    sendTarget = false,
    hasMore = false,
    error = "",
    onselect,
    onnext,
    onback,
  }: {
    topics: ForumTopic[];
    activeTopicId?: number | null;
    title?: string;
    slot?: string;
    loading?: boolean;
    showPreviews?: boolean;
    sendTarget?: boolean;
    hasMore?: boolean;
    error?: string;
    onselect: (topicId: number | null) => void;
    onnext?: () => void;
    onback?: () => void;
  } = $props();

  const visible = $derived(topics.filter((topic) => !topic.hidden || topic.id === activeTopicId));

  function topicMark(topic: ForumTopic): string {
    const color = topic.iconColor;
    return color > 0 && color <= 0xffffff ? `#${color.toString(16).padStart(6, "0")}` : "var(--accent)";
  }
</script>

<nav class="forum-sidebar" aria-label="Темы форума" aria-busy={loading}>
  <header>
    {#if onback}
      <button class="back" type="button" aria-label="К списку чатов" onclick={onback}>
        <Icon name="chevron-left" size={18} />
      </button>
    {/if}
    <span class="forum-title" title={sanitizeDisplayLabel(title)}>{sanitizeDisplayLabel(title)}</span>
  </header>

  <div class="topic-scroll">
    {#if !sendTarget}
      <button class="topic all" type="button" onclick={() => onselect(null)} aria-current={activeTopicId === null ? "true" : undefined}>
        <span class="mark" aria-hidden="true"><Icon name="chat" size={18} /></span>
        <span class="topic-label">Все сообщения</span>
      </button>
    {/if}

    {#each visible as topic (topic.id)}
      {@const name = sanitizeDisplayLabel(topic.title) || (topic.id === GENERAL_TOPIC_ID ? "Общая" : `Тема ${topic.id}`)}
      <button class="topic" type="button" disabled={sendTarget && topic.closed} onclick={() => onselect(topic.id)} aria-current={activeTopicId === topic.id ? "true" : undefined}>
        <span class="mark" style:--topic-color={topicMark(topic)} aria-hidden="true">
          {#if topic.iconEmojiId}
            <CustomEmoji id={topic.iconEmojiId} {slot} size={20} />
          {:else if topic.id === GENERAL_TOPIC_ID}
            #
          {:else}
            {Array.from(name)[0]?.toLocaleUpperCase()}
          {/if}
        </span>
        <span class="topic-content">
          <span class="topic-label" title={name}>{name}</span>
          {#if topic.closed || (showPreviews && topic.preview)}
            <span class="topic-preview">{topic.closed ? "Тема закрыта" : topic.preview}</span>
          {/if}
        </span>
        {#if topic.pinned}
          <span title="Закреплено"><Icon name="pin" size={13} /></span>
        {/if}
        {#if !sendTarget && topic.unread > 0}
          <span class="unread" aria-label={`${topic.unread} непрочитанных`}>{formatCount(topic.unread)}</span>
        {/if}
      </button>
    {/each}

    {#if error}
      <p class="state" role="alert">{error}</p>
    {:else if loading}
      <p class="state" role="status">Загрузка тем…</p>
    {:else if visible.length === 0}
      <p class="state">Нет доступных тем</p>
    {/if}
    {#if onnext && (hasMore || error) && !loading}
      <button class="more" type="button" onclick={onnext}>{error ? "Повторить" : "Ещё темы"}</button>
    {/if}
  </div>
</nav>

<style>
  .forum-sidebar {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  header {
    display: flex;
    align-items: center;
    min-height: 48px;
    gap: 6px;
    padding-inline: 10px;
    border-bottom: 1px solid var(--border);
  }

  .back {
    display: grid;
    place-items: center;
    border-radius: var(--radius-control, 10px);
    width: 34px;
    height: 34px;
    flex: 0 0 auto;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--text);
  }

  .topic-scroll {
    overflow: auto;
    overscroll-behavior: contain;
    min-height: 0;
    padding: 6px;
  }

  .topic {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 45px;
    margin: 1px 0;
    border: none;
    border-radius: var(--radius-control, 10px);
    padding: 6px 8px;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .topic:hover, .back:hover { background: var(--bg-hover); }
  .topic:disabled { opacity: 0.6; cursor: default; }
  .topic[aria-current] { background: var(--bg-hover); color: var(--accent); }
  .all { border-bottom: 1px solid var(--border); margin-bottom: 5px; }

  .mark {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    flex: 0 0 auto;
    color: color-mix(in srgb, var(--topic-color, var(--accent)) 72%, #ffffff 28%);
    font-weight: 700;
  }

  :global(:root[data-theme="light"]) .mark {
    color: color-mix(in srgb, var(--topic-color, var(--accent)) 78%, #000000 22%);
  }

  .topic-content { min-width: 0; flex: 1; }
  .forum-title, .topic-label, .topic-preview {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .forum-title, .topic-label { display: block; font-weight: 600; }
  .topic-preview { display: block; font-size: calc(12px * var(--text-scale, var(--scale, 1))); color: var(--text-dim); }
  .unread { font-size: calc(12px * var(--text-scale, var(--scale, 1))); font-variant-numeric: tabular-nums; }
  .state { margin: 10px 8px; font-size: calc(13px * var(--text-scale, var(--scale, 1))); color: var(--text-dim); }
  .more { margin: 3px 8px; background: transparent; border: none; color: var(--accent); padding: 5px 0; }
</style>
