<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import { formatCount, type PeerInfo, type SharedKind } from "./ipc";

  let { tabs, active, activityOpen, loading, kind, prefix, onselect, onactivity, notifications, intro }: {
    intro?: Snippet;
    notifications?: { enabled: boolean; busy: boolean; error: string; toggle: () => void };
    tabs: { kind: SharedKind; label: string; count: number; icon: IconName }[];
    active: SharedKind | null;
    activityOpen: boolean;
    loading: boolean;
    kind: PeerInfo["kind"];
    prefix: string;
    onselect: (kind: SharedKind | null) => void;
    onactivity: (event: MouseEvent) => void;
  } = $props();

  let library = $state<HTMLElement>();
  let list = $state<HTMLElement>();
  let compactLayout = $state(false);
  const home = $derived(!active && !activityOpen);
  const tabStop = $derived(active || tabs[0]?.kind);
  const homeIcon = $derived(kind === "channel" ? "broadcast" : kind === "group" ? "users" : kind === "saved" ? "bookmark" : "user");

  function compactCount(count: number) {
    if (count < 10_000) return formatCount(count);
    if (count < 1e6) return Math.floor(count / 1e3) + "К";
    if (count < 1e9) return Math.floor(count / 1e6) + "М";
    return Math.floor(count / 1e9) + " млрд";
  }

  export function closeChooser() {
    return false;
  }

  export function focusSelection() {
    const selected = list?.querySelector<HTMLButtonElement>('[tabindex="0"]');
    selected?.focus();
  }

  function keepFocusOnResize() {
    compactLayout = (library?.parentElement?.getBoundingClientRect().width ?? 480) < 480;
  }

  function tabKey(event: KeyboardEvent, index: number) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const key = event.key;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    const allButtons = [...(list?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const currentIndex = allButtons.findIndex(button => button.dataset.kind === tabs[index]?.kind);
    const direction = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
    const next = key === "Home" ? 0 : key === "End" ? allButtons.length - 1 : (currentIndex + direction + allButtons.length) % allButtons.length;
    const nextButton = allButtons[next];
    if (!nextButton) return;
    const nextKind = nextButton.dataset.kind as SharedKind;
    if (active !== nextKind) onselect(nextKind);
    nextButton.focus();
  }

  $effect(() => {
    if (!library || typeof ResizeObserver === "undefined") return;
    keepFocusOnResize();
    const observer = new ResizeObserver(keepFocusOnResize);
    if (library.parentElement) observer.observe(library.parentElement);
    return () => observer.disconnect();
  });
</script>

<svelte:window onresize={keepFocusOnResize} />

<nav bind:this={library} class="library" class:standalone={!tabs.length && !loading} class:integrated={!!intro} class:activity={activityOpen} aria-label="Разделы профиля">
  <div class="sections">
    <button type="button" class="profile-home" class:on={home} aria-label="Профиль" aria-current={home ? "page" : undefined}
      title={home ? "К началу профиля" : undefined} onclick={() => onselect(null)}>
      <Icon name={homeIcon} size={22} />
      <span class="section-name">Профиль</span>
    </button>
    <button type="button" class="profile-activity" class:on={activityOpen} aria-label="Активность" aria-current={activityOpen ? "page" : undefined}
      title={activityOpen ? "К началу активности" : undefined} onclick={onactivity}>
      <Icon name="activity" size={22} />
      <span class="section-name">Активность</span>
    </button>
  </div>
  {#if intro}{@render intro()}{/if}
  {#if tabs.length || notifications}
    <div class="attachments">
      {#if tabs.length}<div class="section-title" aria-hidden="true">{notifications ? 'В чате' : 'Вложения'}</div>{/if}
      <div class="tab-strip" class:full={tabs.length === 5 && !!notifications}>
      {#if tabs.length}
      <div class="tabs" id={prefix + "-tabs"} role="tablist" aria-label="Вложения чата" aria-orientation={compactLayout || activityOpen ? "horizontal" : "vertical"} bind:this={list}>
        {#each tabs as tab, idx (tab.kind)}
          {@const label = tab.label + " · " + formatCount(tab.count)}
          <button type="button" role="tab" data-kind={tab.kind}
            id={prefix + "-" + tab.kind} aria-controls={activityOpen ? undefined : prefix + "-content"}
            aria-selected={active === tab.kind} aria-label={label}
            title={active === tab.kind ? label + " · К началу" : tab.count >= 10_000 ? label : undefined}
            tabindex={tabStop === tab.kind ? 0 : -1}
            class:on={active === tab.kind} onclick={() => onselect(tab.kind)} onkeydown={(event) => tabKey(event, idx)}>
            <Icon name={tab.icon} size={23} />
            <span class="section-name">{tab.label}</span>
            <span class="count" aria-hidden="true">{compactCount(tab.count)}</span>
          </button>
        {/each}
      </div>
      {/if}
      {#if notifications}
        <button type="button" class="notify" role="switch" aria-label="Уведомления"
          aria-checked={notifications.enabled} aria-busy={notifications.busy} disabled={notifications.busy}
          onclick={notifications.toggle} title={notifications.enabled ? 'Выключить уведомления' : 'Включить уведомления'}>
          <Icon name={notifications.enabled ? 'bell' : 'bell-off'} size={23} />
          <span class="section-name">Уведомления</span><span class="count" aria-hidden="true">{notifications.enabled ? 'Вкл.' : 'Выкл.'}</span>
        </button>
      {/if}
      </div>
      {#if notifications?.error}<p class="error" role="alert">{notifications.error}</p>{/if}
    </div>
  {/if}
</nav>

<style>
  /* Two short groups share the panel's glass. No nested backdrop filter or
     full-height divider, and no new media requests to decorate the buttons. */
  .library {
    --nav-gap: 8px;
    --nav-font: var(--fs-xs);
    order: 1;
    align-self: flex-start;
    font-size: var(--nav-font);
    flex: 0 0 calc(6.5em + 14px);
    min-width: 0;
    max-height: 100%;
    padding: var(--nav-gap) var(--nav-gap) var(--nav-gap) 0;
    color: var(--text);
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: none;
    overscroll-behavior: contain;
    scroll-padding-block: var(--nav-gap);
    container: nav / inline-size;
  }
  .sections, .attachments {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
    padding: 3px;
    border-radius: 16px;
    background: var(--glass-bg-elevated);
    box-shadow: inset 0 0 0 1px var(--contour-edge), 0 2px 6px rgb(0 0 0 / .04);
  }
  .attachments { margin-top: var(--nav-gap); }
  .section-title {
    color: var(--text-dim);
    font-size: var(--nav-font);
    font-weight: 600;
    text-align: center;
    line-height: 1.25;
    margin: 0 2px;
    padding: 7px 0;
    border-bottom: 1px solid var(--contour-edge);
    overflow-wrap: anywhere;
  }
  .integrated.library { order: 0; align-self: stretch; flex: none; max-height: none; overflow: visible; padding: 6px var(--info-gutter, 14px); }
  .activity.library { order: 0; align-self: stretch; display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 7px; width: 100%; flex: none; max-height: none; overflow: visible; padding: 5px 0 7px; }
  .activity .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); align-self: stretch; }
  .activity .sections button { min-height: 48px; padding-inline: 6px; }
  .activity .attachments { min-width: 0; margin: 0; }
  .activity .section-title { display: none; }
  .activity .tab-strip { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2px; }
  .activity .tab-strip button { min-height: 48px; padding: 4px 2px; gap: 2px; font-size: var(--fs-2xs, 10px); }
  .activity .tab-strip .section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .activity .tab-strip .count { min-width: 0; padding: 1px 4px; }
  .integrated .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .integrated .sections button { flex-direction: row; min-height: 36px; gap: 6px; justify-content: center; }
  .integrated .tab-strip { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 2px; }
  .integrated .tab-strip button { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; justify-content: stretch; align-items: center; min-height: 48px; padding: 5px 7px; gap: 5px; text-align: start; font-size: var(--fs-xs); }
  .integrated .tab-strip .section-name { grid-column: 2; grid-row: 1; }
  .integrated .tab-strip .count { grid-column: 3; grid-row: 1; justify-self: end; }
  .integrated .section-name { overflow-wrap: normal; }
  .integrated .count { margin-inline-start: 0; }
  .integrated .section-title { text-align: start; padding: 6px; }
  @container nav (max-width: 280px) {
    .integrated .tab-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .integrated .tab-strip button { min-height: 42px; padding: 4px 5px; gap: 4px; }
    .integrated .tab-strip .section-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .activity.library { grid-template-columns: minmax(0, 1fr); gap: 4px; }
    .activity .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .activity .tab-strip { grid-template-columns: repeat(5, minmax(0, 1fr)); }
    .activity .tab-strip button { min-height: 42px; font-size: var(--fs-2xs, 10px); }
  }
  @container nav (max-width: 190px) {
    .activity .tab-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  }
  .tabs { display: contents; }
  .notify[aria-checked="false"] { --tone: var(--text-dim); --tint: var(--bg-input); }
  .notify:disabled { cursor: progress; }
  .error { padding: 6px; overflow-wrap: anywhere; color: var(--danger); }
  button {
    --tone: var(--accent);
    --tint: color-mix(in srgb, var(--accent) 12%, transparent);
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    gap: 3px;
    min-width: 0;
    min-height: 54px;
    padding: 6px 1px;
    border: 0;
    border-radius: 13px;
    font: inherit;
    font-size: var(--nav-font);
    line-height: 1.24;
    letter-spacing: -.015em;
    font-weight: 550;
    color: var(--text);
    background: transparent;
    cursor: pointer;
  }
  .tab-strip { display: contents; }
  button :global(.ox-icon) { flex: none; color: var(--tone); }
  .section-name { min-width: 0; overflow-wrap: anywhere; }
  .tabs button {
    display: grid;
    grid-template-columns: auto auto;
    align-content: center;
    min-height: 62px;
    gap: 4px 3px;
  }
  .tabs .section-name { grid-column: 1 / -1; grid-row: 2; }
  .tabs :global(.ox-icon) { justify-self: end; }
  .count {
    text-align: center;
    justify-self: start;
    min-width: 1.65em;
    border-radius: 999px;
    flex: none;
    padding: .22em .32em;
    letter-spacing: -.025em;
    background: var(--tint);
    color: color-mix(in srgb, var(--tone) 80%, var(--text));
    font-size: var(--nav-font);
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
    font-weight: 650;
    white-space: nowrap;
  }
  [data-kind="media"] { --tone: var(--cat-blue-fg); --tint: var(--cat-blue-bg); }
  [data-kind="file"] { --tone: var(--cat-emerald-fg); --tint: var(--cat-emerald-bg); }
  [data-kind="link"] { --tone: var(--cat-violet-fg); --tint: var(--cat-violet-bg); }
  [data-kind="voice"] { --tone: var(--cat-amber-fg); --tint: var(--cat-amber-bg); }
  [data-kind="audio"] { --tone: var(--cat-rose-fg); --tint: var(--cat-rose-bg); }
  :global(:root[data-icon-tint="mono"]) button { --tone: var(--text); --tint: var(--bg-input); }
  button:hover { background: var(--bg-hover); }
  button.on { background: color-mix(in srgb, var(--tone) 15%, var(--bg-raised)); font-weight: 650; }
  button::before {
    content: "";
    position: absolute;
    inset: 26% auto 26% 0;
    width: 3px;
    background: var(--tone);
    border-radius: 3px;
    opacity: 0;
    transform: scaleY(.4);
    transform-origin: center;
  }
  button.on::before { opacity: 1; transform: scaleY(1); }
  button.on .count { color: var(--bg-raised); background: var(--tone); }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
  @container profile-panel (min-width: 480px) {
    .library { flex-basis: max(10.5em, min(29cqw, 184px)); }
    .sections button, .tab-strip button {
      display: flex;
      flex-direction: row;
      justify-content: flex-start;
      padding: 8px 9px;
      min-height: 45px;
      gap: 6px;
      text-align: start;
      font-size: var(--fs-sm);
      letter-spacing: normal;
    }
    .section-title { text-align: start; padding-inline: 6px; }
    .notify { flex-wrap: wrap; }
    .notify .section-name { overflow-wrap: normal; }
    .count { margin-inline-start: auto; }
  }
  @container profile-panel (max-height: 556px) or (height < 26em) {
    .library { --nav-gap: 5px; }
    .sections button, .tabs button { min-height: 43px; padding-block: 4px; gap: 2px 4px; }
    .section-title { padding-block: 4px; }
  }
  @container profile-panel (max-height: 444px) {
    .sections button, .tabs button { padding-block: 2px; min-height: 39px; gap: 1px 4px; }
    .section-title { display: none; }
  }
  /* With no media there is no reason to reserve a column. */
  .standalone {
    order: -1;
    align-self: stretch;
    flex: none;
    max-height: 45%;
    padding-inline-start: var(--nav-gap);
  }
  .standalone .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .standalone .sections button {
    flex-direction: row;
    justify-content: center;
    text-align: center;
    font-size: var(--fs-sm);
    gap: 6px;
    padding: 5px;
    min-height: 38px;
  }
  .standalone button.on::before { content: none; }
  @container profile-panel (max-width: 479.98px) {
    .library {
      --nav-gap: 6px;
      order: -1;
      align-self: stretch;
      flex: none;
      max-height: 70%;
      padding: var(--nav-gap);
      overflow-x: hidden;
      overflow-y: auto;
      scrollbar-width: thin;
    }
    .sections {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .library .sections button {
      flex-direction: row;
      justify-content: center;
      gap: 5px;
      padding: 6px 8px;
      min-height: 36px;
      font-size: var(--nav-font);
      white-space: nowrap;
    }
    .sections button.on::before, .section-title { display: none; }
    .attachments {
      margin-top: 6px;
      display: grid;
      grid-template-columns: minmax(0, 1fr);
    }
    .section-title {
      display: block;
      text-align: start;
      padding: 4px 6px;
    }
     .tab-strip {
       display: grid;
       grid-template-columns: repeat(2, minmax(0, 1fr));
       min-width: 0;
       gap: 2px;
     }
     .tab-strip.full { grid-template-columns: repeat(2, minmax(0, 1fr)); }
     .integrated .tab-strip button {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        justify-content: stretch;
        align-items: center;
        min-width: 0;
        min-height: 42px;
        gap: 5px;
        padding: 5px 7px;
        font-size: var(--nav-font);
        text-align: start;
        overflow-wrap: normal;
      }
     .tab-strip button :global(.ox-icon) { width: 19px; height: 19px; }
     .tab-strip .section-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
     /* A switch needs a visible name as well as an on/off state. Wrap
        its label without changing the attachment shortcuts. */
     .library .tab-strip .notify { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 2px 5px; padding: 5px; }
     .library .notify :global(.ox-icon) { grid-row: 1 / 3; }
     .library .notify .section-name { grid-column: 2; grid-row: 1; overflow: visible; text-overflow: clip; white-space: normal; overflow-wrap: anywhere; }
     .library .notify .count { grid-column: 2; grid-row: 2; justify-self: center; margin-inline-start: 0; }
     .integrated .tab-strip .count {
        margin-inline-start: 0;
        min-width: 0;
        padding: 0;
        border-radius: 0;
        background: transparent;
        color: var(--text-dim);
        font-size: 10px;
        font-weight: 600;
        line-height: 1;
   }
  }
   @container profile-panel (width < 170px) or (width < 11em) {
     .tab-strip, .tab-strip.full { grid-template-columns: minmax(0, 1fr); }
   }
  @container profile-panel (width < 222px) or (width < 15.5em) {
    .library .sections :global(.ox-icon) { display: none; }
    .library .sections { grid-template-columns: minmax(0, 4fr) minmax(0, 5fr); }
    .library .sections button { padding-inline: 1px; }
  }
  @container profile-panel (width < 11.4em) {
    .library .sections { grid-template-columns: minmax(0, 1fr); }
  }
  @container profile-panel (width < 206px) or (width < 11em) {
    .tabs button { padding-inline: 5px; column-gap: 4px; font-size: var(--fs-xs); }
    .tabs button :global(.ox-icon) { display: none; }
  }
  @container profile-panel (width < 9.65em) {
    .tabs button { flex-wrap: wrap; justify-content: center; }
    .tabs button .count { margin-inline-start: 0; }
  }
  .integrated.library { max-height: none; overflow: visible; }
  /* Give activity shortcuts the full panel width. The profile/activity switch
     stays on its own short row, with attachment shortcuts directly below. */
  .library.activity { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .library.activity .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .library.activity .attachments { display: block; }
  .library.activity .tab-strip { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .library.activity .tab-strip button { display: flex; min-width: 0; min-height: 42px; flex-direction: column; justify-content: center; align-items: center; padding: 3px 2px; gap: 2px; font-size: var(--fs-2xs, 10px); text-align: center; }
  .library.activity .tab-strip button :global(.ox-icon) { width: 18px; height: 18px; }
  .library.activity .tab-strip .section-name { width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .library.activity .tab-strip .count { margin: 0; min-width: 0; padding: 1px 4px; border-radius: 999px; background: var(--tint); color: color-mix(in srgb, var(--tone) 80%, var(--text)); font-size: 9px; }
  @container profile-panel (max-width: 479.98px) {
    .library.activity .tab-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .library.activity .tab-strip button { min-height: 38px; }
    .library.activity .tab-strip .notify .section-name { overflow: visible; text-overflow: clip; white-space: normal; overflow-wrap: anywhere; }
  }
  @media (forced-colors: active) {
    .library button.on { outline: 1px solid Highlight; outline-offset: -1px; }
    .library button:focus-visible { outline: 2px dashed ButtonText; outline-offset: -3px; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .sections, .attachments { background: var(--bg-raised); }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button {
      transition: background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), scale var(--dur-press) ease-out;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button:not(:disabled):active { scale: .96; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button::before {
      transition: opacity calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), transform calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
    }
  }
</style>
