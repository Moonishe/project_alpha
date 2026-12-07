<script lang="ts">
  import { onMount } from "svelte";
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
  let subUa = $state("Kyus/0.1 (v2rayN-compatible)");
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

  async function refreshStatus() {
    const seq = ++statusSeq;
    try {
      const next = await api.netStatus();
      if (!netDestroyed && seq === statusSeq) status = next;
    } catch {
      // Optional in isolated DOM tests when mock isn't wired
    }
  }

  async function refreshLogs() {
    const seq = ++logSeq;
    const q = logQuery.trim() || undefined;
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
    if (effective) local = { ...effective, tgWsProxyEnabled: enabled };
    void runAction(async () => {
      try {
        wsPingMs = undefined;
        applyUpdated(await api.netSetTgWsProxy(enabled, dcMapDraft), true);
      } catch (err) {
        local = prevLocal;
        throw err;
      }
    });
  }

  function saveDcMap() {
    void runAction(async () => {
      wsPingMs = undefined;
      applyUpdated(await api.netSetTgWsProxy(Boolean(effective?.tgWsProxyEnabled), dcMapDraft), true);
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
    const parsedPort = Number.parseInt(newPort.trim(), 10);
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
    if (!route || route === "direct") return "напрямую";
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
</script>

{#if errorMsg}
  <p class="net-err" role="alert">{errorMsg}</p>
{/if}

<div class="net-group">
  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="pref-copy">
        <span class="pref-title">Встроенный TG WS-Proxy</span>
      </div>
      <label class="net-switch-label" aria-label="Встроенный TG WS-Proxy">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={Boolean(effective?.tgWsProxyEnabled)}
          disabled={busy || !effective}
          onchange={(e) => toggleTgWs(e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={Boolean(effective?.tgWsProxyEnabled)} aria-hidden="true"></span>
      </label>
    </div>

    <div class="net-status-line net-pad">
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
      <p class="net-probe-summary net-pad-row">{status.wsStats.probeSummary}</p>
    {/if}
    {#if effective?.tgWsProxyEnabled && status?.wsStats?.lastError}
      <p class="net-sub-err net-pad-row" role="alert">WS: {status.wsStats.lastError}</p>
    {/if}

    <div class="net-row-inline net-pad-row">
      <input
        class="os-input net-flex-input"
        bind:value={dcMapDraft}
        oninput={() => (dcMapDirty = true)}
        placeholder="DC:IP через запятую (напр. 2:149.154.167.220)"
        aria-label="Свои DC:IP для TG WS-Proxy"
        spellcheck="false"
      />
      <button type="button" class="ghost" onclick={saveDcMap} disabled={busy}>Сохранить</button>
      <button type="button" class="ghost" onclick={testTgWs} disabled={busy}>Тест WS</button>
    </div>
  </div>

  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="pref-copy">
        <span class="pref-title">Прокси</span>
        <span class="pref-note">VLESS, Hysteria2, SOCKS5, MTProto</span>
      </div>
      <label class="net-switch-label" aria-label="Включить мульти-прокси">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={Boolean(effective?.proxyEnabled)}
          disabled={busy || !effective}
          onchange={(e) => toggleProxyMaster(e.currentTarget.checked)}
        />
        <span class="os-switch" class:on={Boolean(effective?.proxyEnabled)} aria-hidden="true"></span>
      </label>
    </div>

    <div class="net-actions net-pad">
      <button type="button" class="ghost" onclick={() => (showAddForm = !showAddForm)}>
        {showAddForm ? "Скрыть" : "Добавить"}
      </button>
      <button type="button" class="ghost" onclick={() => (showImport = !showImport)}>
        Импорт
      </button>
      <button
        type="button"
        class="ghost"
        onclick={pingAllProxies}
        disabled={busy || !(effective?.proxies?.length)}
      >
        Проверить
      </button>
      {#if (effective?.proxies?.length ?? 0) > 1}
        <button type="button" class="ghost" onclick={rotateNow} disabled={busy}>
          Выбрать лучший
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
              <input type="checkbox" bind:checked={newInsecure} />
              <span>Самоподписанный TLS</span>
            </label>
          </div>
        {:else if newKind === "hysteria2"}
          <input class="os-input" type="password" bind:value={newPass} placeholder="Пароль" aria-label="Пароль Hysteria2" />
          <div class="net-row-inline">
            <input class="os-input net-flex-input" bind:value={newSni} placeholder="SNI" aria-label="SNI Hysteria2" />
            <label class="net-inline-check">
              <input type="checkbox" bind:checked={newInsecure} />
              <span>Самоподписанный TLS</span>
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
                <span class="net-badge net-badge-warn" title="Проверка TLS-сертификата отключена">без TLS</span>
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
            <button type="button" class="ghost danger net-mini" onclick={() => deleteProxy(p.id)} disabled={busy} title="Удалить">
              ×
            </button>
          </div>
        {/each}
      </div>
    {/if}

    <div class="pref-row net-head">
      <div class="pref-copy">
        <span class="pref-title">Авто-ротация при сбое</span>
        <span class="pref-note">Переключение на самый быстрый прокси из пула</span>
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
      <div class="pref-copy">
        <span class="pref-title">Подписки по URL</span>
        <span class="pref-note">Автообновление узлов VLESS / Hysteria2 / SOCKS5 с лимитом трафика и сроком</span>
      </div>
      <div class="net-row-inline">
        <button type="button" class="ghost" onclick={() => (showSubForm = !showSubForm)}>
          {showSubForm ? "Скрыть" : "+ Подписка"}
        </button>
        {#if effective?.proxySubscriptions?.length}
          <button type="button" class="ghost" onclick={refreshAllSubscriptions} disabled={busy}>
            Обновить все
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
            <input type="checkbox" bind:checked={subSendHwid} />
            <span>Передавать HWID</span>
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
              <button type="button" class="ghost danger net-mini" onclick={() => deleteSubscription(sub.id)} disabled={busy} title="Удалить подписку">
                ×
              </button>
            </div>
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

  <div class="card-group net-card">
    <div class="pref-row net-head">
      <div class="pref-copy">
        <span class="pref-title">Раздельный маршрут для файлов и медиа</span>
        <span class="pref-note">Отдельный транспорт для скачивания и загрузки фото, видео и документов</span>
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
      <span class="pref-title">DNS-over-HTTPS (DoH), IP и VPN</span>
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
      <span class="pref-title">Защита загрузок (Windows)</span>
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
      <div class="pref-copy">
        <span class="pref-title">Инспектор сети (в памяти)</span>
        <span class="pref-note">Последние 200 событий HTTP / WS / Proxy / DoH (ключи скрыты)</span>
      </div>
      <button
        type="button"
        class="ghost"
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
          oninput={() => void refreshLogs()}
        />
        <button type="button" class="ghost" onclick={() => void refreshLogs()}>Обновить</button>
        <button
          type="button"
          class="ghost"
          onclick={async () => {
            try {
              ++logSeq;
              await api.netLogsClear();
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

<style>
  .net-group {
    display: flex;
    flex-direction: column;
    gap: 14px;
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
    padding: 12px 14px;
  }

  .net-pad-row {
    padding: 12px 14px;
  }

  .net-err {
    margin: 0 0 8px;
    padding: 7px 10px;
    border-radius: 10px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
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
  }

  .net-proxy-item.active {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .net-proxy-main {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 8px;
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
    flex: 1;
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
    gap: 5px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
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
  }

  .net-sub-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .net-sub-name {
    flex: 1;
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
</style>
