<script lang="ts">
  import { onMount, tick } from "svelte";
  import { accountJobIsCurrent, api, describeError, dialogTitle, startAccountJob, type AccountInfo, type Dialog } from "./ipc";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import ForumSidebar from "./ForumSidebar.svelte";
  import { forumApi, isPossibleForum, mergeForumTopics, type ForumCursor, type ForumTopic } from "./forum";

  let {
    dialogs,
    accounts = [],
    activeSlot = "",
    initialDropAuthor = false,
    onpick,
    onclose,
  }: {
    dialogs: Dialog[];
    accounts?: AccountInfo[];
    activeSlot?: string;
    initialDropAuthor?: boolean;
    // dropAuthor rides along so the picker owns the "without author" choice;
    // dropCaption strips media captions when forwarding inside the same account.
    // targetSlot is present when forwarding to another logged-in account.
    onpick: (dialog: Dialog, dropAuthor: boolean, targetSlot?: string, topicId?: number, dropCaption?: boolean) => void;
    onclose: () => void;
  } = $props();

  const LIMIT = 100;
  const RECENT_KEY_PREFIX = "project_alpha.recentForwards.v1:";
  const RECENT_MAX = 15;

  function loadRecentForwardIds(slotKey: string): number[] {
    try {
      const raw = localStorage.getItem(`${RECENT_KEY_PREFIX}${slotKey || "default"}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed)
        ? parsed.filter((x): x is number => typeof x === "number" && Number.isFinite(x))
        : [];
    } catch {
      return [];
    }
  }

  function recordRecentForward(slotKey: string, peerId: number): number[] {
    const next = [peerId, ...loadRecentForwardIds(slotKey).filter((id) => id !== peerId)].slice(
      0,
      RECENT_MAX,
    );
    try {
      localStorage.setItem(`${RECENT_KEY_PREFIX}${slotKey || "default"}`, JSON.stringify(next));
    } catch {
      // Ignore quota errors.
    }
    return next;
  }

  let tab = $state<"all" | "recent">("all");
  // svelte-ignore state_referenced_locally
  let recentIds = $state<number[]>(loadRecentForwardIds(activeSlot));
  let query = $state("");
  let input = $state<HTMLInputElement>();
  let box = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  // Telegram's drop_author / drop_media_captions flags.
  // svelte-ignore state_referenced_locally
  let dropAuthor = $state(initialDropAuthor);
  let dropCaption = $state(false);
  // svelte-ignore state_referenced_locally
  let selectedSlot = $state(activeSlot);
  let foreignDialogs = $state<Dialog[] | null>(null);
  let loadingForeign = $state(false);
  let foreignLoadSeq = 0;
  let topicSeq = 0;
  let forumDestination = $state.raw<{ dialog: Dialog; topics: ForumTopic[]; next: ForumCursor | null; loading: boolean; error: string } | null>(null);

  const signedInAccounts = $derived(
    activeSlot ? accounts.filter((a) => Boolean(a.slot) && a.userId > 0) : [],
  );
  const isCrossAccount = $derived(Boolean(activeSlot && selectedSlot && selectedSlot !== activeSlot));
  const activeDialogs = $derived(isCrossAccount ? (foreignDialogs ?? []) : dialogs);

  // svelte-ignore state_referenced_locally
  let prevActiveSlot = activeSlot;
  $effect(() => {
    const selectedStillValid =
      !selectedSlot ||
      selectedSlot === activeSlot ||
      accounts.some((a) => a.slot === selectedSlot && a.userId > 0);
    if (activeSlot !== prevActiveSlot || !selectedStillValid) {
      prevActiveSlot = activeSlot;
      foreignLoadSeq += 1;
      topicSeq += 1;
      forumDestination = null;
      selectedSlot = activeSlot;
      dropCaption = false;
      recentIds = loadRecentForwardIds(activeSlot);
      foreignDialogs = null;
      loadingForeign = false;
    }
  });

  async function selectTargetAccount(slot: string) {
    topicSeq += 1;
    forumDestination = null;
    dropCaption = false;
    const seq = ++foreignLoadSeq;
    selectedSlot = slot;
    recentIds = loadRecentForwardIds(slot || activeSlot);
    if (!slot || slot === activeSlot) {
      foreignDialogs = null;
      loadingForeign = false;
      return;
    }
    loadingForeign = true;
    foreignDialogs = [];
    try {
      let list = await api.cachedDialogs(slot, 0, 2000);
      if (seq !== foreignLoadSeq) return;
      if (list.length === 0) {
        const page = await api.loadDialogs(true, slot);
        if (seq !== foreignLoadSeq) return;
        list = page.dialogs;
      }
      foreignDialogs = list;
    } catch {
      if (seq === foreignLoadSeq) foreignDialogs = [];
    } finally {
      if (seq === foreignLoadSeq) loadingForeign = false;
    }
  }

  function finishPick(dialog: Dialog, topicId?: number) {
    recentIds = recordRecentForward(selectedSlot || activeSlot, dialog.id);
    if (!isCrossAccount && dropCaption) {
      onpick(dialog, dropAuthor, undefined, topicId, true);
    } else {
      onpick(dialog, isCrossAccount || dropAuthor, isCrossAccount ? selectedSlot : undefined, topicId);
    }
  }

  function pickDialog(dialog: Dialog) {
    if (!isPossibleForum(dialog)) {
      finishPick(dialog);
      return;
    }
    forumDestination = { dialog, topics: [], next: null, loading: false, error: "" };
    void loadDestinationTopics();
    void tick().then(() => box?.querySelector<HTMLButtonElement>(".destination-topics button")?.focus());
  }

  function backToDialogs() {
    topicSeq += 1;
    forumDestination = null;
    void tick().then(() => input?.focus());
  }

  async function loadDestinationTopics() {
    const state = forumDestination;
    if (!state || state.loading) return;
    const seq = ++topicSeq;
    const slot = selectedSlot || activeSlot;
    const job = startAccountJob(activeSlot);
    const live = () => seq === topicSeq && slot === (selectedSlot || activeSlot) && accountJobIsCurrent(job);
    forumDestination = { ...state, loading: true, error: "" };
    try {
      const page = await forumApi.topics(slot, state.dialog.id, state.next);
      if (!live()) return;
      if (!page && state.next === null) {
        finishPick(state.dialog);
        return;
      }
      if (!page) {
        forumDestination = { ...state, loading: false, error: "Темы группы недоступны" };
        return;
      }
      forumDestination = { ...state, topics: mergeForumTopics(state.topics, page.topics, page.deletedIds), next: page.next, loading: false, error: "" };
    } catch (error) {
      if (live()) forumDestination = { ...state, loading: false, error: describeError(error) };
    }
  }

  $effect(() => {
    recentIds = loadRecentForwardIds(selectedSlot || activeSlot);
  });

  const recentDialogs = $derived.by(() => {
    const byId = new Map(activeDialogs.map((d) => [d.id, d]));
    return recentIds.map((id) => byId.get(id)).filter((d): d is Dialog => Boolean(d));
  });

  const shown = $derived.by(() => {
    const needle = query.trim().toLocaleLowerCase();
    const base = tab === "recent" ? recentDialogs : activeDialogs;
    const all = needle
      ? base.filter((dialog) => dialogTitle(dialog).toLocaleLowerCase().includes(needle))
      : base;
    return all.slice(0, LIMIT);
  });

  // Focus enters on open and returns to the invoking row on close, like Confirm.
  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input?.focus();
    return () => {
      foreignLoadSeq += 1;
      topicSeq += 1;
      if (invoker?.isConnected) invoker.focus();
    };
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ];
    if (items.length === 0) {
      event.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    const outside = active === box || !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  // Capture + stopImmediatePropagation, like Confirm: the recorder underneath
  // listens on the window bubble phase, and a plain stopPropagation there
  // would still let its Escape handler cancel the recording.
  function onkeydown(event: KeyboardEvent) {
    if (document.querySelector(".lock-overlay, .security-curtain")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (forumDestination) backToDialogs();
      else onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="picker">
  <button type="button" class="backdrop" tabindex="-1" aria-hidden="true" onclick={onclose}></button>
  <div
    class="box glass-panel-static"
    role="dialog"
    aria-modal="true"
    aria-label="Переслать"
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "forward-picker", minWidth: 340, minHeight: 320 }}
  >
    <header class="picker-head" data-window-drag>
      <h2>Переслать</h2>
      <button
        type="button"
        class="sheet-close-btn"
        aria-label="Закрыть"
        onclick={onclose}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    {#if forumDestination}
      <div class="destination-topics">
        <ForumSidebar
          title={dialogTitle(forumDestination.dialog)}
          slot={selectedSlot || activeSlot}
          topics={forumDestination.topics}
          loading={forumDestination.loading}
          hasMore={forumDestination.next !== null}
          error={forumDestination.error}
          showPreviews={false}
          sendTarget
          onback={backToDialogs}
          onnext={loadDestinationTopics}
          onselect={(topicId) => {
            if (topicId !== null && forumDestination) finishPick(forumDestination.dialog, topicId);
          }}
        />
      </div>
    {:else}
    {#if signedInAccounts.length > 1}
      <div class="acct-strip" role="group" aria-label="Аккаунт получателя">
        {#each signedInAccounts as acc (acc.slot)}
          <button
            type="button"
            class="acct-chip"
            class:on={selectedSlot === acc.slot}
            aria-pressed={selectedSlot === acc.slot}
            onclick={() => void selectTargetAccount(acc.slot)}
          >
            {acc.name || acc.username || acc.slot}
          </button>
        {/each}
      </div>
    {/if}
    <input
      bind:this={input}
      bind:value={query}
      type="search"
      placeholder="Поиск"
      aria-label="Поиск"
      spellcheck="false"
    />
    <div class="drop-options">
      <label class="drop-author">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={isCrossAccount ? true : dropAuthor}
          disabled={isCrossAccount || dropCaption}
          onchange={(e) => (dropAuthor = e.currentTarget.checked)}
        />
        <span class="os-switch compact" class:on={isCrossAccount ? true : dropAuthor} aria-hidden="true"></span>
        <span>Без автора{isCrossAccount ? " (копия на другой аккаунт)" : ""}</span>
      </label>
      {#if !isCrossAccount}
        <label class="drop-author">
          <input
            type="checkbox"
            class="sr-only-input"
            checked={dropCaption}
            onchange={(e) => {
              dropCaption = e.currentTarget.checked;
              if (dropCaption) dropAuthor = true;
            }}
          />
          <span class="os-switch compact" class:on={dropCaption} aria-hidden="true"></span>
          <span>Без подписи</span>
        </label>
      {/if}
    </div>
    <div class="acct-strip" role="group" aria-label="Раздел чатов для пересылки">
      <button
        type="button"
        aria-pressed={tab === "all"}
        class="acct-chip"
        class:on={tab === "all"}
        onclick={() => (tab = "all")}
      >
        Все чаты
      </button>
      <button
        type="button"
        aria-pressed={tab === "recent"}
        class="acct-chip"
        class:on={tab === "recent"}
        onclick={() => (tab = "recent")}
      >
        Недавние ({recentDialogs.length})
      </button>
    </div>
    <div class="list">
      {#if loadingForeign}
        <p class="empty">Загрузка чатов аккаунта…</p>
      {:else}
        {#each shown as dialog (dialog.id)}
          <button
            type="button"
            class="row"
            onclick={() => pickDialog(dialog)}
            use:squish={{ dragPull: true, scale: 0.94 }}
          >
            <Avatar
              peerId={dialog.id}
              photoId={dialog.photoId}
              title={dialogTitle(dialog)}
              saved={dialog.kind === "saved"}
              slot={isCrossAccount ? selectedSlot : activeSlot}
              size={36}
            />
            <span class="name">{dialogTitle(dialog)}</span>
          </button>
        {:else}
          <p class="empty">
            {tab === "recent" && !query.trim() ? "Нет недавних пересылок" : "Ничего не найдено"}
          </p>
        {/each}
      {/if}
    </div>
    {/if}
  </div>
</div>

<style>
  .picker {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
  }

  .backdrop {
    position: absolute;
    inset: 0;
    padding: 0;
    border: none;
    border-radius: 0;
    background: var(--scrim);
    cursor: default;
  }

  .box {
    position: relative;
    width: min(392px, 100%);
    max-height: min(520px, calc(100dvh - 32px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 20px 12px;
    border-radius: var(--radius-sheet, 22px);
    overflow: hidden;
  }

  .picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .destination-topics {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  input[type="search"] {
    flex: none;
    width: auto;
    min-width: 0;
    margin: 0;
    height: 36px;
    padding: 0 12px;
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
  }

  input[type="search"]:focus {
    border-color: var(--accent);
  }

  .drop-author {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    user-select: none;
    cursor: pointer;
  }

  .drop-author .os-switch {
    flex: none;
  }

  .list {
    flex: 1;
    min-height: 0;
    margin: 0 -10px;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .row {
    flex: none;
    width: 100%;
    min-width: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    content-visibility: auto;
    contain-intrinsic-size: auto 52px;
  }

  .row:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 7%) 0%, rgb(255 255 255 / 2%) 100%),
      color-mix(in srgb, var(--bg-hover) 76%, rgb(16 21 30 / 62%));
    border-color: rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) input[type="search"] {
    background: rgb(255 255 255 / 78%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) input[type="search"]:focus {
    border-color: var(--accent);
  }

  :global(:root[data-theme="light"]) .row:hover {
    background: rgb(15 23 42 / 5.5%);
    border-color: rgb(15 23 42 / 9%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 80%);
  }

  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .empty {
    margin: 0;
    padding: 20px 16px;
    text-align: center;
    color: var(--text-dim);
  }

  .acct-strip {
    flex: none;
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
  }

  .acct-chip {
    flex: none;
    border: 1px solid rgb(255 255 255 / 12%);
    background: color-mix(in srgb, var(--bg-input) 70%, transparent);
    color: var(--text-dim);
    border-radius: 999px;
    padding: 4px 10px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    max-width: 210px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .acct-chip:hover {
    color: var(--text);
    border-color: rgb(255 255 255 / 22%);
  }

  .acct-chip.on {
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    border-color: var(--accent);
    color: var(--text);
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .acct-chip {
    border-color: rgb(15 23 42 / 14%);
    background: rgb(15 23 42 / 5%);
  }

  .drop-options {
    display: flex;
    flex-wrap: wrap;
    gap: 10px 14px;
    align-items: center;
  }

  :global(:root[data-theme="light"]) .acct-chip:hover {
    background: rgb(15 23 42 / 9%);
    border-color: rgb(15 23 42 / 24%);
  }

  :global(:root[data-theme="light"]) .acct-chip.on {
    background: color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 80%));
    border-color: var(--accent);
    color: var(--text);
  }

  :global(:root[data-reduced-motion="true"]) .row,
  :global(:root[data-reduced-motion="true"]) .acct-chip {
    transition: none;
  }

  @media (prefers-reduced-motion: reduce) {
    .row,
    .acct-chip {
      transition: none;
    }
  }
</style>
