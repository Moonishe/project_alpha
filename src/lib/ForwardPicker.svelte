<script lang="ts">
  import { onMount, tick } from "svelte";
  import { accountJobIsCurrent, api, describeError, dialogTitle, startAccountJob, type AccountInfo, type Dialog } from "./ipc";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { squish } from "./liquidGlass";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { screenMask } from "./streamer";
  import { normalizeListQuery, normalizedDialogTitle } from "./listSearch";
  import { scrollStripWithWheel } from "./smoothScroll";
  import ForumSidebar from "./ForumSidebar.svelte";
  import { forumApi, isPossibleForum, mergeForumTopics, type ForumCursor, type ForumTopic } from "./forum";

  let {
    dialogs,
    accounts = [],
    activeSlot = "",
    initialDropAuthor = false,
    requireConfirmation = false,
    onpick,
    onclose,
  }: {
    dialogs: Dialog[];
    accounts?: AccountInfo[];
    activeSlot?: string;
    initialDropAuthor?: boolean;
    /** When true, selecting a destination asks for explicit confirmation before calling `onpick`. */
    requireConfirmation?: boolean;
    // dropAuthor rides along so the picker owns the "without author" choice;
    // dropCaption strips media captions when forwarding inside the same account.
    // targetSlot is present when forwarding to another logged-in account.
    onpick: (dialog: Dialog, dropAuthor: boolean, targetSlot?: string, topicId?: number, dropCaption?: boolean) => void | boolean | Promise<void | boolean>;
    onclose: () => void;
  } = $props();

  const mask = screenMask();
  const masked = $derived(mask.enabled());
  const LIMIT = 100;
  let limit = $state(LIMIT);
  let listEl = $state<HTMLDivElement>();
  let foreignError = $state("");
  let pickInFlight = $state(false);
  let pickError = $state("");
  const RECENT_KEY_PREFIX = "project_alpha.recentForwards.v1:";
  const RECENT_MAX = 15;

  function loadRecentForwardIds(slotKey: string): number[] {
    try {
      const raw = localStorage.getItem(`${RECENT_KEY_PREFIX}${slotKey || "default"}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed)
        ? [...new Set(parsed.filter((x): x is number => typeof x === "number" && Number.isSafeInteger(x)))].slice(0, RECENT_MAX)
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
  let foreignDialogs = $state.raw<Dialog[] | null>(null);
  let loadingForeign = $state(false);
  let foreignServerStarted = $state(false);
  let foreignServerDone = $state(false);
  let foreignLoadingMore = $state(false);
  let foreignMoreError = $state("");
  let foreignLoadSeq = 0;
  let topicSeq = 0;
  let forumDestination = $state.raw<{ dialog: Dialog; topics: ForumTopic[]; next: ForumCursor | null; loading: boolean; error: string } | null>(null);
  let pendingConfirm = $state.raw<{ dialog: Dialog; topicId?: number } | null>(null);
  let confirmBtnEl = $state<HTMLButtonElement>();

  function mergeForeignDialogs(existing: Dialog[], incoming: Dialog[]): { dialogs: Dialog[]; added: number } {
    if (incoming.length === 0) return { dialogs: existing, added: 0 };
    const next = existing.slice();
    const indexById = new Map<number, number>();
    for (let i = 0; i < next.length; i += 1) indexById.set(next[i].id, i);
    let added = 0;
    for (const dialog of incoming) {
      const idx = indexById.get(dialog.id);
      if (idx === undefined) {
        indexById.set(dialog.id, next.length);
        next.push(dialog);
        added += 1;
      } else {
        next[idx] = dialog;
      }
    }
    return { dialogs: next, added };
  }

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
      pendingConfirm = null;
      selectedSlot = activeSlot;
      query = "";
      tab = "all";
      foreignError = "";
      dropAuthor = initialDropAuthor;
      dropCaption = false;
      recentIds = loadRecentForwardIds(activeSlot);
      foreignDialogs = null;
      loadingForeign = false;
      foreignServerStarted = false;
      foreignServerDone = false;
      foreignLoadingMore = false;
      foreignMoreError = "";
    }
  });

  $effect(() => {
    if (!masked) return;
    // A non-forum result normally completes the selection automatically.
    // A hidden picker must never finish the previous user's selection.
    ++topicSeq;
    forumDestination = null;
    pendingConfirm = null;
  });

  async function selectTargetAccount(slot: string, retry = false) {
    if (masked || (!retry && slot === selectedSlot)) return;
    foreignError = "";
    if (!retry) {
      query = "";
      tab = "all";
    }
    topicSeq += 1;
    forumDestination = null;
    dropCaption = false;
    const seq = ++foreignLoadSeq;
    selectedSlot = slot;
    recentIds = loadRecentForwardIds(slot || activeSlot);
    foreignServerStarted = false;
    foreignServerDone = false;
    foreignLoadingMore = false;
    foreignMoreError = "";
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
        foreignServerStarted = true;
        foreignServerDone = Boolean(page.done);
        list = mergeForeignDialogs([], page.dialogs).dialogs;
      }
      foreignDialogs = list;
    } catch (err) {
      if (seq !== foreignLoadSeq) return;
      foreignDialogs = [];
      foreignError = err instanceof Error ? err.message : describeError(err);
    } finally {
      if (seq === foreignLoadSeq) loadingForeign = false;
    }
  }

  async function loadMoreForeignDialogs() {
    if (!isCrossAccount || masked || loadingForeign || foreignLoadingMore || foreignServerDone) return;
    const seq = foreignLoadSeq;
    const slot = selectedSlot;
    foreignLoadingMore = true;
    foreignMoreError = "";
    try {
      let current = foreignDialogs ?? [];
      let reset = !foreignServerStarted;
      let done = false;
      let totalAdded = 0;
      let fetches = 0;
      // If cached dialogs already contain page 1, advance up to 3 server pages so the user sees new chats or reaches done.
      while (fetches < 3 && !done) {
        const page = await api.loadDialogs(reset, slot);
        if (seq !== foreignLoadSeq || slot !== selectedSlot) return;
        fetches += 1;
        reset = false;
        foreignServerStarted = true;
        done = Boolean(page.done);
        const merged = mergeForeignDialogs(current, page.dialogs);
        current = merged.dialogs;
        totalAdded += merged.added;
        if (totalAdded > 0) break;
      }
      foreignDialogs = current;
      foreignServerDone = done;
    } catch (err) {
      if (seq !== foreignLoadSeq || slot !== selectedSlot) return;
      foreignMoreError = err instanceof Error ? err.message : describeError(err);
    } finally {
      if (seq === foreignLoadSeq && slot === selectedSlot) foreignLoadingMore = false;
    }
  }

  function finishPick(dialog: Dialog, topicId?: number) {
    if (masked || activeSlot !== prevActiveSlot || pickInFlight) return;
    if (requireConfirmation) {
      pendingConfirm = { dialog, topicId };
      void tick().then(() => confirmBtnEl?.focus());
      return;
    }
    commitPick(dialog, topicId);
  }

  async function commitPick(dialog: Dialog, topicId?: number) {
    if (masked || activeSlot !== prevActiveSlot || pickInFlight) return;
    pickInFlight = true;
    pickError = "";
    try {
      const succeeded = !isCrossAccount && dropCaption
        ? await onpick(dialog, dropAuthor, undefined, topicId, true)
        : await onpick(dialog, isCrossAccount || dropAuthor, isCrossAccount ? selectedSlot : undefined, topicId);
      if (succeeded === false) return;
      recentIds = recordRecentForward(selectedSlot || activeSlot, dialog.id);
      onclose();
    } catch {
      pickError = "Не удалось переслать. Повторите попытку.";
    } finally {
      pickInFlight = false;
    }
  }

  function cancelPendingConfirm() {
    if (pickInFlight) return;
    pendingConfirm = null;
    void tick().then(() => input?.focus());
  }

  function closePicker() {
    if (!pickInFlight) onclose();
  }

  function pickDialog(dialog: Dialog) {
    if (masked || forumDestination || pickInFlight) return;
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
    if (!state || state.loading || masked) return;
    const seq = ++topicSeq;
    const slot = selectedSlot || activeSlot;
    const job = startAccountJob(activeSlot);
    const live = () => !masked && seq === topicSeq && slot === (selectedSlot || activeSlot) && accountJobIsCurrent(job);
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

  const recentDialogs = $derived.by(() => {
    if (!recentIds.length) return [];
    const wanted = new Set(recentIds);
    const byId = new Map<number, Dialog>();
    for (const dialog of activeDialogs) {
      if (!wanted.has(dialog.id)) continue;
      byId.set(dialog.id, dialog);
      if (byId.size === wanted.size) break;
    }
    return recentIds.map((id) => byId.get(id)).filter((d): d is Dialog => Boolean(d));
  });

  const matching = $derived.by(() => {
    const needle = normalizeListQuery(query);
    const base = tab === "recent" ? recentDialogs : activeDialogs;
    return needle ? base.filter((dialog) => normalizedDialogTitle(dialog).includes(needle)) : base;
  });
  const shown = $derived(matching.slice(0, limit));
  const canLoadMoreForeign = $derived(
    isCrossAccount && !loadingForeign && !foreignError && !foreignServerDone && tab === "all",
  );

  $effect(() => {
    void query;
    void tab;
    void selectedSlot;
    limit = LIMIT;
    if (listEl) listEl.scrollTop = 0;
  });

  async function showMore() {
    const next = shown.length;
    limit += LIMIT;
    await tick();
    listEl?.querySelectorAll<HTMLButtonElement>(".row")[next]?.focus();
  }

  // Focus enters on open and returns to the invoking row on close, like Confirm.
  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (masked) box?.focus();
    else input?.focus();
    return () => {
      foreignLoadSeq += 1;
      topicSeq += 1;
      const active = document.activeElement;
      if ((!active || active === document.body || box?.contains(active)) && invoker?.isConnected) {
        invoker.focus();
      }
    };
  });

  // Capture + stopImmediatePropagation, like Confirm: the recorder underneath
  // listens on the window bubble phase, and a plain stopPropagation there
  // would still let its Escape handler cancel the recording.
  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      (event.key !== "Escape" && event.key !== "Tab") || box?.closest("[inert]") ||
      overlayAboveDrawerOpen(box?.parentElement)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pendingConfirm) cancelPendingConfirm();
      else if (forumDestination) backToDialogs();
      else closePicker();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="picker">
  <button type="button" class="backdrop" tabindex="-1" aria-hidden="true" disabled={pickInFlight} onclick={closePicker}></button>
  <div
    class="box glass-panel-static glass-sheet"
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
        disabled={pickInFlight}
        onclick={closePicker}
        use:squish={{ dragPull: true, scale: 0.94 }}
      >
        <Icon name="close" size={16} />
      </button>
    </header>
    {#if masked}
      <p class="empty" role="status">Получатели скрыты в режиме стримера</p>
    {:else if pendingConfirm}
      <div class="confirm-bar" role="region" aria-label="Подтверждение пересылки">
        <p class="confirm-copy">Переслать в «{dialogTitle(pendingConfirm.dialog)}»?</p>
        <div class="confirm-actions">
          <button
            type="button"
            class="primary"
            disabled={pickInFlight}
            bind:this={confirmBtnEl}
            onclick={() => {
              const target = pendingConfirm;
              if (target) commitPick(target.dialog, target.topicId);
            }}
          >{pickInFlight ? "Пересылка…" : "Подтвердить пересылку"}</button>
          <button
            type="button"
            class="ghost"
            disabled={pickInFlight}
            onclick={cancelPendingConfirm}
          >Изменить адресата</button>
        </div>
        {#if pickError}<p class="empty" role="alert">{pickError}</p>{/if}
      </div>
    {:else if forumDestination}
      <div class="destination-topics">
        <ForumSidebar
          peerId={forumDestination.dialog.id}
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
      <div class="acct-strip" onwheel={scrollStripWithWheel} role="group" aria-label="Аккаунт получателя">
        {#each signedInAccounts as acc (acc.slot)}
          <button
            type="button"
            class="acct-chip"
            class:on={selectedSlot === acc.slot}
            title={acc.name || acc.username || acc.slot}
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
    <div class="acct-strip" onwheel={scrollStripWithWheel} role="group" aria-label="Раздел чатов для пересылки">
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
    <div class="list" bind:this={listEl} aria-busy={loadingForeign}>
      {#if loadingForeign}
        <p class="empty" role="status">Загрузка чатов аккаунта…</p>
      {:else if foreignError}
        <p class="empty" role="alert">{foreignError}</p>
        <button class="ghost more" type="button" onclick={() => void selectTargetAccount(selectedSlot, true)}>Повторить</button>
      {:else}
        {#each shown as dialog (dialog.id)}
          <button
            type="button"
            class="row"
            title={dialogTitle(dialog)}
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
            {#if tab === "recent" && !query.trim()}
              Нет недавних пересылок
            {:else if canLoadMoreForeign}
              {query.trim() ? "Среди загруженных чатов ничего не найдено" : "Список загруженных чатов пуст"}
            {:else}
              Ничего не найдено
            {/if}
          </p>
        {/each}
        {#if matching.length > shown.length}
          <button type="button" class="ghost more" onclick={showMore}>Показать ещё</button>
        {:else if canLoadMoreForeign}
          {#if foreignMoreError}
            <p class="empty" role="alert">{foreignMoreError}</p>
          {/if}
          <p class="load-hint" role="status">
            Загружено чатов аккаунта: {activeDialogs.length}. Остальные чаты можно подгрузить с сервера.
          </p>
          <button
            type="button"
            class="ghost more"
            disabled={foreignLoadingMore}
            onclick={() => void loadMoreForeignDialogs()}
          >
            {foreignLoadingMore ? "Загрузка…" : foreignMoreError ? "Повторить загрузку" : "Загрузить ещё чаты"}
          </button>
        {/if}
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
    width: min(432px, 100%);
    max-height: min(640px, calc(100dvh - 32px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 20px 20px 12px;
    border-radius: var(--radius-sheet, 22px);
    overflow: hidden auto;
    overscroll-behavior: contain;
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
    min-height: max(36px, 1.6em);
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
    min-height: 56px;
    margin: 0 -10px;
    overflow-y: auto;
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
    transition: background var(--dur-ui) var(--ease-ui), border-color var(--dur-ui) var(--ease-ui), box-shadow var(--dur-ui) var(--ease-ui);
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

  .more { flex: none; align-self: center; }
  .load-hint {
    margin: 4px 0 2px;
    padding: 0 16px;
    text-align: center;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }
  .empty {
    overflow-wrap: anywhere;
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
    min-height: 32px;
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
    transition: background var(--dur-ui) var(--ease-ui), border-color var(--dur-ui) var(--ease-ui), color var(--dur-ui) var(--ease-ui);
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

  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) .destination-topics {
      animation: destination-in var(--dur-ui) var(--ease-ui);
    }
  }
  @keyframes destination-in {
    from { opacity: 0; transform: translateX(5px); }
    to { opacity: 1; transform: none; }
  }
  .row:focus-visible, .acct-chip:focus-visible { outline-offset: -3px; }
  :global(:root:is([data-eco="true"], [data-hq="false"], [data-reduced-motion="true"], [data-bg-idle="true"])) :is(.row, .acct-chip) {
    transition: none;
  }

  @media (max-width: 500px), (max-height: 540px) {
    .picker { padding: 8px; }
    .box { padding: 12px 14px; max-height: calc(100dvh - 16px); gap: 8px; }
    .drop-options { row-gap: 4px; }
  }
  .confirm-bar {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--contour-edge, var(--hairline));
    background: var(--bg-raised);
  }
  .confirm-copy {
    margin: 0;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    overflow-wrap: anywhere;
  }
  .confirm-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  @media (forced-colors: active) {
    .confirm-bar,
    .confirm-actions button {
      border: 1px solid CanvasText;
      background: Canvas;
      color: CanvasText;
    }
    .confirm-actions button.primary {
      border-color: Highlight;
      background: Highlight;
      color: HighlightText;
    }
    .confirm-actions button:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .row,
    .acct-chip {
      transition: none;
    }
  }
</style>
