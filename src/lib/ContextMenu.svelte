<script lang="ts">
  import { tick } from "svelte";
  import Icon, { ICON_PATHS, type IconName } from "./Icon.svelte";
  import MessageSeenRow from "./MessageSeenRow.svelte";
  import { createPillSpring, liquidGlass } from "./liquidGlass";
  import { closeMenu, contextMenu, menuRows, nextMenuIndex, type MenuItem } from "./menu.svelte";
  import { rememberToastAnchor } from "./notify.svelte";
  import { overlayAboveDrawerOpen } from "./overlay";
  import { scrollStripWithWheel } from "./smoothScroll";

  const PRIORITY_OVERLAY = ".lock-overlay, .security-curtain, .hidden-pin-backdrop, .dlp-overlay, .dlp-box";

  function higherOverlayOpen(self?: HTMLElement | null): boolean {
    for (const el of document.querySelectorAll(PRIORITY_OVERLAY)) {
      if (!el.closest("[inert], [hidden]")) return true;
    }
    return Boolean(self?.isConnected && overlayAboveDrawerOpen(self));
  }

  const rows = $derived(menuRows(contextMenu.items, contextMenu.quickActions));
  let box = $state<HTMLDivElement>();
  let stripEl = $state<HTMLDivElement>();
  let stripOverflowing = $state(false);
  let scrollEl = $state<HTMLDivElement>();
  let hoverPillEl = $state<HTMLDivElement>();
  let hoverSpring: ReturnType<typeof createPillSpring> | null = null;
  let hoveredDanger = $state(false);
  let placed = $state(false);
  let left = $state(0);
  let top = $state(0);
  let menuOrigin = $state("0px 0px");
  /** Index of the focused actionable button, shared by menu items and emojis. */
  let active = $state(0);
  let morphedIndex = $state<number | null>(null);
  let chargingIndex = $state<number | null>(null);
  let chargeMs = $state(450);
  let pressedIndex = $state<number | null>(null);
  let expandedSubmenuIndex = $state<number | null>(null);
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  // On touch, WebView2 emits pointerleave after pointerup and before click.
  // Keep only the released gesture's decision, never the next tap's.
  let releasedHold: { index: number; pointerId: number } | null = null;

  function clearHoldMorph() {
    if (holdTimer !== null) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    chargingIndex = null;
    morphedIndex = null;
    pressedIndex = null;
  }

  function startHoldTimer(index: number, delayMs: number) {
    if (holdTimer !== null) clearTimeout(holdTimer);
    chargingIndex = index;
    chargeMs = delayMs;
    holdTimer = setTimeout(() => {
      holdTimer = null;
      chargingIndex = null;
      morphedIndex = index;
    }, delayMs);
  }

  // Measure the final size again after font, scale or content changes.
  $effect(() => {
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(positionMenu);
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    void expandedSubmenuIndex;
    positionMenu();
  });

  function positionMenu() {
    const { x, y, items, strip, quickActions, seenRow } = contextMenu;
    if (!box || (items.length === 0 && !strip && quickActions.length === 0 && !seenRow)) {
      placed = false;
      stripOverflowing = false;
      return;
    }
    const emojiCount = strip?.emojis.length ?? 0;
    if (stripEl && emojiCount > 0 && emojiCount <= 7) {
      const firstEmoji = stripEl.querySelector<HTMLElement>(".emoji");
      const glyphPx = firstEmoji ? parseFloat(getComputedStyle(firstEmoji).fontSize) || 19 : 19;
      const neededWidth = 16 + emojiCount * Math.max(30, Math.ceil(glyphPx * 1.5)) + Math.max(0, emojiCount - 1) * 2;
      const availWidth = stripEl.clientWidth || box.offsetWidth;
      stripOverflowing = availWidth > 0 && neededWidth > availWidth;
    } else {
      stripOverflowing = false;
    }
    const width = box.offsetWidth;
    const height = box.offsetHeight;
    left = Math.max(4, Math.min(x, window.innerWidth - width - 4));
    top = Math.max(4, Math.min(y, window.innerHeight - height - 4));
    // Pivot around the pointer even when only part of the menu would overflow.
    const pivotX = Math.min(width, Math.max(0, x - left));
    const pivotY = Math.min(height, Math.max(0, y - top));
    menuOrigin = `${pivotX}px ${pivotY}px`;
    placed = true;
    const focused =
      document.activeElement instanceof HTMLButtonElement && scrollEl?.contains(document.activeElement)
        ? document.activeElement
        : null;
    hoverSpring?.sync(focused);
  }

  $effect(() => {
    if (!scrollEl || !hoverPillEl) {
      hoverSpring?.destroy();
      hoverSpring = null;
      return;
    }
    const spring = createPillSpring(scrollEl, hoverPillEl, "y");
    hoverSpring = spring;
    return () => {
      spring.destroy();
      if (hoverSpring === spring) hoverSpring = null;
    };
  });

  function buttons(): HTMLButtonElement[] {
    return box ? Array.from(box.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")) : [];
  }

  function quickButtons(): HTMLButtonElement[] {
    return box ? Array.from(box.querySelectorAll<HTMLButtonElement>(".quick-bar button.quick-btn:not(:disabled)")) : [];
  }

  function stripButtons(): HTMLButtonElement[] {
    return box ? Array.from(box.querySelectorAll<HTMLButtonElement>(".strip button.emoji:not(:disabled)")) : [];
  }

  function focusButton(index: number) {
    const list = buttons();
    if (list.length === 0) return;
    const clamped = Math.max(0, Math.min(index, list.length - 1));
    active = clamped;
    for (let i = 0; i < list.length; i++) {
      list[i].tabIndex = i === clamped ? 0 : -1;
    }
    const target = list[clamped];
    if (target !== document.activeElement) clearHoldMorph();
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (scrollEl?.contains(target)) {
      hoveredDanger = target.classList.contains("danger");
      hoverSpring?.sync(target);
    } else {
      hoveredDanger = false;
      hoverSpring?.sync(null);
    }
  }

  function focusElement(target: HTMLButtonElement | null) {
    if (!target) return;
    const list = buttons();
    const idx = list.indexOf(target);
    if (idx >= 0) focusButton(idx);
  }

  function move(delta: number) {
    const list = buttons();
    if (list.length === 0) return;
    const curEl = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    const curIdx = curEl ? list.indexOf(curEl) : -1;
    const index = nextMenuIndex(curIdx >= 0 ? curIdx : active, delta, list.length);
    if (index >= 0) focusButton(index);
  }

  // Focus enters on open and returns to the invoking row on close. The effect
  // depends on the menu state only, not on `active` (which arrows change).
  let focusInvoker: HTMLElement | null = null;
  $effect(() => {
    const { items, strip, quickActions, seenRow } = contextMenu;
    const hasMenu = items.length > 0 || Boolean(strip) || quickActions.length > 0 || Boolean(seenRow);
    releasedHold = null;
    clearHoldMorph();
    expandedSubmenuIndex = null;
    const activeEl = document.activeElement;
    if (!hasMenu) {
      // Effect cleanup can still see the previous menu snapshot. Restore only
      // on the closed render, and don't steal focus from a new dialog or input.
      const target = focusInvoker;
      focusInvoker = null;
      if (target?.isConnected && (!activeEl || activeEl === document.body || box?.contains(activeEl)) &&
          !higherOverlayOpen()) {
        target.focus({ preventScroll: true });
      }
      return;
    }
    if (activeEl instanceof HTMLElement && activeEl !== document.body && !box?.contains(activeEl)) {
      focusInvoker = activeEl;
    }
    active = 0;
    void tick().then(() => {
      if (contextMenu.items !== items || contextMenu.strip !== strip || contextMenu.quickActions !== quickActions || contextMenu.seenRow !== seenRow) return;
      // Svelte may retain the same DOM nodes when a menu is replaced in place.
      if (scrollEl) scrollEl.scrollTop = 0;
      if (stripEl) stripEl.scrollLeft = 0;
      const list = buttons();
      for (let i = 0; i < list.length; i++) {
        list[i].tabIndex = i === 0 ? 0 : -1;
      }
      if (!higherOverlayOpen(box)) box?.focus({ preventScroll: true });
    });
    return clearHoldMorph;
  });

  // Up/down treat each horizontal band as a row. Tab still visits each button.
  function moveVertical(delta: number) {
    const current = document.activeElement;
    const list = buttons().filter(button => {
      const band = button.closest(".quick-bar, .strip");
      return !band || (band.contains(current) ? button === current : button === band.querySelector("button:not(:disabled)"));
    });
    const index = nextMenuIndex(list.findIndex(button => button === current), delta, list.length);
    if (index >= 0) focusElement(list[index]);
  }

  function expandSubmenu(index: number, enter: boolean) {
    expandedSubmenuIndex = index;
    const owner = contextMenu.items;
    void tick().then(() => {
      if (contextMenu.items !== owner || expandedSubmenuIndex !== index) return;
      const first = box?.querySelector<HTMLButtonElement>(`button[data-parent-idx="${index}"]:not(:disabled)`);
      if (first && enter && !higherOverlayOpen(box)) focusElement(first);
      else first?.parentElement?.scrollIntoView?.({ block: "nearest" });
    });
  }

  function collapseSubmenu() {
    const index = expandedSubmenuIndex;
    expandedSubmenuIndex = null;
    if (!higherOverlayOpen(box)) {
      focusElement(box?.querySelector<HTMLButtonElement>(`button[data-item-idx="${index}"]`) ?? null);
    }
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveVertical(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const right = event.key === "ArrowRight";
      const current = document.activeElement;
      event.preventDefault();
      if (!(current instanceof HTMLButtonElement)) {
        focusButton(0);
        return;
      }
      const band = current.classList.contains("quick-btn") ? quickButtons()
        : current.classList.contains("emoji") ? stripButtons() : null;
      if (band?.length) {
        focusElement(band[nextMenuIndex(band.indexOf(current), right ? 1 : -1, band.length)]);
        return;
      }
      if (current.dataset.parentIdx !== undefined) {
        if (!right) collapseSubmenu();
        return;
      }
      const index = Number(current.dataset.itemIdx);
      const item = rows[index];
      if (item?.submenu?.length) {
        if (right) expandSubmenu(index, true);
        else if (expandedSubmenuIndex === index) collapseSubmenu();
      } else if (item?.holdVariant) {
        clearHoldMorph();
        if (right) morphedIndex = index;
      }
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const list = buttons();
      if (list.length > 0) focusButton(event.key === "Home" ? 0 : list.length - 1);
    } else if (event.key === "Tab") {
      event.preventDefault();
      if (document.activeElement === box) {
        const list = buttons();
        if (list.length > 0) {
          focusButton(event.shiftKey ? list.length - 1 : 0);
        }
        return;
      }
      move(event.shiftKey ? -1 : 1);
    }
  }

  async function runSubmenuItem(sub: MenuItem, event?: MouseEvent) {
    if (sub.disabled) return;
    rememberToastAnchor(event?.clientX || contextMenu.x, event?.clientY || contextMenu.y);
    clearHoldMorph();
    closeMenu();
    await tick();
    sub.action();
  }

  async function run(item: MenuItem, index: number, event?: MouseEvent) {
    if (item.disabled) return;
    if (item.submenu?.length) {
      if (expandedSubmenuIndex === index) collapseSubmenu();
      else expandSubmenu(index, event?.detail === 0);
      return;
    }
    rememberToastAnchor(event?.clientX || contextMenu.x, event?.clientY || contextMenu.y);
    const released = releasedHold?.index === index && event?.detail !== 0 &&
      (!(event instanceof PointerEvent) || releasedHold.pointerId === event.pointerId);
    const useHold = (morphedIndex === index || released) && Boolean(item.holdVariant);
    const fn = useHold ? item.holdVariant!.action : item.action;
    clearHoldMorph();
    closeMenu();
    // Let the menu restore focus BEFORE the action
    // mounts a Confirm: otherwise the old invoker steals its initial focus.
    await tick();
    fn();
  }

  function clearHoverPill() {
    hoveredDanger = false;
    hoverSpring?.sync(null);
    if (pressedIndex === null) {
      clearHoldMorph();
    }
  }

  function hoverItem(item: MenuItem, index: number, target: HTMLElement) {
    if (item.disabled) {
      clearHoverPill();
      return;
    }
    hoveredDanger = Boolean(item.danger);
    hoverSpring?.sync(target);
    if (item.holdVariant && !item.holdVariant.pressOnly) {
      if (morphedIndex !== index) {
        morphedIndex = null;
        startHoldTimer(index, item.holdVariant.delayMs ?? 450);
      }
    } else if (pressedIndex === null) {
      clearHoldMorph();
    }
  }

  function hoverSubmenuItem(sub: MenuItem, target: HTMLElement) {
    if (sub.disabled) {
      clearHoverPill();
      return;
    }
    hoveredDanger = Boolean(sub.danger);
    hoverSpring?.sync(target);
    if (pressedIndex === null) clearHoldMorph();
  }

  function pointerDownItem(event: PointerEvent, item: MenuItem, index: number) {
    if (event.button !== 0 || item.disabled || !item.holdVariant) return;
    pressedIndex = index;
    if (morphedIndex !== index) {
      startHoldTimer(index, Math.min(340, item.holdVariant.delayMs ?? 450));
    }
  }

  function pointerUpItem(event: PointerEvent, index: number) {
    if (pressedIndex !== index) return;
    if (morphedIndex === index && event.pointerType === "touch") {
      releasedHold = { index, pointerId: event.pointerId };
    }
    pressedIndex = null;
    if (chargingIndex === index) clearHoldMorph();
  }

  function pointerLeaveItem(index: number) {
    if (pressedIndex === index) return;
    if (chargingIndex === index || morphedIndex === index) {
      clearHoldMorph();
    }
  }

  function pick(emoji: string) {
    const strip = contextMenu.strip;
    closeMenu();
    strip?.pick(emoji);
  }
</script>

<svelte:window
  onkeydowncapture={(event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (higherOverlayOpen(box)) return;
    if (contextMenu.items.length > 0 || contextMenu.strip || contextMenu.quickActions.length > 0 || contextMenu.seenRow) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (expandedSubmenuIndex !== null) collapseSubmenu();
      else closeMenu();
    }
  }}
  onpointerup={() => {
    if (pressedIndex !== null) clearHoldMorph();
  }}
  onpointercancel={() => {
    releasedHold = null;
    if (pressedIndex !== null) clearHoldMorph();
  }}
  onblur={closeMenu}
  onresize={closeMenu}
