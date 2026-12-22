<script lang="ts">
  import Icon from "../../lib/Icon.svelte";
  import { formatTime, formatDay, formatCount, dayKey, type Message } from "../../lib/ipc";
  import type { settings } from "../../lib/settings.svelte";
  import type { RoundClientTag } from "../../lib/roundDetector";
  let { message, reactionEntries = message.reactions, editedTarget, deleted, ephemeral, skipEdited = false, preferences, receiptAvailable, read, rAt,
    rc, inspectedDevice = false, onrevisions, formatCompactDayTime }: {
    message: Message; editedTarget: Message; deleted: boolean; ephemeral: boolean; skipEdited?: boolean;
    reactionEntries?: Message["reactions"];
    preferences: Pick<typeof settings, "showForwardCount" | "reactionsTotalMode" | "replaceEditedWithIcon">;
    receiptAvailable: boolean; read: boolean; rAt: number | null; rc?: RoundClientTag | null; inspectedDevice?: boolean;
    onrevisions: (message: Message) => void; formatCompactDayTime: (date: number) => string;
  } = $props();
</script>
  <span class="meta-line">
      {#if deleted}<span class="deleted-chip" role="img" title="удалено" aria-label="удалено"><Icon name="delete" size={11} /></span>{/if}
      {#if ephemeral}<span class="ephemeral-chip">самоуничтожающееся</span>{/if}
      {#if preferences.showForwardCount && (message.forwards ?? 0) > 0}
        <span class="fwd-count"><Icon name="forward" size={11} /> {formatCount(message.forwards!)}</span>
      {/if}
      {#if preferences.reactionsTotalMode !== "off" && reactionEntries.length >= 2}
        {@const totalReact = reactionEntries.reduce((sum, r) => sum + (r.count ?? 0), 0)}
        {#if totalReact > 0}
          <span class="react-total-count" title={`Всего реакций: ${totalReact}`}>
            {#if preferences.reactionsTotalMode === "heart"}♥ {/if}{formatCount(totalReact)}
          </span>
        {/if}
      {/if}
      {#if rc}
        {#key rc.badge}
          <span class="round-client-tag" class:inspected-device={!!inspectedDevice} role="img" aria-label={rc.label} title={rc.label} data-device={rc.badge}>
            <Icon name={rc.icon} size={14} tone="solid" animate={false} />
          </span>
        {/key}
      {/if}
      {#if !skipEdited}{#if editedTarget.edited}<button class="edited-btn" type="button" title="История правок" aria-label="История правок" onclick={(event) => { event.stopPropagation(); onrevisions(editedTarget); }}>{#if preferences.replaceEditedWithIcon}<Icon name="edit" size={11} />{:else}изменено{/if}</button>{/if}{/if}
      <span class="sent-stamp">{formatTime(message.date)}{#if message.outgoing && receiptAvailable}<span class="ticks" class:read role="img" aria-label={read ? "Прочитано" : "Отправлено"}><Icon name={read ? "read" : "sent"} size={16} strokeWidth={2.3} tone="solid" animate={false} /></span>{/if}</span>
  </span>{#if rAt !== null}
    {@const fullReadLabel = `Прочитано ${formatDay(rAt)} ${formatTime(rAt)}`}
    {@const hasReadDate = dayKey(rAt) !== dayKey(message.date)}
    {@const compactReadAt = hasReadDate ? formatCompactDayTime(rAt) : null}
    {@const readTimeSeparator = compactReadAt?.lastIndexOf(" ") ?? -1}
    <span class="read-sub" class:dated={hasReadDate} title={fullReadLabel} aria-label={fullReadLabel}
      ><Icon name="eye" size={11} class="read-eye" animate={false} />{#if compactReadAt && readTimeSeparator > 0}
        <span class="read-sub-date">{compactReadAt.slice(0, readTimeSeparator)}</span>
        <span class="read-sub-time">{compactReadAt.slice(readTimeSeparator + 1)}</span>
      {:else}
        <span class="read-sub-time">{formatTime(rAt)}</span>
      {/if}</span
    >
  {/if}

<style>
  .ticks {
    display: inline-flex;
    align-items: center;
    height: 11px;
    margin: -2px -2px -2px 3px;
    vertical-align: middle;
  }

  .ticks.read {
    color: #7fd0ff;
  }

  :global(.message.media-only) .ticks.read {
    color: #fff;
  }


  .meta-line {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    max-width: 100%;
    gap: 0.35em 0.55em;
  }

  .sent-stamp {
    display: inline-flex;
    align-items: center;
    flex: none;
  }

  .read-sub {
    display: inline-flex;
    max-width: 100%;
    white-space: normal;
    text-align: end;
    align-items: center;
    gap: 3px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    opacity: 0.9;
    color: inherit;
  }

  .read-sub.dated {
    display: grid;
    grid-template-columns: auto auto;
    grid-template-rows: auto auto;
    column-gap: 3px;
    row-gap: 1px;
    line-height: 1.05;
  }

  .read-sub :global(.read-eye) {
    flex: none;
    opacity: 0.9;
  }

  .read-sub.dated :global(.read-eye) {
    grid-column: 1;
    grid-row: 1 / span 2;
    align-self: center;
  }

  .read-sub-date {
    grid-column: 2;
    grid-row: 1;
  }

  .read-sub-time {
    grid-column: 2;
    grid-row: 2;
  }

  .read-sub.dated .read-sub-time {
    color: var(--text-dim);
    font-size: calc(10px * var(--text-scale, var(--scale, 1)));
    opacity: 0.82;
  }

  .read-sub:not(.dated) .read-sub-time {
    grid-column: 2;
    grid-row: 1;
  }

  .fwd-count,
  .round-client-tag {
    opacity: 0.9;
    font-variant-numeric: tabular-nums;
  }

  .round-client-tag.inspected-device:not(:has(:global([data-icon-pack="hellas"]))) {
    animation: icon-state-in 200ms ease-out both;
  }

  .fwd-count {
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .round-client-tag {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
  }


  .edited-btn {
    padding: 2px 3px;
    margin: -2px -3px;
    border: none;
    border-radius: 4px;
    background: none;
    color: inherit;
    font: inherit;
    font-weight: inherit;
    line-height: inherit;
    text-decoration: underline dotted;
    cursor: pointer;
  }

  .edited-btn:hover {
    /* No color swap: --text on the light outgoing bubble fails AA. */
    text-decoration-style: solid;
  }


  .react-total-count { display: inline-flex; align-items: center; gap: 2px; font-variant-numeric: tabular-nums; }
  .deleted-chip { display: inline-flex; align-items: center; color: var(--danger); }
  .ephemeral-chip { font-size: .85em; opacity: .9; }
  :global(:root[data-theme="light"]) :global(.message.out:not(.media-only)) .ticks.read,
  :global(:root[data-theme="light"]) :global(.sticker-meta) .ticks.read { color: #071c30; }
  :global(:root[data-theme="light"]) :global(.message.out.media-only:not(.round-bubble) .foot) .ticks.read { color: #071c30; }
  :global(:root[data-theme="light"]) :global(.message.round-bubble .foot) .ticks.read { color: var(--text); }
  @keyframes icon-state-in { from { opacity: 0; transform: scale(.84); } to { opacity: 1; transform: scale(1); } }
  @media (prefers-reduced-motion: reduce) { .round-client-tag.inspected-device { animation: none; } }
  :global(:root[data-reduced-motion="true"]) .round-client-tag.inspected-device,
  :global(:root[data-eco="true"]) .round-client-tag.inspected-device,
  :global(:root[data-hq="false"]) .round-client-tag.inspected-device { animation: none; }
</style>
