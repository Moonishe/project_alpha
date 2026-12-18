<script lang="ts">
  import Avatar from "../../lib/Avatar.svelte";
  import CustomEmoji from "../../lib/CustomEmoji.svelte";
  import Icon from "../../lib/Icon.svelte";
  import { formatTime, formatCount, type Message } from "../../lib/ipc";
  import { squish } from "../../lib/liquidGlass";
  let { reacts, targetByEmoji, fallbackMsg, slot, burst, peerProfile, onreact }: {
    reacts: Message["reactions"]; targetByEmoji: Map<string, Message>; fallbackMsg: Message;
    slot: string; burst?: { msgId: number; emoji: string } | null;
    peerProfile: (peerId: number) => { title: string; photoId?: string | null };
    onreact: (message: Message, emoji: string) => void;
  } = $props();
  const CUSTOM = "custom:";
  const PAID = "paid";
</script>
  {#each reacts as reaction, at (`${at}:${reaction.emoji}`)}
    {@const reactTarget = targetByEmoji.get(reaction.emoji) ?? fallbackMsg}
    {@const recent = reaction.recent ?? []}
    {@const tip = recent.length > 0
      ? recent.map((r) => `${peerProfile(r.peerId).title} (${formatTime(r.date)})`).join(", ")
      : undefined}
    {@const reactionName = reaction.emoji.startsWith(CUSTOM)
      ? "Пользовательская реакция"
      : reaction.emoji === PAID
        ? "Звёздная реакция"
        : reaction.emoji
          ? `Реакция ${reaction.emoji}`
          : "Реакция"}
    {@const reactionAriaLabel = `${reactionName}: ${formatCount(reaction.count)}`}
    <button
      type="button"
      class="reaction"
      class:mine={reaction.mine}
      class:burst={burst?.msgId === reactTarget.id &&
        burst?.emoji === reaction.emoji}
      title={tip ?? reactionName}
      aria-label={reactionAriaLabel}
      aria-pressed={reaction.mine}
      disabled={reactTarget.deleted || reaction.emoji === "" || reaction.emoji === PAID}
      use:squish={{ dragPull: true, scale: 0.92, disabled: reactTarget.deleted || reaction.emoji === "" || reaction.emoji === PAID }}
      onclick={() => onreact(reactTarget, reaction.emoji)}
      ><span class="react-glyph" aria-hidden="true"
        >{#if reaction.emoji.startsWith(CUSTOM)}<CustomEmoji
            id={reaction.emoji.slice(CUSTOM.length)}
            slot={slot}
          />{:else if reaction.emoji === PAID}<Icon name="star" size={13} tone="solid" />{:else if reaction.emoji}{reaction.emoji}{:else}<Icon name="sparkle" size={13} />{/if}</span
      >{#if burst?.msgId === reactTarget.id && burst?.emoji === reaction.emoji && !reaction.emoji.startsWith(CUSTOM) && reaction.emoji !== PAID && reaction.emoji}<span
          class="react-float"
          aria-hidden="true">{reaction.emoji}</span
        >{/if}{#if recent.length > 0}<span
          class="react-avatars"
          aria-hidden="true"
          >{#each recent.slice(0, 3) as r (r.peerId)}{@const prof = peerProfile(r.peerId)}<Avatar
              peerId={r.peerId}
              photoId={prof.photoId ?? null}
              title={prof.title}
              slot={slot}
              size={18}
            />{/each}</span
        >{/if}{#if reaction.count > 1}<b>{formatCount(reaction.count)}</b>{/if}</button
    >
  {/each}

<style>
  .reaction {
    position: relative;
    max-width: 100%;
    flex: none;
    flex-wrap: wrap;
    justify-content: center;
    white-space: nowrap;
    overflow-wrap: normal;
    border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
    color: inherit;
    font-family: inherit;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: calc(26px * var(--text-scale, var(--scale, 1)));
    padding: 0.15em 9px;
    border-radius: 1em;
    background: rgb(255 255 255 / 9%);
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    user-select: none;
    transition: transform 160ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)), background-color 150ms ease;
  }

  :global(:root[data-theme="light"]) .reaction:not(.mine) {
    background: rgb(15 23 42 / 7%);
    border-color: rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) :global(.message.out) .reaction:not(.mine) {
    background: rgb(255 255 255 / 22%);
    border-color: rgb(255 255 255 / 34%);
  }

  .reaction:not(:disabled):hover {
    transform: scale(1.06);
  }

  .reaction:not(:disabled):active {
    transform: scale(0.94);
  }

  .react-glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transform-origin: center;
  }

.reaction.burst {
    animation: react-pill-burst calc(420ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .reaction.burst .react-glyph {
    animation: react-glyph-burst calc(440ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .reaction.burst::before {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 1.5px solid var(--accent);
    pointer-events: none;
    animation: react-ring-burst calc(460ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  .reaction.burst::after {
    content: "";
    position: absolute;
    inset: -10px;
    border-radius: 50%;
    pointer-events: none;
    background-image:
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px),
      radial-gradient(circle, var(--accent) 1.5px, transparent 2px);
    background-size: 4px 4px;
    background-repeat: no-repeat;
    background-position:
      50% 6%,
      88% 28%,
      88% 72%,
      50% 94%,
      12% 72%,
      12% 28%;
    animation: react-sparks-burst calc(480ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  @keyframes react-pill-burst {
    0% {
      transform: scale(0.78);
    }
    45% {
      transform: scale(1.16);
    }
    75% {
      transform: scale(0.96);
    }
    100% {
      transform: scale(1);
    }
  }

  @keyframes react-glyph-burst {
    0% {
      transform: scale(0.5) rotate(-14deg);
    }
    50% {
      transform: scale(1.42) translateY(-3px) rotate(8deg);
    }
    100% {
      transform: scale(1) rotate(0deg);
    }
  }

  @keyframes react-ring-burst {
    0% {
      transform: scale(0.85);
      opacity: 0.85;
    }
    100% {
      transform: scale(1.5);
      opacity: 0;
    }
  }

  @keyframes react-sparks-burst {
    0% {
      transform: scale(0.45);
      opacity: 1;
    }
    100% {
      transform: scale(1.75);
      opacity: 0;
    }
  }

  .react-float {
    position: absolute;
    left: 50%;
    top: 50%;
    pointer-events: none;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    animation: react-float-up calc(480ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) forwards;
  }

  @keyframes react-float-up {
    0% {
      opacity: 0.85;
      transform: translate(-50%, -50%) scale(0.78);
    }
    45% {
      opacity: 0.9;
      transform: translate(-50%, calc(-50% - 11px)) scale(1.12);
    }
    100% {
      opacity: 0;
      transform: translate(-50%, calc(-50% - 20px)) scale(0.88);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .reaction {
      transition: none;
    }
    .reaction.burst,
    .reaction.burst .react-glyph,
    .reaction.burst::before,
    .reaction.burst::after,
    .react-float {
      animation: none;
    }
    .reaction.burst::before,
    .reaction.burst::after,
    .react-float {
      display: none;
    }
  }

  .reaction:disabled {
    cursor: default;
    opacity: 1;
  }

  .reaction b {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .react-avatars {
    display: inline-flex;
    align-items: center;
  }

  .react-avatars :global(.avatar) {
    margin-left: -4px;
    border: 1.5px solid var(--bg-raised);
  }

  .react-avatars :global(.avatar:first-child) {
    margin-left: 0;
  }

  .reaction.mine {
    background: var(--accent);
    color: var(--accent-text);
  }

  :global(.message.out) .reaction {
    background: rgb(255 255 255 / 14%);
  }

  :global(.message.out) .reaction.mine {
    background: #fff;
    color: var(--bubble-out, #2b5278);
  }

  :global(.message.round-bubble) .reaction:not(.mine) {
    background: var(--glass-bg-elevated);
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--contour-edge);
  }

  :global(:root[data-theme="light"]) :global(.message.round-bubble) .reaction:not(.mine) {
    background: var(--glass-bg-elevated);
    border-color: var(--contour-edge);
    color: var(--text);
  }


  :global(.sticker) .reaction { background: var(--glass-bg-elevated); color: var(--text); }
  :global(:root[data-theme="light"]) :global(.message.out) .reaction.mine { color: #071c30; }
  :global(:root[data-eco="true"]) .reaction,
  :global(:root[data-reduced-motion="true"]) .reaction { transition: none; }
  :global(:root[data-eco="true"]) .reaction.burst,
  :global(:root[data-eco="true"]) .reaction.burst .react-glyph,
  :global(:root[data-reduced-motion="true"]) .reaction.burst,
  :global(:root[data-reduced-motion="true"]) .reaction.burst .react-glyph { animation: none; }
  :global(:root[data-eco="true"]) .reaction.burst::before,
  :global(:root[data-eco="true"]) .reaction.burst::after,
  :global(:root[data-eco="true"]) .react-float,
  :global(:root[data-reduced-motion="true"]) .reaction.burst::before,
  :global(:root[data-reduced-motion="true"]) .reaction.burst::after,
  :global(:root[data-reduced-motion="true"]) .react-float { display: none; }
</style>
