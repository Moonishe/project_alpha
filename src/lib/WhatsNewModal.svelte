<script lang="ts">
  /**
   * Bundled offline «Что нового» modal in Ellada Fluid Liquid Glass 2.0 style.
   *
   * Shows glass-encased `α` emblem, version number + Ancient Greek Attic calendar era,
   * a soft theme-colored shimmer, one flagship hero card (with live interactive preview
   * for visual releases + «Открыть оформление» CTA), and two concise highlight rows
   * (or a compact bullet list for minor/patch releases).
   */
  import { onMount } from "svelte";
  import AlphaLiquidEmblem from "./AlphaLiquidEmblem.svelte";
  import Icon from "./Icon.svelte";
  import Logo from "./Logo.svelte";
  import TrayIconPreview from "./TrayIconPreview.svelte";
  import { isWindowsDesktop } from "./desktopAppearance";
  import { whatsNewDialog } from "./whatsNewDialog";
  import { formatVersionBadge, type ChangelogEntry } from "./changelog";
  import { squish } from "./liquidGlass";

  let {
    release,
    motion = true,
    onClose,
    onPresented,
    onOpenAppearance,
  }: {
    release: ChangelogEntry;
    motion?: boolean;
    onClose: () => void;
    onPresented?: (version: string) => void;
    onOpenAppearance: () => void;
  } = $props();

  const uid = $props.id();
  let reacted = $state(false);
  let reactionCount = $derived(reacted ? 13 : 12);

  onMount(() => {
    onPresented?.(release.semver || release.version);
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  use:whatsNewDialog={{ onEscape: () => onClose() }}
  class="whats-new-backdrop"
  data-testid="whats-new-backdrop"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div
    class="whats-new glass-panel"
    data-testid="whats-new-modal"
    data-motion={motion ? "full" : "reduced"}
    role="dialog"
    aria-modal="true"
    aria-labelledby="{uid}-title"
  >
    <header class="whats-new__header">
      <div class="whats-new__shimmer" aria-hidden="true"></div>
      <AlphaLiquidEmblem
        id="{uid}-alpha"
        size={48}
        progress={1}
        phase="ready"
        {motion}
      />
      <div class="whats-new__heading">
        <span class="whats-new__kicker">Что нового</span>
        <h2 id="{uid}-title" class="whats-new__title">
          Версия {formatVersionBadge(release.semver, release.version)}{release.title ? ` — ${release.title}` : ""}
        </h2>
        {#if release.calendar}
          <div class="whats-new__calendar">
            <span>{release.calendar.russian}</span>
            <span class="whats-new__dot" aria-hidden="true">·</span>
            <span lang="grc" class="whats-new__grc">{release.calendar.ancientGreek}</span>
          </div>
        {/if}
      </div>
      <button
        type="button"
        class="sheet-close-btn whats-new__close"
        aria-label="Закрыть «Что нового»"
        onclick={onClose}
      >
        <Icon name="close" size={16} tone="solid" />
      </button>
    </header>

    <div class="whats-new__body">
      {#if release.layout === "feature" && release.hero === "adaptive-gradient"}
        <article class="release-hero" data-testid="whats-new-hero">
          <div class="release-hero__copy">
            <span class="release-hero__badge">Adaptive Gradient 2.0</span>
            <h3>Живой градиент в иконках, реакциях и системном трее</h3>
            <p>
              Движок OKLCH автоматически сохраняет контраст и подстраивает палитру под тёмную и светлую темы.
            </p>
          </div>

          <div class="release-hero__demo">
            <div class="demo-chat-row">
              <div class="demo-chat-bubble">
                <span class="demo-chat-ico" aria-hidden="true">
                  <Icon name="chat" size={20} />
                </span>
                <div class="demo-chat-lines">
                  <span class="demo-chat-title">Жидкое стекло</span>
                  <span class="demo-chat-sub">Градиент выбранной темы в реальном времени</span>
                </div>
              </div>

              <button
                type="button"
                class="demo-reaction"
                class:active={reacted}
                aria-pressed={reacted}
                data-testid="whats-new-reaction"
                use:squish={{ scale: 0.94 }}
                onclick={() => (reacted = !reacted)}
              >
                <Icon name="heart" size={15} />
                <span>{reactionCount}</span>
              </button>
            </div>

            {#if isWindowsDesktop()}
              <div class="demo-tray-native">
                <TrayIconPreview variant="whats-new" />
              </div>
            {:else}
              <div class="demo-tray-strip" aria-label="Три состояния системного трея">
                <div class="demo-tray-tile dark-tray">
                  <span class="demo-tray-glyph" aria-hidden="true">
                    <Logo size={22} theme="dark" />
                  </span>
                  <span class="demo-tray-label">Обычный</span>
                </div>

                <div class="demo-tray-tile dark-tray">
                  <span class="demo-tray-glyph" aria-hidden="true">
                    <Logo size={22} theme="dark" />
                    <span class="demo-tray-badge">9</span>
                  </span>
                  <span class="demo-tray-label">Непрочитанные</span>
                </div>

                <div class="demo-tray-tile light-tray">
                  <span class="demo-tray-glyph muted-glyph" aria-hidden="true">
                    <Logo size={22} theme="light" />
                    <span class="demo-tray-badge muted">3</span>
                  </span>
                  <span class="demo-tray-label">Светлый · тихий</span>
                </div>
              </div>
            {/if}
          </div>

          <div class="release-hero__footer">
            <button
              type="button"
              class="release-hero__cta"
              data-testid="whats-new-open-appearance"
              use:squish={{ scale: 0.96 }}
              onclick={onOpenAppearance}
            >
              <Icon name="palette" size={15} tone="solid" />
              <span>Открыть оформление</span>
            </button>
          </div>
        </article>
      {:else if release.layout === "feature" && release.hero === "craft-and-speed"}
        <article class="release-hero release-hero--craft" data-testid="whats-new-hero">
          <div class="release-hero__copy">
            <span class="release-hero__badge">Версия {release.version}</span>
            {#if release.semver.startsWith("0.0.4")}
              <h3>Защита секретов, центр загрузок и компактный комфорт</h3>
              <p>
                Ключи DeepL и LLM в SecretVault, усиленная песочница плагинов, честная отмена загрузок, локальный PDF с лимитом 25 МБ и адаптация под 360×360.
              </p>
            {:else}
              <h3>Инлайн-боты, формулы, AI-редактор и облегчённый движок</h3>
              <p>
                Крупное обновление возможностей чата и настроек: быстрый композер с живым форматированием, умная очистка памяти и сниженный расход ОЗУ.
              </p>
            {/if}
          </div>
          <div class="craft-chips" aria-label={`Ключевые новинки ${release.version}`}>
            {#if release.semver.startsWith("0.0.4")}
              <span class="craft-chip"><Icon name="shield" size={14} /> SecretVault</span>
              <span class="craft-chip"><Icon name="download" size={14} /> Отмена загрузок</span>
              <span class="craft-chip"><Icon name="file" size={14} /> PDF 25 МБ</span>
              <span class="craft-chip"><Icon name="forward" size={14} /> Свайпы и Undo</span>
              <span class="craft-chip"><Icon name="music" size={14} /> LRC-лирика</span>
              <span class="craft-chip"><Icon name="sliders" size={14} /> 360×360 UI</span>
            {:else}
              <span class="craft-chip"><Icon name="at" size={14} /> Инлайн-боты</span>
              <span class="craft-chip"><Icon name="edit" size={14} /> Замена медиа</span>
              <span class="craft-chip"><Icon name="code" size={14} /> LaTeX и 30+ языков</span>
              <span class="craft-chip"><Icon name="zap" size={14} /> AI-саммари</span>
              <span class="craft-chip"><Icon name="database" size={14} /> Кружок кэша</span>
              <span class="craft-chip"><Icon name="palette" size={14} /> Обои и спойлеры</span>
            {/if}
          </div>
          <div class="release-hero__footer">
            <button
              type="button"
              class="release-hero__cta"
              data-testid="whats-new-open-appearance"
              use:squish={{ scale: 0.96 }}
              onclick={onOpenAppearance}
            >
              <Icon name="palette" size={15} tone="solid" />
              <span>Открыть оформление</span>
            </button>
          </div>
        </article>
      {/if}

      {#if release.highlights.length > 0}
        <div class="release-highlights">
          {#each release.highlights.slice(0, 2) as item (item.title)}
            <div class="release-highlight">
              <div class="release-highlight__title">{item.title}</div>
              <div class="release-highlight__text">{item.text}</div>
            </div>
          {/each}
        </div>
      {/if}

      {#if release.layout === "compact" && release.changes && release.changes.length > 0}
        <ul class="release-changes">
          {#each release.changes as line, idx (idx)}
            <li>{line}</li>
          {/each}
        </ul>
      {:else if release.changes && release.changes.length > 0}
        <details class="release-changes-drawer" data-testid="whats-new-all-changes">
          <summary class="release-changes-drawer__summary">
            <span>Все изменения релиза ({release.changes.length})</span>
            <Icon name="chevron-down" size={14} tone="solid" />
          </summary>
          <ul class="release-changes release-changes--nested">
            {#each release.changes as line, idx (idx)}
              <li>{line}</li>
            {/each}
          </ul>
        </details>
      {/if}
    </div>

    <footer class="whats-new__footer">
      <button
        type="button"
        class="whats-new__done"
        use:squish={{ scale: 0.96 }}
        onclick={onClose}
      >
        Понятно
      </button>
    </footer>
  </div>
</div>

<style>
  .whats-new-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 65);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: var(--scrim, rgb(6 10 18 / 54%));
    overflow-y: auto;
  }

  .whats-new {
    position: relative;
    width: min(680px, 100%);
    overflow-wrap: anywhere;
    max-height: min(760px, calc(100dvh - 32px));
    margin-block: auto;
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-sheet, 24px);
    overflow: hidden;
    animation: whats-new-in 240ms var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .whats-new[data-motion="reduced"] {
    animation: none;
  }

  .whats-new__header {
    position: relative;
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 18px 20px 16px;
    border-bottom: 1px solid var(--contour-edge);
    overflow: hidden;
    flex: none;
  }

  .whats-new__shimmer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(
      115deg,
      transparent 20%,
      color-mix(in srgb, var(--icon-gradient-start, var(--accent)) 18%, transparent) 48%,
      color-mix(in srgb, var(--icon-gradient-end, var(--accent)) 14%, transparent) 58%,
      transparent 80%
    );
    transform: translateX(-110%);
    animation: whats-new-shimmer 1150ms cubic-bezier(0.16, 1, 0.3, 1) 120ms both;
  }

  .whats-new[data-motion="reduced"] .whats-new__shimmer {
    display: none;
  }

  .whats-new__heading {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .whats-new__kicker {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--accent);
  }

  .whats-new__title {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    color: var(--text);
    line-height: 1.25;
  }

  .whats-new__calendar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .whats-new__grc {
    font-style: italic;
    opacity: 0.88;
  }

  .whats-new__close {
    flex: none;
    align-self: flex-start;
  }

  .whats-new__body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    scrollbar-gutter: stable;
  }

  .whats-new__body > * {
    flex-shrink: 0;
  }

  .release-hero {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 20px;
    border-radius: 22px;
  }

  .release-hero__badge {
    display: inline-flex;
    align-self: flex-start;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent);
  }

  .release-hero__copy {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .release-hero__copy h3 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
  }

  .release-hero__copy p {
    margin: 0;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.45;
  }

  .release-hero__demo {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .demo-chat-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--bg-raised) 72%, transparent);
    border: 1px solid var(--contour-edge);
  }

  .demo-chat-bubble {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .demo-chat-ico {
    width: 36px;
    height: 36px;
    border-radius: 12px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    background: color-mix(in srgb, var(--accent) 12%, rgb(255 255 255 / 5%));
    border: 1px solid var(--contour-edge);
  }

  .demo-chat-lines {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .demo-chat-title {
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .demo-chat-sub {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .demo-reaction {
    min-height: 34px;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge);
    background: rgb(255 255 255 / 7%);
    color: var(--text);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, transform 110ms ease;
  }

  :global(:root[data-theme="light"]) .demo-reaction {
    background: rgb(15 23 42 / 5%);
  }

  .demo-reaction:hover {
    background: rgb(255 255 255 / 13%);
  }

  :global(:root[data-theme="light"]) .demo-reaction:hover {
    background: rgb(15 23 42 / 10%);
  }

  .demo-reaction:active {
    transform: scale(0.96);
  }

  .demo-reaction.active {
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
    background: color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .demo-tray-strip {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .demo-tray-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 10px 8px;
    border-radius: 14px;
    border: 1px solid var(--contour-edge);
  }

  .demo-tray-tile.dark-tray {
    background: #151b26;
    color: #dbe6f5;
  }

  .demo-tray-tile.light-tray {
    background: #f3f6fb;
    color: #1e2b3d;
    border-color: rgb(15 23 42 / 14%);
  }

  .demo-tray-glyph {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .demo-tray-glyph.muted-glyph {
    opacity: 0.78;
  }

  .demo-tray-badge {
    position: absolute;
    top: -4px;
    right: -6px;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 10px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .demo-tray-badge.muted {
    background: #64748b;
    color: #ffffff;
  }

  .demo-tray-label {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    text-align: center;
  }

  .release-hero__footer {
    display: flex;
    justify-content: flex-end;
  }

  .craft-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .craft-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 26%, var(--border));
    background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised));
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 550;
  }

  .release-hero__cta {
    min-height: 38px;
    padding: 8px 16px;
    border-radius: 12px;
    border: none;
    background: var(--accent);
    color: var(--accent-text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    transition: filter 140ms ease, transform 110ms ease;
  }

  .release-hero__cta:hover {
    filter: brightness(1.06);
  }

  :global(:root[data-theme="light"]) .release-hero__cta:hover {
    filter: brightness(0.94);
  }

  .release-hero__cta:active {
    transform: scale(0.97);
  }

  .release-highlights {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .release-highlight {
    padding: 12px 14px;
    border-radius: 16px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-raised) 60%, transparent);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .release-highlight__title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .release-highlight__text {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.4;
  }

  .release-changes {
    margin: 0;
    padding: 12px 14px 12px 28px;
    border-radius: 16px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-raised) 60%, transparent);
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
  }

  .release-changes-drawer {
    border-radius: 16px;
    border: 1px solid var(--contour-edge);
    background: color-mix(in srgb, var(--bg-raised) 52%, transparent);
    overflow: hidden;
  }

  .release-changes-drawer__summary {
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 14px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }

  .release-changes-drawer__summary::-webkit-details-marker {
    display: none;
  }

  .release-changes-drawer__summary :global(svg) {
    transition: transform 180ms ease;
    color: var(--text-dim);
  }

  .release-changes-drawer[open] .release-changes-drawer__summary :global(svg) {
    transform: rotate(180deg);
  }

  .release-changes--nested {
    border: none;
    border-top: 1px solid var(--contour-edge);
    border-radius: 0;
    background: transparent;
    padding-top: 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.42;
  }

  .whats-new__footer {
    padding: 12px 20px 16px;
    border-top: 1px solid var(--contour-edge);
    display: flex;
    justify-content: flex-end;
    flex: none;
  }

  .whats-new__done {
    min-height: 38px;
    padding: 8px 18px;
    border-radius: 12px;
    border: 1px solid var(--contour-edge);
    background: rgb(255 255 255 / 7%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background-color 140ms ease, transform 110ms ease;
  }

  .whats-new__done:hover {
    background: rgb(255 255 255 / 13%);
  }

  :global(:root[data-theme="light"]) .whats-new__done {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .whats-new__done:hover {
    background: rgb(15 23 42 / 10%);
  }

  .whats-new__done:active {
    transform: scale(0.97);
  }

  .demo-reaction:focus-visible,
  .release-hero__cta:focus-visible,
  .whats-new__done:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @media (max-width: 560px), (max-height: 560px) {
    /* Share the scroll area with the heading at large text sizes. */
    .whats-new {
      overflow-y: auto;
      overscroll-behavior: contain;
    }

    .whats-new__body {
      flex: none;
      overflow: visible;
      scrollbar-gutter: auto;
      padding: 14px;
    }

    .whats-new__header {
      align-items: flex-start;
      padding: 14px;
      gap: 10px;
    }

    .whats-new__title {
      font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    }
  }

  @media (max-width: 560px) {
    .demo-tray-strip,
    .release-highlights {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  @keyframes whats-new-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes whats-new-shimmer {
    from {
      transform: translateX(-110%);
    }
    to {
      transform: translateX(120%);
    }
  }

  :global(:root:is([data-eco="true"], [data-hq="false"], [data-bg-idle="true"])) .whats-new-backdrop {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-hq="false"], [data-bg-idle="true"])) .whats-new,
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-hq="false"], [data-bg-idle="true"])) .whats-new__shimmer {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .whats-new,
    .whats-new__shimmer {
      animation: none !important;
    }
  }
</style>
