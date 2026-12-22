<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onMount } from "svelte";
  import examplePlugin from "../../docs/plugins/context-actions.js?raw";
  import { settingVisible } from "./plugins/settingsSchema";
  import Icon, { type IconName } from "./Icon.svelte";
  import { floatingWindow } from "./floatingWindow";
  import { liquidGlass, squish } from "./liquidGlass";
  import { showToast } from "./notify.svelte";
  import { contextMenu, openMenu } from "./menu.svelte";
  import { trapFocusInContainer } from "./overlay";
  import { tokenizeCodeBlock } from "./codeHighlight";
  import { isBuiltinAyuFilter } from "./plugins/builtins";
  import type { RuleDiagnostic } from "./plugins/ayuFilter";
  import { pluginEngine } from "./plugins/engine.svelte";
  import { computePluginSha256, parsePluginManifest, scanPluginSource } from "./plugins/scanner";
  import Confirm from "./Confirm.svelte";
  import {
    PERMISSION_LABELS,
    PLUGIN_PROTECTION_LEVELS,
    type PluginPermission,
    type PluginProtectionLevel,
    type PluginSettingItem,
  } from "./plugins/types";
  import { saveSettings, settings } from "./settings.svelte";

  let { onclose }: { onclose: () => void } = $props();

  type Tab = "installed" | "install" | "logs" | "backup";
  const tabIcons: Record<Tab, IconName> = { installed: "puzzle", install: "plus", logs: "activity", backup: "database" };
  let activeTab = $state<Tab>("installed");
  let search = $state("");
  let box = $state<HTMLDivElement>();
  let body = $state<HTMLDivElement>();
  let invoker: HTMLElement | null = null;
  let busyIds = $state<string[]>([]);
  let alive = true;
  let settingButtonBusy = $state(false);
  let safeModeBusy = $state(false);

  // Subviews for per-plugin declarative settings, permissions, source viewer, or activity log
  let settingsPluginId = $state<string | null>(null);
  let settingsSchema = $state<PluginSettingItem[]>([]);
  let settingsLoading = $state(false);
  let settingsError = $state("");
  let permsPluginId = $state<string | null>(null);
  let sourcePluginId = $state<string | null>(null);
  let activityPluginId = $state<string | null>(null);
  let activityOnlyBlocked = $state(false);
  let sourceSha256 = $state("");
  let confirmExpandedPerms = $state(false);

  // Install tab state
  let draftSource = $state("");
  let draftSha256 = $state("");
  let selectedGrants = $state<Set<PluginPermission>>(new Set(["ui"]));
  let lastScannedId = $state("");
  let confirmInstallDeps = $state(false);
  let pendingDepToggle = $state<{ id: string; name: string; disabled: string[] } | null>(null);
  let pendingPluginRemoval = $state<{ id: string; name: string } | null>(null);
  let installBusy = $state(false);
  let installError = $state("");
  let fileInput = $state<HTMLInputElement>();

  // Backup tab state
  let backupJson = $state("");
  let backupBusy = $state(false);
  let backupError = $state("");
  let pendingBackupImport = $state<{
    rawJson: string;
    importedCount: number;
    addedCount: number;
    replacedCount: number;
    removedCount: number;
  } | null>(null);
  let undoBackupJson = $state("");

  const PROTECTION_LABELS: Record<PluginProtectionLevel, string> = {
    maximum: "Максимум",
    standard: "Стандарт",
    optimal: "Оптимально",
  };

  $effect(() => {
    const src = draftSource;
    const hasBlocklist = settings.pluginBlockedHashes.length > 0;
    draftSha256 = "";
    if (!hasBlocklist || !src.trim()) return;
    let alive = true;
    const timer = setTimeout(() => {
      void computePluginSha256(src).then((h) => {
        if (alive) draftSha256 = h;
      });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  const scanReport = $derived(
    scanPluginSource(draftSource, {
      level: settings.pluginProtectionLevel,
      blockedHashes: settings.pluginBlockedHashes,
      sha256: draftSha256 || undefined,
    }),
  );

  const scanDepStatus = $derived(
    scanReport.manifest.requires.length > 0
      ? pluginEngine.getDependencyStatus(scanReport.manifest.requires, scanReport.manifest.id)
      : { missing: [], disabled: [], satisfied: [] },
  );

  $effect(() => {
    const rep = scanReport;
    const scanKey = rep.manifest.id
      ? `${rep.manifest.id}:${rep.manifest.permissions.join(",")}:${rep.manifest.requires.join(",")}`
      : "";
    if (scanKey && scanKey !== lastScannedId) {
      lastScannedId = scanKey;
      const existing = pluginEngine.plugins.find((p) => p.id === rep.manifest.id);
      if (existing) {
        const prevGranted = new Set(existing.grantedPermissions ?? existing.permissions);
        selectedGrants = new Set(rep.manifest.permissions.filter((perm) => prevGranted.has(perm)));
      } else {
        // Keep new installs least-privilege by default; every sensitive
        // capability must be selected deliberately by the user.
        selectedGrants = new Set<PluginPermission>(["ui"]);
      }
      confirmInstallDeps = false;
      confirmExpandedPerms = false;
    }
  });

  const filteredPlugins = $derived.by(() => {
    const q = search.trim().toLowerCase();
    if (!q) return pluginEngine.plugins;
    return pluginEngine.plugins.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q) ||
        p.author.toLowerCase().includes(q),
    );
  });

  const activeSettingsPlugin = $derived(
    settingsPluginId ? pluginEngine.plugins.find((p) => p.id === settingsPluginId) ?? null : null,
  );
  const activePermsPlugin = $derived(
    permsPluginId ? pluginEngine.plugins.find((p) => p.id === permsPluginId) ?? null : null,
  );
  const activeSourcePlugin = $derived(
    sourcePluginId ? pluginEngine.plugins.find((p) => p.id === sourcePluginId) ?? null : null,
  );
  const activeActivityPlugin = $derived(
    activityPluginId ? pluginEngine.plugins.find((p) => p.id === activityPluginId) ?? null : null,
  );

  // Capture scroll before the list is unmounted. The browser can clamp scrollTop
  // as soon as a shorter detail page replaces it.
  let listScroll = 0;
  let returnAction: { id: string; selector: string } | null = null;
  function openDetail(id: string, page: "settings" | "permissions" | "source" | "activity") {
    listScroll = body?.scrollTop ?? 0;
    const selector = page === "settings" ? ".pm-settings-btn" : page === "permissions" ? ".pm-perm-summary" : ".pm-more-btn";
    returnAction = { id, selector };
    if (page === "settings") void openSettings(id);
    else if (page === "permissions") permsPluginId = id;
    else if (page === "source") sourcePluginId = id;
    else activityPluginId = id;
  }

  $effect(() => {
    const detail = settingsPluginId || permsPluginId || sourcePluginId || activityPluginId;
    const target = body;
    if (!target) return;
    const list = activeTab === "installed" && !detail;
    target.scrollTop = list ? listScroll : 0;
    if (!returnAction || document.querySelector(PRIORITY_OVERLAY_SELECTOR) || box?.closest("[inert]")) return;
    if (detail) {
      target.querySelector<HTMLButtonElement>(".pm-back")?.focus({ preventScroll: true });
    } else if (list) {
      const { id, selector } = returnAction;
      returnAction = null;
      const card = Array.from(target.querySelectorAll<HTMLElement>(".pm-card")).find((row) => row.dataset.pluginId === id);
      const control = card?.querySelector<HTMLButtonElement>(selector) ?? target.querySelector<HTMLInputElement>(".pm-search");
      control?.focus({ preventScroll: true });
    }
  });

  let showAllSourceLines = $state(false);
  let settingsSeq = 0;

  $effect(() => {
    const plugin = activeSourcePlugin;
    sourceSha256 = "";
    showAllSourceLines = false;
    if (!plugin) return;
    let alive = true;
    void computePluginSha256(plugin.source).then((h) => {
      if (alive) sourceSha256 = h;
    });
    return () => {
      alive = false;
    };
  });

  const sourceTotalLines = $derived(
    activeSourcePlugin ? activeSourcePlugin.source.split("\n").length : 0,
  );

  const highlightedSourceLines = $derived.by(() => {
    const plugin = activeSourcePlugin;
    if (!plugin) return [];
    const lines = plugin.source.split("\n");
    const cap = showAllSourceLines ? lines.length : Math.min(lines.length, 1500);
    const out: { num: number; tokens: ReturnType<typeof tokenizeCodeBlock> }[] = [];
    for (let i = 0; i < cap; i++) {
      out.push({ num: i + 1, tokens: tokenizeCodeBlock(lines[i] ?? "", "js") });
    }
    return out;
  });

  const isSourceHashBlocked = $derived(
    Boolean(sourceSha256) && settings.pluginBlockedHashes.includes(sourceSha256),
  );

  async function toggleBlockSourceHash() {
    if (!sourceSha256) return;
    if (settings.pluginBlockedHashes.includes(sourceSha256)) {
      settings.pluginBlockedHashes = settings.pluginBlockedHashes.filter((h) => h !== sourceSha256);
      showToast("SHA-256 хэш удалён из чёрного списка");
    } else {
      if (settings.pluginBlockedHashes.length >= 200) {
        showToast("Лимит чёрного списка (200 хэшей) достигнут — удалите старую запись");
        return;
      }
      settings.pluginBlockedHashes = [sourceSha256, ...settings.pluginBlockedHashes];
      showToast("SHA-256 хэш добавлен в чёрный список");
    }
    saveSettings();
    await pluginEngine.enforceBlockedHashes();
  }

  function setProtectionLevel(level: PluginProtectionLevel) {
    settings.pluginProtectionLevel = level;
    saveSettings();
    void pluginEngine.enforceBlockedHashes();
  }

  const PRIORITY_OVERLAY_SELECTOR =
    ".lock-overlay, .security-curtain, .hidden-pin-backdrop, [role='alertdialog']";

  onMount(() => {
    const blockedBySecurity = () => Boolean(document.querySelector(PRIORITY_OVERLAY_SELECTOR));
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!blockedBySecurity()) box?.focus();
    void pluginEngine.init();
    return () => {
      alive = false;
      settingsSeq += 1;
      filePickSeq += 1;
      if (invoker?.isConnected && !blockedBySecurity()) invoker.focus();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (contextMenu.items.length || contextMenu.strip || contextMenu.quickActions.length) return;
    if (box?.closest("[inert]")) return;
    // Yield keyboard handling when a higher-priority alertdialog or lock curtain is active.
    if (document.querySelector(PRIORITY_OVERLAY_SELECTOR)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (pendingDepToggle) {
        pendingDepToggle = null;
        return;
      }
      if (activityPluginId) {
        activityPluginId = null;
        activityOnlyBlocked = false;
        return;
      }
      if (sourcePluginId) {
        sourcePluginId = null;
        return;
      }
      if (permsPluginId) {
        permsPluginId = null;
        return;
      }
      if (settingsPluginId) {
        settingsPluginId = null;
        return;
      }
      onclose();
    } else if (event.key === "Tab") {
      trapFocusInContainer(event, box);
    }
  }

  async function togglePlugin(id: string, next: boolean, enableDependencies = false) {
    if (next && !enableDependencies) {
      const target = pluginEngine.plugins.find((p) => p.id === id);
      if (target) {
        const manifest = parsePluginManifest(target.source);
        const deps = pluginEngine.getDependencyStatus(manifest.requires, id);
        if (deps.missing.length > 0) {
          showToast(`Отсутствуют зависимости: ${deps.missing.join(", ")}`);
          return;
        }
        if (deps.disabled.length > 0) {
          pendingDepToggle = { id, name: target.name, disabled: deps.disabled };
          return;
        }
      }
    }
    if (busyIds.includes(id)) return;
    busyIds = [...busyIds, id];
    try {
      const updated = await pluginEngine.toggle(id, next, { enableDependencies });
      if (alive && next && !updated.enabled) showToast("Не удалось запустить плагин", "error");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      busyIds = busyIds.filter((busy) => busy !== id);
    }
  }

  async function togglePin(id: string, next: boolean) {
    if (busyIds.includes(id)) return;
    busyIds = [...busyIds, id];
    try {
      await pluginEngine.setPinned(id, next);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      busyIds = busyIds.filter((busy) => busy !== id);
    }
  }

  function requestPluginRemoval(id: string, name: string) {
    if (busyIds.includes(id)) return;
    pendingPluginRemoval = { id, name };
  }

  async function removePlugin(id: string): Promise<boolean> {
    if (busyIds.includes(id)) return false;
    busyIds = [...busyIds, id];
    try {
      await pluginEngine.remove(id);
      if (settingsPluginId === id) settingsPluginId = null;
      if (permsPluginId === id) permsPluginId = null;
      if (sourcePluginId === id) sourcePluginId = null;
      if (activityPluginId === id) {
        activityPluginId = null;
        activityOnlyBlocked = false;
      }
      showToast("Плагин удалён");
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      busyIds = busyIds.filter((busy) => busy !== id);
    }
  }

  async function confirmPluginRemoval() {
    const pending = pendingPluginRemoval;
    if (!pending) return;
    if (await removePlugin(pending.id) && pendingPluginRemoval?.id === pending.id) {
      pendingPluginRemoval = null;
    }
  }

  async function openSettings(id: string) {
    const seq = ++settingsSeq;
    settingsPluginId = id;
    savingSettings.clear();
    settingButtonBusy = false;
    settingsLoading = true;
    settingsError = "";
    settingsSchema = [];
    try {
      const result = await pluginEngine.loadPluginSettingsSchema(id);
      if (!alive || seq !== settingsSeq || settingsPluginId !== id) return;
      if (!result.ok) {
        settingsError = result.error || "Не удалось загрузить настройки плагина.";
      } else if (!result.stale) {
        settingsSchema = result.items;
        void pluginEngine.validateAyuFilter(id);
      }
    } catch (err) {
      if (alive && seq === settingsSeq && settingsPluginId === id) {
        settingsError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (alive && seq === settingsSeq && settingsPluginId === id) {
        settingsLoading = false;
      }
    }
  }

  // Blur saves a field just before the following button click. Its action must
  // run on the refreshed worker and must not copy the old value on a failed save.
  const savingSettings = new Set<Promise<boolean>>();
  function updatePluginSetting(id: string, key: string, value: unknown) {
    const seq = settingsSeq;
    const save = pluginEngine.setSetting(id, key, value).then(() => true, (err) => {
      if (alive && seq === settingsSeq && settingsPluginId === id) {
        showToast(err instanceof Error ? err.message : String(err), "error");
      }
      return false;
    });
    savingSettings.add(save);
    void save.finally(() => savingSettings.delete(save));
  }

  async function resetPluginSettings(id: string) {
    const seq = settingsSeq;
    const current = () => alive && seq === settingsSeq && settingsPluginId === id;
    try {
      await pluginEngine.resetSettings(id);
      if (!current()) return;
      showToast("Настройки сброшены");
      // A schema may compute defaults and options using the stored values.
      await openSettings(id);
    } catch (err) {
      if (current()) showToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  function ayuIssueText(issue: RuleDiagnostic): string {
    if (issue.kind === "syntax") return `Некорректное выражение (${issue.details})`;
    if (issue.kind === "probe-timeout") return "Превышено время проверки. Правило пропущено.";
    if (issue.kind === "worker-error") return "Ошибка при обработке. Правило пропущено.";
    return "Превышено время сопоставления. Правило пропущено.";
  }

  async function invokeSettingButton(id: string, buttonId: string) {
    if (settingButtonBusy || pluginEngine.safeMode) return;
    const seq = settingsSeq;
    const current = () => alive && settingsSeq === seq && settingsPluginId === id && !pluginEngine.safeMode;
    settingButtonBusy = true;
    try {
      if (savingSettings.size > 0) {
        const saved = await Promise.all(savingSettings);
        if (!current() || !saved.every(Boolean) || savingSettings.size > 0) return;
      }
      const result = await pluginEngine.invokeSettingButton(id, buttonId);
      if (!current() || !result) return;
      if (result.copyText) {
        try {
          await navigator.clipboard.writeText(result.copyText);
        } catch {
          if (current()) showToast("Не удалось скопировать текст", "error");
          return;
        }
      }
      if (current() && (result.toast || result.copyText)) showToast(result.toast || "Текст скопирован");
    } catch (err) {
      if (current()) showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      if (seq === settingsSeq) settingButtonBusy = false;
    }
  }

  async function toggleGrant(id: string, perm: PluginPermission, input: HTMLInputElement) {
    if (perm === "ui") return;
    try {
      await pluginEngine.setPermission(id, perm, input.checked);
    } catch (err) {
      if (!alive || permsPluginId !== id) return;
      input.checked = activePermsPlugin?.grantedPermissions.includes(perm) ?? false;
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  let filePickSeq = 0;

  async function handleInstall(enableAfterInstall = true) {
    if (installBusy) return;
    installError = "";
    installBusy = true;
    const src = draftSource;
    const depConfirm = confirmInstallDeps;
    const expandedPermsConfirmed = confirmExpandedPerms;
    const grants = Array.from(selectedGrants);
    if (!grants.includes("ui")) grants.unshift("ui");
    try {
      let sha = src === draftSource ? draftSha256 : "";
      if (settings.pluginBlockedHashes.length > 0 && src.trim()) {
        sha = await computePluginSha256(src);
        if (!alive || src !== draftSource) return;
        draftSha256 = sha;
      }
      const report = scanPluginSource(src, {
        level: settings.pluginProtectionLevel,
        blockedHashes: settings.pluginBlockedHashes,
        sha256: sha || undefined,
      });
      if (!report.valid) {
        installError = report.validationError || "Проверьте код плагина";
        return;
      }
      const existing = pluginEngine.plugins.find((p) => p.id === report.manifest.id);
      const prevGranted = existing ? (existing.grantedPermissions ?? existing.permissions) : [];
      const effectiveGrants = report.manifest.permissions.filter((perm) => grants.includes(perm));
      const newlyGrantedPerms = existing
        ? effectiveGrants.filter((perm) => !prevGranted.includes(perm))
        : [];
      if (existing && newlyGrantedPerms.length > 0 && !expandedPermsConfirmed) {
        installError = `Обновление расширяет права (${newlyGrantedPerms.map(permTitle).join(", ")}). Подтвердите изменения перед установкой.`;
        return;
      }
      const deps =
        report.manifest.requires.length > 0
          ? pluginEngine.getDependencyStatus(report.manifest.requires, report.manifest.id)
          : { missing: [], disabled: [], satisfied: [] };
      if (deps.missing.length > 0) {
        installError = `Отсутствуют зависимости: ${deps.missing.join(", ")}`;
        return;
      }
      if (enableAfterInstall && deps.disabled.length > 0 && !depConfirm) {
        installError = `Подтвердите включение зависимостей: ${deps.disabled.join(", ")}`;
        return;
      }
      filePickSeq += 1;
      const installed = await pluginEngine.installFromSource(src, grants, enableAfterInstall, {
        enableDependencies: enableAfterInstall && depConfirm,
      });
      if (!alive) return;
      if (draftSource === src) {
        draftSource = "";
        lastScannedId = "";
        confirmInstallDeps = false;
        confirmExpandedPerms = false;
      }
      activeTab = "installed";
      const status = existing ? "Плагин обновлён" : "Плагин установлен";
      if (!installed.enabled && enableAfterInstall) {
        showToast(`${status}, но его не удалось запустить`, "error");
      } else if (!installed.enabled) {
        showToast(`${status} (выключен)`);
      } else if (pluginEngine.safeMode) {
        showToast(`${status}. Запуск приостановлен в безопасном режиме`);
      } else {
        showToast(`${status} и включён`);
      }
    } catch (err) {
      installError = err instanceof Error ? err.message : String(err);
    } finally {
      installBusy = false;
    }
  }

  async function handleFilePick(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file || installBusy) return;
    const seq = ++filePickSeq;
    if (file.size > 256 * 1024) {
      installError = "Файл превышает лимит 256 КБ";
      return;
    }
    try {
      const text = await file.text();
      if (seq !== filePickSeq || installBusy) return;
      draftSource = text;
      installError = "";
    } catch {
      if (seq === filePickSeq && !installBusy) installError = "Не удалось прочитать файл плагина";
    }
  }

  async function handleExportBackup() {
    backupBusy = true;
    backupError = "";
    try {
      const raw = await pluginEngine.exportBackup();
      if (!alive) return;
      backupJson = raw;
      try {
        await navigator.clipboard.writeText(raw);
        if (alive) showToast("Копия настроек плагинов в буфере обмена");
      } catch {
        if (alive) showToast("Выделите и скопируйте JSON в поле ниже");
      }
    } catch (err) {
      backupError = err instanceof Error ? err.message : String(err);
    } finally {
      backupBusy = false;
    }
  }

  async function handleImportBackup() {
    if (!backupJson.trim()) {
      backupError = "Вставьте JSON бэкапа";
      return;
    }
    if (backupJson.length > 4 * 1024 * 1024) {
      backupError = "Бэкап превышает лимит 4 МБ";
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(backupJson);
    } catch {
      backupError = "Некорректный JSON бэкапа";
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { plugins?: unknown }).plugins)) {
      backupError = "В JSON не найден список плагинов";
      return;
    }
    const incoming = (parsed as { plugins: Array<Record<string, unknown>> }).plugins
      .filter((plugin) => plugin && typeof plugin === "object" && !Array.isArray(plugin) && typeof plugin.id === "string");
    const currentIds = new Set(pluginEngine.plugins.map((plugin) => plugin.id));
    const incomingIds = new Set(incoming.map((plugin) => plugin.id as string));
    const addedCount = [...incomingIds].filter((id) => !currentIds.has(id)).length;
    const replacedCount = [...incomingIds].filter((id) => currentIds.has(id)).length;
    const removedCount = [...currentIds].filter((id) => !incomingIds.has(id)).length;
    pendingBackupImport = {
      rawJson: backupJson,
      importedCount: incoming.length,
      addedCount,
      replacedCount,
      removedCount,
    };
    backupError = "";
  }

  async function confirmBackupImport() {
    const pending = pendingBackupImport;
    if (!pending) return;
    backupBusy = true;
    backupError = "";
    try {
      const previous = await pluginEngine.exportBackup();
      await pluginEngine.importBackup(pending.rawJson);
      if (!alive) return;
      undoBackupJson = previous;
      pendingBackupImport = null;
      activeTab = "installed";
      showToast("Бэкап восстановлен; плагины отключены до проверки");
    } catch (err) {
      backupError = err instanceof Error ? err.message : String(err);
    } finally {
      backupBusy = false;
    }
  }

  async function undoBackupImport() {
    if (!undoBackupJson || backupBusy) return;
    backupBusy = true;
    backupError = "";
    try {
      await pluginEngine.importBackup(undoBackupJson);
      if (!alive) return;
      undoBackupJson = "";
      showToast("Прежний список плагинов восстановлен без их запуска и разрешений");
    } catch (err) {
      backupError = err instanceof Error ? err.message : String(err);
    } finally {
      backupBusy = false;
    }
  }

  function permTitle(p: string): string {
    return PERMISSION_LABELS[p as PluginPermission]?.title ?? p;
  }

  function riskLabel(risk: "low" | "medium" | "high"): string {
    return risk === "high" ? "Высокий риск" : risk === "medium" ? "Средний риск" : "Низкий риск";
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="backdrop" onclick={onclose} role="presentation"></div>

<div
  class="modal plugins-modal glass-panel"
  role="dialog"
  aria-modal="true"
  aria-label="Плагины"
  tabindex="-1"
  bind:this={box}
  use:liquidGlass={{ radius: 22, tier: "panel" }}
  use:floatingWindow={{ key: "plugins", minWidth: 520, minHeight: 420 }}
>
  <header class="pm-head">
    <div class="pm-title-wrap">
      <Icon name="puzzle" size={18} />
      <h2>Плагины</h2>
      {#if pluginEngine.activeCount > 0 && !pluginEngine.safeMode}
        <span class="pm-pill">{pluginEngine.activeCount} актив.</span>
      {:else}
        <span class="pm-pill muted">{pluginEngine.safeMode ? "Приостановлены" : "Нет активных"}</span>
      {/if}
    </div>
    <div class="pm-head-actions">
      <label class="pm-safe-toggle" title="Отключает выполнение всех плагинов без удаления">
        <input
          type="checkbox"
          class="sr-only-input"
          checked={pluginEngine.safeMode}
          disabled={safeModeBusy}
          onchange={async (e) => {
            const next = e.currentTarget.checked;
            e.currentTarget.checked = pluginEngine.safeMode;
            safeModeBusy = true;
            try {
              await pluginEngine.setSafeMode(next);
              if (alive && !next && settingsPluginId) await openSettings(settingsPluginId);
            } catch (err) {
              if (alive) showToast(err instanceof Error ? err.message : String(err), "error");
            } finally {
              safeModeBusy = false;
            }
          }}
        />
        <span class="pm-safe-label">Безопасный режим</span>
        <span class="os-switch" class:on={pluginEngine.safeMode} aria-hidden="true"></span>
      </label>
      <button type="button" class="sheet-close-btn" aria-label="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </div>
  </header>

  <nav class="pm-tabs" aria-label="Разделы плагинов">
    {#each [
      ["installed", "Установленные", "Список"],
      ["install", "Установить", "Добавить"],
      ["logs", `Логи (${pluginEngine.logs.length})`, "Логи"],
      ["backup", "Бэкап", "Бэкап"],
    ] as [id, label, shortLabel] (id)}
      <button
        type="button"
        aria-current={activeTab === id ? "page" : undefined}
        aria-label={label}
        title={label}
        class="pm-tab"
        class:active={activeTab === id}
        use:squish={{ scale: 0.96 }}
        onclick={() => {
          if (activeTab !== id) listScroll = 0;
          returnAction = null;
          activeTab = id as Tab;
          settingsPluginId = null;
          permsPluginId = null;
          sourcePluginId = null;
          activityPluginId = null;
        }}
      >
        <Icon name={tabIcons[id as Tab]} size={16} tone="solid" />
        <span class="pm-tab-label">{label}</span>
        <span class="pm-tab-short">{shortLabel}</span>
      </button>
    {/each}
  </nav>

  <div class="pm-body" bind:this={body}>
    {#if activeSourcePlugin}
      <div class="pm-subview">
        <div class="pm-sub-head">
          <button type="button" class="ghost pm-back" onclick={() => (sourcePluginId = null)}><Icon name="back" size={14} tone="solid" /> Назад</button>
          <h3>Код: {activeSourcePlugin.name}</h3>
          {#if sourceSha256 && !activeSourcePlugin.builtin}
            <button
              type="button"
              class="ghost"
              class:danger={!isSourceHashBlocked}
              onclick={() => void toggleBlockSourceHash()}
            >
              {isSourceHashBlocked ? "Разблокировать хэш" : "Заблокировать хэш"}
            </button>
          {/if}
        </div>
        {#if sourceSha256}
          <div class="pm-hash-row">
            <span class="dim">SHA-256:</span>
            <code class="pm-hash-val" title={sourceSha256}>{sourceSha256}</code>
          </div>
        {/if}
        <div class="pm-code-view pm-code-lines" role="region" aria-label="Исходный код плагина">
          {#each highlightedSourceLines as line (line.num)}
            <div class="pm-code-line">
              <span class="pm-line-no">{line.num}</span>
              <span class="pm-line-code">{#if line.tokens.length === 0}&nbsp;{:else}{#each line.tokens as tok, idx (idx)}{#if tok.kind === "plain"}{tok.text}{:else}<span class={`tok-${tok.kind}`}>{tok.text}</span>{/if}{/each}{/if}</span>
            </div>
          {/each}
        </div>
        {#if !showAllSourceLines && sourceTotalLines > 1500}
          <div class="pm-hash-row">
            <span class="dim">Показаны первые 1500 из {sourceTotalLines} строк.</span>
            <button type="button" class="mini-btn" onclick={() => (showAllSourceLines = true)}>
              Показать все строки
            </button>
          </div>
        {/if}
      </div>
    {:else if activeActivityPlugin}
      {@const allEntries = pluginEngine.getActivity(activeActivityPlugin.id)}
      {@const entries = activityOnlyBlocked
        ? allEntries.filter(
            (e) =>
              (e.decision && e.decision !== "allow") ||
              e.kind === "sandbox" ||
              e.kind === "dlp" ||
              e.kind === "error",
          )
        : allEntries}
      <div class="pm-subview">
        <div class="pm-sub-head">
          <button type="button" class="ghost pm-back" onclick={() => { activityPluginId = null; activityOnlyBlocked = false; }}><Icon name="back" size={14} tone="solid" /> Назад</button>
          <h3>Аудит: {activeActivityPlugin.name}</h3>
          <div class="pm-audit-controls">
            <label class="pm-audit-filter">
              <input type="checkbox" class="sr-only-input" bind:checked={activityOnlyBlocked} />
              <span class="os-switch compact" class:on={activityOnlyBlocked} aria-hidden="true"></span>
              <span>Отказы/сбои</span>
            </label>
            <button
              type="button"
              class="ghost"
              disabled={allEntries.length === 0}
              onclick={() => pluginEngine.clearActivity(activeActivityPlugin.id)}
            >
              Очистить
            </button>
          </div>
        </div>
        {#if !activeActivityPlugin.enabled && activeActivityPlugin.crashStrikes >= 2}
          <div class="pm-banner warn">
            <strong>Авто-карантин:</strong> плагин остановлен после {activeActivityPlugin.crashStrikes} критических сбоев.
            {#if activeActivityPlugin.lastError} Причина: {activeActivityPlugin.lastError}{/if}
          </div>
        {/if}
        <p class="dim pm-audit-note">Фиксируются только метаданные вызовов (hook, решение, время). Текст сообщений, секреты и query-параметры URL не сохраняются.</p>
        {#if entries.length === 0}
          <p class="dim">{activityOnlyBlocked ? "Отказов и сбоев не зафиксировано." : "Для этого плагина событий пока не зафиксировано."}</p>
        {:else}
          <div class="pm-logs-list">
            {#each entries as entry (entry.id)}
              <div class="pm-log-row" data-level={entry.kind === "dlp" || entry.kind === "sandbox" || entry.decision === "deny" ? "warn" : entry.kind === "error" || entry.decision === "crash" || entry.decision === "timeout" || entry.decision === "schema" ? "error" : "info"}>
                <span class="pm-log-time">{new Date(entry.at).toLocaleTimeString()}</span>
                {#if entry.decision}
                  <span class="pm-decision-badge" data-decision={entry.decision}>{entry.decision.toUpperCase()}</span>
                {/if}
                <span class="pm-log-id">[{entry.hook ?? entry.kind}]</span>
                {#if entry.durationMs !== undefined}
                  <span class="pm-log-ms">{entry.durationMs} мс</span>
                {/if}
                <span class="pm-log-msg">{entry.detail}</span>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {:else if activePermsPlugin}
      <div class="pm-subview">
        <div class="pm-sub-head">
          <button type="button" class="ghost pm-back" onclick={() => (permsPluginId = null)}><Icon name="back" size={14} tone="solid" /> Назад</button>
          <h3>Разрешения: {activePermsPlugin.name}</h3>
          <button
            type="button"
            class="ghost danger"
            onclick={async () => {
              try {
                await pluginEngine.resetAllPermissions(activePermsPlugin.id);
                showToast("Все дополнительные разрешения сброшены");
              } catch (err) {
                showToast(err instanceof Error ? err.message : String(err));
              }
            }}
          >
            Сбросить все разрешения
          </button>
        </div>
        <div class="pm-perm-list">
          {#each activePermsPlugin.permissions as perm (perm)}
            {@const info = PERMISSION_LABELS[perm as PluginPermission]}
            {@const granted = activePermsPlugin.grantedPermissions.includes(perm)}
            <label class="pm-perm-row">
              <div class="pm-perm-copy">
                <span class="pm-perm-title">{info?.title ?? perm}</span>
                {#if info?.detail}<span class="pm-perm-sub">{info.detail}</span>{/if}
              </div>
              <input
                type="checkbox"
                class="sr-only-input"
                checked={granted}
                disabled={perm === "ui"}
                onchange={(event) => void toggleGrant(activePermsPlugin.id, perm as PluginPermission, event.currentTarget)}
              />
              <span class="os-switch" class:on={granted} aria-hidden="true"></span>
            </label>
          {/each}
        </div>
      </div>
    {:else if activeSettingsPlugin}
      <div class="pm-subview">
        <div class="pm-sub-head">
          <button type="button" class="ghost pm-back" onclick={() => (settingsPluginId = null)}><Icon name="back" size={14} tone="solid" /> Назад</button>
          <h3>Настройки: {activeSettingsPlugin.name}</h3>
          <button
            type="button"
            class="ghost"
            onclick={() => void resetPluginSettings(activeSettingsPlugin.id)}
          >
            Сбросить
          </button>
        </div>
        {#if pluginEngine.safeMode}
          <p class="dim">Настройки доступны после выключения безопасного режима.</p>
        {:else if settingsLoading}
          <p class="dim">Загрузка настроек…</p>
        {:else if settingsError}
          <div class="pm-settings-error" role="alert">
            <p class="pm-err-note">Не удалось загрузить настройки: {settingsError}</p>
            <button type="button" class="ghost" onclick={() => void openSettings(activeSettingsPlugin.id)}>
              Повторить
            </button>
          </div>
        {:else if settingsSchema.length === 0}
          <p class="dim">У этого плагина нет настраиваемых параметров.</p>
        {:else}
          <div class="pm-settings-list">
            {#each settingsSchema.filter((row) => settingVisible(row.when, settingsSchema, activeSettingsPlugin.settings)) as item (item)}
              {#if item.type === "header"}
                <h4 class="pm-set-header">{item.text}</h4>
              {:else if item.type === "divider"}
                <hr class="pm-set-divider" />
              {:else if item.type === "text"}
                <p class="pm-set-text">
                  {item.text}
                  {#if item.subtext}<span class="dim">{item.subtext}</span>{/if}
                </p>
              {:else if item.type === "switch"}
                {@const val = Boolean(activeSettingsPlugin.settings[item.key] ?? item.default ?? false)}
                <label class="pm-set-row">
                  <span>
                    <span class="pm-set-title">{item.text}</span>
                    {#if item.subtext}<span class="pm-set-sub">{item.subtext}</span>{/if}
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={val}
                    onchange={(e) => {
                      const requested = e.currentTarget.checked;
                      e.currentTarget.checked = val;
                      updatePluginSetting(activeSettingsPlugin.id, item.key, requested);
                    }}
                  />
                  <span class="os-switch" class:on={val} aria-hidden="true"></span>
                </label>
              {:else if item.type === "input"}
                {@const val = String(activeSettingsPlugin.settings[item.key] ?? item.default ?? "")}
                <label class="pm-set-col">
                  <span class="pm-set-title">{item.text}</span>
                  <input
                    class="os-input"
                    value={val}
                    placeholder={item.placeholder ?? ""}
                    onchange={(e) => void updatePluginSetting(activeSettingsPlugin.id, item.key, e.currentTarget.value)}
                  />
                </label>
              {:else if item.type === "textarea"}
                {@const val = String(activeSettingsPlugin.settings[item.key] ?? item.default ?? "")}
                {@const isAyuRules = item.key === "rules" && isBuiltinAyuFilter(activeSettingsPlugin)}
                <label class="pm-set-col">
                  <span class="pm-set-title">{item.text}</span>
                  <textarea
                    class="os-textarea"
                    rows={item.rows ?? 4}
                    value={val}
                    placeholder={item.placeholder ?? ""}
                    aria-describedby={isAyuRules ? "ayu-filter-diagnostics" : undefined}
                    onchange={(e) => void updatePluginSetting(activeSettingsPlugin.id, item.key, e.currentTarget.value)}
                  ></textarea>
                </label>
                {#if isAyuRules}
                  <div id="ayu-filter-diagnostics" aria-live="polite">
                    {#if pluginEngine.ayuFilterValidationFailed}
                      <p class="pm-err-note">Не удалось проверить правила фильтра.</p>
                    {/if}
                    {#if pluginEngine.ayuFilterDiagnostics.length > 0}
                      <ul class="pm-findings pm-err-note">
                        {#each pluginEngine.ayuFilterDiagnostics as issue (issue.line)}
                          <li>Строка {issue.line}. {ayuIssueText(issue)}</li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                {/if}
              {:else if item.type === "select"}
                {@const val = String(activeSettingsPlugin.settings[item.key] ?? item.default ?? item.options[0]?.value ?? "")}
                <label class="pm-set-row">
                  <span class="pm-set-title">{item.text}</span>
                  <select
                    class="os-select"
                    value={val}
                    onchange={(e) => void updatePluginSetting(activeSettingsPlugin.id, item.key, e.currentTarget.value)}
                  >
                    {#each item.options as opt (opt.value)}
                      <option value={opt.value}>{opt.label}</option>
                    {/each}
                  </select>
                </label>
              {:else if item.type === "slider"}
                {@const val = Number(activeSettingsPlugin.settings[item.key] ?? item.default ?? item.min)}
                <label class="pm-set-col">
                  <span class="pm-set-row-head">
                    <span class="pm-set-title">{item.text}</span>
                    <span class="dim">{val}</span>
                  </span>
                  <input
                    class="os-range"
                    use:rangeFill={[val, item.min, item.max, item.step ?? 1]}
                    type="range"
                    min={item.min}
                    max={item.max}
                    step={item.step ?? 1}
                    value={val}
                    onchange={(e) => void updatePluginSetting(activeSettingsPlugin.id, item.key, Number(e.currentTarget.value))}
                  />
                </label>
              {:else if item.type === "button"}
                <button
                  type="button"
                  class="ghost"
                  class:danger={item.danger}
                  disabled={!activeSettingsPlugin.enabled || settingButtonBusy}
                  title={activeSettingsPlugin.enabled ? undefined : "Сначала включите плагин"}
                  onclick={() => void invokeSettingButton(activeSettingsPlugin.id, item.id)}
                >
                  {item.text}
                </button>
              {/if}
            {/each}
          </div>
        {/if}
      </div>
    {:else if activeTab === "installed"}
      <div class="pm-toolbar">
        <input
          class="os-input pm-search"
          type="search"
          aria-label="Поиск плагинов"
          placeholder="Поиск плагинов…"
          bind:value={search}
        />
        <div class="pm-guard-seg" role="group" aria-label="Уровень защиты PluginGuard">
          {#each PLUGIN_PROTECTION_LEVELS as lvl (lvl)}
            <button
              type="button"
              class="pm-guard-btn"
              class:active={settings.pluginProtectionLevel === lvl}
              aria-pressed={settings.pluginProtectionLevel === lvl}
              onclick={() => setProtectionLevel(lvl)}
            >
              {PROTECTION_LABELS[lvl]}
            </button>
          {/each}
        </div>
      </div>

      {#if pluginEngine.safeMode}
        <div class="pm-banner warn">
          Безопасный режим приостановил выполнение всех плагинов.
        </div>
      {/if}

      <div class="pm-list">
        {#each filteredPlugins as plugin (plugin.id)}
          {@const stat = pluginEngine.stats[plugin.id]}
          {@const activityCount = pluginEngine.getActivity(plugin.id).length}
          {@const grantedPerms = plugin.permissions.filter((perm) => plugin.grantedPermissions.includes(perm)).length}
          <div class="pm-card" data-plugin-id={plugin.id} class:enabled={plugin.enabled && !pluginEngine.safeMode}>
            <div class="pm-card-top">
              <div class="pm-card-info">
                <div class="pm-card-title-row">
                  <span class="pm-card-name">{plugin.name}</span>
                  <span class="pm-ver">v{plugin.version}</span>
                  {#if plugin.builtin}<span class="pm-tag">Встроенный</span>{/if}
                  {#if plugin.pinned}<span class="pm-tag accent">Закреплён</span>{/if}
                  {#if plugin.crashStrikes > 0}
                    <span class="pm-tag danger">Сбои: {plugin.crashStrikes}/2</span>
                  {/if}
                </div>
                {#if plugin.description}
                  <p class="pm-card-desc">{plugin.description}</p>
                {/if}
                <div class="pm-meta-row">
                  <span class="dim">@{plugin.id} · {plugin.author}</span>
                  {#if stat && stat.calls > 0}
                    <span class="dim">· Вызовы: {stat.calls} ({stat.avgMs} мс)</span>
                  {/if}
                </div>
                {#if plugin.lastError}
                  <p class="pm-err-note">{plugin.lastError}</p>
                {/if}
              </div>
              <label class="pm-switch-wrap">
                <input
                  type="checkbox"
                  class="sr-only-input"
                  checked={plugin.enabled}
                  disabled={busyIds.includes(plugin.id)}
                  aria-label={`Включить ${plugin.name}`}
                  onchange={(e) => {
                    const requested = e.currentTarget.checked;
                    e.currentTarget.checked = plugin.enabled;
                    void togglePlugin(plugin.id, requested);
                  }}
                />
                <span class="os-switch" class:on={plugin.enabled} aria-hidden="true"></span>
              </label>
            </div>
            <div class="pm-card-actions">
              <button type="button" class="mini-btn pm-settings-btn" onclick={() => openDetail(plugin.id, "settings")}>Настройки</button>
              <button
                type="button"
                class="mini-btn pm-perm-summary"
                class:partial={grantedPerms < plugin.permissions.length}
                onclick={() => openDetail(plugin.id, "permissions")}
                title={plugin.permissions.length
                  ? plugin.permissions
                      .map((perm) => `${permTitle(perm)}${plugin.grantedPermissions.includes(perm) ? "" : " (нет)"}`)
                      .join(", ")
                  : "Плагин не запрашивает прав"}
              >
                {plugin.permissions.length === 0 ? "Без прав" : `Права: ${grantedPerms}/${plugin.permissions.length}`}
              </button>
              <button
                type="button"
                class="mini-btn pm-more-btn"
                use:squish={{ scale: 0.92 }}
                aria-haspopup="menu"
                aria-label={`Ещё действия для ${plugin.name}`}
                title="Ещё действия"
                onclick={(event) =>
                  openMenu(
                    event,
                    [
                      {
                        label: "Код",
                        icon: "code",
                        action: () => openDetail(plugin.id, "source"),
                      },
                      {
                        label: activityCount > 0 ? `Журнал (${activityCount})` : "Журнал",
                        icon: "info",
                        action: () => openDetail(plugin.id, "activity"),
                      },
                      {
                        label: plugin.pinned ? "Открепить" : "Закрепить",
                        disabled: busyIds.includes(plugin.id),
                        icon: plugin.pinned ? "unpin" : "pin",
                        action: () => void togglePin(plugin.id, !plugin.pinned),
                      },
                      ...(!plugin.builtin
                        ? [
                            {
                              label: "Удалить",
                              icon: "delete",
                              danger: true,
                              disabled: busyIds.includes(plugin.id),
                              action: () => requestPluginRemoval(plugin.id, plugin.name),
                            },
                          ]
                        : []),
                    ],
                    null,
                  )}
              >
                <Icon name="more" size={18} strokeWidth={2.8} tone="solid" />
              </button>
            </div>
          </div>
        {:else}
          <div class="pm-empty" role="status">
            <Icon name="search" size={22} />
            <span>Плагины не найдены</span>
            <button type="button" class="mini-btn" onclick={() => (search = "")}>Сбросить поиск</button>
          </div>
        {/each}
      </div>
    {:else if activeTab === "install"}
      <div class="pm-install">
        <div class="pm-install-head">
          <input
            type="file"
            accept=".js,.txt"
            tabindex="-1"
            aria-hidden="true"
            class="sr-only-input"
            bind:this={fileInput}
            onchange={handleFilePick}
          />
          <button type="button" class="ghost" disabled={installBusy} onclick={() => fileInput?.click()}>
            Выбрать файл…
          </button>
          {#if !draftSource.trim()}
            <button type="button" class="ghost" disabled={installBusy} onclick={() => {
              filePickSeq += 1;
              installError = "";
              draftSource = examplePlugin;
            }}>Загрузить пример</button>
          {/if}
          <span class="dim">Плагин работает отдельно от окна клиента</span>
        </div>

        <textarea
          class="os-textarea pm-code-input"
          rows={9}
          placeholder={`// @id my-plugin\n// @name Мой плагин\n// @version 1.0.0\n// @author User\n// @description Заменяет .hi на приветствие\n// @permissions ui, messages.send\nreturn {\n  onSendMessage(ctx) {\n    if (ctx.text === ".hi") return { action: "modify", text: "Привет!" };\n    return { action: "default" };\n  }\n};`}
          bind:value={draftSource}
          aria-label="Код плагина"
          readonly={installBusy}
          oninput={() => { filePickSeq += 1; installError = ""; }}
        ></textarea>

        {#if draftSource.trim()}
          {@const existingMatch = pluginEngine.plugins.find((p) => p.id === scanReport.manifest.id)}
          {@const existingRequested = existingMatch ? existingMatch.permissions : []}
          {@const existingGranted = existingMatch ? (existingMatch.grantedPermissions ?? existingMatch.permissions) : []}
          {@const newlyRequestedPerms = existingMatch
            ? scanReport.manifest.permissions.filter((perm) => !existingRequested.includes(perm))
            : []}
          {@const newlyGrantedPerms = existingMatch
            ? scanReport.manifest.permissions.filter(
                (perm) => (perm === "ui" || selectedGrants.has(perm)) && !existingGranted.includes(perm),
              )
            : []}
          {@const ungrantedNewRequests = newlyRequestedPerms.filter((perm) => !newlyGrantedPerms.includes(perm))}
          <div class="pm-scan-box">
            <div class="pm-scan-head">
              <strong>{scanReport.manifest.name}</strong>
              <span class="pm-risk" data-risk={scanReport.risk}>{riskLabel(scanReport.risk)}</span>
            </div>
            {#if !scanReport.valid && scanReport.validationError}
              <p class="pm-err-note">{scanReport.validationError}</p>
            {/if}
            {#if scanReport.findings.length > 0}
              <ul class="pm-findings">
                {#each scanReport.findings as f, i (i)}
                  <li class={f.severity}><strong>{f.pattern}:</strong> {f.reason}</li>
                {/each}
              </ul>
            {:else if scanReport.valid}
              <p class="pm-ok-note">Подозрительных вызовов не обнаружено.</p>
            {/if}

            {#if scanReport.manifest.permissions.length > 0}
              <div class="pm-grant-checks">
                {#each scanReport.manifest.permissions as perm (perm)}
                  <label class="pm-grant-check">
                    <input
                      type="checkbox"
                      checked={selectedGrants.has(perm)}
                      disabled={perm === "ui"}
                      onchange={(e) => {
                        const next = new Set(selectedGrants);
                        if (e.currentTarget.checked) next.add(perm);
                        else next.delete(perm);
                        selectedGrants = next;
                        confirmExpandedPerms = false;
                      }}
                    />
                    <span>{permTitle(perm)}</span>
                  </label>
                {/each}
              </div>
            {/if}

            {#if scanReport.manifest.requires.length > 0}
              <div class="pm-deps-box">
                <span class="pm-deps-label">Зависимости:</span>
                <div class="pm-chips">
                  {#each scanReport.manifest.requires as depId (depId)}
                    <span
                      class="pm-chip"
                      class:revoked={scanDepStatus.missing.includes(depId)}
                      class:warn-chip={scanDepStatus.disabled.includes(depId)}
                    >
                      @{depId}{scanDepStatus.missing.includes(depId) ? " (не найден)" : scanDepStatus.disabled.includes(depId) ? " (выкл)" : " (активен)"}
                    </span>
                  {/each}
                </div>
                {#if scanDepStatus.disabled.length > 0}
                  <label class="pm-grant-check">
                    <input type="checkbox" class="sr-only-input" bind:checked={confirmInstallDeps} />
                    <span class="os-switch compact" class:on={confirmInstallDeps} aria-hidden="true"></span>
                    <span>Включить требуемые плагины ({scanDepStatus.disabled.join(", ")})</span>
                  </label>
                {/if}
              </div>
            {/if}
            {#if existingMatch}
              <div class="pm-update-diff" class:expanded={newlyGrantedPerms.length > 0}>
                <span class="pm-deps-label">
                  Обновление @{existingMatch.id}: v{existingMatch.version} → v{scanReport.manifest.version}
                </span>
                {#if ungrantedNewRequests.length > 0}
                  <span class="dim">Новые запрошенные права в манифесте (не выданы):</span>
                  <div class="pm-chips">
                    {#each ungrantedNewRequests as np (np)}
                      <span class="pm-chip">+ {permTitle(np)}</span>
                    {/each}
                  </div>
                {/if}
                {#if newlyGrantedPerms.length > 0}
                  <div class="pm-chips">
                    {#each newlyGrantedPerms as np (np)}
                      <span class="pm-chip warn-chip">+ {permTitle(np)}</span>
                    {/each}
                  </div>
                  <label class="pm-grant-check">
                    <input type="checkbox" class="sr-only-input" bind:checked={confirmExpandedPerms} />
                    <span class="os-switch compact" class:on={confirmExpandedPerms} aria-hidden="true"></span>
                    <span>Подтвердить расширение прав ({newlyGrantedPerms.length})</span>
                  </label>
                {:else if newlyRequestedPerms.length === 0}
                  <span class="dim">Новых разрешений не запрошено.</span>
                {:else}
                  <span class="dim">Выдаваемые права не расширяются.</span>
                {/if}
              </div>
            {/if}
          </div>
        {/if}

        {#if installError}
          <p class="pm-err-note">{installError}</p>
        {/if}

        <div class="pm-install-foot">
          <button
            type="button"
            class="ghost"
            disabled={!scanReport.valid || installBusy || scanDepStatus.missing.length > 0}
            onclick={() => void handleInstall(false)}
          >
            Установить без включения
          </button>
          <button
            type="button"
            class="primary-btn"
            disabled={!scanReport.valid || installBusy || scanDepStatus.missing.length > 0 || (scanDepStatus.disabled.length > 0 && !confirmInstallDeps)}
            onclick={() => void handleInstall(true)}
          >
            {installBusy ? "Установка…" : "Установить и включить"}
          </button>
        </div>
      </div>
    {:else if activeTab === "logs"}
      <div class="pm-logs-head">
        <span class="dim">Запуск плагинов, изменения настроек и сбои</span>
        <button type="button" class="ghost" onclick={() => pluginEngine.clearLogs()} disabled={pluginEngine.logs.length === 0}>
          Очистить
        </button>
      </div>
      {#if pluginEngine.logs.length === 0}
        <p class="dim">Журнал событий пуст.</p>
      {:else}
        <div class="pm-logs-list">
          {#each pluginEngine.logs as entry (entry.id)}
            <div class="pm-log-row" data-level={entry.level}>
              <span class="pm-log-time">{new Date(entry.at).toLocaleTimeString()}</span>
              <span class="pm-log-id">[{entry.pluginId}]</span>
              <span class="pm-log-msg">{entry.message}</span>
            </div>
          {/each}
        </div>
      {/if}
    {:else if activeTab === "backup"}
      <div class="pm-backup">
        <p class="pm-muted">
          Восстановление заменит текущий список плагинов. Импортированные плагины будут отключены, а их права сброшены до повторной проверки.
        </p>
        <div class="pm-backup-actions">
          <button type="button" class="ghost" disabled={backupBusy} onclick={handleExportBackup}>
            Экспортировать JSON
          </button>
          <button type="button" class="primary-btn" disabled={backupBusy || !backupJson.trim()} onclick={handleImportBackup}>
            Проверить импорт
          </button>
          {#if undoBackupJson}
            <button type="button" class="ghost" disabled={backupBusy} onclick={undoBackupImport}>
              Отменить импорт
            </button>
          {/if}
        </div>
        {#if backupError}
          <p class="pm-err-note">{backupError}</p>
        {/if}
        <textarea
          class="os-textarea pm-code-input"
          rows={10}
          placeholder="Вставьте JSON резервной копии плагинов или нажмите «Экспортировать JSON»…"
          aria-label="Резервная копия плагинов"
          readonly={backupBusy}
          bind:value={backupJson}
        ></textarea>
      </div>
    {/if}
  </div>
</div>

{#if pendingDepToggle}
  {@const pending = pendingDepToggle}
  <Confirm
    title={`Включить зависимости для «${pending.name}»?`}
    text={`Плагин требует включить отключённые зависимости: ${pending.disabled.join(", ")}.`}
    confirmLabel="Включить всё"
    tone="primary"
    onconfirm={async () => {
      const id = pending.id;
      pendingDepToggle = null;
      await togglePlugin(id, true, true);
    }}
    oncancel={() => (pendingDepToggle = null)}
  />
{/if}

{#if pendingBackupImport}
  {@const pending = pendingBackupImport}
  <Confirm
    title="Заменить список плагинов?"
    text={`В бэкапе: ${pending.importedCount} плагинов. Добавится ${pending.addedCount}, заменится ${pending.replacedCount}, будет удалено ${pending.removedCount}. Запуск плагинов и их разрешения будут отключены; их можно проверить и включить отдельно после восстановления.`}
    confirmLabel="Заменить и отключить плагины"
    tone="primary"
    onconfirm={confirmBackupImport}
    oncancel={() => (pendingBackupImport = null)}
  />
{/if}

{#if pendingPluginRemoval}
  {@const pending = pendingPluginRemoval}
  <Confirm
    title="Удалить плагин?"
    text={`Плагин «${pending.name}» и его исходный код будут удалены с устройства. Продолжить?`}
    confirmLabel="Удалить плагин"
    tone="danger"
    onconfirm={confirmPluginRemoval}
    oncancel={() => (pendingPluginRemoval = null)}
  />
{/if}

<style>
  .pm-back {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .pm-settings-error {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 10px;
  }

  .backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 50);
    background: var(--scrim, rgba(5, 10, 18, 0.5));
  }
  .plugins-modal {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: calc(var(--z-modal, 50) + 1);
    isolation: isolate;
    container-type: inline-size;
    width: min(720px, calc(100vw - 32px));
    height: min(640px, calc(100vh - 40px));
    border-radius: var(--radius-sheet, 20px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    outline: none;
    color: var(--text);
  }
  .pm-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px var(--space-5, 20px);
    border-bottom: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
  }
  .pm-title-wrap {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .pm-title-wrap h2 {
    margin: 0;
    font-size: calc(16px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }
  .pm-pill {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    padding: 2px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--accent);
  }
  .pm-pill.muted {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text-dim);
  }
  .pm-head-actions {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .pm-safe-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .pm-tabs {
    display: flex;
    gap: 6px;
    padding: 10px var(--space-5, 20px) 8px;
    border-bottom: 1px solid color-mix(in srgb, var(--text) 8%, transparent);
  }
  .pm-tab {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-width: 0;
    overflow-wrap: anywhere;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    padding: 6px 12px;
    border-radius: 10px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }
  .pm-tab.active {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--text);
  }
  .pm-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 16px var(--space-5, 20px) var(--space-5, 20px);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .pm-toolbar {
    display: flex;
    gap: 8px;
  }
  .pm-search {
    flex: 1 1 auto;
    min-width: 0;
    width: auto;
  }
  .pm-banner.warn {
    padding: 8px 12px;
    border-radius: 10px;
    background: color-mix(in srgb, #f59e0b 16%, transparent);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
  }
  .pm-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pm-card {
    padding: 12px 14px;
    border-radius: 14px;
    background: color-mix(in srgb, var(--text) 5%, transparent);
    border: 1px solid color-mix(in srgb, var(--text) 9%, transparent);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pm-card.enabled {
    border-color: color-mix(in srgb, var(--accent) 42%, transparent);
  }
  .pm-card-top {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  .pm-card-info {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .pm-card-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pm-card, .pm-scan-box, .pm-err-note, .pm-logs-head {
    overflow-wrap: anywhere;
  }
  .pm-card-name {
    font-weight: 600;
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
  }
  .pm-ver {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .pm-tag {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    padding: 2px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 10%, transparent);
  }
  .pm-tag.accent {
    background: color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--accent);
  }
  .pm-tag.danger {
    background: color-mix(in srgb, var(--danger, #e55353) 20%, transparent);
    color: var(--danger, #ff7b7b);
  }
  .pm-card-desc {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .pm-meta-row {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pm-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: 2px;
  }
  .pm-chip {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    padding: 2px 7px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: color-mix(in srgb, var(--text) 8%, transparent);
  }
  .pm-chip.revoked {
    opacity: 0.45;
    text-decoration: line-through;
  }
  .pm-card-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .mini-btn {
    border: 0;
    padding: 4px 10px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--text) 9%, transparent);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
  }
  .mini-btn.danger {
    color: var(--danger, #ff7b7b);
  }
  .pm-perm-summary {
    font-variant-numeric: tabular-nums;
  }
  .pm-perm-summary.partial {
    color: var(--warning-fg, var(--text));
  }
  :global(:root[data-theme="light"]) .pm-perm-summary.partial {
    color: #8a5a00;
  }
  .pm-more-btn {
    margin-inline-start: auto;
    display: inline-grid;
    place-items: center;
    min-width: 32px;
    padding-inline: 8px;
  }
  .mini-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .pm-switch-wrap {
    cursor: pointer;
    align-self: flex-start;
  }
  .os-input,
  .os-textarea {
    background: color-mix(in srgb, var(--text) 7%, transparent);
    border: 1px solid color-mix(in srgb, var(--text) 14%, transparent);
    border-radius: 10px;
    padding: 7px 10px;
    color: var(--text);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }
  .pm-code-input,
  .pm-code-view {
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.45;
  }
  .pm-code-view {
    margin: 0;
    padding: 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--text) 6%, transparent);
    overflow: auto;
    overscroll-behavior: contain;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .pm-subview,
  .pm-install,
  .pm-backup,
  .pm-settings-list,
  .pm-perm-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pm-sub-head,
  .pm-install-head,
  .pm-logs-head,
  .pm-backup-actions,
  .pm-scan-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .pm-sub-head h3 {
    margin: 0;
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .pm-set-row,
  .pm-perm-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 10px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--text) 4%, transparent);
  }
  .pm-perm-row,
  .pm-set-row:has(.os-switch) {
    flex-wrap: nowrap;
  }
  .pm-perm-copy,
  .pm-set-row:has(.os-switch) > span:first-child {
    flex: 1;
    min-width: 0;
  }
  .pm-perm-row .os-switch,
  .pm-set-row .os-switch {
    flex: none;
  }
  .pm-set-col {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .pm-set-row-head {
    display: flex;
    justify-content: space-between;
  }
  .pm-set-header {
    margin: 6px 0 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-dim);
  }
  .pm-set-divider {
    border: 0;
    border-top: 1px solid color-mix(in srgb, var(--text) 10%, transparent);
    margin: 4px 0;
  }
  .pm-set-title,
  .pm-perm-title {
    display: block;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
  }
  .pm-set-sub,
  .pm-perm-sub {
    display: block;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }
  .pm-set-text {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pm-scan-box {
    padding: 10px 12px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--text) 5%, transparent);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .pm-risk {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    padding: 2px 8px;
    border-radius: 999px;
  }
  .pm-risk[data-risk="low"] {
    background: color-mix(in srgb, #22c55e 20%, transparent);
  }
  .pm-risk[data-risk="medium"] {
    background: color-mix(in srgb, #f59e0b 20%, transparent);
  }
  .pm-risk[data-risk="high"] {
    background: color-mix(in srgb, #ef4444 25%, transparent);
  }
  .pm-findings {
    margin: 0;
    padding-left: 18px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }
  .pm-grant-checks {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .pm-grant-check {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }
  .pm-err-note {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--danger, #ff7b7b);
  }
  .pm-ok-note {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--ok);
  }
  .pm-logs-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }
  .pm-log-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px 8px;
    padding: 4px 8px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--text) 4%, transparent);
  }
  .pm-log-row[data-level="error"] {
    background: color-mix(in srgb, #ef4444 15%, transparent);
  }
  .pm-log-row[data-level="warn"] {
    background: color-mix(in srgb, #f59e0b 15%, transparent);
  }
  .pm-log-time {
    flex: none;
    color: var(--text-dim);
  }
  .pm-log-id {
    flex: 0 1 auto;
    max-width: 100%;
    overflow-wrap: anywhere;
    color: var(--accent);
  }
  .pm-log-msg {
    flex: 1 1 180px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .ghost,
  .primary-btn {
    border: 0;
    border-radius: 10px;
    padding: 7px 14px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
  }
  .ghost {
    background: color-mix(in srgb, var(--text) 10%, transparent);
    color: var(--text);
  }
  .primary-btn {
    background: var(--accent);
    color: var(--accent-text);
  }
  .primary-btn:disabled,
  .ghost:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .sr-only-input:focus-visible ~ .os-switch {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .pm-guard-seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--text) 7%, transparent);
    flex-shrink: 0;
  }
  .pm-guard-btn {
    border: 0;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    padding: 4px 8px;
    border-radius: 8px;
    cursor: pointer;
  }
  .pm-guard-btn.active {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    color: var(--text);
    font-weight: 600;
  }
  .pm-hash-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
  }
  .pm-hash-val {
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    opacity: 0.85;
  }
  .pm-code-lines {
    font-family: "Cascadia Mono", Consolas, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.5;
    overflow: auto;
    padding: 8px 0;
    border-radius: 12px;
    background: color-mix(in srgb, var(--bg, #0d1117) 72%, #000);
  }
  .pm-code-line {
    display: flex;
    gap: 12px;
    padding: 0 12px;
    white-space: pre;
  }
  .pm-line-no {
    min-width: 4ch;
    text-align: right;
    color: var(--text-dim);
    opacity: 0.55;
    user-select: none;
  }
  .pm-line-code {
    flex: 1;
  }
  .pm-code-lines :global(.tok-kw) { color: #c792ea; }
  .pm-code-lines :global(.tok-str) { color: #c3e88d; }
  .pm-code-lines :global(.tok-num) { color: #f78c6c; }
  .pm-code-lines :global(.tok-cmt) { color: #697098; font-style: italic; }
  .pm-code-lines :global(.tok-fn) { color: #82aaff; }
  :global(:root[data-theme="light"]) .pm-code-lines {
    background: color-mix(in srgb, var(--bg-input) 88%, #eef2f7);
  }
  :global(:root[data-theme="light"]) .pm-code-lines :global(.tok-kw) { color: #7e22ce; }
  :global(:root[data-theme="light"]) .pm-code-lines :global(.tok-str) { color: #15803d; }
  :global(:root[data-theme="light"]) .pm-code-lines :global(.tok-num) { color: #c2410c; }
  :global(:root[data-theme="light"]) .pm-code-lines :global(.tok-cmt) { color: var(--text-dim); }
  :global(:root[data-theme="light"]) .pm-code-lines :global(.tok-fn) { color: #1d4ed8; }
  .ghost.danger {
    color: var(--danger, #ff7b7b);
  }
  .pm-deps-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 8px;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--text) 12%, transparent);
    background: rgb(255 255 255 / 3%);
  }
  :global(:root[data-theme="light"]) .pm-deps-box {
    background: rgb(15 23 42 / 4%);
  }
  .pm-deps-label {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }
  .pm-chip.warn-chip {
    border-color: color-mix(in srgb, var(--warning-border, #f59e0b) 65%, transparent);
    color: var(--warning-fg, #fbbf24);
  }
  .pm-head,
  .pm-title-wrap,
  .pm-head-actions,
  .pm-tabs,
  .pm-toolbar,
  .pm-card-top,
  .pm-set-row:not(:has(.os-switch)),
  .pm-sub-head,
  .pm-install-head,
  .pm-logs-head,
  .pm-backup-actions,
  .pm-scan-head {
    flex-wrap: wrap;
  }
  .pm-title-wrap,
  .pm-head-actions,
  .pm-card-info,
  .pm-set-col,
  .pm-hash-row,
  .pm-log-row {
    min-width: 0;
  }
  .pm-log-id {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .mini-btn,
  .pm-guard-btn {
    min-height: 28px;
  }
  .pm-set-row-head {
    gap: 8px;
  }
  .pm-set-title,
  .pm-perm-title,
  .pm-set-sub,
  .pm-perm-sub,
  .pm-set-text {
    overflow-wrap: anywhere;
  }
  .pm-hash-val {
    flex: 1 1 auto;
    min-width: 0;
  }
  .pm-guard-seg {
    max-width: 100%;
    flex-wrap: wrap;
  }
  .pm-empty {
    display: grid;
    justify-items: center;
    padding: 24px 0;
    gap: 10px;
    color: var(--text-dim);
  }
  .pm-tab:focus-visible,
  .pm-guard-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .pm-tab:not(.active):hover,
  .pm-guard-btn:not(.active):hover,
  .mini-btn:hover {
    background: color-mix(in srgb, var(--accent) 13%, transparent);
    color: var(--text);
  }
  .pm-guard-btn,
  .pm-set-row .os-select,
  .pm-settings-list button {
    max-width: 100%;
    overflow-wrap: anywhere;
  }
  @media (prefers-reduced-motion: no-preference) {
    :global(:root:not([data-reduced-motion="true"])) .pm-tab,
    :global(:root:not([data-reduced-motion="true"])) .mini-btn,
    :global(:root:not([data-reduced-motion="true"])) .pm-guard-btn {
      transition: color 120ms ease, background-color 145ms ease;
    }
  }
  @container (max-width: 570px) {
    .pm-head, .pm-body, .pm-tabs { padding-inline: 12px; }
    .pm-head { position: relative; gap: 7px; padding-block: 9px; }
    .pm-head-actions { justify-content: space-between; }
    .pm-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3px; padding-block: 6px; }
    .pm-tab { padding-inline: 4px; min-height: 32px; }
    .pm-body { padding-top: 10px; gap: 10px; }
    .pm-toolbar { display: grid; grid-template-columns: minmax(0, 1fr); }
    .pm-guard-seg { justify-content: stretch; }
    .pm-guard-btn { flex: auto; padding-inline: 4px; }
    .pm-card { padding: 10px; gap: 8px; }
    .pm-card-top { gap: 8px; }
  }
  @container (max-width: 480px) {
    .pm-head { padding-inline-end: 52px; }
    .pm-head-actions .sheet-close-btn { position: absolute; top: 7px; right: 10px; }
    .pm-head-actions, .pm-title-wrap { width: 100%; }
    .pm-safe-toggle { flex-wrap: wrap; }
  }
  @container (max-width: 345px) {
    .pm-tab { font-size: calc(12px * var(--text-scale, var(--scale, 1))); gap: 4px; }
    .pm-tab :global(svg) { display: none; }
    .mini-btn { padding-inline: 7px; }
    .pm-guard-btn { font-size: calc(11px * var(--text-scale, var(--scale, 1))); }
  }
  .pm-tab-short { display: none; }
  /* At large text sizes, keep a full-width title and the active section label.
     The other sections retain their icons, accessible names and tooltips. */
  @container (max-width: 22em) {
    .pm-sub-head h3 { order: -1; flex: 1 0 100%; }
    .pm-sub-head .ghost { max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
    .pm-tabs { display: flex; flex-wrap: nowrap; gap: 4px; }
    .pm-tab { min-height: 40px; min-width: 40px; padding: 4px; }
    .pm-tab.active { flex: 1; }
    .pm-tab :global(svg) { display: inline-block; width: 19px; height: 19px; flex-shrink: 0; }
    .pm-tab-label { display: none; }
    .pm-tab.active .pm-tab-short { display: inline; }
  }
  @container (max-width: 17em) {
    .pm-pill.muted { display: none; }
    .pm-head { gap: 4px; }
    .pm-title-wrap { line-height: 1.2; }
    .pm-safe-toggle { width: 100%; justify-content: space-between; }
    .pm-safe-label { min-width: 0; overflow-wrap: anywhere; }
  }
  :global(:root[data-reduced-motion="true"]) .os-switch,
  :global(:root[data-reduced-motion="true"]) .os-switch::after {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .os-switch,
    .os-switch::after {
      transition: none;
    }
  }
  .pm-audit-controls {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }

  .pm-audit-filter {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--fs-xs, 11.5px);
    color: var(--text-dim);
    cursor: pointer;
    user-select: none;
  }

  .pm-grant-check {
    position: relative;
    cursor: pointer;
  }

  .pm-audit-note {
    margin: 0 0 8px;
    font-size: var(--fs-xs, 11.5px);
  }

  .pm-decision-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
    flex-shrink: 0;
  }

  .pm-decision-badge[data-decision="deny"] {
    background: var(--warning-bg);
    color: var(--warning-fg);
  }

  .pm-decision-badge[data-decision="timeout"],
  .pm-decision-badge[data-decision="crash"],
  .pm-decision-badge[data-decision="schema"],
  .pm-decision-badge[data-decision="error"] {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--danger);
  }

  .pm-log-ms {
    font-size: 10.5px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .pm-update-diff {
    margin-top: 8px;
    padding: 9px 11px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--bg-raised) 70%, transparent);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .pm-update-diff.expanded {
    border-color: var(--warning-border);
    background: var(--warning-bg);
  }

  @media (forced-colors: active) {
    .pm-modal,
    .pm-card,
    .pm-banner,
    .pm-guard-seg,
    .pm-update-diff,
    .pm-log-row {
      border: 1px solid CanvasText;
      background: Canvas;
      color: CanvasText;
    }
    .pm-guard-btn.active,
    .pm-tab.active {
      border: 1px solid Highlight;
      background: Highlight;
      color: HighlightText;
    }
    button:focus-visible,
    input:focus-visible,
    select:focus-visible,
    textarea:focus-visible {
      outline: 2px solid Highlight;
      outline-offset: 2px;
    }
  }
</style>
