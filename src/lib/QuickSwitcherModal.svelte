<script lang="ts">
  import { onMount, tick } from "svelte";
  import { dialogTitle, type AccountInfo, type Dialog, type Folder } from "./ipc";
  import { createPillSpring, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import type { Theme } from "./theme";
  import Avatar from "./Avatar.svelte";
  import Icon, { type IconName } from "./Icon.svelte";

  type QuickSwitcherItem =
    | {
        key: string;
        section: "commands";
        label: string;
        subtitle?: string;
        icon: IconName;
        run: () => void;
      }
    | {
        key: string;
        section: "folders";
        label: string;
        subtitle?: string;
        icon: IconName;
        run: () => void;
      }
    | {
        key: string;
        section: "accounts";
        label: string;
        subtitle?: string;
        active: boolean;
        unread: number;
        icon: IconName;
        run: () => void;
      }
    | {
        key: string;
        section: "dialogs";
        label: string;
        subtitle?: string;
        dialog: Dialog;
        run: () => void;
      };

  let {
    dialogs,
    folders,
    accounts,
    activeSlot,
    theme,
    onclose,
    onopenchat,
    onselectfolder,
    onswitchaccount,
    onopensaved,
    onopensettings,
    onopencontacts,
    onopencleaner,
    ontoggletheme,
  }: {
    dialogs: Dialog[];
    folders: Folder[];
    accounts: AccountInfo[];
    activeSlot: string;
    theme: Theme;
    onclose: () => void;
    onopenchat: (peerId: number) => void;
    onselectfolder: (id: number | null) => void;
    onswitchaccount: (account: AccountInfo) => void;
    onopensaved: () => void;
    onopensettings: () => void;
    onopencontacts: () => void;
    onopencleaner: () => void;
    ontoggletheme: () => void;
  } = $props();

  const DIALOG_LIMIT = 30;
  const SECTION_TITLES: Record<QuickSwitcherItem["section"], string> = {
    dialogs: "Чаты",
    folders: "Папки",
    accounts: "Аккаунты",
    commands: "Команды",
  };

  let query = $state("");
  let activeIndex = $state(0);
  let inputEl = $state<HTMLInputElement>();
  let cardEl = $state<HTMLDivElement>();
  let listEl = $state<HTMLDivElement>();
  let pillEl = $state<HTMLSpanElement>();
  const itemEls: Array<HTMLButtonElement | undefined> = [];

  function regItem(node: HTMLButtonElement, index: number) {
    itemEls[index] = node;
    return {
      update(next: number) {
        if (next !== index) {
          if (itemEls[index] === node) itemEls[index] = undefined;
          index = next;
        }
        itemEls[index] = node;
      },
      destroy() {
        if (itemEls[index] === node) itemEls[index] = undefined;
      },
    };
  }

  let pillSpring: ReturnType<typeof createPillSpring> | null = null;
  let pillHasSynced = false;
  let invoker: HTMLElement | null = null;
  let navigated = false;

  /**
   * Scores how well `needle` (already lowercased & trimmed) matches `haystack`.
   * Returns -1 on mismatch, higher numbers for tighter matches (prefix > substring > fuzzy subsequence).
   */
  function fuzzyScore(haystack: string, needle: string): number {
    if (!needle) return 0;
    const text = haystack.toLocaleLowerCase();
    const idx = text.indexOf(needle);
    if (idx === 0) return 1000 - text.length * 0.01;
    if (idx > 0) return 700 - idx - text.length * 0.01;

    let ni = 0;
    let gaps = 0;
    let prev = -1;
    for (let ti = 0; ti < text.length && ni < needle.length; ti += 1) {
      if (text[ti] === needle[ni]) {
        if (prev >= 0 && ti - prev > 1) gaps += ti - prev - 1;
        prev = ti;
        ni += 1;
      }
    }
    if (ni < needle.length) return -1;
    return 300 - gaps;
  }

  function bestFieldScore(fields: Array<string | null | undefined>, needle: string): number {
    let best = -1;
    for (const field of fields) {
      if (!field) continue;
      const score = fuzzyScore(field, needle);
      if (score > best) best = score;
    }
    return best;
  }

  const commandItems = $derived<QuickSwitcherItem[]>([
    {
      key: "cmd:saved",
      section: "commands",
      label: "Избранное",
      subtitle: "Сохранённые сообщения",
      icon: "bookmark",
      run: () => runAction(onopensaved),
    },
    {
      key: "cmd:settings",
      section: "commands",
      label: "Настройки",
      subtitle: "Параметры приложения",
      icon: "settings",
      run: () => runAction(onopensettings),
    },
    {
      key: "cmd:contacts",
      section: "commands",
      label: "Контакты",
      subtitle: "Список контактов",
      icon: "users",
      run: () => runAction(onopencontacts),
    },
    {
      key: "cmd:cleaner",
      section: "commands",
      label: "Очистка сообщений",
      subtitle: "Удаление собственных сообщений",
      icon: "trash-chat",
      run: () => runAction(onopencleaner),
    },
    {
      key: "cmd:theme",
      section: "commands",
      label: "Переключить тему",
      subtitle: theme === "dark" ? "Включить светлую тему" : "Включить ночную тему",
      icon: theme === "dark" ? "sun" : "moon",
      run: () => runAction(ontoggletheme),
    },
  ]);

  const folderItems = $derived.by<QuickSwitcherItem[]>(() => [
    {
      key: "folder:all",
      section: "folders",
      label: "Все чаты",
      subtitle: "Папка",
      icon: "folder",
      run: () => runAction(() => onselectfolder(null)),
    },
    ...folders.map((folder) => ({
      key: `folder:${folder.id}`,
      section: "folders" as const,
      label: folder.title,
      subtitle: "Папка",
      icon: "folder" as const,
      run: () => runAction(() => onselectfolder(folder.id)),
    })),
  ]);

  const results = $derived.by<QuickSwitcherItem[]>(() => {
    const needle = query.trim().toLocaleLowerCase();

    const matchedDialogs: Array<{ score: number; item: QuickSwitcherItem }> = [];
    for (const dialog of dialogs) {
      const title = dialogTitle(dialog);
      const username = (dialog as Dialog & { username?: string | null }).username;
      const usernameHandle = username
        ? username.startsWith("@")
          ? username
          : `@${username}`
        : undefined;
      const score = needle
        ? bestFieldScore([title, usernameHandle, username, dialog.lastText], needle)
        : 0;
      if (score >= 0) {
        matchedDialogs.push({
          score,
          item: {
            key: `dialog:${dialog.id}`,
            section: "dialogs",
            label: title,
            subtitle: usernameHandle ?? (dialog.lastText || undefined),
            dialog,
            run: () => runAction(() => onopenchat(dialog.id)),
          },
        });
      }
      if (!needle && matchedDialogs.length >= DIALOG_LIMIT) break;
    }
    if (needle) {
      matchedDialogs.sort((a, b) => b.score - a.score);
    }
    const topDialogs = matchedDialogs.slice(0, DIALOG_LIMIT).map((entry) => entry.item);

    const matchedCommands = needle
      ? commandItems.filter(
          (item) => bestFieldScore([item.label, item.subtitle], needle) >= 0,
        )
      : commandItems;

    const matchedFolders = needle
      ? folderItems.filter((item) => bestFieldScore([item.label], needle) >= 0)
      : folderItems;

    const showAccounts = accounts.length > 1 || needle.length > 0;
    const matchedAccounts: QuickSwitcherItem[] = [];
    if (showAccounts) {
      for (const account of accounts) {
        const handle = account.username ? `@${account.username}` : undefined;
        const score = needle
          ? bestFieldScore([account.name, handle, account.slot], needle)
          : 0;
        if (score >= 0) {
          const isActive = account.slot === activeSlot;
          matchedAccounts.push({
            key: `account:${account.slot}`,
            section: "accounts",
            label: account.name,
            subtitle: isActive ? "Активный аккаунт" : handle ?? (account.online ? "В сети" : "Не в сети"),
            active: isActive,
            unread: account.unread,
            icon: "user",
            run: () => runAction(() => onswitchaccount(account)),
          });
        }
      }
    }

    return needle
      ? [...topDialogs, ...matchedFolders, ...matchedAccounts, ...matchedCommands]
      : [...matchedCommands, ...matchedFolders, ...matchedAccounts, ...topDialogs];
  });

  function runAction(fn: () => void) {
    navigated = true;
    fn();
  }

  function cancel() {
    navigated = false;
    onclose();
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputEl?.focus();
    return () => {
      if (!navigated && invoker?.isConnected) invoker.focus();
    };
  });

  $effect(() => {
    const container = listEl;
    const pill = pillEl;
    if (!container || !pill) {
      pillSpring = null;
      pillHasSynced = false;
      return;
    }
    const spring = createPillSpring(container, pill, "y");
    pillSpring = spring;
    pillHasSynced = false;
    return () => {
      spring.destroy();
      if (pillSpring === spring) pillSpring = null;
      pillHasSynced = false;
    };
  });

  $effect(() => {
    const count = results.length;
    if (count === 0) {
      activeIndex = 0;
      pillSpring?.sync(null);
      return;
    }
    if (activeIndex >= count) activeIndex = 0;
    const idx = activeIndex;
    void tick().then(() => {
      const target = itemEls[idx] ?? null;
      if (!target) {
        pillSpring?.sync(null);
        return;
      }
      pillSpring?.sync(target, !pillHasSynced);
      pillHasSynced = true;
    });
  });

  $effect(() => {
    void query;
    activeIndex = 0;
  });

  function moveSelection(delta: -1 | 1) {
    if (results.length === 0) return;
    activeIndex = (activeIndex + delta + results.length) % results.length;
    const el = itemEls[activeIndex];
    el?.scrollIntoView?.({ block: "nearest" });
  }

  function trapTab(event: KeyboardEvent) {
    if (!cardEl) return;
    const focusables = [
      ...cardEl.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (focusables.length === 0) {
      event.preventDefault();
      cardEl.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const outside = !cardEl.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Enter") {
      const current = results[activeIndex];
      if (current) {
        event.preventDefault();
        current.run();
      }
      return;
    }
    if (event.key === "Tab") {
      trapTab(event);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="qs-overlay">
  <div class="qs-backdrop" onclick={cancel} role="presentation"></div>
  <div
    class="qs-card glass-panel modal"
    role="dialog"
    aria-modal="true"
    aria-label="Быстрый переход"
    tabindex="-1"
    bind:this={cardEl}
    use:floatingWindow={{ key: "quick-switcher", minWidth: 400, minHeight: 300 }}
  >
    <div class="qs-search" data-window-drag>
      <Icon name="search" size={18} class="qs-search-ico" />
      <input
        bind:this={inputEl}
        bind:value={query}
        type="search"
        placeholder="Чаты, папки, аккаунты или команды..."
        aria-label="Быстрый переход"
        spellcheck="false"
        autocomplete="off"
      />
      <kbd class="qs-hint">Esc</kbd>
    </div>

    <div class="qs-list" role="listbox" aria-label="Результаты" bind:this={listEl}>
      <span
        class="qs-active-pill glass-surface"
        class:visible={results.length > 0}
        bind:this={pillEl}
        aria-hidden="true"
      ></span>

      {#each results as item, i (item.key)}
        {#if i === 0 || results[i - 1].section !== item.section}
          <div class="qs-section">{SECTION_TITLES[item.section]}</div>
        {/if}
        <button
          type="button"
          class="qs-item"
          class:active={i === activeIndex}
          role="option"
          aria-selected={i === activeIndex}
          use:regItem={i}
          use:squish={{ dragPull: true, scale: 0.94 }}
          onpointerenter={() => (activeIndex = i)}
          onclick={item.run}
        >
          {#if item.section === "dialogs"}
            <Avatar
              peerId={item.dialog.id}
              photoId={item.dialog.photoId}
              title={item.label}
              saved={item.dialog.kind === "saved"}
              size={32}
              slot={activeSlot}
            />
          {:else}
            <span class="qs-icon-wrap">
              <Icon name={item.icon} size={16} />
            </span>
          {/if}

          <span class="qs-meta">
            <span class="qs-title">{item.label}</span>
            {#if item.subtitle}
              <span class="qs-sub">{item.subtitle}</span>
            {/if}
          </span>

          {#if item.section === "dialogs" && item.dialog.unread > 0}
            <span class="qs-unread" class:muted={item.dialog.muted}>
              {item.dialog.unread > 999 ? "999+" : item.dialog.unread}
            </span>
          {:else if item.section === "accounts"}
            {#if item.unread > 0}
              <span class="qs-unread">{item.unread > 999 ? "999+" : item.unread}</span>
            {/if}
            {#if item.active}
              <span class="qs-slot-badge">Текущий</span>
            {/if}
          {/if}
        </button>
      {:else}
        <p class="qs-empty">Ничего не найдено</p>
      {/each}
    </div>
  </div>
</div>

<style>
  .qs-overlay {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: min(12vh, 96px) 16px 24px;
  }

  .qs-backdrop {
    position: absolute;
    inset: 0;
    background: var(--scrim);
  }

  .qs-card {
    position: relative;
    z-index: var(--z-modal, 50);
    width: min(540px, 100%);
    max-height: min(520px, calc(100dvh - 48px));
    display: flex;
    flex-direction: column;
    border-radius: var(--radius-sheet, 22px);
    overflow: hidden;
    animation: qs-in 180ms var(--ease-out-expo) both;
  }

  @keyframes qs-in {
    from {
      opacity: 0;
      transform: translateY(-10px) scale(0.985);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .qs-search {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
  }

  .qs-search :global(.qs-search-ico) {
    color: var(--text-dim);
  }

  .qs-search input[type="search"] {
    flex: 1;
    min-width: 0;
    border: none;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 15px;
    outline: none;
  }

  .qs-search input[type="search"]::placeholder {
    color: var(--text-dim);
  }

  .qs-hint {
    flex: none;
    padding: 2px 7px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text-dim);
    font: inherit;
    font-size: 11px;
    line-height: 1.4;
  }

  .qs-list {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .qs-active-pill {
    position: absolute;
    left: 0;
    top: 0;
    border-radius: 12px;
    pointer-events: none;
    opacity: 0;
    transition: opacity 140ms ease;
    z-index: 0;
  }

  .qs-active-pill.visible {
    opacity: 1;
  }

  .qs-section {
    position: relative;
    z-index: 1;
    padding: 8px 10px 4px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--text-dim);
  }

  .qs-item {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: 12px;
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }

  .qs-item:hover {
    background: transparent;
  }

  .qs-icon-wrap {
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--bg-input);
    color: var(--text-dim);
  }

  .qs-item.active .qs-icon-wrap {
    color: var(--accent);
  }

  .qs-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .qs-title {
    font-size: 14px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .qs-sub {
    font-size: 12px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .qs-unread {
    flex: none;
    min-width: 20px;
    padding: 1px 7px;
    border-radius: 10px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 12px;
    font-weight: 600;
    text-align: center;
  }

  .qs-unread.muted {
    background: var(--bg-input);
    color: var(--text-dim);
  }

  .qs-slot-badge {
    flex: none;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--bg-input);
    color: var(--accent);
    font-size: 11px;
    font-weight: 600;
  }

  .qs-empty {
    margin: 24px 0;
    text-align: center;
    color: var(--text-dim);
    font-size: 13px;
  }

  @media (prefers-reduced-motion: reduce) {
    .qs-card {
      animation: none !important;
    }
  }
</style>
