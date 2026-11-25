<script module lang="ts">
  export const DEVICE_PRESETS = [
    { id: "default", label: "По умолчанию", deviceModel: "", systemVersion: "", appVersion: "" },
    {
      id: "iphone17pm",
      label: "iPhone 17 Pro Max (iOS 26)",
      deviceModel: "iPhone 17 Pro Max",
      systemVersion: "iOS 26.0",
      appVersion: "11.9",
    },
    {
      id: "iphone16pm",
      label: "iPhone 16 Pro Max (iOS 18.4)",
      deviceModel: "iPhone 16 Pro Max",
      systemVersion: "iOS 18.4",
      appVersion: "11.9",
    },
    {
      id: "ipadprom4",
      label: "iPad Pro M4 (iPadOS 18.4)",
      deviceModel: "iPad Pro (M4)",
      systemVersion: "iPadOS 18.4",
      appVersion: "11.9",
    },
    {
      id: "s25u",
      label: "Samsung Galaxy S25 Ultra (Android 15)",
      deviceModel: "Samsung Galaxy S25 Ultra",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "s24u",
      label: "Samsung Galaxy S24 Ultra (Android 15)",
      deviceModel: "Samsung Galaxy S24 Ultra",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "pixel9p",
      label: "Google Pixel 9 Pro (Android 15)",
      deviceModel: "Google Pixel 9 Pro",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "xiaomi15u",
      label: "Xiaomi 15 Ultra (HyperOS 2)",
      deviceModel: "Xiaomi 15 Ultra",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "oneplus13",
      label: "OnePlus 13 (OxygenOS 15)",
      deviceModel: "OnePlus 13",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "nothing3",
      label: "Nothing Phone (3) (Android 15)",
      deviceModel: "Nothing Phone (3)",
      systemVersion: "SDK 35",
      appVersion: "11.9.0",
    },
    {
      id: "mbpm4",
      label: "MacBook Pro M4 (macOS 15.4)",
      deviceModel: "MacBook Pro (M4)",
      systemVersion: "macOS 15.4",
      appVersion: "11.9",
    },
    {
      id: "win11",
      label: "Windows 11 · Telegram Desktop 5.13",
      deviceModel: "PC 64bit",
      systemVersion: "Windows 11",
      appVersion: "5.13.1",
    },
    {
      id: "linux_arch",
      label: "Linux Desktop (Arch x86_64)",
      deviceModel: "PC 64bit",
      systemVersion: "Linux Arch x86_64",
      appVersion: "5.13.1",
    },
    {
      id: "steamdeck",
      label: "Steam Deck (SteamOS)",
      deviceModel: "Steam Deck",
      systemVersion: "SteamOS 3.6",
      appVersion: "5.13.1",
    },
  ] as const;
</script>

