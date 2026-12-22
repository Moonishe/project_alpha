<script lang="ts">
  /**
   * Compact Fluid Liquid Glass Quick Chats Dock pinned at the top of the chat stage.
   * Per-account pinned chat strip with avatars, optional titles, unread badges,
   * drag-and-drop reordering, Alt+1..9 quick jump, and Middle-Click / RMB Split-View.
   */
  import { onDestroy } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { dialogTitle, formatCount, type Dialog } from "./ipc";
  import { squish } from "./liquidGlass";
  import { closeMenuForOwner, openMenu } from "./menu.svelte";
  import { screenMask } from "./streamer";
  import { scrollStripWithWheel } from "./smoothScroll";

  let {
    dialogs,
    activeId,
    splitId = null,
    slot,
    showNames = true,
    streamerMode,
    onopen,
    onopensplit,
    onremove,
    onreorder,
  }: {
    dialogs: Dialog[];
    activeId: number | null;
    splitId?: number | null;
    slot: string;
    showNames?: boolean;
    streamerMode?: boolean;
    onopen: (dialog: Dialog) => void;
    onopensplit?: (dialog: Dialog) => void;
    onremove: (peerId: number) => void;
    onreorder: (orderedIds: number[]) => void;
  } = $props();

  const mask = screenMask();
  const hideNames = $derived(streamerMode || mask.enabled());
  let draggingId = $state<number | null>(null);
  let dragOverId = $state<number | null>(null);

  let scrollEl = $state<HTMLDivElement>();
  const menuOwner = Symbol("quick chats");
  let menuId = $state<number | null>(null);
  onDestroy(() => closeMenuForOwner(menuOwner));
  $effect(() => {
    if (menuId !== null && !dialogs.some((d) => d.id === menuId)) {
      closeMenuForOwner(menuOwner);
      menuId = null;
    }
  });

  // Reveal a keyboard jump without stealing focus or scrolling the chat history.
  $effect(() => {
    if (!scrollEl || activeId === null) return;
    const button = scrollEl.querySelector<HTMLElement>(`[data-dock-id="${activeId}"]`);
    if (button) button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  });

  function handleDragStart(event: DragEvent, id: number) {
    draggingId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-quick-chat", "reorder");
    }
  }

  function handleDragOver(event: DragEvent, id: number) {
    if (draggingId === null || draggingId === id) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    dragOverId = id;
  }

  function handleDrop(event: DragEvent, targetId: number) {
    event.preventDefault();
    const fromId = draggingId;
    draggingId = null;
    dragOverId = null;
    if (fromId === null || fromId === targetId) return;
    const ids = dialogs.map((d) => d.id);
    const fromIdx = ids.indexOf(fromId);
    const toIdx = ids.indexOf(targetId);
    reorder(ids, fromIdx, toIdx);
  }

  function reorder(ids: number[], from: number, to: number) {
    if (from < 0 || to < 0 || to >= ids.length || from === to) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    onreorder(ids);
  }

  function handleDragEnd() {
    draggingId = null;
    dragOverId = null;
  }

  function handleChipKeydown(event: KeyboardEvent, idx: number, id: number) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey ||
        event.metaKey || event.shiftKey || !event.altKey ||
        (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    const targetIdx = event.key === "ArrowLeft" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= dialogs.length) return;
    reorder(dialogs.map((d) => d.id), idx, targetIdx);
    const host = (event.currentTarget as HTMLElement | null)?.parentElement;
    queueMicrotask(() => {
      host?.querySelector<HTMLButtonElement>(`button[data-dock-id="${id}"]`)?.focus();
    });
  }

  function openChipMenu(event: MouseEvent, dialog: Dialog) {
    menuId = dialog.id;
    openMenu(event, [
      { label: "Открыть", icon: "open", action: () => onopen(dialog) },
      ...(onopensplit
        ? [{ label: "Открыть чат рядом", icon: "layers" as const, action: () => onopensplit(dialog) }]
        : []),
      { label: "Убрать из быстрой панели", icon: "unpin", action: () => onremove(dialog.id) },
    ], null, menuOwner);
  }
</script>

