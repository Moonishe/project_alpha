<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import Icon from "./Icon.svelte";
  import ActivityCalendar from "./ActivityCalendar.svelte";
  import { blockedPeersFor } from "./moderation.svelte";
  import { watchChatActivity } from "./chatActivityUpdates";
  import { settings } from "./settings.svelte";
  import { getMotionPolicySnapshot, isEcoOrIdle, subscribeMotionPolicy } from "./liquidGlass/motionPolicy";
  import { activityFilters } from "./adBlock";
  import { api, errorCode, type ChatActivityDay, type PublicActivity, type PublicActivityProvider, type PeerInfo } from "./ipc";
  import { chatDays, localToday, getActivityProfile, humanDuration, normalizeActivityLogin, SERVICES,
    getActivityView, saveActivityView, setActivityLogin, type ActivityProfile, type ActivitySource,
    type ActivityView } from "./activityCalendar";

  let { slot, peerId, kind, current, onjump, privacy, filtered = false }: {
    slot: string;
    peerId: number;
    kind: PeerInfo["kind"];
    current: () => boolean;
    onjump?: (messageId: number, topicId?: number) => void;
    filtered?: boolean;
    privacy?: { hideBlockedMessages?: boolean; hideBlockedReplies?: boolean } | null;
  } = $props();

  const peers = { user: "Чат", group: "Группа", channel: "Канал", saved: "Избранное" };
  const providers = ["chat", "github", "wakatime"] as const;
  let source = $state<ActivitySource>("chat");
  let local = $state.raw<ChatActivityDay[] | null>(null);
  let today = $state(localToday());
  let verifying = $state(false);
  let refreshing = $state(false);
  let scanDeferred = $state(false);
  let foreground = $state(false);
  let refreshButton = $state<HTMLButtonElement>();
  let reload: (() => void) | undefined;
  let localError = $state("");
  let saved = $state.raw<ActivityProfile>({});
  let inputs = $state<Record<PublicActivityProvider, string>>({ github: "", wakatime: "" });
  let results = $state.raw<Partial<Record<PublicActivityProvider, PublicActivity>>>({});
  let notice = $state("");
  let busy = $state(false);
  let pending = 0;
  let wakaView = $state<ActivityView["wakaView"]>("both");
  function setWakaView(mode: ActivityView["wakaView"]) {
    if (!current()) return;
    wakaView = mode;
    saveActivityView(slot, "wakatime", { wakaView: mode });
  }
  const views = { both: "Всё", heatmap: "Карта", stats: "Языки" } as const;
  const rows = $derived(chatDays(local ?? []));
  const total = $derived(local?.reduce((sum, d) => sum + d.count, 0) ?? 0);
  const service = $derived(source === "chat" ? null : source);
  const result = $derived.by(() => {
    if (!service) return undefined;
    const data = results[service];
    const login = normalizeActivityLogin(service, inputs[service]);
    return login && data?.username.toLowerCase() === login.toLowerCase() ? data : undefined;
  });
  const formId = $props.id();

  $effect(() => {
    const profile = getActivityProfile(slot, peerId);
    saved = profile;
    inputs = { github: profile.github ?? "", wakatime: profile.wakatime ?? "" };
    pending++;
    source = "chat";
    results = {};
    wakaView = getActivityView(slot, "wakatime").wakaView;
    busy = false;
    notice = "";
  });
  onDestroy(() => { pending++; });

  $effect(() => {
    const id = peerId;
    const account = slot;
    // The native query applies moderation. Refresh any open calendar when the rules or list change.
    if (privacy?.hideBlockedMessages) {
      void blockedPeersFor(account);
      void privacy.hideBlockedReplies;
    }
    local = null;
    localError = "";
    verifying = false;
    refreshing = false;
    scanDeferred = false;
    if (filtered || source !== "chat" || !untrack(current)) return;
    const rules = activityFilters({ kind, id }, settings);
    let alive = true;
    let inFlight = false;
    let requested = false;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let midnight: ReturnType<typeof setTimeout>;
    let scheduledFor = 0;
    let lastHistoryRefresh = -Infinity;
    const isCurrent = () => alive && account === slot && id === peerId && source === "chat" && !filtered && current();
    const paused = () => isEcoOrIdle();
    function visibleForManualRead() {
      const { hidden, bgIdle } = getMotionPolicySnapshot();
      return !hidden && !bgIdle;
    }
    foreground = visibleForManualRead();
    // Give isolated changes a fast response. On busy channels, leave time
    // between annual scans. Deletion checks can bring an existing timer forward.
    function scheduleRefresh(urgent: boolean) {
      if (paused()) { requested = true; return; }
      const now = Date.now();
      const due = Math.max(now + 240, urgent ? now : lastHistoryRefresh + 2000);
      if (timer !== undefined && scheduledFor <= due) return;
      clearTimeout(timer);
      scheduledFor = due;
      timer = setTimeout(() => {
        lastHistoryRefresh = Date.now();
        load();
      }, due - now);
    }
    function load(manual = false) {
      timer = undefined;
      if (!isCurrent()) return;
      // Large channels can take longer to scan than a notification burst.
      // Queue one trailing read instead of stacking concurrent SQLite scans.
      if (inFlight || (paused() && !(manual && visibleForManualRead()))) {
        requested = true;
        if (!inFlight) scanDeferred = true;
        return;
      }
      scanDeferred = false;
      requested = false;
      inFlight = true;
      const ticket = ++sequence;
      void api.chatActivity(id, account, rules).then(data => {
        if (ticket !== sequence || !isCurrent()) return;
        today = localToday();
        local = data;
        verifying = false;
        refreshing = false;
        localError = "";
      }).catch(err => {
        if (ticket !== sequence || !isCurrent()) return;
        local = null;
        refreshing = false;
        localError = errorCode(err) === "BLOCK_LIST_NOT_READY" ? "Дождитесь загрузки списка заблокированных и попробуйте ещё раз."
          : "Не удалось получить данные из локальной истории.";
      }).finally(() => {
        inFlight = false;
        if (!alive) return;
        // A deletion invalidated a pending read. Do not leave an initial/manual
        // spinner stuck while automatic reads are paused.
        if (ticket !== sequence) refreshing = false;
        if (!requested) return;
        if (paused()) { scanDeferred = true; return; }
        clearTimeout(timer);
        load();
      });
    }
    // Keep the chart mounted and collapse hidden changes into a single read.
    function syncVisibility() {
      foreground = visibleForManualRead();
      if (paused()) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
          requested = true;
        }
      } else if (requested && !inFlight) {
        clearTimeout(timer);
        lastHistoryRefresh = Date.now();
        load();
      }
    }
    const unsubscribeMotion = subscribeMotionPolicy(syncVisibility);
    // Keep keyboard focus and the selected date during bursts. A deletion invalidates
    // the jump immediately, even when a previous query is still resolving.
    const unsubscribe = watchChatActivity(account, id, change => {
      if (change !== "messages") {
        sequence++;
        verifying = true;
        if (change === "cleared") {
          local = [];
          localError = "";
        }
      }
      scheduleRefresh(change !== "messages");
    });
    function nextDay() {
      const next = new Date();
      next.setHours(24, 0, 0, 100);
      midnight = setTimeout(() => {
        clearTimeout(timer);
        load();
        nextDay();
      }, Math.max(100, next.getTime() - Date.now()));
    }
    nextDay();
    reload = () => {
      if (!isCurrent() || inFlight || !visibleForManualRead()) return;
      // Keep the chart mounted during manual refresh so zoom, focus and selected date survive.
      refreshButton?.focus({ preventScroll: true });
      clearTimeout(timer);
      refreshing = true;
      localError = "";
      load(true);
    };
    untrack(load);
    return () => {
      alive = false;
      reload = undefined;
      unsubscribe();
      unsubscribeMotion();
      clearTimeout(timer);
      clearTimeout(midnight);
    };
  });

  function switchSource(next: ActivitySource) {
    if (source === next) return;
    pending++;
    busy = false;
    notice = "";
    source = next;
  }
  async function loadPublic(provider: PublicActivityProvider) {
    if (!current() || provider !== source || busy) return;
    const username = normalizeActivityLogin(provider, inputs[provider]);
    if (!username) {
      notice = "Проверьте имя пользователя. Введите логин без ссылки на профиль.";
      return;
    }
    const token = ++pending;
    inputs[provider] = username;
    busy = true;
    notice = "";
    try {
      const data = await api.publicActivity(provider, username);
      if (token !== pending || !current() || source !== provider) return;
      if (data.provider !== provider || data.username.toLowerCase() !== username.toLowerCase()) {
        results = { ...results, [provider]: undefined };
        notice = "Сервис вернул данные другого профиля. Проверьте логин.";
        return;
      }
      results = { ...results, [provider]: data };
    } catch (err) {
      if (token !== pending || !current()) return;
      results = { ...results, [provider]: undefined };
      const code = errorCode(err);
      notice = code?.startsWith("ACTIVITY_") ? (err as { message: string }).message
        : "Не удалось загрузить открытые данные. Проверьте подключение и попробуйте ещё раз.";
    } finally {
      if (token === pending) busy = false;
    }
  }
  function save(provider: PublicActivityProvider, name: string) {
    if (!current() || source !== provider) return;
    if (!setActivityLogin(slot, peerId, provider, name)) {
      notice = "Не удалось изменить локальные данные профиля.";
      return;
    }
    notice = "";
    saved = getActivityProfile(slot, peerId);
    document.getElementById(formId + "-" + provider + "-login")?.focus({ preventScroll: true });
    if (!name) {
      pending++;
      busy = false;
      inputs[provider] = "";
      results = { ...results, [provider]: undefined };
    }
  }