<script lang="ts">
  import { onMount, tick } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import { liquidGlass, createPillSpring, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import { api, formatFileSize, type AppSettings, type Me, type SessionDeviceInfo } from "./ipc";
  import { overlayAboveDrawerOpen } from "./overlay";
  import NeuralTypingPreview from "./NeuralTypingPreview.svelte";
  import { CUSTOM_NEURAL_PRESET_ID, NEURAL_PRESETS, applyNeuralPreset } from "./neuralTyping";
  import {
    applyVisualSettings,
    pctToTextSize,
    saveSettings,
    settings as prefs,
    type AccentPalette,
    type Atmosphere,
    type BubbleRadius,
    type ChatWeekdayMode,
    type GlassTier,
    type LinkGuardMode,
    type ListDensity,
    type NeuralCursorStyle,
    type NeuralGlowColor,
    type UndoSendMode,
  } from "./settings.svelte";
  import type { Theme } from "./theme";

  export type SettingsTab =
    | "privacy"
    | "appearance"
    | "interface"
    | "tools"
    | "memory"
    | "account";

  export type SettingKey =
    | "ghostRead"
    | "ghostTyping"
    | "ghostOnline"
    | "saveDeleted"
    | "saveTtl"
    | "cacheRemovedChats"
    | "stripTrackingOnOpen"
    | "stripTrackingOnPaste"
    | "dateOfForwardedMsg"
    | "showResultsBeforeVoting"
    | "unlimitedPins"
    | "showSeconds"
    | "lazyAccounts";

  const SAVER = [
    {
      key: "avatars",
      title: "Фото на аватарках",
      note: "Без них — цветной кружок с буквой.",
    },
    {
      key: "autoloadImages",
      title: "Загружать картинки в чатах сами",
      note: "Без этого картинка и превью видео грузятся по клику.",
    },
    {
      key: "autoplayGifs",
      title: "Проигрывать GIF и видеостикеры",
      note: "Без этого они стоят на месте, пока не откроешь.",
    },
    {
      key: "customEmoji",
      title: "Кастомные эмодзи в реакциях",
      note: "Картинки таких реакций, по клику можно поставить такую же. Без этого — одна ✨ с общим числом.",
    },
    {
      key: "prefetchChats",
      title: "Подгружать верхние чаты заранее",
      note: "Десять верхних чатов открываются сразу, без ожидания сети.",
    },
  ] as const;

  const TABS: { id: SettingsTab; label: string }[] = [
    { id: "privacy", label: "Приватность" },
    { id: "appearance", label: "Оформление" },
    { id: "interface", label: "Интерфейс и папки" },
    { id: "tools", label: "Инструменты" },
    { id: "memory", label: "Память и сеть" },
    { id: "account", label: "Аккаунт и устройство" },
  ];

  const TIERS: { id: GlassTier; title: string; desc: string }[] = [
    {
      id: "realistic",
      title: "Реалистичный",
      desc: "Чёткое преломление краёв и хроматическая окантовка OriginOS 7.",
    },
    {
      id: "natural",
      title: "Естественный",
      desc: "Сбалансированное матовое стекло с мягким ореолом.",
    },
    {
      id: "soft",
      title: "Мягкий",
      desc: "Плотная дымка без линзового искажения для максимальной читаемости.",
    },
  ];

  const ATMOSPHERES: { id: Atmosphere; label: string }[] = [
    { id: "classic", label: "Классика" },
    { id: "aurora", label: "Аврора" },
    { id: "amber", label: "Янтарь" },
  ];

  const ACCENT_PALETTES_UI: { id: AccentPalette; label: string; swatch: string }[] = [
    { id: "glacier", label: "Глетчер", swatch: "#5ea5e8" },
    { id: "emerald", label: "Изумруд", swatch: "#3ecf8e" },
    { id: "violet", label: "Аметист", swatch: "#a78bfa" },
    { id: "amber", label: "Янтарь", swatch: "#f0a43c" },
    { id: "rose", label: "Роза", swatch: "#f47296" },
    { id: "graphite", label: "Графит", swatch: "#b6c2cf" },
  ];

  const BUBBLE_RADIUS_OPTIONS: { id: BubbleRadius; label: string }[] = [
    { id: "rounded", label: "Округлые" },
    { id: "modern", label: "Современные" },
    { id: "compact", label: "Компактные" },
  ];

  const LIST_DENSITY_OPTIONS: { id: ListDensity; label: string }[] = [
    { id: "comfortable", label: "Комфортная" },
    { id: "compact", label: "Компактная" },
  ];

  let {
    mode = "settings",
    me,
    version,
    theme,
    ontoggleTheme,
    privacy,
    autostart,
    cacheBytes,
    clearingMedia,
    filterDate,
    filterBusy,
    proxyDraft = $bindable(""),
    proxyBusy,
    deviceModelDraft = $bindable(""),
    systemVersionDraft = $bindable(""),
    appVersionDraft = $bindable(""),
    devicePreset = $bindable("default"),
    deviceDirty = $bindable(false),
    deviceBusy,
    confirmSignOut,
    ontoggleSetting,
    ontoggleAutostart,
    onclearMedia,
    onrefreshFilter,
    onresetFilter,
    onapplyProxy,
    onchooseDevicePreset,
    onapplyDeviceFingerprint,
    onresetDeviceFingerprint,
    onaskSignOut,
    oncancelSignOut,
    onsignOut,
    onopenGroupMentions,
    onopenCleaner,
    onopenmirror,
    onrunautoarchive,
    onrefreshDialogs,
    oncheckSessionDevice,
    scamRegistryCount,
    onimportScamRegistry,
    onclearScamRegistry,
    onclose,
  }: {
    mode: "settings" | "saver";
    me: Me;
    version: string;
    theme: Theme;
    ontoggleTheme: () => void;
    privacy: AppSettings | null;
    autostart: boolean;
    cacheBytes: number | null;
    clearingMedia: boolean;
    filterDate: string | null;
    filterBusy: boolean;
    proxyDraft: string;
    proxyBusy: boolean;
    deviceModelDraft: string;
    systemVersionDraft: string;
    appVersionDraft: string;
    devicePreset: string;
    deviceDirty: boolean;
    deviceBusy: boolean;
    confirmSignOut: boolean;
    ontoggleSetting: (key: SettingKey, value: boolean, event?: Event) => void;
    ontoggleAutostart: () => void;
    onclearMedia: () => void;
    onrefreshFilter: () => void;
    onresetFilter: () => void;
    onapplyProxy: () => void;
    onchooseDevicePreset: (id: string) => void;
    onapplyDeviceFingerprint: () => void;
    onresetDeviceFingerprint: () => void;
    onaskSignOut: () => void;
    oncancelSignOut: () => void;
    onsignOut: () => void;
    onopenGroupMentions: () => void;
    onopenCleaner: () => void;
    onopenmirror?: () => void;
    onrunautoarchive?: () => Promise<number>;
    onrefreshDialogs: () => void;
    oncheckSessionDevice?: () => Promise<SessionDeviceInfo>;
    scamRegistryCount?: number;
    onimportScamRegistry?: (jsonText: string) => Promise<void>;
    onclearScamRegistry?: () => Promise<void>;
    onclose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  const initialTab: SettingsTab = mode === "saver" ? "memory" : "privacy";
  let activeTab = $state<SettingsTab>(initialTab);
  let tabDir = $state<1 | -1>(1);
  let searchQuery = $state("");
  const normalizedQuery = $derived(searchQuery.trim().toLowerCase());
  const isSearching = $derived(normalizedQuery.length > 0);
  let hubStageEl = $state<HTMLDivElement>();
  let searchMatchCount = $state(0);
  let showGroqKey = $state(false);
  let autoArchiveRunning = $state(false);
  let autoArchiveSummary = $state<string | null>(null);
  let checkingSessionDevice = $state(false);
  let sessionDeviceReport = $state<SessionDeviceInfo | null>(null);
  let sessionDeviceError = $state<string | null>(null);
  let scamBusy = $state(false);
  let scamStatus = $state<string | null>(null);
  let scamFileInput = $state<HTMLInputElement>();

  async function checkTelegramDevice() {
    if (checkingSessionDevice) return;
    checkingSessionDevice = true;
    sessionDeviceError = null;
    try {
      sessionDeviceReport = oncheckSessionDevice
        ? await oncheckSessionDevice()
        : await api.currentSessionDevice();
    } catch (err) {
      sessionDeviceError = err instanceof Error ? err.message : "Не удалось проверить сессию в Telegram";
    } finally {
      checkingSessionDevice = false;
    }
  }

  function updateNeural(patch: Partial<typeof prefs.neuralTyping>) {
    prefs.neuralTyping = {
      ...prefs.neuralTyping,
      ...patch,
      preset: CUSTOM_NEURAL_PRESET_ID,
    };
    saveSettings();
  }

  function selectNeuralPreset(presetId: number) {
    prefs.neuralTyping = applyNeuralPreset(presetId, prefs.neuralTyping);
    saveSettings();
  }

  function removeAdBlockWhitelist(peerId: number) {
    prefs.adBlockWhitelist = prefs.adBlockWhitelist.filter((id) => id !== peerId);
    saveSettings();
  }

  function removeLinkGuardAllowlist(host: string) {
    prefs.linkGuardAllowlist = prefs.linkGuardAllowlist.filter((item) => item !== host);
    saveSettings();
  }

  function setTextScalePct(raw: number) {
    const pct = Math.max(0, Math.min(200, Math.round(raw)));
    prefs.textScalePct = pct;
    prefs.textSize = pctToTextSize(pct);
    saveSettings();
  }

  const MAX_SCAM_REGISTRY_BYTES = 2 * 1024 * 1024;

  async function handleScamImport(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !onimportScamRegistry || scamBusy) return;
    if (file.size > MAX_SCAM_REGISTRY_BYTES) {
      scamStatus = "Файл реестра превышает 2 МиБ";
      return;
    }
    scamBusy = true;
    scamStatus = null;
    try {
      const jsonText = await file.text();
      await onimportScamRegistry(jsonText);
      scamStatus = "База мошенников импортирована";
    } catch (err) {
      scamStatus = err instanceof Error ? err.message : "Не удалось импортировать JSON";
    } finally {
      scamBusy = false;
    }
  }

  async function handleScamClear() {
    if (!onclearScamRegistry || scamBusy) return;
    scamBusy = true;
    scamStatus = null;
    try {
      await onclearScamRegistry();
      scamStatus = "Локальная база очищена";
    } catch (err) {
      scamStatus = err instanceof Error ? err.message : "Не удалось очистить базу";
    } finally {
      scamBusy = false;
    }
  }

  async function triggerAutoArchive() {
    if (!onrunautoarchive || autoArchiveRunning) return;
    autoArchiveRunning = true;
    autoArchiveSummary = null;
    try {
      const count = await onrunautoarchive();
      autoArchiveSummary = count > 0 ? `Архивировано чатов: ${count}` : "Подходящих чатов не найдено";
    } catch {
      autoArchiveSummary = "Не удалось выполнить архивацию";
    } finally {
      autoArchiveRunning = false;
    }
  }

  // Sync activeTab only when `mode` prop changes while mounted.
  // svelte-ignore state_referenced_locally
  let lastMode = mode;
  $effect(() => {
    const currentMode = mode;
    if (currentMode !== lastMode) {
      lastMode = currentMode;
      selectTab(currentMode === "saver" ? "memory" : "privacy");
    }
  });

  function selectTab(next: SettingsTab) {
    if (searchQuery) searchQuery = "";
    if (next === activeTab) return;
    const prevIdx = TABS.findIndex((t) => t.id === activeTab);
    const nextIdx = TABS.findIndex((t) => t.id === next);
    tabDir = nextIdx >= prevIdx ? 1 : -1;
    activeTab = next;
    void tick().then(() => {
      railSpring?.sync(railEl?.querySelector<HTMLElement>(".rail-tab.on") ?? null);
      if (compactLayout) {
        railEl?.querySelector<HTMLElement>(".rail-tab.on")?.scrollIntoView({
          inline: "nearest",
          block: "nearest",
        });
      }
    });
  }

  let box = $state<HTMLDivElement>();
  let railEl = $state<HTMLDivElement>();
  let railPillEl = $state<HTMLSpanElement>();
  let railSpring: ReturnType<typeof createPillSpring> | null = null;
  let compactLayout = $state(
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 740px)").matches
      : false,
  );
  let invoker: HTMLElement | null = null;

  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();

    let mq: MediaQueryList | null = null;
    const onMedia = (e: MediaQueryListEvent) => {
      compactLayout = e.matches;
    };
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      mq = window.matchMedia("(max-width: 740px)");
      compactLayout = mq.matches;
      mq.addEventListener("change", onMedia);
    }

    return () => {
      mq?.removeEventListener("change", onMedia);
      if (invoker?.isConnected) invoker.focus();
    };
  });

  $effect(() => {
    const rail = railEl;
    const pill = railPillEl;
    const axis: "x" | "y" = compactLayout ? "x" : "y";
    if (!rail || !pill) {
      railSpring = null;
      return;
    }
    const spring = createPillSpring(rail, pill, axis);
    railSpring = spring;

    let syncRaf = 0;
    const syncImmediate = () => {
      spring.sync(rail.querySelector<HTMLElement>(".rail-tab.on"), true);
    };
    const scheduleSync = () => {
      if (syncRaf) return;
      syncRaf = requestAnimationFrame(() => {
        syncRaf = 0;
        syncImmediate();
      });
    };

    syncImmediate();
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(scheduleSync) : null;
    observer?.observe(rail);
    for (const tab of rail.querySelectorAll<HTMLElement>(".rail-tab")) observer?.observe(tab);
    rail.addEventListener("scroll", syncImmediate, { passive: true });

    return () => {
      if (syncRaf) cancelAnimationFrame(syncRaf);
      observer?.disconnect();
      rail.removeEventListener("scroll", syncImmediate);
      spring.destroy();
      if (railSpring === spring) railSpring = null;
    };
  });

  $effect(() => {
    const container = hubStageEl;
    const q = normalizedQuery;
    if (!container) return;
    const sections = container.querySelectorAll<HTMLElement>(".stage-section");
    if (!q) {
      for (const section of sections) section.style.display = "";
      searchMatchCount = sections.length;
      return;
    }
    let count = 0;
    for (const section of sections) {
      const text = (section.textContent ?? "").toLowerCase();
      const match = text.includes(q);
      section.style.display = match ? "" : "none";
      if (match) count++;
    }
    searchMatchCount = count;
  });

  function trapTab(event: KeyboardEvent) {
    if (!box) return;
    const items = [
      ...box.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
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
    const outside = !box.contains(active);
    if (event.shiftKey && (active === first || outside)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || outside)) {
      event.preventDefault();
      first.focus();
    }
  }

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      trapTab(event);
    }
  }

  function commitVisual() {
    applyVisualSettings();
    saveSettings();
  }

  const previewBubbleRadius = $derived(
    prefs.bubbleRadius === "compact" ? "10px" : prefs.bubbleRadius === "modern" ? "14px" : "18px",
  );

  // Draggable Crystal Glass Preview Stage state (Appearance tab).
  let stageEl = $state<HTMLDivElement>();
  let capPos = $state({ x: 24, y: 54 });
  let orbPos = $state({ x: 242, y: 56 });
  let activeDrag = $state<{
    target: "capsule" | "orb";
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    maxX: number;
    maxY: number;
  } | null>(null);

  function startDrag(target: "capsule" | "orb", event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const node = event.currentTarget as HTMLElement;
    const stageW = stageEl?.clientWidth ?? 360;
    const stageH = stageEl?.clientHeight ?? 148;
    const maxX = Math.max(8, stageW - node.offsetWidth - 8);
    const maxY = Math.max(8, stageH - node.offsetHeight - 8);
    const current = target === "capsule" ? capPos : orbPos;
    activeDrag = {
      target,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origX: current.x,
      origY: current.y,
      maxX,
      maxY,
    };
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may lack an active pointer.
    }
  }

  function moveDrag(event: PointerEvent) {
    if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
    const nextX = Math.max(
      8,
      Math.min(activeDrag.maxX, activeDrag.origX + (event.clientX - activeDrag.startX)),
    );
    const nextY = Math.max(
      8,
      Math.min(activeDrag.maxY, activeDrag.origY + (event.clientY - activeDrag.startY)),
    );
    if (activeDrag.target === "capsule") {
      capPos = { x: nextX, y: nextY };
    } else {
      orbPos = { x: nextX, y: nextY };
    }
  }

  function endDrag(event: PointerEvent) {
    if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
    activeDrag = null;
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="settings-overlay">
  <div class="backdrop modal-backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel settings-hub"
    role="dialog"
    aria-modal="true"
    aria-label={mode === "saver" ? "Экономия памяти" : "Настройки"}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "settings", minWidth: 520, minHeight: 420 }}
  >
    <header class="hub-head">
      <h2>{mode === "saver" ? "Экономия памяти" : "Настройки"}</h2>
      <div class="hub-search">
        <svg class="hub-search-ico" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          type="text"
          role="searchbox"
          class="hub-search-input"
          placeholder="Поиск по настройкам…"
          aria-label="Поиск по настройкам"
          bind:value={searchQuery}
        />
        {#if searchQuery}
          <button
            type="button"
            class="hub-search-clear"
            aria-label="Очистить поиск"
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={() => (searchQuery = "")}
          >
            <Icon name="close" size={14} />
          </button>
        {/if}
      </div>
      <button
        type="button"
        class="close-btn"
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={onclose}
        aria-label="Закрыть"
      >
        <Icon name="close" size={16} />
      </button>
    </header>

    <div class="hub-body">
      <div
        class="hub-rail"
        role="tablist"
        aria-label="Разделы настроек"
        aria-orientation={compactLayout ? "horizontal" : "vertical"}
        bind:this={railEl}
      >
        <span class="rail-pill glass-surface" bind:this={railPillEl} aria-hidden="true"></span>
        {#each TABS as tab (tab.id)}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            class="rail-tab"
            class:on={activeTab === tab.id}
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={() => selectTab(tab.id)}
          >
          <span class="rail-ico" aria-hidden="true">
            {#if tab.id === "privacy"}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z" />
              </svg>
            {:else if tab.id === "appearance"}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <path d="M12 3l2.4 5.2L20 10.6l-5.6 2.4L12 18.2 9.6 13 4 10.6l5.6-2.4z" />
              </svg>
            {:else if tab.id === "interface"}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <rect x="3" y="4" width="18" height="16" rx="3" />
                <path d="M9 4v16" />
              </svg>
            {:else if tab.id === "tools"}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.2 2.2-2.2-2.2 2.2-2.2z" />
              </svg>
            {:else if tab.id === "memory"}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <rect x="3" y="7" width="18" height="10" rx="2" />
                <rect x="7" y="10" width="3" height="4" rx="0.5" />
                <rect x="14" y="10" width="3" height="4" rx="0.5" />
                <path d="M7 4v3M12 4v3M17 4v3M7 17v3M12 17v3M17 17v3" />
              </svg>
            {:else}
              <svg viewBox="0 0 24 24" width="17" height="17">
                <circle cx="12" cy="8" r="3.5" />
                <path d="M5 19.5a7 7 0 0 1 14 0" />
              </svg>
            {/if}
          </span>
          <span class="rail-label">{tab.label}</span>
        </button>
      {/each}
    </div>

    <div class="hub-stage" role="tabpanel" bind:this={hubStageEl}>
      {#key isSearching ? "search" : activeTab}
        <div
          class="stage-panel"
          class:compact={compactLayout}
          style:--dir={tabDir}
        >
          {#if isSearching || activeTab === "privacy"}
            <div class="stage-section">
              <h3 class="group-title">Режим невидимки</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Не отправлять прочтения</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.ghostRead ?? false}
                    onchange={(event) => ontoggleSetting("ghostRead", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.ghostRead ?? false} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Не показывать «печатает…»</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.ghostTyping ?? false}
                    onchange={(event) => ontoggleSetting("ghostTyping", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.ghostTyping ?? false} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Не показывать онлайн</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.ghostOnline ?? false}
                    onchange={(event) => ontoggleSetting("ghostOnline", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.ghostOnline ?? false} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Anti-Delete и кэш</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Сохранять удалённые сообщения</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.saveDeleted ?? false}
                    onchange={(event) => ontoggleSetting("saveDeleted", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.saveDeleted ?? false} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Сохранять исчезающие медиа</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.saveTtl ?? false}
                    onchange={(event) => ontoggleSetting("saveTtl", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.saveTtl ?? false} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кэшировать удалённые чаты</span>
                    <span class="pref-note">При кике или удалении история остаётся доступной в архиве.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.cacheRemovedChats ?? false}
                    onchange={(event) => ontoggleSetting("cacheRemovedChats", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.cacheRemovedChats ?? false} aria-hidden="true"></span>
                </label>
              </div>
              <p class="dim hint">
                Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
              </p>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Очищать трекинг в ссылках</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Убирать трекинг при открытии</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.stripTrackingOnOpen ?? true}
                    onchange={(event) => ontoggleSetting("stripTrackingOnOpen", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.stripTrackingOnOpen ?? true} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Убирать трекинг при вставке</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.stripTrackingOnPaste ?? true}
                    onchange={(event) => ontoggleSetting("stripTrackingOnPaste", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.stripTrackingOnPaste ?? true} aria-hidden="true"></span>
                </label>
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Фильтр трекинга{filterDate ? ` от ${filterDate}` : ""}</span>
                    <span class="pref-note">AdGuard URL Tracking Protection: убирает utm-метки без смены адреса.</span>
                  </span>
                  <span class="pref-actions">
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onrefreshFilter} disabled={filterBusy}>
                      {filterBusy ? "…" : "Обновить"}
                    </button>
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onresetFilter} disabled={filterBusy}>
                      Сбросить
                    </button>
                  </span>
                </div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Автообновление при запуске Telegram</span>
                    <span class="pref-note">Проверяет обновления фильтра AdGuard при запуске клиента.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoUpdateTrackingFilter}
                    onchange={(event) => {
                      prefs.autoUpdateTrackingFilter = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoUpdateTrackingFilter} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">AdBlock (Фильтр рекламы в каналах)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Скрывать рекламные посты в каналах</span>
                    <span class="pref-note">Определяет промо-посты по ключевым словам, хештегам и рекламным ссылкам.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.adBlockEnabled}
                    onchange={(event) => {
                      prefs.adBlockEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.adBlockEnabled} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <label for="adblock-keywords" class="pref-title">Ключевые слова фильтра</label>
                  <textarea
                    id="adblock-keywords"
                    class="flex-textarea"
                    rows="3"
                    value={prefs.adBlockKeywords}
                    placeholder="#реклама, erid:, промокод…"
                    oninput={(event) => {
                      prefs.adBlockKeywords = event.currentTarget.value;
                      saveSettings();
                    }}
                  ></textarea>
                  <span class="pref-note">Через запятую или с новой строки.</span>
                </div>

                <div class="pref-stack">
                  <span class="pref-title">Белый список каналов</span>
                  {#if prefs.adBlockWhitelist.length > 0}
                    <div class="chip-row">
                      {#each prefs.adBlockWhitelist as peerId (peerId)}
                        <button
                          type="button"
                          class="chip-pill"
                          title="Удалить из белого списка"
                          use:squish={{ dragPull: true, scale: 0.94 }}
                          onclick={() => removeAdBlockWhitelist(peerId)}
                        >
                          <span>Канал {peerId}</span>
                          <Icon name="close" size={14} />
                        </button>
                      {/each}
                    </div>
                  {:else}
                    <span class="pref-note">Список пуст — добавьте каналы вручную или управляйте фильтром здесь.</span>
                  {/if}
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Link Guard (Защита ссылок)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Режим проверки ссылок</span>
                    <span class="pref-note">Предупреждает о подозрительных доменах, подмене символов и сокращателях.</span>
                  </span>
                  <select
                    class="os-select"
                    value={prefs.linkGuardMode}
                    onchange={(event) => {
                      prefs.linkGuardMode = event.currentTarget.value as LinkGuardMode;
                      saveSettings();
                    }}
                  >
                    <option value="off">Выкл</option>
                    <option value="warn">Предупреждать</option>
                    <option value="strict">Строгий</option>
                  </select>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Очищать ссылки перед отправкой</span>
                    <span class="pref-note">Удаляет параметры отслеживания (utm, fbclid и др.) из исходящих сообщений.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.cleanUrlsOnSend}
                    onchange={(event) => {
                      prefs.cleanUrlsOnSend = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.cleanUrlsOnSend} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <span class="pref-title">Разрешённые домены</span>
                  {#if prefs.linkGuardAllowlist.length > 0}
                    <div class="chip-row">
                      {#each prefs.linkGuardAllowlist as host (host)}
                        <button
                          type="button"
                          class="chip-pill"
                          title="Удалить домен из разрешённых"
                          use:squish={{ dragPull: true, scale: 0.94 }}
                          onclick={() => removeLinkGuardAllowlist(host)}
                        >
                          <span>{host}</span>
                          <Icon name="close" size={14} />
                        </button>
                      {/each}
                    </div>
                  {:else}
                    <span class="pref-note">Список разрешённых доменов пуст.</span>
                  {/if}
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Метки и реестр мошенников</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Проверять локальную базу мошенников</span>
                    <span class="pref-note">Проверка выполняется локально без фоновых запросов в сеть.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.scamRegistryEnabled}
                    onchange={(event) => {
                      prefs.scamRegistryEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.scamRegistryEnabled} aria-hidden="true"></span>
                </label>

                {#if scamRegistryCount !== undefined || onimportScamRegistry || onclearScamRegistry}
                  <div class="pref-row wrap">
                    <span class="pref-copy">
                      <span class="pref-title">
                        Локальный реестр{scamRegistryCount !== undefined ? `: ${scamRegistryCount}` : ""}
                      </span>
                      {#if scamStatus}
                        <span class="pref-note">{scamStatus}</span>
                      {:else}
                        <span class="pref-note">Импортируйте JSON-реестр для оффлайн-проверки аккаунтов и каналов.</span>
                      {/if}
                    </span>
                    <span class="pref-actions">
                      {#if onimportScamRegistry}
                        <input
                          bind:this={scamFileInput}
                          type="file"
                          accept=".json,application/json"
                          class="sr-only-input"
                          onchange={handleScamImport}
                        />
                        <button
                          type="button"
                          class="ghost"
                          disabled={scamBusy}
                          use:squish={{ dragPull: true, scale: 0.94 }}
                          onclick={() => scamFileInput?.click()}
                        >
                          {scamBusy ? "…" : "Импорт JSON"}
                        </button>
                      {/if}
                      {#if onclearScamRegistry}
                        <button
                          type="button"
                          class="ghost"
                          disabled={scamBusy || scamRegistryCount === 0}
                          use:squish={{ dragPull: true, scale: 0.94 }}
                          onclick={handleScamClear}
                        >
                          Очистить
                        </button>
                      {/if}
                    </span>
                  </div>
                {/if}
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "appearance"}
            <div class="stage-section">
              <div
                class="preview-stage"
                data-atm={prefs.atmosphere}
                data-accent={prefs.accentPalette}
                style:--bubble-radius={previewBubbleRadius}
                bind:this={stageEl}
              >
                <svg class="wave-bg" viewBox="0 0 380 148" preserveAspectRatio="none" aria-hidden="true">
                  <defs>
                    <linearGradient id="hub-wave-a" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stop-color="var(--wave-a1)" stop-opacity="0.82" />
                      <stop offset="52%" stop-color="var(--wave-a2)" stop-opacity="0.68" />
                      <stop offset="100%" stop-color="var(--wave-a3)" stop-opacity="0.84" />
                    </linearGradient>
                    <linearGradient id="hub-wave-b" x1="100%" y1="0%" x2="0%" y2="100%">
                      <stop offset="0%" stop-color="var(--wave-b1)" stop-opacity="0.62" />
                      <stop offset="100%" stop-color="var(--wave-b2)" stop-opacity="0.72" />
                    </linearGradient>
                  </defs>
                  <path
                    d="M-10,110 C60,40 130,138 210,72 C280,15 335,98 395,46 L395,158 L-10,158 Z"
                    fill="url(#hub-wave-a)"
                  />
                  <path
                    d="M-10,76 C75,126 145,28 235,88 C305,134 345,42 395,86 L395,158 L-10,158 Z"
                    fill="url(#hub-wave-b)"
                    opacity="0.72"
                  />
                </svg>
                <span class="preview-hint">Перетащите кристаллы</span>

                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  class="drag-anchor"
                  style:transform="translate3d({capPos.x}px, {capPos.y}px, 0)"
                  onpointerdown={(e) => startDrag("capsule", e)}
                  onpointermove={moveDrag}
                  onpointerup={endDrag}
                  onpointercancel={endDrag}
                >
                  <div
                    class="crystal-capsule glass-surface"
                    use:liquidGlass={{ radius: 22, tier: "capsule" }}
                    use:squish={{ scale: 0.96 }}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                      <path
                        d="M12 20.5s-7.5-4.6-9.4-9.1C1.1 7.8 3.6 4.5 7.2 4.5c2 0 3.7 1 4.8 2.6 1.1-1.6 2.8-2.6 4.8-2.6 3.6 0 6.1 3.3 4.6 6.9-1.9 4.5-9.4 9.1-9.4 9.1z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.8"
                        stroke-linejoin="round"
                      />
                    </svg>
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                      <path
                        d="M4 20h4l10.5-10.5a2 2 0 0 0-2.8-2.8L5.2 17.2 4 20z"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.8"
                        stroke-linejoin="round"
                      />
                    </svg>
                    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
                      <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8" />
                      <path d="M16 16l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
                    </svg>
                  </div>
                </div>

                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  class="drag-anchor"
                  style:transform="translate3d({orbPos.x}px, {orbPos.y}px, 0)"
                  onpointerdown={(e) => startDrag("orb", e)}
                  onpointermove={moveDrag}
                  onpointerup={endDrag}
                  onpointercancel={endDrag}
                >
                  <div
                    class="crystal-orb glass-surface"
                    use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }}
                    use:squish={{ scale: 0.94 }}
                  >
                    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
                      <path
                        d="M3.5 11.5l16.5-7-4.5 16-4.2-5.3-5.3-3.7h-.5zm7.8 3.7l8.7-10.7"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.8"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                      />
                    </svg>
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Высококачественные текстуры</span>
                    <span class="pref-note">Размытие в реальном времени, линзы и световые контуры.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.highQuality}
                    onchange={(event) => {
                      prefs.highQuality = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.highQuality} aria-hidden="true"></span>
                </label>

                <label class="pref-row" class:dimmed={!prefs.highQuality}>
                  <span class="pref-copy">
                    <span class="pref-title">Подсветка при наведении</span>
                    <span class="pref-note">Световой блик по краю стеклянных элементов под курсором.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    disabled={!prefs.highQuality}
                    checked={prefs.touchGlow}
                    onchange={(event) => {
                      prefs.touchGlow = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.touchGlow} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Режим стекла</h3>
              <div class="tier-list" class:dimmed={!prefs.highQuality} role="radiogroup" aria-label="Режим стекла">
                {#each TIERS as tier (tier.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.glassTier === tier.id}
                    disabled={!prefs.highQuality}
                    class="tier-row"
                    class:selected={prefs.glassTier === tier.id}
                    onclick={() => {
                      prefs.glassTier = tier.id;
                      commitVisual();
                    }}
                  >
                    <span class="os-radio" class:active={prefs.glassTier === tier.id} aria-hidden="true"></span>
                    <span class="pref-copy">
                      <span class="pref-title">{tier.title}</span>
                      <span class="pref-note">{tier.desc}</span>
                    </span>
                  </button>
                {/each}
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Атмосфера фона</h3>
              <div class="atm-group" role="radiogroup" aria-label="Атмосфера фона">
                {#each ATMOSPHERES as atm (atm.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.atmosphere === atm.id}
                    class="atm-pill"
                    class:on={prefs.atmosphere === atm.id}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={() => {
                      prefs.atmosphere = atm.id;
                      commitVisual();
                    }}
                  >
                    {atm.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Акцентная палитра</h3>
              <div class="palette-grid" role="group" aria-label="Акцентная палитра">
                {#each ACCENT_PALETTES_UI as p (p.id)}
                  <button
                    type="button"
                    class="palette-swatch"
                    class:on={prefs.accentPalette === p.id}
                    aria-pressed={prefs.accentPalette === p.id}
                    use:squish={{ scale: 0.92 }}
                    onclick={() => {
                      prefs.accentPalette = p.id;
                      commitVisual();
                    }}
                  >
                    <span class="palette-dot" style:background={p.swatch} aria-hidden="true"></span>
                    <span class="palette-label">{p.label}</span>
                  </button>
                {/each}
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Стиль пузырей</h3>
              <div class="segmented segmented-full" role="radiogroup" aria-label="Стиль пузырей">
                {#each BUBBLE_RADIUS_OPTIONS as opt (opt.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.bubbleRadius === opt.id}
                    class:on={prefs.bubbleRadius === opt.id}
                    use:squish={{ scale: 0.96 }}
                    onclick={() => {
                      prefs.bubbleRadius = opt.id;
                      commitVisual();
                    }}
                  >
                    {opt.label}
                  </button>
                {/each}
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Ночной режим</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={theme === "dark"}
                    onchange={ontoggleTheme}
                  />
                  <span class="os-switch" class:on={theme === "dark"} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <div class="range-head">
                    <label for="text-scale-pct" class="pref-title">Размер текста</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.textScalePct}%</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={prefs.textScalePct === 100}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setTextScalePct(100)}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <input
                    id="text-scale-pct"
                    class="os-range"
                    type="range"
                    min="0"
                    max="200"
                    step="1"
                    value={prefs.textScalePct}
                    oninput={(event) => setTextScalePct(Number(event.currentTarget.value))}
                  />
                  <div class="chip-row">
                    {#each [75, 100, 125, 150, 200] as pct (pct)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.textScalePct === pct}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setTextScalePct(pct)}
                      >
                        {pct}%
                      </button>
                    {/each}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Анимация тайпинга</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <NeuralTypingPreview config={prefs.neuralTyping} />
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить плавное появление текста</span>
                    <span class="pref-note">Анимирует новые сообщения в чате.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.neuralTyping.enabled}
                    onchange={(event) => {
                      prefs.neuralTyping = { ...prefs.neuralTyping, enabled: event.currentTarget.checked };
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.enabled} aria-hidden="true"></span>
                </label>

                <label class="pref-row" class:dimmed={!prefs.neuralTyping.enabled}>
                  <span class="pref-copy">
                    <span class="pref-title">Для собеседников (кто пишет)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    disabled={!prefs.neuralTyping.enabled}
                    checked={prefs.neuralTyping.animateIncoming}
                    onchange={(event) => {
                      prefs.neuralTyping = { ...prefs.neuralTyping, animateIncoming: event.currentTarget.checked };
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.animateIncoming} aria-hidden="true"></span>
                </label>

                <label class="pref-row" class:dimmed={!prefs.neuralTyping.enabled}>
                  <span class="pref-copy">
                    <span class="pref-title">Для вас (ваши сообщения)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    disabled={!prefs.neuralTyping.enabled}
                    checked={prefs.neuralTyping.animateOutgoing}
                    onchange={(event) => {
                      prefs.neuralTyping = { ...prefs.neuralTyping, animateOutgoing: event.currentTarget.checked };
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.animateOutgoing} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <span class="pref-title">
                    Пресет{prefs.neuralTyping.preset === CUSTOM_NEURAL_PRESET_ID ? " · Свой" : ""}
                  </span>
                  <div class="chip-row">
                    {#each NEURAL_PRESETS as preset (preset.id)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.neuralTyping.preset === preset.id}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => selectNeuralPreset(preset.id)}
                      >
                        {preset.name}
                      </button>
                    {/each}
                  </div>
                </div>

                <div class="pref-stack">
                  <div class="range-head">
                    <label for="neural-cps" class="pref-title">Скорость печати</label>
                    <span class="pref-note">{prefs.neuralTyping.cps} симв/с</span>
                  </div>
                  <input
                    id="neural-cps"
                    class="os-range"
                    type="range"
                    min="15"
                    max="120"
                    step="1"
                    value={prefs.neuralTyping.cps}
                    oninput={(event) => updateNeural({ cps: Number(event.currentTarget.value) })}
                  />
                </div>

                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Курсор</span>
                  </span>
                  <div class="chip-row">
                    {#each [["orb", "Сфера"], ["bar", "Черта"], ["underline", "Линия"], ["dot", "Точка"], ["none", "Нет"]] as [style, label] (style)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.neuralTyping.cursorStyle === style}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => updateNeural({ cursorStyle: style as NeuralCursorStyle })}
                      >
                        {label}
                      </button>
                    {/each}
                  </div>
                </div>

                <div class="pref-stack">
                  <div class="range-head">
                    <label for="neural-glow" class="pref-title">Свечение (Ink Bloom)</label>
                    <span class="pref-note">{Math.round(prefs.neuralTyping.glow * 100)}%</span>
                  </div>
                  <input
                    id="neural-glow"
                    class="os-range"
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={prefs.neuralTyping.glow}
                    oninput={(event) => updateNeural({ glow: Number(event.currentTarget.value) })}
                  />
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Цвет свечения</span>
                  </span>
                  <select
                    class="os-select"
                    value={prefs.neuralTyping.glowColor}
                    onchange={(event) => updateNeural({ glowColor: event.currentTarget.value as NeuralGlowColor })}
                  >
                    <option value="iridescent">Иридесцентный</option>
                    <option value="accent">Акцент темы</option>
                    <option value="cyan">Бирюзовый</option>
                    <option value="violet">Фиолетовый</option>
                  </select>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Плавный рост пузыря</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.neuralTyping.growBubble}
                    onchange={(event) => updateNeural({ growBubble: event.currentTarget.checked })}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.growBubble} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Эффект расшифровки (Scramble)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.neuralTyping.scramble}
                    onchange={(event) => updateNeural({ scramble: event.currentTarget.checked })}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.scramble} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Проявлять по словам</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.neuralTyping.byWords}
                    onchange={(event) => updateNeural({ byWords: event.currentTarget.checked })}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.byWords} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Только в личных чатах</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.neuralTyping.onlyPrivate}
                    onchange={(event) => updateNeural({ onlyPrivate: event.currentTarget.checked })}
                  />
                  <span class="os-switch" class:on={prefs.neuralTyping.onlyPrivate} aria-hidden="true"></span>
                </label>
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "interface"}
            <div class="stage-section">
              <h3 class="group-title">Папки</h3>
              <div class="layout-picker" role="radiogroup" aria-label="Расположение папок">
                <button
                  type="button"
                  role="radio"
                  aria-checked={prefs.folderPosition === "side"}
                  class="layout-card glass-surface"
                  class:on={prefs.folderPosition === "side"}
                  use:squish={{ scale: 0.97 }}
                  onclick={() => {
                    prefs.folderPosition = "side";
                    saveSettings();
                  }}
                >
                  <span class="layout-wire side" aria-hidden="true">
                    <span class="wire-rail">
                      <span class="wire-pill active"></span>
                      <span class="wire-pill"></span>
                      <span class="wire-pill"></span>
                    </span>
                    <span class="wire-list">
                      <span class="wire-row"></span>
                      <span class="wire-row short"></span>
                      <span class="wire-row"></span>
                    </span>
                  </span>
                  <span class="layout-title">Сбоку · Liquid Dock</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={prefs.folderPosition === "top"}
                  class="layout-card glass-surface"
                  class:on={prefs.folderPosition === "top"}
                  use:squish={{ scale: 0.97 }}
                  onclick={() => {
                    prefs.folderPosition = "top";
                    saveSettings();
                  }}
                >
                  <span class="layout-wire top" aria-hidden="true">
                    <span class="wire-bar">
                      <span class="wire-pill active"></span>
                      <span class="wire-pill"></span>
                      <span class="wire-pill"></span>
                    </span>
                    <span class="wire-list">
                      <span class="wire-row"></span>
                      <span class="wire-row short"></span>
                    </span>
                  </span>
                  <span class="layout-title">Сверху · Капсула</span>
                </button>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Список и чаты</h3>
              <div class="card-group">
                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Плотность списка чатов</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Плотность списка чатов">
                    {#each LIST_DENSITY_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.listDensity === opt.id}
                        class:on={prefs.listDensity === opt.id}
                        use:squish={{ scale: 0.96 }}
                        onclick={() => {
                          prefs.listDensity = opt.id;
                          commitVisual();
                        }}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Виджет дней рождений</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.showBirthdaysPill}
                    onchange={(event) => {
                      prefs.showBirthdaysPill = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.showBirthdaysPill} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Аватар собеседника в ЛС</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.avatarInDm}
                    onchange={(event) => {
                      prefs.avatarInDm = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.avatarInDm} aria-hidden="true"></span>
                </label>

                <label class="pref-row" class:dimmed={!prefs.avatarInDm}>
                  <span class="pref-copy">
                    <span class="pref-title">Скрыть аватар в шапке ЛС</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    disabled={!prefs.avatarInDm}
                    checked={prefs.hideDmHeaderAvatar}
                    onchange={(event) => {
                      prefs.hideDmHeaderAvatar = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.hideDmHeaderAvatar} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Схлопывать одинаковый спам (×N)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.antiSpamCollapse}
                    onchange={(event) => {
                      prefs.antiSpamCollapse = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.antiSpamCollapse} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Секунды во времени</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.showSeconds ?? true}
                    onchange={(event) => ontoggleSetting("showSeconds", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.showSeconds ?? true} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Дата пересланного сообщения</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.dateOfForwardedMsg ?? true}
                    onchange={(event) => ontoggleSetting("dateOfForwardedMsg", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.dateOfForwardedMsg ?? true} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Результаты опросов до голосования</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.showResultsBeforeVoting ?? true}
                    onchange={(event) =>
                      ontoggleSetting("showResultsBeforeVoting", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.showResultsBeforeVoting ?? true} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Безлимитные закрепления</span>
                    <span class="pref-note">Хранятся только на этом устройстве и не синхронизируются с Telegram.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.unlimitedPins ?? false}
                    onchange={(event) => ontoggleSetting("unlimitedPins", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.unlimitedPins ?? false} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Дата прочтения под временем отправки</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.showReadTimeUnderMessage}
                    onchange={(event) => {
                      prefs.showReadTimeUnderMessage = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.showReadTimeUnderMessage} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Счётчик пересылок (↗)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.showForwardCount}
                    onchange={(event) => {
                      prefs.showForwardCount = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.showForwardCount} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Определять устройство кружка</span>
                    <span class="pref-note">Показывает iOS/Android-бейдж на видеосообщениях.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.roundClientBadge}
                    onchange={(event) => {
                      prefs.roundClientBadge = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.roundClientBadge} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Подробный отчёт устройства кружка</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.roundClientDetails}
                    onchange={(event) => {
                      prefs.roundClientDetails = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.roundClientDetails} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">День недели в разделителях дат</span>
                  </span>
                  <select
                    class="os-select"
                    value={prefs.chatWeekdayMode}
                    onchange={(event) => {
                      prefs.chatWeekdayMode = event.currentTarget.value as ChatWeekdayMode;
                      saveSettings();
                    }}
                  >
                    <option value="off">Выкл</option>
                    <option value="long">Полное (понедельник)</option>
                    <option value="short">Краткое (пн)</option>
                    <option value="iso">Номер дня (1–7)</option>
                  </select>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Плавающие кружки поверх окон</span>
                    <span class="pref-note">Позволяет закрепить видеосообщение поверх чата при прокрутке.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.floatingRoundVideo}
                    onchange={(event) => {
                      prefs.floatingRoundVideo = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.floatingRoundVideo} aria-hidden="true"></span>
                </label>

                <div class="pref-stack" class:dimmed={!prefs.floatingRoundVideo}>
                  <div class="range-head">
                    <label for="floating-round-scale" class="pref-title">Масштаб плавающего кружка</label>
                    <span class="pref-note">{prefs.floatingRoundScale}%</span>
                  </div>
                  <input
                    id="floating-round-scale"
                    class="os-range"
                    type="range"
                    min="100"
                    max="200"
                    step="5"
                    disabled={!prefs.floatingRoundVideo}
                    value={prefs.floatingRoundScale}
                    oninput={(event) => {
                      prefs.floatingRoundScale = Math.max(100, Math.min(200, Math.round(Number(event.currentTarget.value) || 130)));
                      saveSettings();
                    }}
                  />
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Локальные каналы</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кнопка «Локальные» в списке чатов</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.localChannelsBarButton}
                    onchange={(event) => {
                      prefs.localChannelsBarButton = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.localChannelsBarButton} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кнопка подписки в шапке канала</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.localChannelsJoinButton}
                    onchange={(event) => {
                      prefs.localChannelsJoinButton = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.localChannelsJoinButton} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Автопроверка обновлений</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.localChannelsAutoCheck}
                    onchange={(event) => {
                      prefs.localChannelsAutoCheck = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.localChannelsAutoCheck} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Интервал проверки (мин)</span>
                    <span class="pref-note">Минимум 2 минуты.</span>
                  </span>
                  <input
                    class="os-number"
                    type="number"
                    min="2"
                    max="180"
                    value={prefs.localChannelsIntervalMin}
                    onchange={(event) => {
                      const val = Math.max(2, Math.min(180, Number(event.currentTarget.value) || 15));
                      prefs.localChannelsIntervalMin = val;
                      saveSettings();
                    }}
                  />
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Уведомлять о новых постах</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.localChannelsNotify}
                    onchange={(event) => {
                      prefs.localChannelsNotify = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.localChannelsNotify} aria-hidden="true"></span>
                </label>
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "tools"}
            <div class="stage-section">
              <h3 class="group-title">Утилиты</h3>
              <div class="action-grid">
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onopenGroupMentions}>
                  <span class="action-title">Групповые упоминания (@all)</span>
                  <span class="pref-note">Уведомления и правила тегов в группах</span>
                </button>
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onopenCleaner}>
                  <span class="action-title">Очистка сообщений</span>
                  <span class="pref-note">Удаление старых сообщений в выбранных чатах</span>
                </button>
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onrefreshDialogs}>
                  <span class="action-title">Обновить список чатов</span>
                  <span class="pref-note">Принудительная синхронизация диалогов с сервером</span>
                </button>
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => onopenmirror?.()} disabled={!onopenmirror}>
                  <span class="action-title">Зеркалирование чатов (Mirror)</span>
                  <span class="pref-note">Автоматическое копирование сообщений между чатами и каналами</span>
                </button>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Отмена отправки (Undo)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить отмену отправки</span>
                    <span class="pref-note">Даёт время отменить сообщение перед или сразу после отправки.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.undoSendEnabled}
                    onchange={(event) => {
                      prefs.undoSendEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.undoSendEnabled} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <div class="range-head">
                    <label for="undo-send-sec" class="pref-title">Время на отмену</label>
                    <span class="pref-note">{prefs.undoSendSeconds} с</span>
                  </div>
                  <input
                    id="undo-send-sec"
                    class="os-range"
                    type="range"
                    min="1"
                    max="60"
                    step="1"
                    value={prefs.undoSendSeconds}
                    oninput={(event) => {
                      prefs.undoSendSeconds = Math.max(1, Math.min(60, Number(event.currentTarget.value) || 5));
                      saveSettings();
                    }}
                  />
                </div>

                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Режим работы</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Режим отмены отправки">
                    {#each [["delayed", "Задержка"], ["revoke", "Удаление"]] as [modeVal, label] (modeVal)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.undoSendMode === modeVal}
                        class:on={prefs.undoSendMode === modeVal}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.undoSendMode = modeVal as UndoSendMode;
                          saveSettings();
                        }}
                      >
                        {label}
                      </button>
                    {/each}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Умный авто-архив</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Автоматический архив</span>
                    <span class="pref-note">Периодически убирает неактивные и беззвучные чаты в архив.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveEnabled}
                    onchange={(event) => {
                      prefs.autoArchiveEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveEnabled} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Беззвучные чаты</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveMuted}
                    onchange={(event) => {
                      prefs.autoArchiveMuted = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveMuted} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Не из контактов</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveNonContacts}
                    onchange={(event) => {
                      prefs.autoArchiveNonContacts = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveNonContacts} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Боты</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveBots}
                    onchange={(event) => {
                      prefs.autoArchiveBots = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveBots} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Неактивные чаты</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveInactive}
                    onchange={(event) => {
                      prefs.autoArchiveInactive = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveInactive} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Порог неактивности (часов)</span>
                  </span>
                  <input
                    class="os-number"
                    type="number"
                    min="1"
                    max="2160"
                    value={prefs.autoArchiveInactiveHours}
                    onchange={(event) => {
                      prefs.autoArchiveInactiveHours = Math.max(1, Math.min(2160, Number(event.currentTarget.value) || 168));
                      saveSettings();
                    }}
                  />
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Не трогать закреплённые</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveSkipPinned}
                    onchange={(event) => {
                      prefs.autoArchiveSkipPinned = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveSkipPinned} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Не трогать с непрочитанными</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveSkipUnread}
                    onchange={(event) => {
                      prefs.autoArchiveSkipUnread = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveSkipUnread} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Только личные чаты</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.autoArchiveOnlyPrivate}
                    onchange={(event) => {
                      prefs.autoArchiveOnlyPrivate = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.autoArchiveOnlyPrivate} aria-hidden="true"></span>
                </label>

                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Разовая проверка</span>
                    {#if autoArchiveSummary}
                      <span class="pref-note">{autoArchiveSummary}</span>
                    {/if}
                  </span>
                  <button
                    type="button"
                    class="ghost"
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={triggerAutoArchive}
                    disabled={autoArchiveRunning || !onrunautoarchive}
                  >
                    {autoArchiveRunning ? "Архивация…" : "Архивировать сейчас"}
                  </button>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Расшифровка Groq Whisper</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <label for="groq-api-key-input" class="pref-title">API-ключ</label>
                  <div class="inline-row">
                    <input
                      id="groq-api-key-input"
                      class="flex-input"
                      type={showGroqKey ? "text" : "password"}
                      value={prefs.groqApiKey}
                      placeholder="gsk_…"
                      spellcheck="false"
                      autocomplete="off"
                      oninput={(event) => {
                        prefs.groqApiKey = event.currentTarget.value.trim();
                        saveSettings();
                      }}
                    />
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => (showGroqKey = !showGroqKey)}>
                      {showGroqKey ? "Скрыть" : "Показать"}
                    </button>
                  </div>
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Модель</span>
                  </span>
                  <select
                    class="os-select"
                    value={prefs.groqModel}
                    onchange={(event) => {
                      prefs.groqModel = event.currentTarget.value;
                      saveSettings();
                    }}
                  >
                    <option value="whisper-large-v3-turbo">whisper-large-v3-turbo</option>
                    <option value="whisper-large-v3">whisper-large-v3</option>
                  </select>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Язык</span>
                  </span>
                  <select
                    class="os-select"
                    value={prefs.groqLanguage}
                    onchange={(event) => {
                      prefs.groqLanguage = event.currentTarget.value;
                      saveSettings();
                    }}
                  >
                    <option value="ru">ru</option>
                    <option value="auto">auto</option>
                    <option value="en">en</option>
                    <option value="de">de</option>
                    <option value="fr">fr</option>
                    <option value="es">es</option>
                    <option value="pl">pl</option>
                  </select>
                </label>
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "memory"}
            <div class="stage-section">
              <div class="card-group">
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кэш медиа: {cacheBytes === null ? "…" : formatFileSize(cacheBytes)}</span>
                    <span class="pref-note">Что включено ниже, то занимает память и трафик. Выключенное не загружается совсем.</span>
                  </span>
                  <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onclearMedia} disabled={clearingMedia || !cacheBytes}>
                    {clearingMedia ? "…" : "Очистить"}
                  </button>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Загрузка и память</h3>
              <div class="card-group">
                {#each SAVER as option (option.key)}
                  <label class="pref-row">
                    <span class="pref-copy">
                      <span class="pref-title">{option.title}</span>
                      <span class="pref-note">{option.note}</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs[option.key]}
                      onchange={(event) => {
                        prefs[option.key] = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs[option.key]} aria-hidden="true"></span>
                  </label>
                {/each}

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Неактивные аккаунты — без live-соединения</span>
                    <span class="pref-note">
                      Экономит память и трафик. Непрочитанное пересчитывается из кэша раз в минуту; уведомления приходят только для подключённого аккаунта. Применяется при следующем запуске.
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.lazyAccounts ?? false}
                    disabled={privacy === null}
                    onchange={(event) => ontoggleSetting("lazyAccounts", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.lazyAccounts ?? false} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Сеть и запуск</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <label for="proxy-draft-input" class="pref-title">Прокси Socks5</label>
                  <div class="inline-row">
                    <input
                      id="proxy-draft-input"
                      class="flex-input"
                      bind:value={proxyDraft}
                      placeholder="127.0.0.1:9050 (выключен)"
                      spellcheck="false"
                      autocomplete="off"
                    />
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onapplyProxy} disabled={proxyBusy}>
                      {proxyBusy ? "…" : "Сохранить"}
                    </button>
                  </div>
                  <span class="pref-note">Применяется сразу ко всем аккаунтам. Пустое поле — прямое соединение.</span>
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Запускать с системой (в трей)</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={autostart}
                    onchange={ontoggleAutostart}
                  />
                  <span class="os-switch" class:on={autostart} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Отправка медиа</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="default-jpeg-quality" class="pref-title">Качество JPEG по умолчанию</label>
                    <span class="pref-note">{prefs.defaultJpegQuality}%</span>
                  </div>
                  <input
                    id="default-jpeg-quality"
                    class="os-range"
                    type="range"
                    min="10"
                    max="100"
                    step="1"
                    value={prefs.defaultJpegQuality}
                    oninput={(event) => {
                      prefs.defaultJpegQuality = Math.max(10, Math.min(100, Number(event.currentTarget.value) || 88));
                      saveSettings();
                    }}
                  />
                  <div class="chip-row">
                    {#each [60, 80, 88, 100] as q (q)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.defaultJpegQuality === q}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.defaultJpegQuality = q;
                          saveSettings();
                        }}
                      >
                        {q}%
                      </button>
                    {/each}
                  </div>
                </div>
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "account"}
            <div class="stage-section">
              <div class="account-badge">
                <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={46} />
                <div class="account-meta">
                  <span class="account-title">{me.name}</span>
                  <span class="pref-note">
                    {me.username ? `@${me.username}` : ""}{me.username && me.phone ? " · " : ""}{me.phone ? `+${me.phone}` : ""}
                  </span>
                </div>
                <span class="version-pill">Oxigram {version || "—"}</span>
              </div>
              <p class="dim hint" style="margin-top: 8px; margin-bottom: 0;">
                Ключи API: встроенные ключи Telegram Desktop; свои можно задать после выхода из аккаунта.
              </p>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Подмена устройства (Telegram)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Пресет</span>
                  </span>
                  <select
                    class="os-select"
                    value={devicePreset}
                    onchange={(event) => onchooseDevicePreset(event.currentTarget.value)}
                  >
                    {#each DEVICE_PRESETS as preset (preset.id)}
                      <option value={preset.id}>{preset.label}</option>
                    {/each}
                    <option value="custom">Свой</option>
                  </select>
                </label>

                <label class="pref-stack">
                  <span class="pref-title">Модель</span>
                  <input
                    bind:value={deviceModelDraft}
                    placeholder="По умолчанию"
                    spellcheck="false"
                    oninput={() => {
                      deviceDirty = true;
                      devicePreset = "custom";
                    }}
                  />
                </label>

                <label class="pref-stack">
                  <span class="pref-title">Система</span>
                  <input
                    bind:value={systemVersionDraft}
                    placeholder="По умолчанию"
                    spellcheck="false"
                    oninput={() => {
                      deviceDirty = true;
                      devicePreset = "custom";
                    }}
                  />
                </label>

                <label class="pref-stack">
                  <span class="pref-title">Приложение</span>
                  <input
                    bind:value={appVersionDraft}
                    placeholder="По умолчанию"
                    spellcheck="false"
                    oninput={() => {
                      deviceDirty = true;
                      devicePreset = "custom";
                    }}
                  />
                </label>

                <div class="pref-actions end">
                  <button type="button" class="ghost" disabled={deviceBusy} use:squish={{ dragPull: true, scale: 0.94 }} onclick={onresetDeviceFingerprint}>
                    Сбросить
                  </button>
                  <button
                    type="button"
                    class="ghost"
                    disabled={checkingSessionDevice}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={checkTelegramDevice}
                  >
                    {checkingSessionDevice ? "Проверка…" : "Проверить в Telegram"}
                  </button>
                  <button type="button" disabled={deviceBusy} use:squish={{ dragPull: true, scale: 0.94 }} onclick={onapplyDeviceFingerprint}>
                    {deviceBusy ? "…" : "Сохранить"}
                  </button>
                </div>
                <div class="pref-stack">
                  {#if sessionDeviceReport}
                    <span class="pref-title">Фактические данные сессии в Telegram</span>
                    <span class="device-report">
                      {sessionDeviceReport.deviceModel} · {sessionDeviceReport.systemVersion} · {sessionDeviceReport.appVersion} · {sessionDeviceReport.platform}
                    </span>
                  {/if}
                  {#if sessionDeviceError}
                    <span class="pref-note danger-text">{sessionDeviceError}</span>
                  {/if}
                  <span class="pref-note">
                    <code>system_version</code> и <code>app_version</code> обновляются при переподключении (<code>initConnection</code>), а <code>device_model</code> Telegram фиксирует на всю сессию (для полной смены нужен повторный вход).
                  </span>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <div class="signout-box">
                {#if confirmSignOut}
                  <span class="pref-note">Сессия и кэш на этом компьютере будут удалены.</span>
                  <div class="pref-actions end">
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={oncancelSignOut}>Отмена</button>
                    <button type="button" class="danger" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onsignOut}>Выйти</button>
                  </div>
                {:else}
                  <button type="button" class="ghost danger-text" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onaskSignOut}>
                    Выйти из аккаунта
                  </button>
                {/if}
              </div>
            </div>
          {/if}
          {#if isSearching && searchMatchCount === 0}
            <p class="dim search-empty">По запросу «{searchQuery.trim()}» ничего не найдено</p>
          {/if}
        </div>
      {/key}
    </div>
  </div>
  </div>
</div>

<style>
  .settings-overlay {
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
    background: var(--scrim);
  }

  .settings-hub {
    position: relative;
    z-index: 1;
    width: min(calc(920px * var(--ui-scale, 1)), 94vw);
    height: min(calc(720px * var(--ui-scale, 1)), 88vh);
    max-width: 94vw;
    max-height: 88vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: var(--radius-sheet, 22px);
    color: var(--text);
    font-size: calc(14px * var(--ui-scale, 1));
  }

  .hub-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 18px;
    border-bottom: 1px solid var(--border);
    flex: none;
  }

  .hub-head h2 {
    margin: 0;
    font-size: calc(18px * var(--ui-scale, 1));
    font-weight: 600;
    flex: none;
  }

  .hub-search {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
    max-width: 290px;
    margin-left: auto;
    min-width: 0;
  }

  .hub-search-ico {
    position: absolute;
    left: 10px;
    fill: none;
    stroke: var(--text-dim);
    stroke-width: 1.9;
    stroke-linecap: round;
    stroke-linejoin: round;
    pointer-events: none;
  }

  .hub-search-input {
    width: 100%;
    padding: 6px 28px 6px 30px;
    border-radius: var(--radius-pill);
    border: 1px solid var(--contour-edge);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
    font-size: 13px;
    min-width: 0;
  }

  .hub-search-input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .hub-search-clear {
    position: absolute;
    right: 6px;
    width: 20px;
    height: 20px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
    font-size: 11px;
    line-height: 1;
  }

  .hub-search-clear:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .close-btn {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
  }

  .close-btn:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .hub-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .hub-rail {
    position: relative;
    width: min(calc(216px * var(--ui-scale, 1)), 34%);
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 12px 10px;
    border-right: 1px solid var(--border);
    overflow-y: auto;
  }

  .rail-pill {
    position: absolute;
    left: 0;
    top: 0;
    border-radius: var(--radius-control, 12px);
    pointer-events: none;
    z-index: 0;
  }

  .rail-tab {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 9px 12px;
    border: none;
    border-radius: var(--radius-control, 12px);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13.5px * var(--ui-scale, 1));
    font-weight: 500;
    text-align: left;
    transition: color 160ms ease;
  }

  .rail-tab:hover {
    color: var(--text);
  }

  .rail-tab.on {
    color: var(--text);
    font-weight: 600;
  }

  .rail-ico {
    display: inline-flex;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .rail-label {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .hub-stage {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    padding: 16px 20px 20px;
  }

  .stage-panel {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
    animation: stage-enter-y 180ms var(--ease-out-expo) both;
  }

  .stage-panel.compact {
    animation-name: stage-enter-x;
  }

  @keyframes stage-enter-y {
    from {
      opacity: 0;
      transform: translate3d(0, calc(var(--dir, 1) * 12px), 0);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes stage-enter-x {
    from {
      opacity: 0;
      transform: translate3d(calc(var(--dir, 1) * 16px), 0, 0);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .stage-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .search-empty {
    margin: 24px 0;
    text-align: center;
    font-size: 13.5px;
  }

  .group-title {
    margin: 0;
    font-size: 12.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--text-dim);
    text-transform: uppercase;
  }

  .card-group {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    border-radius: 16px;
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
    overflow: hidden;
  }

  .card-group > * + * {
    border-top: 1px solid var(--border);
  }

  .card-group > .pref-actions {
    padding: 9px 14px;
  }

  .pref-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 14px;
    border-radius: 0;
    background: transparent;
    cursor: pointer;
    min-width: 0;
  }

  .pref-row.wrap {
    flex-wrap: wrap;
    cursor: default;
  }

  .pref-stack {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 9px 14px;
    border-radius: 0;
    background: transparent;
    min-width: 0;
  }

  .device-report {
    font-size: 13px;
    font-weight: 500;
    color: var(--accent);
    overflow-wrap: anywhere;
  }

  .pref-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    text-align: left;
  }

  .pref-title {
    font-size: calc(14px * var(--ui-scale, 1));
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .pref-note {
    font-size: calc(12px * var(--ui-scale, 1));
    color: var(--text-dim);
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .sr-only-input {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }

  .sr-only-input:focus-visible + .os-switch {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .sr-only-input:disabled + .os-switch {
    opacity: 0.48;
    cursor: not-allowed;
  }

  .hint {
    margin: 2px 0 0;
    font-size: 12.5px;
    line-height: 1.35;
  }

  .pref-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }

  .pref-actions.end {
    justify-content: flex-end;
  }

  .inline-row {
    display: flex;
    gap: 8px;
    min-width: 0;
  }

  .flex-input {
    flex: 1;
    min-width: 0;
  }

  .os-select {
    padding: 7px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-control, 12px);
    background: var(--bg);
    color: var(--text);
    font: inherit;
    max-width: 210px;
    min-width: 0;
  }

  .os-select:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .segmented {
    display: flex;
    border-radius: var(--radius-control, 12px);
    background: var(--bg);
    overflow: hidden;
    border: 1px solid var(--border);
  }

  .segmented button {
    padding: 5px 10px;
    border: none;
    border-radius: 0;
    background: transparent;
    color: var(--text-dim);
    font-size: 13px;
    font-weight: 500;
  }

  .segmented.segmented-full {
    width: 100%;
  }

  .segmented.segmented-full button {
    flex: 1;
    padding: 7px 10px;
  }

  .segmented button.on {
    background: var(--accent);
    color: var(--accent-text);
  }

  /* Crystal Glass Preview Stage */
  .preview-stage {
    position: relative;
    height: 148px;
    flex-shrink: 0;
    border-radius: var(--bubble-radius, 18px);
    overflow: hidden;
    border: 1px solid color-mix(in srgb, var(--stage-accent, var(--accent)) 32%, var(--contour-edge));
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--stage-accent, var(--accent)) 22%, transparent);
    transition: border-radius 180ms var(--ease-out-expo), border-color 180ms ease;
    --wave-a1: #ff8e36;
    --wave-a2: #e0568a;
    --wave-a3: #7c5cff;
    --wave-b1: #ffba6b;
    --wave-b2: #a855f7;
    background:
      radial-gradient(240px 120px at 18% 24%, rgb(255 148 66 / 44%), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, rgb(138 92 246 / 46%), transparent 72%),
      linear-gradient(135deg, #21152c 0%, #12182b 55%, #23152a 100%);
    user-select: none;
  }

  .preview-stage[data-atm="classic"] {
    --wave-a1: #4f9be8;
    --wave-a2: #3875c4;
    --wave-a3: #2a5396;
    --wave-b1: #7dc4ff;
    --wave-b2: #4172b8;
    background:
      radial-gradient(220px 120px at 20% 25%, rgb(94 165 232 / 38%), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(58 122 204 / 36%), transparent 72%),
      linear-gradient(135deg, #0f1c2e 0%, #0d1624 100%);
  }

  .preview-stage[data-atm="aurora"] {
    --wave-a1: #3898ff;
    --wave-a2: #24d0bc;
    --wave-a3: #8b5cf6;
    --wave-b1: #60d6ff;
    --wave-b2: #6366f1;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(56 152 255 / 48%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(32 206 184 / 42%), transparent 72%),
      linear-gradient(135deg, #101b30 0%, #181430 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage {
    background:
      radial-gradient(240px 120px at 18% 24%, rgb(255 186 122 / 65%), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, rgb(196 164 252 / 60%), transparent 72%),
      linear-gradient(135deg, #fde8d6 0%, #f5e6fa 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="classic"] {
    background:
      radial-gradient(220px 120px at 20% 25%, rgb(156 206 252 / 72%), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(164 232 212 / 64%), transparent 72%),
      linear-gradient(135deg, #d7e9fb 0%, #dcf1e4 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="aurora"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(146 204 255 / 72%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(144 236 220 / 68%), transparent 72%),
      linear-gradient(135deg, #dfeeff 0%, #e4e2fc 100%);
  }

  .wave-bg {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }

  .preview-hint {
    position: absolute;
    top: 10px;
    left: 12px;
    font-size: 11px;
    color: var(--text);
    opacity: 0.78;
    pointer-events: none;
  }

  .drag-anchor {
    position: absolute;
    left: 0;
    top: 0;
    cursor: grab;
    touch-action: none;
    user-select: none;
  }

  .drag-anchor:active {
    cursor: grabbing;
  }

  .crystal-capsule,
  .crystal-orb {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text);
    font-size: 15px;
    user-select: none;
  }

  .preview-stage[data-accent="glacier"] {
    --stage-accent: #5ea5e8;
  }

  .preview-stage[data-accent="emerald"] {
    --stage-accent: #3ecf8e;
  }

  .preview-stage[data-accent="violet"] {
    --stage-accent: #a78bfa;
  }

  .preview-stage[data-accent="amber"] {
    --stage-accent: #f0a43c;
  }

  .preview-stage[data-accent="rose"] {
    --stage-accent: #f47296;
  }

  .preview-stage[data-accent="graphite"] {
    --stage-accent: #b6c2cf;
  }

  .crystal-capsule {
    gap: 14px;
    height: 44px;
    padding: 0 18px;
    border-radius: calc(var(--bubble-radius, 18px) + 4px);
    transition: border-radius 180ms var(--ease-out-expo);
  }

  .crystal-orb {
    width: 44px;
    height: 44px;
    border-radius: 50%;
  }

  .dimmed {
    opacity: 0.52;
  }

  .tier-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .tier-row {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 10px 12px;
    border-radius: 14px;
    background: transparent;
    border: 1px solid var(--contour-edge);
    color: var(--text);
    font-weight: 400;
    text-align: left;
  }

  .tier-row:hover {
    background: var(--bg-hover);
  }

  .tier-row.selected {
    background: var(--bg-input);
    border-color: var(--accent);
  }

  .atm-group {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .atm-pill {
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    background: var(--bg-input);
    border: 1px solid transparent;
    color: var(--text);
    font-size: 13px;
    font-weight: 500;
  }

  .atm-pill.on {
    background: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }

  .palette-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .palette-swatch {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
    color: var(--text);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition:
      border-color 160ms ease,
      box-shadow 160ms ease,
      background 160ms ease;
  }

  .palette-swatch:hover {
    background: var(--bg-hover);
  }

  .palette-swatch.on {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-input));
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent);
    font-weight: 600;
  }

  .palette-dot {
    width: 14px;
    height: 14px;
    border-radius: 999px;
    flex-shrink: 0;
    box-shadow:
      inset 0 0 0 1px rgb(255 255 255 / 26%),
      0 1px 3px rgb(0 0 0 / 25%);
  }

  .palette-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* 2-card Liquid Glass Folder Layout Picker */
  .layout-picker {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .layout-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 12px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--bg-input) 72%, transparent);
    border: 1px solid var(--contour-edge);
    color: var(--text);
    transition:
      border-color 180ms ease,
      box-shadow 220ms ease,
      background 180ms ease,
      transform 180ms var(--ease-out-expo);
  }

  .layout-card:hover {
    background: color-mix(in srgb, var(--bg-hover) 82%, transparent);
  }

  .layout-card.on {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 10%, var(--bg-input));
    box-shadow: 0 8px 22px -12px color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .layout-wire {
    position: relative;
    width: 100%;
    height: 60px;
    border-radius: 12px;
    background:
      radial-gradient(120px 60px at 16% 18%, color-mix(in srgb, var(--accent) 26%, transparent), transparent 72%),
      radial-gradient(120px 60px at 86% 84%, rgb(139 92 246 / 20%), transparent 74%),
      color-mix(in srgb, var(--bg) 78%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-edge) 85%, transparent);
    display: flex;
    padding: 6px;
    gap: 6px;
    overflow: hidden;
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 12%);
  }

  .layout-wire.top {
    flex-direction: column;
    gap: 5px;
  }

  .wire-rail {
    width: 20px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 4px 3px;
    border-radius: 9px;
    background: color-mix(in srgb, var(--bg-raised, var(--bg-input)) 86%, transparent);
    border: 1px solid var(--contour-edge);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
  }

  .wire-bar {
    height: 15px;
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-raised, var(--bg-input)) 86%, transparent);
    border: 1px solid var(--contour-edge);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 18%);
  }

  .wire-pill {
    display: block;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 28%, transparent);
  }

  .wire-rail .wire-pill {
    width: 10px;
    height: 10px;
  }

  .wire-bar .wire-pill {
    width: 18px;
    height: 7px;
  }

  .wire-pill.active {
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 68%, #fff));
    box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 55%, transparent);
  }

  .wire-bar .wire-pill.active {
    width: 24px;
  }

  .wire-list {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 5px;
    padding: 5px 7px;
    border-radius: 9px;
    background: color-mix(in srgb, var(--bg-hover) 58%, transparent);
    border: 1px solid rgb(255 255 255 / 8%);
  }

  .wire-row {
    display: block;
    height: 6px;
    width: 82%;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 22%, transparent);
  }

  .wire-row.short {
    width: 56%;
  }

  .layout-title {
    font-size: calc(13px * var(--ui-scale, 1));
    font-weight: 500;
  }

  .text-scale-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .compact-reset {
    padding: 3px 9px;
    font-size: 12px;
    border-radius: 999px;
  }

  /* Tools Action Cards */
  .action-grid {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .action-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    padding: 11px 14px;
    border-radius: 14px;
    background: var(--bg-input);
    border: 1px solid var(--contour-edge);
    color: var(--text);
    text-align: left;
  }

  .action-card:hover {
    background: var(--bg-hover);
  }

  .action-title {
    font-size: 14px;
    font-weight: 600;
  }

  /* Account Badge & Signout */
  .account-badge {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 16px;
    background: var(--bg-input);
    min-width: 0;
  }

  .account-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
  }

  .account-title {
    font-size: 15px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .version-pill {
    flex: none;
    padding: 4px 10px;
    border-radius: var(--radius-pill);
    background: var(--bg);
    border: 1px solid var(--border);
    font-size: 12px;
    color: var(--text-dim);
  }

  .signout-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border-radius: 14px;
    background: var(--bg-input);
  }

  .danger {
    background: var(--danger);
    color: var(--danger-text);
  }

  .danger-text {
    color: var(--danger);
  }

  .range-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .os-range {
    width: 100%;
    accent-color: var(--accent);
    cursor: pointer;
  }

  .os-number {
    width: 82px;
    padding: 5px 8px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    text-align: right;
    font: inherit;
    font-size: 13px;
  }

  .flex-textarea {
    width: 100%;
    min-height: 64px;
    resize: vertical;
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
    font-size: 13px;
    line-height: 1.4;
  }

  .chip-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .chip-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .chip-pill:hover {
    border-color: var(--accent);
  }

  .chip-pill.on {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }

  @media (max-width: 740px) {
    .hub-head {
      flex-wrap: wrap;
      gap: 8px;
    }

    .hub-search {
      order: 3;
      flex: 1 0 100%;
      max-width: none;
      margin-left: 0;
    }

    .hub-body {
      flex-direction: column;
    }

    .hub-rail {
      width: 100%;
      flex-direction: row;
      overflow-x: auto;
      overflow-y: hidden;
      border-right: none;
      border-bottom: 1px solid var(--border);
      padding: 8px 10px;
      scrollbar-width: none;
    }

    .hub-rail::-webkit-scrollbar {
      display: none;
    }

    .rail-tab {
      width: auto;
      flex-shrink: 0;
      white-space: nowrap;
      padding: 7px 12px;
    }

    .hub-stage {
      padding: 14px 14px 18px;
    }

    .layout-picker {
      grid-template-columns: 1fr;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .stage-panel {
      animation: none !important;
    }
  }
</style>
