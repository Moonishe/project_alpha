<script lang="ts">
  import { tick } from "svelte";
  import Icon, { type IconName } from "./Icon.svelte";
  import { formatCount, type PeerInfo, type SharedKind } from "./ipc";

  let { tabs, active, activityOpen, loading, kind, prefix, onselect, onactivity }: {
    tabs: { kind: SharedKind; label: string; count: number; icon: IconName }[];
    active: SharedKind | null;
    activityOpen: boolean;
    loading: boolean;
    kind: PeerInfo["kind"];
    prefix: string;
    onselect: (kind: SharedKind | null) => void;
    onactivity: (event: MouseEvent) => void;
  } = $props();

  let chooser = $state<HTMLButtonElement>();
  let list = $state<HTMLElement>();
  let expanded = $state(false);
  let highlighted = $state<SharedKind | null>(null);
  const home = $derived(!active && !activityOpen);
  const current = $derived(tabs.find(tab => tab.kind === active));
  const tabStop = $derived((expanded && highlighted) || active || tabs[0]?.kind);
  const homeIcon = $derived(kind === "channel" ? "broadcast" : kind === "group" ? "users" : kind === "saved" ? "bookmark" : "user");

  function compactCount(count: number) {
    if (count < 10_000) return formatCount(count);
    if (count < 1e6) return Math.floor(count / 1e3) + "К";
    if (count < 1e9) return Math.floor(count / 1e6) + "М";
    return Math.floor(count / 1e9) + " млрд";
  }

  // The same buttons become an inline disclosure in a very narrow panel.
  // Keep arrow navigation inside it until the user confirms with Enter or Space.
  export function closeChooser() {
    if (!expanded) return false;
    expanded = false;
    if (!chooser?.offsetWidth) return false;
    chooser.focus();
    return true;
  }

  export function focusSelection() {
    if (chooser?.offsetWidth && !expanded) chooser.focus();
    else list?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
  }

  function keepFocusOnResize() {
    // In an inactive WebView2 window a hidden button can lose focus without
    // firing focusout. During resize the old activeElement is still available.
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || !chooser?.parentElement?.contains(focused)) return;
    if (expanded && !chooser.offsetWidth) expanded = false;
    if (!focused.offsetWidth) focusSelection();
  }

  function leaveAttachments(event: FocusEvent & { currentTarget: HTMLElement }) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    // Container queries replace the focused control on resize. Recover only
    // when focus was lost to the document, never from another control.
    if (!event.relatedTarget && event.target instanceof HTMLElement && !event.target.offsetWidth) {
      void tick().then(() => {
        if (document.activeElement === document.body) focusSelection();
      });
    } else if (expanded && !document.documentElement.matches(":active")) {
      expanded = false;
    }
  }

  // Collapsing on pointer-down would move the avatar or media under the
  // pointer before click. Keyboard focus can leave the disclosure immediately.
  $effect(() => {
    if (!expanded || !chooser) return;
    const group = chooser.parentElement;
    function outside(event: MouseEvent) {
      if (event.target instanceof Node && !group?.contains(event.target)) expanded = false;
    }
    document.addEventListener("click", outside, true);
    return () => document.removeEventListener("click", outside, true);
  });

  function toggleChooser(event: MouseEvent) {
    highlighted = null;
    expanded = !expanded;
    if (expanded && event.detail === 0) void tick().then(() => {
      if (expanded && document.activeElement === chooser) focusSelection();
    });
  }

  function tabKey(event: KeyboardEvent, index: number) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const key = event.key;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    event.preventDefault();
    event.stopPropagation();
    const direction = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
    const next = key === "Home" ? 0 : key === "End" ? tabs.length - 1 : (index + direction + tabs.length) % tabs.length;
    if (!tabs[next]) return;
    if (expanded && chooser?.offsetWidth) highlighted = tabs[next].kind;
    else {
      expanded = false;
      if (active !== tabs[next].kind) onselect(tabs[next].kind);
    }
    list?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  }
</script>

<svelte:window onresize={keepFocusOnResize} />