{#if dialogs.length > 0}
  <nav class="quick-chats-dock" aria-label="Быстрые чаты" data-testid="quick-chats-dock">
    <div class="dock-scroll" bind:this={scrollEl} onwheel={scrollStripWithWheel}>
      {#each dialogs as d, idx (d.id)}
        {@const label = hideNames ? mask.label(d.id) : dialogTitle(d)}
        {@const shortcut = idx < 9 ? `Alt+${idx + 1}` : ""}
        {@const splitHint = onopensplit ? " · СКМ — открыть рядом" : ""}
        {@const hintParts = `${shortcut ? `${shortcut}${splitHint}` : splitHint.replace(/^ · /, "")}${shortcut || splitHint ? " · " : ""}Alt+←/→ — переместить`}
        <button
          type="button"
          class="dock-chip"
          data-dock-id={d.id}
          class:active={activeId === d.id}
          class:split={splitId === d.id}
          class:dragging={draggingId === d.id}
          class:drag-over={dragOverId === d.id}
          class:compact={!showNames}
          draggable="true"
          title={`${label} (${hintParts})`}
          aria-current={activeId === d.id ? "page" : undefined}
          aria-label={`${label}${splitId === d.id ? ", открыт рядом" : ""}${d.unread > 0 ? ", непрочитанных " + d.unread : d.unreadMark ? ", не прочитан" : ""}`}
          aria-keyshortcuts={`${shortcut} Alt+ArrowLeft Alt+ArrowRight`.trim()}
          use:squish={{ scale: 0.96 }}
          onclick={() => onopen(d)}
          onkeydown={(e) => handleChipKeydown(e, idx, d.id)}
          onmousedown={(e) => {
            if (e.button === 1 && onopensplit) {
              e.preventDefault();
            }
          }}
          onauxclick={(e) => {
            if (e.button === 1 && onopensplit) {
              e.preventDefault();
              onopensplit(d);
            }
          }}
          oncontextmenu={(e) => openChipMenu(e, d)}
          ondragstart={(e) => handleDragStart(e, d.id)}
          ondragover={(e) => handleDragOver(e, d.id)}
          ondrop={(e) => handleDrop(e, d.id)}
          ondragend={handleDragEnd}
        >
          <span class="chip-avatar">
            {#if hideNames}
              <span class="chip-anonymous" aria-hidden="true">
                {#if showNames}<Icon name="chat" size={14} />{:else}{label.slice(4)}{/if}
              </span>
            {:else}
              <Avatar peerId={d.id} title={d.title} photoId={d.photoId} saved={d.kind === "saved"} size={22} {slot} />
            {/if}
            {#if d.unread > 0}
              <span class="chip-badge" class:muted={d.muted}>{formatCount(d.unread)}</span>
            {:else if d.unreadMark}
              <span class="chip-badge dot" class:muted={d.muted} aria-label="Не прочитано"></span>
            {/if}
          </span>
          {#if showNames}
            <span class="chip-title">{label}</span>
          {/if}
          {#if splitId === d.id}
            <span class="chip-split-dot" aria-label="Открыт рядом" title="Открыт рядом">
              <Icon name="layers" size={11} />
            </span>
          {/if}
        </button>
      {/each}
    </div>
  </nav>
{/if}

<style>
  .quick-chats-dock {
    flex-shrink: 0;
    min-height: 42px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-raised) 72%, transparent);
    -webkit-backdrop-filter: blur(14px) saturate(1.25);
    backdrop-filter: blur(14px) saturate(1.25);
    z-index: 6;
    animation: dock-in var(--dur-ui, 155ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) backwards;
  }

  @keyframes dock-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: none; }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .quick-chats-dock {
    animation-duration: 0s !important;
  }

  :global(:root[data-eco="true"]) .quick-chats-dock {
    background: var(--bg-raised);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @media (prefers-reduced-transparency: reduce) {
    .quick-chats-dock {
      background: var(--bg-raised);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  @media (forced-colors: active) {
    .quick-chats-dock {
      background: Canvas;
      border-color: CanvasText;
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }

    .dock-chip {
      color: ButtonText;
      background: ButtonFace;
      border-color: ButtonText;
    }

    .dock-chip:focus-visible {
      outline-color: Highlight;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .quick-chats-dock { animation-duration: 0s !important; }
  }

  .dock-scroll {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    width: 100%;
    padding: 5px 0;
  }

  .dock-scroll::-webkit-scrollbar {
    display: none;
  }

  .dock-chip {
    position: relative;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: max(30px, 1.5em);
    max-width: min(100%, max(156px, 10em));
    padding: 0 10px 0 4px;
    border-radius: var(--radius-pill, 999px);
    border: 1px solid color-mix(in srgb, var(--contour-edge, var(--border)) 85%, transparent);
    background: color-mix(in srgb, var(--bg-input, var(--bg)) 55%, transparent);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition:
      background-color 140ms ease,
      border-color 140ms ease,
      opacity 140ms ease;
  }

  .dock-chip.compact {
    padding: 0 4px;
    max-width: none;
  }

  .dock-chip:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .dock-chip:hover {
    background: color-mix(in srgb, var(--accent) 14%, var(--bg-input, var(--bg)));
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }

  .dock-chip.active {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    border-color: color-mix(in srgb, var(--accent) 62%, transparent);
  }

  .dock-chip.split {
    border-style: dashed;
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .dock-chip.dragging {
    opacity: 0.45;
  }

  .dock-chip.drag-over {
    box-shadow: -2px 0 0 0 var(--accent);
  }

  .chip-avatar {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .chip-anonymous {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 15%, transparent);
    font-size: min(14px, 1em);
    font-weight: 650;
  }

  .chip-badge {
    position: absolute;
    top: -4px;
    right: -5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: calc(16px * clamp(1, var(--text-scale, var(--scale, 1)), 1.6));
    min-height: calc(16px * clamp(1, var(--text-scale, var(--scale, 1)), 1.6));
    padding: 0 calc(4px * clamp(1, var(--text-scale, var(--scale, 1)), 1.4));
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: max(10px, calc(10px * clamp(1, var(--text-scale, var(--scale, 1)), 1.75)));
    font-weight: 700;
    line-height: 1.2;
    text-align: center;
  }

  .chip-badge.muted {
    background: var(--text-dim);
    color: var(--bg);
  }

  .chip-badge.dot {
    min-width: 8px;
    min-height: 8px;
    width: 8px;
    height: 8px;
    padding: 0;
  }

  .chip-title {
    min-width: 0;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chip-split-dot {
    display: inline-flex;
    align-items: center;
    color: var(--accent);
    flex-shrink: 0;
  }
</style>