</script>

<section class="activity" aria-label="Активность">
  <div class="sources" role="group" aria-label="Источник активности">
    {#each providers as id (id)}
      <button type="button" aria-pressed={source === id} onclick={() => switchSource(id)}>{id === "chat" ? peers[kind] : SERVICES[id]}</button>
    {/each}
  </div>
  {#key source}
    <div class="surface">
      {#if !service}
        <div class="heading">
          <h3>За 365 дней<span class="scope">На устройстве</span></h3>
          {#if !filtered}
            <button type="button" class="icon-btn" title="Обновить" aria-label="Обновить активность" bind:this={refreshButton}
              aria-disabled={!foreground || refreshing || (!local && !localError && !scanDeferred)} aria-busy={refreshing} onclick={() => reload?.()}>
              <Icon name="refresh" size={16} />
            </button>
          {/if}
        </div>
        {#if filtered}
          <p role="status">Карта скрыта, пока плагины фильтруют сообщения.</p>
        {:else if localError}
          <p role="alert">{localError}</p>
          <button type="button" class="action" onclick={() => reload?.()}>Повторить</button>
        {:else if !local && scanDeferred}
          <p role="status">Автоматический расчёт приостановлен. Можно обновить карту вручную.</p>
          <button type="button" class="action" disabled={!foreground} onclick={() => reload?.()}>Рассчитать активность</button>
        {:else if !local}
          <p role="status">Считаем сообщения…</p>
        {:else if local.length === 0}
          <div class="blank"><Icon name="calendar" size={26} tone="muted" /><p>За этот период на устройстве нет сохранённых сообщений.</p></div>
        {:else}
          <ActivityCalendar {slot} {current} source="chat" {rows} {today} {total} onjump={onjump && !verifying ? id => {
            if (!current() || verifying || filtered) return;
            const day = local?.find(d => d.messageId === id);
            if (day?.topicId && kind === "group") onjump?.(id, day.topicId);
            else if (day) onjump?.(id);
          } : undefined} />
        {/if}
      {:else}
        {@const provider = service}
        <form class="service" aria-busy={busy} onsubmit={event => { event.preventDefault(); void loadPublic(provider); }}>
          <label for="{formId}-{provider}-login">Открытый профиль {SERVICES[provider]}</label>
          <input id="{formId}-{provider}-login" type="text" placeholder="Имя пользователя" autocapitalize="off" autocomplete="off" spellcheck="false"
            maxlength="66" readonly={busy} bind:value={inputs[provider]} oninput={() => { notice = ""; }} />
          <div class="actions">
            <button type="submit" class="action primary" disabled={!inputs[provider].trim()} aria-disabled={busy || !inputs[provider].trim()}>{busy ? "Загрузка…" : result ? "Обновить" : "Показать"}</button>
            {#if saved[provider]}
              <button type="button" class="action" onclick={() => save(provider, "")} title={"Забыть " + saved[provider]}>Забыть логин</button>
            {/if}
          </div>
        </form>
        {#if notice}<p role="alert">{notice}</p>{/if}
        {#if result}
          {@const profile = result}
          <div class="heading external-heading">
            <h3 dir="auto">@{profile.username}</h3>
            {#if saved[provider] !== profile.username}
              <button type="button" class="action" onclick={() => save(provider, profile.username)} disabled={busy}><Icon name="bookmark" size={15} />Запомнить</button>
            {/if}
          </div>
          {@const canChoose = provider === "wakatime" && !!profile.days.length && !!profile.week}
          {@const wakaPartialMissing = provider === "wakatime"
            ? (!profile.days.length && !!profile.week
                ? "Годовая карта WakaTime недоступна — раздел скрыт в профиле или временно не ответил."
                : profile.days.length > 0 && !profile.week
                  ? "Недельная статистика языков WakaTime недоступна — раздел скрыт в профиле или временно не ответил."
                  : "")
            : ""}
          {#if canChoose}
            <div class="sources waka-mode" role="group" aria-label="Вид статистики WakaTime">
              {#each ["both", "heatmap", "stats"] as key}
                {@const mode = key as keyof typeof views}
                <button type="button" aria-pressed={wakaView === mode} onclick={() => setWakaView(mode)}>{views[mode]}</button>
              {/each}
            </div>
          {/if}
          {#if wakaPartialMissing}
            <div class="partial-notice" role="status">
              <p>{wakaPartialMissing}</p>
              <button type="button" class="action" disabled={busy} onclick={() => void loadPublic("wakatime")}>Повторить</button>
            </div>
          {/if}
          {#if profile.days.length && (!canChoose || wakaView !== "stats")}
            {#key profile}<ActivityCalendar {slot} {current} source={provider} rows={profile.days} total={profile.total} />{/key}
          {:else if !profile.week}
            <p>В профиле нет открытой статистики.</p>
          {/if}
          {#if profile.week && (!canChoose || wakaView !== "heatmap")}
            <div class="week-card">
              <div class="heading"><h3>За неделю</h3>{#if profile.week.totalSeconds != null}<strong>{humanDuration(profile.week.totalSeconds)}</strong>{/if}</div>
              {#each profile.week.languages as lang, i (i)}
                <div class="language">
                  <span dir="auto">{lang.name}</span><span>{lang.percent.toLocaleString("ru-RU", {maximumFractionDigits: 1})}%</span>
                  <span class="bar" aria-hidden="true"><i style:--fraction={Math.min(1, Math.max(0, lang.percent / 100))}></i></span>
                </div>
              {/each}
            </div>
          {/if}
        {/if}
      {/if}
    </div>
    <p class="help">{service
      ? 'При запросе сервис получит указанный логин. Его можно запомнить на этом устройстве для выбранного чата.'
      : 'Учитываются сообщения из истории на этом устройстве. Выберите день для перехода в чат.'}</p>
  {/key}
</section>

<style>
  .activity {
    container: activity / inline-size;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: clamp(6px, var(--info-gutter, 10px), 10px);
    margin: clamp(6px, var(--info-gutter, 10px), 10px);
    font-size: var(--fs-sm);
    overflow-wrap: anywhere;
  }
  .sources { display: flex; flex-wrap: wrap; gap: 3px; padding: 3px; border-radius: 13px; background: color-mix(in srgb, var(--bg-input) 70%, transparent); }
  button, input { min-width: 0; color: var(--text); font: inherit; border-radius: 10px; border: 0; }
  button { cursor: pointer; background: transparent; padding: 7px 6px; max-width: 100%; }
  button:disabled { cursor: default; opacity: .55; }
  :is(.primary, .icon-btn)[aria-disabled="true"]:not(:disabled) { cursor: progress; opacity: .75; }
  .sources button { flex: 1 1 auto; font-size: var(--fs-xs); font-weight: 550; color: var(--text-dim); }
  .sources button[aria-pressed="true"] { background: color-mix(in srgb, var(--accent) 15%, transparent); color: var(--accent); }
  button:hover:not(:disabled, [aria-disabled="true"]) { background: var(--bg-hover); }
  button:focus-visible, input:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -1px; }
  .surface { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: clamp(8px, 3cqi, 14px); border-radius: 16px; background: var(--profile-card, var(--bg-input)); }
  h3, .service label { margin: 0; font-weight: 580; font-size: var(--fs-sm); }
  .heading, .actions, .action, .icon-btn { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
  .heading { justify-content: space-between; }
  .scope { display: block; font-size: var(--fs-xs); color: var(--text-dim); font-weight: 450; }
  .external-heading, .week-card { border-top: 1px solid var(--contour-edge); padding-top: 10px; }
  .icon-btn, .action { justify-content: center; color: var(--accent); font-size: var(--fs-xs); }
  .action { background: color-mix(in srgb, var(--accent) 10%, transparent); padding-inline: 9px; }
  .primary { font-weight: 580; background: color-mix(in srgb, var(--accent) 19%, transparent); }
  .blank { text-align: center; justify-items: center; padding: 12px 0; display: grid; gap: 6px; }
  .help, p { margin: 0; line-height: 1.45; color: var(--text-dim); font-size: var(--fs-xs); }
  .help { padding-inline: 4px; }
  .partial-notice { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 12px; border: 1px solid var(--contour-edge); background: color-mix(in srgb, var(--accent) 8%, var(--bg-input)); }
  .partial-notice p { flex: 1 1 160px; color: var(--text); }
  [role="alert"] { color: var(--danger, var(--text)); }
  .service, .week-card { display: grid; gap: 10px; grid-template-columns: minmax(0, 1fr); }
  input { border: 1px solid var(--contour-edge); width: 100%; background: var(--bg-input); padding: 8px; }
  .language { display: grid; grid-template-columns: 1fr auto; gap: 5px; font-size: var(--fs-xs); }
  .language span:nth-child(2) { color: var(--text-dim); }
  .bar { grid-column: 1 / -1; height: 5px; border-radius: 4px; background: color-mix(in srgb, var(--text) 9%, transparent); }
  .bar i { display: block; height: 100%; border-radius: inherit; background: var(--accent); transform: scaleX(var(--fraction)); transform-origin: left; }
  @media (forced-colors: active) {
    .sources button[aria-pressed="true"] { border-block-end: 3px solid Highlight; text-decoration: underline; }
    .sources button:focus-visible { outline: 2px dashed ButtonText; outline-offset: -2px; }
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .surface { animation: switch-source 190ms ease-out; }
    :global(:root:not([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .bar i { animation: show-language 350ms var(--ease-out-expo, ease-out); }
  }
  @keyframes switch-source {
    from { transform: translateY(4px); opacity: 0; }
  }
  @keyframes show-language {
    from { transform: scaleX(0); }
  }
</style>