<nav class="library" class:standalone={!tabs.length && !loading} aria-label="Разделы профиля">
  <div class="sections">
    <button type="button" class="profile-home" class:on={home} aria-label="Профиль" aria-current={home ? "page" : undefined}
      title={home ? "К началу профиля" : undefined} onclick={() => { expanded = false; onselect(null); }}>
      <Icon name={homeIcon} size={22} />
      <span class="section-name">Профиль</span>
    </button>
    <button type="button" class="profile-activity" class:on={activityOpen} aria-label="Активность" aria-current={activityOpen ? "page" : undefined}
      title={activityOpen ? "К началу активности" : undefined} onclick={(event) => { expanded = false; onactivity(event); }}>
      <Icon name="activity" size={22} />
      <span class="section-name">Активность</span>
    </button>
  </div>
  {#if tabs.length}
    <div class="attachments" class:expanded onfocusout={leaveAttachments}>
      <div class="section-title" aria-hidden="true">Вложения</div>
      <button type="button" class="attachments-toggle" class:on={!!active} aria-expanded={expanded} aria-controls={prefix + "-tabs"}
        aria-label={current ? "Вложения, " + current.label + " · " + formatCount(current.count) : "Вложения"}
        bind:this={chooser} onclick={toggleChooser}>
        <Icon name={current?.icon ?? "attach"} size={20} />
        <span class="toggle-label">{current ? current.label : "Вложения"}</span>
        {#if current}<span class="count">{compactCount(current.count)}</span>{/if}
        <Icon name={expanded ? "chevron-up" : "chevron-down"} size={17} />
      </button>
      <div class="tabs" id={prefix + "-tabs"} role="tablist" aria-label="Вложения чата" aria-orientation="vertical" bind:this={list}>
        {#each tabs as tab, idx (tab.kind)}
          {@const label = tab.label + " · " + formatCount(tab.count)}
          <button type="button" role="tab" data-kind={tab.kind}
            id={prefix + "-" + tab.kind} aria-controls={activityOpen ? undefined : prefix + "-content"}
            aria-selected={active === tab.kind} aria-label={label}
            title={active === tab.kind ? label + " · К началу" : tab.count >= 10_000 ? label : undefined}
            tabindex={tabStop === tab.kind ? 0 : -1}
            class:on={active === tab.kind} onclick={() => { closeChooser(); onselect(tab.kind); }} onkeydown={(event) => tabKey(event, idx)}>
            <Icon name={tab.icon} size={23} />
            <span class="section-name">{tab.label}</span>
            <span class="count" aria-hidden="true">{compactCount(tab.count)}</span>
          </button>
        {/each}
      </div>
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
  .tabs { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; }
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
  .attachments-toggle { display: none; }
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
  @container profile-panel (min-width: 480px) and (min-width: 31em) {
    .library { flex-basis: max(10.5em, min(29cqw, 184px)); }
    .sections button, .tabs button {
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
  @container profile-panel (width < 308px) or (width < 19.5em) {
    .library {
      --nav-gap: 6px;
      order: -1;
      align-self: stretch;
      flex: none;
      max-height: 70%;
      padding-inline-start: var(--nav-gap);
      scrollbar-width: thin;
    }
    .sections { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .library .sections button {
      flex-direction: row;
      gap: 5px;
      padding: 5px 2px;
      min-height: 36px;
      font-size: var(--nav-font);
    }
    .sections button.on::before, .section-title { display: none; }
    .attachments { margin-top: 4px; }
    .attachments-toggle, .tabs button {
      display: flex;
      flex-direction: row;
      text-align: start;
      justify-content: flex-start;
      min-height: 36px;
      gap: 6px;
      padding: 6px 9px;
      font-size: var(--fs-sm);
      overflow-wrap: anywhere;
    }
    .toggle-label { flex: 1; min-width: 0; }
    .tabs .count { margin-inline-start: auto; }
    .attachments:not(.expanded) .tabs { display: none; }
  }
  @container profile-panel (width < 222px) or (width < 15.5em) {
    .library .sections :global(.ox-icon) { display: none; }
    .library .sections { grid-template-columns: minmax(0, 4fr) minmax(0, 5fr); }
    .library .sections button { padding-inline: 1px; }
  }
  @container profile-panel (width < 13.5em) {
    .attachments-toggle .count { display: none; }
  }
  @container profile-panel (width < 11.4em) {
    .library .sections { grid-template-columns: minmax(0, 1fr); }
    .attachments-toggle { padding-inline: 4px; font-size: var(--fs-xs); }
  }
  @container profile-panel (width < 206px) or (width < 11em) {
    .tabs button { padding-inline: 5px; column-gap: 4px; font-size: var(--fs-xs); }
    .tabs button :global(.ox-icon) { display: none; }
  }
  @container profile-panel (width < 9.65em) {
    .tabs button { flex-wrap: wrap; justify-content: center; }
    .tabs button .count { margin-inline-start: 0; }
    .attachments-toggle :global(.ox-icon:first-child) { display: none; }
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
