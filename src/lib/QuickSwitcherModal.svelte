<script lang="ts">
  import { onMount, tick } from "svelte";
  import { dialogTitle, type AccountInfo, type Dialog, type Folder } from "./ipc";
  import { createPillSpring, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import { loadRecentChatIds, prioritizeRecentChats } from "./recentChats";
  import type { Theme } from "./theme";
  import Avatar from "./Avatar.svelte";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  import Icon, { type IconName } from "./Icon.svelte";

  type QuickSwitcherItem =
    | {
        key: string;
        section: "commands";
        label: string;
        subtitle?: string;
        keywords?: string[];
        icon: IconName;
        run: () => void;
      }
    | {
        key: string;
        section: "folders";
        label: string;
        subtitle?: string;
        keywords?: string[];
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
      }
    | {
        key: string;
        section: "settings";
        label: string;
        subtitle?: string;
        keywords?: string[];
        icon: IconName;
        run: () => void;
      };

  let {
    dialogs,
    folders,
    accounts,
    activeSlot,
    theme,
    spoilerChatIds = [],
    onclose,
    onopenchat,
    onselectfolder,
    onswitchaccount,
    onopensaved,
    onopensettings,
    onopencontacts,
    onopencleaner,
    ontoggletheme,
    onopenplugins,
    onopenfeed,
  }: {
    dialogs: Dialog[];
    folders: Folder[];
    accounts: AccountInfo[];
    activeSlot: string;
    theme: Theme;
    spoilerChatIds?: ReadonlySet<number> | readonly number[];
    onclose: () => void;
    onopenchat: (peerId: number) => void;
    onselectfolder: (id: number | null) => void;
    onswitchaccount: (account: AccountInfo) => void;
    onopensaved: () => void;
    onopensettings: (tab?: string) => void;
    onopencontacts: () => void;
    onopencleaner: () => void;
    ontoggletheme: () => void;
    onopenplugins?: () => void;
    onopenfeed?: () => void;
  } = $props();

  const spoilerSet = $derived(
    spoilerChatIds instanceof Set ? spoilerChatIds : new Set(spoilerChatIds ?? []),
  );

  const DIALOG_LIMIT = 30;
  type SwitcherDialog = Dialog & { username?: string | null };
  const SECTION_TITLES: Record<QuickSwitcherItem["section"], string> = {
    dialogs: "Чаты",
    folders: "Папки",
    accounts: "Аккаунты",
    commands: "Команды",
    settings: "Настройки",
  };

  const SETTINGS_CATALOG: Array<{
    id: string;
    tab: string;
    label: string;
    subtitle: string;
    keywords: string[];
    icon: IconName;
  }> = [
    {
      id: "ghost",
      tab: "privacy",
      label: "Режим невидимки и приватность аккаунтов",
      subtitle: "Приватность · просмотр, набор текста и статус в сети",
      keywords: ["ghost", "призрак", "невидимка", "прочтение", "anti-delete"],
      icon: "ghost",
    },
    {
      id: "hidden-pin",
      tab: "privacy",
      label: "Скрытые аккаунты и PIN",
      subtitle: "Приватность · быстрый доступ и маскировка аккаунтов",
      keywords: ["pin", "panic", "скрытые", "пароль", "безопасность"],
      icon: "shield",
    },
    {
      id: "network",
      tab: "memory",
      label: "Подключение и прокси",
      subtitle: "Сеть · прокси и диагностика подключения",
      keywords: ["proxy", "прокси", "ws", "doh", "dns", "mtproto", "webproxy", "inspector"],
      icon: "wrench",
    },
    {
      id: "translate",
      tab: "tools",
      label: "Перевод сообщений",
      subtitle: "Инструменты · переводчики и языковые модели",
      keywords: ["translate", "перевод", "llm", "openai", "gemini", "groq", "deepl"],
      icon: "sparkle",
    },
    {
      id: "voice-media",
      tab: "tools",
      label: "Голосовые и медиа",
      subtitle: "Инструменты · запись, шумоподавление и предпросмотр ссылок",
      keywords: ["voice", "голос", "opus", "шумоподавление", "ссылки", "стикер", "gif"],
      icon: "mic",
    },
    {
      id: "appearance",
      tab: "appearance",
      label: "Оформление, цвета и тема",
      subtitle: "Внешний вид и палитры",
      keywords: ["тема", "обои", "шрифт", "glass", "оформление"],
      icon: "sun",
    },
    {
      id: "interface",
      tab: "interface",
      label: "Интерфейс, папки и плотность списка",
      subtitle: "Папки, поиск, навигация",
      keywords: ["папки", "интерфейс", "список", "компактный"],
      icon: "layout",
    },
  ];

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
   * Scores a lowercased field against a lowercased, trimmed query.
   * Returns -1 on mismatch, higher numbers for tighter matches (exact > prefix > substring > fuzzy subsequence).
   */
  function fuzzyScore(text: string, needle: string): number {
    if (!needle) return 0;
    if (text === needle) return 1200;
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

  function previewMatchScore(text: string, needle: string): number {
    const raw = fuzzyScore(text, needle);
    if (raw < 0) return -1;
    // Preview-only matches stay discoverable but never outrank direct title/command matches.
    if (raw >= 700) return 450 + (raw - 700) * 0.1;
    return Math.min(200, raw * 0.5);
  }

  function bestFieldScore(fields: Array<string | null | undefined>, needle: string): number {
    let best = -1;
    for (const field of fields) {
      if (!field) continue;
      const score = fuzzyScore(field.toLocaleLowerCase(), needle);
      if (score > best) best = score;
    }
    return best;
  }

  function scoreLabelAndSecondary(
    label: string,
    secondary: Array<string | null | undefined>,
    needle: string,
  ): number {
    let best = fuzzyScore(label.toLocaleLowerCase(), needle);
    for (const field of secondary) {
      if (!field) continue;
      const raw = fuzzyScore(field.toLocaleLowerCase(), needle);
      if (raw < 0) continue;
      const weighted = raw === 1200 ? 1100 : raw * 0.85;
      if (weighted > best) best = weighted;
    }
    return best;
  }

  const commandItems = $derived<Array<Extract<QuickSwitcherItem, { section: "commands" }>>>([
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
      keywords: ["Параметры приложения"],
      icon: "settings",
      run: () => runAction(onopensettings),
    },
    {
      key: "cmd:contacts",
      section: "commands",
      label: "Контакты",
      keywords: ["Список контактов"],
      icon: "users",
      run: () => runAction(onopencontacts),
    },
    {
      key: "cmd:cleaner",
      section: "commands",
      label: "Очистка сообщений",
      keywords: ["Удаление собственных сообщений"],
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
    ...(onopenplugins
      ? [
          {
            key: "cmd:plugins",
            section: "commands" as const,
            label: "Плагины",
            subtitle: "Управление расширениями и песочницей",
            keywords: ["plugins", "расширения"],
            icon: "puzzle" as const,
            run: () => runAction(onopenplugins),
          },
        ]
      : []),
    ...(onopenfeed
      ? [
          {
            key: "cmd:feed",
            section: "commands" as const,
            label: "Лента каналов",
            subtitle: "Свежие посты из всех каналов",
            keywords: ["feed", "каналы", "лента"],
            icon: "layers" as const,
            run: () => runAction(onopenfeed),
          },
        ]
      : []),
  ]);

  const folderItems = $derived.by<Array<Extract<QuickSwitcherItem, { section: "folders" }>>>(() => [
    {
      key: "folder:all",
      section: "folders",
      label: "Все чаты",
      keywords: ["Папка"],
      icon: "folder",
      run: () => runAction(() => onselectfolder(null)),
    },
    ...folders.map((folder, index) => ({
      key: `folder:${folder.id}`,
      section: "folders" as const,
      label: masked ? `Папка ${index + 1}` : folder.title,
      keywords: ["Папка"],
      icon: "folder" as const,
      run: () => runAction(() => onselectfolder(folder.id)),
    })),
  ]);

  // Keep only normalized titles while typing. A cleared query releases them,
  // and message previews never become part of a second, long-lived index.
  const searching = $derived(Boolean(query.trim()));
  const searchTitles = $derived(searching ? dialogs.map(dialog => dialogTitle(dialog).toLocaleLowerCase()) : null);

  const results = $derived.by<QuickSwitcherItem[]>(() => {
    const needle = query.trim().toLocaleLowerCase();
    const titles = searchTitles;
    const spoilers = spoilerSet;
    const hideLabels = masked;
    const orderedDialogs = needle ? dialogs : prioritizeRecentChats(dialogs, loadRecentChatIds(activeSlot), DIALOG_LIMIT);
    const best: Array<{ score: number; dialog: SwitcherDialog; label?: string }> = [];
    for (let i = 0; i < orderedDialogs.length; i++) {
      const dialog: SwitcherDialog = orderedDialogs[i];
      let score = 0;
      if (titles) {
        score = fuzzyScore(titles[i], needle);
        const username = dialog.username?.toLocaleLowerCase();
        if (username) {
          score = Math.max(score, fuzzyScore(username, needle));
          // A leading @ cannot improve the plain username score for other queries.
          if (needle.startsWith("@") && !username.startsWith("@")) {
            score = Math.max(score, fuzzyScore("@" + username, needle));
          }
        }
        if (!spoilers.has(dialog.id) && dialog.lastText) {
          score = Math.max(score, previewMatchScore(dialog.lastText.toLocaleLowerCase(), needle));
        }
        if (score < 0) continue;
      }
      // Streamer aliases are assigned in match order, including off-page matches.
      const label = hideLabels ? mask.label(dialog.id) : undefined;
      // Insert after existing ties so earlier dialogs keep their place at the cutoff.
      if (best.length === DIALOG_LIMIT && score <= best[DIALOG_LIMIT - 1].score) continue;
      let pos = best.length;
      while (pos > 0 && best[pos - 1].score < score) pos--;
      best.splice(pos, 0, { score, dialog, label });
      if (best.length > DIALOG_LIMIT) best.pop();
    }
    const topDialogs = best.map<QuickSwitcherItem>(({ dialog, label }) => {
      const username = dialog.username;
      const usernameHandle = username
        ? username.startsWith("@")
          ? username
          : `@${username}`
        : undefined;
      return {
        key: `dialog:${dialog.id}`,
        section: "dialogs",
        label: label ?? dialogTitle(dialog),
        subtitle: hideLabels ? undefined : usernameHandle ?? (spoilers.has(dialog.id) ? "Скрытое сообщение" : dialog.lastText || undefined),
        dialog,
        run: () => runAction(() => onopenchat(dialog.id)),
      };
    });

    const rankedCommands = needle
      ? commandItems
          .map((item) => ({
            item,
            score: scoreLabelAndSecondary(item.label, [item.subtitle, ...(item.keywords ?? [])], needle),
          }))
          .filter((hit) => hit.score >= 0)
          .sort((a, b) => b.score - a.score)
      : commandItems.map((item) => ({ item, score: 0 }));
    const matchedCommands = rankedCommands.map((hit) => hit.item);

    const rankedFolders = needle
      ? folderItems
          .map((item) => ({
            item,
            score: scoreLabelAndSecondary(item.label, item.keywords ?? [], needle),
          }))
          .filter((hit) => hit.score >= 0)
          .sort((a, b) => b.score - a.score)
      : folderItems.map((item) => ({ item, score: 0 }));
    const matchedFolders = rankedFolders.map((hit) => hit.item);

    const showAccounts = accounts.length > 1 || needle.length > 0;
    const rankedAccounts: Array<{ item: QuickSwitcherItem; score: number }> = [];
    if (showAccounts) {
      for (const [index, account] of accounts.entries()) {
        const handle = account.username ? `@${account.username}` : undefined;
        const score = needle
          ? scoreLabelAndSecondary(account.name, [handle, account.slot], needle)
          : 0;
        if (score >= 0) {
          const isActive = account.slot === activeSlot;
          rankedAccounts.push({
            score,
            item: {
              key: `account:${account.slot}`,
              section: "accounts",
              label: masked ? `Аккаунт ${index + 1}` : account.name,
              subtitle: isActive ? "Активный аккаунт" : masked ? undefined : handle ?? (account.online ? "В сети" : "Не в сети"),
              active: isActive,
              unread: account.unread,
              icon: "user",
              run: () => runAction(() => onswitchaccount(account)),
            },
          });
        }
      }
      if (needle) rankedAccounts.sort((a, b) => b.score - a.score);
    }
    const matchedAccounts = rankedAccounts.map((hit) => hit.item);

    const rankedSettings = needle
      ? SETTINGS_CATALOG.map((entry) => ({
          entry,
          rawScore: bestFieldScore([entry.label, entry.subtitle, ...entry.keywords], needle),
          score: scoreLabelAndSecondary(entry.label, [entry.subtitle, ...entry.keywords], needle),
        }))
          .filter((hit) => hit.rawScore >= 500)
          .sort((a, b) => b.score - a.score)
          .map(({ entry, score }) => ({
            score,
            item: {
              key: `setting:${entry.id}`,
              section: "settings" as const,
              label: entry.label,
              subtitle: entry.subtitle,
              keywords: entry.keywords,
              icon: entry.icon,
              run: () => runAction(() => onopensettings(entry.tab)),
            } satisfies QuickSwitcherItem,
          }))
      : [];
    const matchedSettings = rankedSettings.map((hit) => hit.item);

    if (!needle) {
      return [...matchedCommands, ...matchedFolders, ...matchedAccounts, ...topDialogs];
    }

    const groups: Array<{ priority: number; topScore: number; items: QuickSwitcherItem[] }> = [
      { priority: 0, topScore: best[0]?.score ?? -Infinity, items: topDialogs },
      { priority: 1, topScore: rankedFolders[0]?.score ?? -Infinity, items: matchedFolders },
      { priority: 2, topScore: rankedAccounts[0]?.score ?? -Infinity, items: matchedAccounts },
      { priority: 3, topScore: rankedCommands[0]?.score ?? -Infinity, items: matchedCommands },
      { priority: 4, topScore: rankedSettings[0]?.score ?? -Infinity, items: matchedSettings },
    ].filter((group) => group.items.length > 0);
    groups.sort((a, b) => (b.topScore !== a.topScore ? b.topScore - a.topScore : a.priority - b.priority));
    return groups.flatMap((group) => group.items);
  });

  function runAction(fn: () => void) {
    navigated = true;
    fn();
  }

  function cancel() {
    navigated = false;
    onclose();
  }

  const uid = $props.id();
  const PRIORITY_OVERLAY_SELECTOR =
    ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!document.querySelector(PRIORITY_OVERLAY_SELECTOR)) {
      inputEl?.focus();
    }
    return () => {
      const active = document.activeElement;
      if (
        (!active || active === document.body || cardEl?.contains(active)) &&
        !navigated &&
        invoker?.isConnected &&
        !document.querySelector(PRIORITY_OVERLAY_SELECTOR)
      ) {
        invoker.focus();
      }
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
    let cancelled = false;
    void tick().then(() => {
      if (cancelled) return;
      const target = itemEls[idx] ?? null;
      if (!target) {
        pillSpring?.sync(null);
        return;
      }
      target.scrollIntoView?.({ block: "nearest" });
      pillSpring?.sync(target, !pillHasSynced);
      pillHasSynced = true;
    });
    return () => { cancelled = true; };
  });

  $effect(() => {
    void query;
    activeIndex = 0;
  });

  function moveSelection(delta: -1 | 1, focusItem = false) {
    if (results.length === 0) return;
    activeIndex = (activeIndex + delta + results.length) % results.length;
    if (focusItem) itemEls[activeIndex]?.focus({ preventScroll: true });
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
    const outside = active === cardEl || !cardEl.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (cardEl?.closest("[inert]")) return;
    if (document.querySelector(PRIORITY_OVERLAY_SELECTOR)) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const fromItem =
        event.target instanceof HTMLElement && event.target.closest(".qs-item") !== null;
      moveSelection(event.key === "ArrowDown" ? 1 : -1, fromItem);
      return;
    }
    if (event.key === "Enter" && event.target === inputEl && !event.isComposing) {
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
    class="qs-card glass-panel-static glass-sheet modal"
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
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls="{uid}-results"
        aria-activedescendant={results.length ? `${uid}-option-${activeIndex}` : undefined}
        placeholder="Чаты, папки, аккаунты или команды..."
        aria-label="Быстрый переход"
        spellcheck="false"
        autocomplete="off"
      />
      <kbd class="qs-hint">Esc</kbd>
    </div>

    <div class="qs-list" bind:this={listEl}>
      <div class="qs-options" id="{uid}-results" role="listbox" aria-label="Результаты">
        <span
          class="qs-active-pill"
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
            id="{uid}-option-{i}"
            class="qs-item"
            class:active={i === activeIndex}
            role="option"
            aria-selected={i === activeIndex}
            use:regItem={i}
            use:squish={{ dragPull: true, scale: 0.94 }}
            onpointerenter={() => {
              if (!listEl?.contains(document.activeElement)) activeIndex = i;
            }}
            onfocus={() => (activeIndex = i)}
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
        {/each}
      </div>
      {#if results.length === 0}
        <div class="qs-empty">
          <p role="status">{query.trim() ? `По запросу «${query.trim()}» ничего не найдено.` : "Ничего не найдено."}</p>
          {#if query.trim()}
            <button
              type="button"
              class="qs-clear"
              onclick={() => {
                query = "";
                inputEl?.focus();
              }}
            >Очистить поиск</button>
          {/if}
        </div>
      {/if}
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
    max-height: min(520px, calc(100dvh - min(12vh, 96px) - 40px));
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
    padding: 12px 16px;
    border-bottom: 1px solid rgb(255 255 255 / 9%);
  }

  .qs-search:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .qs-search :global(.qs-search-ico) {
    color: var(--text-dim);
  }

  .qs-search input[type="search"] {
    flex: 1;
    min-width: 0;
    border: none;
    background: transparent;
    box-shadow: none;
    color: var(--text);
    font: inherit;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
  }

  .qs-search input[type="search"]:focus {
    box-shadow: none;
  }

  .qs-search input[type="search"]:focus:not(:focus-visible),
  .qs-search input[type="search"]:focus-visible {
    outline: none;
  }

  .qs-search input[type="search"]::placeholder {
    color: var(--text-dim);
  }

  .qs-hint {
    flex: none;
    padding: 2px 6px;
    border-radius: 6px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font: inherit;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  .qs-list {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .qs-options {
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .qs-active-pill {
    position: absolute;
    left: 0;
    top: 0;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 14%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 8%) 0%, rgb(255 255 255 / 2%) 100%),
      rgb(var(--glass-rgb, 16 22 34) / var(--glass-surface-alpha, 0.30));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 18%),
      0 2px 8px rgb(0 0 0 / 18%);
    pointer-events: none;
    opacity: 0;
    transition: opacity 140ms ease;
    z-index: 0;
  }

  :global(:root[data-theme="light"]) .qs-active-pill {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 88%) 0%, rgb(255 255 255 / 66%) 100%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 95%),
      0 2px 8px rgb(15 23 42 / 8%);
  }

  .qs-active-pill.visible {
    opacity: 1;
  }

  .qs-section {
    position: relative;
    z-index: 1;
    flex: 0 0 auto;
    padding: 8px 8px 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .qs-item {
    position: relative;
    z-index: 1;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    padding: 8px;
    border: none;
    border-radius: var(--radius-control, 12px);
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
    border: 1px solid rgb(255 255 255 / 11%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .qs-item.active .qs-icon-wrap {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 12%) 0%, rgb(255 255 255 / 3%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(16 21 30 / 78%));
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(255 255 255 / 20%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
    color: var(--accent);
  }

  .qs-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .qs-title {
    max-width: 100%;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .qs-sub {
    max-width: 100%;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .qs-unread {
    flex: none;
    min-width: 20px;
    padding: 2px 6px;
    border-radius: var(--radius-pill, 9999px);
    background: var(--accent);
    background-image: linear-gradient(180deg, rgb(255 255 255 / 18%) 0%, rgb(255 255 255 / 0%) 55%, rgb(0 0 0 / 10%) 100%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 26%);
    color: var(--accent-text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    text-align: center;
  }

  .qs-unread.muted {
    background: rgb(255 255 255 / 10%);
    background-image: none;
    border: 1px solid rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text-dim);
  }

  .qs-slot-badge {
    flex: none;
    padding: 2px 8px;
    border-radius: var(--radius-pill, 9999px);
    border: 1px solid color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 18%));
    background:
      linear-gradient(180deg, rgb(255 255 255 / 10%) 0%, rgb(255 255 255 / 2%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(16 21 30 / 74%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 16%);
    color: var(--accent);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .qs-search {
    border-bottom-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .qs-hint,
  :global(:root[data-theme="light"]) .qs-icon-wrap {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .qs-item.active .qs-icon-wrap {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 48%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
  }

  :global(:root[data-theme="light"]) .qs-unread.muted {
    background: rgb(15 23 42 / 8%);
    border-color: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 75%);
  }

  :global(:root[data-theme="light"]) .qs-slot-badge {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 90%) 0%, rgb(255 255 255 / 65%) 100%),
      color-mix(in srgb, var(--accent) 15%, rgb(255 255 255 / 90%));
    border-color: color-mix(in srgb, var(--accent) 42%, rgb(15 23 42 / 14%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
  }

  .qs-empty {
    flex: 1;
    min-height: 96px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    margin: 0;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .qs-empty p {
    margin: 0;
  }

  .qs-clear {
    margin-top: 10px;
    min-height: var(--hit-touch, 44px);
    padding: 6px 10px;
    border: 1px solid var(--control-border);
    border-radius: var(--radius-control, 10px);
    color: var(--text);
    background: var(--bg-raised);
    font: inherit;
    cursor: pointer;
  }

  .qs-clear:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  :global(:root[data-reduced-motion="true"]) .qs-card {
    animation: none;
  }

  :global(:root[data-reduced-motion="true"]) .qs-active-pill,
  :global(:root[data-reduced-motion="true"]) .qs-icon-wrap {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .qs-card {
      animation: none !important;
    }
    .qs-active-pill,
    .qs-icon-wrap {
      transition: none;
    }
  }
</style>
