<script lang="ts">
  import Icon from "./Icon.svelte";
  import { onMount } from "svelte";
  import { glassShine, squish } from "./liquidGlass";
  import {
    api,
    type AppSettings,
    type NetLogEntry,
    type NetStatus,
    type ProxyEntry,
    type ProxyKind,
    type ProxySubscription,
  } from "./ipc";

  let {
    privacy = null,
    onupdated,
  }: {
    privacy: AppSettings | null;
    onupdated?: (next: AppSettings) => void;
  } = $props();

  let local = $state<AppSettings | null>(null);
  let status = $state<NetStatus | null>(null);
  let busy = $state(false);
  let errorMsg = $state("");
  let mediaProxyHint = $state("");
  let wsPingMs = $state<number | null | undefined>(undefined);

  let dcMapDraft = $state("");
  let dcMapDirty = $state(false);

  // Add-proxy form
  let showAddForm = $state(false);
  let newKind = $state<ProxyKind>("socks5");
  let newLabel = $state("");
  let newHost = $state("");
  let newPort = $state("1080");
  let newUser = $state("");
  let newPass = $state("");
  let newSecret = $state("");
  let newSni = $state("");
  let newTransport = $state("tcp");
  let newPath = $state("/");
  let newWsHost = $state("");
  let newSecurity = $state("tls");
  let newAlpn = $state("");
  let newInsecure = $state(false);

  // Import box
  let showImport = $state(false);
  let importDraft = $state("");

  // Subscription form
  let showSubForm = $state(false);
  let subName = $state("");
  let subUrl = $state("");
  let subUa = $state("project_alpha/0.1 (v2rayN-compatible)");
  let subSendHwid = $state(false);
  let subAutoHours = $state(12);

  // Network Inspector
  let showInspector = $state(false);
  let logs = $state<NetLogEntry[]>([]);
  let logQuery = $state("");
  let logSeq = 0;

  let lastPrivacyProp: AppSettings | null | undefined = undefined;
  let statusSeq = 0;
  let netDestroyed = false;

  $effect(() => {
    if (privacy && privacy !== lastPrivacyProp) {
      lastPrivacyProp = privacy;
      local = privacy;
      if (!dcMapDirty) {
        dcMapDraft = privacy.tgWsProxyDcMap ?? "";
      }
    }
  });

  const effective = $derived(local ?? privacy);

  let statusFollowupTimer: ReturnType<typeof setTimeout> | null = null;

  function applyUpdated(next: AppSettings, resetDcMap = false) {
    local = next;
    if (resetDcMap || !dcMapDirty) {
      dcMapDirty = false;
      dcMapDraft = next.tgWsProxyDcMap ?? "";
    }
    errorMsg = "";
    onupdated?.(next);
    void refreshStatus();
    if (statusFollowupTimer !== null) clearTimeout(statusFollowupTimer);
    statusFollowupTimer = setTimeout(() => {
      statusFollowupTimer = null;
      void refreshStatus();
    }, 1200);
  }

  let statusChecked = $state(false);
  async function refreshStatus() {
    const seq = ++statusSeq;
    try {
      const next = await api.netStatus();
      if (!netDestroyed && seq === statusSeq) status = next;
    } catch {
      // Optional in isolated DOM tests when mock isn't wired
    } finally {
      if (!netDestroyed && seq === statusSeq) statusChecked = true;
    }
  }

  async function refreshLogs(overrideQuery?: string) {
    const seq = ++logSeq;
    const raw = overrideQuery ?? logQuery;
    const q = raw.trim() || undefined;
    try {
      const next = await api.netLogsList(200, q);
      if (seq === logSeq) logs = next;
    } catch {
      if (seq === logSeq) logs = [];
    }
  }

  onMount(() => {
    void refreshStatus();
    return () => {
      netDestroyed = true;
      if (statusFollowupTimer !== null) {
        clearTimeout(statusFollowupTimer);
        statusFollowupTimer = null;
      }
    };
  });

  async function runAction(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    errorMsg = "";
    try {
      await fn();
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
    } finally {
      busy = false;
    }
  }

  function toggleTgWs(enabled: boolean) {
    if (busy) return;
    const prevLocal = local;
    const submittedMap = dcMapDraft;
    if (effective) local = { ...effective, tgWsProxyEnabled: enabled };
    void runAction(async () => {
      try {
        wsPingMs = undefined;
        applyUpdated(await api.netSetTgWsProxy(enabled, submittedMap), dcMapDraft === submittedMap);
      } catch (err) {
        local = prevLocal;
        throw err;
      }
    });
  }

  function saveDcMap() {
    const submittedMap = dcMapDraft;
    void runAction(async () => {
      wsPingMs = undefined;
      applyUpdated(
        await api.netSetTgWsProxy(Boolean(effective?.tgWsProxyEnabled), submittedMap),
        dcMapDraft === submittedMap,
      );
    });
  }

  function testTgWs() {
    void runAction(async () => {
      wsPingMs = await api.netCheckTgWsProxy();
      await refreshStatus();
    });
  }

  function toggleProxyMaster(enabled: boolean) {
    if (busy) return;
    const prevLocal = local;
    if (effective) local = { ...effective, proxyEnabled: enabled };
    void runAction(async () => {
      try {
        applyUpdated(await api.netSetProxyEnabled(enabled));
      } catch (err) {
        local = prevLocal;
        throw err;
      }
    });
  }

  function selectProxy(id: string) {
    void runAction(async () => {
      applyUpdated(await api.netSelectProxy(id));
    });
  }

  function deleteProxy(id: string) {
    void runAction(async () => {
      applyUpdated(await api.netDeleteProxy(id));
    });
  }

  function pingProxy(id: string) {
    void runAction(async () => {
      applyUpdated(await api.netCheckProxy(id));
    });
  }

  function pingAllProxies() {
    void runAction(async () => {
      applyUpdated(await api.netCheckAllProxies());
    });
  }

  function rotateNow() {
    void runAction(async () => {
      const updated = await api.netRotateProxy();
      if (updated) applyUpdated(updated);
      else await refreshStatus();
    });
  }

  function submitAddProxy() {
    const portStr = newPort.trim();
    const parsedPort = portStr ? Number(portStr) : Number.NaN;
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      errorMsg = "Укажите корректный порт (1–65535)";
      return;
    }
    const entry: ProxyEntry = {
      id: "",
      label: newLabel.trim(),
      kind: newKind,
      host: newHost.trim(),
      port: parsedPort,
      username: newKind === "vless" ? newUser.trim() : newUser,
      password: newPass,
      secret: newSecret.trim(),
      sni: newSni.trim(),
      transport: newKind === "vless" ? newTransport : "",
      path: newKind === "vless" && newTransport === "ws" ? newPath.trim() : "",
      wsHost: newKind === "vless" && newTransport === "ws" ? newWsHost.trim() : "",
      security: newKind === "vless" ? newSecurity : "",
      alpn: newKind === "vless" ? newAlpn.trim() : "",
      insecure: newKind === "vless" || newKind === "hysteria2" ? newInsecure : false,
      flow: "",
      subscriptionId: null,
      enabled: true,
      lastPingMs: null,
      lastCheckedAt: null,
    };
    void runAction(async () => {
      applyUpdated(await api.netSaveProxy(entry));
      showAddForm = false;
      newLabel = "";
      newHost = "";
      newUser = "";
      newPass = "";
      newSecret = "";
      newSni = "";
      newPath = "/";
      newWsHost = "";
      newAlpn = "";
      newInsecure = false;
    });
  }

  function canonicalSubUrl(raw: string): string {
    const trimmed = raw.trim();
    try {
      const parsed = new URL(trimmed);
      parsed.hash = "";
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }

  function submitAddSubscription() {
    if (!subUrl.trim()) return;
    const prevIds = new Set((effective?.proxySubscriptions ?? []).map((s) => s.id));
    const sub: ProxySubscription = {
      id: "",
      name: subName.trim(),
      url: subUrl.trim(),
      userAgent: subUa.trim(),
      sendHwid: subSendHwid,
      autoUpdateHours: subAutoHours,
      lastUpdatedAt: null,
      lastError: "",
      uploadBytes: null,
      downloadBytes: null,
      totalBytes: null,
      expireAt: null,
      nodeCount: 0,
    };
    const targetUrl = canonicalSubUrl(sub.url);
    void runAction(async () => {
      const saved = await api.netSaveSubscription(sub);
      applyUpdated(saved);
      showSubForm = false;
      subName = "";
      subUrl = "";
      const added =
        saved.proxySubscriptions.find((s) => canonicalSubUrl(s.url) === targetUrl) ??
        saved.proxySubscriptions.find((s) => !prevIds.has(s.id)) ??
        saved.proxySubscriptions[saved.proxySubscriptions.length - 1];
      if (added) {
        applyUpdated(await api.netRefreshSubscription(added.id));
      }
    });
  }

  function refreshSubscription(id: string) {
    void runAction(async () => {
      applyUpdated(await api.netRefreshSubscription(id));
    });
  }

  function refreshAllSubscriptions() {
    void runAction(async () => {
      applyUpdated(await api.netRefreshAllSubscriptions());
    });
  }

  function deleteSubscription(id: string) {
    void runAction(async () => {
      applyUpdated(await api.netDeleteSubscription(id));
    });
  }

  function setMediaRoute(mode: string, proxyId: string | null) {
    void runAction(async () => {
      applyUpdated(await api.netSetMediaRoute(mode, proxyId));
    });
  }

  function formatBytes(bytes: number | null): string {
    if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
    if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} МБ`;
    return `${Math.round(bytes / 1024)} КБ`;
  }

  function formatExpire(ts: number | null): string {
    if (!ts || ts <= 0) return "бессрочно";
    const d = new Date(ts * 1000);
    return `до ${d.toLocaleDateString("ru-RU")}`;
  }

  function submitImport() {
    if (!importDraft.trim()) return;
    void runAction(async () => {
      applyUpdated(await api.netImportProxies(importDraft));
      importDraft = "";
      showImport = false;
    });
  }

  function updateAdvanced(patch: Partial<{
    dohProvider: number;
    customDohUrl: string;
    ipStrategy: number;
    bypassProxyOnVpn: boolean;
    proxyRotationEnabled: boolean;
    proxyRotationTimeoutSec: number;
  }>) {
    if (!effective) return;
    void runAction(async () => {
      wsPingMs = undefined;
      applyUpdated(
        await api.netSetAdvanced({
          dohProvider: patch.dohProvider ?? effective.dohProvider,
          customDohUrl: patch.customDohUrl ?? effective.customDohUrl,
          ipStrategy: patch.ipStrategy ?? effective.ipStrategy,
          bypassProxyOnVpn: patch.bypassProxyOnVpn ?? effective.bypassProxyOnVpn,
          proxyRotationEnabled: patch.proxyRotationEnabled ?? effective.proxyRotationEnabled,
          proxyRotationTimeoutSec: patch.proxyRotationTimeoutSec ?? effective.proxyRotationTimeoutSec,
        }),
      );
    });
  }

  function toggleAutoDownloadSetting(key: "blockDangerousAutoDownload" | "blockArchiveAutoDownload", value: boolean) {
    void runAction(async () => {
      applyUpdated(await api.setSetting(key, value));
    });
  }

  function routeLabel(route: string | undefined): string {
    if (!route) return statusChecked ? "неизвестно" : "Проверка…";
    if (route === "direct") return "напрямую";
    if (route === "ws" || route === "tg-ws-proxy") return "WS";
    if (route === "proxy") return "прокси";
    return route;
  }

  function kindLabel(kind: ProxyKind): string {
    if (kind === "mtproto") return "MTProto";
    if (kind === "webProxy") return "WebProxy";
    if (kind === "tgWsProxy") return "WS-Proxy";
    if (kind === "vless") return "VLESS";
    if (kind === "hysteria2") return "Hysteria2";
    return "SOCKS5";
  }

  const wsEnabled = $derived(Boolean(effective?.tgWsProxyEnabled));
  const proxyEnabled = $derived(Boolean(effective?.proxyEnabled));
  const activeProxyEntry = $derived(
    effective?.proxies?.find((p) => p.id === effective.activeProxyId) ?? null,
  );
  const connectionMode = $derived<"direct" | "ws" | "proxy" | "mixed">(
    wsEnabled && proxyEnabled
      ? "mixed"
      : wsEnabled
        ? "ws"
        : proxyEnabled
          ? "proxy"
          : "direct",
  );
  const hasWsError = $derived(wsEnabled && Boolean(status?.wsStats?.lastError));
  const wsLiveRoute = $derived(
    wsEnabled && (status?.effectiveRoute === "tg-ws-proxy" || status?.effectiveRoute === "ws"),
  );
  const wsVerified = $derived(
    wsEnabled && !hasWsError && wsLiveRoute && (status?.wsStats?.activeTunnels ?? 0) > 0,
  );
  const wsPingOk = $derived(typeof wsPingMs === "number" && Number.isFinite(wsPingMs));
  const activeProxyPingMs = $derived(
    typeof activeProxyEntry?.lastPingMs === "number" && Number.isFinite(activeProxyEntry.lastPingMs)
      ? activeProxyEntry.lastPingMs
      : null,
  );
  const proxyActiveRoute = $derived(
    !wsEnabled && proxyEnabled && Boolean(activeProxyEntry) && status?.effectiveRoute === "proxy",
  );
  const advancedActiveCount = $derived.by(() => {
    if (!effective) return 0;
    let n = 0;
    if ((effective.tgWsProxyDcMap ?? "").trim().length > 0) n += 1;
    if (effective.proxyRotationEnabled) n += 1;
    if (effective.mediaRouteMode && effective.mediaRouteMode !== "same") n += 1;
    if ((effective.dohProvider ?? 0) !== 0) n += 1;
    if ((effective.ipStrategy ?? 0) !== 0) n += 1;
    if (effective.bypassProxyOnVpn) n += 1;
    if (effective.blockArchiveAutoDownload) n += 1;
    return n;
  });

  const heroTitle = $derived.by(() => {
    if (hasWsError) return "WS-обход включён, есть сбой";
    if (status?.vpnBypassed) return "Обход через системный VPN";
    if (wsVerified) return "Встроенный WS-обход активен";
    if (wsEnabled) return "WS-обход включён";
    if (proxyEnabled && activeProxyEntry) {
      return `Прокси: ${activeProxyEntry.label || `${activeProxyEntry.host}:${activeProxyEntry.port}`}`;
    }
    if (proxyEnabled) return "Прокси включён — выберите сервер";
    return "Обычное подключение";
  });

  const heroDesc = $derived.by(() => {
    if (hasWsError) return "Не удалось получить ответ MTProto через WebSocket. Проверьте сеть или откройте подробности ниже.";
    if (status?.vpnBypassed) return "Обнаружен активный системный VPN — прокси временно обходится автоматически.";
    if (wsEnabled && proxyEnabled) return "WS-обход работает в приоритете; выбранный прокси из списка остаётся в резерве.";
    if (wsVerified) return "Есть активный WebSocket-туннель к серверам Telegram.";
    if (wsEnabled && wsPingOk) return `Последний тест WS успешен (${wsPingMs} мс). Активный WS-маршрут сейчас не подтверждён.`;
    if (wsEnabled) return "WS-обход включён — нажмите «Тест WS» для проверки.";
    if (proxyEnabled && activeProxyEntry) {
      const ping = activeProxyPingMs !== null ? ` · последний пинг ${activeProxyPingMs} мс` : " · нажмите «Обновить» для проверки";
      return `${kindLabel(activeProxyEntry.kind)} (${activeProxyEntry.host}:${activeProxyEntry.port})${ping}`;
    }
    if (proxyEnabled) return "Добавьте сервер или импортируйте ссылку vless://, hy2://, tg://proxy ниже.";
    return "Прямое соединение с серверами Telegram без обхода и прокси.";
  });

  const MODE_ORDER: readonly ("direct" | "ws" | "proxy")[] = ["direct", "ws", "proxy"];
  const activeModeKey = $derived<"direct" | "ws" | "proxy">(
    connectionMode === "direct" ? "direct" : connectionMode === "proxy" ? "proxy" : "ws",
  );
  let modeTileEls = $state<Partial<Record<"direct" | "ws" | "proxy", HTMLButtonElement>>>({});

  function onModeKeydown(event: KeyboardEvent, current: "direct" | "ws" | "proxy") {
    const idx = MODE_ORDER.indexOf(current);
    let nextIdx = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (idx + 1) % MODE_ORDER.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx = (idx - 1 + MODE_ORDER.length) % MODE_ORDER.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = MODE_ORDER.length - 1;
    }
    if (nextIdx === -1) return;
    event.preventDefault();
    const nextMode = MODE_ORDER[nextIdx];
    modeTileEls[nextMode]?.focus();
    chooseMode(nextMode);
  }

  function chooseMode(target: "direct" | "ws" | "proxy") {
    if (busy || !effective) return;
    // Pass persisted DC map so switching high-level modes never saves unsaved advanced edits.
    const persistedDcMap = effective.tgWsProxyDcMap ?? "";
    void runAction(async () => {
      wsPingMs = undefined;
      let latest = effective;
      if (target === "direct") {
        if (latest.tgWsProxyEnabled) {
          latest = await api.netSetTgWsProxy(false, persistedDcMap);
          applyUpdated(latest, false);
        }
        if (latest.proxyEnabled) {
          latest = await api.netSetProxyEnabled(false);
          applyUpdated(latest, false);
        }
      } else if (target === "ws") {
        if (!latest.tgWsProxyEnabled) {
          latest = await api.netSetTgWsProxy(true, persistedDcMap);
          applyUpdated(latest, false);
        }
        if (latest.proxyEnabled) {
          latest = await api.netSetProxyEnabled(false);
          applyUpdated(latest, false);
        }
      } else {
        if (latest.tgWsProxyEnabled) {
          latest = await api.netSetTgWsProxy(false, persistedDcMap);
          applyUpdated(latest, false);
        }
        if (!latest.proxyEnabled) {
          latest = await api.netSetProxyEnabled(true);
          applyUpdated(latest, false);
        }
      }
    });
  }

  function runQuickCheck() {
    if (busy) return;
    if (wsEnabled) testTgWs();
    else if (proxyEnabled && (effective?.proxies?.length ?? 0) > 0) pingAllProxies();
    else void refreshStatus();
  }
</script>

{#if errorMsg}
  <p class="net-err" role="alert">
    <Icon name="alert-triangle" size={15} tone="danger" />
    <span>{errorMsg}</span>
  </p>
{/if}

<div class="net-group">
  <!-- 1. Hero Connection Status -->
  <section
    class="net-hero"
    class:is-ok={wsVerified || proxyActiveRoute}
    class:is-err={hasWsError}
    aria-label="Статус подключения"
  >
    <div class="net-hero-main">
      <span
        class="net-cat-ico lg"
        class:tone-emerald={wsVerified || proxyActiveRoute}
        class:tone-cyan={wsEnabled && !wsVerified && !hasWsError}
        class:tone-rose={hasWsError}
        class:tone-blue={!wsEnabled && !proxyEnabled && !hasWsError}
        class:tone-amber={proxyEnabled && !proxyActiveRoute && !wsEnabled && !hasWsError}
        aria-hidden="true"
      >
        <Icon name={hasWsError ? "alert-triangle" : wsEnabled ? "wifi" : proxyEnabled ? "server" : "globe"} size={20} />
      </span>
      <div class="net-hero-copy">
        <div class="net-hero-title-row">
          <span class="net-hero-title">{heroTitle}</span>
          <span class="net-route-pill" class:ok={wsVerified || proxyActiveRoute} class:err={hasWsError}>
            {routeLabel(status?.effectiveRoute)}
          </span>
          {#if wsPingMs !== undefined}
            <span class="net-route-pill" class:ok={wsPingMs !== null} class:err={wsPingMs === null}>
              {wsPingMs === null ? "нет ответа" : `${wsPingMs} мс`}
            </span>
          {/if}
          {#if status?.vpnActive}
            <span class="net-route-pill">VPN</span>
          {/if}
        </div>
        <p class="net-hero-desc">{heroDesc}</p>
      </div>
      <button
        type="button"
        class="ghost net-check-btn"
        onclick={runQuickCheck}
        disabled={busy}
        use:squish={{ scale: 0.96 }}
        use:glassShine
      >
        <span class="net-btn-ico" class:spinning={busy} aria-hidden="true">
          <Icon name={busy ? "loading-ring" : "activity"} size={14} />
        </span>
        <span>{wsEnabled ? "Тест WS" : "Обновить"}</span>
      </button>
    </div>

    {#if hasWsError}
      <div class="net-inline-alert" role="alert">
        <Icon name="alert-triangle" size={14} tone="danger" />
        <span>WS: {status?.wsStats?.lastError}</span>
      </div>
    {/if}

    <details class="net-diag">
      <summary class="net-diag-summary">
        <Icon name="info" size={13} />
        <span>Техническая сводка</span>
        <span class="net-diag-chev" aria-hidden="true"><Icon name="chevron-down" size={13} /></span>
      </summary>
      <div class="net-status-line">
        <span>Маршрут: {routeLabel(status?.effectiveRoute)}</span>
        {#if status?.mediaRoute && status.mediaRoute !== "same"}
          <span>· Файлы: {routeLabel(status.mediaRoute)}</span>
        {/if}
        {#if status?.wsStats}
          <span>· WS с ответом: {status.wsStats.wsConnections}</span>
          <span>· Туннелей: {status.wsStats.activeTunnels}</span>
          {#if status.wsStats.tcpFallbacks > 0}
            <span>· TCP-резерв: {status.wsStats.tcpFallbacks}</span>
          {/if}
          {#if status.wsStats.lastDc > 0}
            <span>· DC{status.wsStats.lastDc}</span>
          {/if}
          {#if status.wsStats.lastRoute}
            <span>· {status.wsStats.lastRoute}</span>
          {/if}
        {/if}
        {#if (status?.stallEvents ?? 0) > 0}
          <span>· Сбоев: {status?.stallEvents}</span>
        {/if}
        {#if wsPingMs !== undefined}
          <span>· Тест WS: {wsPingMs === null ? "нет ответа MTProto" : `${wsPingMs} мс`}</span>
        {/if}
      </div>
      {#if status?.wsStats?.probeSummary}
        <p class="net-probe-summary">{status.wsStats.probeSummary}</p>
      {/if}
    </details>
  </section>

  <!-- 2. Simple 3-Mode Connection Chooser -->
  <div class="net-section-block">
    <div class="net-section-label">
      <span>Способ подключения</span>
      {#if connectionMode === "mixed"}
        <span class="net-badge net-badge-warn">Настроено вручную · приоритет у WS</span>
      {/if}
    </div>
    <div class="net-mode-grid" role="radiogroup" aria-label="Способ подключения">
      <button
        type="button"
        role="radio"
        aria-checked={connectionMode === "direct"}
        tabindex={activeModeKey === "direct" ? 0 : -1}
        class="net-mode-tile"
        class:active={connectionMode === "direct"}
        disabled={busy || !effective}
        bind:this={modeTileEls.direct}
        use:squish={{ scale: 0.98 }}
        use:glassShine
        onkeydown={(e) => onModeKeydown(e, "direct")}
        onclick={() => chooseMode("direct")}
      >
        <span class="net-cat-ico tone-blue" aria-hidden="true"><Icon name="globe" size={16} /></span>
        <span class="net-mode-name">Напрямую</span>
        <span class="net-mode-note">Без обхода, если Telegram открывается сам</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={connectionMode === "ws" || connectionMode === "mixed"}
        tabindex={activeModeKey === "ws" ? 0 : -1}
        class="net-mode-tile"
        class:active={connectionMode === "ws" || connectionMode === "mixed"}
        disabled={busy || !effective}
        bind:this={modeTileEls.ws}
        use:squish={{ scale: 0.98 }}
        use:glassShine
        onkeydown={(e) => onModeKeydown(e, "ws")}
        onclick={() => chooseMode("ws")}
      >
        <div class="net-mode-top">
          <span class="net-cat-ico tone-emerald" aria-hidden="true"><Icon name="wifi" size={16} /></span>
          <span class="net-rec-pill">Реком.</span>
        </div>
        <span class="net-mode-name">WS-обход</span>
        <span class="net-mode-note">Встроенный обход блокировок в 1 клик</span>
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={connectionMode === "proxy"}
        tabindex={activeModeKey === "proxy" ? 0 : -1}
        class="net-mode-tile"
        class:active={connectionMode === "proxy"}
        disabled={busy || !effective}
        bind:this={modeTileEls.proxy}
        use:squish={{ scale: 0.98 }}
        use:glassShine
        onkeydown={(e) => onModeKeydown(e, "proxy")}
        onclick={() => chooseMode("proxy")}
      >
        <span class="net-cat-ico tone-indigo" aria-hidden="true"><Icon name="server" size={16} /></span>
        <span class="net-mode-name">Свой прокси</span>
        <span class="net-mode-note">VLESS, Hysteria2, SOCKS5 или MTProto</span>
      </button>
    </div>
  </div>

  <!-- Quick WS Toggle Row (preserves explicit direct switch & accessible label) -->
  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="net-row-title-wrap">
        <span class="net-cat-ico tone-emerald" aria-hidden="true"><Icon name="zap" size={16} /></span>
        <div class="pref-copy">
          <span class="pref-title">Встроенный TG WS-Proxy</span>
          <span class="pref-note">Подключается к серверам Telegram через WebSocket без сторонних VPN</span>
        </div>
      </div>
      <label class="net-switch-label" aria-label="Встроенный TG WS-Proxy">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={wsEnabled}
          disabled={busy || !effective}
          onchange={(e) => toggleTgWs(e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={wsEnabled} aria-hidden="true"></span>
      </label>
    </div>
  </div>

  <!-- 3. Proxy Servers Card -->
  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="net-row-title-wrap">
        <span class="net-cat-ico tone-indigo" aria-hidden="true"><Icon name="server" size={16} /></span>
        <div class="pref-copy">
          <span class="pref-title">
            Прокси
            {#if effective?.proxies?.length}
              <span class="net-count-pill">{effective.proxies.length}</span>
            {/if}
          </span>
          <span class="pref-note">VLESS, Hysteria2, SOCKS5, MTProto</span>
        </div>
      </div>
      <label class="net-switch-label" aria-label="Включить мульти-прокси">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={proxyEnabled}
          disabled={busy || !effective}
          onchange={(e) => toggleProxyMaster(e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={proxyEnabled} aria-hidden="true"></span>
      </label>
    </div>

    <div class="net-actions net-pad">
      <button
        type="button"
        class="ghost net-icon-btn"
        aria-expanded={showAddForm}
        use:squish={{ scale: 0.96 }}
        use:glassShine
        onclick={() => (showAddForm = !showAddForm)}
      >
        <span class="net-swap-ico" class:flipped={showAddForm} aria-hidden="true">
          <span class="swap-a"><Icon name="plus" size={14} /></span>
          <span class="swap-b"><Icon name="minus" size={14} /></span>
        </span>
        <span>{showAddForm ? "Скрыть" : "Добавить"}</span>
      </button>
      <button
        type="button"
        class="ghost net-icon-btn"
        aria-expanded={showImport}
        use:squish={{ scale: 0.96 }}
        use:glassShine
        onclick={() => (showImport = !showImport)}
      >
        <Icon name="download" size={14} />
        <span>Импорт</span>
      </button>
      <button
        type="button"
        class="ghost net-icon-btn"
        use:squish={{ scale: 0.96 }}
        use:glassShine
        onclick={pingAllProxies}
        disabled={busy || !(effective?.proxies?.length)}
      >
        <Icon name="activity" size={14} />
        <span>Проверить</span>
      </button>
      {#if (effective?.proxies?.length ?? 0) > 1}
        <button
          type="button"
          class="ghost net-icon-btn"
          use:squish={{ scale: 0.96 }}
          use:glassShine
          onclick={rotateNow}
          disabled={busy}
        >
          <Icon name="zap" size={14} />
          <span>Выбрать лучший</span>
        </button>
      {/if}
    </div>

    {#if showAddForm}
      <div class="net-subform">
        <div class="net-row-inline">
          <select
            class="os-select"
            bind:value={newKind}
            aria-label="Тип прокси"
            onchange={(e) => {
              const kind = e.currentTarget.value as ProxyKind;
              if (kind === "vless" || kind === "hysteria2" || kind === "webProxy") newPort = "443";
              else if (kind === "socks5") newPort = "1080";
            }}
          >
            <option value="socks5">SOCKS5</option>
            <option value="vless">VLESS (TCP / WS + TLS)</option>
            <option value="hysteria2">Hysteria2 (QUIC / H3)</option>
            <option value="mtproto">MTProto (dd / ee)</option>
            <option value="webProxy">WebProxy (HTTPS/WSS)</option>
          </select>
          <input class="os-input net-flex-input" bind:value={newLabel} placeholder="Название" aria-label="Название прокси" />
        </div>
        <div class="net-row-inline">
          <input class="os-input net-flex-input" bind:value={newHost} placeholder="Хост" aria-label="Хост прокси" />
          <input class="os-input net-port" bind:value={newPort} placeholder="Порт" aria-label="Порт прокси" inputmode="numeric" />
        </div>
        {#if newKind === "socks5"}
          <div class="net-row-inline">
            <input class="os-input net-flex-input" bind:value={newUser} placeholder="Логин" aria-label="Логин SOCKS5" />
            <input class="os-input net-flex-input" type="password" bind:value={newPass} placeholder="Пароль" aria-label="Пароль SOCKS5" />
          </div>
        {:else if newKind === "vless"}
          <input class="os-input" bind:value={newUser} placeholder="UUID" aria-label="UUID VLESS" />
          <div class="net-row-inline">
            <select class="os-select" bind:value={newTransport} aria-label="Транспорт VLESS">
              <option value="tcp">TCP</option>
              <option value="ws">WebSocket</option>
            </select>
            <select class="os-select" bind:value={newSecurity} aria-label="Шифрование VLESS">
              <option value="tls">TLS</option>
              <option value="none">Без TLS</option>
            </select>
            <input class="os-input net-flex-input" bind:value={newSni} placeholder="SNI" aria-label="SNI VLESS" />
          </div>
          {#if newTransport === "ws"}
            <div class="net-row-inline">
              <input class="os-input net-flex-input" bind:value={newPath} placeholder="Путь WS" aria-label="Путь WebSocket" />
              <input class="os-input net-flex-input" bind:value={newWsHost} placeholder="WS Host" aria-label="Заголовок Host для WebSocket" />
            </div>
          {/if}
          <div class="net-row-inline">
            <input class="os-input net-flex-input" bind:value={newAlpn} placeholder="ALPN" aria-label="ALPN" />
            <label class="net-inline-check">
              <span>Самоподписанный TLS</span>
              <input type="checkbox" class="sr-only-input" bind:checked={newInsecure} />
              <span class="os-switch" class:on={newInsecure} aria-hidden="true"></span>
            </label>
          </div>
        {:else if newKind === "hysteria2"}
          <input class="os-input" type="password" bind:value={newPass} placeholder="Пароль" aria-label="Пароль Hysteria2" />
          <div class="net-row-inline">
            <input class="os-input net-flex-input" bind:value={newSni} placeholder="SNI" aria-label="SNI Hysteria2" />
            <label class="net-inline-check">
              <span>Самоподписанный TLS</span>
              <input type="checkbox" class="sr-only-input" bind:checked={newInsecure} />
              <span class="os-switch" class:on={newInsecure} aria-hidden="true"></span>
            </label>
          </div>
        {:else}
          <input
            class="os-input"
            bind:value={newSecret}
            placeholder={newKind === "mtproto" ? "Секрет (dd… или ee…)" : "Секрет (hex или base64)"}
            aria-label="Секрет прокси"
          />
        {/if}
        <button type="button" class="net-primary-btn" onclick={submitAddProxy} disabled={busy || !newHost.trim()}>
          Сохранить
        </button>
      </div>
    {/if}

    {#if showImport}
      <div class="net-subform">
        <textarea
          class="os-input net-textarea"
          rows="3"
          bind:value={importDraft}
          placeholder="Вставьте vless://, hysteria2://, hy2://, tg://socks, tg://proxy, socks5:// или Base64 список"
        ></textarea>
        <button type="button" class="net-primary-btn" onclick={submitImport} disabled={busy || !importDraft.trim()}>
          Импортировать
        </button>
      </div>
    {/if}

    {#if effective?.proxies?.length}
      {@const wsOverridesPool = Boolean(effective.tgWsProxyEnabled)}
      {#if wsOverridesPool && effective.proxyEnabled}
        <p class="net-override-note net-pad-row">
          Встроенный TG WS-Proxy имеет приоритет — выбранный прокси из пула сейчас в резерве.
        </p>
      {/if}
      <div class="net-list">
        {#each effective.proxies as p (p.id)}
          {@const selected = effective.activeProxyId === p.id}
          {@const active = !wsOverridesPool && effective.proxyEnabled && selected}
          <div class="net-proxy-item" class:active>
            <button type="button" class="net-proxy-main" onclick={() => selectProxy(p.id)} disabled={busy}>
              <span class="net-badge">{kindLabel(p.kind)}</span>
              {#if p.insecure}
                <span class="net-badge net-badge-warn" title="Проверка TLS-сертификата отключена">без проверки TLS</span>
              {/if}
              {#if wsOverridesPool && effective.proxyEnabled && selected}
                <span class="net-badge net-badge-muted">перекрыт WS</span>
              {/if}
              <span class="net-proxy-label">{p.label || `${p.host}:${p.port}`}</span>
              <span class="net-ping" class:ok={p.lastPingMs !== null}>
                {p.lastPingMs !== null ? `${p.lastPingMs} мс` : p.lastCheckedAt ? "offline" : "—"}
              </span>
            </button>
            <button type="button" class="ghost net-mini" onclick={() => pingProxy(p.id)} disabled={busy} title="Пинг">
              Пинг
            </button>
            <button type="button" class="ghost danger net-mini" onclick={() => deleteProxy(p.id)} disabled={busy} aria-label="Удалить" title="Удалить">
              <Icon name="delete" size={14} tone="solid" />
            </button>
          </div>
        {/each}
      </div>
    {:else if !showAddForm && !showImport}
      <p class="net-empty-hint">
        Серверов пока нет. Нажмите «Импорт», чтобы вставить ссылку <span class="mono">vless://</span>, <span class="mono">hy2://</span> или <span class="mono">tg://proxy</span>.
      </p>
    {/if}
  </div>

  <!-- 4. URL Subscriptions Card -->
  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="net-row-title-wrap">
        <span class="net-cat-ico tone-violet" aria-hidden="true"><Icon name="rss" size={16} /></span>
        <div class="pref-copy">
          <span class="pref-title">
            Подписки по URL
            {#if effective?.proxySubscriptions?.length}
              <span class="net-count-pill">{effective.proxySubscriptions.length}</span>
            {/if}
          </span>
          <span class="pref-note">Автообновление списка серверов с контролем трафика и срока</span>
        </div>
      </div>
      <div class="net-row-inline">
        <button
          type="button"
          class="ghost net-icon-btn"
          aria-expanded={showSubForm}
          use:squish={{ scale: 0.96 }}
          use:glassShine
          onclick={() => (showSubForm = !showSubForm)}
        >
          <span class="net-swap-ico" class:flipped={showSubForm} aria-hidden="true">
            <span class="swap-a"><Icon name="plus" size={14} /></span>
            <span class="swap-b"><Icon name="minus" size={14} /></span>
          </span>
          <span>{showSubForm ? "Скрыть" : "Подписка"}</span>
        </button>
        {#if effective?.proxySubscriptions?.length}
          <button
            type="button"
            class="ghost net-icon-btn"
            use:squish={{ scale: 0.96 }}
            use:glassShine
            onclick={refreshAllSubscriptions}
            disabled={busy}
          >
            <Icon name="refresh" size={13} />
            <span>Обновить все</span>
          </button>
        {/if}
      </div>
    </div>

    {#if showSubForm}
      <div class="net-subform">
        <input
          class="os-input"
          bind:value={subUrl}
          placeholder="URL подписки (https://...)"
          aria-label="URL подписки"
          spellcheck="false"
        />
        <div class="net-row-inline">
          <input class="os-input net-flex-input" bind:value={subName} placeholder="Название (необяз.)" />
          <select class="os-select" bind:value={subAutoHours} aria-label="Интервал автообновления подписки">
            <option value={0}>Вручную</option>
            <option value={6}>Каждые 6ч</option>
            <option value={12}>Каждые 12ч</option>
            <option value={24}>Каждые 24ч</option>
          </select>
        </div>
        <div class="net-row-inline">
          <input
            class="os-input net-flex-input"
            bind:value={subUa}
            placeholder="User-Agent (напр. v2rayNG/1.8.23)"
            aria-label="User-Agent подписки"
          />
          <label class="net-inline-check">
            <span>Передавать HWID</span>
            <input type="checkbox" class="sr-only-input" bind:checked={subSendHwid} />
            <span class="os-switch" class:on={subSendHwid} aria-hidden="true"></span>
          </label>
        </div>
        <button type="button" class="net-primary-btn" onclick={submitAddSubscription} disabled={busy || !subUrl.trim()}>
          Добавить и загрузить
        </button>
      </div>
    {/if}

    {#if effective?.proxySubscriptions?.length}
      <div class="net-list">
        {#each effective.proxySubscriptions as sub (sub.id)}
          {@const usedBytes = (sub.uploadBytes ?? 0) + (sub.downloadBytes ?? 0)}
          {@const pct = sub.totalBytes && sub.totalBytes > 0 ? Math.min(100, Math.round((usedBytes / sub.totalBytes) * 100)) : null}
          <div class="net-sub-item">
            <div class="net-sub-top">
              <span class="net-sub-name">{sub.name || sub.url}</span>
              <span class="net-badge">{sub.nodeCount} узл.</span>
              {#if sub.sendHwid}
                <span class="net-badge">HWID</span>
              {/if}
              <button type="button" class="ghost net-mini" onclick={() => refreshSubscription(sub.id)} disabled={busy}>
                Обновить
              </button>
              <button type="button" class="ghost danger net-mini" onclick={() => deleteSubscription(sub.id)} disabled={busy} aria-label="Удалить подписку" title="Удалить подписку">
                <Icon name="delete" size={14} tone="solid" />
              </button>
            </div>
            {#if pct !== null}
              <div class="net-sub-bar" aria-hidden="true">
                <span class="net-sub-bar-fill" style:width="{pct}%"></span>
              </div>
            {/if}
            <div class="net-sub-meta">
              {#if sub.totalBytes !== null}
                <span>Трафик: {formatBytes(usedBytes)} / {formatBytes(sub.totalBytes)}</span>
              {/if}
              <span>Срок: {formatExpire(sub.expireAt)}</span>
              {#if sub.autoUpdateHours > 0}
                <span>Авто: {sub.autoUpdateHours}ч</span>
              {/if}
            </div>
            {#if sub.lastError}
              <div class="net-sub-err">{sub.lastError}</div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <!-- 5. Collapsible Advanced Network Controls (calm for ordinary users, full power one click away) -->
  <details class="net-advanced">
    <summary class="net-advanced-summary">
      <div class="net-row-title-wrap">
        <span class="net-cat-ico tone-slate" aria-hidden="true"><Icon name="sliders" size={16} /></span>
        <div class="pref-copy">
          <span class="pref-title">
            Расширенные настройки
            {#if advancedActiveCount > 0}
              <span class="net-count-pill accent">{advancedActiveCount}</span>
            {/if}
          </span>
          <span class="pref-note">Ручные DC:IP, авто-ротация, маршрут медиа, DNS (DoH), VPN, защита загрузок и журнал</span>
        </div>
      </div>
      <span class="net-adv-chev" aria-hidden="true"><Icon name="chevron-down" size={16} /></span>
    </summary>

    <div class="net-advanced-body">
      <div class="card-group net-card">
        <div class="pref-stack">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-cyan" aria-hidden="true"><Icon name="wifi" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">Свои адреса DC:IP для WS-обхода</span>
              <span class="pref-note">Оставьте пустым для автоматического подбора адресов Telegram</span>
            </div>
          </div>
          <div class="net-row-inline">
            <input
              class="os-input net-flex-input"
              bind:value={dcMapDraft}
              oninput={() => (dcMapDirty = true)}
              placeholder="DC:IP через запятую (напр. 2:149.154.167.220)"
              aria-label="Свои DC:IP для TG WS-Proxy"
              spellcheck="false"
            />
            <button type="button" class="ghost" onclick={saveDcMap} disabled={busy}>Сохранить</button>
          </div>
        </div>

        <div class="pref-row net-head">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-amber" aria-hidden="true"><Icon name="zap" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">Авто-ротация при сбое</span>
              <span class="pref-note">Переключение на самый быстрый прокси из пула</span>
            </div>
          </div>
          <div class="net-row-inline">
            <select
              class="os-select"
              value={effective?.proxyRotationTimeoutSec ?? 10}
              aria-label="Таймаут авто-ротации"
              disabled={busy || !effective}
              onchange={(e) => updateAdvanced({ proxyRotationTimeoutSec: Number(e.currentTarget.value) })}
            >
              {#each [5, 10, 15, 30, 60] as sec (sec)}
                <option value={sec}>{sec}с</option>
              {/each}
            </select>
            <label class="net-switch-label" aria-label="Авто-ротация прокси">
              <input
                type="checkbox"
                class="sr-only-input"
                checked={Boolean(effective?.proxyRotationEnabled)}
                disabled={busy || !effective}
                onchange={(e) => updateAdvanced({ proxyRotationEnabled: e.currentTarget.checked })}
              />
              <span class="os-switch" class:on={Boolean(effective?.proxyRotationEnabled)} aria-hidden="true"></span>
            </label>
          </div>
        </div>
      </div>

      <div class="card-group net-card">
        <div class="pref-row net-head">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-blue" aria-hidden="true"><Icon name="route" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">Раздельный маршрут для файлов и медиа</span>
              <span class="pref-note">Отдельный транспорт для скачивания и загрузки фото, видео и документов</span>
            </div>
          </div>
          <select
            class="os-select"
            value={effective?.mediaRouteMode ?? "same"}
            aria-label="Маршрут для файлов и медиа"
            disabled={busy || !effective}
            onchange={(e) => {
              const mode = e.currentTarget.value;
              if (mode === "proxy") {
                const chosen =
                  effective?.proxies.find((p) => p.id === effective.mediaProxyId && p.enabled)?.id ||
                  effective?.proxies.find((p) => p.enabled)?.id ||
                  null;
                if (!chosen) {
                  mediaProxyHint = "Сначала добавьте прокси в пул выше.";
                  e.currentTarget.value = effective?.mediaRouteMode ?? "same";
                  return;
                }
                mediaProxyHint = "";
                setMediaRoute("proxy", chosen);
                return;
              }
              mediaProxyHint = "";
              setMediaRoute(mode, effective?.mediaProxyId ?? null);
            }}
          >
            <option value="same">Как основной трафик</option>
            <option value="direct">Напрямую</option>
            <option value="ws">Через TG WS-Proxy</option>
            <option value="proxy">Отдельный прокси</option>
          </select>
        </div>
        {#if mediaProxyHint}<p class="net-sub-err net-pad-row">{mediaProxyHint}</p>{/if}

        {#if effective?.mediaRouteMode === "proxy"}
          <div class="net-row-inline net-pad-row">
            <select
              class="os-select net-flex-input"
              value={effective.mediaProxyId ?? ""}
              aria-label="Прокси для файлов и медиа"
              disabled={busy}
              onchange={(e) => setMediaRoute("proxy", e.currentTarget.value || null)}
            >
              <option value="">Выберите прокси из пула…</option>
              {#each effective.proxies as p (p.id)}
                <option value={p.id} disabled={!p.enabled}>
                  [{kindLabel(p.kind)}] {p.label || `${p.host}:${p.port}`}{p.enabled ? "" : " (выключен)"}
                </option>
              {/each}
            </select>
          </div>
        {/if}
      </div>

      <div class="card-group net-card">
        <div class="pref-stack">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-indigo" aria-hidden="true"><Icon name="shield-check" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">DNS-over-HTTPS (DoH), IP и VPN</span>
              <span class="pref-note">Защита DNS-запросов и совместимость с системным VPN</span>
            </div>
          </div>
          <div class="net-row-inline">
            <select
              class="os-select"
              value={effective?.dohProvider ?? 0}
              aria-label="Провайдер DoH"
              disabled={busy || !effective}
              onchange={(e) => updateAdvanced({ dohProvider: Number(e.currentTarget.value) })}
            >
              <option value={0}>Системный DNS</option>
              <option value={1}>DoH: Авто (гонка)</option>
              <option value={2}>DoH: Cloudflare (1.1.1.1)</option>
              <option value={3}>DoH: Google (8.8.8.8)</option>
              <option value={4}>DoH: AdGuard</option>
              <option value={5}>DoH: DNS.SB</option>
              <option value={6}>DoH: Свой URL</option>
            </select>
            <select
              class="os-select"
              value={effective?.ipStrategy ?? 0}
              aria-label="Стратегия IP"
              disabled={busy || !effective}
              onchange={(e) => updateAdvanced({ ipStrategy: Number(e.currentTarget.value) })}
            >
              <option value={0}>IP: Авто (v4 приоритет)</option>
              <option value={1}>Только IPv4</option>
              <option value={2}>Только IPv6</option>
            </select>
          </div>
          {#if effective?.dohProvider === 6}
            <input
              class="os-input"
              value={effective.customDohUrl}
              placeholder="https://dns.example.com/dns-query"
              aria-label="Свой DoH URL"
              disabled={busy || !effective}
              onchange={(e) => updateAdvanced({ customDohUrl: e.currentTarget.value })}
            />
          {/if}
        </div>

        <label class="pref-row">
          <span class="pref-copy">
            <span class="pref-title">Обходить прокси при активном VPN</span>
            <span class="pref-note">
              Статус VPN: {status?.vpnActive ? "обнаружен активный VPN" : "не обнаружен"}
              {status?.vpnBypassed ? " (прокси временно обойдён)" : ""}
            </span>
          </span>
          <input
            type="checkbox"
            class="sr-only-input"
            checked={Boolean(effective?.bypassProxyOnVpn)}
            disabled={busy || !effective}
            onchange={(e) => updateAdvanced({ bypassProxyOnVpn: e.currentTarget.checked })}
          />
          <span class="os-switch" class:on={Boolean(effective?.bypassProxyOnVpn)} aria-hidden="true"></span>
        </label>
      </div>

      <div class="card-group net-card">
        <div class="pref-stack">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-rose" aria-hidden="true"><Icon name="download" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">Защита загрузок (Windows)</span>
              <span class="pref-note">Защита от случайного фонового скачивания опасных файлов</span>
            </div>
          </div>
        </div>
        <label class="pref-row">
          <span class="pref-copy">
            <span class="pref-title">Блокировать авто-скачивание .exe / скриптов</span>
            <span class="pref-note">Запрещает фоновую загрузку .exe, .msi, .bat, .ps1, .lnk, .vbs</span>
          </span>
          <input
            type="checkbox"
            class="sr-only-input"
            checked={effective?.blockDangerousAutoDownload ?? true}
            disabled={busy || !effective}
            onchange={(e) => toggleAutoDownloadSetting("blockDangerousAutoDownload", e.currentTarget.checked)}
          />
          <span class="os-switch" class:on={effective?.blockDangerousAutoDownload ?? true} aria-hidden="true"></span>
        </label>
        <div class="pref-row net-head">
          <div class="pref-copy">
            <span class="pref-title">Блокировать автозагрузку архивов</span>
            <span class="pref-note">Запрещает авто-кэширование .zip, .7z, .rar, .iso до ручного клика</span>
          </div>
          <label class="net-switch-label" aria-label="Блокировать автозагрузку архивов">
            <input
              type="checkbox"
              class="sr-only-input"
              checked={Boolean(effective?.blockArchiveAutoDownload)}
              disabled={busy || !effective}
              onchange={(e) => toggleAutoDownloadSetting("blockArchiveAutoDownload", e.currentTarget.checked)}
            />
            <span class="os-switch" class:on={Boolean(effective?.blockArchiveAutoDownload)} aria-hidden="true"></span>
          </label>
        </div>
      </div>

      <div class="card-group net-card">
        <div class="pref-row net-head">
          <div class="net-row-title-wrap">
            <span class="net-cat-ico tone-slate" aria-hidden="true"><Icon name="terminal" size={15} /></span>
            <div class="pref-copy">
              <span class="pref-title">Инспектор сети (в памяти)</span>
              <span class="pref-note">Последние 200 событий HTTP / WS / Proxy / DoH (ключи скрыты)</span>
            </div>
          </div>
          <button
            type="button"
            class="ghost"
            aria-expanded={showInspector}
            use:squish={{ scale: 0.96 }}
            onclick={() => {
              showInspector = !showInspector;
              if (showInspector) void refreshLogs();
            }}
          >
            {showInspector ? "Скрыть" : "Открыть"}
          </button>
        </div>

        {#if showInspector}
          <div class="net-row-inline net-pad-row">
            <input
              class="os-input net-flex-input"
              bind:value={logQuery}
              placeholder="Фильтр (http, ws, doh, 200...)"
              oninput={(e) => void refreshLogs((e.currentTarget as HTMLInputElement).value)}
            />
            <button type="button" class="ghost" onclick={() => void refreshLogs()}>Обновить</button>
            <button
              type="button"
              class="ghost"
              onclick={async () => {
                try {
                  ++logSeq;
                  await api.netLogsClear();
                  ++logSeq;
                  logs = [];
                } catch (err) {
                  errorMsg = err instanceof Error ? err.message : String(err);
                }
              }}
            >
              Очистить
            </button>
          </div>
          <div class="net-logs">
            {#if logs.length === 0}
              <div class="pref-note">Записей пока нет.</div>
            {:else}
              {#each logs as item (item.id)}
                <div class="net-log-row" class:fail={!item.ok}>
                  <span class="net-badge">{item.kind}:{item.method}</span>
                  <span class="net-log-target">{item.target}</span>
                  <span class="net-log-meta">
                    {item.status ?? "—"} · {item.durationMs}мс · {item.detail}
                  </span>
                </div>
              {/each}
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </details>
</div>

<style>
  .net-group {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .net-hero {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    border-radius: 16px;
    background: var(--bg-raised);
    border: 1px solid var(--contour-edge, var(--border));
    transition:
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      border-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      box-shadow var(--dur-ui, 155ms) var(--ease-ui, ease);
  }

  .net-hero.is-ok {
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--ok) 9%, transparent) 0%, transparent 58%),
      var(--bg-raised);
    border-color: var(--ok-border, color-mix(in srgb, var(--ok) 30%, transparent));
  }

  .net-hero.is-err {
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--danger) 10%, transparent) 0%, transparent 58%),
      var(--bg-raised);
    border-color: var(--danger-border, color-mix(in srgb, var(--danger) 35%, transparent));
  }

  .net-hero-main {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .net-hero-copy {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .net-hero-title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .net-hero-title {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--text);
  }

  .net-hero-desc {
    margin: 0;
    font-size: calc(12.2px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.4;
  }

  .net-route-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: color-mix(in srgb, var(--text) 8%, transparent);
    color: var(--text-dim);
    border: 1px solid var(--hairline);
  }

  .net-route-pill.ok {
    background: var(--ok-bg);
    color: var(--ok);
    border-color: var(--ok-border);
  }

  .net-route-pill.err {
    background: var(--danger-bg);
    color: var(--danger);
    border-color: var(--danger-border);
  }

  .net-check-btn,
  .net-icon-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .net-icon-btn[aria-expanded="true"] {
    background: color-mix(in srgb, var(--accent) 12%, rgb(var(--glass-rgb, 16 22 34) / 42%));
    border-color: color-mix(in srgb, var(--accent) 44%, var(--contour-edge, var(--border)));
  }

  .net-btn-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .net-btn-ico.spinning {
    animation: net-spin calc(760ms * var(--anim-speed-scale, 1)) linear infinite;
  }

  .net-swap-ico {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    flex: none;
  }

  .net-swap-ico > span {
    position: absolute;
    inset: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition:
      opacity calc(140ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease),
      transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .net-swap-ico .swap-a {
    opacity: 1;
    transform: scale(1) rotate(0deg);
  }

  .net-swap-ico .swap-b {
    opacity: 0;
    transform: scale(0.65) rotate(-45deg);
  }

  .net-swap-ico.flipped .swap-a {
    opacity: 0;
    transform: scale(0.65) rotate(45deg);
  }

  .net-swap-ico.flipped .swap-b {
    opacity: 1;
    transform: scale(1) rotate(0deg);
  }

  @keyframes net-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @keyframes net-reveal-in {
    from {
      opacity: 0;
      translate: 0 -6px;
      scale: 0.992;
    }
    to {
      opacity: 1;
      translate: 0 0;
      scale: 1;
    }
  }

  .net-inline-alert {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 10px;
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger);
    font-size: var(--fs-xs);
    line-height: 1.4;
    overflow-wrap: anywhere;
    animation: net-reveal-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .net-diag {
    border-top: 1px solid var(--hairline);
    padding-top: 8px;
  }

  .net-diag-summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-xs);
    color: var(--text-dim);
    cursor: pointer;
    list-style: none;
    user-select: none;
  }

  .net-diag-summary::-webkit-details-marker {
    display: none;
  }

  .net-diag-summary:hover {
    color: var(--text);
  }

  .net-diag-chev,
  .net-adv-chev {
    display: inline-flex;
    align-items: center;
    color: var(--text-dim);
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .net-diag[open] .net-diag-chev,
  .net-advanced[open] .net-adv-chev {
    transform: rotate(180deg);
  }

  .net-diag .net-status-line {
    padding-top: 6px;
  }

  .net-diag[open] > :not(summary) {
    animation: net-reveal-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .net-section-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .net-section-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 0 2px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .net-mode-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }

  @container settings-stage (max-width: 540px) {
    .net-mode-grid {
      grid-template-columns: 1fr;
    }
    .net-hero-main {
      flex-wrap: wrap;
    }
  }

  @media (max-width: 540px) {
    .net-mode-grid {
      grid-template-columns: 1fr;
    }
    .net-hero-main {
      flex-wrap: wrap;
    }
  }

  .net-mode-tile {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    padding: 12px 13px;
    border-radius: 14px;
    border: 1px solid var(--contour-edge, var(--border));
    background: var(--bg-raised);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition:
      border-color 160ms ease,
      background-color 160ms ease,
      box-shadow 180ms ease;
  }

  .net-mode-tile:hover:not(:disabled) {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 42%, var(--contour-edge, var(--border)));
    box-shadow: 0 3px 10px rgb(0 0 0 / 12%);
  }

  .net-mode-tile:hover:not(:disabled) .net-cat-ico,
  .net-mode-tile.active .net-cat-ico {
    transform: scale(1.06);
  }

  .net-mode-tile.active {
    background: color-mix(in srgb, var(--accent) 11%, var(--bg-raised));
    border-color: color-mix(in srgb, var(--accent) 68%, transparent);
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--accent) 26%, transparent),
      0 4px 12px color-mix(in srgb, var(--accent) 10%, transparent);
  }

  .net-mode-top {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .net-rec-pill {
    font-size: calc(10px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--ok-bg);
    color: var(--ok);
    border: 1px solid var(--ok-border);
  }

  .net-mode-name {
    font-size: calc(13.2px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
    line-height: 1.25;
  }

  .net-mode-note {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.35;
  }

  .net-row-title-wrap {
    display: flex;
    align-items: center;
    gap: 11px;
    min-width: 0;
    flex: 1;
  }

  .net-cat-ico {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    background: var(--cat-slate-bg, rgb(148 163 184 / 15%));
    color: var(--cat-slate-fg, #cbd5e1);
    transition:
      transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)),
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      color var(--dur-ui, 155ms) var(--ease-ui, ease);
  }

  .net-cat-ico.lg {
    width: 38px;
    height: 38px;
    border-radius: 12px;
  }

  .net-cat-ico.tone-blue { background: var(--cat-blue-bg); color: var(--cat-blue-fg); }
  .net-cat-ico.tone-indigo { background: var(--cat-indigo-bg); color: var(--cat-indigo-fg); }
  .net-cat-ico.tone-violet { background: var(--cat-violet-bg); color: var(--cat-violet-fg); }
  .net-cat-ico.tone-cyan { background: var(--cat-cyan-bg); color: var(--cat-cyan-fg); }
  .net-cat-ico.tone-emerald { background: var(--cat-emerald-bg); color: var(--cat-emerald-fg); }
  .net-cat-ico.tone-amber { background: var(--cat-amber-bg); color: var(--cat-amber-fg); }
  .net-cat-ico.tone-rose { background: var(--cat-rose-bg); color: var(--cat-rose-fg); }
  .net-cat-ico.tone-slate { background: var(--cat-slate-bg); color: var(--cat-slate-fg); }

  .net-count-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    margin-left: 5px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text-dim);
    vertical-align: middle;
  }

  .net-count-pill.accent {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent);
  }

  .net-empty-hint {
    margin: 0;
    padding: 0 14px 13px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.45;
  }

  .net-empty-hint .mono {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 0.94em;
    color: var(--text);
    opacity: 0.9;
  }

  .net-sub-bar {
    height: 4px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 10%, transparent);
    overflow: hidden;
  }

  .net-sub-bar-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width calc(320ms * var(--anim-speed-scale, 1)) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1));
  }

  .net-advanced {
    border-radius: 15px;
    border: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-raised) 76%, transparent);
    overflow: hidden;
  }

  .net-advanced-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    cursor: pointer;
    list-style: none;
    user-select: none;
    transition: background-color 140ms ease;
  }

  .net-advanced-summary::-webkit-details-marker {
    display: none;
  }

  .net-advanced-summary:hover {
    background: var(--bg-hover);
  }

  .net-advanced-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 4px 12px 12px;
    border-top: 1px solid var(--hairline);
  }

  .net-advanced[open] .net-advanced-body {
    animation: net-reveal-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .net-head {
    cursor: default;
  }

  .net-switch-label {
    display: inline-flex;
    align-items: center;
    cursor: pointer;
    flex: none;
  }

  .net-pad {
    padding: 10px 14px;
  }

  .net-pad-row {
    padding: 10px 14px;
  }

  .net-err {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 10px;
    padding: 9px 12px;
    border-radius: 11px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--danger);
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
  }

  .net-actions,
  .net-row-inline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .net-row-inline > button {
    white-space: nowrap;
    flex-shrink: 0;
  }

  .net-flex-input {
    flex: 1 1 160px;
    width: auto;
    min-width: 0;
  }

  .net-textarea {
    resize: vertical;
  }

  .net-port {
    flex: 0 0 86px;
    width: 86px;
  }

  .net-mini {
    min-height: 28px;
    padding: 4px 10px;
    font-size: var(--fs-xs);
  }

  .net-primary-btn {
    align-self: flex-start;
    padding: 6px 12px;
    font-size: var(--fs-sm);
  }

  .net-status-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    font-size: var(--fs-xs);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .net-badge {
    font-size: var(--fs-xs);
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--hairline);
    background: rgb(255 255 255 / 4%);
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }

  .net-subform {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px var(--row-pad-x, 12px);
    background: transparent;
    animation: net-reveal-in var(--dur-reveal, 200ms) var(--ease-out-expo, cubic-bezier(0.16, 1, 0.3, 1)) both;
  }

  .net-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 6px var(--row-pad-x, 12px);
  }

  .net-proxy-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 6px;
    border-radius: 10px;
    border: 1px solid transparent;
    transition:
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      border-color var(--dur-ui, 155ms) var(--ease-ui, ease);
  }

  .net-proxy-item:hover {
    background: var(--hover-quiet);
  }

  .net-proxy-item.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .net-proxy-main {
    flex: 1;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
    background: transparent;
    border: 0;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    font-size: var(--fs-sm);
    min-width: 0;
    padding: 2px 0;
    font-weight: 400;
  }

  .net-proxy-label {
    flex: 1 1 120px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .net-ping {
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .net-ping.ok {
    color: var(--ok);
  }

  .net-logs {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 0 var(--row-pad-x, 12px) 10px;
    max-height: 160px;
    overflow-y: auto;
    overscroll-behavior: contain;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: var(--fs-xs);
  }

  .net-log-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 5px 7px;
    border-radius: 8px;
    background: rgb(255 255 255 / 4%);
    border: 1px solid rgb(255 255 255 / 7%);
  }

  .net-log-row.fail {
    border-color: color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 10%, transparent);
  }

  .net-log-target {
    overflow-wrap: anywhere;
    color: var(--text);
  }

  .net-log-meta {
    color: var(--text-dim);
  }

  .net-inline-check {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    cursor: pointer;
    user-select: none;
  }

  .net-sub-item {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 9px;
    border-radius: 10px;
    background: rgb(255 255 255 / 4%);
    border: 1px solid rgb(255 255 255 / 8%);
    transition:
      background-color var(--dur-ui, 155ms) var(--ease-ui, ease),
      border-color var(--dur-ui, 155ms) var(--ease-ui, ease);
  }

  .net-sub-item:hover {
    border-color: color-mix(in srgb, var(--accent) 30%, rgb(255 255 255 / 14%));
  }

  .net-sub-top {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }

  .net-sub-name {
    flex: 1 1 140px;
    min-width: 0;
    font-size: var(--fs-sm);
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .net-sub-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .net-sub-err {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--danger);
  }

  .net-probe-summary,
  .net-override-note {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--text-dim);
  }

  .net-badge-warn {
    color: var(--warning-fg);
    border-color: color-mix(in srgb, var(--warning-border) 75%, transparent);
    background: color-mix(in srgb, var(--warning-bg) 42%, transparent);
  }

  .net-badge-muted {
    color: var(--text-dim);
  }

  :global(:root[data-theme="light"]) .net-badge {
    background: rgb(15 23 42 / 4%);
    border-color: var(--hairline);
  }

  :global(:root[data-theme="light"]) .net-badge-warn {
    color: var(--warning-fg);
    background: var(--warning-bg);
    border-color: var(--warning-border);
  }

  :global(:root[data-theme="light"]) .net-sub-item,
  :global(:root[data-theme="light"]) .net-log-row {
    background: rgb(15 23 42 / 4%);
    border-color: var(--hairline);
  }

  :global(:root[data-theme="light"]) .net-sub-item:hover {
    border-color: color-mix(in srgb, var(--accent) 42%, var(--hairline));
  }

  :global(:root[data-theme="light"]) .net-log-row.fail {
    border-color: color-mix(in srgb, var(--danger) 42%, transparent);
    background: color-mix(in srgb, var(--danger) 10%, rgb(255 255 255 / 72%));
  }

  .net-mode-tile:focus-visible,
  .net-diag-summary:focus-visible,
  .net-advanced-summary:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  :global(:root[data-reduced-motion="true"]) .net-hero,
  :global(:root[data-reduced-motion="true"]) .net-mode-tile,
  :global(:root[data-reduced-motion="true"]) .net-cat-ico,
  :global(:root[data-reduced-motion="true"]) .net-diag-chev,
  :global(:root[data-reduced-motion="true"]) .net-adv-chev,
  :global(:root[data-reduced-motion="true"]) .net-advanced-summary,
  :global(:root[data-reduced-motion="true"]) .net-swap-ico > span,
  :global(:root[data-reduced-motion="true"]) .net-sub-bar-fill,
  :global(:root[data-reduced-motion="true"]) .net-proxy-item,
  :global(:root[data-reduced-motion="true"]) .net-sub-item {
    transition: none;
  }

  :global(:root[data-reduced-motion="true"]) .net-subform,
  :global(:root[data-reduced-motion="true"]) .net-inline-alert,
  :global(:root[data-reduced-motion="true"]) .net-btn-ico.spinning,
  :global(:root[data-reduced-motion="true"]) .net-diag[open] > :not(summary),
  :global(:root[data-reduced-motion="true"]) .net-advanced[open] .net-advanced-body {
    animation: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .net-hero,
    .net-mode-tile,
    .net-cat-ico,
    .net-diag-chev,
    .net-adv-chev,
    .net-advanced-summary,
    .net-swap-ico > span,
    .net-sub-bar-fill,
    .net-proxy-item,
    .net-sub-item {
      transition: none;
    }

    .net-subform,
    .net-inline-alert,
    .net-btn-ico.spinning,
    .net-diag[open] > :not(summary),
    .net-advanced[open] .net-advanced-body {
      animation: none !important;
    }
  }
</style>
