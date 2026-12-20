<script lang="ts">
  import { tick } from "svelte";
  import CodeBlock from "./CodeBlock.svelte";
  import type { Entity } from "./ipc";
  import type { LinkOpenRequest } from "./linkGuard";
  import { extractCurrencyMatches } from "./currencyLens";
  import { openCurrencyPopover } from "./currencyPopoverState.svelte";
  import { autoLinkEntities, allowedLinkHref, groupCurrencyRuns, groupPieces, type Piece } from "./richText";
  import { parseSettingsDeeplink } from "./settingsDeeplink";
  import { settings } from "./settings.svelte";
  import { sanitizeTextWithEntities } from "./textSanitize";
  import Avatar from "./Avatar.svelte";
  import SpoilerOverlay from "./SpoilerOverlay.svelte";
  import { extractMath } from "./mathMarkup";

  export type MentionAvatarInfo = {
    peerId: number;
    photoId: string | null;
    title: string;
  };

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
    mentionLookup = null,
    slot = undefined,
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
    /** Cached in-memory `@username -> avatar` lookup (zero MTProto fetches). */
    mentionLookup?: ReadonlyMap<string, MentionAvatarInfo> | null;
    slot?: string;
  } = $props();

  let revealed = $state<Set<number>>(new Set());
  let rootEl = $state<HTMLSpanElement>();

  $effect(() => {
    void text;
    void entities;
    revealed = new Set();
  });

  const INLINE_CURRENCY_STYLES = new Set(["bold", "italic", "underline", "strike", "quote"]);

  const blocks = $derived.by(() => {
    const clean = settings.zalgoFilter
      ? sanitizeTextWithEntities(text, entities)
      : { text, entities };
    const cleanText = clean.text;
    const spans: Entity[] = clean.entities.length > 0 ? clean.entities : autoLinkEntities(cleanText);
    // Currency detection also accepts trailing "$"; reserve complete formulas
    // before it can split $x^2$ into text plus a "2$" currency button.
    let mathOffset = 0;
    const mathRanges = settings.renderLatex ? extractMath(cleanText).flatMap((segment) => {
      const start = mathOffset;
      mathOffset += segment.text.length;
      return segment.mathml ? [{ start, end: mathOffset }] : [];
    }) : [];
    const rawMatches = settings.currencyLensEnabled ? extractCurrencyMatches(cleanText) : [];
    const currencyMatches = rawMatches.filter((m) => {
      if (mathRanges.some((range) => range.start < m.end && range.end > m.start)) return false;
      for (const span of spans) {
        const spanStart = clampTo(span.offset, cleanText.length);
        const spanEnd = clampTo(span.offset + span.length, cleanText.length);
        if (spanEnd <= m.start || spanStart >= m.end) continue;
        if (span.kind === "quote") {
          if (spanStart <= m.start && spanEnd >= m.end) continue;
          return false;
        }
        if (!INLINE_CURRENCY_STYLES.has(span.kind)) return false;
      }
      return true;
    });
    if (spans.length === 0 && currencyMatches.length === 0) {
      return groupPieces([{ text: cleanText, styles: new Set(), spoiler: -1 }]);
    }

    // Cut the text at every entity and currency edge, then give each slice
    // the entities and currency match that cover it.
    const cuts = new Set<number>([0, cleanText.length]);
    for (const span of spans) {
      cuts.add(clampTo(span.offset, cleanText.length));
      cuts.add(clampTo(span.offset + span.length, cleanText.length));
    }
    for (const m of currencyMatches) {
      cuts.add(clampTo(m.start, cleanText.length));
      cuts.add(clampTo(m.end, cleanText.length));
    }
    const edges = [...cuts].sort((a, b) => a - b);
    const spanWholes = spans.map((span) =>
      cleanText.slice(span.offset, span.offset + span.length),
    );
    const out: Piece[] = [];
    for (let i = 0; i < edges.length - 1; i++) {
      const start = edges[i];
      const end = edges[i + 1];
      if (start === end) continue;
      const slice = cleanText.slice(start, end);
      const currency = currencyMatches.find((m) => m.start <= start && m.end >= end);
      const piece: Piece = { text: slice, styles: new Set(), spoiler: -1, ...(currency ? { currency } : {}) };
      for (let index = 0; index < spans.length; index++) {
        const span = spans[index];
        if (span.offset > start || span.offset + span.length < end) continue;
        const whole = spanWholes[index];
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
          case "email": {
            const target = span.target ?? whole;
            if (isSafeEmailTarget(target)) {
              piece.link = { kind: "email", value: target, label: whole };
            }
            break;
          }
          case "phone":
            piece.link = { kind: "phone", value: span.target ?? whole };
            break;
          case "spoiler":
            piece.spoiler = index;
            piece.styles.add("spoiler");
            break;
          default:
            piece.styles.add(span.kind);
            if (span.kind === "pre") piece.language = span.target;
            if (oncopyurl && (span.kind === "code" || span.kind === "pre")) {
              const url = whole.trim();
              if (/^https?:\/\/[^\s]+$/i.test(url) && URL.canParse(url)) piece.copyUrl = url;
            }
        }
      }
      out.push(piece);
    }
    return groupPieces(out);
  });

  function isSafeEmailTarget(value: string): boolean {
    if (!value || /[?#\s]/.test(value)) return false;
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  }

  function clampTo(index: number, maxLen: number): number {
    return Math.max(0, Math.min(maxLen, index));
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
    else if (link.kind === "email") {
      if (isSafeEmailTarget(link.value)) onlink({ href: `mailto:${link.value}`, label: link.label });
    }
    else if (link.kind === "phone") void navigator.clipboard?.writeText?.(link.value).catch(() => {});
    else {
      // Recognize strictly validated internal settings deeplinks before the
      // external-scheme filter so `project-alpha://settings/<tab>` (and legacy `kyus://`) opens internally
      // without ever whitelisting arbitrary custom-scheme URIs for the OS opener.
      if (parseSettingsDeeplink(link.value) !== null) {
        onlink({ href: link.value.trim(), label: link.label });
        return;
      }
      // Never hand an arbitrary scheme (javascript:, data:, file:, …) to the
      // OS opener. Unknown schemes are ignored, not opened.
      const href = allowedLinkHref(link.value);
      if (href !== null) onlink({ href, label: link.label });
    }
  }

  /** The href is only a fallback/context-menu target; follow() owns the click.
   * Keeping it safe also stops a middle-click from navigating around us. */
  const MAX_INLINE_MENTION_AVATARS = 6;

  /** Pre-resolves up to 6 unique mention avatars per message from in-memory cache only. */
  const mentionAvatarPieces = $derived.by(() => {
    const out = new Map<Piece, MentionAvatarInfo>();
    if (!settings.showMentionAvatars || settings.streamerMode || !mentionLookup || mentionLookup.size === 0) {
      return out;
    }
    const seen = new Set<string>();
    for (const block of blocks) {
      for (const piece of block.pieces) {
        if (out.size >= MAX_INLINE_MENTION_AVATARS) return out;
        if (piece.link?.kind !== "mention") continue;
        const uname = piece.link.value.toLowerCase();
        if (seen.has(uname)) continue;
        const info = mentionLookup.get(uname);
        if (info) {
          seen.add(uname);
          out.set(piece, info);
        }
      }
    }
    return out;
  });

  function hrefFor(piece: Piece): string {
    const link = piece.link;
    if (!link) return "#";
    if (link.kind === "email") return isSafeEmailTarget(link.value) ? `mailto:${link.value}` : "#";
    if (link.kind === "url") {
      if (parseSettingsDeeplink(link.value) !== null) return link.value.trim();
      return allowedLinkHref(link.value) ?? "#";
    }
    return "#";
  }

  function reveal(piece: Piece, restoreFocus = false) {
    if (piece.spoiler < 0 || revealed.has(piece.spoiler)) return;
    const spoilerId = piece.spoiler;
    revealed = new Set([...revealed, spoilerId]);
    if (restoreFocus && (piece.link || piece.copyUrl || piece.styles.has("pre"))) {
      void tick().then(() => {
        const target = rootEl?.querySelector<HTMLElement>(
          `a[data-spoiler-id="${spoilerId}"], button[data-spoiler-id="${spoilerId}"]`,
        );
        target?.focus({ preventScroll: true });
      });
    }
  }

  function classes(piece: Piece): string {
    const names = [...piece.styles];
    if (piece.spoiler >= 0 && revealed.has(piece.spoiler)) names.push("shown");
    return names.join(" ");
  }
</script>

{#snippet plainText(value: string, enabled = true)}
  {#if enabled && settings.renderLatex}
    {#each extractMath(value) as segment, i (i)}
      {#if segment.mathml}<span class:math-display={segment.display} class="math-formula" title={segment.text}>{@html segment.mathml}</span>{:else}{segment.text}{/if}
    {/each}
  {:else}{value}{/if}
{/snippet}

{#snippet pieceView(piece: Piece)}
  {@const visible = piece.spoiler < 0 || revealed.has(piece.spoiler)}
  {@const copyUrl = piece.copyUrl}
  {@const outText = piece.text}
  {#if copyUrl && visible && oncopyurl}
    <button
      type="button"
      class="copy-url {classes(piece)}"
      dir={piece.styles.has("code") || piece.styles.has("pre") ? "ltr" : undefined}
      data-copy-url={copyUrl}
      data-spoiler-id={piece.spoiler >= 0 ? piece.spoiler : undefined}
      onclick={(event) => oncopyurl?.(copyUrl, event)}
    >{outText}</button>
  {:else if piece.link && visible}
    {@const mentionAva = mentionAvatarPieces.get(piece)}
    <a
      href={hrefFor(piece)}
      class="{classes(piece)}{mentionAva ? " mention-with-ava" : ""}"
      draggable="false"
      data-spoiler-id={piece.spoiler >= 0 ? piece.spoiler : undefined}
      data-mention-username={piece.link.kind === "mention" ? piece.link.value : undefined}
      data-mention-id={piece.link.kind === "mentionId" ? piece.link.value : undefined}
      onclick={(event) => follow(event, piece)}
      onauxclick={(event) => {
        // Middle-click must go through openLink too (tracking strip, t.me
        // routing); the right button keeps the native context menu.
        if (event.button === 1) follow(event, piece);
      }}>{#if mentionAva}<span class="mention-ava-chip" aria-hidden="true"><Avatar peerId={mentionAva.peerId} photoId={mentionAva.photoId} title={mentionAva.title} size={15} {slot} /></span>{/if}{outText}</a
    >
  {:else if piece.styles.has("pre") && visible}
    <CodeBlock text={outText} language={piece.language} spoilerId={piece.spoiler >= 0 ? piece.spoiler : undefined} />
  {:else if piece.styles.size > 0}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <span
      class={classes(piece)}
      dir={piece.styles.has("code") || piece.styles.has("pre") ? "ltr" : undefined}
      onclick={(event) => reveal(piece, document.activeElement === event.currentTarget)}
      role={piece.spoiler >= 0 ? "button" : undefined}
      tabindex={piece.spoiler >= 0 ? 0 : undefined}
      aria-label={piece.spoiler >= 0 && !revealed.has(piece.spoiler) ? "Скрытый текст, нажмите чтобы открыть" : undefined}
      aria-expanded={piece.spoiler >= 0 ? revealed.has(piece.spoiler) : undefined}
      onkeydown={(event) => {
        if ((event.key === "Enter" || event.key === " ") && piece.spoiler >= 0) {
          event.preventDefault();
          reveal(piece, true);
        }
      }}>{#if piece.spoiler >= 0 && !revealed.has(piece.spoiler)}<span class="spoiler-copy" aria-hidden="true">{outText}</span>{:else}{@render plainText(outText, !piece.styles.has("code") && !piece.styles.has("pre"))}{/if}{#if piece.spoiler >= 0}<SpoilerOverlay active={!revealed.has(piece.spoiler)} revealed={revealed.has(piece.spoiler)} />{/if}</span
    >
  {:else}
    {@render plainText(outText)}
  {/if}
{/snippet}

{#snippet renderPieces(pieces: Piece[])}
  {#each groupCurrencyRuns(pieces) as run, r (r)}
    {#if run.currency}
      <button
        type="button"
        class="currency-chip"
        onclick={(event) => {
          event.stopPropagation();
          openCurrencyPopover([run.currency!], event.currentTarget.getBoundingClientRect(), 0);
        }}
      >{#each run.pieces as piece, p (p)}{@render pieceView(piece)}{/each}</button>
    {:else}
      {#each run.pieces as piece, p (p)}{@render pieceView(piece)}{/each}
    {/if}
  {/each}
{/snippet}

<span class="rich" dir="auto" bind:this={rootEl}>
  {#each blocks as block, b (b)}
    {#if block.quote}
      <span class="quote" dir="auto">
        {@render renderPieces(block.pieces)}
      </span>
    {:else}
      {@render renderPieces(block.pieces)}
    {/if}
  {/each}
</span>

<style>
  .rich {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    unicode-bidi: isolate;
  }

  .math-formula {
    direction: ltr;
    unicode-bidi: isolate;
  }

  .math-display {
    display: block;
    max-width: 100%;
    overflow-x: auto;
    margin-block: 6px;
    padding-block: 2px;
    scrollbar-width: thin;
  }

  .mention-with-ava {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    vertical-align: baseline;
  }

  .mention-ava-chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 15px;
    height: 15px;
    border-radius: 50%;
    overflow: hidden;
    flex: none;
    transform: translateY(1px);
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
    direction: ltr;
    unicode-bidi: isolate;
  }

  .pre {
    position: relative;
    display: block;
    margin: 4px 0;
    padding: 8px 32px 8px 10px;
    border-radius: var(--radius-sm, 10px);
    white-space: pre;
    overflow-x: auto;
    max-width: 100%;
    scrollbar-width: thin;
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

  .copy-url:not(.code):not(.pre) {
    font: inherit;
    line-height: inherit;
    background: transparent;
    padding: 0;
  }

  .quote {
    display: block;
    clear: right;
    margin: 4px 0;
    padding: 6px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, currentColor 6%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent);
    opacity: 0.92;
  }

  .spoiler {
    position: relative;
    isolation: isolate;
    border-radius: 4px;
    background: var(--text-dim);
    color: transparent;
    cursor: pointer;
    user-select: none;
    box-decoration-break: clone;
    -webkit-box-decoration-break: clone;
  }

  .spoiler:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .spoiler-copy {
    position: relative;
    z-index: 1;
  }

  .spoiler:not(.shown) {
    background-color: color-mix(in srgb, var(--text-dim) 58%, transparent);
  }

  .spoiler.shown {
    background: none;
    color: inherit;
    cursor: text;
    user-select: text;
    animation: none;
    will-change: auto;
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

  .currency-chip {
    display: inline;
    padding: 0 2px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: inherit;
    font: inherit;
    line-height: inherit;
    cursor: pointer;
    text-decoration: underline dotted color-mix(in srgb, var(--accent) 68%, transparent);
    text-underline-offset: 2px;
  }

  .currency-chip:hover {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
</style>
