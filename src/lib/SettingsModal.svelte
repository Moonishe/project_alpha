<script module lang="ts">
  export { DEVICE_PRESETS, type SettingsTab } from "./devicePresets";
</script>

<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import Logo from "./Logo.svelte";
  import { liquidGlass, createPillSpring, glassShine, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import {
    holdDescription,
    holdDescriptionScope,
    type HoldDescriptionPayload,
  } from "./holdDescription";
  import { ICON_PACK_OPTIONS } from "./iconPacks";
  import { desktopIconAsset, isWindowsDesktop } from "./desktopAppearance";
  import { api, formatFileSize, type AccountInfo, type AppSettings, type Me, type SecurityStatus, type SessionDeviceInfo } from "./ipc";
  import NetworkSettingsSection from "./NetworkSettingsSection.svelte";
  import PrivacySecuritySection from "./PrivacySecuritySection.svelte";
  import TranslationSettingsSection from "./TranslationSettingsSection.svelte";
  import BlockedUsersModal from "./BlockedUsersModal.svelte";
  import { CURRENCY_LABELS, getCurrencyRates } from "./currencyLens";
  import { showToast } from "./notify.svelte";
  import {
    clearPanicCode,
    clearPasscode,
    getPasscodeState,
    setPasscode,
    setPasscodeAutoLock,
    type AutoLockMinutes,
    type PasscodeState,
  } from "./passcode";
  import { overlayAboveDrawerOpen, trapFocusInContainer } from "./overlay";
  import { sanitizeDisplayLabel } from "./textSanitize";
  import { buildSettingsDeeplink } from "./settingsDeeplink";
  import NeuralTypingPreview from "./NeuralTypingPreview.svelte";
  import { CUSTOM_NEURAL_PRESET_ID, NEURAL_PRESETS, applyNeuralPreset } from "./neuralTyping";
  import { formatMaskedPhone, isPhoneBlurred, needsPhoneReveal, type HidePhoneMode } from "./phoneMask";
  import {
    ATMOSPHERE_OPTIONS,
    CURRENCY_LENS_TARGETS,
    DOUBLE_TAP_INCOMING_OPTIONS,
    DOUBLE_TAP_OUTGOING_OPTIONS,
    applyTextSize,
    applyVisualSettings,
    bubblePctToPx,
    exportSettingsJson,
    importSettingsJson,
    listDensityPctToMetrics,
    listDensityToPct,
    normalizeHexColor,
    ROUND_VIDEO_SIZES,
    type RoundVideoSize,
    pctToBubbleRadius,
    pctToListDensity,
    pctToTextSize,
    saveSettings,
    saveSettingsDebounced,
    settings as prefs,
    type AccentPalette,
    type Atmosphere,
    type BubbleRadius,
    type ChatHeaderStyle,
    type ChatWeekdayMode,
    type DoubleTapAction,
    type DoubleRmbAction,
    type GlassTier,
    type IconTintMode,
    type LinkGuardMode,
    type ListDensity,
    type NeuralCursorStyle,
    type NeuralGlowColor,
    type OverscrollPreset,
    type QuickContextActionId,
    type UndoSendMode,
    DOUBLE_RMB_ACTIONS,
    QUICK_CONTEXT_ACTION_IDS,
  } from "./settings.svelte";
  import type { Theme } from "./theme";
  import { NOTIFY_SOUND_PRESETS, playCustomNotifySound, type NotifySoundPreset } from "./notifySound";
  import {
    applySettingsPreset,
    buildSavedMessagesBackupPayload,
    deleteSettingsPreset,
    listSettingsPresets,
    parseSavedMessagesBackupPayload,
    SAVED_PRESET_TAG,
    saveSettingsPreset,
    type SettingsPreset,
  } from "./settingsPresets";


  import { DEVICE_PRESETS, type SettingsTab } from "./devicePresets";

  export type SettingKey =
    | "ghostRead"
    | "ghostTyping"
    | "ghostOnline"
    | "markReadAfterSend"
    | "saveDeleted"
    | "saveTtl"
    | "cacheRemovedChats"
    | "hideBlockedMessages"
    | "hideBlockedReplies"
    | "stripTrackingOnOpen"
    | "stripTrackingOnPaste"
    | "dateOfForwardedMsg"
    | "showResultsBeforeVoting"
    | "unlimitedPins"
    | "showSeconds"
    | "lazyAccounts"
    | "shredBeforeDelete"
    | "translationKeepMarkdown"
    | "disableLinkPreviews"
    | "askBeforeSendingSticker"
    | "askBeforeSendingGif"
    | "voiceNoiseSuppression"
    | "voiceEchoCancellation"
    | "voiceAutoGain";

  const SAVER = [
    {
      key: "avatars",
      title: "Фото на аватарках",
      note: "Без них: цветной кружок с буквой.",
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
      note: "Картинки таких реакций, по клику можно поставить такую же. Без этого: одна общая реакция с числом.",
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
      desc: "Выраженный объёмный блик по краям",
    },
    {
      id: "natural",
      title: "Естественный",
      desc: "Полупрозрачное стекло с мягким размытием",
    },
    {
      id: "soft",
      title: "Мягкий",
      desc: "Плотное матовое стекло без искажения",
    },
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

  const ICON_TINT_OPTIONS: { id: IconTintMode; label: string }[] = [
    { id: "adaptive", label: "Адаптивный" },
    { id: "accent", label: "Акцент" },
    { id: "mono", label: "Монохром" },
  ];

  const CHAT_HEADER_STYLE_OPTIONS: { id: ChatHeaderStyle; label: string }[] = [
    { id: "capsule", label: "Капсулы (iOS)" },
    { id: "bar", label: "Полоса" },
  ];

  const OVERSCROLL_PRESET_OPTIONS: { id: OverscrollPreset; label: string }[] = [
    { id: "default", label: "Стандарт" },
    { id: "minimal", label: "Мягкий" },
    { id: "strong", label: "Сильный" },
    { id: "off", label: "Выкл" },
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
      if (effectiveGhostSetting(key) !== value) {
        optimisticGhostValues = { ...optimisticGhostValues, [key]: value };
        ontoggleSetting(key, value);
      }
    }
    if (preset !== "normal") {
      ghostOpen = true;
    }
  }

  let accessOpen = $state(false);
  let protectionOpen = $state(false);
  let allowlistOpen = $state(false);
  let adblockDetailsOpen = $state(false);
  let prevStageBg = $state("");
  let previewAtmSeq = $state(0);
  let previewAtmTimer: ReturnType<typeof setTimeout> | null = null;

  function selectAtmosphere(atmId: Atmosphere) {
    if (prefs.atmosphere === atmId) return;
    if (stageEl && typeof getComputedStyle === "function") {
      const cs = getComputedStyle(stageEl);
      const bg = cs.backgroundImage && cs.backgroundImage !== "none" ? cs.backgroundImage : cs.backgroundColor;
      if (bg && bg !== "none") {
        prevStageBg = bg;
        previewAtmSeq += 1;
        if (previewAtmTimer !== null) clearTimeout(previewAtmTimer);
        previewAtmTimer = setTimeout(() => {
          previewAtmTimer = null;
          prevStageBg = "";
        }, 500);
      }
    }
    prefs.atmosphere = atmId;
    commitVisual();
  }

  function applyShieldPreset(preset: "basic" | "strict" | "off") {
    const plan =
      preset === "off"
        ? {
            stripTrackingOnOpen: false,
            stripTrackingOnPaste: false,
            cleanUrlsOnSend: false,
            autoUpdateTrackingFilter: false,
            linkGuardMode: "off" as LinkGuardMode,
            adBlockEnabled: false,
            scamRegistryEnabled: false,
          }
        : preset === "strict"
          ? {
              stripTrackingOnOpen: true,
              stripTrackingOnPaste: true,
              cleanUrlsOnSend: true,
              autoUpdateTrackingFilter: true,
              linkGuardMode: "strict" as LinkGuardMode,
              adBlockEnabled: true,
              scamRegistryEnabled: true,
            }
          : {
              stripTrackingOnOpen: true,
              stripTrackingOnPaste: true,
              cleanUrlsOnSend: false,
              autoUpdateTrackingFilter: true,
              linkGuardMode: "warn" as LinkGuardMode,
              adBlockEnabled: true,
              scamRegistryEnabled: true,
            };
    if (Boolean(privacy?.stripTrackingOnOpen ?? true) !== plan.stripTrackingOnOpen) {
      ontoggleSetting("stripTrackingOnOpen", plan.stripTrackingOnOpen);
    }
    if (Boolean(privacy?.stripTrackingOnPaste ?? true) !== plan.stripTrackingOnPaste) {
      ontoggleSetting("stripTrackingOnPaste", plan.stripTrackingOnPaste);
    }
    prefs.cleanUrlsOnSend = plan.cleanUrlsOnSend;
    prefs.autoUpdateTrackingFilter = plan.autoUpdateTrackingFilter;
    prefs.linkGuardMode = plan.linkGuardMode;
    prefs.adBlockEnabled = plan.adBlockEnabled;
    prefs.scamRegistryEnabled = plan.scamRegistryEnabled;
    saveSettings();
  }

  let {
    mode = "settings",
    me,
    accountSlot = "",
    accounts = [],
    initialTab: propInitialTab = "privacy",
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
    onsetDownloadBoost,
    onsetCaptureProtection,
    onpasscodeChanged,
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
    onopenPlugins,
    onrunautoarchive,
    onrefreshDialogs,
    oncheckSessionDevice,
    scamRegistryCount,
    securityStatus = null,
    onimportScamRegistry,
    onclearScamRegistry,
    onprivacyUpdated,
    onsecurityUpdated,
    onclose,
  }: {
    mode: "settings" | "saver";
    me: Me;
    accountSlot?: string;
    accounts?: AccountInfo[];
    initialTab?: SettingsTab;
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
    onsetDownloadBoost?: (level: number) => void;
    onsetCaptureProtection?: (mode: 0 | 1 | 2) => void;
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
    onopenPlugins?: () => void;
    onrunautoarchive?: () => Promise<number>;
    onrefreshDialogs: () => void;
    oncheckSessionDevice?: () => Promise<SessionDeviceInfo>;
    scamRegistryCount?: number;
    securityStatus?: SecurityStatus | null;
    onimportScamRegistry?: (jsonText: string) => Promise<void>;
    onclearScamRegistry?: () => Promise<void>;
    onpasscodeChanged?: (state: PasscodeState) => void;
    onprivacyUpdated?: (next: AppSettings) => void;
    onsecurityUpdated?: (status: SecurityStatus, meta?: { wipedSlots?: string[] }) => void;
    onclose: () => void;
  } = $props();

  let passcodeState = $state<PasscodeState>(getPasscodeState());
  let pinDraft = $state("");
  let panicDraft = $state("");
  let passcodeBusy = $state(false);
  let ghostScope = $state<"global" | "account">("global");
  let securitySubTab = $state<"passcode" | "hidden">("passcode");
  const ghostOverrideCount = $derived(Object.keys(privacy?.accountPrivacy ?? {}).length);

  async function savePinSettings(event: Event) {
    event.preventDefault();
    if (passcodeBusy) return;
    passcodeBusy = true;
    try {
      const next = await setPasscode(pinDraft, panicDraft, passcodeState.autoLockMinutes, {
        keepExistingPanic: passcodeState.hasPanicCode && panicDraft.trim().length === 0,
      });
      passcodeState = next;
      pinDraft = "";
      panicDraft = "";
      onpasscodeChanged?.(next);
      showToast("Код-пароль сохранён", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      passcodeBusy = false;
    }
  }

  function removePinSettings() {
    if (passcodeBusy) return;
    const next = clearPasscode();
    passcodeState = next;
    if (next.enabled) {
      showToast("Не удалось удалить код-пароль из хранилища", "error");
      return;
    }
    pinDraft = "";
    panicDraft = "";
    onpasscodeChanged?.(next);
    showToast("Код-пароль удалён");
  }

  function removePanicCodeOnly() {
    if (passcodeBusy) return;
    const next = clearPanicCode();
    passcodeState = next;
    if (next.hasPanicCode) {
      showToast("Не удалось сбросить код паники в хранилище", "error");
      return;
    }
    panicDraft = "";
    onpasscodeChanged?.(next);
    showToast("Код паники сброшен");
  }

  let activeTab = $state<SettingsTab>(untrack(() => (mode === "saver" ? "memory" : (propInitialTab ?? "privacy"))));
  $effect(() => {
    if (mode !== "saver" && propInitialTab) {
      activeTab = propInitialTab;
    }
  });
  let tabDir = $state<1 | -1>(1);
  let searchQuery = $state("");
  const normalizedQuery = $derived(searchQuery.trim().toLowerCase());
  const isSearching = $derived(normalizedQuery.length > 0);
  function readShowNotes(): boolean {
    if (typeof localStorage === "undefined") return false;
    try {
      const v = localStorage.getItem("kyus.settings.showNotes");
      return v === "1" || v === "true";
    } catch {
      return false;
    }
  }
  let showNotes = $state(readShowNotes());
  let searchOpenKeys = $state<Record<string, boolean>>({});
  function toggleNotes() {
    showNotes = !showNotes;
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem("kyus.settings.showNotes", showNotes ? "1" : "0");
      } catch {}
    }
  }
  let hubStageEl = $state<HTMLDivElement>();
  let searchMatchCount = $state(0);
  let showGroqKey = $state(false);
  let autoArchiveRunning = $state(false);
  let autoArchiveSummary = $state<string | null>(null);
  let checkingSessionDevice = $state(false);
  let sessionDeviceReport = $state<SessionDeviceInfo | null>(null);
  let sessionDeviceError = $state<string | null>(null);
  let sessionDeviceSeq = 0;
  let optimisticGhostValues = $state<
    Partial<
      Record<
        "ghostRead" | "ghostTyping" | "ghostOnline" | "saveDeleted" | "saveTtl" | "cacheRemovedChats" | "shredBeforeDelete",
        boolean
      >
    >
  >({});

  $effect(() => {
    void accountSlot;
    void me.id;
    sessionDeviceSeq += 1;
    sessionDeviceReport = null;
    sessionDeviceError = null;
    checkingSessionDevice = false;
  });

  $effect(() => {
    void privacy;
    optimisticGhostValues = {};
  });

  function effectiveGhostSetting(key: keyof typeof optimisticGhostValues): boolean {
    return key in optimisticGhostValues ? Boolean(optimisticGhostValues[key]) : Boolean(privacy?.[key]);
  }
  let scamBusy = $state(false);
  let scamStatus = $state<string | null>(null);
  let scamFileInput = $state<HTMLInputElement>();
  let heldDesc = $state<HoldDescriptionPayload | null>(null);
  let blockedModalOpen = $state(false);
  let currencyBusy = $state(false);

  const ghostMasterOn = $derived(
    Boolean(
      effectiveGhostSetting("ghostRead") ||
        effectiveGhostSetting("ghostTyping") ||
        effectiveGhostSetting("ghostOnline") ||
        effectiveGhostSetting("saveDeleted") ||
        effectiveGhostSetting("saveTtl") ||
        effectiveGhostSetting("cacheRemovedChats") ||
        effectiveGhostSetting("shredBeforeDelete") ||
        prefs.theLookerEnabled,
    ),
  );
  // svelte-ignore state_referenced_locally
  let ghostOpen = $state(
    Boolean(
      privacy?.ghostRead ||
        privacy?.ghostTyping ||
        privacy?.ghostOnline ||
        privacy?.saveDeleted ||
        privacy?.saveTtl ||
        privacy?.cacheRemovedChats ||
        privacy?.shredBeforeDelete ||
        prefs.theLookerEnabled ||
        Object.keys(privacy?.accountPrivacy ?? {}).length > 0,
    ),
  );

  function toggleGhostMaster(enabled: boolean) {
    if (enabled) {
      ghostOpen = true;
      if (!effectiveGhostSetting("ghostRead") && !effectiveGhostSetting("ghostTyping") && !effectiveGhostSetting("ghostOnline")) {
        optimisticGhostValues = {
          ...optimisticGhostValues,
          ghostRead: true,
          ghostTyping: true,
          ghostOnline: true,
        };
        ontoggleSetting("ghostRead", true);
        ontoggleSetting("ghostTyping", true);
        ontoggleSetting("ghostOnline", true);
      }
      return;
    }
    ghostOpen = false;
    for (const key of [
      "ghostRead",
      "ghostTyping",
      "ghostOnline",
      "saveDeleted",
      "saveTtl",
      "cacheRemovedChats",
      "shredBeforeDelete",
    ] as const) {
      if (effectiveGhostSetting(key)) {
        optimisticGhostValues = { ...optimisticGhostValues, [key]: false };
        ontoggleSetting(key, false);
      }
    }
    if (prefs.theLookerEnabled) {
      prefs.theLookerEnabled = false;
      saveSettings();
    }
  }

  const shieldPreset = $derived.by<"basic" | "strict" | "off" | null>(() => {
    const stripOpen = privacy?.stripTrackingOnOpen ?? true;
    const stripPaste = privacy?.stripTrackingOnPaste ?? true;
    if (
      !stripOpen &&
      !stripPaste &&
      !prefs.cleanUrlsOnSend &&
      prefs.linkGuardMode === "off" &&
      !prefs.adBlockEnabled &&
      !prefs.scamRegistryEnabled
    ) {
      return "off";
    }
    if (
      stripOpen &&
      stripPaste &&
      prefs.cleanUrlsOnSend &&
      prefs.linkGuardMode === "strict" &&
      prefs.adBlockEnabled &&
      prefs.scamRegistryEnabled
    ) {
      return "strict";
    }
    if (
      stripOpen &&
      stripPaste &&
      !prefs.cleanUrlsOnSend &&
      prefs.linkGuardMode === "warn" &&
      prefs.adBlockEnabled &&
      prefs.scamRegistryEnabled
    ) {
      return "basic";
    }
    return null;
  });

  $effect(() => {
    void searchQuery;
    void activeTab;
    heldDesc = null;
  });

  function holdPopoverStyle(held: HoldDescriptionPayload): string {
    const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 840;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 640;
    const popW = Math.min(340, Math.max(220, vw - 24));
    const hasRect = held.rect.width > 0 || held.rect.height > 0;
    if (!hasRect) {
      const left = Math.max(12, Math.round((vw - popW) / 2));
      const top = Math.max(54, Math.round(vh * 0.32));
      return `left: ${left}px; top: ${top}px; width: ${popW}px;`;
    }
    const left = Math.max(12, Math.min(vw - popW - 12, Math.round(held.rect.left + 12)));
    const preferBelow = held.rect.bottom + 8 + 124 <= vh - 12;
    const rawTop = preferBelow ? held.rect.bottom + 8 : held.rect.top - 116;
    const top = Math.max(12, Math.min(vh - 124, Math.round(rawTop)));
    return `left: ${left}px; top: ${top}px; width: ${popW}px;`;
  }

  async function checkTelegramDevice() {
    if (checkingSessionDevice) return;
    const slot = accountSlot;
    const meId = me.id;
    const seq = ++sessionDeviceSeq;
    checkingSessionDevice = true;
    sessionDeviceReport = null;
    sessionDeviceError = null;
    try {
      const report = oncheckSessionDevice
        ? await oncheckSessionDevice()
        : await api.currentSessionDevice(slot);
      if (!modalAlive || seq !== sessionDeviceSeq || accountSlot !== slot || me.id !== meId) return;
      sessionDeviceReport = report;
    } catch (err) {
      if (!modalAlive || seq !== sessionDeviceSeq || accountSlot !== slot || me.id !== meId) return;
      sessionDeviceError = err instanceof Error ? err.message : "Не удалось проверить сессию в Telegram";
    } finally {
      if (modalAlive && seq === sessionDeviceSeq) checkingSessionDevice = false;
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

  function setListDensityPct(raw: number, persist = true) {
    const pct = Math.max(0, Math.min(100, Math.round(raw)));
    prefs.listDensityPct = pct;
    prefs.listDensity = pctToListDensity(pct);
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
  let backupDraft = $state("");
  let backupFileInput = $state<HTMLInputElement>();
  let backupStatus = $state("");
  let includeBackupTheme = $state(true);
  $effect(() => {
    void me.id;
    phoneRevealed = false;
  });

  async function handleExportSettingsBackup() {
    const json = exportSettingsJson(includeBackupTheme, theme);
    backupDraft = json;
    try {
      await navigator.clipboard?.writeText?.(json);
      backupStatus = "Настройки экспортированы и скопированы в буфер";
      showToast("Настройки скопированы", "ok");
    } catch {
      backupStatus = "JSON готов ниже для копирования";
    }
  }

  function handleImportSettingsBackup(raw = backupDraft) {
    try {
      applyBackupTheme(importSettingsJson(raw));
      backupStatus = "Настройки импортированы";
      showToast("Настройки импортированы", "ok");
    } catch (err) {
      backupStatus = err instanceof Error ? err.message : "Ошибка импорта настроек";
    }
  }

  function applyBackupTheme(restored: typeof theme | undefined) {
    if (restored && restored !== theme) ontoggleTheme();
  }

  let presets = $state<SettingsPreset[]>(listSettingsPresets());
  let presetNameDraft = $state("");
  let savedBackupBusy = $state(false);

  const ROUND_SIZE_LABELS: Record<RoundVideoSize, string> = {
    default: "240px",
    large: "320px",
    xlarge: "400px",
  };

  const NOTIFY_SOUND_LABELS: Record<NotifySoundPreset, string> = {
    default: "По умолчанию",
    chime: "Перезвон",
    pop: "Поп",
    bell: "Колокольчик",
    mute: "Без звука",
  };

  function handleSavePreset() {
    try {
      saveSettingsPreset(presetNameDraft, theme);
      presets = listSettingsPresets();
      presetNameDraft = "";
      showToast("Пресет настроек сохранён", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Ошибка сохранения пресета", "error");
    }
  }

  function handleApplyPreset(id: string) {
    try {
      const applied = applySettingsPreset(id, applyBackupTheme);
      showToast(`Применён пресет «${applied.name}»`, "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Ошибка применения пресета", "error");
    }
  }

  function handleDeletePreset(id: string) {
    presets = deleteSettingsPreset(id);
    showToast("Пресет удалён", "ok");
  }

  let modalAlive = true;
  onDestroy(() => {
    modalAlive = false;
    if (previewAtmTimer !== null) {
      clearTimeout(previewAtmTimer);
      previewAtmTimer = null;
    }
  });

  async function handleSavePresetToSavedMessages() {
    if (savedBackupBusy) return;
    const targetSlot = accountSlot || String(me.id);
    const targetMeId = me.id;
    savedBackupBusy = true;
    try {
      const payload = buildSavedMessagesBackupPayload(presetNameDraft || "Kyus", includeBackupTheme, theme);
      await api.sendMessage(targetMeId, payload, null, targetSlot, { plain: true });
      if (!modalAlive || me.id !== targetMeId || (accountSlot && accountSlot !== targetSlot)) return;
      backupStatus = "Пресет отправлен в «Избранное» (без секретных ключей)";
      showToast("Пресет сохранён в «Избранное»", "ok");
    } catch (err) {
      if (modalAlive) {
        backupStatus = err instanceof Error ? err.message : "Не удалось сохранить в «Избранное»";
      }
    } finally {
      if (modalAlive) savedBackupBusy = false;
    }
  }

  async function handleLoadPresetFromSavedMessages() {
    if (savedBackupBusy) return;
    const targetSlot = accountSlot || String(me.id);
    const targetMeId = me.id;
    savedBackupBusy = true;
    try {
      const found = await api.searchChat(targetMeId, SAVED_PRESET_TAG, targetSlot);
      if (!modalAlive || me.id !== targetMeId || (accountSlot && accountSlot !== targetSlot)) return;
      let parsed: { name: string; json: string } | null = null;
      for (const m of found) {
        if (!m.text.includes(SAVED_PRESET_TAG)) continue;
        try {
          parsed = parseSavedMessagesBackupPayload(m.text);
          break;
        } catch {
          // Ignore casual messages mentioning the tag and inspect older matches.
        }
      }
      if (!parsed) {
        backupStatus = "В «Избранном» не найдено сохранённых пресетов Kyus";
        return;
      }
      applyBackupTheme(importSettingsJson(parsed.json));
      backupStatus = `Загружен пресет «${parsed.name}» из «Избранного»`;
      showToast(`Пресет «${parsed.name}» восстановлен`, "ok");
    } catch (err) {
      if (modalAlive) {
        backupStatus = err instanceof Error ? err.message : "Не удалось загрузить из «Избранного»";
      }
    } finally {
      if (modalAlive) savedBackupBusy = false;
    }
  }

  let settingsImportSeq = 0;

  async function handleImportSettingsFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      showToast("Файл настроек слишком большой (максимум 5 МБ)", "error");
      return;
    }
    const seq = ++settingsImportSeq;
    const raw = await file.text();
    if (!modalAlive || seq !== settingsImportSeq) return;
    backupDraft = raw;
    handleImportSettingsBackup(raw);
  }

  async function copyAccountText(text: string, label: string, event?: MouseEvent) {
    const copiedAccountId = me?.id;
    const anchor =
      event && (event.clientX > 0 || event.clientY > 0) ? { x: event.clientX, y: event.clientY } : null;
    if (!navigator.clipboard?.writeText) {
      showToast("Буфер обмена недоступен", "error", anchor ? 1450 : 2400, anchor);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      if (!modalAlive || me?.id !== copiedAccountId) return;
      showToast(label, "ok", anchor ? 1450 : 2400, anchor);
    } catch {
      if (!modalAlive || me?.id !== copiedAccountId) return;
      showToast("Не удалось скопировать", "error", anchor ? 1450 : 2400, anchor);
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
    heldDesc = null;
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
      searchOpenKeys = {};
      for (const details of container.querySelectorAll<HTMLDetailsElement>(
        'details[data-search-opened="1"]',
      )) {
        details.open = false;
        delete details.dataset.searchOpened;
      }
      return;
    }
    for (const details of container.querySelectorAll<HTMLDetailsElement>(
      'details[data-search-opened="1"]',
    )) {
      details.open = false;
      delete details.dataset.searchOpened;
    }
    let count = 0;
    const nextOpen: Record<string, boolean> = {};
    for (const section of sections) {
      const notesText = [...section.querySelectorAll<HTMLElement>("[data-search-notes]")]
        .map((el) => el.dataset.searchNotes ?? "")
        .join(" ");
      const text = `${section.textContent ?? ""} ${notesText}`.toLowerCase();
      const match = text.includes(q);
      section.style.display = match ? "" : "none";
      if (!match) continue;
      count++;
      for (const block of section.querySelectorAll<HTMLElement>("[data-search-key]")) {
        const blockNotes = [
          block.dataset.searchNotes ?? "",
          ...[...block.querySelectorAll<HTMLElement>("[data-search-notes]")].map(
            (el) => el.dataset.searchNotes ?? "",
          ),
        ].join(" ");
        const blockText = `${block.textContent ?? ""} ${blockNotes}`.toLowerCase();
        if (blockText.includes(q)) {
          nextOpen[block.dataset.searchKey!] = true;
          if (block instanceof HTMLDetailsElement && !block.open) {
            block.open = true;
            block.dataset.searchOpened = "1";
          }
        }
      }
    }
    searchOpenKeys = nextOpen;
    searchMatchCount = count;
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.repeat) {
      // Yield Escape to top-priority security/DLP dialogs mounted above SettingsModal.
      if (document.querySelector(".lock-overlay, .hidden-pin-backdrop, .dlp-overlay, .dlp-box")) return;
      if (heldDesc) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        heldDesc = null;
        return;
      }
      if (blockedModalOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        blockedModalOpen = false;
        return;
      }
      if (confirmSignOut) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        oncancelSignOut();
        return;
      }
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
  let doubleTapPreview = $state<"incoming" | "outgoing" | null>(null);
  const doubleTapPreviewLabel = $derived(
    doubleTapPreview === "incoming"
      ? DOUBLE_TAP_INCOMING_OPTIONS.find((opt) => opt.id === prefs.doubleTapIncoming)?.label
      : DOUBLE_TAP_OUTGOING_OPTIONS.find((opt) => opt.id === prefs.doubleTapOutgoing)?.label,
  );

  // Draggable Crystal Glass Preview Stage state (Appearance tab).
  let stageEl = $state<HTMLDivElement>();
  let capPos = $state({ x: 20, y: 34 });
  let orbPos = $state({ x: 236, y: 34 });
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
    const stageH = stageEl?.clientHeight ?? 86;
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

<svelte:window onkeydowncapture={onkeydown} onresize={() => (heldDesc = null)} />
<svelte:document
  onpointerdowncapture={(event) => {
    if (!heldDesc) return;
    const target = event.target as Element | null;
    if (target?.closest(".hold-desc-popover")) return;
    heldDesc = null;
  }}
  onscrollcapture={(event) => {
    if (!heldDesc) return;
    const target = event.target as Element | null;
    if (target?.closest(".hold-desc-popover")) return;
    heldDesc = null;
  }}
/>

<div class="settings-overlay">
  <div class="backdrop modal-backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel-static settings-hub"
    class:show-notes={showNotes}
    class:searching={isSearching}
    role="dialog"
    aria-modal="true"
    aria-label={mode === "saver" ? "Экономия памяти" : "Настройки"}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "settings", minWidth: 520, minHeight: 420 }}
    use:holdDescriptionScope={{ onshow: (p) => (heldDesc = p) }}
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
        class="hub-notes-btn"
        class:on={showNotes || isSearching}
        disabled={isSearching}
        aria-pressed={showNotes || isSearching}
        aria-label="Показывать подписи под настройками"
        title={isSearching
          ? "Во время поиска подписи показываются автоматически"
          : "Показывать подписи под настройками"}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={toggleNotes}
      >
        <span class="hub-notes-aa" aria-hidden="true">Aa</span>
        <span class="hub-notes-label">Подписи</span>
      </button>
      <button
        type="button"
        class="hub-deeplink-btn"
        title="Скопировать ссылку на этот раздел настроек"
        aria-label="Скопировать ссылку на раздел настроек"
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={(event) => {
          void copyAccountText(buildSettingsDeeplink(activeTab), "Ссылка на раздел скопирована", event);
        }}
      >
        <Icon name="link" size={14} />
      </button>
      <button
        type="button"
        class="sheet-close-btn"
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
        <span class="rail-pill" bind:this={railPillEl} aria-hidden="true"></span>
        {#each TABS as tab (tab.id)}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            class="rail-tab"
            class:on={activeTab === tab.id}
            use:squish={{ scale: 0.97 }}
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
              size={15}
              strokeWidth={1.8}
            />
          </span>
          <span class="rail-label">{tab.label}</span>
        </button>
      {/each}
      <span class="rail-hold-hint">Удерживайте ЛКМ для описания (или F1)</span>
    </div>

    <div
      class="hub-stage"
      role="tabpanel"
      bind:this={hubStageEl}
      onscroll={() => {
        if (heldDesc) heldDesc = null;
      }}
    >
      {#key isSearching ? "search" : activeTab}
        <div
          class="stage-panel"
          class:compact={compactLayout}
          style:--dir={tabDir}
        >
          {#if isSearching}
            <div class="search-status" role="status" aria-live="polite">
              Найдено: {searchMatchCount}
            </div>
          {/if}
          {#if isSearching || activeTab === "privacy"}
            <div class="stage-section">
              <div class="card-group">
                <div class="pref-row wrap ghost-master-row">
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico" aria-hidden="true">
                      <Icon name="ghost" size={18} />
                    </span>
                    <span class="pref-title">Ghost Мод</span>
                    <span class="ghost-status-pill" class:on={ghostMasterOn}>
                      {ghostMasterOn ? "Активен" : "Выкл"}
                    </span>
                  </div>
                  <div class="ghost-master-controls">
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
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={ghostOpen}
                      aria-label={ghostOpen ? "Свернуть Ghost Мод" : "Развернуть Ghost Мод"}
                      onclick={() => (ghostOpen = !ghostOpen)}
                    >
                      <span class="ghost-chevron-ico" class:open={ghostOpen} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                    <label class="ghost-master-switch" aria-label="Включить Ghost Мод">
                      <input
                        type="checkbox"
                        class="sr-only-input"
                        checked={ghostMasterOn}
                        onchange={(event) => toggleGhostMaster(event.currentTarget.checked)}
                      />
                      <span class="os-switch" class:on={ghostMasterOn} aria-hidden="true"></span>
                    </label>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={ghostOpen || Boolean(searchOpenKeys["ghost"])} data-search-key="ghost">
                  <div class="smooth-collapse-inner">
                    <div class="scope-bar-row">
                      <div class="scope-bar" role="tablist" aria-label="Область Ghost Мода">
                        <button
                          type="button"
                          role="tab"
                          class="scope-tab"
                          class:on={ghostScope === "global"}
                          aria-selected={ghostScope === "global"}
                          onclick={() => (ghostScope = "global")}
                        >
                          Общие настройки
                        </button>
                        <button
                          type="button"
                          role="tab"
                          class="scope-tab"
                          class:on={ghostScope === "account"}
                          aria-selected={ghostScope === "account"}
                          onclick={() => (ghostScope = "account")}
                        >
                          <span>По аккаунтам</span>
                          {#if ghostOverrideCount > 0}
                            <span class="scope-badge">{ghostOverrideCount}</span>
                          {/if}
                        </button>
                      </div>
                    </div>
                    {#if ghostScope === "global" || isSearching}
                      <div class="ghost-subhead">Режим невидимки</div>
                    <div class="pref-grid-3">
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Не отправлять прочтения</span>
                          <span class="pref-note">Скрывает галочки прочтения при открытии чатов</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Не отправлять прочтения"
                          checked={privacy?.ghostRead ?? false}
                          onchange={(event) => ontoggleSetting("ghostRead", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostRead ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Не показывать «печатает…»</span>
                          <span class="pref-note">Не отправляет статус набора текста и записи аудио</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Не показывать «печатает…»"
                          checked={privacy?.ghostTyping ?? false}
                          onchange={(event) => ontoggleSetting("ghostTyping", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostTyping ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Не показывать онлайн</span>
                          <span class="pref-note">Не переводит статус в «в сети» при входе</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Не показывать онлайн"
                          checked={privacy?.ghostOnline ?? false}
                          onchange={(event) => ontoggleSetting("ghostOnline", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostOnline ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Читать после отправки</span>
                          <span class="pref-note">Отмечает сообщения прочитанными только после ответа</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Читать после отправки"
                          checked={privacy?.markReadAfterSend ?? false}
                          onchange={(event) => ontoggleSetting("markReadAfterSend", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.markReadAfterSend ?? false} aria-hidden="true"></span>
                      </label>
                    </div>

                    <div class="ghost-subhead">Anti-Delete и безопасное удаление</div>
                    <div class="pref-grid-2">
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Сохранять удалённые сообщения</span>
                          <span class="pref-note">Оставляет удалённые собеседником сообщения с пометкой</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Сохранять удалённые сообщения"
                          checked={privacy?.saveDeleted ?? false}
                          onchange={(event) => ontoggleSetting("saveDeleted", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.saveDeleted ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Сохранять исчезающие медиа</span>
                          <span class="pref-note">Фиксирует фото и видео с таймером до исчезновения</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Сохранять исчезающие медиа"
                          checked={privacy?.saveTtl ?? false}
                          onchange={(event) => ontoggleSetting("saveTtl", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.saveTtl ?? false} aria-hidden="true"></span>
                      </label>
                      {#if privacy?.saveTtl}
                        <label class="pref-row compact">
                          <span class="pref-copy">
                            <span class="pref-title">Авто-сохранение View-Once в Downloads/Kyus/View Once</span>
                            <span class="pref-note">Сохраняет входящие исчезающие фото и видео прямо в папку загрузок</span>
                          </span>
                          <input
                            type="checkbox"
                            class="sr-only-input"
                            aria-label="Авто-сохранение View-Once в Downloads/Kyus/View Once"
                            checked={prefs.autoSaveTtlDownloads}
                            onchange={(event) => {
                              prefs.autoSaveTtlDownloads = event.currentTarget.checked;
                              saveSettings();
                            }}
                          />
                          <span class="os-switch" class:on={prefs.autoSaveTtlDownloads} aria-hidden="true"></span>
                        </label>
                      {/if}
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Без задержки уведомлений</span>
                          <span class="pref-note">Мгновенно показывает системное уведомление при свёрнутом окне</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Без задержки уведомлений"
                          checked={prefs.zeroNotifyDelay}
                          onchange={(event) => {
                            prefs.zeroNotifyDelay = event.currentTarget.checked;
                            saveSettings();
                          }}
                        />
                        <span class="os-switch" class:on={prefs.zeroNotifyDelay} aria-hidden="true"></span>
                      </label>
                      <div class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Звук уведомлений</span>
                          <span class="pref-note">Лёгкий встроенный сигнал Web Audio (0 МБ в простое)</span>
                        </span>
                        <div class="pref-actions">
                          <select
                            class="os-select"
                            aria-label="Звук уведомлений"
                            value={prefs.customNotifySound}
                            onchange={(event) => {
                              prefs.customNotifySound = event.currentTarget.value as NotifySoundPreset;
                              saveSettings();
                              playCustomNotifySound(prefs.customNotifySound);
                            }}
                          >
                            {#each NOTIFY_SOUND_PRESETS as preset (preset)}
                              <option value={preset}>{NOTIFY_SOUND_LABELS[preset]}</option>
                            {/each}
                          </select>
                        </div>
                      </div>
                      <label
                        class="pref-row compact"
                        use:holdDescription={{
                          title: "Кэшировать удалённые чаты",
                          text: "При кике или удалении история остаётся в архиве.",
                          onshow: (p) => (heldDesc = p),
                        }}
                      >
                        <span class="pref-copy">
                          <span class="pref-title">Кэшировать удалённые чаты</span>
                          <span class="pref-note">При кике или удалении оставляет историю чата в архиве</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          checked={privacy?.cacheRemovedChats ?? false}
                          onchange={(event) => ontoggleSetting("cacheRemovedChats", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.cacheRemovedChats ?? false} aria-hidden="true"></span>
                      </label>
                      <label
                        class="pref-row compact"
                        use:holdDescription={{
                          title: "Затирать свои сообщения перед удалением",
                          text: "При удалении у всех пытается по очереди заменить текст на точку, запятую и «777» в личных чатах и обычных группах.",
                          onshow: (p) => (heldDesc = p),
                        }}
                      >
                        <span class="pref-copy">
                          <span class="pref-title">Затирать свои сообщения перед удалением</span>
                          <span class="pref-note">Заменяет текст на короткие символы перед удалением у всех</span>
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
                    <p class="dim hint ghost-warn">
                      Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
                    </p>

                    <div class="ghost-subhead">Наблюдатель (TheLooker)</div>
                    <label
                      class="pref-row"
                      use:holdDescription={{
                        title: "Наблюдатель за чатами (TheLooker)",
                        text: "Показывает в профиле и шапке ЛС, в каком общем чате собеседник печатает или был активен.",
                        onshow: (p) => (heldDesc = p),
                      }}
                    >
                      <span class="pref-copy">
                        <span class="pref-title">Наблюдатель за чатами (TheLooker)</span>
                        <span class="pref-note">Показывает, в каком общем чате собеседник активен сейчас</span>
                      </span>
                      <input
                        type="checkbox"
                        class="sr-only-input"
                        bind:checked={prefs.theLookerEnabled}
                        onchange={saveSettings}
                      />
                      <span class="os-switch" class:on={prefs.theLookerEnabled} aria-hidden="true"></span>
                    </label>
                    {/if}
                    {#if ghostScope === "account" || isSearching}
                      <div class="scope-body">
                        <PrivacySecuritySection
                          section="ghost"
                          embedded={true}
                          {privacy}
                          {accounts}
                          activeSlot={accountSlot}
                          {securityStatus}
                          {onprivacyUpdated}
                          {onsecurityUpdated}
                        />
                      </div>
                    {/if}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <div
                  class="pref-row wrap ghost-master-row accordion-head-row"
                  role="button"
                  tabindex="0"
                  aria-expanded={accessOpen}
                  onclick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    accessOpen = !accessOpen;
                  }}
                  onkeydown={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      accessOpen = !accessOpen;
                    }
                  }}
                >
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico" aria-hidden="true">
                      <Icon name="shield" size={18} />
                    </span>
                    <span class="pref-title">Доступ и приватность</span>
                    <span class="ghost-status-pill" class:on={passcodeState.enabled || Boolean(securityStatus?.hasPin)}>
                      {passcodeState.enabled || securityStatus?.hasPin ? "Настроен" : "Выкл"}
                    </span>
                  </div>
                  <div class="ghost-master-controls">
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={accessOpen}
                      aria-label={accessOpen ? "Свернуть Доступ и приватность" : "Развернуть Доступ и приватность"}
                      onclick={() => (accessOpen = !accessOpen)}
                    >
                      <span class="ghost-chevron-ico" class:open={accessOpen} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={accessOpen || Boolean(searchOpenKeys["access"])} data-search-key="access">
                  <div class="smooth-collapse-inner">
                <div class="scope-bar-row">
                  <div class="scope-bar" role="tablist" aria-label="Режим защиты доступа">
                    <button
                      type="button"
                      role="tab"
                      class="scope-tab"
                      class:on={securitySubTab === "passcode"}
                      aria-selected={securitySubTab === "passcode"}
                      onclick={() => (securitySubTab = "passcode")}
                    >
                      <span>Код-пароль входа</span>
                      {#if passcodeState.enabled}
                        <span class="scope-dot" aria-hidden="true"></span>
                      {/if}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      class="scope-tab"
                      class:on={securitySubTab === "hidden"}
                      aria-selected={securitySubTab === "hidden"}
                      onclick={() => (securitySubTab = "hidden")}
                    >
                      <span>Скрытые аккаунты (PIN)</span>
                      {#if securityStatus?.hasPin}
                        <span class="scope-dot" aria-hidden="true"></span>
                      {/if}
                    </button>
                  </div>
                </div>

                {#if securitySubTab === "passcode" || isSearching}
                  <form class="sec-embedded-form" onsubmit={savePinSettings}>
                    <div class="pref-row">
                      <span class="pref-copy">
                        <span class="pref-title">
                          {passcodeState.enabled ? "Код-пароль включён" : "Код-пароль выключен"}
                        </span>
                        <span class="pref-note">
                          {passcodeState.enabled
                            ? passcodeState.hasPanicCode
                              ? "Настроены основной PIN и код паники (Ctrl+Shift+L)"
                              : "Быстрая блокировка: Ctrl+Shift+L"
                            : "Хранится в виде PBKDF2-SHA256 хэша (0 таймеров когда выкл.)"}
                        </span>
                      </span>
                      {#if passcodeState.enabled}
                        <div class="inline-row">
                          {#if passcodeState.hasPanicCode}
                            <button
                              type="button"
                              class="ghost"
                              disabled={passcodeBusy}
                              onclick={removePanicCodeOnly}
                            >
                              Сбросить код паники
                            </button>
                          {/if}
                          <button
                            type="button"
                            class="ghost danger"
                            disabled={passcodeBusy}
                            onclick={removePinSettings}
                          >
                            Удалить
                          </button>
                        </div>
                      {/if}
                    </div>
                    <div class="pref-grid-2">
                      <label class="pref-stack">
                        <span class="pref-title">{passcodeState.enabled ? "Новый PIN" : "PIN (4–32 символа)"}</span>
                        <input
                          class="os-input"
                          type="password"
                          autocomplete="new-password"
                          bind:value={pinDraft}
                          placeholder="••••"
                        />
                      </label>
                      <label class="pref-stack">
                        <span class="pref-title">Код паники (опц.)</span>
                        <input
                          class="os-input"
                          type="password"
                          autocomplete="new-password"
                          bind:value={panicDraft}
                          placeholder={passcodeState.hasPanicCode ? "Оставить текущий" : "Не задан"}
                        />
                      </label>
                    </div>
                    <div class="pref-row">
                      <span class="pref-copy">
                        <span class="pref-title">Автоблокировка при простое</span>
                        <span class="pref-note">Блокирует приложение через заданное время бездействия</span>
                      </span>
                      <div class="inline-row">
                        <select
                          class="os-select"
                          value={String(passcodeState.autoLockMinutes)}
                          onchange={(e) => {
                            const mins = Number(e.currentTarget.value) as AutoLockMinutes;
                            const next = passcodeState.enabled
                              ? setPasscodeAutoLock(mins)
                              : { ...passcodeState, autoLockMinutes: mins };
                            passcodeState = next;
                            if (passcodeState.enabled) onpasscodeChanged?.(next);
                          }}
                        >
                          <option value="0">Выкл</option>
                          <option value="1">1 мин</option>
                          <option value="5">5 мин</option>
                          <option value="15">15 мин</option>
                          <option value="60">60 мин</option>
                        </select>
                        <button type="submit" class="ghost" disabled={passcodeBusy || pinDraft.trim().length < 4}>
                          {passcodeBusy ? "…" : passcodeState.enabled ? "Обновить" : "Включить"}
                        </button>
                      </div>
                    </div>
                  </form>
                {/if}

                {#if securitySubTab === "hidden" || isSearching}
                  <div class="scope-body">
                    <PrivacySecuritySection
                      section="security"
                      embedded={true}
                      {privacy}
                      {accounts}
                      activeSlot={accountSlot}
                      {securityStatus}
                      {onprivacyUpdated}
                      {onsecurityUpdated}
                    />
                  </div>
                {/if}

                <div class="sec-divider-head">Экран и номер телефона</div>
                <div
                  class="pref-row"
                  use:holdDescription={{
                    title: "Скрытие номера телефона",
                    text: "Маскирует ваш номер в меню и чужие номера в профиле (открываются по нажатию).",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Скрытие номера телефона</span>
                    <span class="pref-note">В меню и панели информации</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Скрытие номера телефона">
                    {#each [
                      { id: "off" as HidePhoneMode, label: "Без спойлера" },
                      { id: "spoiler" as HidePhoneMode, label: "Спойлер" },
                      { id: "hidden" as HidePhoneMode, label: "Скрыт" },
                    ] as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.hidePhoneMode === opt.id}
                        class:on={prefs.hidePhoneMode === opt.id}
                        onclick={() => {
                          prefs.hidePhoneMode = opt.id;
                          saveSettings();
                        }}
                      >{opt.label}</button>
                    {/each}
                  </div>
                </div>
                {#if onsetCaptureProtection && isWindowsDesktop()}
                  {@const captureMode = privacy?.captureProtection ?? 0}
                  <div
                    class="pref-row"
                    use:holdDescription={{
                      title: "Защита от захвата экрана",
                      text: "Запрещает скриншоты и запись окна на поддерживаемых системах (Windows 10/11).",
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
                    <span class="pref-copy">
                      <span class="pref-title">Защита от захвата экрана</span>
                      <span class="pref-note">Win32 SetWindowDisplayAffinity</span>
                    </span>
                    <div class="segmented" role="radiogroup" aria-label="Защита от захвата экрана">
                      {#each [
                        { id: 0 as const, label: "Выкл" },
                        { id: 1 as const, label: "Чёрный" },
                        { id: 2 as const, label: "Невидимо" },
                      ] as opt (opt.id)}
                        <button
                          type="button"
                          role="radio"
                          aria-checked={captureMode === opt.id}
                          class:on={captureMode === opt.id}
                          disabled={privacy === null}
                          onclick={() => onsetCaptureProtection?.(opt.id)}
                        >{opt.label}</button>
                      {/each}
                    </div>
                  </div>
                {/if}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <div
                  class="pref-row wrap ghost-master-row accordion-head-row"
                  role="button"
                  tabindex="0"
                  aria-expanded={protectionOpen}
                  onclick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    protectionOpen = !protectionOpen;
                  }}
                  onkeydown={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      protectionOpen = !protectionOpen;
                    }
                  }}
                >
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico" aria-hidden="true">
                      <Icon name="shield" size={18} />
                    </span>
                    <span class="pref-title">Защита</span>
                    <span class="ghost-status-pill" class:on={shieldPreset !== "off"}>
                      {shieldPreset === "strict"
                        ? "Строгая"
                        : shieldPreset === "basic"
                          ? "Базовая"
                          : shieldPreset === "off"
                            ? "Выкл"
                            : "Своя"}
                    </span>
                  </div>
                  <div class="ghost-master-controls">
                    <div class="privacy-presets" role="group" aria-label="Профили защиты">
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={shieldPreset === "basic"}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          applyShieldPreset("basic");
                          protectionOpen = true;
                        }}
                      >Базовая</button>
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={shieldPreset === "strict"}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          applyShieldPreset("strict");
                          protectionOpen = true;
                        }}
                      >Строгая</button>
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={shieldPreset === "off"}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => applyShieldPreset("off")}
                      >Выкл</button>
                    </div>
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={protectionOpen}
                      aria-label={protectionOpen ? "Свернуть Защиту" : "Развернуть Защиту"}
                      onclick={() => (protectionOpen = !protectionOpen)}
                    >
                      <span class="ghost-chevron-ico" class:open={protectionOpen} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={protectionOpen || Boolean(searchOpenKeys["protection"])} data-search-key="protection">
                  <div class="smooth-collapse-inner">
                <div class="shield-subhead">Ссылки и трекинг</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Убирать трекинг при открытии и копировании</span>
                      <span class="pref-note">Очищает utm-метки и реферальные параметры из ссылок</span>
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
                      <span class="pref-note">Удаляет трекинг-параметры при вставке URL в поле ввода</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={privacy?.stripTrackingOnPaste ?? true}
                      onchange={(event) => ontoggleSetting("stripTrackingOnPaste", event.currentTarget.checked, event)}
                    />
                    <span class="os-switch" class:on={privacy?.stripTrackingOnPaste ?? true} aria-hidden="true"></span>
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Очищать ссылки перед отправкой</span>
                      <span class="pref-note">Удаляет трекинг-метки из ссылок в исходящих сообщениях</span>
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
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Автообновление при запуске Telegram</span>
                      <span class="pref-note">Подтягивает свежие правила очистки ссылок при старте</span>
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

                <div
                  class="pref-row link-setting-row"
                  use:holdDescription={{
                    title: "Режим проверки ссылок",
                    text: "Предупреждает о подозрительных доменах, подмене символов и сокращателях.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Режим проверки ссылок</span>
                    <span class="pref-note">Предупреждает о подозрительных доменах и сокращателях</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Режим проверки ссылок"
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
                </div>

                <div
                  class="pref-row link-setting-row"
                  use:holdDescription={{
                    title: "Фильтр трекинга",
                    text: "AdGuard URL Tracking Protection: убирает utm-метки без смены адреса.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Фильтр трекинга{filterDate ? ` от ${filterDate}` : ""}</span>
                    <span class="pref-note">База AdGuard URL Tracking Protection для очистки адресов</span>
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

                <div class="pref-details">
                  <button
                    type="button"
                    class="pref-details-summary"
                    aria-expanded={allowlistOpen || Boolean(searchOpenKeys["allowlist"])}
                    onclick={() => (allowlistOpen = !allowlistOpen)}
                  >
                    <span>Разрешённые домены ({prefs.linkGuardAllowlist.length})</span>
                    <span class="pref-details-chevron" class:open={allowlistOpen || Boolean(searchOpenKeys["allowlist"])} aria-hidden="true">
                      <Icon name="arrow-down" size={14} />
                    </span>
                  </button>
                  <div class="smooth-collapse" class:open={allowlistOpen || Boolean(searchOpenKeys["allowlist"])} data-search-key="allowlist">
                    <div class="smooth-collapse-inner">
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
                    </div>
                  </div>
                </div>

                <div class="shield-subhead">Фильтр рекламы (AdBlock)</div>
                <label
                  class="pref-row"
                  use:holdDescription={{
                    title: "Скрывать рекламные посты в каналах",
                    text: "Фильтрация по ключевым словам, хештегам и рекламным ссылкам.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Скрывать рекламные посты в каналах</span>
                    <span class="pref-note">Фильтрует рекламные публикации по словам и ссылкам</span>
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

                <div class="pref-details">
                  <button
                    type="button"
                    class="pref-details-summary"
                    aria-expanded={adblockDetailsOpen || Boolean(searchOpenKeys["adblock"])}
                    onclick={() => (adblockDetailsOpen = !adblockDetailsOpen)}
                  >
                    <span>Ключевые слова и белый список ({prefs.adBlockWhitelist.length})</span>
                    <span class="pref-details-chevron" class:open={adblockDetailsOpen || Boolean(searchOpenKeys["adblock"])} aria-hidden="true">
                      <Icon name="arrow-down" size={14} />
                    </span>
                  </button>
                  <div class="smooth-collapse" class:open={adblockDetailsOpen || Boolean(searchOpenKeys["adblock"])} data-search-key="adblock">
                    <div class="smooth-collapse-inner">
                      <div class="pref-stack compact-stack">
                        <label for="adblock-keywords" class="pref-title">Ключевые слова фильтра</label>
                        <span class="pref-note">Список слов, хештегов и меток для скрытия постов</span>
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
                    </div>
                  </div>
                </div>

                <div class="shield-subhead">База мошенников</div>
                <label
                  class="pref-row"
                  use:holdDescription={{
                    title: "Проверять локальную базу мошенников",
                    text: "Проверка выполняется оффлайн без запросов в сеть.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Проверять локальную базу мошенников</span>
                    <span class="pref-note">Сверяет ссылки и контакты с офлайн-реестром угроз</span>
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

                <div class="shield-subhead">Заблокированные пользователи</div>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Скрывать сообщения заблокированных</span><span class="pref-note">Прячет сообщения от пользователей из чёрного списка</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={Boolean(privacy?.hideBlockedMessages)}
                    onchange={(event) => ontoggleSetting("hideBlockedMessages", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.hideBlockedMessages} aria-hidden="true"></span>
                </label>
                <label class="pref-row" class:dimmed={!privacy?.hideBlockedMessages}>
                  <span class="pref-copy"><span class="pref-title">Скрывать ответы заблокированным</span><span class="pref-note">Скрывает ответы других участников на сообщения из ЧС</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={Boolean(privacy?.hideBlockedMessages && privacy?.hideBlockedReplies)}
                    disabled={!privacy?.hideBlockedMessages}
                    onchange={(event) => ontoggleSetting("hideBlockedReplies", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.hideBlockedMessages && privacy?.hideBlockedReplies} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Скрывать ботов в чёрном списке</span><span class="pref-note">Скрывает сообщения и упоминания заблокированных ботов</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.hideBotsInBlacklist}
                    onchange={(event) => {
                      prefs.hideBotsInBlacklist = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.hideBotsInBlacklist} aria-hidden="true"></span>
                </label>
                <div class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Список заблокированных</span><span class="pref-note">Управление локальным чёрным списком пользователей и ботов</span></span>
                  <button
                    type="button"
                    class="mini-btn"
                    use:squish={{ scale: 0.95 }}
                    onclick={() => (blockedModalOpen = true)}
                  >
                    Открыть
                  </button>
                </div>
                  </div>
                </div>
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
                {#if prevStageBg}
                  {#key previewAtmSeq}
                    <div
                      class="preview-atm-fade"
                      style:background={prevStageBg}
                      aria-hidden="true"
                      onanimationend={() => (prevStageBg = "")}
                    ></div>
                  {/key}
                {/if}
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
                <label
                  class="pref-row compact"
                  use:holdDescription={{
                    title: "Высококачественные текстуры",
                    text: "Размытие в реальном времени, линзы и световые контуры.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Высококачественные текстуры</span>
                    <span class="pref-note">Размытие в реальном времени, линзы и световые контуры</span>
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
                    use:squish={{ scale: 0.97 }}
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
                  <div class="range-control-row">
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
            </div>

            <div class="stage-section">
              <div class="card-group" class:dimmed={!prefs.highQuality}>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Эффект бликов стекла</span>
                    <span class="pref-note">Контурные отражения и хроматическая окантовка</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    disabled={!prefs.highQuality}
                    checked={prefs.glassGlareEnabled}
                    onchange={(event) => {
                      prefs.glassGlareEnabled = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.glassGlareEnabled} aria-hidden="true"></span>
                </label>

                <div class="pref-stack" class:dimmed={!prefs.glassGlareEnabled}>
                  <div class="range-head">
                    <label for="glass-glare-pct" class="pref-title">Интенсивность бликов</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.glassGlareIntensity}%</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={!prefs.highQuality || !prefs.glassGlareEnabled || prefs.glassGlareIntensity === 78}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.glassGlareIntensity = 78;
                          commitVisual();
                        }}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <div class="range-control-row">
                    <input
                      id="glass-glare-pct"
                      class="os-range"
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      disabled={!prefs.highQuality || !prefs.glassGlareEnabled}
                      value={prefs.glassGlareIntensity}
                      oninput={(event) => {
                        prefs.glassGlareIntensity = Number(event.currentTarget.value);
                        applyVisualSettings();
                        saveSettingsDebounced();
                      }}
                      onchange={(event) => {
                        prefs.glassGlareIntensity = Number(event.currentTarget.value);
                        commitVisual();
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Тактильность (Glass Touch)</h3>
              <div class="card-group">
                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Стиль нажатия</span>
                    <span class="pref-note">Отклик кнопок и карточек при клике</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Стиль нажатия">
                    {#each [["soft", "Мягко"], ["spring", "Пружина"], ["jelly", "Желе"], ["off", "Выкл"]] as [styleId, label] (styleId)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.pressStyle === styleId}
                        class:on={prefs.pressStyle === styleId}
                        use:squish={{ scale: 0.94 }}
                        onclick={() => {
                          prefs.pressStyle = styleId as typeof prefs.pressStyle;
                          commitVisual();
                        }}
                      >{label}</button>
                    {/each}
                  </div>
                </div>
                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Скорость анимаций</span>
                    <span class="pref-note">Общий темп переходов и анимаций</span>
                  </span>
                  <div class="segmented" role="radiogroup" aria-label="Скорость анимаций">
                    {#each [["fast", "Быстро"], ["normal", "Нормально"], ["smooth", "Плавно"]] as [speedId, label] (speedId)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.animSpeed === speedId}
                        class:on={prefs.animSpeed === speedId}
                        use:squish={{ scale: 0.94 }}
                        onclick={() => {
                          prefs.animSpeed = speedId as typeof prefs.animSpeed;
                          commitVisual();
                        }}
                      >{label}</button>
                    {/each}
                  </div>
                </div>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Живой блик за курсором</span><span class="pref-note">Подсвечивает карточки и кнопки мягким бликом при наведении</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.glassTouchShine}
                    onchange={(event) => {
                      prefs.glassTouchShine = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.glassTouchShine} aria-hidden="true"></span>
                </label>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Стеклянная рамка выделения</span><span class="pref-note">Добавляет светящуюся окантовку выделенным сообщениям</span></span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.glassSelectionFrame}
                    onchange={(event) => {
                      prefs.glassSelectionFrame = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.glassSelectionFrame} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Стекло в цвет собеседника</span>
                    <span class="pref-note">Мягкое тонирование шапки, плеера и поля ввода</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.peerTintedGlass}
                    onchange={(event) => {
                      prefs.peerTintedGlass = event.currentTarget.checked;
                      commitVisual();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.peerTintedGlass} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Акцентный фон профиля</span>
                    <span class="pref-note">Подсветка панели профиля и карточек в цвет аватарки</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.profileAccentBackground}
                    onchange={(event) => {
                      prefs.profileAccentBackground = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.profileAccentBackground} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Атмосфера фона</h3>
              <div class="atm-group" role="radiogroup" aria-label="Атмосфера фона">
                {#each ATMOSPHERE_OPTIONS as atm (atm.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.atmosphere === atm.id}
                    class="atm-pill"
                    class:on={prefs.atmosphere === atm.id}
                    use:squish={{ dragPull: true, scale: 0.94 }}
                    onclick={() => selectAtmosphere(atm.id)}
                  >
                    <span class="atm-swatch" style:background={atm.swatch} aria-hidden="true"></span>
                    <span>{atm.label}</span>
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
                        aria-pressed={prefs.customAccentColor === hex}
                        onclick={() => setCustomAccentColor(hex, true)}
                      ></button>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>

            <div class="stage-section">
              <div class="privacy-head-bar">
                <h3 class="group-title">Набор иконок</h3>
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
              <div class="icon-pack-grid" role="radiogroup" aria-label="Набор иконок">
                {#each ICON_PACK_OPTIONS as pack (pack.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.iconPack === pack.id}
                    class="icon-pack-card"
                    class:on={prefs.iconPack === pack.id}
                    use:squish={{ scale: 0.97 }}
                    onclick={() => {
                      prefs.iconPack = pack.id;
                      commitVisual();
                    }}
                  >
                    <div class="icon-pack-preview" aria-hidden="true">
                      {#each ["settings", "search", "chat", "heart"] as const as sampleName (sampleName)}
                        <Icon name={sampleName} pack={pack.id} size={14} strokeWidth={1.8} />
                      {/each}
                    </div>
                    <span class="icon-pack-title">{pack.label}</span>
                    <span class="icon-pack-note">{pack.caption}</span>
                  </button>
                {/each}
              </div>
              {#if isWindowsDesktop()}
                <div class="desktop-icon-preview">
                  <img src={desktopIconAsset(prefs.iconPack)} width="22" height="22" alt="" />
                  <span class="pref-note">Значок Windows</span>
                </div>
              {/if}
            </div>

            <div class="stage-section">
              <h3 class="group-title">Стиль пузырей</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="bubble-radius-pct" class="pref-title">Скругление пузырей</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.bubbleRadiusPct}% ({bubblePctToPx(prefs.bubbleRadiusPct).outer}px)</span>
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
                  <div class="range-control-row">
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

                <div class="pref-stack">
                  <div class="range-head">
                    <label for="avatar-radius-pct" class="pref-title">Скругление аватаров</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{prefs.avatarRadiusPct === 50 ? "Круг (50%)" : `${prefs.avatarRadiusPct}%`}</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={prefs.avatarRadiusPct === 50}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.avatarRadiusPct = 50;
                          commitVisual();
                        }}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <div class="range-control-row">
                    <span
                      role="img"
                      aria-label="Предпросмотр скругления аватара"
                      style:--avatar-radius={`${prefs.avatarRadiusPct}%`}
                    >
                      <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={40} slot={accountSlot} />
                    </span>
                    <input
                      id="avatar-radius-pct"
                      class="os-range"
                      type="range"
                      min="0"
                      max="50"
                      step="1"
                      value={prefs.avatarRadiusPct}
                      oninput={(event) => {
                        prefs.avatarRadiusPct = Number(event.currentTarget.value);
                        applyVisualSettings();
                        saveSettingsDebounced();
                      }}
                      onchange={() => commitVisual()}
                    />
                    <div class="chip-row">
                      {#each [
                        { pct: 0, label: "Квадрат" },
                        { pct: 22, label: "Squircle" },
                        { pct: 50, label: "Круг" },
                      ] as opt (opt.pct)}
                        <button
                          type="button"
                          class="chip-pill"
                          class:on={prefs.avatarRadiusPct === opt.pct}
                          use:squish={{ dragPull: true, scale: 0.94 }}
                          onclick={() => {
                            prefs.avatarRadiusPct = opt.pct;
                            commitVisual();
                          }}
                        >
                          {opt.label}
                        </button>
                      {/each}
                    </div>
                  </div>
                </div>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Убрать хвосты пузырей</span><span class="pref-note">Делает углы всех пузырей сообщений симметричными</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.hideBubbleTails}
                      onchange={(event) => {
                        prefs.hideBubbleTails = event.currentTarget.checked;
                        commitVisual();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.hideBubbleTails} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Карандаш вместо «изменено»</span><span class="pref-note">Заменяет текстовую пометку «изменено» компактной иконкой</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.replaceEditedWithIcon}
                      onchange={(event) => {
                        prefs.replaceEditedWithIcon = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.replaceEditedWithIcon} aria-hidden="true"></span>
                  </label>
                </div>

                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Широкие посты в каналах</span>
                    <span class="pref-note">Увеличивает максимальную ширину постов и подложек в каналах</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.wideChannelPosts}
                    onchange={(event) => {
                      prefs.wideChannelPosts = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.wideChannelPosts} aria-hidden="true"></span>
                </label>
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Размер видеокружков в чате</span>
                    <span class="pref-note">Чистая CSS-переменная (0 МБ RAM)</span>
                  </span>
                  <div class="privacy-presets" role="group" aria-label="Размер кружков">
                    {#each ROUND_VIDEO_SIZES as sz (sz)}
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={prefs.roundVideoSize === sz}
                        aria-pressed={prefs.roundVideoSize === sz}
                        onclick={() => {
                          prefs.roundVideoSize = sz;
                          saveSettings();
                        }}
                      >{ROUND_SIZE_LABELS[sz]}</button>
                    {/each}
                  </div>
                </div>
                <label class="pref-stack">
                  <span class="pref-row">
                    <span class="pref-title">Размер стикеров</span>
                    <span class="pref-note">{prefs.stickerSizePx}px</span>
                  </span>
                  <input
                    type="range"
                    class="os-range"
                    min="120"
                    max="260"
                    step="4"
                    value={prefs.stickerSizePx}
                    oninput={(event) => {
                      prefs.stickerSizePx = Number(event.currentTarget.value);
                      applyVisualSettings();
                      saveSettingsDebounced();
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Интерфейс и физика</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <span class="pref-title">Шапка чата</span>
                  <span class="pref-note">Стиль верхней панели переписки</span>
                  <div class="chip-row" role="radiogroup" aria-label="Шапка чата">
                    {#each CHAT_HEADER_STYLE_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.chatHeaderStyle === opt.id}
                        class="chip-pill"
                        class:on={prefs.chatHeaderStyle === opt.id}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.chatHeaderStyle = opt.id;
                          saveSettings();
                        }}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Счётчик непрочитанных в шапке</span>
                    <span class="pref-note">Показывает число непрочитанных чатов на кнопке «Назад»</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.chatHeaderUnreadBadge}
                    onchange={(event) => {
                      prefs.chatHeaderUnreadBadge = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.chatHeaderUnreadBadge} aria-hidden="true"></span>
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Анимация открытия чата</span>
                    <span class="pref-note">Плавный переход при переключении между диалогами</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.chatEnterAnim}
                    onchange={(event) => {
                      prefs.chatEnterAnim = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.chatEnterAnim} aria-hidden="true"></span>
                </label>

                <div class="pref-stack">
                  <span class="pref-title">Пружинящий скролл</span>
                  <span class="pref-note">Эластичная отдача вверху и внизу ленты сообщений</span>
                  <div class="chip-row" role="radiogroup" aria-label="Пружинящий скролл">
                    {#each OVERSCROLL_PRESET_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.overscrollPreset === opt.id}
                        class="chip-pill"
                        class:on={prefs.overscrollPreset === opt.id}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          prefs.overscrollPreset = opt.id;
                          saveSettings();
                        }}
                      >
                        {opt.label}
                      </button>
                    {/each}
                  </div>
                </div>

                {#if prefs.overscrollPreset !== "off"}
                  <label class="pref-row">
                    <span class="pref-copy">
                      <span class="pref-title">Отскок пружины</span>
                      <span class="pref-note">Упругий возврат при перетягивании границы списка</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.overscrollBounce}
                      onchange={(event) => {
                        prefs.overscrollBounce = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.overscrollBounce} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row">
                    <span class="pref-copy">
                      <span class="pref-title">Зум глубины</span>
                      <span class="pref-note">Лёгкое масштабирование ленты во время перетягивания</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.overscrollZoom}
                      onchange={(event) => {
                        prefs.overscrollZoom = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.overscrollZoom} aria-hidden="true"></span>
                  </label>
                {/if}

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Быстрый медиа-пикер</span>
                    <span class="pref-note">Улучшенная галерея с плавной прокруткой и выбором фото</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.photoPickerPlus}
                    onchange={(event) => {
                      prefs.photoPickerPlus = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.photoPickerPlus} aria-hidden="true"></span>
                </label>

                {#if prefs.photoPickerPlus}
                  <label class="pref-row">
                    <span class="pref-copy">
                      <span class="pref-title">Плашка даты при скролле</span>
                      <span class="pref-note">Показывает дату просматриваемых фото поверх галереи</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.photoPickerDatePill}
                      onchange={(event) => {
                        prefs.photoPickerDatePill = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.photoPickerDatePill} aria-hidden="true"></span>
                  </label>
                {/if}
              </div>
            </div>

            <div class="stage-section">
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Ночной режим</span>
                    <span class="pref-note">Переключает тёмную и светлую тему оформления</span>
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
                  <div class="range-control-row">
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
                    <span class="pref-note">Анимирует набор новых сообщений в чате</span>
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
                      <span class="pref-note">Плавное проявление входящих сообщений</span>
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
                      <span class="pref-note">Анимирует только что отправленные вами сообщения</span>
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
                    Пресет{prefs.neuralTyping.preset === CUSTOM_NEURAL_PRESET_ID ? " (свой)" : ""}
                  </span>
                  <span class="pref-note">Готовый профиль скорости и характера анимации</span>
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

                <details class="pref-details" data-search-key="appearance-details">
                  <summary class="pref-details-summary">
                    <span>Тонкая настройка</span>
                    <span class="pref-details-chevron" aria-hidden="true">
                      <Icon name="arrow-down" size={14} />
                    </span>
                  </summary>
                  <div class="compact-stack">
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
                          <label for="neural-glow" class="pref-title">Свечение</label>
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
                        <span class="pref-note">Форма курсора и оттенок свечения при проявлении текста</span>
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
                          <span class="pref-note">Постепенно увеличивает высоту пузыря по мере набора</span>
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
                          <span class="pref-note">Краткая подмена символов перед появлением слова</span>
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
                          <span class="pref-note">Выводит текст целыми словами вместо отдельных букв</span>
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
                          <span class="pref-note">Отключает анимацию набора в группах и каналах</span>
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
                </details>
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
                  class="layout-card"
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
                  <span class="layout-title">Сбоку</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={prefs.folderPosition === "top"}
                  class="layout-card"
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
                  <span class="layout-title">Сверху</span>
                </button>
              </div>
              <div class="card-group" style="margin-top: 8px;">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Учитывать чаты без звука в счётчиках папок</span>
                    <span class="pref-note">Добавляет замьюченные чаты в бейдж непрочитанных папки</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.countMutedInFolders}
                    onchange={(event) => {
                      prefs.countMutedInFolders = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.countMutedInFolders} aria-hidden="true"></span>
                </label>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Список и чаты</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="list-density-pct" class="pref-title">Плотность списка чатов</label>
                    <span class="text-scale-meta">
                      <span class="pref-note">{listDensityPctToMetrics(prefs.listDensityPct).rowHeight}px</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={prefs.listDensityPct === 50}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => setListDensityPct(50)}
                      >
                        Сброс
                      </button>
                    </span>
                  </div>
                  <div class="range-control-row">
                    <input
                      id="list-density-pct"
                      class="os-range"
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      value={prefs.listDensityPct}
                      oninput={(event) => setListDensityPct(Number(event.currentTarget.value), false)}
                      onchange={(event) => setListDensityPct(Number(event.currentTarget.value), true)}
                    />
                    <div class="chip-row" role="radiogroup" aria-label="Плотность списка чатов">
                      {#each [
                        { pct: 0, label: "Компактная", checked: prefs.listDensityPct <= 15 },
                        { pct: 50, label: "Комфортная", checked: prefs.listDensityPct > 15 && prefs.listDensityPct < 85 },
                        { pct: 100, label: "Просторная", checked: prefs.listDensityPct >= 85 },
                      ] as opt (opt.pct)}
                        <button
                          type="button"
                          role="radio"
                          aria-checked={opt.checked}
                          class="chip-pill"
                          class:on={opt.checked}
                          use:squish={{ scale: 0.96 }}
                          onclick={() => setListDensityPct(opt.pct)}
                        >
                          {opt.label}
                        </button>
                      {/each}
                    </div>
                  </div>
                </div>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Виджет дней рождений</span>
                      <span class="pref-note">Показывает баннер ближайших дней рождений контактов</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Аватар собеседника в ЛС</span>
                      <span class="pref-note">Отображает аватар собеседника рядом с его сообщениями</span>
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

                  <label class="pref-row compact" class:dimmed={!prefs.avatarInDm}>
                    <span class="pref-copy">
                      <span class="pref-title">Скрыть аватар в шапке ЛС</span>
                      <span class="pref-note">Убирает дублирующий аватар из верхней панели личного чата</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Схлопывать одинаковый спам (×N)</span>
                      <span class="pref-note">Объединяет повторяющиеся подряд сообщения в одну строку</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Умное схлопывание флуда (+N)</span>
                      <span class="pref-note">Группирует серии однотипных сообщений от одного автора</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.smartFloodCollapse}
                      onchange={(event) => {
                        prefs.smartFloodCollapse = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.smartFloodCollapse} aria-hidden="true"></span>
                  </label>

                  <div class="pref-stack">
                    <span class="pref-title">Исключить фильтры (спам / реклама)</span>
                    <span class="pref-note">Отключает антиспам и фильтр рекламы для выбранных чатов</span>
                    <div class="chip-row">
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={prefs.filterExcludePrivate}
                        onclick={() => {
                          prefs.filterExcludePrivate = !prefs.filterExcludePrivate;
                          saveSettings();
                        }}
                      >Личные</button>
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={prefs.filterExcludeGroups}
                        onclick={() => {
                          prefs.filterExcludeGroups = !prefs.filterExcludeGroups;
                          saveSettings();
                        }}
                      >Группы</button>
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={prefs.filterExcludeChannels}
                        onclick={() => {
                          prefs.filterExcludeChannels = !prefs.filterExcludeChannels;
                          saveSettings();
                        }}
                      >Каналы</button>
                    </div>
                  </div>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Предпросмотр .txt / .md / кода в чате</span>
                      <span class="pref-note">Показывает содержимое текстовых файлов внутри пузыря</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.inlineTextPreview}
                      onchange={(event) => {
                        prefs.inlineTextPreview = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.inlineTextPreview} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Вычисления в поле ввода (2+2=)</span>
                      <span class="pref-note">Подставляет результат выражения после знака «=»</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.inlineMathEnabled}
                      onchange={(event) => {
                        prefs.inlineMathEnabled = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.inlineMathEnabled} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Секунды во времени</span>
                      <span class="pref-note">Показывает секунды в отметках времени сообщений и списка</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={privacy?.showSeconds ?? true}
                      onchange={(event) => ontoggleSetting("showSeconds", event.currentTarget.checked, event)}
                    />
                    <span class="os-switch" class:on={privacy?.showSeconds ?? true} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Дата пересланного сообщения</span>
                      <span class="pref-note">Отображает дату и время оригинала при пересылке</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={privacy?.dateOfForwardedMsg ?? true}
                      onchange={(event) => ontoggleSetting("dateOfForwardedMsg", event.currentTarget.checked, event)}
                    />
                    <span class="os-switch" class:on={privacy?.dateOfForwardedMsg ?? true} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Результаты опросов до голосования</span>
                      <span class="pref-note">Показывает проценты и голоса в опросах до вашего ответа</span>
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

                  <label
                    class="pref-row compact"
                    use:holdDescription={{
                      title: "Безлимитные закрепления",
                      text: "Хранятся только на этом устройстве и не синхронизируются с Telegram.",
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
                    <span class="pref-copy">
                      <span class="pref-title">Безлимитные закрепления</span>
                      <span class="pref-note">Хранит дополнительные закрепления локально на устройстве</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={privacy?.unlimitedPins ?? false}
                      onchange={(event) => ontoggleSetting("unlimitedPins", event.currentTarget.checked, event)}
                    />
                    <span class="os-switch" class:on={privacy?.unlimitedPins ?? false} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Дата прочтения под временем отправки</span>
                      <span class="pref-note">Показывает точное время прочтения вашего сообщения</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Счётчик пересылок</span>
                      <span class="pref-note">Отображает количество пересылок сообщения в каналах</span>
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

                  <label
                    class="pref-row compact"
                    use:holdDescription={{
                      title: "Определять устройство кружка",
                      text: "Показывает iOS/Android-бейдж на видеосообщениях.",
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
                    <span class="pref-copy">
                      <span class="pref-title">Определять устройство кружка</span>
                      <span class="pref-note">Показывает iOS/Android-бейдж на видеосообщениях</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Подробный отчёт устройства кружка</span>
                      <span class="pref-note">Добавляет детали кодека и устройства в меню кружка</span>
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
                </div>

                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">День недели в разделителях дат</span>
                    <span class="pref-note">Добавляет день недели рядом с датой в ленте сообщений</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="День недели в разделителях дат"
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
                </div>

                <div class="pref-grid-2">
                  <label
                    class="pref-row compact"
                    use:holdDescription={{
                      title: "Плавающие кружки поверх окон",
                      text: "Позволяет закрепить видеосообщение поверх чата при прокрутке.",
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
                    <span class="pref-copy">
                      <span class="pref-title">Плавающие кружки поверх окон</span>
                      <span class="pref-note">Закрепляет видеосообщение поверх чата при прокрутке</span>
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
            </div>

            <div class="stage-section">
              <h3 class="group-title">Локальные каналы</h3>
              <div class="card-group">
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Кнопка «Локальные» в списке чатов</span>
                      <span class="pref-note">Показывает быстрый доступ к локальным подпискам</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Кнопка подписки в шапке канала</span>
                      <span class="pref-note">Позволяет следить за каналом без официальной подписки</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Автопроверка обновлений</span>
                      <span class="pref-note">Периодически запрашивает новые посты локальных каналов</span>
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

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Уведомлять о новых постах</span>
                      <span class="pref-note">Отправляет уведомление при выходе новых записей</span>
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

                <label
                  class="pref-row"
                  use:holdDescription={{
                    title: "Интервал проверки (мин)",
                    text: "Минимум 2 минуты.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Интервал проверки (мин)</span>
                    <span class="pref-note">Пауза между проверками обновлений (минимум 2 минуты)</span>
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
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Радар упоминаний (Keyword Radar)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить радар пинг-слов</span>
                    <span class="pref-note">Подсветка сообщений, падежи и защита от подмены букв</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.keywordRadarEnabled}
                    onchange={(event) => {
                      prefs.keywordRadarEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.keywordRadarEnabled} aria-hidden="true"></span>
                </label>

                <label class="pref-stack">
                  <span class="pref-title">Слова и фразы (через запятую)</span>
                  <span class="pref-note">Триггеры, на которые срабатывает подсветка сообщений</span>
                  <input
                    class="os-input"
                    maxlength="2048"
                    value={prefs.keywordRadarWords}
                    placeholder="релиз, дедлайн, срочно"
                    onchange={(event) => {
                      prefs.keywordRadarWords = event.currentTarget.value.slice(0, 2048);
                      saveSettings();
                    }}
                  />
                </label>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Авто-детект моего имени/ника</span><span class="pref-note">Автоматически добавляет ваше имя и @username в радар</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.keywordRadarAutoSelf}
                      onchange={(event) => {
                        prefs.keywordRadarAutoSelf = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.keywordRadarAutoSelf} aria-hidden="true"></span>
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Пробивать мьют уведомлений</span><span class="pref-note">Показывать уведомление при совпадении даже в чатах без звука</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.keywordRadarBreakMute}
                      onchange={(event) => {
                        prefs.keywordRadarBreakMute = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.keywordRadarBreakMute} aria-hidden="true"></span>
                  </label>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Контекстное меню и ПКМ</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <span class="pref-title">Быстрые иконки в шапке меню (до 5)</span>
                  <span class="pref-note">Кнопки быстрого действия вверху контекстного меню</span>
                  <div class="chip-row">
                    {#each QUICK_CONTEXT_ACTION_IDS as qId (qId)}
                      {@const selected = prefs.contextQuickActions.includes(qId)}
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={selected}
                        onclick={() => {
                          if (selected) {
                            prefs.contextQuickActions = prefs.contextQuickActions.filter((x) => x !== qId);
                          } else if (prefs.contextQuickActions.length < 5) {
                            prefs.contextQuickActions = [...prefs.contextQuickActions, qId];
                          }
                          saveSettings();
                        }}
                      >
                        {{
                          reply: "Ответить",
                          copy: "Копировать",
                          forward: "Переслать",
                          pin: "Закрепить",
                          delete: "Удалить",
                          edit: "Изменить",
                          select: "Выделить",
                        }[qId]}
                      </button>
                    {/each}
                  </div>
                </div>
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Двойной правый клик (ПКМ) по сообщению</span>
                    <span class="pref-note">Быстрое действие при двойном нажатии правой кнопки мыши</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Двойной правый клик (ПКМ) по сообщению"
                    value={prefs.doubleRmbAction}
                    onchange={(event) => {
                      prefs.doubleRmbAction = event.currentTarget.value as DoubleRmbAction;
                      saveSettings();
                    }}
                  >
                    {#each DOUBLE_RMB_ACTIONS as act (act)}
                      <option value={act}>{{
                        none: "Выкл",
                        reply: "Ответить",
                        copy: "Копировать",
                        forward: "Переслать",
                        pin: "Закрепить",
                        delete: "Удалить",
                        select: "Выделить",
                      }[act]}</option>
                    {/each}
                  </select>
                </div>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Взаимодействия и текст (Nagram / exteraGram)</h3>
              <div class="card-group">
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Двойной клик: входящее сообщение</span>
                    <span class="pref-note">Действие по двойному клику на сообщение собеседника</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Двойной клик: входящее сообщение"
                    value={prefs.doubleTapIncoming}
                    onchange={(event) => {
                      prefs.doubleTapIncoming = event.currentTarget.value as DoubleTapAction;
                      saveSettings();
                    }}
                  >
                    {#each DOUBLE_TAP_INCOMING_OPTIONS as opt (opt.id)}
                      <option value={opt.id}>{opt.label}</option>
                    {/each}
                  </select>
                </div>

                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Двойной клик: исходящее сообщение</span>
                    <span class="pref-note">Действие по двойному клику на ваше сообщение</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Двойной клик: исходящее сообщение"
                    value={prefs.doubleTapOutgoing}
                    onchange={(event) => {
                      prefs.doubleTapOutgoing = event.currentTarget.value as DoubleTapAction;
                      saveSettings();
                    }}
                  >
                    {#each DOUBLE_TAP_OUTGOING_OPTIONS as opt (opt.id)}
                      <option value={opt.id}>{opt.label}</option>
                    {/each}
                  </select>
                </div>

                <div class="pref-stack">
                  <span class="pref-note">Дважды нажмите на сообщение, чтобы проверить действие.</span>
                  <div class="double-tap-preview" class:without-tail={prefs.hideBubbleTails}>
                    <button
                      type="button"
                      class="preview-incoming"
                      aria-label="Входящее сообщение в предпросмотре"
                      onclick={(event) => { if (event.detail === 0) doubleTapPreview = "incoming"; }}
                      ondblclick={() => { doubleTapPreview = "incoming"; }}
                    >Входящее</button>
                    <button
                      type="button"
                      class="preview-outgoing"
                      aria-label="Исходящее сообщение в предпросмотре"
                      onclick={(event) => { if (event.detail === 0) doubleTapPreview = "outgoing"; }}
                      ondblclick={() => { doubleTapPreview = "outgoing"; }}
                    >Исходящее</button>
                  </div>
                  <span class="pref-note" role="status" aria-label="Действие в предпросмотре">
                    {doubleTapPreview ? doubleTapPreviewLabel : ""}
                  </span>
                </div>

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Фильтр Zalgo и краш-символов</span>
                      <span class="pref-note">Блокирует 𒐫, ﷽, bidi, Zalgo и невидимый флуд</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.zalgoFilter}
                      onchange={(event) => {
                        prefs.zalgoFilter = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.zalgoFilter} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Пауза анимаций при прокрутке</span>
                      <span class="pref-note">Снижает нагрузку на GPU при быстром скролле</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.pauseAnimationsOnScroll}
                      onchange={(event) => {
                        prefs.pauseAnimationsOnScroll = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.pauseAnimationsOnScroll} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Подсветка синтаксиса кода</span><span class="pref-note">Выделяет ключевые слова, строки и код в сообщениях</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.codeSyntaxHighlight}
                      onchange={(event) => {
                        prefs.codeSyntaxHighlight = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.codeSyntaxHighlight} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Панель статусов (PillStack)</span><span class="pref-note">Компактная стопка плашек закреплённых и активных событий</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.showPillStack}
                      onchange={(event) => {
                        prefs.showPillStack = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.showPillStack} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Прятать шапку чата при прокрутке</span>
                      <span class="pref-note">Сворачивает шапку вверх в компактную плашку</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.collapseHeaderOnScroll}
                      onchange={(event) => {
                        prefs.collapseHeaderOnScroll = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.collapseHeaderOnScroll} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Шкала времени в чатах</span>
                      <span class="pref-note">Правый ползунок навигации с датами и закрепами</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.chatTimelineScrubber}
                      onchange={(event) => {
                        prefs.chatTimelineScrubber = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.chatTimelineScrubber} aria-hidden="true"></span>
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Глушить системные звуки при записи</span>
                      <span class="pref-note">Приглушает звук Windows на время записи голосовых</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={prefs.muteSystemOnRecord}
                      onchange={(event) => {
                        prefs.muteSystemOnRecord = event.currentTarget.checked;
                        saveSettings();
                      }}
                    />
                    <span class="os-switch" class:on={prefs.muteSystemOnRecord} aria-hidden="true"></span>
                  </label>
                </div>
              </div>
            </div>
          {/if}
          {#if isSearching || activeTab === "tools"}
            <div class="stage-section">
              <h3 class="group-title">Утилиты</h3>
              <div class="action-grid">
                <button
                  type="button"
                  class="action-card"
                  use:squish={{ dragPull: true, scale: 0.94 }}
                  use:glassShine
                  use:holdDescription={{
                    title: "Групповые упоминания (@all)",
                    text: "Уведомления и правила тегов в группах",
                    onshow: (p) => (heldDesc = p),
                  }}
                  onclick={onopenGroupMentions}
                >
                  <span class="action-title">Групповые упоминания (@all)</span>
                </button>
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onopenCleaner}>
                  <span class="action-title">Очистка сообщений</span>
                </button>
                <button type="button" class="action-card" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onrefreshDialogs}>
                  <span class="action-title">Обновить список чатов</span>
                </button>
                <button
                  type="button"
                  class="action-card"
                  use:squish={{ dragPull: true, scale: 0.94 }}
                  use:glassShine
                  use:holdDescription={{
                    title: "Зеркалирование чатов",
                    text: "Автоматическое копирование сообщений между чатами и каналами",
                    onshow: (p) => (heldDesc = p),
                  }}
                  onclick={() => onopenmirror?.()}
                  disabled={!onopenmirror}
                >
                  <span class="action-title">Зеркалирование чатов</span>
                </button>
                <button
                  type="button"
                  class="action-card"
                  use:squish={{ dragPull: true, scale: 0.94 }}
                  use:glassShine
                  use:holdDescription={{
                    title: "Плагины",
                    text: "Изолированные JS-плагины, права, фильтры и команды композера",
                    onshow: (p) => (heldDesc = p),
                  }}
                  onclick={() => onopenPlugins?.()}
                  disabled={!onopenPlugins}
                >
                  <span class="action-title">Плагины</span>
                </button>
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Отмена отправки</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить отмену отправки</span>
                    <span class="pref-note">Даёт паузу или отзывает сообщение после отправки</span>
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

                <div class="pref-grid-2">
                  <div class="pref-stack undo-options" class:dimmed={!prefs.undoSendEnabled}>
                    <div class="range-head">
                      <label for="undo-send-sec" class="pref-title">Время на отмену</label>
                      <output for="undo-send-sec" class="pref-note undo-duration" aria-live="off">{prefs.undoSendSeconds} с</output>
                    </div>
                    <input
                      id="undo-send-sec"
                      class="os-range"
                      type="range"
                      min="1"
                      max="60"
                      step="1"
                      value={prefs.undoSendSeconds}
                      disabled={!prefs.undoSendEnabled}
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
            </div>

            <div class="stage-section">
              <div class="privacy-head-bar">
                <h3 class="group-title">Автоархив</h3>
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
                    {#if autoArchiveSummary}
                      <span class="pref-note">{autoArchiveSummary}</span>
                    {/if}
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

                <div class="smooth-collapse" class:open={prefs.autoArchiveEnabled || Boolean(searchOpenKeys["auto-archive"])} data-search-key="auto-archive">
                  <div
                    class="smooth-collapse-inner"
                    class:dimmed={!prefs.autoArchiveEnabled && !searchOpenKeys["auto-archive"]}
                    class:muted-switches={!prefs.autoArchiveEnabled}
                  >
                    <div class="pref-grid-2">
                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Только личные чаты</span><span class="pref-note">Архивировать только диалоги 1 на 1</span></span>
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

                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Беззвучные чаты</span><span class="pref-note">Переносить в архив чаты с отключёнными уведомлениями</span></span>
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
                        <span class="pref-copy"><span class="pref-title">Не из контактов</span><span class="pref-note">Архивировать переписки с людьми не из контактов</span></span>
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
                        <span class="pref-copy"><span class="pref-title">Боты</span><span class="pref-note">Переносить диалоги с ботами в архив автоматически</span></span>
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
                    </div>

                    <label class="pref-row compact">
                      <span class="pref-copy"><span class="pref-title">Неактивные чаты</span><span class="pref-note">Архивировать чаты без новых сообщений дольше порога</span></span>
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

                    <div class="pref-row compact wrap">
                      <label class="pref-copy" for="auto-archive-hours">
                        <span class="pref-title">Порог неактивности (часов)</span>
                        <span class="pref-note">Через сколько часов тишины чат считается неактивным</span>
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
                        <span class="pref-copy"><span class="pref-title">Не трогать закреплённые</span><span class="pref-note">Исключает закреплённые диалоги из автоархивации</span></span>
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
                        <span class="pref-copy"><span class="pref-title">Не трогать с непрочитанными</span><span class="pref-note">Оставляет во входящих чаты с непрочитанными</span></span>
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
                  </div>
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
                      class="os-input flex-input"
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

                <div class="pref-grid-2">
                  <div class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Модель</span>
                      <span class="pref-note">Модель Whisper для расшифровки голоса</span>
                    </span>
                    <select
                      class="os-select"
                      aria-label="Модель"
                      value={prefs.groqModel}
                      onchange={(event) => {
                        prefs.groqModel = event.currentTarget.value;
                        saveSettings();
                      }}
                    >
                      <option value="whisper-large-v3-turbo">whisper-large-v3-turbo</option>
                      <option value="whisper-large-v3">whisper-large-v3</option>
                    </select>
                  </div>

                  <div class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Язык</span>
                      <span class="pref-note">Ожидаемый язык речи или автоопределение</span>
                    </span>
                    <select
                      class="os-select"
                      aria-label="Язык"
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
                  </div>
                </div>
              </div>
            </div>
            <div class="stage-section">
              <h3 class="group-title">Конвертер валют (Currency Lens)</h3>
              <div class="card-group">
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Подсвечивать цены в сообщениях</span>
                    <span class="pref-note">Превращает суммы в кликабельные чипы с пересчётом валют</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={prefs.currencyLensEnabled}
                    onchange={(event) => {
                      prefs.currencyLensEnabled = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.currencyLensEnabled} aria-hidden="true"></span>
                </label>
                <div class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Целевая валюта</span>
                    <span class="pref-note">Валюта, в которую переводятся найденные суммы</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Целевая валюта"
                    value={prefs.currencyLensTarget}
                    onchange={(event) => {
                      prefs.currencyLensTarget = event.currentTarget.value as typeof prefs.currencyLensTarget;
                      saveSettings();
                    }}
                  >
                    {#each CURRENCY_LENS_TARGETS as code (code)}
                      <option value={code}>{CURRENCY_LABELS[code] ?? code}</option>
                    {/each}
                  </select>
                </div>
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Курсы валют и крипты</span>
                    <span class="pref-note">Обновить локальный кэш курсов фиата и криптовалют</span>
                  </span>
                  <button
                    type="button"
                    class="mini-btn"
                    disabled={currencyBusy}
                    use:squish={{ scale: 0.95 }}
                    onclick={async () => {
                      currencyBusy = true;
                      try {
                        const snap = await getCurrencyRates(true);
                        showToast(snap.source === "live" ? "Курсы валют обновлены" : "Используется кэшированный курс");
                      } finally {
                        currencyBusy = false;
                      }
                    }}
                  >
                    {currencyBusy ? "…" : "Обновить курсы"}
                  </button>
                </div>
              </div>
            </div>
            <TranslationSettingsSection
              {privacy}
              {onprivacyUpdated}
              ontoggleSetting={(k, v, e) => ontoggleSetting(k as SettingKey, v, e)}
              onclearCache={() => api.clearTranslationsCache(accountSlot || undefined)}
            />
          {/if}
          {#if isSearching || activeTab === "memory"}
            <div class="stage-section">
              <div class="card-group">
                <div
                  class="pref-row"
                  use:holdDescription={{
                    title: "Кэш медиа",
                    text: "Что включено ниже, то занимает память и трафик. Выключенное не загружается совсем.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Кэш медиа: {cacheBytes === null ? "…" : formatFileSize(cacheBytes)}</span>
                    <span class="pref-note">Сохранённые на диске фото, видео, голосовые и файлы</span>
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
                <div class="pref-grid-2">
                  {#each SAVER.slice(0, 4) as option (option.key)}
                    <label
                      class="pref-row compact"
                      use:holdDescription={{
                        title: option.title,
                        text: option.note,
                        onshow: (p) => (heldDesc = p),
                      }}
                    >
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
                </div>

                {#each SAVER.slice(4) as option (option.key)}
                  <label
                    class="pref-row"
                    use:holdDescription={{
                      title: option.title,
                      text: option.note,
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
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

                <label
                  class="pref-row"
                  use:holdDescription={{
                    title: "Неактивные аккаунты без фонового соединения",
                    text: "Экономит память и трафик. Непрочитанное пересчитывается из кэша раз в минуту; уведомления приходят только для подключённого аккаунта. Применяется при следующем запуске.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Неактивные аккаунты без фонового соединения</span>
                    <span class="pref-note">Отключает фоновый трафик неактивных слотов до переключения</span>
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

                {#if onsetDownloadBoost}
                  {@const boostLevel = privacy?.downloadBoost ?? 0}
                  <div
                    class="pref-row"
                    use:holdDescription={{
                      title: "Ускорение загрузки и отправки медиа",
                      text: "Параллельные потоки чанков по 512 КБ (4 / 8 / 12). Буфер держит 2 / 4 / 6 МБ только во время передачи и 0 МБ в простое.",
                      onshow: (p) => (heldDesc = p),
                    }}
                  >
                    <span class="pref-copy">
                      <span class="pref-title">Ускорение медиа</span>
                      <span class="pref-note">Потоки загрузки и отправки</span>
                    </span>
                    <div class="segmented" role="radiogroup" aria-label="Ускорение медиа">
                      {#each [
                        { id: 0, label: "4×" },
                        { id: 1, label: "8×" },
                        { id: 2, label: "12×" },
                      ] as opt (opt.id)}
                        <button
                          type="button"
                          role="radio"
                          aria-checked={boostLevel === opt.id}
                          class:on={boostLevel === opt.id}
                          disabled={privacy === null}
                          onclick={() => onsetDownloadBoost?.(opt.id)}
                        >{opt.label}</button>
                      {/each}
                    </div>
                  </div>
                {/if}
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Сеть и запуск</h3>
              <div class="card-group">
                <div
                  class="pref-stack"
                  use:holdDescription={{
                    title: "Прокси Socks5",
                    text: "Применяется сразу ко всем аккаунтам. Пустое поле: прямое соединение.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <label for="proxy-draft-input" class="pref-title">Прокси Socks5</label>
                  <span class="pref-note">Глобальный SOCKS5-прокси для всех аккаунтов (пусто — напрямую)</span>
                  <div class="inline-row">
                    <input
                      id="proxy-draft-input"
                      class="os-input flex-input"
                      bind:value={proxyDraft}
                      placeholder="127.0.0.1:9050 (выключен)"
                      spellcheck="false"
                      autocomplete="off"
                    />
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={onapplyProxy} disabled={proxyBusy}>
                      {proxyBusy ? "…" : "Сохранить"}
                    </button>
                  </div>
                </div>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Запускать с системой (в трей)</span>
                    <span class="pref-note">Автозапуск свёрнутым в системный трей при входе в систему</span>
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
            <div
              class="stage-section"
              data-search-notes="сеть прокси socks5 mtproto dd ee fake tls webproxy https wss doh dns vpn ws-proxy tg-ws-proxy ротация авто-выбор загрузка exe скрипты архивы инспектор сети"
            >
              <h3 class="group-title">Сеть, Прокси, DoH и Защита загрузок</h3>
              <NetworkSettingsSection {privacy} onupdated={onprivacyUpdated} />
            </div>

            <div class="stage-section">
              <h3 class="group-title">Отправка медиа</h3>
              <div class="card-group">
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="default-jpeg-quality" class="pref-title">Качество JPEG по умолчанию</label>
                    <span class="pref-note">{prefs.defaultJpegQuality}%</span>
                  </div>
                  <div class="range-control-row">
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
            </div>
          {/if}
          {#if isSearching || activeTab === "account"}
            <div class="stage-section">
              <div class="account-badge">
                <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={40} />
                <div class="account-meta">
                  <div class="account-title-row">
                    <span class="account-title">{sanitizeDisplayLabel(me.name)}</span>
                    {#if Number.isSafeInteger(me.id) && me.id > 0}
                      <button
                        type="button"
                        class="account-id-pill"
                        title="Нажмите, чтобы скопировать ID"
                        aria-label={`Скопировать ID ${me.id}`}
                        onclick={(e) => void copyAccountText(String(me.id), "ID скопирован", e)}
                      >{me.id}</button>
                    {/if}
                  </div>
                  {#if me.username || me.phone}
                    <div class="account-contact-row">
                      {#if me.username}
                        <button
                          type="button"
                          class="account-copy-btn"
                          title="Нажмите, чтобы скопировать юзернейм"
                          onclick={(e) => void copyAccountText(`@${me.username}`, "Юзернейм скопирован", e)}
                        >
                          @{me.username}
                        </button>
                      {/if}
                      {#if me.username && me.phone}
                        <span class="pref-note" aria-hidden="true">·</span>
                      {/if}
                      {#if me.phone}
                        {@const phoneNeedsReveal = needsPhoneReveal(prefs.hidePhoneMode, phoneRevealed)}
                        <button
                          type="button"
                          class="account-copy-btn account-phone-btn"
                          class:blurred={isPhoneBlurred(prefs.hidePhoneMode, phoneRevealed)}
                          aria-label={phoneNeedsReveal ? "Показать номер телефона" : "Скопировать номер телефона"}
                          title={phoneNeedsReveal ? "Нажмите, чтобы показать номер" : "Нажмите, чтобы скопировать номер"}
                          onclick={(e) => {
                            if (needsPhoneReveal(prefs.hidePhoneMode, phoneRevealed)) {
                              phoneRevealed = true;
                              return;
                            }
                            void copyAccountText(`+${me.phone}`, "Номер скопирован", e);
                          }}
                        >
                          {formatMaskedPhone(me.phone, prefs.hidePhoneMode, phoneRevealed)}
                        </button>
                      {/if}
                    </div>
                  {/if}
                </div>
                <span class="version-pill"><Logo size={18} /> kyus {version || "—"}</span>
              </div>
              <p class="dim hint">
                Ключи API: встроенные ключи Telegram Desktop; свои можно задать после выхода из аккаунта.
              </p>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Подмена устройства (Telegram)</h3>
              <div
                class="card-group"
                use:holdDescription={{
                  title: "Подмена устройства (Telegram)",
                  text: "Поля «Система» и «Приложение» обновляются при переподключении, а «Модель» Telegram фиксирует на всю сессию (для смены нужен повторный вход).",
                  onshow: (p) => (heldDesc = p),
                }}
              >
                <div class="pref-grid-2">
                  <label class="pref-stack">
                    <span class="pref-title">Пресет</span>
                    <span class="pref-note">Профиль устройства для маскировки текущей сессии</span>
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
                      class="os-input"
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
                      class="os-input"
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
                      class="os-input"
                      bind:value={appVersionDraft}
                      placeholder="По умолчанию"
                      spellcheck="false"
                      oninput={() => {
                        deviceDirty = true;
                        devicePreset = "custom";
                      }}
                    />
                  </label>
                </div>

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
                {#if sessionDeviceReport || sessionDeviceError}
                  <div class="pref-stack">
                    {#if sessionDeviceReport}
                      <span class="pref-title">Данные сессии в Telegram</span>
                      <span class="device-report">
                        {sessionDeviceReport.deviceModel}, {sessionDeviceReport.systemVersion}, {sessionDeviceReport.appVersion} ({sessionDeviceReport.platform})
                      </span>
                    {/if}
                    {#if sessionDeviceError}
                      <span class="pref-note danger-text">{sessionDeviceError}</span>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>

            <div class="stage-section">
              <h3 class="group-title">Резервная копия</h3>
              <div class="card-group">
                <label class="pref-row compact">
                  <span class="pref-copy"><span class="pref-title">Оформление в копии</span></span>
                  <input type="checkbox" class="sr-only-input" bind:checked={includeBackupTheme} />
                  <span class="os-switch" class:on={includeBackupTheme} aria-hidden="true"></span>
                </label>
                <div class="pref-stack">
                  <span class="pref-note">Экспорт и импорт интерфейса в JSON. Ключи API не входят.</span>
                  <div class="pref-actions">
                    <input
                      type="file"
                      accept=".json"
                      tabindex="-1"
                      class="sr-only-input"
                      bind:this={backupFileInput}
                      onchange={handleImportSettingsFile}
                    />
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={handleExportSettingsBackup}>
                      Экспортировать JSON
                    </button>
                    <button type="button" class="ghost" use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => backupFileInput?.click()}>
                      Загрузить файл…
                    </button>
                    <button type="button" class="ghost" disabled={!backupDraft.trim()} use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => handleImportSettingsBackup()}>
                      Применить JSON
                    </button>
                  </div>
                  <textarea
                    class="os-input"
                    rows="3"
                    placeholder="JSON настроек…"
                    aria-label="JSON настроек"
                    bind:value={backupDraft}
                  ></textarea>
                  {#if backupStatus}
                    <span class="pref-note">{backupStatus}</span>
                  {/if}
                  <div class="pref-actions">
                    <button
                      type="button"
                      class="ghost"
                      disabled={savedBackupBusy}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={() => void handleSavePresetToSavedMessages()}
                    >
                      Сохранить в «Избранное»
                    </button>
                    <button
                      type="button"
                      class="ghost"
                      disabled={savedBackupBusy}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={() => void handleLoadPresetFromSavedMessages()}
                    >
                      Загрузить из «Избранного»
                    </button>
                  </div>
                </div>
                <div class="pref-stack">
                  <span class="pref-title">Пресеты</span>
                  <div class="pref-actions">
                    <input
                      type="text"
                      class="os-input"
                      placeholder="Название пресета"
                      aria-label="Название пресета"
                      bind:value={presetNameDraft}
                    />
                    <button
                      type="button"
                      class="ghost"
                      disabled={!presetNameDraft.trim()}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={handleSavePreset}
                    >
                      Сохранить пресет
                    </button>
                  </div>
                  {#if presets.length > 0}
                    <div class="pref-stack">
                      {#each presets as preset (preset.id)}
                        <div class="pref-row compact">
                          <span class="pref-title">{preset.name}</span>
                          <div class="pref-actions">
                            <button type="button" class="ghost" onclick={() => handleApplyPreset(preset.id)}>
                              Применить
                            </button>
                            <button type="button" class="ghost danger" onclick={() => handleDeletePreset(preset.id)}>
                              Удалить
                            </button>
                          </div>
                        </div>
                      {/each}
                    </div>
                  {/if}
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
  {#if heldDesc}
    <div
      class="hold-desc-popover glass-surface"
      role="status"
      style={holdPopoverStyle(heldDesc)}
      use:liquidGlass={{ radius: 16, tier: "menu", chromatic: true }}
    >
      <div class="hold-desc-head">
        {#if heldDesc.title}
          <strong class="hold-desc-title">{heldDesc.title}</strong>
        {/if}
        <button
          type="button"
          class="hold-desc-close"
          aria-label="Закрыть описание"
          onclick={() => (heldDesc = null)}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <p class="hold-desc-body">{heldDesc.text}</p>
    </div>
  {/if}
  {#if blockedModalOpen}
    <BlockedUsersModal slot={accountSlot} onclose={() => (blockedModalOpen = false)} />
  {/if}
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
    isolation: isolate;
    width: min(calc(840px * var(--ui-scale, 1)), 94vw);
    height: min(calc(640px * var(--ui-scale, 1)), 86vh);
    max-width: 94vw;
    max-height: 86vh;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: var(--radius-sheet);
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--glass-panel-solid) 94%, transparent);
    color: var(--text);
    font-size: var(--fs-md);
    animation: settings-hub-in 220ms var(--ease-out-expo) both;
  }

  :global(:root[data-theme="light"]) .settings-hub {
    background: color-mix(in srgb, var(--glass-panel-solid) 96%, transparent);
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
    padding: 6px 12px;
    border-bottom: 1px solid var(--hairline);
    flex: none;
  }

  .hub-head h2 {
    margin: 0;
    font-size: var(--fs-md);
    font-weight: 600;
    flex: none;
  }

  .hub-search {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
    max-width: 248px;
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
    padding: 5px 26px 5px 28px;
    border-radius: var(--radius-pill);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-sm);
    min-width: 0;
  }

  .hub-search-input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .hub-deeplink-btn {
    width: 30px;
    height: 30px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    border: 1px solid rgb(255 255 255 / 12%);
    background: rgb(255 255 255 / 6%);
    color: var(--text-dim);
    cursor: pointer;
    flex: none;
  }

  .hub-deeplink-btn:hover {
    color: var(--text);
    background: var(--bg-hover);
  }

  .hub-notes-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
    min-height: 30px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .hub-notes-btn:hover {
    background: var(--hover-quiet, var(--bg-hover));
    color: var(--text);
  }

  .hub-notes-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .hub-notes-btn.on {
    color: var(--text);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-input));
    font-weight: 600;
  }

  .hub-notes-aa {
    font-weight: 700;
    letter-spacing: -0.02em;
  }

  .hub-notes-label {
    white-space: nowrap;
  }

  .search-status {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 0 0 2px;
    padding: 0 2px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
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

  .hub-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .hub-rail {
    position: relative;
    width: min(calc(188px * var(--ui-scale, 1)), 31%);
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 6px;
    border-right: 1px solid rgb(255 255 255 / 9%);
    overflow-y: auto;
  }

  .rail-pill {
    position: absolute;
    left: 0;
    top: 0;
    opacity: 0;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--accent) 42%, rgb(255 255 255 / 22%));
    background:
      linear-gradient(180deg, rgb(255 255 255 / 12%) 0%, rgb(255 255 255 / 3%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(20 26 38 / 72%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 20%),
      inset 0 -1px 0 rgb(0 0 0 / 20%),
      0 2px 8px rgb(0 0 0 / 18%);
    pointer-events: none;
    z-index: 0;
  }

  .rail-tab {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 7px 10px;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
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
    overscroll-behavior: contain;
    padding: 10px 14px 12px;
  }

  .stage-panel {
    display: flex;
    flex-direction: column;
    gap: 18px;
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
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .group-title {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .card-group {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    border-radius: var(--radius-md, 14px);
    background: var(--bg-raised);
    border: 1px solid var(--border);
    box-shadow: none;
    overflow: hidden;
  }

  .card-group > * + * {
    border-top: 1px solid var(--border);
  }

  .card-group > .pref-actions {
    padding: 10px 14px;
  }

  .pref-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 14px;
    min-height: 44px;
    border-radius: 0;
    background: transparent;
    cursor: pointer;
    min-width: 0;
  }

  .pref-row.compact {
    padding: 8px 14px;
    gap: 10px;
    min-height: 44px;
  }

  .pref-row.wrap {
    flex-wrap: wrap;
    cursor: default;
  }

  .pref-stack {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 7px 10px;
    border-radius: 0;
    background: transparent;
    min-width: 0;
  }

  .range-control-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .range-control-row .os-range {
    flex: 1;
    min-width: 140px;
  }

  .double-tap-preview {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  .double-tap-preview button {
    padding: 7px 12px;
    border: 1px solid var(--contour-edge);
    border-radius: var(--bubble-radius, 18px);
    background: var(--bubble-in);
    color: var(--text);
  }

  .double-tap-preview .preview-outgoing {
    background: var(--bubble-out);
    color: var(--bubble-out-text, #fff);
  }

  .double-tap-preview:not(.without-tail) .preview-incoming {
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  .double-tap-preview:not(.without-tail) .preview-outgoing {
    border-bottom-right-radius: var(--bubble-inner-radius, 6px);
  }

  .pref-grid-2,
  .pref-grid-3 {
    display: flex;
    flex-direction: column;
  }

  .pref-grid-2 > * + *,
  .pref-grid-3 > * + * {
    border-top: 1px solid var(--border);
  }

  .pref-grid-2 .os-select {
    max-width: none;
    width: 100%;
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
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    max-width: 100%;
  }

  .preset-chip,
  .mini-chip {
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5.5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(12 16 24 / 68%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
    color: var(--text);
    font-weight: 600;
  }

  .pref-details-summary {
    width: 100%;
    border: none;
    background: transparent;
    text-align: left;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 7px 10px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text-dim);
    cursor: pointer;
    user-select: none;
    list-style: none;
  }

  .pref-details-summary::-webkit-details-marker {
    display: none;
  }

  .pref-details-chevron {
    display: inline-flex;
    align-items: center;
    opacity: 0.7;
    transition: transform 160ms ease;
  }

  .pref-details[open] > .pref-details-summary .pref-details-chevron {
    transform: rotate(180deg);
  }

  .compact-stack {
    padding-top: 2px;
    border-top: 1px solid var(--border);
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
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    overflow-wrap: anywhere;
  }

  .pref-note {
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.25;
    overflow-wrap: anywhere;
  }

  .settings-hub:not(.show-notes):not(.searching) .pref-copy > .pref-note,
  .settings-hub:not(.show-notes):not(.searching) :global(.pref-copy > .pref-note) {
    display: none;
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
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
  }

  .pref-actions.end {
    justify-content: flex-end;
  }

  .inline-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }

  @media (max-width: 520px) {
    .hub-notes-label {
      display: none;
    }

    .hub-notes-btn {
      padding: 4px 8px;
    }

    .pref-row {
      flex-wrap: wrap;
    }

    .compact-select {
      max-width: 100%;
      min-width: 0;
    }

    .pref-row > .pref-actions,
    .pref-row > .inline-row {
      margin-left: auto;
    }
  }

  .flex-input {
    flex: 1;
    min-width: 0;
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
    flex-wrap: wrap;
    min-width: 0;
    max-width: 100%;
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
    max-width: 100%;
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-pill);
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    overflow-wrap: anywhere;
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
      inset 0 -1px 0 rgb(0 0 0 / 25%);
    color: var(--text);
    font-weight: 600;
  }

  .undo-options {
    gap: 8px;
    padding-block: 10px;
  }

  .undo-duration {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .undo-modes {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px;
    padding: 2px;
  }

  .undo-mode-option {
    position: relative;
    display: grid;
    place-items: center;
    padding: 6px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-pill);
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

  .undo-mode-option:has(:enabled):hover:not(:has(:checked)) {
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
      inset 0 -1px 0 rgb(0 0 0 / 25%);
    color: var(--text);
    font-weight: 600;
  }

  :global(:root[data-theme="light"]) .undo-mode-option:has(:enabled):hover:not(:has(:checked)) {
    color: var(--text);
    background: rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .undo-mode-option:has(:checked) {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 68%) 100%),
      color-mix(in srgb, var(--accent) 18%, rgb(255 255 255 / 92%));
    border-color: color-mix(in srgb, var(--accent) 55%, rgb(15 23 42 / 18%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  .undo-mode-option:has(:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  /* Crystal Glass Preview Stage */
  .preview-stage {
    position: relative;
    height: 86px;
    flex-shrink: 0;
    border-radius: var(--bubble-radius, 18px);
    overflow: hidden;
    border: 1px solid color-mix(in srgb, var(--stage-accent, var(--accent)) 32%, var(--contour-edge));
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--stage-accent, var(--accent)) 22%, transparent);
    transition:
      border-radius calc(220ms * var(--anim-speed-scale, 1)) var(--ease-out-expo),
      border-color calc(360ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      box-shadow calc(360ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --stage-accent calc(360ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --wave-a1 calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --wave-a2 calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --wave-a3 calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --wave-b1 calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1),
      --wave-b2 calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1);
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

  .preview-stage[data-atm="glacier"] {
    --wave-a1: #4aa9ff;
    --wave-a2: #38bdf8;
    --wave-a3: #1d4ed8;
    --wave-b1: #93c5fd;
    --wave-b2: #0284c7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(74 169 255 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(56 210 245 / 34%), transparent 72%),
      linear-gradient(135deg, #071320 0%, #0d253d 100%);
  }

  .preview-stage[data-atm="emerald"] {
    --wave-a1: #34d399;
    --wave-a2: #14b8a6;
    --wave-a3: #059669;
    --wave-b1: #6ee7b7;
    --wave-b2: #0d9488;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(52 211 153 / 40%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(20 184 166 / 34%), transparent 72%),
      linear-gradient(135deg, #061813 0%, #0c2c23 100%);
  }

  .preview-stage[data-atm="amethyst"] {
    --wave-a1: #a78bfa;
    --wave-a2: #60a5fa;
    --wave-a3: #7c3aed;
    --wave-b1: #c4b5fd;
    --wave-b2: #6366f1;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 139 250 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(96 165 250 / 38%), transparent 72%),
      linear-gradient(135deg, #0e0b1f 0%, #1d1538 100%);
  }

  .preview-stage[data-atm="rose"] {
    --wave-a1: #f47296;
    --wave-a2: #e879f9;
    --wave-a3: #be185d;
    --wave-b1: #fda4af;
    --wave-b2: #a855f7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(244 114 150 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(192 132 252 / 36%), transparent 72%),
      linear-gradient(135deg, #190b16 0%, #2b1224 100%);
  }

  .preview-stage[data-atm="graphite"] {
    --wave-a1: #94a3b8;
    --wave-a2: #64748b;
    --wave-a3: #475569;
    --wave-b1: #cbd5e1;
    --wave-b2: #334155;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(182 194 207 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(120 136 154 / 22%), transparent 72%),
      linear-gradient(135deg, #0d1015 0%, #171c24 100%);
  }

  .preview-stage[data-atm="amber"] {
    --wave-a1: #f59e0b;
    --wave-a2: #d97706;
    --wave-a3: #92400e;
    --wave-b1: #fcd34d;
    --wave-b2: #b45309;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(245 158 11 / 42%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(217 119 6 / 34%), transparent 72%),
      linear-gradient(135deg, #211408 0%, #120b05 100%);
  }

  .preview-stage[data-atm="fog"] {
    --wave-a1: #cbd5e1;
    --wave-a2: #94a3b8;
    --wave-a3: #475569;
    --wave-b1: #e2e8f0;
    --wave-b2: #64748b;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(238 241 246 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 26%), transparent 72%),
      linear-gradient(155deg, #131820 0%, #0a0d13 100%);
  }

  .preview-stage[data-atm="apricot"] {
    --wave-a1: #ffb380;
    --wave-a2: #ee7d52;
    --wave-a3: #b05244;
    --wave-b1: #ffe3cc;
    --wave-b2: #d96b43;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(255 227 204 / 24%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(238 125 82 / 38%), transparent 72%),
      linear-gradient(155deg, #1c110e 0%, #0d0807 100%);
  }

  .preview-stage[data-atm="moss"] {
    --wave-a1: #a3b18a;
    --wave-a2: #5f7a52;
    --wave-a3: #3a5a40;
    --wave-b1: #ccd5ae;
    --wave-b2: #4a6b4e;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(227 233 214 / 20%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(95 122 82 / 40%), transparent 72%),
      linear-gradient(155deg, #0d150e 0%, #070c08 100%);
  }

  .preview-stage[data-atm="dusk"] {
    --wave-a1: #8d99ae;
    --wave-a2: #68729c;
    --wave-a3: #383c60;
    --wave-b1: #b8c0d4;
    --wave-b2: #4a4e7a;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(141 153 174 / 34%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(104 114 156 / 34%), transparent 72%),
      linear-gradient(155deg, #23253a 0%, #121422 100%);
  }

  .preview-stage[data-atm="accent"] {
    --wave-a1: var(--stage-accent, var(--accent));
    --wave-a2: color-mix(in srgb, var(--stage-accent, var(--accent)) 72%, #38bdf8 28%);
    --wave-a3: color-mix(in srgb, var(--stage-accent, var(--accent)) 65%, #8b5cf6 35%);
    --wave-b1: color-mix(in srgb, var(--stage-accent, var(--accent)) 76%, #ffffff 24%);
    --wave-b2: color-mix(in srgb, var(--stage-accent, var(--accent)) 60%, #1e293b 40%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent, var(--accent)) 42%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent, var(--accent)) 20%, #0d1420) 0%, #0b1019 100%);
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

  :global(:root[data-theme="light"]) .preview-stage[data-atm="glacier"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(174 216 255 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(182 232 252 / 72%), transparent 72%),
      linear-gradient(135deg, #eef6ff 0%, #ddeeff 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="emerald"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 243 208 / 76%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(153 246 228 / 70%), transparent 72%),
      linear-gradient(135deg, #ecfdf5 0%, #daf5ea 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="amethyst"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(221 214 254 / 80%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(191 219 254 / 74%), transparent 72%),
      linear-gradient(135deg, #f4f1ff 0%, #eae3ff 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="rose"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(254 205 211 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(243 216 254 / 72%), transparent 72%),
      linear-gradient(135deg, #fff1f6 0%, #fde3ec 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="graphite"] {
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(218 225 234 / 76%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(208 217 228 / 70%), transparent 72%),
      linear-gradient(135deg, #f2f4f7 0%, #e6eaf0 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="amber"] {
    --wave-a1: #f59e0b;
    --wave-a2: #fbbf24;
    --wave-a3: #d97706;
    --wave-b1: #fde68a;
    --wave-b2: #f59e0b;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(253 224 140 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(251 191 36 / 54%), transparent 72%),
      linear-gradient(135deg, #fff8eb 0%, #fce8c8 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="fog"] {
    --wave-a1: #cbd5e1;
    --wave-a2: #a9b4c6;
    --wave-a3: #7a8aa4;
    --wave-b1: #eef1f6;
    --wave-b2: #94a3b8;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(247 249 252 / 86%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 58%), transparent 72%),
      linear-gradient(150deg, #eef1f6 0%, #c2ccd9 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="apricot"] {
    --wave-a1: #f5a680;
    --wave-a2: #ee7d52;
    --wave-a3: #d96b43;
    --wave-b1: #ffe3cc;
    --wave-b2: #f4a27d;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(255 227 204 / 86%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(238 125 82 / 50%), transparent 72%),
      linear-gradient(150deg, #fff1e5 0%, #f9d1b8 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="moss"] {
    --wave-a1: #b5c79f;
    --wave-a2: #84a070;
    --wave-a3: #5f7a52;
    --wave-b1: #e3e9d6;
    --wave-b2: #769364;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(227 233 214 / 88%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(181 199 159 / 68%), transparent 72%),
      linear-gradient(150deg, #eff3e7 0%, #d2ddc2 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="dusk"] {
    --wave-a1: #a5aebf;
    --wave-a2: #8d99ae;
    --wave-a3: #68729c;
    --wave-b1: #eef1f7;
    --wave-b2: #7c87a3;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(238 241 247 / 82%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(141 153 174 / 52%), transparent 72%),
      linear-gradient(150deg, #eceff5 0%, #cfd6e4 100%);
  }

  :global(:root[data-theme="light"]) .preview-stage[data-atm="accent"] {
    --wave-a1: var(--stage-accent, var(--accent));
    --wave-a2: color-mix(in srgb, var(--stage-accent, var(--accent)) 68%, #60a5fa 32%);
    --wave-a3: color-mix(in srgb, var(--stage-accent, var(--accent)) 62%, #a78bfa 38%);
    --wave-b1: color-mix(in srgb, var(--stage-accent, var(--accent)) 52%, #ffffff 48%);
    --wave-b2: color-mix(in srgb, var(--stage-accent, var(--accent)) 70%, #cbd5e1 30%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent, var(--accent)) 30%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent, var(--accent)) 18%, #f4f8fd) 0%, color-mix(in srgb, var(--stage-accent, var(--accent)) 24%, #e8eff8) 100%);
  }

  .preview-atm-fade {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    animation: preview-atm-fadeout calc(380ms * var(--anim-speed-scale, 1)) cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }

  @keyframes preview-atm-fadeout {
    from {
      opacity: 1;
    }
    to {
      opacity: 0;
    }
  }

  .wave-bg {
    position: absolute;
    inset: 0;
    z-index: 1;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }

  .preview-hint {
    position: absolute;
    z-index: 2;
    top: 7px;
    left: 10px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
    opacity: 0.78;
    pointer-events: none;
  }

  .drag-anchor {
    position: absolute;
    z-index: 2;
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

  .crystal-capsule {
    gap: 10px;
    height: 36px;
    padding: 0 12px;
    border-radius: calc(var(--bubble-radius, 18px) + 4px);
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 92%, white 18%),
      inset 0 -1px 0.5px color-mix(in srgb, var(--contour-mid) 84%, transparent);
    transition: border-radius 180ms var(--ease-out-expo), box-shadow 180ms ease;
  }

  .crystal-orb {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0.5px color-mix(in srgb, var(--contour-top) 92%, white 18%),
      inset 0 -1px 0.5px color-mix(in srgb, var(--contour-mid) 84%, transparent);
  }

  .dimmed {
    opacity: 0.52;
  }

  .tier-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 8px;
  }

  .tier-row {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    width: 100%;
    padding: 6px 8px;
    border-radius: 10px;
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
  }

  .atm-group {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .atm-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 4px 10px;
    border-radius: 999px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }

  .atm-swatch {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    flex: none;
    box-shadow:
      inset 0 0 0 1px rgb(255 255 255 / 26%),
      0 1px 2px rgb(0 0 0 / 28%);
  }

  :global(:root[data-theme="light"]) .atm-swatch {
    box-shadow:
      inset 0 0 0 1px rgb(15 23 42 / 18%),
      0 1px 2px rgb(15 23 42 / 12%);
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
    color: var(--text);
    font-weight: 600;
  }

  .palette-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .palette-swatch {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    padding: 5px 9px;
    border-radius: 999px;
    background:
      linear-gradient(180deg, rgb(255 255 255 / 5%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-input) 76%, rgb(10 14 22 / 68%));
    border: 1px solid rgb(255 255 255 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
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
    padding: 6px 9px;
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
    border-radius: var(--radius-xs, 6px);
    overflow: hidden;
    cursor: pointer;
    border: 1px solid var(--field-border);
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
    width: 78px;
    padding: 4px 8px;
    border-radius: 8px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 4%) 0%, rgb(255 255 255 / 1%) 100%),
      color-mix(in srgb, var(--bg-input) 78%, rgb(10 14 22 / 72%));
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 7%);
    color: var(--text);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    text-transform: lowercase;
  }

  .custom-quick-row {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-left: auto;
  }

  .custom-quick-dot {
    width: 22px;
    height: 22px;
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
  }

  @media (forced-colors: active) {
    .atm-swatch,
    .palette-dot,
    .custom-color-chip,
    .custom-quick-dot {
      forced-color-adjust: none;
      border: 1px solid CanvasText;
    }

    .atm-pill.on,
    .palette-swatch.on,
    .segmented button.on {
      border-color: Highlight;
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }

    .custom-quick-dot.on {
      outline: 2px solid Highlight;
      outline-offset: 1px;
    }

    .atm-pill:focus-visible,
    .palette-swatch:focus-visible,
    .segmented button:focus-visible,
    .custom-quick-dot:focus-visible,
    .preset-chip:focus-visible,
    .mini-chip:focus-visible,
    .tier-row:focus-visible,
    .layout-card:focus-visible {
      outline: 2px solid CanvasText;
      outline-offset: 2px;
    }
  }

  .preset-chip:focus-visible,
  .mini-chip:focus-visible,
  .tier-row:focus-visible,
  .layout-card:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  /* 2-card Liquid Glass Folder Layout Picker */
  .layout-picker {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .layout-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 9px 10px;
    border-radius: 14px;
    border: 1px solid rgb(255 255 255 / 12%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 6%) 0%, rgb(255 255 255 / 1.5%) 100%),
      color-mix(in srgb, var(--bg-raised) 76%, rgb(16 22 34 / 72%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 10%),
      0 2px 10px rgb(0 0 0 / 14%);
    color: var(--text);
    cursor: pointer;
    transition:
      box-shadow 220ms ease,
      border-color 180ms ease,
      background-color 180ms ease,
      transform 180ms var(--ease-out-expo);
  }

  .layout-card:hover {
    border-color: rgb(255 255 255 / 20%);
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2.5%) 100%),
      color-mix(in srgb, var(--bg-hover) 80%, rgb(16 22 34 / 76%));
  }

  .layout-card.on {
    border-color: color-mix(in srgb, var(--accent) 68%, rgb(255 255 255 / 26%));
    background: color-mix(in srgb, var(--accent) 14%, rgb(var(--glass-rgb, 16 22 34) / 68%));
    box-shadow:
      0 0 0 1px color-mix(in srgb, var(--accent) 45%, transparent),
      inset 0 1px 0 rgb(255 255 255 / 22%),
      inset 0 -1px 0 rgb(0 0 0 / 22%);
  }

  :global(:root[data-theme="light"]) .layout-card {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%), 0 2px 10px rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .layout-card:hover {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
  }

  :global(:root[data-theme="light"]) .layout-card.on {
    background: color-mix(in srgb, var(--accent) 10%, rgb(255 255 255 / 94%));
    border-color: color-mix(in srgb, var(--accent) 60%, rgb(15 23 42 / 18%));
  }

  .layout-wire {
    position: relative;
    width: 100%;
    height: 52px;
    border-radius: 11px;
    background:
      radial-gradient(120px 68px at 18% 20%, color-mix(in srgb, var(--accent) 34%, transparent), transparent 70%),
      radial-gradient(110px 64px at 86% 84%, rgb(139 92 246 / 26%), transparent 72%),
      radial-gradient(70px 44px at 56% 42%, color-mix(in srgb, var(--irid-cyan) 22%, transparent), transparent 76%),
      color-mix(in srgb, var(--bg) 82%, transparent);
    border: 1px solid color-mix(in srgb, var(--contour-top) 30%, var(--contour-edge));
    display: flex;
    padding: 6px;
    gap: 6px;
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
    gap: 4px;
    padding: 6px 4px;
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
    gap: 4px;
    padding: 0 6px;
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
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 72%);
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

  .text-scale-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .compact-reset {
    padding: 4px 10px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border-radius: 999px;
  }

  /* Tools Action Cards */
  .action-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  .action-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    width: 100%;
    padding: 9px 12px;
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
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  /* Account Badge & Signout */
  .account-badge {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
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

  .account-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    min-width: 0;
  }

  .account-title {
    min-width: 0;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
  }

  .account-id-pill {
    flex-shrink: 0;
    padding: 1px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--contour-edge) 75%, transparent);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim);
    font: inherit;
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    line-height: 1.3;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .account-id-pill:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 36%, transparent);
  }

  .account-id-pill:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent) 65%, transparent);
    outline-offset: 2px;
  }

  .account-contact-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    min-width: 0;
  }

  .account-copy-btn {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    unicode-bidi: isolate;
    padding: 2px 6px;
    margin-left: -6px;
    border: 0;
    border-radius: 6px;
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
    opacity: 0.85;
  }

  .version-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 0;
    border: 0;
    background: none;
    box-shadow: none;
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .signout-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 6px var(--row-pad-x, 12px);
    border-radius: var(--radius-card);
    background: none;
    border: 1px solid var(--hairline);
    box-shadow: none;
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

  .os-number {
    width: 70px;
    padding: 4px 8px;
    border-radius: var(--radius-control);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    text-align: right;
    font: inherit;
    font-size: var(--fs-sm);
    font-variant-numeric: tabular-nums;
  }

  .flex-textarea {
    width: 100%;
    min-height: 46px;
    resize: vertical;
    padding: 6px 9px;
    border-radius: var(--radius-control);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-sm);
    line-height: 1.35;
  }

  .chip-row {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }

  .chip-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    font: inherit;
    font-size: var(--fs-xs);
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
    color: var(--text);
    font-weight: 600;
  }

  .icon-pack-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }

  .desktop-icon-preview {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }

  .icon-pack-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    min-width: 0;
    padding: 7px 9px;
    border-radius: var(--radius-control);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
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
      inset 0 -1px 0 rgb(0 0 0 / 24%);
  }

  .icon-pack-preview {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    color: var(--text);
    margin-bottom: 2px;
  }

  .icon-pack-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .icon-pack-note {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.25;
    overflow-wrap: anywhere;
  }

  :global(:root[data-theme="light"]) .rail-pill {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 92%) 0%, rgb(255 255 255 / 72%) 100%),
      color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 90%));
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(15 23 42 / 14%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 96%),
      0 2px 8px rgb(15 23 42 / 8%);
  }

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

  :global(:root[data-theme="light"]) .hub-head,
  :global(:root[data-theme="light"]) .compact-stack {
    border-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .hub-rail {
    border-right-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .hub-search-clear {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 10%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 70%);
  }

  :global(:root[data-theme="light"]) .hub-deeplink-btn {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .hub-deeplink-btn:hover {
    background: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .hub-search-clear:hover {
    background: rgb(15 23 42 / 12%);
    border-color: rgb(15 23 42 / 18%);
  }

  :global(:root[data-theme="light"]) .hub-search-input,
  :global(:root[data-theme="light"]) .os-input,
  :global(:root[data-theme="light"]) .os-number,
  :global(:root[data-theme="light"]) .flex-textarea,
  :global(:root[data-theme="light"]) .custom-hex-input,
  :global(:root[data-theme="light"]) .atm-pill,
  :global(:root[data-theme="light"]) .palette-swatch,
  :global(:root[data-theme="light"]) .preset-chip,
  :global(:root[data-theme="light"]) .mini-chip,
  :global(:root[data-theme="light"]) .chip-pill {
    background: rgb(255 255 255 / 76%);
    border-color: rgb(15 23 42 / 12%);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 92%);
  }

  :global(:root[data-theme="light"]) .preset-chip:hover,
  :global(:root[data-theme="light"]) .mini-chip:hover,
  :global(:root[data-theme="light"]) .palette-swatch:hover,
  :global(:root[data-theme="light"]) .atm-pill:hover:not(.on),
  :global(:root[data-theme="light"]) .chip-pill:hover {
    background: rgb(255 255 255 / 92%);
    border-color: rgb(15 23 42 / 20%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .tier-row:hover,
  :global(:root[data-theme="light"]) .action-card:hover {
    background:
      linear-gradient(180deg, rgb(255 255 255 / 94%) 0%, rgb(244 247 252 / 84%) 100%);
    border-color: rgb(15 23 42 / 20%);
  }

  :global(:root[data-theme="light"]) .custom-color-pick {
    border-color: rgb(15 23 42 / 18%);
  }

  :global(:root[data-theme="light"]) .palette-dot {
    box-shadow:
      inset 0 0 0 1px rgb(15 23 42 / 18%),
      0 1px 2px rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .segmented {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 11%);
    box-shadow: inset 0 1px 2px rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .segmented button:hover:not(.on) {
    color: var(--text);
    background: rgb(15 23 42 / 6%);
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
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 96%);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .account-copy-btn:hover {
    background: rgb(15 23 42 / 6%);
  }

  .smooth-collapse {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    overflow: hidden;
    visibility: hidden;
    transition:
      grid-template-rows 240ms cubic-bezier(0.22, 1, 0.36, 1),
      opacity 200ms ease,
      visibility 0s linear 240ms;
  }

  .card-group > .smooth-collapse:not(.open) {
    border-top-color: transparent;
  }

  .smooth-collapse.open {
    grid-template-rows: 1fr;
    opacity: 1;
    visibility: visible;
    transition:
      grid-template-rows 240ms cubic-bezier(0.22, 1, 0.36, 1),
      opacity 200ms ease,
      visibility 0s linear 0s;
  }

  .smooth-collapse-inner {
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .smooth-collapse-inner > * + * {
    border-top: 1px solid rgb(255 255 255 / 8%);
  }

  .smooth-collapse-inner.dimmed {
    opacity: 0.45;
    filter: saturate(0.25);
    pointer-events: none;
  }

  .smooth-collapse-inner.dimmed .os-switch.on,
  .smooth-collapse-inner.muted-switches .os-switch.on {
    filter: grayscale(0.9) opacity(0.55);
  }

  .accordion-head-row,
  .pref-row.wrap.accordion-head-row {
    cursor: pointer;
    user-select: none;
  }

  .pref-details-chevron.open {
    transform: rotate(180deg);
  }

  .ghost-master-row {
    gap: 10px;
  }

  .ghost-master-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .ghost-master-ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--accent);
    flex: none;
  }

  .ghost-status-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
    background: rgb(255 255 255 / 6%);
    border: 1px solid rgb(255 255 255 / 10%);
  }

  .ghost-status-pill.on {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    border-color: color-mix(in srgb, var(--accent) 36%, transparent);
  }

  .ghost-master-controls {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin-left: auto;
  }

  .ghost-chevron-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 12%);
    background: rgb(255 255 255 / 5%);
    color: var(--text-dim);
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .ghost-chevron-btn:hover {
    background: rgb(255 255 255 / 12%);
    color: var(--text);
  }

  .ghost-chevron-ico {
    display: inline-flex;
    transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .ghost-chevron-ico.open {
    transform: rotate(180deg);
  }

  .ghost-master-switch {
    display: inline-flex;
    align-items: center;
    cursor: pointer;
  }

  .ghost-subhead,
  .shield-subhead,
  .sec-divider-head {
    padding: 6px 10px 3px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
    letter-spacing: 0.02em;
  }

  .sec-divider-head {
    padding-top: 8px;
  }

  .scope-bar-row {
    display: flex;
    align-items: center;
    padding: 6px 10px;
  }

  .scope-bar {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px;
    border-radius: 12px;
    border: 1px solid rgb(255 255 255 / 10%);
    background: rgb(0 0 0 / 18%);
  }

  .scope-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    cursor: pointer;
    transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .scope-tab:hover {
    color: var(--text);
    background: rgb(255 255 255 / 6%);
  }

  .scope-tab.on {
    color: var(--text);
    border-color: color-mix(in srgb, var(--accent) 44%, rgb(255 255 255 / 14%));
    background: color-mix(in srgb, var(--accent) 20%, rgb(255 255 255 / 8%));
  }

  .scope-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    background: color-mix(in srgb, var(--accent) 24%, transparent);
    color: var(--accent);
  }

  .scope-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    flex: none;
  }

  .scope-body {
    padding: 8px 10px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .sec-embedded-form {
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  .sec-embedded-form > * + * {
    border-top: 1px solid rgb(255 255 255 / 8%);
  }

  :global(:root[data-theme="light"]) .smooth-collapse-inner > * + *,
  :global(:root[data-theme="light"]) .sec-embedded-form > * + * {
    border-top-color: rgb(15 23 42 / 8%);
  }

  :global(:root[data-theme="light"]) .scope-bar {
    background: rgb(15 23 42 / 5%);
    border-color: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .scope-tab:hover {
    background: rgb(15 23 42 / 6%);
  }

  :global(:root[data-theme="light"]) .scope-tab.on {
    background: rgb(255 255 255 / 92%);
    border-color: color-mix(in srgb, var(--accent) 45%, rgb(15 23 42 / 14%));
  }

  .ghost-warn {
    margin: 0;
    padding: 6px 10px 8px;
  }

  .rail-hold-hint {
    margin-top: auto;
    padding: 8px 10px 4px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.25;
    color: var(--text-dim);
    opacity: 0.74;
  }

  .settings-hub :global([data-has-hold-desc="true"]) {
    position: relative;
  }

  .settings-hub :global([data-has-hold-desc="true"] .pref-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .action-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .tr-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .sec-title::after) {
    content: "?";
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin-left: 6px;
    border-radius: 50%;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--text-dim) 10%, transparent);
    color: var(--text-dim);
    font-size: 9.5px;
    font-weight: 700;
    line-height: 1;
    vertical-align: 1px;
    opacity: 0.72;
    transition: opacity 140ms ease, color 140ms ease, border-color 140ms ease, background 140ms ease;
  }

  .settings-hub :global([data-has-hold-desc="true"]:hover .pref-title::after),
  .settings-hub :global([data-has-hold-desc="true"]:hover .action-title::after),
  .settings-hub :global([data-has-hold-desc="true"]:hover .tr-title::after),
  .settings-hub :global([data-has-hold-desc="true"]:hover .sec-title::after),
  .settings-hub :global([data-has-hold-desc="true"][data-holding="true"] .pref-title::after),
  .settings-hub :global([data-has-hold-desc="true"][data-holding="true"] .action-title::after),
  .settings-hub :global([data-has-hold-desc="true"][data-holding="true"] .tr-title::after),
  .settings-hub :global([data-has-hold-desc="true"][data-holding="true"] .sec-title::after) {
    border-color: color-mix(in srgb, var(--accent) 46%, transparent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    opacity: 1;
  }

  .settings-hub :global([data-has-hold-desc="true"]::after) {
    content: "";
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 1px;
    height: 2px;
    border-radius: 999px;
    background: linear-gradient(90deg, var(--accent), color-mix(in srgb, var(--accent) 55%, #a78bfa));
    transform-origin: left center;
    transform: scaleX(0);
    opacity: 0;
    pointer-events: none;
  }

  .settings-hub :global([data-has-hold-desc="true"][data-holding="true"]::after) {
    opacity: 0.92;
    transform: scaleX(1);
    transition: transform 510ms linear, opacity 100ms ease;
  }

  .hold-desc-popover {
    position: fixed;
    z-index: var(--z-menu, 70);
    isolation: isolate;
    max-width: min(340px, calc(100vw - 24px));
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 10px 12px;
    border-radius: var(--radius-md, 14px);
    color: var(--text);
    box-shadow:
      var(--glass-shadow),
      inset 0 1px 0 rgb(255 255 255 / 16%);
    animation: settings-hub-in 160ms var(--ease-out-expo) both;
  }

  .hold-desc-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .hold-desc-title {
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.3;
  }

  .hold-desc-close {
    width: 26px;
    height: 26px;
    padding: 0;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid rgb(255 255 255 / 14%);
    border-radius: 999px;
    background: rgb(255 255 255 / 8%);
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    cursor: pointer;
  }

  .hold-desc-close:hover {
    background: rgb(255 255 255 / 16%);
    color: var(--text);
  }

  .hold-desc-body {
    margin: 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.38;
  }

  :global(:root[data-theme="light"]) .ghost-status-pill {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .ghost-chevron-btn,
  :global(:root[data-theme="light"]) .hold-desc-close {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .ghost-chevron-btn:hover,
  :global(:root[data-theme="light"]) .hold-desc-close:hover {
    background: rgb(15 23 42 / 12%);
  }

  @media (max-width: 740px) {
    .rail-hold-hint {
      display: none;
    }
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
      padding: 8px 12px;
      scrollbar-width: none;
    }

    .hub-rail::-webkit-scrollbar {
      display: none;
    }

    .rail-tab {
      width: auto;
      flex-shrink: 0;
      white-space: nowrap;
      padding: 8px 12px;
    }

    .hub-stage {
      padding: 10px 12px 12px;
    }

    .icon-pack-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .layout-picker,
    .tier-list,
    .action-grid {
      grid-template-columns: 1fr;
    }

    :global(:root[data-theme="light"]) .hub-rail {
      border-bottom-color: rgb(15 23 42 / 9%);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .settings-hub,
    .custom-palette-bar,
    .stage-panel,
    .hold-desc-popover,
    .preview-atm-fade {
      animation: none !important;
    }

    .smooth-collapse,
    .ghost-chevron-ico,
    .preview-stage,
    .settings-hub :global([data-has-hold-desc="true"][data-holding="true"]::after) {
      transition: none !important;
    }
  }
</style>
