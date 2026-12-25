<script lang="ts">
  import type { Snippet } from "svelte";
  import { profileTabRows, spatialTab } from "./profileTabGeometry";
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

  let list = $state<HTMLElement>();
  let library = $state<HTMLElement>();
  let axis = $state<"vertical" | "horizontal">("vertical");
  let measured = false;
  const home = $derived(!active && !activityOpen);
  const tabStop = $derived(active || tabs[0]?.kind);
  const tileCount = $derived(tabs.length + (notifications ? 1 : 0));
  const homeLabel = $derived(kind === "channel" ? "О канале" : kind === "group" ? "О группе" : "Профиль");
  const overviewGenitive = $derived(kind === "channel" ? "канала" : kind === "group" ? "группы" : "профиля");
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

  function measureAxis() {
    const buttons = [...(list?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const rows = profileTabRows(buttons);
    measured = rows.length > 0;
    if (measured) {
      axis = rows.some(row => row.length > 1) ? "horizontal" : "vertical";
    } else {
      // Before layout (including initial mount), the same measured container
      // threshold determines the provisional axis. Never use outer viewport.
      const railWidth = library?.clientWidth || library?.parentElement?.getBoundingClientRect().width || 0;
      const style = library && getComputedStyle(library);
      const inner = railWidth - (parseFloat(style?.paddingLeft ?? "0") || 0) - (parseFloat(style?.paddingRight ?? "0") || 0);
      const fontSize = parseFloat(style?.fontSize ?? "") || 13;
      axis = inner >= Math.max(268, fontSize * 20) ? "horizontal" : "vertical";
    }
  }

  function tabKey(event: KeyboardEvent, index: number) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const key = event.key;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    const buttons = [...(list?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
    const current = buttons.find(button => button.dataset.kind === tabs[index]?.kind);
    if (!current) return;
    let next: HTMLButtonElement | undefined;
    if (key === "Home" || key === "End") next = buttons[key === "Home" ? 0 : buttons.length - 1];
    else if (measured) next = spatialTab(buttons, current, key);
    else {
      const advance = axis === "vertical" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
      if (!advance.includes(key)) return;
      const direction = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
      next = buttons[(index + direction + buttons.length) % buttons.length];
    }
    if (!next) return;
    const kind = next.dataset.kind as SharedKind;
    event.preventDefault();
    event.stopPropagation();
    if (active !== kind) onselect(kind);
    next.focus();
  }

  $effect(() => {
    void tabs;
    void activityOpen;
    measureAxis();
    if (!library || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measureAxis);
    observer.observe(library);
    list?.querySelectorAll('[role="tab"]').forEach(button => observer.observe(button));
    return () => observer.disconnect();
  });
</script>

<svelte:window onresize={measureAxis} />

<nav bind:this={library} class="library" class:standalone={!tabs.length && !loading} class:integrated={!!intro} class:activity={activityOpen} aria-label={`Разделы ${overviewGenitive}`}>
  <div class="sections">
    <button type="button" class="profile-home" class:on={home} aria-label={homeLabel} aria-current={home ? "page" : undefined}
      title={home ? `К началу ${overviewGenitive}` : undefined} onclick={() => onselect(null)}>
      <Icon name={homeIcon} size={22} />
      <span class="section-name">{homeLabel}</span>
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
      <div class="tab-strip" class:multiple={tileCount > 1} class:odd={tileCount % 2 !== 0} class:tabs-odd={tabs.length % 2 !== 0}>
      {#if tabs.length}
      <div class="tabs" id={prefix + "-tabs"} role="tablist" aria-label="Вложения чата" aria-orientation={axis} bind:this={list}>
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
        <div class="notification-setting">
          <button type="button" class="notify" role="switch" aria-label="Уведомления"
            aria-checked={notifications.enabled} aria-busy={notifications.busy} aria-disabled={notifications.busy}
            onclick={() => { if (!notifications?.busy) notifications?.toggle(); }}
            title={notifications.busy ? 'Сохранение уведомлений…' : notifications.enabled ? 'Выключить уведомления' : 'Включить уведомления'}>
            <Icon name={notifications.enabled ? 'bell' : 'bell-off'} size={20} />
            <span class="section-name">Уведомления</span>
            <span class="notification-state" aria-hidden="true">{notifications.busy ? "Ждите" : notifications.enabled ? "Вкл." : "Выкл."}</span>
          </button>
        </div>
      {/if}
      </div>
      {#if notifications?.error}<p class="error" role="alert">{notifications.error}</p>{/if}
    </div>
  {/if}
</nav>

<style>
  /* Two equal columns when they are actually readable. A rail or large text
     uses the same individual surfaces as one compact column. */
  .library {
    --nav-font: var(--fs-sm);
    --list-inset: 10px;
    --list-icon: clamp(20px, var(--fs-sm), 26px);
    --list-gap: 9px;
    container: nav / inline-size;
    font-size: var(--nav-font);
    min-inline-size: 0;
    max-inline-size: 100%;
    padding: 6px var(--info-gutter, 14px);
    color: var(--text);
  }
  .library.activity { padding: 5px 0 7px; }
  .sections, .attachments {
    display: grid;
    min-inline-size: 0;
    gap: 2px;
    padding: 3px;
    border-radius: 16px;
    background: var(--glass-bg-elevated);
    box-shadow: inset 0 0 0 1px var(--contour-edge), 0 2px 6px rgb(0 0 0 / .04);
  }
  .sections { grid-template-columns: repeat(auto-fit, minmax(min(100%, 9em), 1fr)); }
  .attachments {
    margin-top: 7px;
    grid-template-columns: minmax(0, 1fr);
    gap: 5px;
    padding: 0;
    background: transparent;
    box-shadow: none;
  }
  .section-title {
    color: var(--text-dim);
    font-size: var(--fs-xs);
    font-weight: 550;
    line-height: 1.25;
    padding: 3px 4px 2px;
    overflow-wrap: anywhere;
  }
  .activity .section-title { display: none; }
  .tab-strip {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 5px;
    min-inline-size: 0;
  }
  /* These grid participants are semantically a tablist and a separate switch.
     Their contents share the six-cell layout without making the switch a tab. */
  .tabs, .notification-setting { display: contents; }
  .notify { width: 100%; }
  .notify[aria-checked="false"] { --tone: var(--text-dim); }
  .notify[aria-disabled="true"] { cursor: progress; }
  .error { padding: 6px; overflow-wrap: anywhere; color: var(--danger); }
  button {
    --tone: var(--accent);
    --tint: color-mix(in srgb, var(--accent) 12%, transparent);
    position: relative;
    min-inline-size: 0;
    min-block-size: 38px;
    border: 0;
    border-radius: 10px;
    padding: 5px 7px;
    font: inherit;
    line-height: 1.24;
    font-weight: 550;
    color: var(--text);
    background: transparent;
    cursor: pointer;
  }
  .sections button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    text-align: center;
  }
  .tab-strip button {
    display: grid;
    grid-template-columns: var(--list-icon) minmax(0, 1fr) max-content;
    grid-template-areas: "icon label value";
    align-items: center;
    column-gap: var(--list-gap);
    min-block-size: 38px;
    padding: 6px var(--list-inset);
    text-align: start;
    border-radius: 12px;
    background: color-mix(in srgb, var(--text) 3%, var(--glass-bg-elevated));
    box-shadow: inset 0 0 0 1px var(--contour-edge);
  }
  .tab-strip button.notify { min-block-size: 40px; }
  .tab-strip button:hover:not(:disabled):not([aria-disabled="true"]) {
    background: color-mix(in srgb, var(--text) 7%, var(--glass-bg-elevated));
  }
  .tab-strip button.on {
    background: color-mix(in srgb, var(--accent) 12%, var(--glass-bg-elevated));
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 50%, var(--contour-edge));
  }
  button :global(.ox-icon) { flex: none; color: var(--tone); }
  .tab-strip button :global(.ox-icon) {
    width: min(var(--list-icon), clamp(18px, calc(var(--fs-sm) * .9), 24px));
    height: min(var(--list-icon), clamp(18px, calc(var(--fs-sm) * .9), 24px));
    justify-self: center;
    grid-area: icon;
  }
  .tab-strip .section-name { grid-area: label; }
  /* The whole tile is the switch. Its compact state label is not a second
     control, uses the same value slot as counts, and keeps its width on update. */
  .notification-state {
    grid-area: value;
    justify-self: end;
    display: grid;
    place-items: center;
    min-inline-size: 4.3em;
    min-block-size: 1.65em;
    padding: 2px 6px;
    box-sizing: border-box;
    border-radius: 6px;
    border: 1px solid var(--contour-edge);
    color: var(--text-dim);
    font-size: var(--fs-xs);
    font-weight: 550;
    line-height: 1.15;
    white-space: nowrap;
    pointer-events: none;
    text-align: center;
  }
  .notify[aria-checked="true"]:not([aria-busy="true"]) .notification-state {
    color: var(--text);
    background-color: color-mix(in srgb, var(--accent) 10%, transparent);
    border-color: color-mix(in srgb, var(--accent) 24%, var(--contour-edge));
  }
  .notify[aria-busy="true"] .notification-state {
    border-style: dashed;
  }
  .section-name { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
  .count {
    justify-self: end;
    grid-area: value;
    color: var(--text-dim);
    font-size: .94em;
    font-variant-numeric: tabular-nums;
    font-weight: 550;
    white-space: nowrap;
    text-align: end;
  }
  @media (pointer: coarse) {
    .library button, .library .tab-strip button.notify { min-block-size: max(44px, var(--hit-touch, 44px)); }
  }
  /* Compact tiles keep a complete label on the second line, rather than
     squeezing the switch or a counter into the middle of a word. */
  @container nav (width >= 268px) and (width >= 20em) {
    .tab-strip.multiple { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .tab-strip.multiple button {
      grid-template-columns: minmax(0, 1fr) max-content;
      grid-template-areas: "icon value" "label label";
      grid-template-rows: minmax(22px, auto) minmax(0, 1fr);
      min-block-size: 54px;
      padding: 6px 9px;
      row-gap: 3px;
      align-items: start;
    }
    .tab-strip button :global(.ox-icon) { justify-self: start; align-self: center; }
    .tab-strip .count, .notification-state { align-self: center; }
    .tab-strip.multiple .notification-setting .notify,
    .tab-strip.multiple.tabs-odd .tabs > button:last-child,
    .tab-strip.multiple.odd:not(:has(.notification-setting)) .tabs > button:last-child {
      grid-column: 1 / -1;
      grid-template-columns: var(--list-icon) minmax(0, 1fr) max-content;
      grid-template-areas: "icon label value";
      grid-template-rows: auto;
      align-items: center;
      min-block-size: 42px;
      padding: 7px var(--list-inset);
      row-gap: 0;
    }
    .tab-strip.multiple .notification-setting .notify :global(.ox-icon),
    .tab-strip.multiple.tabs-odd .tabs > button:last-child :global(.ox-icon),
    .tab-strip.multiple.odd:not(:has(.notification-setting)) .tabs > button:last-child :global(.ox-icon) {
      justify-self: center;
    }
  }
  /* On genuinely roomy tiles, use their width instead of wasting a row. */
  @container nav (width >= 34em) {
    .tab-strip.multiple button {
      grid-template-columns: var(--list-icon) minmax(0, 1fr) max-content;
      grid-template-areas: "icon label value";
      grid-template-rows: auto;
      align-items: center;
      min-block-size: 42px;
      padding: 7px 10px;
      row-gap: 0;
    }
    .tab-strip button :global(.ox-icon) { justify-self: center; }
  }
  /* The single-column attachment rail is small but still an entire button. */
  @container nav (width < 200px) {
    .tab-strip button { --list-inset: 4px; --list-gap: 5px; --list-icon: 18px; }
  }
  @container nav (width < 200px) and (width < 13em) {
    .tab-strip button.notify {
      grid-template-columns: minmax(0, 1fr) max-content;
      grid-template-areas: "icon value" "label label";
      row-gap: 3px;
      min-block-size: 54px;
    }
    .tab-strip button.notify :global(.ox-icon) { justify-self: start; }
  }
  @container nav (width >= 200px) and (width < 20em) {
    .tab-strip button { --list-inset: 8px; --list-gap: 7px; }
  }
  /* Larger text may not fit label and state side by side. Keep the whole
     label intact and move the compact state to the right of a second line. */
  @container nav (width >= 200px) and (width < 16.5em) {
    .tab-strip button.notify {
      grid-template-columns: var(--list-icon) minmax(0, 1fr);
      grid-template-areas: "icon label" ". value";
      row-gap: 3px;
    }
  }
  [data-kind="media"] { --tone: var(--cat-blue-fg); --tint: var(--cat-blue-bg); }
  [data-kind="file"] { --tone: var(--cat-emerald-fg); --tint: var(--cat-emerald-bg); }
  [data-kind="link"] { --tone: var(--cat-violet-fg); --tint: var(--cat-violet-bg); }
  [data-kind="voice"] { --tone: var(--cat-amber-fg); --tint: var(--cat-amber-bg); }
  [data-kind="audio"] { --tone: var(--cat-rose-fg); --tint: var(--cat-rose-bg); }
  :global(:root[data-icon-tint="mono"]) button { --tone: var(--text); --tint: var(--bg-input); }
  button:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--bg-hover); }
  button.on { background: color-mix(in srgb, var(--accent) 10%, var(--bg-raised)); font-weight: 650; }
  button::before {
    content: "";
    position: absolute;
    inset: 26% auto 26% 0;
    width: 3px;
    background: var(--accent);
    border-radius: 3px;
    opacity: 0;
    transform: scaleY(.4);
    transform-origin: center;
  }
  button.on::before { opacity: 1; transform: scaleY(1); }
  button.on .count { color: var(--text); }
  button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
  @media (forced-colors: active) {
    .tab-strip button { border: 1px solid ButtonText; }
    .library button.on { outline: 1px solid Highlight; outline-offset: -1px; }
    .library button:focus-visible { outline: 2px dashed ButtonText; outline-offset: -3px; }
    .notification-state,
    .notify[aria-checked="true"]:not([aria-busy="true"]) .notification-state {
      forced-color-adjust: none;
      color: ButtonText;
      background: ButtonFace;
      border-color: ButtonText;
    }
    .notify[aria-checked="true"]:not([aria-busy="true"]) .notification-state {
      color: HighlightText;
      background: Highlight;
      border-color: Highlight;
    }
  }
  @media (prefers-reduced-transparency: reduce) {
    .sections, .tab-strip button { background: var(--bg-raised); }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button {
      transition: background-color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), color calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), scale var(--dur-press) ease-out;
    }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button:not(:disabled):not([aria-disabled="true"]):active { scale: var(--press-scale-lg, 1); }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) button::before {
      transition: opacity calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui), transform calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui);
    }
  }
</style>
