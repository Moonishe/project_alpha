<script lang="ts">
  import { tick } from "svelte";
  import { screenMask } from "./streamer";
  import CustomEmoji from "./CustomEmoji.svelte";
  import Icon from "./Icon.svelte";
  import { formatCount } from "./ipc";
  import { GENERAL_TOPIC_ID, type ForumTopic } from "./forum";
  import { sanitizeDisplayLabel } from "./textSanitize";

  let {
    topics,
    activeTopicId = null,
    title = "Темы",
    peerId,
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
    peerId?: number;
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

  const mask = screenMask();
  const masked = $derived(mask.enabled());
  const heading = $derived(masked ? peerId === undefined ? "Темы" : mask.label(peerId) : sanitizeDisplayLabel(title));
  let list = $state<HTMLDivElement>();
  const visible = $derived(topics.filter((topic) => !topic.hidden || topic.id === activeTopicId));
  const visibleSelection = $derived(activeTopicId !== null && visible.some((topic) => topic.id === activeTopicId)
    ? activeTopicId : null);
  const anonymousName = $derived.by(() => {
    void peerId;
    void slot;
    const labels = new Map<number, string>();
    return (id: number) => {
      const label = labels.get(id) ?? `Тема ${labels.size + 1}`;
      labels.set(id, label);
      return label;
    };
  });

  // Reopening the panel must reveal the selected row without stealing focus
  // or snapping back when unrelated topic previews are updated.
  $effect(() => {
    const current = visibleSelection;
    const root = list;
    if (!root || current === null) return;
    void tick().then(() => {
      if (root.isConnected && current === activeTopicId) {
        root.querySelector<HTMLButtonElement>(".topic[aria-current]")?.scrollIntoView?.({ block: "nearest" });
      }
    });
  });

  function navigate(event: KeyboardEvent) {
    if (!list || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const choices = [...list.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    const index = choices.indexOf(event.currentTarget as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
      : index + (event.key === "ArrowUp" ? -1 : 1);
    choices[Math.max(0, Math.min(next, choices.length - 1))].focus();
  }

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
    <span class="forum-title" title={masked ? undefined : heading}>{heading}</span>
  </header>

  <div class="topic-scroll" bind:this={list}>
    {#if !sendTarget}
      <button class="topic all" type="button" onkeydown={navigate} onclick={() => onselect(null)} aria-current={activeTopicId === null ? "true" : undefined}>
        <span class="mark" aria-hidden="true"><Icon name="topic" size={18} /></span>
        <span class="topic-label">Все сообщения</span>
      </button>
    {/if}

    {#each visible as topic (topic.id)}
      {@const name = masked ? anonymousName(topic.id) : sanitizeDisplayLabel(topic.title) || (topic.id === GENERAL_TOPIC_ID ? "Общая" : `Тема ${topic.id}`)}
      <button class="topic" type="button" onkeydown={navigate} disabled={sendTarget && (masked || topic.closed)} onclick={() => onselect(topic.id)} aria-current={activeTopicId === topic.id ? "true" : undefined}>
        <span class="mark" style:--topic-color={masked ? "var(--accent)" : topicMark(topic)} aria-hidden="true">
          {#if masked}
            <Icon name="topic" size={17} />
          {:else if topic.iconEmojiId}
            <CustomEmoji id={topic.iconEmojiId} {slot} size={20} />
          {:else if topic.id === GENERAL_TOPIC_ID}
            #
          {:else}
            {Array.from(name)[0]?.toLocaleUpperCase()}
          {/if}
        </span>
        <span class="topic-content">
          <span class="topic-label" title={masked ? undefined : name}>{name}</span>
          {#if !masked && (topic.closed || (showPreviews && topic.preview))}
            <span class="topic-preview">{topic.closed ? "Тема закрыта" : topic.preview}</span>
          {/if}
        </span>
        {#if topic.pinned || (!sendTarget && topic.unread > 0)}
          <span class="topic-meta">
            {#if topic.pinned}
              <span title="Закреплено"><Icon name="pin" size={13} /></span>
            {/if}
            {#if !sendTarget && topic.unread > 0}
              <span class="unread" aria-label={topic.unread + " непрочитанных"}>{formatCount(topic.unread)}</span>
            {/if}
          </span>
        {/if}
      </button>
    {/each}

    {#if error}
      <p class="state" role="alert">{masked ? "Не удалось загрузить темы" : error}</p>
    {:else if loading}
      <p class="state" role="status">Загрузка тем…</p>
    {:else if visible.length === 0}
      <p class="state">Нет доступных тем</p>
    {/if}
    {#if onnext && (hasMore || error) && !loading}
      <button class="more" type="button" onkeydown={navigate} onclick={onnext}>{error ? "Повторить" : "Ещё темы"}</button>
    {/if}
  </div>
</nav>

<style>
  .forum-sidebar {
    display: flex;
    container: topics / inline-size;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    animation: forum-sidebar-in var(--dur-ui, 155ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards;
  }

  @keyframes forum-sidebar-in {
    from { opacity: 0; transform: translateX(-6px); }
    to { opacity: 1; transform: none; }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .forum-sidebar {
    animation-duration: 0s !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .forum-sidebar { animation-duration: 0s !important; }
  }

  header {
    display: flex;
    align-items: center;
    flex: none;
    min-height: 48px;
    padding-block: 6px;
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

  .topic:hover:not(:disabled), .back:hover { background: var(--bg-hover); }
  .topic:focus-visible, .back:focus-visible, .more:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .topic-meta { display: inline-flex; align-items: center; gap: 4px; }
  .topic-meta > span { display: inline-flex; align-items: center; }
  .topic-meta .unread {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    min-height: 1.4em;
    padding-inline: 0.4em;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    white-space: nowrap;
    font-weight: 600;
  }
  .topic:disabled { opacity: 1; color: var(--text-dim); cursor: default; }
  .topic:disabled .mark { opacity: 0.65; }
  .topic[aria-current] { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
  .all { border-bottom: 1px solid var(--border); margin-bottom: 5px; }

  .mark {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    flex: 0 0 auto;
    border-radius: var(--radius-control, 10px);
    background: color-mix(in srgb, var(--topic-color, var(--accent)) 12%, transparent);
    font-size: min(1em, 22px);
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
  @container topics (max-width: 16em) {
    .topic { display: grid; grid-template-columns: 30px minmax(0,1fr); gap: 4px 8px; padding: 8px 6px; }
    .topic .mark { grid-row: 1; grid-column: 1; align-self: start; }
    .topic-content { grid-row: 1; grid-column: 2; }
    .topic-meta { grid-column: 2; justify-content: flex-end; gap: 8px; }
    .topic-label, .forum-title {
      display: -webkit-box;
      white-space: normal;
      line-height: 1.15;
      overflow-wrap: anywhere;
      -webkit-line-clamp: 2;
      line-clamp: 2;
      -webkit-box-orient: vertical;
    }
    .topic-preview { margin-top: 4px; }
    .topic:disabled .topic-preview { white-space: normal; overflow-wrap: anywhere; }
  }
  .topic { transition: none; }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) .topic {
      transition: background-color var(--dur-ui) var(--ease-ui), color var(--dur-ui) var(--ease-ui);
    }
  }
  .state { overflow-wrap: anywhere; margin: 10px 8px; font-size: calc(13px * var(--text-scale, var(--scale, 1))); color: var(--text-dim); }
  .more { margin: 3px 8px; background: transparent; border: none; color: var(--accent); padding: 5px 0; }
</style>
