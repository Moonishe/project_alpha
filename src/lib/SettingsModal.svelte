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
  import Logo from "./Logo.svelte";
  import { liquidGlass, createPillSpring, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import { ICON_PACK_OPTIONS, packIconUrl } from "./iconPacks";
  import { isWindowsDesktop, resolveDesktopIcon } from "./desktopAppearance";
  import gearIcon from "../../src-tauri/icons/system/32x32.png";
  import flightIcon from "../../src-tauri/icons/system/flight.png";
  import monogramIcon from "../../src-tauri/icons/system/monogram.png";
  import nothingIcon from "../../src-tauri/icons/system/nothing.png";
  import upixelIcon from "../../src-tauri/icons/system/upixel.png";
  import { api, formatFileSize, type AppSettings, type Me, type SessionDeviceInfo } from "./ipc";
  import { showToast } from "./notify.svelte";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import NeuralTypingPreview from "./NeuralTypingPreview.svelte";
  import { CUSTOM_NEURAL_PRESET_ID, NEURAL_PRESETS, applyNeuralPreset } from "./neuralTyping";
  import {
    applyTextSize,
    applyVisualSettings,
    bubblePctToPx,
    normalizeHexColor,
    pctToBubbleRadius,
    pctToTextSize,
    saveSettings,
    saveSettingsDebounced,
    settings as prefs,
    type AccentPalette,
    type Atmosphere,
    type BubbleRadius,
    type ChatWeekdayMode,
    type GlassTier,
    type IconTintMode,
    type LinkGuardMode,
    type ListDensity,
    type NeuralCursorStyle,
    type NeuralGlowColor,
    type UndoSendMode,
  } from "./settings.svelte";
  import type { Theme } from "./theme";

  const desktopIcons = [
    { id: "auto", name: "По набору" },
    { id: "gear", name: "Шестерня" },
    { id: "flight", name: "Самолёт" },
    { id: "monogram", name: "Монограмма" },
    { id: "nothing", name: "NOTHING" },
    { id: "upixel", name: "UPixel" },
  ] as const;
  const desktopIconImages = { gear: gearIcon, flight: flightIcon, monogram: monogramIcon, nothing: nothingIcon, upixel: upixelIcon };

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
    | "lazyAccounts"
    | "shredBeforeDelete";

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
      desc: "Физическое преломление Снелла, призматическая дисперсия и 3D-блик граней.",
    },
    {
      id: "natural",
      title: "Естественный",
      desc: "Жидкое стекло iOS 27 с двухъядерным рассеиванием и мягким рельефом.",
    },
    {
      id: "soft",
      title: "Мягкий",
      desc: "Плотное сатиновое стекло без линзового искажения для максимальной читаемости.",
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

  const CUSTOM_QUICK_COLORS = ["#00d2ff", "#ff5e7e", "#84cc16", "#e879f9", "#f97316", "#14b8a6"] as const;

  const BUBBLE_RADIUS_PRESETS: { pct: number; label: string }[] = [
    { pct: 0, label: "Строгие" },
    { pct: 30, label: "Компактные" },
    { pct: 50, label: "Современные" },
    { pct: 70, label: "Округлые" },
    { pct: 100, label: "Капсулы" },
  ];

  const LIST_DENSITY_OPTIONS: { id: ListDensity; label: string }[] = [
    { id: "comfortable", label: "Комфортная" },
    { id: "compact", label: "Компактная" },
  ];

  const ICON_TINT_OPTIONS: { id: IconTintMode; label: string }[] = [
    { id: "adaptive", label: "Адаптивный" },
    { id: "accent", label: "Акцент" },
    { id: "mono", label: "Монохром" },
  ];

  function applyPrivacyPreset(preset: "normal" | "stealth" | "max") {
    const plan: Record<
      "ghostRead" | "ghostTyping" | "ghostOnline" | "saveDeleted" | "saveTtl" | "cacheRemovedChats" | "shredBeforeDelete",
      boolean
    > =
      preset === "normal"
        ? {
            ghostRead: false,
            ghostTyping: false,
            ghostOnline: false,
            saveDeleted: false,
            saveTtl: false,
            cacheRemovedChats: false,
            shredBeforeDelete: false,
          }
        : preset === "stealth"
          ? {
              ghostRead: true,
              ghostTyping: true,
              ghostOnline: true,
              saveDeleted: true,
              saveTtl: false,
              cacheRemovedChats: true,
              shredBeforeDelete: false,
            }
          : {
              ghostRead: true,
              ghostTyping: true,
              ghostOnline: true,
              saveDeleted: true,
              saveTtl: true,
              cacheRemovedChats: true,
              shredBeforeDelete: true,
            };
    for (const [key, value] of Object.entries(plan) as [keyof typeof plan, boolean][]) {
      if (Boolean(privacy?.[key]) !== value) ontoggleSetting(key, value);
    }
  }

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

  let customHexDraft = $state(prefs.customAccentColor);
  $effect(() => {
    customHexDraft = prefs.customAccentColor;
  });

  function setCustomAccentColor(rawHex: string, persist = true) {
    const clean = normalizeHexColor(rawHex, prefs.customAccentColor);
    prefs.accentPalette = "custom";
    prefs.customAccentColor = clean;
    customHexDraft = clean;
    if (persist) {
      saveSettings();
    } else {
      applyVisualSettings();
      saveSettingsDebounced();
    }
  }

  function handleCustomHexInput(rawValue: string) {
    customHexDraft = rawValue;
    const candidate = rawValue.startsWith("#") ? rawValue : `#${rawValue}`;
    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(candidate.trim())) {
      const clean = normalizeHexColor(candidate, prefs.customAccentColor);
      prefs.accentPalette = "custom";
      prefs.customAccentColor = clean;
      applyVisualSettings();
      saveSettingsDebounced();
    }
  }

  function setTextScalePct(raw: number, persist = true) {
    const pct = Math.max(0, Math.min(200, Math.round(raw)));
    prefs.textScalePct = pct;
    prefs.textSize = pctToTextSize(pct);
    if (persist) {
      saveSettings();
    } else {
      applyTextSize();
      saveSettingsDebounced();
    }
  }

  function setBubbleRadiusPct(raw: number, persist = true) {
    const pct = Math.max(0, Math.min(100, Math.round(raw)));
    prefs.bubbleRadiusPct = pct;
    prefs.bubbleRadius = pctToBubbleRadius(pct);
    if (persist) {
      saveSettings();
    } else {
      applyVisualSettings();
      saveSettingsDebounced();
    }
  }

  function setGlassTransparency(raw: number, persist = true) {
    prefs.glassTransparency = Math.max(0, Math.min(100, Math.round(raw)));
    if (persist) {
      saveSettings();
    } else {
      applyVisualSettings();
      saveSettingsDebounced();
    }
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

  let phoneRevealed = $state(false);
  $effect(() => {
    void me.id;
    phoneRevealed = false;
  });

  async function copyAccountText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(label, "ok");
    } catch {
      showToast("Не удалось скопировать", "error");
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

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.repeat) {
      if (overlayAboveDrawerOpen()) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      onclose();
    } else if (event.key === "Tab") {
      if (overlayAboveDrawerOpen()) return;
      trapFocusInContainer(event, box);
    }
  }

  function commitVisual() {
    saveSettings();
  }

  const previewBubbleRadius = $derived(`${bubblePctToPx(prefs.bubbleRadiusPct).outer}px`);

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
    use:liquidGlass={{ radius: 24, tier: "panel" }}
  >
    <header class="hub-head">
      <h2>{mode === "saver" ? "Экономия памяти" : "Настройки"}</h2>
      <div class="hub-search">
        <span class="hub-search-ico" aria-hidden="true">
          <Icon name="search" size={15} strokeWidth={1.9} />
        </span>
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
        <span class="rail-pill glass-surface" bind:this={railPillEl} use:liquidGlass={{ radius: 12, tier: "capsule" }} aria-hidden="true"></span>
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
            <Icon
              name={tab.id === "privacy"
                ? "shield"
                : tab.id === "appearance"
                  ? "sparkle"
                  : tab.id === "interface"
                    ? "layout"
                    : tab.id === "tools"
                      ? "wrench"
                      : tab.id === "memory"
                        ? "cpu"
                        : "user"}
              size={17}
              strokeWidth={1.8}
            />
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
              <div class="privacy-head-bar">
                <h3 class="group-title">Режим невидимки</h3>
                <div class="privacy-presets" role="group" aria-label="Профили приватности">
                  <button
                    type="button"
                    class="preset-chip"
                    class:on={!privacy?.ghostRead && !privacy?.ghostTyping && !privacy?.ghostOnline && !privacy?.saveDeleted && !privacy?.saveTtl}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={() => applyPrivacyPreset("normal")}
                  >Обычный</button>
                  <button
                    type="button"
                    class="preset-chip"
                    class:on={Boolean(privacy?.ghostRead && privacy?.ghostTyping && privacy?.ghostOnline && privacy?.saveDeleted && !privacy?.saveTtl)}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={() => applyPrivacyPreset("stealth")}
                  >Скрытный</button>
                  <button
                    type="button"
                    class="preset-chip"
                    class:on={Boolean(privacy?.ghostRead && privacy?.ghostTyping && privacy?.ghostOnline && privacy?.saveDeleted && privacy?.saveTtl && privacy?.shredBeforeDelete)}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={() => applyPrivacyPreset("max")}
                  >Максимум</button>
                </div>
              </div>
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
              <h3 class="group-title">Anti-Delete и безопасное удаление</h3>
              <div class="card-group">
                <div class="pref-grid-2">
                  <label class="pref-row compact">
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
                  <label class="pref-row compact">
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
                </div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кэшировать удалённые чаты</span>
                    <span class="pref-note">При кике или удалении история остаётся в архиве.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.cacheRemovedChats ?? false}
                    onchange={(event) => ontoggleSetting("cacheRemovedChats", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.cacheRemovedChats ?? false} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Затирать свои сообщения перед удалением</span>
                    <span class="pref-note">При удалении у всех пытается по очереди заменить текст на точку, запятую и «777» в личных чатах и обычных группах.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.shredBeforeDelete ?? false}
                    onchange={(event) => ontoggleSetting("shredBeforeDelete", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.shredBeforeDelete ?? false} aria-hidden="true"></span>
                </label>
              </div>
              <p class="dim hint">
                Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
              </p>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Наблюдатель (TheLooker)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Наблюдатель за чатами (TheLooker)</span>
                    <span class="pref-note">Показывает в профиле и шапке ЛС, в каком общем чате собеседник печатает или был активен.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    bind:checked={prefs.theLookerEnabled}
                    onchange={saveSettings}
                  />
                  <span class="os-switch" class:on={prefs.theLookerEnabled} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Ссылки и защита</h3>
              <div class="card-group">
                <div class="pref-grid-2">
                  <label class="pref-row compact">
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
                  <label class="pref-row compact">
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
                </div>

                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Очищать ссылки перед отправкой</span>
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

                <label class="pref-row link-setting-row">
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
                    <option value="off">Выключено</option>
                    <option value="warn">Предупреждать</option>
                    <option value="strict">Строгий</option>
                  </select>
                </label>

                <div class="pref-row link-setting-row">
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

                <details class="pref-details" open={isSearching || prefs.linkGuardAllowlist.length > 0}>
                  <summary class="pref-details-summary">
                    <span>Разрешённые домены ({prefs.linkGuardAllowlist.length})</span>
                  </summary>
                  <div class="pref-stack compact-stack">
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
                </details>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">AdBlock и реестр мошенников</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Скрывать рекламные посты в каналах</span>
                    <span class="pref-note">Фильтрация по ключевым словам, хештегам и рекламным ссылкам.</span>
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

                <details class="pref-details" open={isSearching || prefs.adBlockEnabled}>
                  <summary class="pref-details-summary">
                    <span>Ключевые слова и белый список ({prefs.adBlockWhitelist.length})</span>
                  </summary>
                  <div class="pref-stack compact-stack">
                    <label for="adblock-keywords" class="pref-title">Ключевые слова фильтра</label>
                    <textarea
                      id="adblock-keywords"
                      class="flex-textarea"
                      rows="2"
                      value={prefs.adBlockKeywords}
                      placeholder="#реклама, erid:, промокод…"
                      oninput={(event) => {
                        prefs.adBlockKeywords = event.currentTarget.value;
                        saveSettings();
                      }}
                    ></textarea>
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
                      <span class="pref-note">Белый список пуст.</span>
                    {/if}
                  </div>
                </details>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Проверять локальную базу мошенников</span>
                    <span class="pref-note">Проверка выполняется оффлайн без запросов в сеть.</span>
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
                        <span class="pref-note">Импорт JSON-реестра для оффлайн-проверки аккаунтов и каналов.</span>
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
                style:--stage-accent={prefs.accentPalette === "custom" ? prefs.customAccentColor : undefined}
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
                  <g opacity="0.22" stroke="currentColor" stroke-width="1.5">
                    <line x1="36" y1="0" x2="36" y2="148" />
                    <line x1="72" y1="0" x2="72" y2="148" />
                    <line x1="108" y1="0" x2="108" y2="148" />
                    <line x1="144" y1="0" x2="144" y2="148" />
                    <line x1="180" y1="0" x2="180" y2="148" />
                    <line x1="216" y1="0" x2="216" y2="148" />
                    <line x1="252" y1="0" x2="252" y2="148" />
                    <line x1="288" y1="0" x2="288" y2="148" />
                    <line x1="324" y1="0" x2="324" y2="148" />
                    <line x1="360" y1="0" x2="360" y2="148" />
                  </g>
                  <circle cx="96" cy="52" r="22" fill="var(--wave-a1)" opacity="0.45" />
                  <circle cx="268" cy="48" r="26" fill="var(--wave-b1)" opacity="0.4" />
                </svg>
                <div class="preview-backdrop-lines" aria-hidden="true">
                  <span>OXIGRAM · LIQUID GLASS 2.0</span>
                  <span>Преломление Снелла · Хроматическая дисперсия</span>
                </div>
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
                    data-glow-active={activeDrag?.target === "capsule" ? "true" : undefined}
                    use:liquidGlass={{ radius: 22, tier: "capsule", chromatic: true }}
                    use:squish={{ scale: 0.96 }}
                  >
                    <Icon name="heart" size={16} strokeWidth={1.8} />
                    <Icon name="edit" size={16} strokeWidth={1.8} />
                    <Icon name="search" size={16} strokeWidth={1.8} />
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
                    data-glow-active={activeDrag?.target === "orb" ? "true" : undefined}
                    use:liquidGlass={{ radius: 22, tier: "orb", chromatic: true }}
                    use:squish={{ scale: 0.94 }}
                  >
                    <Icon name="send" size={17} strokeWidth={1.8} />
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
              <div class="card-group" class:dimmed={!prefs.highQuality}>
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="glass-transparency-pct" class="pref-title">Прозрачность стекла</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.glassTransparency}%</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={!prefs.highQuality || prefs.glassTransparency === 65}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setGlassTransparency(65)}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <input
                    id="glass-transparency-pct"
                    class="os-range"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    disabled={!prefs.highQuality}
                    value={prefs.glassTransparency}
                    oninput={(event) => setGlassTransparency(Number(event.currentTarget.value), false)}
                    onchange={(event) => setGlassTransparency(Number(event.currentTarget.value), true)}
                  />
                  <div class="chip-row">
                    {#each [20, 50, 65, 85, 100] as pct (pct)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.glassTransparency === pct}
                        disabled={!prefs.highQuality}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setGlassTransparency(pct)}
                      >
                        {pct}%
                      </button>
                    {/each}
                  </div>
                </div>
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
                <button
                  type="button"
                  class="palette-swatch"
                  class:on={prefs.accentPalette === "custom"}
                  aria-pressed={prefs.accentPalette === "custom"}
                  use:squish={{ scale: 0.92 }}
                  onclick={() => {
                    prefs.accentPalette = "custom";
                    commitVisual();
                  }}
                >
                  <span
                    class="palette-dot custom-dot"
                    style:background={prefs.accentPalette === "custom" ? prefs.customAccentColor : undefined}
                    aria-hidden="true"
                  ></span>
                  <span class="palette-label">Свой цвет</span>
                </button>
              </div>
              {#if prefs.accentPalette === "custom"}
                <div class="custom-palette-bar">
                  <label class="custom-color-pick" aria-label="Палитра своего цвета">
                    <input
                      id="custom-accent-color"
                      type="color"
                      value={prefs.customAccentColor}
                      aria-label="Выбрать свой цвет акцента"
                      oninput={(e) => setCustomAccentColor(e.currentTarget.value, false)}
                      onchange={(e) => setCustomAccentColor(e.currentTarget.value, true)}
                    />
                    <span class="custom-color-chip" style:background={prefs.customAccentColor} aria-hidden="true"></span>
                  </label>
                  <input
                    type="text"
                    class="custom-hex-input"
                    value={customHexDraft}
                    maxlength="7"
                    spellcheck="false"
                    aria-label="HEX цвет акцента"
                    oninput={(e) => handleCustomHexInput(e.currentTarget.value)}
                    onblur={() => (customHexDraft = prefs.customAccentColor)}
                  />
                  <div class="custom-quick-row">
                    {#each CUSTOM_QUICK_COLORS as hex (hex)}
                      <button
                        type="button"
                        class="custom-quick-dot"
                        class:on={prefs.customAccentColor === hex}
                        style:background={hex}
                        aria-label={`Цвет ${hex}`}
                        onclick={() => setCustomAccentColor(hex, true)}
                      ></button>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>

            <div class="stage-section">
              <h3 class="group-title">Набор иконок</h3>
              <div class="icon-pack-grid" role="radiogroup" aria-label="Набор иконок">
                {#each ICON_PACK_OPTIONS as pack (pack.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.iconPack === pack.id}
                    class="icon-pack-card"
                    class:on={prefs.iconPack === pack.id}
                    onclick={() => {
                      prefs.iconPack = pack.id;
                      commitVisual();
                    }}
                  >
                    <div class="icon-pack-preview" aria-hidden="true">
                      {#each ["settings", "search", "chat", "heart"] as const as sampleName (sampleName)}
                        {@const sampleUrl = packIconUrl(pack.id, sampleName)}
                        {#if sampleUrl}
                          <span
                            class="icon-pack-sample ox-icon-pack"
                            class:pixelated={pack.id === "upixel"}
                            style:--ox-icon-url={`url("${sampleUrl}")`}
                          ></span>
                        {:else}
                          <Icon name={sampleName} size={16} strokeWidth={1.8} />
                        {/if}
                      {/each}
                    </div>
                    <span class="icon-pack-title">{pack.label}</span>
                    <span class="icon-pack-note">{pack.caption}</span>
                  </button>
                {/each}
              </div>
              <div class="card-group">
                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Оттенок иконок</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Оттенок иконок">
                    {#each ICON_TINT_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.iconTint === opt.id}
                        class:on={prefs.iconTint === opt.id}
                        use:squish={{ scale: 0.96 }}
                        onclick={() => {
                          prefs.iconTint = opt.id;
                          commitVisual();
                        }}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>
              </div>
            </div>

            {#if isWindowsDesktop()}
              <div class="stage-section">
                <h3 class="group-title">Значок Windows</h3>
                <p class="dim hint" style="margin: 0 0 8px;">
                  Значок окна и трея Windows; «По набору» синхронизируется с выбранным набором иконок.
                </p>
                <div class="desktop-icon-grid" role="radiogroup" aria-label="Форма значка Windows">
                  {#each desktopIcons as icon (icon.id)}
                    <button
                      type="button"
                      role="radio"
                      class="icon-pack-card desktop-icon-option"
                      class:on={prefs.desktopIcon === icon.id}
                      aria-checked={prefs.desktopIcon === icon.id}
                      onclick={() => {
                        prefs.desktopIcon = icon.id;
                        commitVisual();
                      }}
                    >
                      <img src={desktopIconImages[resolveDesktopIcon(icon.id, prefs.iconPack)]} width="32" height="32" alt="" />
                      <span class="icon-pack-title">{icon.name}</span>
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            <div class="stage-section">
              <h3 class="group-title">Стиль пузырей</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="bubble-radius-pct" class="pref-title">Скругление пузырей</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.bubbleRadiusPct}% · {bubblePctToPx(prefs.bubbleRadiusPct).outer}px</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={prefs.bubbleRadiusPct === 70}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setBubbleRadiusPct(70)}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <input
                    id="bubble-radius-pct"
                    class="os-range"
                    type="range"
                    min="0"
                    max="100"
                    step="1"
                    value={prefs.bubbleRadiusPct}
                    oninput={(event) => setBubbleRadiusPct(Number(event.currentTarget.value), false)}
                    onchange={(event) => setBubbleRadiusPct(Number(event.currentTarget.value), true)}
                  />
                  <div class="chip-row">
                    {#each BUBBLE_RADIUS_PRESETS as opt (opt.pct)}
                      <button
                        type="button"
                        class="chip-pill"
                        class:on={prefs.bubbleRadiusPct === opt.pct}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setBubbleRadiusPct(opt.pct)}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>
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
                    oninput={(event) => setTextScalePct(Number(event.currentTarget.value), false)}
                    onchange={(event) => setTextScalePct(Number(event.currentTarget.value), true)}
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

                <div class="pref-grid-2">
                  <label class="pref-row compact" class:dimmed={!prefs.neuralTyping.enabled}>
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

                  <label class="pref-row compact" class:dimmed={!prefs.neuralTyping.enabled}>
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
                </div>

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

                <div class="pref-grid-2">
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
                </div>

                <div class="pref-row wrap compact">
                  <span class="pref-copy">
                    <span class="pref-title">Курсор и цвет</span>
                  </span>
                  <div class="neural-cursor-bar">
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
                    <select
                      class="os-select compact-select"
                      aria-label="Цвет свечения"
                      value={prefs.neuralTyping.glowColor}
                      onchange={(event) => updateNeural({ glowColor: event.currentTarget.value as NeuralGlowColor })}
                    >
                      <option value="iridescent">Иридесцентный</option>
                      <option value="accent">Акцент темы</option>
                      <option value="cyan">Бирюзовый</option>
                      <option value="violet">Фиолетовый</option>
                    </select>
                  </div>
                </div>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Эффект расшифровки</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.neuralTyping.scramble}
                      onchange={(event) => updateNeural({ scramble: event.currentTarget.checked })}
                    />
                    <span class="os-switch" class:on={prefs.neuralTyping.scramble} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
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
                      <span class="wire-row"></span>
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
              <h3 class="group-title">Отмена отправки</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить отмену отправки</span>
                    <span class="pref-note">Показывает кнопку отмены при отправке текста.</span>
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

                <div class="pref-stack undo-options" class:dimmed={!prefs.undoSendEnabled}>
                  <div class="range-head">
                    <label for="undo-send-sec" class="pref-title">Время на отмену</label>
                    <output for="undo-send-sec" class="undo-duration" aria-live="off">{prefs.undoSendSeconds} с</output>
                  </div>
                  <input
                    id="undo-send-sec"
                    class="os-range undo-range"
                    type="range"
                    min="1"
                    max="60"
                    step="1"
                    value={prefs.undoSendSeconds}
                    disabled={!prefs.undoSendEnabled}
                    style:--undo-progress={`${((prefs.undoSendSeconds - 1) / 59) * 100}%`}
                    oninput={(event) => {
                      prefs.undoSendSeconds = Math.max(1, Math.min(60, Number(event.currentTarget.value) || 5));
                      saveSettings();
                    }}
                  />
                </div>

                <div class="pref-stack undo-options" class:dimmed={!prefs.undoSendEnabled}>
                  <span id="undo-send-mode-label" class="pref-title">Режим отмены</span>
                  <div class="segmented undo-modes" role="radiogroup" aria-labelledby="undo-send-mode-label" aria-describedby="undo-send-mode-note">
                    {#each [["delayed", "До отправки"], ["revoke", "После отправки"]] as [modeVal, label] (modeVal)}
                      <label class="undo-mode-option">
                        <input
                          type="radio"
                          name="undo-send-mode"
                          class="sr-only-input"
                          disabled={!prefs.undoSendEnabled}
                          checked={prefs.undoSendMode === modeVal}
                          onchange={() => {
                            prefs.undoSendMode = modeVal as UndoSendMode;
                            saveSettings();
                          }}
                        />
                        <span>{label}</span>
                      </label>
                    {/each}
                  </div>
                  <span id="undo-send-mode-note" class="pref-note">
                    {prefs.undoSendMode === "delayed"
                      ? "Сообщение отправится, когда закончится отсчёт."
                      : "Сообщение отправится сразу. Пока идёт отсчёт, его можно удалить у всех."}
                  </span>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <div class="privacy-head-bar">
                <h3 class="group-title">Умный авто-архив</h3>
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
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Автоматический архив</span>
                    <span class="pref-note">
                      {autoArchiveSummary || "Периодически убирает неактивные и беззвучные чаты в архив."}
                    </span>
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

                <div class="pref-grid-2">
                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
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
                </div>

                <div class="pref-row compact wrap">
                  <label class="pref-copy" for="auto-archive-hours">
                    <span class="pref-title">Порог неактивности (часов)</span>
                  </label>
                  <div class="archive-inline-hours">
                    <button
                      type="button"
                      class="mini-chip"
                      class:on={prefs.autoArchiveInactiveHours === 24}
                      onclick={() => {
                        prefs.autoArchiveInactiveHours = 24;
                        saveSettings();
                      }}
                    >24ч</button>
                    <button
                      type="button"
                      class="mini-chip"
                      class:on={prefs.autoArchiveInactiveHours === 168}
                      onclick={() => {
                        prefs.autoArchiveInactiveHours = 168;
                        saveSettings();
                      }}
                    >7д</button>
                    <button
                      type="button"
                      class="mini-chip"
                      class:on={prefs.autoArchiveInactiveHours === 720}
                      onclick={() => {
                        prefs.autoArchiveInactiveHours = 720;
                        saveSettings();
                      }}
                    >30д</button>
                    <input
                      id="auto-archive-hours"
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
                  </div>
                </div>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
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

                  <label class="pref-row compact">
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
                </div>

                <label class="pref-row compact">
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
                  {#if me.username || me.phone}
                    <div class="account-contact-row">
                      {#if me.username}
                        <button
                          type="button"
                          class="account-copy-btn"
                          title="Нажмите, чтобы скопировать юзернейм"
                          onclick={() => void copyAccountText(`@${me.username}`, "Юзернейм скопирован")}
                        >
                          @{me.username}
                        </button>
                      {/if}
                      {#if me.username && me.phone}
                        <span class="pref-note" aria-hidden="true">·</span>
                      {/if}
                      {#if me.phone}
                        <button
                          type="button"
                          class="account-copy-btn account-phone-btn"
                          class:blurred={!phoneRevealed}
                          aria-label={phoneRevealed ? "Скопировать номер телефона" : "Показать номер телефона"}
                          title={phoneRevealed ? "Нажмите ещё раз, чтобы скопировать номер" : "Нажмите, чтобы показать номер"}
                          onclick={() => {
                            if (!phoneRevealed) {
                              phoneRevealed = true;
                              return;
                            }
                            void copyAccountText(`+${me.phone}`, "Номер скопирован");
                          }}
                        >
                          +{me.phone}
                        </button>
                      {/if}
                    </div>
                  {/if}
                </div>
                <span class="version-pill"><Logo size={18} /> Oxigram {version || "—"}</span>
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
    animation: settings-backdrop-in 170ms ease both;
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
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    animation: settings-hub-in 220ms var(--ease-out-expo) both;
  }

  @keyframes settings-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes settings-hub-in {
    from {
      opacity: 0;
      transform: translateY(10px) scale(0.975);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  .hub-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 16px;
    border-bottom: 1px solid rgb(255 255 255 / 9%);
    flex: none;
  }

  .hub-head h2 {
    margin: 0;
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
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
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    pointer-events: none;
  }

  .hub-search-input {
    width: 100%;
    padding: 6px 28px 6px 30px;
    border-radius: var(--radius-pill);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    border: 1px solid rgb(255 255 255 / 10%);
    border-radius: var(--radius-pill);
    background: rgb(255 255 255 / 6%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .hub-search-clear:hover {
    background: rgb(255 255 255 / 14%);
    border-color: rgb(255 255 255 / 20%);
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
    border: 1px solid rgb(255 255 255 / 10%);
    border-radius: var(--radius-pill);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 64%, rgb(12 16 24 / 58%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
    color: var(--text-dim);
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .close-btn:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 11%) 0%, rgb(255 255 255 / 3%) 100%),
      color-mix(in srgb, var(--bg-hover) 78%, rgb(18 23 34 / 70%));
    border-color: rgb(255 255 255 / 20%);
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
    border-right: 1px solid rgb(255 255 255 / 9%);
    overflow-y: auto;
  }

  .rail-pill {
    position: absolute;
    left: 0;
    top: 0;
    opacity: 0;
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
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    text-align: left;
    transition: color 160ms ease;
  }

  .rail-tab:hover {
    color: var(--text);
  }

  .rail-tab:hover .rail-ico {
    color: var(--accent);
  }

  .rail-tab.on {
    color: var(--text);
    font-weight: 600;
  }

  .rail-tab.on .rail-ico {
    color: var(--accent);
    filter: var(--icon-accent-glow);
  }

  .rail-ico {
    display: inline-flex;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: color 160ms ease, filter 160ms ease;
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
    padding: 12px 16px 16px;
  }

  .stage-panel {
    display: flex;
    flex-direction: column;
    gap: 12px;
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
    gap: 6px;
    min-width: 0;
  }

  .search-empty {
    margin: 24px 0;
    text-align: center;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .group-title {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    border-radius: 14px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 9%),
      0 4px 14px rgb(0 0 0 / 16%);
    overflow: hidden;
  }

  .card-group > * + * {
    border-top: 1px solid rgb(255 255 255 / 8%);
  }

  .card-group > .pref-actions {
    padding: 8px 12px;
  }

  .pref-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 7px 12px;
    border-radius: 0;
    background: transparent;
    cursor: pointer;
    min-width: 0;
  }

  .pref-row.compact {
    padding: 6px 12px;
  }

  .pref-row.wrap {
    flex-wrap: wrap;
    cursor: default;
  }

  .pref-stack {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 7px 12px;
    border-radius: 0;
    background: transparent;
    min-width: 0;
  }

  .pref-grid-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .pref-grid-2 > :nth-child(2n + 1) {
    border-right: 1px solid rgb(255 255 255 / 9%);
  }

  .pref-grid-2 > :nth-child(n + 3) {
    border-top: 1px solid rgb(255 255 255 / 9%);
  }

  .privacy-head-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  .privacy-presets {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .preset-chip,
  .mini-chip {
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(12 16 24 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
  }

  .preset-chip:hover,
  .mini-chip:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 72%));
    border-color: rgb(255 255 255 / 18%);
    color: var(--text);
  }

  .preset-chip.on,
  .mini-chip.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 50%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  .pref-details-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 7px 12px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text-dim);
    cursor: pointer;
    user-select: none;
    list-style: none;
  }

  .pref-details-summary::-webkit-details-marker {
    display: none;
  }

  .pref-details-summary::after {
    content: "▾";
    font-size: 11px;
    opacity: 0.7;
    transition: transform 160ms ease;
  }

  .pref-details[open] > .pref-details-summary::after {
    transform: rotate(180deg);
  }

  .compact-stack {
    padding-top: 2px;
    border-top: 1px solid rgb(255 255 255 / 9%);
  }

  .archive-inline-hours {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .neural-cursor-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    flex: 1;
    justify-content: flex-end;
    min-width: 0;
  }

  .compact-select {
    max-width: 170px;
    padding: 4px 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
  }

  .device-report {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .pref-note {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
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
    border: 1px solid rgb(255 255 255 / 12%);
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 70%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    max-width: 210px;
    min-width: 0;
  }

  .os-select:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .link-setting-row {
    flex-wrap: wrap;
  }

  .link-setting-row .pref-copy {
    flex: 1 1 14rem;
  }

  .link-setting-row .os-select {
    flex: none;
    width: max-content;
    max-width: 100%;
  }

  .link-setting-row .pref-actions {
    flex-wrap: wrap;
    max-width: 100%;
  }

  .segmented {
    display: flex;
    padding: 2px;
    gap: 2px;
    border-radius: var(--radius-pill);
    background:
      linear-gradient(180deg, rgb(0 0 0 / 16%) 0%, rgb(255 255 255 / 3%) 100%),
      color-mix(in srgb, var(--bg-raised) 76%, rgb(8 11 18 / 78%));
    overflow: hidden;
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 28%);
  }

  .segmented button {
    padding: 5px 11px;
    border: 1px solid transparent;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .segmented button:hover:not(.on) {
    color: var(--text);
    background: rgb(255 255 255 / 5%);
  }

  .segmented button.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 10%) 100%),
      color-mix(in srgb, var(--accent) 24%, rgb(18 23 34 / 82%));
    border-color: color-mix(in srgb, var(--accent) 48%, rgb(255 255 255 / 26%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 25%),
      0 2px 8px color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  .undo-options {
    gap: 8px;
    padding-block: 10px;
  }

  .undo-duration {
    color: var(--accent);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .undo-options .undo-range {
    height: 20px;
    margin: 0;
    padding: 0;
    border: none;
    box-shadow: none;
    background: linear-gradient(
      to right,
      color-mix(in srgb, var(--accent) 76%, rgb(255 255 255 / 16%)) 0 var(--undo-progress),
      rgb(255 255 255 / 12%) var(--undo-progress) 100%
    ) center / 100% 6px no-repeat;
  }

  :global(:root[data-theme="light"]) .undo-options .undo-range {
    background: linear-gradient(
      to right,
      color-mix(in srgb, var(--accent) 82%, white 10%) 0 var(--undo-progress),
      rgb(15 23 42 / 12%) var(--undo-progress) 100%
    ) center / 100% 6px no-repeat;
  }

  .undo-modes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 3px;
    padding: 3px;
  }

  .undo-mode-option {
    position: relative;
    display: grid;
    place-items: center;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: max(4px, calc(var(--radius-control, 12px) - 4px));
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    text-align: center;
    overflow-wrap: anywhere;
    transition: background 150ms ease, border-color 150ms ease, color 150ms ease, box-shadow 150ms ease;
  }

  .undo-mode-option:has(:enabled) {
    cursor: pointer;
  }

  .undo-mode-option:has(:enabled):hover {
    color: var(--text);
    background: rgb(255 255 255 / 5%);
  }

  .undo-mode-option:has(:checked) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 10%) 100%),
      color-mix(in srgb, var(--accent) 24%, rgb(18 23 34 / 82%));
    border-color: color-mix(in srgb, var(--accent) 48%, rgb(255 255 255 / 26%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 25%),
      0 2px 8px color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .undo-mode-option:has(:enabled):hover {
    background: rgb(15 23 42 / 5%);
  }

  :global(:root[data-theme="light"]) .undo-mode-option:has(:checked) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 2px 8px color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--text);
  }

  .undo-mode-option:has(:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* Crystal Glass Preview Stage */
  .preview-stage {
    position: relative;
    height: 118px;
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

  .preview-backdrop-lines {
    position: absolute;
    inset: auto 14px 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    pointer-events: none;
    opacity: 0.72;
  }

  .preview-backdrop-lines span:first-child {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 800;
    letter-spacing: 0.1em;
    color: var(--text);
  }

  .preview-backdrop-lines span:last-child {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .preview-hint {
    position: absolute;
    top: 10px;
    left: 12px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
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
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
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

  .preview-stage[data-accent="custom"] {
    border-color: color-mix(in srgb, var(--stage-accent, var(--accent)) 40%, var(--contour-edge));
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--stage-accent, var(--accent)) 28%, transparent);
  }

  .crystal-capsule :global(.ox-icon),
  .crystal-orb :global(.ox-icon) {
    filter: var(--icon-accent-glow);
  }

  .crystal-capsule {
    gap: 14px;
    height: 44px;
    padding: 0 18px;
    border-radius: calc(var(--bubble-radius, 18px) + 4px);
    box-shadow:
      0 14px 30px -10px color-mix(in srgb, var(--stage-accent, var(--accent)) 28%, transparent),
      var(--glass-shadow),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 92%, white 18%),
      inset 0 -1px 0.5px color-mix(in srgb, var(--contour-mid) 84%, transparent);
    transition: border-radius 180ms var(--ease-out-expo), box-shadow 180ms ease;
  }

  .crystal-orb {
    width: 44px;
    height: 44px;
    border-radius: 50%;
    box-shadow:
      0 12px 26px -8px color-mix(in srgb, var(--stage-accent, var(--accent)) 32%, transparent),
      var(--glass-shadow),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 92%, white 18%),
      inset 0 -1px 0.5px color-mix(in srgb, var(--contour-mid) 84%, transparent);
  }

  .dimmed {
    opacity: 0.52;
  }

  .tier-list {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .tier-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 72%, rgb(10 14 22 / 64%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .tier-row:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 8%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 78%, rgb(16 21 30 / 70%));
    border-color: rgb(255 255 255 / 18%);
  }

  .tier-row.selected {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 12%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 20%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .atm-group {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }

  .atm-pill {
    padding: 7px 10px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .atm-pill:hover:not(.on) {
    border-color: rgb(255 255 255 / 18%);
  }

  .atm-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 24%, rgb(18 23 34 / 80%));
    border-color: color-mix(in srgb, var(--accent) 54%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 20%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  .palette-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(134px, 1fr));
    gap: 6px;
  }

  .palette-swatch {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 7px 9px;
    border-radius: var(--radius-control, 12px);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition:
      border-color 160ms ease,
      box-shadow 160ms ease,
      background 160ms ease;
  }

  .palette-swatch:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 8.5%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 80%, rgb(16 21 30 / 72%));
    border-color: rgb(255 255 255 / 18%);
  }

  .palette-swatch.on {
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(255 255 255 / 30%));
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 20%, rgb(18 23 34 / 80%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent);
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

  .palette-dot.custom-dot {
    background: conic-gradient(#ff5e7e, #f0a43c, #84cc16, #00d2ff, #a78bfa, #ff5e7e);
  }

  .palette-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .custom-palette-bar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 12px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    animation: stage-enter-y 160ms var(--ease-out-expo) both;
  }

  .custom-color-pick {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    border-radius: 9px;
    overflow: hidden;
    cursor: pointer;
    border: 1px solid rgb(255 255 255 / 14%);
  }

  .custom-color-pick input[type="color"] {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    padding: 0;
    border: 0;
    cursor: pointer;
  }

  .custom-color-chip {
    width: 100%;
    height: 100%;
    border-radius: inherit;
    pointer-events: none;
  }

  .custom-hex-input {
    width: 96px;
    padding: 5px 8px;
    border-radius: 9px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4%) 0%, rgb(255 255 255 / 1%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 72%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    text-transform: lowercase;
  }

  .custom-quick-row {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
  }

  .custom-quick-dot {
    width: 20px;
    height: 20px;
    padding: 0;
    border-radius: 999px;
    border: 2px solid transparent;
    cursor: pointer;
    transition: transform 130ms ease, border-color 130ms ease;
  }

  .custom-quick-dot:hover {
    transform: scale(1.12);
  }

  .custom-quick-dot.on {
    border-color: var(--text);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 45%, transparent);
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
    border-radius: 18px;
    background: rgb(var(--glass-rgb, 16 22 34) / 36%);
    color: var(--text);
    cursor: pointer;
    transition:
      box-shadow 220ms ease,
      background-color 180ms ease,
      transform 180ms var(--ease-out-expo);
  }

  .layout-card:hover {
    background: rgb(var(--glass-rgb, 16 22 34) / 48%);
  }

  .layout-card.on {
    background: color-mix(in srgb, var(--accent) 12%, rgb(var(--glass-rgb, 16 22 34) / 54%));
    box-shadow:
      0 0 0 1.5px color-mix(in srgb, var(--accent) 78%, transparent),
      0 10px 26px -12px color-mix(in srgb, var(--accent) 52%, transparent),
      var(--glass-shadow),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 92%, white 18%),
      inset 0 -1px 0.5px var(--contour-mid);
  }

  :global(:root[data-theme="light"]) .layout-card {
    background: rgb(255 255 255 / 66%);
  }

  :global(:root[data-theme="light"]) .layout-card:hover {
    background: rgb(255 255 255 / 82%);
  }

  :global(:root[data-theme="light"]) .layout-card.on {
    background: color-mix(in srgb, var(--accent) 8%, rgb(255 255 255 / 90%));
  }

  .layout-wire {
    position: relative;
    width: 100%;
    height: 78px;
    border-radius: 13px;
    background:
      radial-gradient(120px 68px at 18% 20%, color-mix(in srgb, var(--accent) 34%, transparent), transparent 70%),
      radial-gradient(110px 64px at 86% 84%, rgb(139 92 246 / 26%), transparent 72%),
      radial-gradient(70px 44px at 56% 42%, color-mix(in srgb, var(--irid-cyan) 22%, transparent), transparent 76%),
      color-mix(in srgb, var(--bg) 82%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-top) 30%, var(--contour-edge));
    display: flex;
    padding: 7px;
    gap: 7px;
    overflow: hidden;
    box-shadow:
      inset 0 1px 0 color-mix(in srgb, var(--contour-top) 55%, transparent),
      inset 0 4px 12px -6px rgb(0 0 0 / 35%);
  }

  .layout-wire::before {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(138deg, rgb(255 255 255 / 8%) 0%, transparent 42%);
    pointer-events: none;
  }

  :global(:root[data-theme="light"]) .layout-wire {
    background:
      radial-gradient(120px 68px at 18% 20%, color-mix(in srgb, var(--accent) 20%, transparent), transparent 70%),
      radial-gradient(110px 64px at 86% 84%, rgb(139 92 246 / 16%), transparent 72%),
      linear-gradient(160deg, #e7f0fb 0%, #eff5fb 100%);
    border-color: color-mix(in srgb, var(--contour-edge) 95%, transparent);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 92%),
      inset 0 3px 10px -6px rgb(15 28 46 / 14%);
  }

  .layout-wire.top {
    flex-direction: column;
    gap: 6px;
  }

  .wire-rail {
    position: relative;
    z-index: 1;
    width: 22px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 5px 3px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-raised, var(--bg-input)) 80%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-top) 32%, var(--contour-edge));
    box-shadow:
      0 3px 8px rgb(0 0 0 / 24%),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 70%, transparent),
      inset 0 3px 6px -4px rgb(0 0 0 / 30%);
  }

  .wire-bar {
    position: relative;
    z-index: 1;
    height: 17px;
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 0 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-raised, var(--bg-input)) 80%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-top) 32%, var(--contour-edge));
    box-shadow:
      0 3px 8px rgb(0 0 0 / 22%),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 70%, transparent),
      inset 0 3px 6px -4px rgb(0 0 0 / 28%);
  }

  :global(:root[data-theme="light"]) .wire-rail,
  :global(:root[data-theme="light"]) .wire-bar {
    background: rgb(255 255 255 / 84%);
    box-shadow:
      0 3px 8px rgb(15 28 46 / 10%),
      inset 0 1px 0.5px #ffffff;
  }

  .wire-pill {
    display: block;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 28%, transparent);
  }

  .wire-rail .wire-pill {
    width: 11px;
    height: 11px;
  }

  .wire-bar .wire-pill {
    width: 20px;
    height: 8px;
  }

  .wire-pill.active {
    background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 66%, #fff));
    box-shadow:
      0 2px 8px color-mix(in srgb, var(--accent) 55%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 72%);
  }

  .wire-bar .wire-pill.active {
    width: 28px;
  }

  .wire-list {
    position: relative;
    z-index: 1;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-hover) 52%, transparent);
    border: 1px solid rgb(255 255 255 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%);
  }

  :global(:root[data-theme="light"]) .wire-list {
    background: rgb(255 255 255 / 68%);
    border-color: rgb(15 28 46 / 8%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 90%);
  }

  .wire-row {
    position: relative;
    display: block;
    height: 6px;
    width: 74%;
    margin-left: 12px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text-dim) 24%, transparent);
  }

  .wire-row::before {
    content: "";
    position: absolute;
    left: -12px;
    top: 50%;
    transform: translateY(-50%);
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--accent) 34%, var(--text-dim) 32%);
  }

  .wire-row.short {
    width: 48%;
  }

  .layout-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text);
  }

  .layout-card.on .layout-title {
    color: var(--accent);
  }

  .layout-card.on .layout-title::before {
    content: "";
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 65%, transparent);
  }

  .text-scale-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .compact-reset {
    padding: 3px 9px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    text-align: left;
    transition: background 150ms ease, border-color 150ms ease;
  }

  .action-card:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 8.5%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 82%, rgb(16 21 30 / 74%));
    border-color: rgb(255 255 255 / 18%);
  }

  .action-title {
    font-size: calc(14px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  /* Account Badge & Signout */
  .account-badge {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 16px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 9%), 0 4px 14px rgb(0 0 0 / 16%);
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
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-contact-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
  }

  .account-copy-btn {
    padding: 1px 6px;
    margin-left: -6px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, filter 180ms ease;
  }

  .account-copy-btn + .pref-note + .account-phone-btn {
    margin-left: 0;
  }

  .account-copy-btn:hover {
    background: rgb(255 255 255 / 8%);
    color: var(--text);
  }

  .account-phone-btn.blurred {
    filter: blur(5px);
    opacity: 0.72;
    user-select: none;
  }

  .account-phone-btn.blurred:hover {
    filter: blur(3px);
    opacity: 0.9;
  }

  .version-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 4px 10px;
    border-radius: var(--radius-pill);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 80%, rgb(12 16 24 / 72%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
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
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 6px;
    margin: 6px 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--text) 14%, transparent);
    border: 0.5px solid var(--contour-edge);
    box-shadow: inset 0 1px 2px rgb(0 0 0 / 22%);
    outline: none;
    cursor: pointer;
  }

  :global(:root[data-theme="light"]) .os-range {
    background: color-mix(in srgb, var(--text) 11%, transparent);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 10%);
  }

  .os-range::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 20px;
    height: 14px;
    border-radius: 999px;
    background: linear-gradient(160deg, rgb(255 255 255 / 96%), rgb(232 240 252 / 86%));
    border: 1px solid rgb(255 255 255 / 92%);
    box-shadow:
      0 2px 8px rgb(0 0 0 / 28%),
      0 0 0 0.5px rgb(0 0 0 / 14%),
      inset 0 1px 0.5px #ffffff;
    cursor: grab;
    transition:
      transform 240ms var(--ease-bloom, cubic-bezier(0.34, 1.32, 0.64, 1)),
      background 180ms ease,
      box-shadow 180ms ease;
  }

  .os-range:hover:not(:disabled)::-webkit-slider-thumb {
    transform: scale(1.08);
    box-shadow:
      0 3px 10px color-mix(in srgb, var(--accent) 26%, rgb(0 0 0 / 28%)),
      0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent),
      inset 0 1px 0.5px #ffffff;
  }

  .os-range:active:not(:disabled)::-webkit-slider-thumb {
    cursor: grabbing;
    transform: scale(1.22, 1.14);
    background: linear-gradient(160deg, rgb(255 255 255 / 72%), rgb(230 242 255 / 34%));
    backdrop-filter: blur(3px) saturate(1.8);
    -webkit-backdrop-filter: blur(3px) saturate(1.8);
    box-shadow:
      0 6px 16px rgb(0 0 0 / 32%),
      inset 0 1.5px 1px #ffffff,
      inset 1px 0 1.5px var(--irid-cyan),
      inset -1px 0 1.5px var(--irid-violet);
  }

  .os-range::-moz-range-thumb {
    width: 20px;
    height: 14px;
    border-radius: 999px;
    background: linear-gradient(160deg, rgb(255 255 255 / 96%), rgb(232 240 252 / 86%));
    border: 1px solid rgb(255 255 255 / 92%);
    box-shadow:
      0 2px 8px rgb(0 0 0 / 28%),
      inset 0 1px 0.5px #ffffff;
    cursor: grab;
    transition:
      transform 240ms var(--ease-bloom, cubic-bezier(0.34, 1.32, 0.64, 1)),
      background 180ms ease,
      box-shadow 180ms ease;
  }

  .os-range:hover:not(:disabled)::-moz-range-thumb {
    transform: scale(1.08);
  }

  .os-range:active:not(:disabled)::-moz-range-thumb {
    cursor: grabbing;
    transform: scale(1.22, 1.14);
  }

  .os-range:focus-visible::-webkit-slider-thumb {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .os-range:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .os-range:disabled::-webkit-slider-thumb,
  .os-range:disabled::-moz-range-thumb {
    cursor: not-allowed;
  }

  @media (prefers-reduced-motion: reduce) {
    .os-range::-webkit-slider-thumb,
    .os-range::-moz-range-thumb {
      transition: none;
    }
    .os-range:hover:not(:disabled)::-webkit-slider-thumb,
    .os-range:active:not(:disabled)::-webkit-slider-thumb,
    .os-range:hover:not(:disabled)::-moz-range-thumb,
    .os-range:active:not(:disabled)::-moz-range-thumb {
      transform: none;
    }
  }

  .os-number {
    width: 82px;
    padding: 5px 8px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 70%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    text-align: right;
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
  }

  .flex-textarea {
    width: 100%;
    min-height: 64px;
    resize: vertical;
    padding: 8px 10px;
    border-radius: var(--radius-control, 12px);
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4.5%) 0%, rgb(255 255 255 / 1%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 70%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text);
    font: inherit;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font: inherit;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    cursor: pointer;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .chip-pill:hover {
    border-color: rgb(255 255 255 / 20%);
  }

  .chip-pill.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 13%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 78%));
    border-color: color-mix(in srgb, var(--accent) 52%, rgb(255 255 255 / 28%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 8px color-mix(in srgb, var(--accent) 18%, transparent);
    color: var(--text);
    font-weight: 600;
  }

  .icon-pack-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .desktop-icon-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .desktop-icon-option {
    align-items: center;
    text-align: center;
    overflow-wrap: anywhere;
  }

  .icon-pack-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    min-width: 0;
    padding: 10px 11px;
    border-radius: 14px;
    border: 1px solid rgb(255 255 255 / 11%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .icon-pack-card:hover {
    border-color: rgb(255 255 255 / 18%);
  }

  .icon-pack-card.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 14%) 0%, rgb(255 255 255 / 3%) 48%, rgb(0 0 0 / 8%) 100%),
      color-mix(in srgb, var(--accent) 22%, rgb(18 23 34 / 80%));
    border-color: color-mix(in srgb, var(--accent) 54%, rgb(255 255 255 / 30%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 24%),
      0 2px 10px color-mix(in srgb, var(--accent) 18%, transparent);
  }

  .icon-pack-preview {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text);
    margin-bottom: 2px;
  }

  .icon-pack-sample {
    width: 16px;
    height: 16px;
    display: inline-block;
    flex: none;
    background-color: currentColor;
    background-image: var(--icon-glass-gradient);
    -webkit-mask-image: var(--ox-icon-url);
    mask-image: var(--ox-icon-url);
    -webkit-mask-repeat: no-repeat;
    mask-repeat: no-repeat;
    -webkit-mask-position: center;
    mask-position: center;
    -webkit-mask-size: contain;
    mask-size: contain;
    transition: background-image 150ms ease, filter 150ms ease;
  }

  .icon-pack-card:hover .icon-pack-sample,
  .icon-pack-card.on .icon-pack-sample {
    background-image: var(--icon-accent-gradient);
    filter: var(--icon-accent-glow);
  }

  .icon-pack-sample.pixelated {
    image-rendering: pixelated;
  }

  .icon-pack-title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  .icon-pack-note {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.3;
  }

  :global(:root[data-theme="light"]) .card-group,
  :global(:root[data-theme="light"]) .action-card,
  :global(:root[data-theme="light"]) .account-badge,
  :global(:root[data-theme="light"]) .signout-box,
  :global(:root[data-theme="light"]) .custom-palette-bar,
  :global(:root[data-theme="light"]) .icon-pack-card,
  :global(:root[data-theme="light"]) .tier-row {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 84%) 0%, rgb(246 248 252 / 70%) 100%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .icon-pack-card:hover {
    border-color: rgb(15 23 42 / 24%);
  }

  :global(:root[data-theme="light"]) .card-group > * + * {
    border-top-color: rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .hub-head,
  :global(:root[data-theme="light"]) .compact-stack,
  :global(:root[data-theme="light"]) .pref-grid-2 > :nth-child(n + 3) {
    border-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .hub-rail,
  :global(:root[data-theme="light"]) .pref-grid-2 > :nth-child(2n + 1) {
    border-right-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .hub-search-clear {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 70%);
  }

  :global(:root[data-theme="light"]) .hub-search-clear:hover {
    background: rgb(15 23 42 / 12%);
    border-color: rgb(15 23 42 / 18%);
  }

  :global(:root[data-theme="light"]) .close-btn {
    background: rgb(255 255 255 / 72%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 90%);
  }

  :global(:root[data-theme="light"]) .close-btn:hover {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .hub-search-input,
  :global(:root[data-theme="light"]) .os-select,
  :global(:root[data-theme="light"]) .os-number,
  :global(:root[data-theme="light"]) .flex-textarea,
  :global(:root[data-theme="light"]) .custom-hex-input,
  :global(:root[data-theme="light"]) .version-pill,
  :global(:root[data-theme="light"]) .atm-pill,
  :global(:root[data-theme="light"]) .palette-swatch,
  :global(:root[data-theme="light"]) .preset-chip,
  :global(:root[data-theme="light"]) .mini-chip,
  :global(:root[data-theme="light"]) .chip-pill {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .segmented {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .segmented button.on,
  :global(:root[data-theme="light"]) .atm-pill.on,
  :global(:root[data-theme="light"]) .palette-swatch.on,
  :global(:root[data-theme="light"]) .preset-chip.on,
  :global(:root[data-theme="light"]) .mini-chip.on,
  :global(:root[data-theme="light"]) .chip-pill.on,
  :global(:root[data-theme="light"]) .tier-row.selected,
  :global(:root[data-theme="light"]) .icon-pack-card.on {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 2px 8px color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .account-copy-btn:hover {
    background: rgb(15 23 42 / 6%);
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
      border-bottom: 1px solid rgb(255 255 255 / 9%);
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

    .layout-picker,
    .tier-list,
    .pref-grid-2 {
      grid-template-columns: 1fr;
    }

    .pref-grid-2 > :nth-child(2n + 1) {
      border-right: none;
    }

    .pref-grid-2 > * + * {
      border-top: 1px solid rgb(255 255 255 / 9%);
    }

    :global(:root[data-theme="light"]) .hub-rail {
      border-bottom-color: rgb(15 23 42 / 9%);
    }

    :global(:root[data-theme="light"]) .pref-grid-2 > * + * {
      border-top-color: rgb(15 23 42 / 9%);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .settings-hub,
    .custom-palette-bar,
    .stage-panel {
      animation: none !important;
    }
  }
</style>
