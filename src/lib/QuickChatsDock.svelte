<script lang="ts">
  /**
   * Compact Fluid Liquid Glass Quick Chats Dock pinned at the top of the chat stage.
   * Per-account pinned chat strip with avatars, optional titles, unread badges,
   * drag-and-drop reordering, Alt+1..9 quick jump, and Middle-Click / RMB Split-View.
   */
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { formatCount, type Dialog } from "./ipc";
  import { squish } from "./liquidGlass";
  import { openMenu } from "./menu.svelte";
  import { sanitizeDisplayLabel } from "./textSanitize";

  let {
    dialogs,
    activeId,
    splitId = null,
    slot,
    showNames = true,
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
    onopen: (dialog: Dialog) => void;
    onopensplit?: (dialog: Dialog) => void;
    onremove: (peerId: number) => void;
    onreorder: (orderedIds: number[]) => void;
  } = $props();

  let draggingId = $state<number | null>(null);
  let dragOverId = $state<number | null>(null);

  function handleDragStart(event: DragEvent, id: number) {
    draggingId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(id));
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
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...ids];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    onreorder(next);
  }

  function handleDragEnd() {
    draggingId = null;
    dragOverId = null;
  }

  function handleChipKeydown(event: KeyboardEvent, idx: number, id: number) {
    if (!event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    const targetIdx = event.key === "ArrowLeft" ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= dialogs.length) return;
    event.preventDefault();
    const ids = dialogs.map((d) => d.id);
    const next = [...ids];
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    onreorder(next);
    const host = (event.currentTarget as HTMLElement | null)?.parentElement;
    queueMicrotask(() => {
      host?.querySelector<HTMLButtonElement>(`button[data-dock-id="${id}"]`)?.focus();
    });
  }

  function openChipMenu(event: MouseEvent, dialog: Dialog) {
    openMenu(event, [
      { label: "Открыть", icon: "open", action: () => onopen(dialog) },
      ...(onopensplit
        ? [{ label: "Открыть чат рядом", icon: "layers" as const, action: () => onopensplit(dialog) }]
        : []),
      { label: "Убрать из быстрой панели", icon: "unpin", action: () => onremove(dialog.id) },
    ]);
  }
</script>

{#if dialogs.length > 0}
  <nav class="quick-chats-dock" aria-label="Быстрые чаты" data-testid="quick-chats-dock">
    <div class="dock-scroll">
      {#each dialogs as d, idx (d.id)}
        {@const label = sanitizeDisplayLabel(d.title)}
        {@const shortcut = idx < 9 ? `Alt+${idx + 1}` : ""}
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
          title={shortcut ? `${label} (${shortcut} · СКМ — открыть рядом · Alt+←/→ — переместить)` : `${label} (СКМ — открыть рядом · Alt+←/→ — переместить)`}
          aria-current={activeId === d.id ? "page" : undefined}
          use:squish={{ scale: 0.96 }}
          onclick={() => onopen(d)}
          onkeydown={(e) => handleChipKeydown(e, idx, d.id)}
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
            <Avatar peerId={d.id} title={d.title} photoId={d.photoId} saved={d.kind === "saved"} size={22} {slot} />
            {#if d.unread > 0}
              <span class="chip-badge" class:muted={d.muted}>{formatCount(d.unread)}</span>
            {/if}
          </span>
          {#if showNames}
            <span class="chip-title streamer-mask">{label}</span>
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
    height: 42px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-elevated, var(--bg)) 72%, transparent);
    backdrop-filter: blur(14px) saturate(1.25);
    -webkit-backdrop-filter: blur(14px) saturate(1.25);
    z-index: 6;
  }

  .dock-scroll {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    width: 100%;
    padding: 4px 0;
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
    height: 30px;
    max-width: 156px;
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

  .chip-badge {
    position: absolute;
    top: -4px;
    right: -5px;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 9px;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
  }

  .chip-badge.muted {
    background: var(--text-dim);
    color: var(--bg);
  }

  .chip-title {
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