/>
<!-- `capture`: a USER scroll (wheel/touch) dismisses the menu. Not the `scroll`
     event: the chat writes scrollTop programmatically (windowing anchor, auto-pin,
     incoming messages), which fired `scroll` and instantly closed the menu. -->
<svelte:document
  onpointerdowncapture={(event) => {
    releasedHold = null;
    if (!box?.contains(event.target as Node)) closeMenu();
  }}
  onwheelcapture={(event) => !box?.contains(event.target as Node) && closeMenu()}
  ontouchmovecapture={(event) => !box?.contains(event.target as Node) && closeMenu()}
/>

{#if contextMenu.items.length > 0 || contextMenu.strip || contextMenu.quickActions.length > 0 || contextMenu.seenRow}
  <div
    class="menu glass-wrap"
    class:placed
    class:has-quick={contextMenu.quickActions.length > 0}
    role="menu"
    aria-label="Контекстное меню"
    tabindex="-1"
    bind:this={box}
    style:left="{left}px"
    style:top="{top}px"
    style:transform-origin={menuOrigin}
    onkeydown={handleKeydown}
    oncontextmenu={(e) => {
      if (contextMenu.onRepeatRmb?.(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }}
  >
    {#if contextMenu.seenRow}
      {@const seenRow = contextMenu.seenRow}
      {#key seenRow}
        <MessageSeenRow row={seenRow} onopen={() => void run({ label: "Прочитали", action: seenRow.action }, -100)} />
      {/key}
    {/if}
    {#if contextMenu.quickActions.length > 0}
      <div class="quick-bar glass-surface" use:liquidGlass={{ radius: 18, tier: "capsule", chromatic: true }}>
        {#each contextMenu.quickActions as qa, offset (qa.id)}
          {@const index = -1 - offset}
          {@const variant = morphedIndex === index ? qa.holdVariant : undefined}
          {@const icon = variant?.icon ?? qa.icon}
          {@const label = variant?.label ?? qa.label}
          <button
            type="button"
            role="menuitem"
            class="quick-btn"
            class:danger={qa.danger}
            class:morphed={Boolean(variant)}
            class:charging={chargingIndex === index}
            style:--charge-ms="{chargeMs}ms"
            title={label}
            aria-label={label}
            tabindex="-1"
            onpointerdown={(event) => pointerDownItem(event, qa, index)}
            onpointerup={(event) => pointerUpItem(event, index)}
            onpointerleave={() => pointerLeaveItem(index)}
            onclick={(event) => void run(qa, index, event)}
          >
            {#if icon in ICON_PATHS}
              <Icon name={icon as IconName} size={20} tone={qa.danger ? "danger" : "auto"} />
            {/if}
            <span class="quick-caption" aria-hidden="true">
              {variant ? (qa.id === "pin" ? "У себя" : "Без автора") : qa.id === "copy" ? "Копия" : label}
            </span>
            {#if chargingIndex === index || variant}
              <span class="morph-charge" class:done={Boolean(variant)} aria-hidden="true"></span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}
    {#if contextMenu.strip}
      <div
        class="strip glass-surface"
        class:scrollable={contextMenu.strip.emojis.length > 7 || stripOverflowing}
        bind:this={stripEl}
        onwheel={scrollStripWithWheel}
        use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
      >
        {#each contextMenu.strip.emojis as emoji (emoji)}
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={emoji === contextMenu.strip.active}
            class="emoji"
            class:on={emoji === contextMenu.strip.active}
            tabindex="-1"
            onclick={() => pick(emoji)}>{emoji}</button
          >
        {/each}
      </div>
    {/if}
    {#if rows.length > 0}
      <div class="menu-items glass-surface" use:liquidGlass={{ radius: 18, tier: "menu", chromatic: true }}>
        <div
          class="menu-items-scroll"
          role="none"
          bind:this={scrollEl}
          onpointerleave={clearHoverPill}
        >
          <div class="menu-hover-pill" class:danger={hoveredDanger} bind:this={hoverPillEl} aria-hidden="true"></div>
          {#each rows as item, index (item)}
            {@const isMorphed = Boolean(item.holdVariant) && morphedIndex === index}
            {@const isCharging = Boolean(item.holdVariant) && chargingIndex === index}
            {#if item.separator}
              <div class="sep" role="separator"></div>
            {/if}
            <button
              role="menuitem"
              type="button"
              aria-expanded={item.submenu?.length ? expandedSubmenuIndex === index : undefined}
              data-item-idx={index}
              class:danger={item.danger}
              class:has-hold={Boolean(item.holdVariant)}
              class:morphed={isMorphed}
              class:charging={isCharging}
              style:--charge-ms="{chargeMs}ms"
              disabled={item.disabled}
              tabindex="-1"
              aria-label={isMorphed && item.holdVariant ? item.holdVariant.label : item.label}
              onpointerenter={(event) => hoverItem(item, index, event.currentTarget)}
              onpointerdown={(event) => pointerDownItem(event, item, index)}
              onpointerup={(event) => pointerUpItem(event, index)}
              onpointerleave={() => pointerLeaveItem(index)}
              onclick={(event) => run(item, index, event)}
            >
              {#if item.holdVariant}
                {@const altIcon = item.holdVariant.icon ?? item.icon}
                <span class="ico hold-ico" class:swapped={altIcon !== item.icon} aria-hidden="true">
                  {#if altIcon === item.icon}
                    {#if item.icon && item.icon in ICON_PATHS}
                      <Icon name={item.icon as IconName} size={19} tone={item.danger ? "danger" : "auto"} />
                    {/if}
                  {:else}
                    <span class="ico-layer primary">
                      {#if item.icon && item.icon in ICON_PATHS}
                        <Icon name={item.icon as IconName} size={19} tone={item.danger ? "danger" : "auto"} />
                      {/if}
                    </span>
                    <span class="ico-layer alt">
                      {#if altIcon && altIcon in ICON_PATHS}
                        <Icon name={altIcon as IconName} size={19} />
                      {/if}
                    </span>
                  {/if}
                </span>
                <span class="menu-morph-stack">
                  <span class="morph-layer primary" aria-hidden={isMorphed}>
                    <span class="morph-label">{item.label}</span>
                  </span>
                  <span class="morph-layer alt" aria-hidden={!isMorphed}>
                    <span class="morph-label">{item.holdVariant.label}</span>
                  </span>
                </span>
                {#if isCharging || isMorphed}
                  <span class="morph-charge" class:done={isMorphed} aria-hidden="true"></span>
                {/if}
              {:else}
                <span class="ico" aria-hidden="true">
                  {#if item.icon && item.icon in ICON_PATHS}
                    <Icon name={item.icon as IconName} size={19} tone={item.danger ? "danger" : "auto"} />
                  {/if}
                </span>
                <span class="menu-label">{item.label}</span>
              {/if}
              {#if item.submenu?.length}
                <span class="shortcut">
                  <Icon name={expandedSubmenuIndex === index ? "chevron-down" : "chevron-right"} size={13} tone="solid" />
                </span>
              {:else if item.shortcut}
                <span class="shortcut">{item.shortcut}</span>
              {/if}
            </button>
            {#if item.submenu?.length && expandedSubmenuIndex === index}
              <div class="submenu-list" role="group">
                {#each item.submenu as sub, subIdx (sub.label + subIdx)}
                  <button
                    type="button"
                    role="menuitem"
                    class="submenu-row"
                    class:danger={sub.danger}
                    data-parent-idx={index}
                    tabindex="-1"
                    disabled={sub.disabled}
                    onpointerenter={(event) => hoverSubmenuItem(sub, event.currentTarget)}
                    onclick={(e) => runSubmenuItem(sub, e)}
                  >
                    <span class="menu-label">{sub.label}</span>
                  </button>
                {/each}
              </div>
            {/if}
          {/each}
        </div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .menu {
    position: fixed;
    z-index: var(--z-menu, 70);
    min-width: min(190px, calc(100vw - 16px));
    max-width: min(324px, calc(100vw - 16px));
    max-height: calc(100vh - 8px);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    padding: 4px;
    border-radius: 10px;
    background: var(--bg-raised);
    box-shadow: 0 6px 24px rgb(0 0 0 / 45%);
    visibility: hidden;
  }

  .menu:focus {
    outline: none;
  }

  .menu.placed {
    visibility: visible;
  }

  button {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 12px 6px 8px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  button:hover {
    background: var(--bg-hover);
  }

  button:disabled {
    opacity: 0.42;
    cursor: default;
  }

  button:disabled:hover {
    background: transparent;
  }

  .sep {
    height: 1px;
    margin: 4px 6px;
    background: rgb(255 255 255 / 9%);
  }

  :global(:root[data-theme="light"]) .sep {
    background: rgb(15 23 42 / 9%);
  }

  .shortcut {
    margin-left: auto;
    padding-left: 16px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .ico {
    flex: none;
    width: 18px;
    height: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
  }

  .danger,
  .danger .ico {
    color: var(--danger);
  }

  .strip {
    display: flex;
    gap: 2px;
    padding: 2px 2px 6px;
    margin-bottom: 4px;
    border-bottom: 1px solid var(--border);
  }

  .emoji {
    width: 100%;
    min-width: 34px;
    height: max(34px, 1.25em);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border-radius: 999px;
    font-size: clamp(16px, calc(19px * var(--text-scale, var(--scale, 1))), 32px);
    line-height: 1;
  }

  .emoji.on {
    background: var(--bg-hover);
  }

  /* Two-capsule Liquid Glass overlay (wrapper stays opacity: 1 for Chromium BackdropRoot). */
  .menu.glass-wrap {
    isolation: isolate;
    background: transparent;
    box-shadow: none;
    overflow: visible;
    padding: 0;
    gap: 8px;
    pointer-events: auto;
  }

  .menu.glass-wrap.has-quick {
    width: min(calc(346px * max(1, var(--ui-scale, 1))), calc(100vw - 16px));
    max-width: calc(100vw - 16px);
  }

  /* Keep one pivot for the stack. Parent opacity would break backdrop sampling. */
  .menu.glass-wrap.placed {
    animation: menu-pop calc(95ms * var(--anim-speed-scale, 1)) var(--ease-out-expo) backwards;
  }

  .strip.glass-surface {
    flex: none;
    pointer-events: auto;
    width: 100%;
    max-width: 100%;
    box-sizing: border-box;
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    align-items: center;
    gap: 2px;
    padding: 5px 8px;
    margin-bottom: 0;
    border: none;
    border-radius: 22px;
    background-color: var(--glass-bg-elevated);
    overflow: visible;
  }

  .strip.glass-surface:not(.scrollable) > .emoji {
    min-width: 0;
  }

  .strip.glass-surface.scrollable {
    display: flex;
    justify-content: flex-start;
    padding: 8px 8px 5px;
    overflow-x: auto;
    overflow-y: hidden;
    overscroll-behavior: contain;
    scrollbar-width: none;
  }

  .strip.glass-surface.scrollable::-webkit-scrollbar {
    display: none;
  }

  .strip.glass-surface.scrollable > .emoji {
    flex: 0 0 max(36px, 1.8em);
    width: max(36px, 1.8em);
  }

  .quick-bar.glass-surface {
    flex: none;
    pointer-events: auto;
    width: 100%;
    box-sizing: border-box;
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
    align-items: center;
    gap: 2px;
    padding: 4px 6px;
    container-type: inline-size;
    border-radius: 18px;
    background-color: var(--glass-bg-elevated);
  }

  .quick-btn {
    position: relative;
    min-width: 0;
    min-height: 46px;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 4px 1px;
    border-radius: 12px;
    transition: background-color var(--dur-ui, 155ms) ease, color var(--dur-ui, 155ms) ease;
  }

  .quick-caption {
    max-width: 100%;
    font-size: clamp(11px, calc(11px * var(--text-scale, 1)), 14px);
    font-weight: 500;
    line-height: 1.25;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  @container (max-width: 378px) {
    .quick-caption { font-size: clamp(11px, calc(11px * var(--text-scale, 1)), 12px); }
  }

  .quick-btn.morphed {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .menu-items-scroll > :is(button, .sep, .submenu-list) {
    flex-shrink: 0;
  }

  .menu-items-scroll button {
    min-height: 34px;
    line-height: 1.32;
  }

  @media (max-height: 550px) {
    .menu.glass-wrap { gap: 5px; }
    .menu-items-scroll button { min-height: 31px; padding-block: 5px; }
    .menu-items-scroll .sep { margin-block: 3px; }
  }

  .submenu-list {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 2px 4px 4px 20px;
  }

  .submenu-row {
    padding: 4px 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .submenu-row:hover {
    color: var(--text);
  }

  .submenu-row.danger,
  .submenu-row.danger:hover {
    color: var(--danger);
  }

  .menu-items.glass-surface {
    pointer-events: auto;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 0;
    border-radius: 18px;
    background-color: var(--glass-bg-elevated);
  }

  .menu-items-scroll {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    border-radius: inherit;
    display: flex;
    flex-direction: column;
    padding: 4px;
  }

  .menu-hover-pill {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 0;
    border-radius: 12px;
    background: color-mix(in srgb, var(--text) 11%, transparent);
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--contour-top) 45%, transparent);
    pointer-events: none;
    opacity: 0;
    transition: opacity 120ms ease, background-color 140ms ease;
  }

  .menu-hover-pill.danger {
    background: color-mix(in srgb, var(--danger) 15%, transparent);
  }

  :global(:root[data-theme="light"]) .menu-hover-pill {
    background: rgb(15 23 42 / 10%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 80%),
      0 1px 3px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .menu-hover-pill.danger {
    background: color-mix(in srgb, var(--danger) 12%, transparent);
  }

  button.has-hold {
    overflow: hidden;
  }

  .hold-ico {
    position: relative;
    transition:
      color calc(180ms * var(--anim-speed-scale, 1)) ease,
      transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  button.morphed .hold-ico {
    color: var(--accent);
  }

  .hold-ico.swapped .ico-layer {
    position: absolute;
    inset: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: opacity calc(200ms * var(--anim-speed-scale, 1)) ease;
  }

  .hold-ico.swapped .ico-layer.alt {
    opacity: 0;
    color: var(--accent);
  }

  button.morphed .hold-ico.swapped .ico-layer.primary {
    opacity: 0;
  }

  button.morphed .hold-ico.swapped .ico-layer.alt {
    opacity: 1;
  }

  .menu-morph-stack {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    align-items: center;
    overflow: hidden;
  }

  .morph-layer {
    grid-area: 1 / 1;
    display: flex;
    align-items: center;
    min-width: 0;
    transform-origin: left center;
    transition:
      opacity calc(220ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      transform calc(220ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .morph-layer.alt {
    opacity: 0;
    transform: translateY(4px);
    color: var(--accent);
    pointer-events: none;
  }

  button.morphed .morph-layer.primary {
    opacity: 0;
    transform: translateY(-4px);
    pointer-events: none;
  }

  button.morphed .morph-layer.alt {
    opacity: 1;
    transform: translateY(0);
    pointer-events: auto;
  }

  .morph-label,
  .menu-label {
    min-width: 0;
    max-width: 100%;
    overflow-wrap: anywhere;
    white-space: normal;
    unicode-bidi: isolate;
  }

  .morph-charge {
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 2px;
    height: 2px;
    border-radius: 999px;
    background: var(--accent);
    transform-origin: left center;
    animation: morph-charge-fill var(--charge-ms, 450ms) cubic-bezier(0.22, 1, 0.36, 1) forwards;
    pointer-events: none;
  }

  .morph-charge.done {
    opacity: 0.45;
    animation: none;
    transform: scaleX(1);
    transition: opacity calc(220ms * var(--anim-speed-scale, 1)) ease;
  }

  @keyframes morph-charge-fill {
    from {
      transform: scaleX(0);
      opacity: 0.65;
    }
    to {
      transform: scaleX(1);
      opacity: 0.95;
    }
  }

  .menu-items-scroll button {
    position: relative;
    z-index: 1;
  }

  .menu.glass-wrap button {
    border-radius: 12px;
  }

  .menu.glass-wrap button:hover {
    background: transparent;
  }

  .menu.glass-wrap .quick-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }

  .menu.glass-wrap .quick-btn.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--danger) 15%, transparent);
  }

  :global(:root[data-theme="light"]) .menu.glass-wrap .quick-btn:hover:not(:disabled) {
    background: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .menu.glass-wrap .quick-btn.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--danger) 13%, transparent);
  }

  .menu.glass-wrap button:disabled:hover {
    background: transparent;
  }

  .menu.glass-wrap .ico {
    /* Icon.svelte owns the glyph motion, including low-quality mode. */
    transition: color var(--dur-ui, 155ms) ease;
  }

  .menu.glass-wrap button:hover:not(:disabled):not(.danger) .ico,
  .menu.glass-wrap button:focus-visible:not(.danger) .ico {
    color: var(--accent);
  }

  .menu.glass-wrap .emoji {
    border-radius: 9999px;
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .menu.glass-wrap .emoji:hover {
    transform: scale(1.16);
  }

  .menu.glass-wrap .strip.glass-surface.scrollable .emoji:hover {
    transform: scale(1.14);
  }

  .menu.glass-wrap .emoji.on {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 42%, var(--contour-edge));
  }

  :global(:root[data-eco="true"]) .strip.glass-surface,
  :global(:root[data-hq="false"]) .strip.glass-surface,
  :global(:root[data-eco="true"]) .quick-bar.glass-surface,
  :global(:root[data-hq="false"]) .quick-bar.glass-surface,
  :global(:root[data-eco="true"]) .menu-items.glass-surface,
  :global(:root[data-hq="false"]) .menu-items.glass-surface {
    background: var(--bg-raised);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }

  @keyframes menu-pop {
    from {
      transform: scale(0.98);
    }
    to {
      transform: none;
    }
  }

  @media (forced-colors: active) {
    .menu.glass-wrap .glass-surface {
      background: Canvas;
      outline: 1px solid CanvasText;
      backdrop-filter: none;
    }
    .menu.glass-wrap button:is(:hover, :focus-visible):not(:disabled) {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
    .menu.glass-wrap .emoji.on {
      border: 2px solid ButtonText;
    }
  }

  @media (prefers-reduced-transparency: reduce) {
    .strip.glass-surface,
    .quick-bar.glass-surface,
    .menu-items.glass-surface {
      background: var(--bg-raised);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .menu.glass-wrap.placed {
    animation-duration: 0s;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .morph-charge {
    animation: none;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .menu.glass-wrap
    :is(button, .ico, .emoji, .ico-layer, .morph-layer, .morph-charge, .menu-hover-pill) {
    transition: none !important;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .menu.glass-wrap :is(.ico, .emoji) {
    transition: none !important;
    transform: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .menu.glass-wrap.placed {
      animation-duration: 0s;
    }
    .morph-charge {
      animation: none;
    }
    .menu.glass-wrap :is(button, .ico, .emoji, .ico-layer, .morph-layer, .morph-charge, .menu-hover-pill) {
      transition: none !important;
    }
    .menu.glass-wrap :is(.ico, .emoji) {
      transform: none !important;
    }
  }
</style>
