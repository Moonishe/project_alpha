<script module lang="ts">
  import { lazyComponent } from "./lazy.svelte";

  const Technical = lazyComponent(() => import("./MessageInfoTechnical.svelte"));
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import {
    formatCount,
    formatDay,
    formatTime,
    isOnline,
    kindLabel,
    type LastSeen,
    type Message,
    type MessageReactionEntry,
    type MessageTechnicalDetails,
    type Presence,
    type ReadParticipant,
  } from "./ipc";

  export type MessageInfoViewState = {
    message: Message;
    readAt: number | null;
    lastSeen: LastSeen | null;
    participants: ReadParticipant[];
    reactions: MessageReactionEntry[];
    reactionsTotal: number;
    reactionsNextOffset: string | null;
    reactionsLoadingMore: boolean;
    reactionsError: string;
    reactionsPartial: boolean;
    loadingExtra: boolean;
    techOpen: boolean;
    techLoading: boolean;
    techError: string;
    techDetails: MessageTechnicalDetails | null;
    exportBusy: boolean;
  };

  let {
    info,
    slot = undefined,
    peerId,
    dialogKind,
    presence = undefined,
    now = undefined,
    readOutboxMax,
    deletedAtLabel,
    resolvePeerTitle,
    onclose,
    oncopy,
    onloadmorereactions,
    ontoggletech,
    oncopyjson,
  }: {
    info: MessageInfoViewState;
    slot?: string;
    peerId: number;
    dialogKind: string;
    presence?: Presence | null;
    now?: number;
    readOutboxMax: number;
    deletedAtLabel: string;
    resolvePeerTitle: (id: number) => string;
    onclose: () => void;
    oncopy: (text: string, toast: string, event?: MouseEvent) => void;
    onloadmorereactions: () => void;
    ontoggletech: () => void;
    oncopyjson: (event?: MouseEvent) => void;
  } = $props();

  let boxEl: HTMLDivElement;
  let technicalToggle: HTMLButtonElement;

  onMount(() => {
    // Keep the card and keyboard controls synchronous while preparing the optional details.
    void Technical.load();
    const invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const box = boxEl;
    if (!overlayAboveDrawerOpen(box)) box.focus();
    return () => {
      const active = document.activeElement;
      if (invoker?.isConnected && (!active || active === document.body || box.contains(active))) {
        invoker.focus({ preventScroll: true });
      }
    };
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" && event.key !== "Tab") return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && (event.repeat || document.fullscreenElement)) return;
    if (overlayAboveDrawerOpen(boxEl)) return;
    if (event.key === "Tab") {
      trapFocusInContainer(event, boxEl);
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    onclose();
  }

  const infoMsg = $derived(info.message);
  const effectiveNow = $derived(now ?? Math.floor(Date.now() / 1000));
  const liveOnline = $derived(
    presence !== undefined
      ? isOnline(presence, effectiveNow)
      : info.lastSeen?.kind === "online" && info.lastSeen.at > effectiveNow,
  );
  const lastSeenAt = $derived.by(() => {
    if (presence?.kind === "offline" && presence.at > 0) return presence.at;
    if (
      info.lastSeen &&
      info.lastSeen.at > 0 &&
      !(info.lastSeen.kind === "online" && info.lastSeen.at > effectiveNow)
    ) {
      return info.lastSeen.at;
    }
    if (presence && presence.kind !== "hidden" && presence.kind !== "online" && presence.at > 0) {
      return presence.at;
    }
    return 0;
  });
  const exactDateLabel = $derived(
    `${formatDay(infoMsg.date)} ${formatTime(infoMsg.date)} (${infoMsg.date})`,
  );
  const reactionsHeader = $derived.by(() => {
    const loaded = info.reactions.length;
    const total = Math.max(info.reactionsTotal, loaded);
    if (total > loaded) return `Реакции (${loaded} / ${total})`;
    return `Реакции (${loaded})`;
  });
</script>

<svelte:window onkeydowncapture={handleKeydown} />

<div
  class="revisions"
  role="dialog"
  aria-modal="true"
  aria-label="Информация о сообщении"
  tabindex="-1"
>
  <button
    class="revisions-backdrop"
    type="button"
    tabindex="-1"
    aria-label="Закрыть"
    onclick={onclose}
  ></button>
  <div
    class="revisions-box glass-panel-static"
    tabindex="-1"
    bind:this={boxEl}
    use:floatingWindow={{ key: "message-info", minWidth: 350, minHeight: 300 }}
  >
    <header class="revisions-head" data-window-drag>
      <h2>Информация о сообщении</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    <div class="msg-info">
      <span class="msg-info-loading-a11y-status" role="status" aria-live="polite" aria-atomic="true">
        {info.loadingExtra ? "Загрузка сведений…" : ""}
      </span>
      <div class="msg-info-row">
        <span>Автор</span>
        <button
          type="button"
          class="msg-info-copy"
          title="Нажмите, чтобы скопировать"
          onclick={(e) =>
            oncopy(
              infoMsg.senderName || (infoMsg.outgoing ? "Вы" : "—"),
              "Автор скопирован",
              e,
            )}
        ><b>{sanitizeDisplayLabel(infoMsg.senderName) || (infoMsg.outgoing ? "Вы" : "—")}</b></button>
      </div>
      <div class="msg-info-row"><span>Отправлено</span><button
          type="button"
          class="msg-info-copy"
          title="Нажмите, чтобы скопировать дату"
          onclick={(e) => oncopy(exactDateLabel, "Дата скопирована", e)}
        ><b>{formatDay(infoMsg.date)} · {formatTime(infoMsg.date)}</b></button></div>
      <div class="msg-info-row"><span>Тип</span><b>{kindLabel(infoMsg.kind) ?? "Текст"}</b></div>
      {#if infoMsg.edited}
        <div class="msg-info-row"><span>Изменено</span><b>да</b></div>
      {/if}
      {#if infoMsg.fwdName}
        <div class="msg-info-row"><span>Переслано от</span><b>{sanitizeDisplayLabel(infoMsg.fwdName)}</b></div>
      {/if}
      {#if infoMsg.fwdDate && infoMsg.fwdDate > 0}
        <div class="msg-info-row"><span>Дата оригинала</span><b>{formatDay(infoMsg.fwdDate)} · {formatTime(infoMsg.fwdDate)}</b></div>
      {/if}
      {#if infoMsg.forwards && infoMsg.forwards > 0}
        <div class="msg-info-row"><span>Пересылки</span><b>{formatCount(infoMsg.forwards)}</b></div>
      {/if}
      {#if infoMsg.deletedAt && infoMsg.deletedAt > 0}
        <div class="msg-info-row"><span>{deletedAtLabel}</span><b>{formatDay(infoMsg.deletedAt)} · {formatTime(infoMsg.deletedAt)}</b></div>
      {/if}
      {#if infoMsg.poll}
        <div class="msg-info-row">
          <span>Опрос</span>
          <b>{infoMsg.poll.quiz ? "Викторина" : "Опрос"}{infoMsg.poll.closed ? " · завершён" : ""} · вариантов: {infoMsg.poll.answers.length} · голосов: {formatCount(infoMsg.poll.totalVoters)}</b>
        </div>
      {/if}
      {#if infoMsg.outgoing && dialogKind === "user"}
        <div class="msg-info-row">
          <span>Статус прочтения</span>
          <b>
            {#if info.readAt != null}
              Прочитано {formatDay(info.readAt)} · {formatTime(info.readAt)}
            {:else if infoMsg.id <= readOutboxMax}
              Прочитано
            {:else if liveOnline}
              Не прочитано (сейчас в сети)
            {:else if lastSeenAt > infoMsg.date}
              Не прочитано (хотя был(а) в сети в {formatTime(lastSeenAt)})
            {:else}
              Не прочитано
            {/if}
          </b>
        </div>
      {/if}

      {#if info.loadingExtra}
        <div class="msg-info-loading" aria-hidden="true">Загрузка сведений…</div>
      {/if}

      {#if infoMsg.outgoing && dialogKind === "group" && info.participants.length > 0}
        <div class="msg-info-section">
          <div class="msg-info-title">Прочитали ({info.participants.length})</div>
          {#each info.participants as p (p.userId)}
            {@const participantName = sanitizeDisplayLabel(p.name)}
            <div class="msg-info-item">
              <span class="msg-info-item-main">
                <Avatar peerId={p.userId} photoId={p.photoId} title={participantName} size={20} {slot} />
                <span class="msg-info-item-name" title={participantName}>{participantName}</span>
              </span>
              <span class="msg-info-item-time">{formatDay(p.date)} · {formatTime(p.date)}</span>
            </div>
          {/each}
        </div>
      {/if}

      {#if info.reactions.length > 0 || info.reactionsTotal > 0}
        <div class="msg-info-section">
          <div class="msg-info-title">
            {reactionsHeader}{#if info.reactionsPartial} · частично{/if}
          </div>
          {#each info.reactions as r (`${r.peerId}:${r.emoji}`)}
            {@const reactorName = sanitizeDisplayLabel(r.name || resolvePeerTitle(r.peerId))}
            <div class="msg-info-item">
              <span class="msg-info-item-main">
                <Avatar peerId={r.peerId} photoId={r.photoId} title={reactorName} size={28} {slot} />
                <span>{#if r.emoji}{r.emoji}{:else}<Icon name="sparkle" size={14} />{/if}</span>
                <span class="msg-info-item-name" title={reactorName}>{reactorName}</span>
              </span>
              <time class="msg-info-item-time" title={formatDay(r.date)}>{formatTime(r.date)}</time>
            </div>
          {/each}
          {#if info.reactionsError}
            <p class="revisions-note">{info.reactionsError}</p>
          {/if}
          {#if info.reactionsNextOffset !== null}
            <button
              type="button"
              class="ghost msg-info-more"
              disabled={info.reactionsLoadingMore}
              onclick={onloadmorereactions}
            >
              {info.reactionsLoadingMore ? "Загрузка…" : "Загрузить ещё"}
            </button>
          {/if}
        </div>
      {/if}

      <div class="msg-info-section">
        <div class="msg-info-actions">
          <button
            type="button"
            class="ghost"
            aria-expanded={info.techOpen}
            bind:this={technicalToggle}
            onclick={ontoggletech}
          >
            Технические детали
          </button>
          {#if !infoMsg.exportProtected}
            <button
              type="button"
              class="ghost"
              disabled={info.exportBusy}
              onclick={(e) => oncopyjson(e)}
            >
              {info.exportBusy ? "Экспорт…" : "Скопировать JSON"}
            </button>
          {/if}
        </div>
        {#if Technical.current}
          {@const Details = Technical.current}
          {#key `${infoMsg.peerId}:${infoMsg.id}:${infoMsg.mediaPath ?? ""}`}
            <Details {info} {peerId} {exactDateLabel} {oncopy} />
          {/key}
        {:else if info.techOpen}
          {#if Technical.error}
            <p class="revisions-note" role="alert">Не удалось загрузить технические детали.</p>
            <button
              class="ghost msg-info-more"
              type="button"
              onclick={() => { technicalToggle.focus({ preventScroll: true }); void Technical.load(); }}
            >Повторить</button>
          {:else}
            <p class="revisions-note" role="status">Загрузка технических деталей…</p>
          {/if}
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .msg-info-loading-a11y-status {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }

  .revisions {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: grid;
    place-items: center;
    padding: 20px;
  }
  .revisions-backdrop {
    position: absolute;
    inset: 0;
    border: none;
    background: var(--scrim);
    cursor: default;
  }
  .revisions-box {
    position: relative;
    z-index: 1;
    width: min(460px, 100%);
    max-height: min(78vh, 660px);
    border-radius: var(--radius-sheet, 20px);
    padding: 14px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    outline: none;
  }
  .revisions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    cursor: grab;
  }
  .revisions-head h2 {
    margin: 0;
    font-size: var(--fs-md, 15px);
    font-weight: 600;
  }
  .msg-info :global(:where(.revisions-note)) {
    margin: 2px 0 0;
    font-size: var(--fs-xs, 12px);
    color: var(--text-dim);
  }
  .msg-info {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    user-select: text;
  }
  .msg-info :global(:where(.msg-info-row)) {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 4px 14px;
    font-size: var(--fs-sm);
  }
  .msg-info :global(:where(.msg-info-row) span) {
    color: var(--text-dim);
    flex: 0 1 auto;
  }
  .msg-info :global(:where(.msg-info-row) b) {
    font-weight: 600;
    text-align: right;
    word-break: break-word;
    user-select: text;
    margin-left: auto;
  }
  .msg-info :global(:where(.msg-info-copy)) {
    padding: 2px 6px;
    margin: -2px -6px;
    border: none;
    border-radius: var(--radius-xs, 6px);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: right;
    cursor: pointer;
    user-select: text;
    transition: background-color 140ms ease, color 140ms ease;
  }
  .msg-info :global(:where(.msg-info-copy):hover) {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
  }
  .msg-info :global(:where(.msg-info-copy):focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .msg-info-loading {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    opacity: 0.85;
  }
  .msg-info-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
    padding-top: 8px;
    border-top: 1px solid var(--hairline, var(--border));
  }
  .msg-info-title {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }
  .msg-info-item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 2px 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }
  .msg-info-item-main {
    flex: 1 1 160px;
    display: inline-flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
  }
  .msg-info-item-name {
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
    line-height: 1.35;
  }
  .msg-info-item-time {
    flex: 0 0 auto;
    margin-left: auto;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    white-space: nowrap;
  }
  .msg-info-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .msg-info-more {
    align-self: flex-start;
    margin-top: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    .revisions-backdrop,
    .revisions-box,
    button {
      animation: none !important;
      transition: none !important;
    }
  }
</style>
