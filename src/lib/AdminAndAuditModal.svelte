<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";

  export interface ChatPermissionsSnapshot {
    canViewAdmins: boolean;
    canViewAdminLog: boolean;
    canSendPolls: boolean;
    canPinMessages: boolean;
    canDeleteMessages: boolean;
    canBanUsers: boolean;
    isCreator: boolean;
    isAdmin: boolean;
  }

  export interface AdminMember {
    userId: number;
    name: string;
    username: string | null;
    rank: string | null;
    isCreator: boolean;
    canEdit: boolean;
    rights: string[];
  }

  export interface AdminMembersPage {
    items: AdminMember[];
    nextOffset: number | null;
    hasMore: boolean;
    totalCount: number;
  }

  export interface AdminLogEntry {
    id: number;
    date: number;
    actorId: number;
    actorName: string;
    actionKind: string;
    summary: string;
  }

  export interface AdminLogPage {
    entries: AdminLogEntry[];
    nextMaxId: number | null;
    hasMore: boolean;
  }

  type TabId = "admins" | "log" | "rights";

  const TAB_ORDER: readonly TabId[] = ["admins", "log", "rights"];
  const TAB_LABELS: Record<TabId, string> = {
    admins: "Администраторы",
    log: "Журнал",
    rights: "Опросы и права",
  };

  let {
    slot,
    peerId,
    chatTitle,
    loadPermissions,
    loadAdmins,
    loadAdminLog,
    oncreatepoll,
    onclose,
  }: {
    slot: string;
    peerId: number;
    chatTitle: string;
    loadPermissions: () => Promise<ChatPermissionsSnapshot>;
    loadAdmins: (offset?: number) => Promise<AdminMembersPage | AdminMember[]>;
    loadAdminLog: (query: string | null, maxId: number | null) => Promise<AdminLogPage>;
    oncreatepoll?: () => void;
    onclose: () => void;
  } = $props();

  let dialogEl = $state<HTMLElement>();
  let bodyEl = $state<HTMLElement>();
  let invoker: HTMLElement | null = null;

  let activeTab = $state<TabId>("admins");
  let canScrollTop = $state(false);
  let canScrollBottom = $state(false);

  let perms = $state<ChatPermissionsSnapshot | null>(null);
  let permsLoading = $state(false);
  let permsError = $state<string | null>(null);

  let admins = $state<AdminMember[]>([]);
  let adminsLoading = $state(false);
  let adminsLoadingMore = $state(false);
  let adminsLoaded = $state(false);
  let adminsError = $state<string | null>(null);
  let adminsMoreError = $state<string | null>(null);
  let adminsForbidden = $state(false);
  let adminsNextOffset = $state<number | null>(null);
  let adminsHasMore = $state(false);
  let adminsTotalCount = $state(0);

  let logEntries = $state<AdminLogEntry[]>([]);
  let logQuery = $state("");
  let logAppliedQuery = $state<string | null>(null);
  let logNextMaxId = $state<number | null>(null);
  let logHasMore = $state(false);
  let logLoading = $state(false);
  let logLoadingMore = $state(false);
  let logLoaded = $state(false);
  let logError = $state<string | null>(null);
  let logMoreError = $state<string | null>(null);
  let logForbidden = $state(false);

  let permsSeq = 0;
  let adminsSeq = 0;
  let logSeq = 0;
  let lastScope = "";
  let destroyed = false;

  function portalToBody(node: HTMLElement): { destroy: () => void } {
    if (typeof document === "undefined") return { destroy() {} };
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentNode === document.body) {
          document.body.removeChild(node);
        }
      },
    };
  }

  function restoreInvoker() {
    if (invoker?.isConnected) {
      invoker.focus({ preventScroll: true });
    }
    invoker = null;
  }

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    void tick().then(() => {
      if (dialogEl && !overlayAboveDrawerOpen(dialogEl)) {
        dialogEl.focus({ preventScroll: true });
      }
      syncScroll();
    });
  });

  onDestroy(() => {
    destroyed = true;
    permsSeq += 1;
    adminsSeq += 1;
    logSeq += 1;
    restoreInvoker();
  });

  function syncScroll() {
    const el = bodyEl;
    if (!el) {
      canScrollTop = false;
      canScrollBottom = false;
      return;
    }
    canScrollTop = el.scrollTop > 2;
    canScrollBottom = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
  }

  function isForbiddenError(err: unknown): boolean {
    if (err && typeof err === "object") {
      const code = "code" in err ? String(err.code ?? "") : "";
      const message = "message" in err ? String(err.message ?? "") : "";
      if (code === "FORBIDDEN" || /CHAT_ADMIN_REQUIRED|FORBIDDEN/i.test(message)) {
        return true;
      }
    }
    return err instanceof Error && /CHAT_ADMIN_REQUIRED|FORBIDDEN/i.test(err.message);
  }

  function formatError(err: unknown, fallback: string): string {
    if (err && typeof err === "object" && "message" in err && typeof err.message === "string" && err.message.trim()) {
      return err.message.trim();
    }
    return fallback;
  }

  function formatDate(unixSeconds: number): string {
    if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
    try {
      return new Date(unixSeconds * 1000).toLocaleString("ru-RU", {
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  function scopeKey(): string {
    return `${slot}:${peerId}`;
  }

  function unavailableTabHint(tab: TabId): string | undefined {
    if (!perms) return undefined;
    if (tab === "admins" && !perms.canViewAdmins) {
      return "Список администраторов доступен только в каналах и супергруппах";
    }
    if (tab === "log" && !perms.canViewAdminLog) {
      return perms.canViewAdmins
        ? "Журнал действий доступен только администраторам"
        : "Журнал действий доступен только в каналах и супергруппах";
    }
    return undefined;
  }

  function reconcileTab(snapshot: ChatPermissionsSnapshot) {
    const activeAllowed = activeTab === "rights"
      || (activeTab === "admins" && snapshot.canViewAdmins)
      || (activeTab === "log" && snapshot.canViewAdminLog);
    if (!activeAllowed) {
      activeTab = snapshot.canViewAdmins ? "admins" : snapshot.canViewAdminLog ? "log" : "rights";
    }
    if (activeTab === "admins" && snapshot.canViewAdmins && !adminsLoaded && !adminsLoading && !adminsForbidden) {
      void fetchAdmins();
    } else if (activeTab === "log" && snapshot.canViewAdminLog && !logLoaded && !logLoading && !logForbidden) {
      void fetchLogFirstPage(logAppliedQuery);
    }
  }

  async function initScope() {
    const reqId = ++permsSeq;
    const reqScope = scopeKey();
    perms = null;
    permsLoading = true;
    permsError = null;
    admins = [];
    adminsLoadingMore = false;
    adminsLoaded = false;
    adminsError = null;
    adminsMoreError = null;
    adminsForbidden = false;
    adminsNextOffset = null;
    adminsHasMore = false;
    adminsTotalCount = 0;
    logEntries = [];
    logLoaded = false;
    logNextMaxId = null;
    logHasMore = false;
    logError = null;
    logMoreError = null;
    logForbidden = false;
    logAppliedQuery = null;

    try {
      const snapshot = await loadPermissions();
      if (destroyed || reqId !== permsSeq || reqScope !== scopeKey()) return;
      perms = snapshot;
      reconcileTab(snapshot);
    } catch (err) {
      if (destroyed || reqId !== permsSeq || reqScope !== scopeKey()) return;
      permsError = formatError(err, "Не удалось проверить права в этом чате.");
    } finally {
      if (!destroyed && reqId === permsSeq && reqScope === scopeKey()) {
        permsLoading = false;
        void tick().then(syncScroll);
      }
    }
  }

  function normalizeAdminsPage(result: AdminMembersPage | AdminMember[]): AdminMembersPage {
    if (Array.isArray(result)) {
      return {
        items: result,
        nextOffset: null,
        hasMore: false,
        totalCount: result.length,
      };
    }
    return result;
  }

  async function fetchAdmins() {
    if (!perms?.canViewAdmins || adminsForbidden) return;
    const reqId = ++adminsSeq;
    const reqScope = scopeKey();
    adminsLoading = true;
    adminsLoadingMore = false;
    adminsError = null;
    adminsMoreError = null;
    adminsNextOffset = null;
    adminsHasMore = false;
    adminsTotalCount = 0;

    try {
      const page = normalizeAdminsPage(await loadAdmins(0));
      if (destroyed || reqId !== adminsSeq || reqScope !== scopeKey()) return;
      const seen = new Set<number>();
      admins = page.items.filter((item) => {
        if (seen.has(item.userId)) return false;
        seen.add(item.userId);
        return true;
      });
      adminsNextOffset = page.nextOffset;
      adminsHasMore = page.hasMore && page.nextOffset !== null;
      adminsTotalCount = page.totalCount;
      adminsLoaded = true;
    } catch (err) {
      if (destroyed || reqId !== adminsSeq || reqScope !== scopeKey()) return;
      if (isForbiddenError(err)) {
        adminsForbidden = true;
        admins = [];
        if (perms) {
          perms = { ...perms, canViewAdmins: false };
          reconcileTab(perms);
        }
        adminsError = "Права на просмотр администраторов отозваны или отсутствуют.";
      } else {
        adminsError = formatError(err, "Не удалось загрузить список администраторов.");
      }
    } finally {
      if (!destroyed && reqId === adminsSeq && reqScope === scopeKey()) {
        adminsLoading = false;
        void tick().then(syncScroll);
      }
    }
  }

  async function fetchAdminsMore() {
    if (!perms?.canViewAdmins || adminsForbidden || adminsLoading || adminsLoadingMore || !adminsHasMore || adminsNextOffset === null) return;
    const reqId = ++adminsSeq;
    const reqScope = scopeKey();
    const offset = adminsNextOffset;
    adminsLoadingMore = true;
    adminsMoreError = null;

    try {
      const page = normalizeAdminsPage(await loadAdmins(offset));
      if (destroyed || reqId !== adminsSeq || reqScope !== scopeKey()) return;
      const seen = new Set(admins.map((a) => a.userId));
      admins = [...admins, ...page.items.filter((item) => !seen.has(item.userId))];
      adminsNextOffset = page.nextOffset;
      adminsHasMore = page.hasMore && page.nextOffset !== null;
      adminsTotalCount = page.totalCount;
    } catch (err) {
      if (destroyed || reqId !== adminsSeq || reqScope !== scopeKey()) return;
      if (isForbiddenError(err)) {
        adminsForbidden = true;
        adminsHasMore = false;
        adminsNextOffset = null;
        if (perms) {
          perms = { ...perms, canViewAdmins: false };
          reconcileTab(perms);
        }
        adminsError = "Права на просмотр администраторов отозваны или отсутствуют.";
      } else {
        adminsMoreError = formatError(err, "Не удалось загрузить остальных администраторов.");
      }
    } finally {
      if (!destroyed && reqId === adminsSeq && reqScope === scopeKey()) {
        adminsLoadingMore = false;
        void tick().then(syncScroll);
      }
    }
  }

  async function fetchLogFirstPage(query: string | null) {
    if (!perms?.canViewAdminLog || logForbidden) return;
    const reqId = ++logSeq;
    const reqScope = scopeKey();
    logLoading = true;
    logLoadingMore = false;
    logError = null;
    logMoreError = null;
    logEntries = [];
    logNextMaxId = null;
    logHasMore = false;
    logAppliedQuery = query;

    try {
      const page = await loadAdminLog(query, null);
      if (destroyed || reqId !== logSeq || reqScope !== scopeKey()) return;
      logEntries = page.entries;
      logNextMaxId = page.nextMaxId;
      logHasMore = page.hasMore && page.nextMaxId !== null;
      logLoaded = true;
    } catch (err) {
      if (destroyed || reqId !== logSeq || reqScope !== scopeKey()) return;
      if (isForbiddenError(err)) {
        logForbidden = true;
        logEntries = [];
        if (perms) {
          perms = { ...perms, canViewAdminLog: false };
          reconcileTab(perms);
        }
        logError = "Права на просмотр журнала действий отозваны или отсутствуют.";
      } else {
        logError = formatError(err, "Не удалось загрузить журнал действий.");
      }
    } finally {
      if (!destroyed && reqId === logSeq && reqScope === scopeKey()) {
        logLoading = false;
        void tick().then(syncScroll);
      }
    }
  }

  async function fetchLogMore() {
    if (!perms?.canViewAdminLog || logForbidden || logLoading || logLoadingMore || !logHasMore || logNextMaxId === null) return;
    const reqId = ++logSeq;
    const reqScope = scopeKey();
    const maxId = logNextMaxId;
    const query = logAppliedQuery;
    logLoadingMore = true;
    logMoreError = null;

    try {
      const page = await loadAdminLog(query, maxId);
      if (destroyed || reqId !== logSeq || reqScope !== scopeKey()) return;
      const seen = new Set(logEntries.map((e) => e.id));
      logEntries = [...logEntries, ...page.entries.filter((e) => !seen.has(e.id))];
      logNextMaxId = page.nextMaxId;
      logHasMore = page.hasMore && page.nextMaxId !== null;
    } catch (err) {
      if (destroyed || reqId !== logSeq || reqScope !== scopeKey()) return;
      if (isForbiddenError(err)) {
        logForbidden = true;
        logHasMore = false;
        logNextMaxId = null;
        if (perms) {
          perms = { ...perms, canViewAdminLog: false };
          reconcileTab(perms);
        }
        logError = "Права на просмотр журнала действий отозваны или отсутствуют.";
      } else {
        logMoreError = formatError(err, "Не удалось загрузить более ранние записи.");
      }
    } finally {
      if (!destroyed && reqId === logSeq && reqScope === scopeKey()) {
        logLoadingMore = false;
        void tick().then(syncScroll);
      }
    }
  }

  function switchTab(tab: TabId) {
    if (tab === "admins" && perms && !perms.canViewAdmins) return;
    if (tab === "log" && perms && !perms.canViewAdminLog) return;
    activeTab = tab;
    if (tab === "admins" && perms?.canViewAdmins && !adminsLoaded && !adminsLoading && !adminsForbidden) {
      void fetchAdmins();
    } else if (tab === "log" && perms?.canViewAdminLog && !logLoaded && !logLoading && !logForbidden) {
      void fetchLogFirstPage(logAppliedQuery);
    }
    void tick().then(syncScroll);
  }

  function handleTabKeydown(event: KeyboardEvent, index: number) {
    const enabledTabs = TAB_ORDER.filter((tab) => !perms || tab === "rights"
      || (tab === "admins" ? perms.canViewAdmins : perms.canViewAdminLog));
    const currentIndex = Math.max(0, enabledTabs.indexOf(TAB_ORDER[index]));
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % enabledTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + enabledTabs.length) % enabledTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = enabledTabs.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextTab = enabledTabs[nextIndex];
    switchTab(nextTab);
    document.getElementById(`aa-tab-${nextTab}`)?.focus({ preventScroll: true });
  }

  function submitLogSearch(event: SubmitEvent) {
    event.preventDefault();
    const trimmed = logQuery.trim();
    void fetchLogFirstPage(trimmed ? trimmed : null);
  }

  $effect(() => {
    const scope = scopeKey();
    if (scope !== lastScope) {
      lastScope = scope;
      void initScope();
    }
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (overlayAboveDrawerOpen(dialogEl)) return;
      event.preventDefault();
      event.stopPropagation();
      onclose();
      return;
    }
    if (event.key === "Tab") {
      trapFocusInContainer(event, dialogEl);
    }
  }

  const rightsRows = $derived<ReadonlyArray<{ label: string; allowed: boolean }>>(
    perms
      ? [
          { label: "Просмотр администраторов", allowed: perms.canViewAdmins },
          { label: "Просмотр журнала действий", allowed: perms.canViewAdminLog },
          { label: "Отправка опросов", allowed: perms.canSendPolls },
          { label: "Закрепление сообщений", allowed: perms.canPinMessages },
          { label: "Удаление сообщений", allowed: perms.canDeleteMessages },
          { label: "Блокировка участников", allowed: perms.canBanUsers },
        ]
      : [],
  );
</script>

<div
  class="aa-backdrop"
  use:portalToBody
  role="presentation"
  onclick={(event) => {
    if (event.target === event.currentTarget) onclose();
  }}
>
  <div
    bind:this={dialogEl}
    class="modal admin-audit-modal"
    role="dialog"
    aria-modal="true"
    aria-labelledby="aa-title"
    tabindex="-1"
    onkeydown={handleKeydown}
  >
    <header class="aa-head">
      <div class="aa-head-copy">
        <h2 id="aa-title">Управление и журнал</h2>
        <p class="aa-sub" title={sanitizeDisplayLabel(chatTitle)}>
          {sanitizeDisplayLabel(chatTitle) || "Чат"}
        </p>
      </div>
      <button type="button" class="aa-close" aria-label="Закрыть управление и журнал" onclick={onclose}>×</button>
    </header>

    <div class="aa-tabs" role="tablist" aria-label="Разделы управления чатом">
      {#each TAB_ORDER as tab, index (tab)}
        <button
          type="button"
          role="tab"
          id={`aa-tab-${tab}`}
          aria-selected={activeTab === tab}
          aria-controls={`aa-panel-${tab}`}
          tabindex={activeTab === tab ? 0 : -1}
          class="aa-tab"
          class:is-active={activeTab === tab}
          class:is-unavailable={perms !== null && ((tab === "admins" && !perms.canViewAdmins) || (tab === "log" && !perms.canViewAdminLog))}
          disabled={perms !== null && ((tab === "admins" && !perms.canViewAdmins) || (tab === "log" && !perms.canViewAdminLog))}
          title={unavailableTabHint(tab)}
          onclick={() => switchTab(tab)}
          onkeydown={(event) => handleTabKeydown(event, index)}
        >
          <span class="aa-tab-label">{TAB_LABELS[tab]}</span>
        </button>
      {/each}
    </div>

    <div
      bind:this={bodyEl}
      class="aa-body"
      class:can-scroll-top={canScrollTop}
      class:can-scroll-bottom={canScrollBottom}
      role="tabpanel"
      id={`aa-panel-${activeTab}`}
      aria-labelledby={`aa-tab-${activeTab}`}
      onscroll={syncScroll}
    >
      {#if perms && !perms.canViewAdmins}
        <p class="aa-access-note" role="status">Список администраторов и журнал действий доступны только в каналах и супергруппах.</p>
      {:else if perms && !perms.canViewAdminLog}
        <p class="aa-access-note" role="status">Журнал действий доступен только администраторам. Список администраторов и ваши права в этом чате доступны в соседних разделах.</p>
      {/if}
      {#if !permsLoading && !permsError && adminsForbidden && activeTab !== "admins"}
        <div class="aa-banner-forbidden" role="alert">
          <strong>Недостаточно прав.</strong>
          <span>{adminsError ?? "Права на просмотр списка администраторов отозваны или отсутствуют."}</span>
        </div>
      {:else if !permsLoading && !permsError && logForbidden && activeTab !== "log"}
        <div class="aa-banner-forbidden" role="alert">
          <strong>Недостаточно прав.</strong>
          <span>{logError ?? "Права на просмотр журнала действий отозваны или отсутствуют."}</span>
        </div>
      {/if}
      {#if permsLoading}
        <div class="aa-state" role="status">Проверяем права доступа…</div>
      {:else if permsError}
        <div class="aa-state aa-error" role="alert">
          <p>{permsError}</p>
          <button type="button" class="aa-btn aa-btn-primary" onclick={initScope}>Повторить</button>
        </div>
      {:else if perms && activeTab === "admins"}
        {#if !perms.canViewAdmins || adminsForbidden}
          <div class="aa-banner-forbidden" role="alert">
            <strong>Недостаточно прав.</strong>
            <span>{adminsError ?? "У вас нет прав для просмотра списка администраторов."}</span>
          </div>
        {:else if adminsLoading}
          <div class="aa-state" role="status">Загружаем администраторов…</div>
        {:else if adminsError}
          <div class="aa-state aa-error" role="alert">
            <p>{adminsError}</p>
            <button type="button" class="aa-btn aa-btn-primary" onclick={fetchAdmins}>Повторить</button>
          </div>
        {:else if admins.length === 0}
          <div class="aa-state" role="status">Администраторы не найдены.</div>
        {:else}
          {#if adminsTotalCount > admins.length}
            <p class="aa-meta">Показано {admins.length} из {adminsTotalCount}</p>
          {/if}
          <ul class="aa-list">
            {#each admins as admin (admin.userId)}
              <li class="aa-card">
                <div class="aa-card-head">
                  <span class="aa-name">{sanitizeDisplayLabel(admin.name) || `ID ${admin.userId}`}</span>
                  {#if admin.isCreator}
                    <span class="aa-badge aa-badge-accent">Создатель</span>
                  {:else if admin.rank}
                    <span class="aa-badge">{sanitizeDisplayLabel(admin.rank)}</span>
                  {/if}
                </div>
                {#if admin.username}
                  <p class="aa-meta">@{sanitizeDisplayLabel(admin.username)}</p>
                {/if}
                {#if admin.rights.length > 0}
                  <div class="aa-rights-chips">
                    {#each admin.rights as right (right)}
                      <span class="aa-badge">{sanitizeDisplayLabel(right)}</span>
                    {/each}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>

          {#if adminsMoreError}
            <div class="aa-more-error" role="alert">
              <span>{adminsMoreError}</span>
              <button type="button" class="aa-btn" onclick={fetchAdminsMore}>Повторить</button>
            </div>
          {/if}

          {#if adminsHasMore}
            <div class="aa-more">
              <button type="button" class="aa-btn aa-btn-primary" disabled={adminsLoadingMore} onclick={fetchAdminsMore}>
                {adminsLoadingMore ? "Загружаем…" : "Загрузить ещё"}
              </button>
            </div>
          {/if}
        {/if}
      {:else if perms && activeTab === "log"}
        {#if !perms.canViewAdminLog || logForbidden}
          <div class="aa-banner-forbidden" role="alert">
            <strong>Недостаточно прав.</strong>
            <span>{logError ?? "У вас нет прав для просмотра журнала действий."}</span>
          </div>
        {:else}
          <form class="aa-search" onsubmit={submitLogSearch}>
            <input
              type="search"
              class="aa-input"
              aria-label="Поиск по журналу действий"
              placeholder="Фильтр по тексту или участнику…"
              bind:value={logQuery}
            />
            <button type="submit" class="aa-btn aa-btn-primary" disabled={logLoading}>Найти</button>
          </form>

          {#if logLoading}
            <div class="aa-state" role="status">Загружаем журнал действий…</div>
          {:else if logError}
            <div class="aa-state aa-error" role="alert">
              <p>{logError}</p>
              <button type="button" class="aa-btn aa-btn-primary" onclick={() => fetchLogFirstPage(logAppliedQuery)}>
                Повторить
              </button>
            </div>
          {:else if logEntries.length === 0}
            <div class="aa-state" role="status">Записи в журнале отсутствуют.</div>
          {:else}
            <ul class="aa-list">
              {#each logEntries as entry (entry.id)}
                <li class="aa-card">
                  <div class="aa-card-head">
                    <span class="aa-name">{sanitizeDisplayLabel(entry.actorName) || `ID ${entry.actorId}`}</span>
                    {#if entry.date > 0}
                      <span class="aa-meta">{formatDate(entry.date)}</span>
                    {/if}
                  </div>
                  <p class="aa-summary">{sanitizeDisplayLabel(entry.summary)}</p>
                  <span class="aa-badge">{sanitizeDisplayLabel(entry.actionKind)}</span>
                </li>
              {/each}
            </ul>

            {#if logMoreError}
              <div class="aa-more-error" role="alert">
                <span>{logMoreError}</span>
                <button type="button" class="aa-btn" onclick={fetchLogMore}>Повторить</button>
              </div>
            {/if}

            {#if logHasMore}
              <div class="aa-more">
                <button type="button" class="aa-btn aa-btn-primary" disabled={logLoadingMore} onclick={fetchLogMore}>
                  {logLoadingMore ? "Загружаем…" : "Загрузить ещё"}
                </button>
              </div>
            {/if}
          {/if}
        {/if}
      {:else if perms && activeTab === "rights"}
        <section class="aa-rights-section">
          <div class="aa-role-row">
            <span>Ваша роль</span>
            <strong>{perms.isCreator ? "Создатель" : perms.isAdmin ? "Администратор" : "Участник"}</strong>
          </div>

          <ul class="aa-rights-matrix">
            {#each rightsRows as row (row.label)}
              <li class="aa-right-item">
                <span>{row.label}</span>
                <span class="aa-badge" class:aa-badge-accent={row.allowed}>
                  {row.allowed ? "Разрешено" : "Запрещено"}
                </span>
              </li>
            {/each}
          </ul>

          <div class="aa-poll-box">
            {#if perms.canSendPolls && oncreatepoll}
              <button type="button" class="aa-btn aa-btn-primary" onclick={oncreatepoll}>
                Создать опрос
              </button>
            {:else if !perms.canSendPolls}
              <p class="aa-meta" role="status">Недостаточно прав для отправки опросов в этом чате.</p>
            {/if}
          </div>
        </section>
      {/if}
    </div>
  </div>
</div>

<style>
  .aa-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgb(0 0 0 / 48%);
    pointer-events: auto;
  }

  .admin-audit-modal {
    display: flex;
    flex-direction: column;
    width: min(560px, 100%);
    max-height: min(660px, calc(100vh - 32px));
    background: var(--bg-raised);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg, 20px);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
    pointer-events: auto;
  }

  .aa-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 20px 12px;
    border-bottom: 1px solid var(--border);
  }

  .aa-head-copy {
    min-width: 0;
  }

  h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
  }

  .aa-sub {
    margin: 4px 0 0;
    font-size: 12px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .aa-close {
    flex: 0 0 auto;
    min-width: 32px;
    min-height: 32px;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .aa-close:hover {
    background: var(--bg-hover);
  }

  .aa-tabs {
    display: flex;
    gap: 4px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    scrollbar-width: none;
  }

  .aa-tab {
    flex: 1 1 0;
    min-width: 0;
    min-height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .aa-tab:hover {
    background: var(--bg-hover);
  }

  .aa-tab:disabled {
    color: var(--text-dim);
    cursor: not-allowed;
    opacity: .68;
  }

  .aa-tab:disabled:hover {
    background: var(--bg-input);
  }

  .aa-tab.is-active {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  .aa-tab-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .aa-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: 12px 16px 16px;
    scrollbar-width: thin;
  }

  .aa-body.can-scroll-top {
    box-shadow: inset 0 10px 10px -10px rgb(0 0 0 / 35%);
  }

  .aa-body.can-scroll-bottom {
    box-shadow: inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .aa-body.can-scroll-top.can-scroll-bottom {
    box-shadow:
      inset 0 10px 10px -10px rgb(0 0 0 / 35%),
      inset 0 -10px 10px -10px rgb(0 0 0 / 35%);
  }

  .aa-list,
  .aa-rights-matrix {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .aa-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 14px);
    background: var(--bg-input);
  }

  .aa-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    min-width: 0;
  }

  .aa-name {
    min-width: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .aa-meta {
    margin: 0;
    font-size: 12px;
    color: var(--text-dim);
  }

  .aa-access-note {
    margin: 0 0 12px;
    padding: 9px 11px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    color: var(--text-dim);
    font-size: 12px;
    line-height: 1.4;
  }

  .aa-summary {
    margin: 0;
    font-size: 13px;
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .aa-rights-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }

  .aa-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill, 9999px);
    background: var(--bg-raised);
    color: var(--text-dim);
    font-size: 11px;
  }

  .aa-badge-accent {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
    font-weight: 600;
  }

  .aa-search {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 12px;
  }

  .aa-input {
    flex: 1 1 180px;
    min-width: 0;
    min-height: 34px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 13px;
  }

  .aa-banner-forbidden {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 14px;
    border: 1px solid var(--danger);
    border-radius: var(--radius-md, 14px);
    background: var(--bg-input);
    color: var(--danger);
    font-size: 13px;
  }

  .aa-rights-section {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .aa-role-row,
  .aa-right-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-input);
    font-size: 13px;
  }

  .aa-poll-box {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
    padding-top: 4px;
  }

  .aa-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 28px 16px;
    text-align: center;
    font-size: 13px;
    color: var(--text-dim);
  }

  .aa-state p {
    margin: 0;
  }

  .aa-error {
    color: var(--danger);
  }

  .aa-more-error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding: 8px 12px;
    border: 1px solid var(--danger);
    border-radius: var(--radius-sm, 10px);
    font-size: 12px;
    color: var(--danger);
  }

  .aa-more {
    display: flex;
    justify-content: center;
    margin-top: 12px;
  }

  .aa-btn {
    min-height: 32px;
    padding: 6px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 10px);
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--dur-ui, 155ms) ease;
  }

  .aa-btn:hover:not(:disabled) {
    background: var(--bg-hover);
  }

  .aa-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .aa-btn-primary {
    background: var(--accent);
    color: var(--accent-text);
    border-color: var(--accent);
  }

  button:focus-visible,
  input:focus-visible,
  .admin-audit-modal:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  @media (max-width: 420px) {
    .aa-backdrop {
      padding: 8px;
    }

    .aa-head {
      padding: 12px 14px 10px;
    }

    .aa-body {
      padding: 10px 12px 12px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .aa-close,
    .aa-tab,
    .aa-btn {
      transition: none;
    }
  }

  @media (forced-colors: active) {
    .admin-audit-modal,
    .aa-card,
    .aa-tab,
    .aa-badge,
    .aa-role-row,
    .aa-right-item,
    .aa-input,
    .aa-btn,
    .aa-close {
      border-color: ButtonText;
    }

    .aa-tab.is-active,
    .aa-badge-accent,
    .aa-btn-primary {
      background: Highlight;
      color: HighlightText;
      border-color: Highlight;
    }

    button:focus-visible,
    input:focus-visible,
    .admin-audit-modal:focus-visible {
      outline: 2px solid Highlight;
    }
  }
</style>
