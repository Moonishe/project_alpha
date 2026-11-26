<script lang="ts">
  import type { Entity } from "./ipc";
  import type { LinkOpenRequest } from "./linkGuard";
  import { autoLinkEntities, allowedLinkHref, groupPieces, type Piece } from "./richText";

  /**
   * A message text with Telegram's formatting: bold, italic, code, spoilers,
   * quotes, links and mentions. Offsets are UTF-16 units, which is exactly
   * how JavaScript indexes strings.
   */
  let {
    text,
    entities = [],
    onlink,
    oncopyurl,
    onmention,
    onmentionid,
  }: {
    text: string;
    entities?: Entity[];
    /** A URL (shown or hidden behind words) was clicked. */
    onlink: (request: string | LinkOpenRequest) => void;
    oncopyurl?: (url: string, event: MouseEvent) => void;
    /** An @username was clicked. */
    onmention: (username: string) => void;
    /** A mention of a user without a username was clicked. */
    onmentionid: (peerId: number) => void;
  } = $props();

  let revealed = $state<Set<number>>(new Set());

  const blocks = $derived.by(() => {
    const spans: Entity[] = entities.length > 0 ? entities : autoLinkEntities(text);
    if (spans.length === 0) return groupPieces([{ text, styles: new Set(), spoiler: -1 }]);

    // Cut the text at every entity edge, then give each slice the entities
    // that cover it.
    const cuts = new Set<number>([0, text.length]);
    for (const span of spans) {
      cuts.add(clamp(span.offset));
      cuts.add(clamp(span.offset + span.length));
    }
    const edges = [...cuts].sort((a, b) => a - b);
    const out: Piece[] = [];
    for (let i = 0; i < edges.length - 1; i++) {
      const start = edges[i];
      const end = edges[i + 1];
      if (start === end) continue;
      const slice = text.slice(start, end);
      const piece: Piece = { text: slice, styles: new Set(), spoiler: -1 };
      spans.forEach((span, index) => {
        if (span.offset > start || span.offset + span.length < end) return;
        const whole = text.slice(span.offset, span.offset + span.length);
        switch (span.kind) {
          case "url":
            piece.link = { kind: "url", value: whole, label: whole };
            break;
          case "textUrl":
            piece.link = { kind: "url", value: span.target ?? whole, label: whole };
            break;
          case "mention":
            piece.link = { kind: "mention", value: whole.replace(/^@/, "") };
            break;
          case "mentionName":
            piece.link = { kind: "mentionId", value: span.target ?? "" };
            break;
          case "email":
            piece.link = { kind: "email", value: whole };
            break;
          case "phone":
            piece.link = { kind: "phone", value: whole };
            break;
          case "spoiler":
            piece.spoiler = index;
            piece.styles.add("spoiler");
            break;
          default:
            piece.styles.add(span.kind);
            if (oncopyurl && (span.kind === "code" || span.kind === "pre")) {
              const url = whole.trim();
              if (/^https?:\/\/[^\s]+$/i.test(url) && URL.canParse(url)) piece.copyUrl = url;
            }
        }
      });
      out.push(piece);
    }
    return groupPieces(out);
  });

  function clamp(index: number): number {
    return Math.max(0, Math.min(text.length, index));
  }

  function follow(event: MouseEvent, piece: Piece) {
    event.preventDefault();
    const link = piece.link;
    if (!link) return;
    if (link.kind === "mention") onmention(link.value);
    else if (link.kind === "mentionId") {
      const id = Number(link.value);
      if (Number.isSafeInteger(id) && id > 0) onmentionid(id);
    }
    else if (link.kind === "email") onlink({ href: `mailto:${link.value}`, label: link.label });
    else if (link.kind === "phone") navigator.clipboard.writeText(link.value);
    else {
      // Never hand an arbitrary scheme (javascript:, data:, file:, …) to the
      // OS opener. Unknown schemes are ignored, not opened.
      const href = allowedLinkHref(link.value);
      if (href !== null) onlink({ href, label: link.label });
    }
  }

  /** The href is only a fallback/context-menu target; follow() owns the click.
   * Keeping it safe also stops a middle-click from navigating around us. */
  function hrefFor(piece: Piece): string {
    const link = piece.link;
    if (!link) return "#";
    if (link.kind === "email") return `mailto:${link.value}`;
    if (link.kind === "url") return allowedLinkHref(link.value) ?? "#";
    return "#";
  }

  function reveal(piece: Piece) {
    if (piece.spoiler < 0 || revealed.has(piece.spoiler)) return;
    revealed = new Set([...revealed, piece.spoiler]);
  }

  function classes(piece: Piece): string {
    const names = [...piece.styles];
    if (piece.spoiler >= 0 && revealed.has(piece.spoiler)) names.push("shown");
    return names.join(" ");
  }
</script>

{#snippet pieceView(piece: Piece)}
  {@const visible = piece.spoiler < 0 || revealed.has(piece.spoiler)}
  {@const copyUrl = piece.copyUrl}
  {#if copyUrl && visible && oncopyurl}
    <button
      type="button"
      class="copy-url {classes(piece)}"
      data-copy-url={copyUrl}
      onclick={(event) => oncopyurl?.(copyUrl, event)}
    >{piece.text}</button>
  {:else if piece.link && visible}
    <a
      href={hrefFor(piece)}
      class={classes(piece)}
      onclick={(event) => follow(event, piece)}
      onauxclick={(event) => {
        // Middle-click must go through openLink too (tracking strip, t.me
        // routing); the right button keeps the native context menu.
        if (event.button === 1) follow(event, piece);
      }}>{piece.text}</a
    >
  {:else if piece.styles.size > 0}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <span
      class={classes(piece)}
      onclick={() => reveal(piece)}
      role={piece.spoiler >= 0 ? "button" : undefined}
      tabindex={piece.spoiler >= 0 ? 0 : undefined}
      onkeydown={(event) => {
        if ((event.key === "Enter" || event.key === " ") && piece.spoiler >= 0) {
          event.preventDefault();
          reveal(piece);
        }
      }}>{piece.text}</span
    >
  {:else}
    {piece.text}
  {/if}
{/snippet}

<span class="rich">
  {#each blocks as block}
    {#if block.quote}
      <span class="quote">
        {#each block.pieces as piece}{@render pieceView(piece)}{/each}
      </span>
    {:else}
      {#each block.pieces as piece}{@render pieceView(piece)}{/each}
    {/if}
  {/each}
</span>

<style>
  .rich {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .bold {
    font-weight: 700;
  }

  .italic {
    font-style: italic;
  }

  .underline {
    text-decoration: underline;
  }

  .strike {
    text-decoration: line-through;
  }

  .underline.strike {
    text-decoration: underline line-through;
  }

  .code,
  .pre {
    padding: 1px 5px;
    border-radius: 5px;
    background: color-mix(in srgb, currentColor 8%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 10%, transparent);
    font-family: "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace;
    font-size: 0.92em;
  }

  .pre {
    display: block;
    margin: 4px 0;
    padding: 8px 10px;
    border-radius: 10px;
    white-space: pre-wrap;
  }

  .copy-url {
    max-width: 100%;
    border: 0;
    color: inherit;
    font-weight: inherit;
    text-align: start;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    cursor: copy;
  }

  .quote {
    display: block;
    margin: 4px 0;
    padding: 6px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, currentColor 6%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent);
    opacity: 0.92;
  }

  .spoiler {
    border-radius: 4px;
    background: var(--text-dim);
    color: transparent;
    cursor: pointer;
    user-select: none;
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }

  .spoiler:not(.shown) {
    background-color: color-mix(in srgb, var(--text-dim) 68%, transparent);
    background-image:
      radial-gradient(circle at 20% 35%, rgb(255 255 255 / 55%) 0.8px, transparent 1.2px),
      radial-gradient(circle at 65% 70%, rgb(255 255 255 / 45%) 0.8px, transparent 1.2px),
      radial-gradient(circle at 82% 28%, rgb(255 255 255 / 50%) 0.7px, transparent 1.1px),
      linear-gradient(120deg, rgb(255 255 255 / 14%) 0%, transparent 45%, rgb(255 255 255 / 16%) 100%);
    background-size: 18px 14px, 22px 16px, 16px 12px, 100% 100%;
    animation: spoiler-sparkle 1.8s ease-in-out infinite;
  }

  @keyframes spoiler-sparkle {
    0%,
    100% {
      opacity: 0.72;
    }
    50% {
      opacity: 1;
    }
  }

  .spoiler.shown {
    background: none;
    color: inherit;
    cursor: text;
    user-select: text;
    animation: none;
    will-change: auto;
  }

  :global(:root[data-eco="true"]) .spoiler:not(.shown),
  :global(:root[data-hq="false"]) .spoiler:not(.shown) {
    animation: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .spoiler:not(.shown) {
      animation: none;
    }
  }

  .hashtag,
  .command {
    color: var(--link);
  }

  a {
    color: var(--link);
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--link) 45%, transparent);
    text-underline-offset: 2.5px;
  }

  a:hover {
    text-decoration-color: var(--link);
    background: color-mix(in srgb, var(--link) 12%, transparent);
    border-radius: 3px;
  }
</style>
