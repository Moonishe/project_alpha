<script module lang="ts">
  export { DEVICE_PRESETS, type SettingsTab } from "./devicePresets";
</script>

<script lang="ts">
  import { rangeFill } from "./rangeFill";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import Avatar from "./Avatar.svelte";
  import { screenMask } from "./streamer";
  const mask = screenMask();
  const masked = $derived(mask.enabled());

  import HoldDescriptionPopover from "./HoldDescriptionPopover.svelte";
  import GlassColorPicker from "./GlassColorPicker.svelte";
  import SettingsAccordionCard from "./SettingsAccordionCard.svelte";
  import CommandsCatalogEditor from "./commandsCatalog/CommandsCatalogEditor.svelte";
  import CommandsTrainer from "./commandsCatalog/CommandsTrainer.svelte";
  import type { Overrides, Context, Trigger } from "./commandsCatalog";
  import TelegramAppearance from "./TelegramAppearance.svelte";
  import WallpaperPattern from "./WallpaperPattern.svelte";
  import StorageRing from "./StorageRing.svelte";
  import type { CacheBreakdown, CacheCategory } from "./ipc";
  import { autoArchiveSummaryText, parseFloodWaitSec, type AutoArchiveResult } from "./autoArchiver";
  import Icon, { type IconName } from "./Icon.svelte";
  import Logo from "./Logo.svelte";
  import PasswordEyeIcon from "./PasswordEyeIcon.svelte";
  import { formatDisplayVersion, formatVersionBadge } from "./changelog";
  import { isUiMotionAllowed } from "./uiMotion";
  import { updater } from "./updater.svelte";
  import { liquidGlass, createPillSpring, glassShine, squish } from "./liquidGlass";
  import { floatingWindow } from "./floatingWindow";
  import {
    holdDescription,
    holdDescriptionScope,
    type HoldDescriptionPayload,
  } from "./holdDescription";
  import { ICON_PACK_OPTIONS } from "./iconPacks";
  import {
  computeGlassSurfaceAlphas,
  deriveThemePartner,
  resolveAdaptiveGradientForGlass,
} from "./adaptiveGradient";
  import { desktopAppearance, isWindowsDesktop, normalizeHexAccent } from "./desktopAppearance";
  import { api, describeError, errorCode, forgetMediaUrls, formatFileSize, type AccountInfo, type AppSettings, type FilterBatchResponse, type FilterPresetPack, type Me, type SecurityStatus, type SessionDeviceInfo } from "./ipc";
  import {
    ALL_ACCOUNT_PRIVACY_LOCK_FIELDS,
    GHOST_TRIPLE_KEYS,
    GHOST_TRIPLE_META,
    PRIVACY_PRESET_DEFS,
    addBusyFields,
    buildExplicitTriplePatch,
    buildGlobalPresetPatch,
    buildPresetPatch,
    computeGhostModeState,
    computePrivacyPresetId,
    diffPrivacyPreset,
    formatMaskedAccountLabel,
    getPresetDef,
    ghostTargetKey,
    isAnyFieldBusy,
    isFieldBusy,
    isValidPrivacySlot,
    presetOwnedFields,
    presetSnapshotFromSettings,
    removeBusyFields,
    resolveGhostEditorTarget,
    type GhostBusyFieldMap,
    type GhostEditorTarget,
    type GhostTripleKey,
    type PrivacyPresetId,
    type PrivacyScope,
  } from "./ghostModeState";
  import NetworkSettingsSection from "./NetworkSettingsSection.svelte";
import { countIndexedSettingsSections, filterSettingsSections, indexSettingsSections, jumpToSettingsMatch, normalizeSettingsText, settingsSectionForMutation, settingsSectionsToIndexForTab, settingsSearchHint, settingsTabsToRender } from "./settingsSearch";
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
  import { AUDIO_CROSSFADE_OPTIONS, type AudioCrossfadeMs } from "./audioCrossfade";
  import {
    ATMOSPHERE_OPTIONS,
    CURRENCY_LENS_TARGETS,
    DOUBLE_TAP_INCOMING_OPTIONS,
    DOUBLE_TAP_OUTGOING_OPTIONS,
    ICON_GRADIENT_PRESETS,
    REACTIONS_TOTAL_MODES,
    type ReactionsTotalMode,
    applyTextSize,
    applyVisualSettings,
    bubblePctToPx,
    deriveCustomAccentTokens,
    exportSettingsJson,
    editGroqKey,
    groqKeyVaultState,
    retryGroqKeyVaultSave,
    getSettingsRevision,
    importSettingsJsonWithStatus,
    retrySettingsPersistence,
    type PersistStatus,
    type WallpaperImportOutcome,
    validateSettingsJson,
    SETTINGS_BACKUP_MAX_BYTES,
    BACKUP_SIZE_ERROR,
    listDensityPctToMetrics,
    listDensityToPct,
    normalizeHexColor,
    resolveDefaultIconGradient,
    ROUND_VIDEO_SIZES,
    type RoundVideoSize,
    pctToBubbleRadius,
    pctToListDensity,
    pctToTextSize,
    MIN_TEXT_SCALE_PCT,
    MAX_TEXT_SCALE_PCT,
    normalizeTextScalePct,
    saveSettings,
    saveSettingsOnly,
    flushSettings,
    settingsStorage,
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
    type NeuralScrambleScript,
    type OverscrollPreset,
    type QuickContextActionId,
    type UndoSendMode,
    type WallpaperImport,
    DOUBLE_RMB_ACTIONS,
    QUICK_CONTEXT_ACTION_IDS,
  } from "./settings.svelte";
  import { THEME_LABEL, systemTheme, type Theme } from "./theme";
  import ThemeGlyph from "./ThemeGlyph.svelte";
  import TrayIconPreview from "./TrayIconPreview.svelte";
  import { NOTIFY_SOUND_PRESETS, playCustomNotifySound, type NotifySoundPreset } from "./notifySound";
  import {
    applySettingsPresetWithStatus,
    buildSavedMessagesBackupPayload,
    deleteSettingsPreset,
    formatBackupDate,
    listSettingsPresets,
    LEGACY_SAVED_PRESET_TAG,
    previewSettingsChanges,
    savedSearchCooldownUntil,
    rememberSavedSearchCooldown,
    subscribeSavedSearchCooldown,
    SAVED_PRESET_TAG,
    SAVED_SEARCH_MAX_PAGES,
    SAVED_SEARCH_PAGE_CAP,
    saveSettingsPreset,
    selectLatestBackupCandidate,
    type SavedMessagesBackupCandidate,
    type SettingsPreset,
  } from "./settingsPresets";


  import { DEVICE_PRESETS, type SettingsTab } from "./devicePresets";

  export type SettingKey =
    | "ghostRead"
    | "ghostTyping"
    | "ghostOnline"
    | "markReadAfterSend"
    | "streamerMode"
    | "ghostReadOnReply"
    | "ghostReadOnReact"
    | "ghostReadOnVoice"
    | "ghostStories"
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
    | "autoMuteNewChats"
    | "shredBeforeDelete"
    | "translationKeepMarkdown"
    | "disableLinkPreviews"
    | "askBeforeSendingSticker"
    | "askBeforeSendingGif"
    | "voiceNoiseSuppression"
    | "voiceEchoCancellation"
    | "voiceAutoGain";

  let regexPacks = $state<FilterPresetPack[]>([]);
  let regexPacksLoaded = $state(false);
  let regexPacksLoading = $state(false);
  let regexPacksError = $state(false);
  let regexCustomText = $state((prefs.adRegexCustom ?? []).join("\n"));
  let regexProbeText = $state("");
  let regexProbeResult = $state<FilterBatchResponse | null>(null);
  let regexProbeBusy = $state(false);
  let syncingDwmAccent = $state(false);

  let regexCustomTimer: ReturnType<typeof setTimeout> | null = null;
  const regexOversizedCount = $derived(
    regexCustomText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 512).length,
  );

  async function ensureRegexPacks() {
    if (regexPacksLoaded || regexPacksLoading) return;
    regexPacksLoading = true;
    regexPacksError = false;
    try {
      const packs = await api.filterPresetPacks();
      if (!modalAlive) return;
      if (!Array.isArray(packs)) {
        regexPacksError = true;
        return;
      }
      regexPacks = packs;
      regexPacksLoaded = true;
    } catch {
      if (modalAlive) regexPacksError = true;
    } finally {
      if (modalAlive) regexPacksLoading = false;
    }
  }

  function invalidateRegexProbe() {
    regexProbeGen += 1;
    regexProbeBusy = false;
    regexProbeResult = null;
  }

  function toggleRegexPreset(packId: string, enabled: boolean) {
    const set = new Set(prefs.adRegexPresets ?? []);
    if (enabled) set.add(packId);
    else set.delete(packId);
    prefs.adRegexPresets = Array.from(set);
    invalidateRegexProbe();
    saveSettings();
  }

  function commitRegexCustom() {
    if (regexCustomTimer !== null) {
      clearTimeout(regexCustomTimer);
      regexCustomTimer = null;
    }
    prefs.adRegexCustom = regexCustomText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, 128);
    saveSettings();
  }

  function scheduleRegexCustomCommit() {
    invalidateRegexProbe();
    if (regexCustomTimer !== null) clearTimeout(regexCustomTimer);
    regexCustomTimer = setTimeout(() => {
      regexCustomTimer = null;
      commitRegexCustom();
    }, 300);
  }

  let regexProbeGen = 0;

  async function runRegexProbe() {
    if (regexProbeBusy) return;
    commitRegexCustom();
    const gen = ++regexProbeGen;
    if (!regexProbeText.trim()) {
      regexProbeResult = null;
      regexProbeBusy = false;
      return;
    }
    regexProbeBusy = true;
    try {
      const next = await api.filterMatchBatch(
        prefs.adRegexPresets ?? [],
        prefs.adRegexCustom ?? [],
        [regexProbeText],
      );
      if (gen !== regexProbeGen) return;
      if (!next || !Array.isArray(next.matches) || !Array.isArray(next.errors)) {
        throw new Error("Не удалось проверить правила");
      }
      regexProbeResult = next;
    } catch (err) {
      if (gen === regexProbeGen) {
        showToast(err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      if (gen === regexProbeGen) regexProbeBusy = false;
    }
  }

  let systemAccentGen = 0;

  async function toggleSystemAccentSync(enabled: boolean) {
    const gen = ++systemAccentGen;
    prefs.systemAccentSync = enabled;
    saveSettings();
    if (!enabled) {
      syncingDwmAccent = false;
      return;
    }
    syncingDwmAccent = true;
    try {
      const raw = await api.getSystemAccent();
      if (!modalAlive || gen !== systemAccentGen || !prefs.systemAccentSync) return;
      const hex = raw ? normalizeHexAccent(raw) : null;
      if (hex) {
        setCustomAccentColor(hex, true, true);
        showToast(`Системный акцент Windows: ${hex}`);
      } else {
        showToast("Не удалось прочитать системный акцент Windows");
      }
    } catch {
      if (modalAlive && gen === systemAccentGen && prefs.systemAccentSync) {
        showToast("Системный акцент недоступен");
      }
    } finally {
      if (gen === systemAccentGen) syncingDwmAccent = false;
    }
  }

  type ToggleKey = {
    [K in keyof typeof prefs]-?: (typeof prefs)[K] extends boolean ? K : never;
  }[keyof typeof prefs];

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

  type CatTone = "blue" | "indigo" | "violet" | "cyan" | "emerald" | "amber" | "rose" | "slate";
  const TABS: {
    id: SettingsTab;
    label: string;
    heroTitle: string;
    subtitle: string;
    icon: IconName;
    tone: CatTone;
  }[] = [
    { id: "privacy", label: "Приватность", heroTitle: "Приватность и защита", subtitle: "Невидимка, PIN-код, скрытие номера, очистка ссылок и фильтр рекламы", icon: "shield", tone: "indigo" },
    { id: "appearance", label: "Оформление", heroTitle: "Оформление", subtitle: "Тема, размер текста, стекло, иконки и анимации", icon: "palette", tone: "violet" },
    { id: "interface", label: "Интерфейс и папки", heroTitle: "Интерфейс и папки", subtitle: "Чаты, уведомления, сообщения, клавиши и жесты", icon: "layout", tone: "blue" },
    { id: "tools", label: "Инструменты", heroTitle: "Инструменты", subtitle: "Отправка, автоархив, перевод, голосовые, музыка и валюты", icon: "wrench", tone: "amber" },
    { id: "memory", label: "Память и сеть", heroTitle: "Память и сеть", subtitle: "Кэш, скорость загрузки, встроенный WS-обход, прокси и автозапуск", icon: "globe", tone: "cyan" },
    { id: "account", label: "Аккаунт и устройство", heroTitle: "Аккаунт и устройство", subtitle: "Профиль, ID аккаунта, резервная копия настроек и параметры устройства", icon: "user", tone: "emerald" },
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
    { id: "glacier", label: "Северный лёд", swatch: "#9bc8ff" },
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

  let undoTelegramAppearance = $state<(() => void) | null>(null);
  const sendModifier = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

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

  let pendingPrivacyPreset = $state<PrivacyPresetId | null>(null);
  let pendingPrivacyPresetScope = $state<PrivacyScope>("global");
  let pendingPrivacyPresetSlot = $state("");

  function requestPrivacyPreset(preset: PrivacyPresetId, scope: PrivacyScope = ghostScope) {
    if (!privacy) return;
    const targetSlot = scope === "account" ? (selectedPrivacySlot || accountSlot || "") : "";
    const lockKey = scope === "account" ? targetSlot : "global";
    const fields = presetOwnedFields(preset, scope);
    if (scope === "account" && !isValidPrivacySlot(targetSlot)) return;
    if (
      isAnyFieldBusy(privacyBusyFields, lockKey, fields) ||
      (scope === "account" && (privacyBusyBySlot[targetSlot] ?? 0) > 0)
    ) {
      return;
    }
    const snap = presetSnapshotFromSettings(privacy, targetSlot || null, scope);
    const diff = diffPrivacyPreset(snap, preset, scope);
    if (diff.length === 0) {
      pendingPrivacyPreset = null;
      return;
    }
    if (
      pendingPrivacyPreset === preset &&
      pendingPrivacyPresetScope === scope &&
      pendingPrivacyPresetSlot === targetSlot
    ) {
      pendingPrivacyPreset = null;
      return;
    }
    pendingPrivacyPreset = preset;
    pendingPrivacyPresetScope = scope;
    pendingPrivacyPresetSlot = targetSlot;
    ghostActionError = null;
    ghostActionNotice = null;
  }

  async function confirmPrivacyPreset() {
    if (!pendingPrivacyPreset || !privacy) return;
    const chosen = pendingPrivacyPreset;
    const scope = pendingPrivacyPresetScope;
    const slotAtConfirm = pendingPrivacyPresetSlot;
    const lockKey = scope === "account" ? slotAtConfirm : "global";
    const lockFields = scope === "account"
      ? ALL_ACCOUNT_PRIVACY_LOCK_FIELDS
      : presetOwnedFields(chosen, scope);
    if (isAnyFieldBusy(privacyBusyFields, lockKey, lockFields) || (scope === "account" && (privacyBusyBySlot[slotAtConfirm] ?? 0) > 0)) {
      return;
    }
    const def = getPresetDef(chosen);
    pendingPrivacyPreset = null;
    if (scope === "account" && slotAtConfirm !== (selectedPrivacySlot || accountSlot || "")) {
      return;
    }
    await applyPrivacyPreset(chosen, scope, def.label, slotAtConfirm);
  }

  async function applyPrivacyPreset(
    preset: PrivacyPresetId,
    scope: PrivacyScope,
    label: string,
    targetSlotArg = "",
  ) {
    if (!privacy) return;
    const isAccountScope = scope === "account";
    const reqSlot = isAccountScope ? (targetSlotArg || selectedPrivacySlot || accountSlot || "") : "";
    const lockKey = isAccountScope ? reqSlot : "global";
    const lockedFields = presetOwnedFields(preset, scope);
    if (isAccountScope && !isValidPrivacySlot(reqSlot)) return;
    if (
      isAnyFieldBusy(privacyBusyFields, lockKey, lockedFields) ||
      (isAccountScope && (privacyBusyBySlot[reqSlot] ?? 0) > 0)
    ) {
      return;
    }

    const sessionId = privacySessionId;
    const reqSeq = (privacyReqSeqByTarget[lockKey] ?? 0) + 1;
    privacyReqSeqByTarget[lockKey] = reqSeq;
    const editorGen = ghostEditorGen;
    addTargetFieldsBusy(lockKey, lockedFields);
    if (!isAccountScope) ghostActionBusy = true;
    ghostActionError = null;
    ghostActionNotice = null;
    setPrivacyOpen("ghost", true);

    const isStillVisible = () =>
      sessionId === privacySessionId &&
      editorGen === ghostEditorGen &&
      (isAccountScope
        ? ghostScope === "account" && (selectedPrivacySlot || accountSlot || "") === reqSlot
        : ghostScope === "global");

    try {
      if (isAccountScope) {
        // Atomic Rust patch: modifies ONLY preset-owned fields.
        // Concurrent markReadAfterSend / spoilerChatIds survive intact.
        const patch = buildPresetPatch(preset);
        const updated = await api.patchAccountPrivacy(reqSlot, patch);
        // Gap #3 & G4: ALWAYS deliver confirmed snapshot even if modal closed/unmounted mid-flight.
        onprivacyUpdated?.(updated);
        if (!isStillVisible() || reqSeq !== privacyReqSeqByTarget[lockKey]) return;
        const confirmedSnap = presetSnapshotFromSettings(updated, reqSlot, "account");
        const confirmedMatch = computePrivacyPresetId(confirmedSnap, "account");
        if (confirmedMatch === preset) {
          // Gap #1: store structured notice state so streamer-mode masking updates reactively.
          ghostActionNotice = {
            kind: "preset_applied",
            presetLabel: label,
            scope: "account",
            slot: reqSlot,
          };
        } else {
          ghostActionError = `Не удалось подтвердить набор «${label}». Показаны фактические значения.`;
        }
        return;
      }

      // G1: Global preset uses atomic Rust `patch_global_privacy` (1 lock, 1 revision).
      const globalPatch = buildGlobalPresetPatch(preset);
      const updated = await api.patchGlobalPrivacy(globalPatch);
      // Gap #3 & G4: ALWAYS deliver confirmed snapshot even if modal closed/unmounted mid-flight.
      onprivacyUpdated?.(updated);
      if (!isStillVisible() || reqSeq !== privacyReqSeqByTarget[lockKey]) return;
      const confirmedSnap = presetSnapshotFromSettings(updated, null, "global");
      const confirmedMatch = computePrivacyPresetId(confirmedSnap, "global");
      if (confirmedMatch === preset) {
        ghostActionNotice = {
          kind: "preset_applied",
          presetLabel: label,
          scope: "global",
          slot: "",
        };
      } else {
        ghostActionError = `Не удалось подтвердить набор «${label}». Показаны фактические значения.`;
      }
    } catch (err) {
      const fresh = await api.getSettings().catch(() => null);
      if (fresh) {
        onprivacyUpdated?.(fresh);
      }
      if (!isStillVisible() || reqSeq !== privacyReqSeqByTarget[lockKey]) return;
      const msg = describeError(err);
      ghostActionError = `Не удалось применить набор «${label}»: ${msg}`;
      showToast(msg, "error");
    } finally {
      // G1: request's OWN finally ALWAYS clears its own locks even after tab/slot/modal switch.
      removeTargetFieldsBusy(lockKey, lockedFields);
      if (!isAccountScope) {
        ghostActionBusy = isAnyFieldBusy(privacyBusyFields, "global", [
          ...GHOST_TRIPLE_KEYS,
          "saveDeleted",
          "saveTtl",
          "cacheRemovedChats",
          "shredBeforeDelete",
        ]);
      }
    }
  }

  const ACCORDION_STORAGE_KEY = "pa.settings.sections.v1";
  // One ordered directory for navigation, search ownership and fold-all.
  const TAB_SECTIONS: Record<SettingsTab, Record<string, string>> = {
    privacy: { ghost: "Ghost Mode", retention: "Сохранение и удаление", access: "PIN и блокировка", protection: "Защита" },
    appearance: {
      "appearance-text": "Тема и размер текста",
      "appearance-glass": "Стекло и палитра",
      "appearance-icons": "Иконки и пузыри",
      "appearance-motion": "Нажатия и анимации",
      "appearance-typing": "Анимация тайпинга",
    },
    interface: {
      "interface-folders": "Папки и список диалогов",
      "interface-notifications": "Уведомления и звуки",
      "interface-chat": "Окно чата",
      "interface-messages": "Сообщения и антиспам",
      "interface-rounds": "Видеокружки и выбор медиа",
      "interface-context": "Контекстное меню",
      "interface-gestures": "Ввод, клавиши и жесты",
    },
    tools: {
      "tools-sending": "Отправка и автоархив",
      "tools-translation": "Переводчик",
      "tools-media": "Голосовые и музыка",
      "tools-content": "Валюты и ссылки",
      "tools-channels": "Локальные каналы",
      "tools-utils": "Утилиты и плагины",
      "tools-advanced": "Дополнительные функции",
    },
    memory: {
      "memory-storage": "Загрузка и память",
      "memory-network": "Сеть и прокси",
      "memory-launch": "Запуск и окно",
      "memory-media": "Качество фото",
    },
    account: { "account-device": "Подмена устройства", "account-backup": "Резервная копия и пресеты" },
  };

  function loadSessionSectionOpen(): Record<string, boolean> {
    const base: Record<string, boolean> = {};
    const defaults = new Set(["appearance-glass", "interface-folders", "tools-sending", "memory-storage"]);
    for (const { id } of TABS) {
      if (id === "privacy") continue;
      for (const key of Object.keys(TAB_SECTIONS[id])) base[key] = defaults.has(key);
    }
    try {
      const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem(ACCORDION_STORAGE_KEY) : null;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        for (const key of Object.keys(base)) {
          if (typeof parsed[key] === "boolean") base[key] = parsed[key];
        }
      }
    } catch {
      /* ignore sessionStorage access issues */
    }
    return base;
  }

  let sectionOpen = $state<Record<string, boolean>>(loadSessionSectionOpen());

  function persistSessionSectionOpen() {
    try {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.setItem(ACCORDION_STORAGE_KEY, JSON.stringify(sectionOpen));
      }
    } catch {
      /* ignore */
    }
  }

  function isSectionOpen(key: string): boolean {
    if (normalizedQuery) return Boolean(searchOpenKeys[key]);
    return Boolean(sectionOpen[key]);
  }

  function toggleSection(key: string) {
    if (normalizedQuery) {
      searchOpenKeys = { ...searchOpenKeys, [key]: !searchOpenKeys[key] };
      return;
    }
    sectionOpen[key] = !sectionOpen[key];
    persistSessionSectionOpen();
  }

  const activeTabAnyOpen = $derived.by(() => {
    const keys = Object.keys(TAB_SECTIONS[activeTab]);
    if (activeTab === "privacy") {
      return privacyOpen.ghost || privacyOpen.retention || privacyOpen.access || privacyOpen.protection;
    }
    return keys.some((k) => Boolean(sectionOpen[k]));
  });

  // A direct jump needs the final panel height before scrollIntoView measures
  // the scroll range, especially when opening the very last group.
  let jumpingToSection = $state(false);

  async function jumpToSection(key: string) {
    const tab = activeTab;
    if (isSearching || !Object.hasOwn(TAB_SECTIONS[tab], key)) return;
    jumpingToSection = true;
    if (tab === "privacy") setPrivacyOpen(key as keyof typeof privacyOpen, true);
    else if (!isSectionOpen(key)) toggleSection(key);
    await tick();
    jumpingToSection = false;
    if (activeTab !== tab || isSearching) return;
    const section = hubStageEl?.querySelector('[data-search-key="' + key + '"]')?.closest(".stage-section");
    const trigger = section?.querySelector<HTMLElement>(".acc-trigger, [aria-expanded]");
    trigger?.focus({ preventScroll: true });
    section?.scrollIntoView?.({ block: "start", inline: "nearest" });
  }

  async function jumpToExif() {
    jumpingToSection = true;
    selectTab("privacy");
    setPrivacyOpen("protection", true);
    await tick();
    jumpingToSection = false;
    const row = hubStageEl?.querySelector<HTMLElement>("#settings-exif");
    row?.querySelector("input")?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }

  function toggleAllSectionsInActiveTab() {
    const expand = !activeTabAnyOpen;
    if (activeTab === "privacy") {
      privacyOpen.ghost = expand;
      privacyOpen.retention = expand;
      privacyOpen.access = expand;
      privacyOpen.protection = expand;
      return;
    }
    for (const k of Object.keys(TAB_SECTIONS[activeTab])) {
      sectionOpen[k] = expand;
    }
    persistSessionSectionOpen();
  }
  let prevStageBg = $state("");
  let previewAtmSeq = $state(0);
  let previewAtmTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPreviewSig = "";
  let cachedStageBg = "";

  function readStageBg(): string {
    if (!stageEl || typeof getComputedStyle !== "function") return "";
    const cs = getComputedStyle(stageEl);
    const bg = cs.backgroundImage && cs.backgroundImage !== "none" ? cs.backgroundImage : cs.backgroundColor;
    return bg && bg !== "none" ? bg : "";
  }

  function triggerStageCrossfade(fromBg: string) {
    if (!fromBg) return;
    prevStageBg = fromBg;
    previewAtmSeq += 1;
    if (previewAtmTimer !== null) clearTimeout(previewAtmTimer);
    previewAtmTimer = setTimeout(() => {
      previewAtmTimer = null;
      prevStageBg = "";
    }, 500);
  }

  let lastPreviewTheme: Theme | "" = "";

  $effect(() => {
    const el = stageEl;
    const sig = `${theme}|${prefs.atmosphere}|${prefs.accentPalette}|${prefs.systemAccentSync ? "dwm" : "pal"}`;
    if (!el) {
      cachedStageBg = "";
      return;
    }
    if (!lastPreviewSig) {
      lastPreviewSig = sig;
      lastPreviewTheme = theme;
      cachedStageBg = readStageBg();
      return;
    }
    if (sig !== lastPreviewSig) {
      const themeChanged = lastPreviewTheme !== "" && lastPreviewTheme !== theme;
      lastPreviewSig = sig;
      lastPreviewTheme = theme;
      if (themeChanged) {
        if (previewAtmTimer !== null) {
          clearTimeout(previewAtmTimer);
          previewAtmTimer = null;
        }
        prevStageBg = "";
      } else if (cachedStageBg) {
        triggerStageCrossfade(cachedStageBg);
      }
      void tick().then(() => {
        if (modalAlive && stageEl) {
          cachedStageBg = readStageBg();
        }
      });
    } else if (!cachedStageBg) {
      cachedStageBg = readStageBg();
    }
  });

  function selectAtmosphere(atmId: Atmosphere) {
    if (prefs.atmosphere === atmId) return;
    const beforeBg = readStageBg();
    if (beforeBg) cachedStageBg = beforeBg;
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
    onreplayWelcome,
    onopenwhatsnew,
    privacy,
    autostart,
    autostartBusy = false,
    cacheBytes = $bindable(),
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
    onresetwidth,
    oncheckSessionDevice,
    scamRegistryCount,
    securityStatus = null,
    onimportScamRegistry,
    onclearScamRegistry,
    onprivacyUpdated,
    onsecurityUpdated,
    commandOverrides = {},
    commandContext = "navigation",
    commandCapabilities = {},
    onCommandOverridesChange,
    oncommandsChanged,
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
    onreplayWelcome?: () => void;
    onopenwhatsnew?: () => void;
    privacy: AppSettings | null;
    autostart: boolean;
    autostartBusy?: boolean;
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
    ontoggleSetting: (key: SettingKey, value: boolean, event?: Event) => void | Promise<boolean | undefined>;
    onsetDownloadBoost?: (level: number) => void;
    onsetCaptureProtection?: (mode: 0 | 1 | 2) => void;
    ontoggleAutostart: (target: boolean) => void;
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
    onrunautoarchive?: () => Promise<AutoArchiveResult>;
    onrefreshDialogs: () => void;
    onresetwidth?: () => void;
    oncheckSessionDevice?: () => Promise<SessionDeviceInfo>;
    scamRegistryCount?: number;
    securityStatus?: SecurityStatus | null;
    onimportScamRegistry?: (jsonText: string) => Promise<void>;
    onclearScamRegistry?: () => Promise<void>;
    onpasscodeChanged?: (state: PasscodeState) => void;
    onprivacyUpdated?: (next: AppSettings) => void;
    onsecurityUpdated?: (status: SecurityStatus, meta?: { wipedSlots?: string[] }) => void;
    commandOverrides?: Overrides;
    commandContext?: Context;
    commandCapabilities?: Readonly<Record<string, boolean>>;
    onCommandOverridesChange?: (next: Overrides) => void | Promise<void>;
    oncommandsChanged?: (next: Overrides) => void | Promise<void>;
    onclose: () => void;
  } = $props();

  let passcodeState = $state<PasscodeState>(getPasscodeState());
  let pinDraft = $state("");
  let panicDraft = $state("");
  let passcodeBusy = $state(false);
  let confirmDisablePasscode = $state(false);
  let ghostScope = $state<PrivacyScope>("global");
  let ghostScopeMode = $state<"loading" | "auto" | "manual">("loading");
  let selectedPrivacySlot = $state("");
  let privacyBusyBySlot = $state<Record<string, number>>({});
  let privacyBusyFields = $state<GhostBusyFieldMap>({});
  let privacyReqSeqByTarget: Record<string, number> = {};
  let privacySessionId = 0;
  const DOUBLE_RMB_COMMAND_IDS = ["reply", "copy", "forward", "pin", "delete", "select"] as const;
  function setDoubleRmbAction(action: DoubleRmbAction): void {
    prefs.doubleRmbAction = action;
    const next: Record<string, readonly Trigger[] | null> = { ...commandOverrides };
    for (const id of DOUBLE_RMB_COMMAND_IDS) {
      next[`message.${id}`] = action === id
        ? [{ kind: "mouse", button: 2, clicks: 2, alt: false, anyModifiers: true }]
        : null;
    }
    void (onCommandOverridesChange ?? oncommandsChanged)?.(next);
    saveSettings();
  }
  let ghostEditorGen = 0;
  let lastGhostInitSlot: string | null = null;
  let securitySubTab = $state<"passcode" | "hidden">("passcode");
  let ghostActionBusy = $state(false);
  type GhostActionNotice = {
    kind: "preset_applied";
    presetLabel: string;
    scope: PrivacyScope;
    slot: string;
  };
  let ghostActionError = $state<string | null>(null);
  let ghostActionNotice = $state<GhostActionNotice | null>(null);
  const ghostActionNoticeText = $derived.by(() => {
    const notice = ghostActionNotice;
    if (!notice) return null;
    if (notice.scope === "global") {
      return `Применён набор «${notice.presetLabel}» для настроек по умолчанию.`;
    }
    return `Применён набор «${notice.presetLabel}» для «${formatPrivacyRecipient(notice.slot, "account")}».`;
  });
  const ghostOverrideCount = $derived(Object.keys(privacy?.accountPrivacy ?? {}).length);
  const isStreamerMasked = $derived(Boolean(prefs.streamerMode || privacy?.streamerMode));

  const orderedMaskSlots = $derived.by(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (s: string) => {
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    };
    for (const acc of accounts) add(acc.slot);
    if (accountSlot) add(accountSlot);
    if (privacy?.accountPrivacy) {
      for (const s of Object.keys(privacy.accountPrivacy)) add(s);
    }
    return out;
  });

  function addTargetFieldsBusy(targetKey: string, fields: readonly string[]) {
    privacyBusyFields = addBusyFields(privacyBusyFields, targetKey, fields);
  }

  function removeTargetFieldsBusy(targetKey: string, fields: readonly string[]) {
    privacyBusyFields = removeBusyFields(privacyBusyFields, targetKey, fields);
  }

  function handleChildBusyFields(slot: string, fields: readonly string[], busy: boolean) {
    if (busy) addTargetFieldsBusy(slot, fields);
    else removeTargetFieldsBusy(slot, fields);
  }

  function setPrivacySlotBusy(slot: string, busy: boolean) {
    if (!slot) return;
    const next = { ...privacyBusyBySlot };
    const count = (next[slot] ?? 0) + (busy ? 1 : -1);
    if (count > 0) next[slot] = count;
    else delete next[slot];
    privacyBusyBySlot = next;
  }

  async function toggleGlobalSettingWithLock(
    key: SettingKey,
    value: boolean,
    event?: Event,
  ) {
    const el = event?.currentTarget instanceof HTMLInputElement ? event.currentTarget : null;
    if (isFieldBusy(privacyBusyFields, "global", key)) {
      if (el) el.checked = Boolean(privacy?.[key]);
      return;
    }
    addTargetFieldsBusy("global", [key]);
    try {
      await ontoggleSetting(key, value, event);
    } finally {
      removeTargetFieldsBusy("global", [key]);
      if (el) el.checked = Boolean(privacy?.[key]);
    }
  }

  function selectPrivacySlot(nextSlot: string) {
    if (nextSlot === selectedPrivacySlot) return;
    ghostScopeMode = "manual";
    selectedPrivacySlot = nextSlot;
    pendingPrivacyPreset = null;
    pendingPrivacyPresetSlot = "";
    ghostActionError = null;
    ghostActionNotice = null;
    ghostEditorGen += 1;
  }

  function chooseGhostScope(next: PrivacyScope) {
    ghostScopeMode = "manual";
    ghostScope = next;
    pendingPrivacyPreset = null;
    pendingPrivacyPresetSlot = "";
    ghostEditorGen += 1;
  }

  // G5: single shared masked-aware account label formatter (never leaks real name or slot/ID).
  function formatPrivacyRecipient(slot: string, scope: PrivacyScope): string {
    if (scope === "global") {
      return "По умолчанию (для всех аккаунтов без своего профиля)";
    }
    if (!slot) return "Неизвестный аккаунт";
    return formatMaskedAccountLabel(
      slot,
      accounts,
      isStreamerMasked,
      (raw) => sanitizeDisplayLabel(raw),
      orderedMaskSlots,
    );
  }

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

  async function removePinSettings() {
    if (passcodeBusy) return;
    passcodeBusy = true;
    try {
      const next = await clearPasscode();
      passcodeState = next;
      if (next.enabled) {
        showToast("Не удалось удалить код-пароль из хранилища", "error");
        return;
      }
      pinDraft = "";
      panicDraft = "";
      confirmDisablePasscode = false;
      onpasscodeChanged?.(next);
      showToast("Код-пароль отключён");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      passcodeBusy = false;
    }
  }

  async function removePanicCodeOnly() {
    if (passcodeBusy) return;
    passcodeBusy = true;
    try {
      const next = await clearPanicCode();
      passcodeState = next;
      if (next.hasPanicCode) {
        showToast("Не удалось сбросить код паники в хранилище", "error");
        return;
      }
      panicDraft = "";
      onpasscodeChanged?.(next);
      showToast("Код паники сброшен");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      passcodeBusy = false;
    }
  }

  let activeTab = $state<SettingsTab>(untrack(() => (mode === "saver" ? "memory" : (propInitialTab ?? "privacy"))));
  $effect(() => {
    if (mode !== "saver" && propInitialTab) {
      activeTab = propInitialTab;
    }
  });
  let tabDir = $state<1 | -1>(1);
  let enteringTab = $state(false);
  let tabSwitchSeq = 0;
  const draftOwner = $derived(`${accountSlot}:${me.id}`);
  const draftPanels = $state({ translation: false, network: false });
  function retainEditedPanel(event: Event) {
    const target = event.target instanceof Element
      ? event.target
      : event.target instanceof Node
        ? event.target.parentElement
        : null;
    const section = target?.closest<HTMLElement>(".stage-section");
    if (section) invalidateSettingsSearchSection(section);
    // Only keep the form component. Never copy unsaved credentials into a store.
    const key = target?.closest<HTMLElement>("[data-search-key]")?.dataset.searchKey;
    if (key === "tools-translation") draftPanels.translation = true;
    if (key === "memory-network") draftPanels.network = true;
  }
  let searchQuery = $state("");
  let searchInput = $state<HTMLInputElement>();
  function clearSearch() {
    searchQuery = "";
    searchInput?.focus();
  }
  const normalizedQuery = $derived(normalizeSettingsText(searchQuery));
  const isSearching = $derived(normalizedQuery.length > 0);
  let searchProbeTab = $state<SettingsTab | null>(null);
  let searchMatchedTabs = $state<SettingsTab[]>([]);
  let searchScanning = $state(false);
  let searchMutationRevision = $state(0);
  let searchGeneration = 0;
  // Searchable labels are stable for the account's lifetime. Keep one compact
  // text index per tab so subsequent queries only mount tabs with actual hits.
  let searchSectionIndex = new Map<SettingsTab, string[]>();
  let searchIndexedSectionOwners = new WeakMap<HTMLElement, SettingsTab>();
  function clearSettingsSearchIndex() {
    searchSectionIndex.clear();
    searchIndexedSectionOwners = new WeakMap();
  }
  function invalidateSettingsSearchSection(section: HTMLElement) {
    const owner = searchIndexedSectionOwners.get(section) ?? settingsTabForSection(section);
    if (owner) searchSectionIndex.delete(owner);
    else clearSettingsSearchIndex();
    // If an input changes while inactive tabs are still being probed, restart
    // the scan so its final result cannot be committed from a stale snapshot.
    if (normalizedQuery && searchScanning) searchMutationRevision += 1;
  }
  function settingsTabForSection(section: HTMLElement): SettingsTab | null {
    const keys = new Set([...section.querySelectorAll<HTMLElement>("[data-search-key]")]
      .map((element) => element.dataset.searchKey)
      .filter((key): key is string => Boolean(key)));
    return TABS.find(({ id }) => Object.keys(TAB_SECTIONS[id]).some((key) => keys.has(key)))?.id ?? null;
  }
  function cacheSettingsTabIndex(tab: SettingsTab, container: HTMLElement, sections: readonly HTMLElement[]) {
    const contained = sections.filter((section) => container.contains(section));
    const index = indexSettingsSections(container, contained);
    searchSectionIndex.set(tab, index);
    for (const section of contained) searchIndexedSectionOwners.set(section, tab);
    return index;
  }
  function settingsIndexedSectionOwner(section: HTMLElement, tab: SettingsTab): boolean {
    return searchIndexedSectionOwners.get(section) === tab || settingsTabForSection(section) === tab;
  }
  function invalidateSettingsSearchIndex(event: Event) {
    const target = event.target instanceof Element
      ? event.target
      : event.target instanceof Node
        ? event.target.parentElement
        : null;
    const section = target?.closest<HTMLElement>(".stage-section");
    if (section) invalidateSettingsSearchSection(section);
  }
  const mountedSearchTabs = $derived.by(() => {
    const retainedTabs: SettingsTab[] = [];
    if (draftPanels.translation) retainedTabs.push("tools");
    if (draftPanels.network) retainedTabs.push("memory");
    return settingsTabsToRender(activeTab, isSearching, searchProbeTab, searchMatchedTabs, retainedTabs);
  });
  function shouldRenderTab(tab: SettingsTab) {
    return mountedSearchTabs.includes(tab);
  }
  const activeTabMeta = $derived(TABS.find((t) => t.id === activeTab) ?? TABS[0]);
  const railDisplayName = $derived.by(() => {
    if (masked) return "Мой аккаунт";
    const clean = sanitizeDisplayLabel(me.name).trim();
    if (!clean || /^[?\uFFFD\u25A1\u25A0\s]+$/u.test(clean)) {
      return me.username ? `@${me.username}` : `ID ${me.id}`;
    }
    return clean;
  });
  const netQuickLabel = $derived(privacy?.tgWsProxyEnabled ? "WS-обход" : privacy?.proxyEnabled ? "Прокси" : "Напрямую");
  const iconPackQuickLabel = $derived(ICON_PACK_OPTIONS.find((option) => option.id === prefs.iconPack)?.label ?? "Стандартные");

  // Live compact summary pills shown on collapsed accordion headers
  const glassTierLabel = $derived(
    prefs.glassTier === "realistic" ? "Реалистичный" : prefs.glassTier === "natural" ? "Естественный" : "Мягкий",
  );
  const appearanceGlassPill = $derived(
    prefs.highQuality ? `${glassTierLabel} · ${prefs.glassTransparency}%` : "Эко-режим",
  );
  const appearanceIconsPill = $derived(
    `${iconPackQuickLabel} · ${bubblePctToPx(prefs.bubbleRadiusPct).outer}px`,
  );
  const pressStyleLabel = $derived(
    prefs.pressStyle === "jelly"
      ? "Желе"
      : prefs.pressStyle === "spring"
        ? "Пружина"
        : prefs.pressStyle === "off"
          ? "Выкл"
          : "Мягко",
  );

  const appearanceTypingPill = $derived(
    prefs.neuralTyping.enabled
      ? (NEURAL_PRESETS.find((p) => p.id === prefs.neuralTyping.preset)?.name ?? "Свой")
      : "Выкл",
  );
  const interfaceFoldersPill = $derived(
    `${prefs.folderPosition === "side" ? "Сбоку" : "Сверху"} · ${listDensityPctToMetrics(prefs.listDensityPct).rowHeight}px`,
  );
  const interfaceMessagesActiveCount = $derived(
    [
      prefs.antiSpamCollapse,
      prefs.smartFloodCollapse,
      prefs.inlineTextPreview,
      prefs.inlineMathEnabled,
      prefs.showForwardDate,
      prefs.showReadTimeUnderMessage,
      prefs.showForwardCount,
      prefs.showMentionAvatars,
      prefs.reactionsTotalMode !== "off",
      prefs.chatWeekdayMode !== "off",
    ].filter(Boolean).length,
  );
  const interfaceRoundsPill = $derived(
    [
      prefs.floatingRoundVideo ? "Плавающие" : null,
      prefs.roundClientBadge ? "Устройство" : null,
      prefs.roundClientDetails ? "Отчёт" : null,
    ]
      .filter(Boolean)
      .join(" · ") || "Базовые",
  );
  const toolsSendingPill = $derived(
    `${prefs.undoSendEnabled ? `Отмена ${prefs.undoSendSeconds}с` : "Отмена выкл"} · ${prefs.autoArchiveEnabled ? "Архив вкл" : "Архив выкл"}`,
  );
  const toolsTranslationPill = $derived(
    `${(privacy?.translationProvider || "google").toUpperCase()} · ${(privacy?.translationTargetLang || "ru").toUpperCase()}`,
  );
  const toolsMediaPill = $derived(
    [
      prefs.groqApiKey ? "Whisper" : null,
      prefs.muteSystemOnRecord ? "Запись без помех" : null,
      prefs.audioCrossfadeMs > 0 ? "Crossfade" : null,
    ]
      .filter(Boolean)
      .join(" · ") || "Выкл",
  );
  const memoryStoragePill = $derived(
    cacheBytes === null ? "Кэш …" : `Кэш: ${formatFileSize(cacheBytes)}`,
  );
  let storageBreakdown = $state<CacheBreakdown | null>(null);
  let storageBreakdownFailed = $state(false);
  let storageRequest = 0;
  $effect(() => {
    const slot = accountSlot;
    const visible = activeTab === "memory" || (!searchScanning && searchMatchedTabs.includes("memory")) || draftPanels.network;
    if (!visible || clearingMedia) return;
    let cancelled = false;
    const request = ++storageRequest;
    storageBreakdown = null;
    storageBreakdownFailed = false;
    api.cacheBreakdown(slot || undefined).then((value) => {
      if (!cancelled && request === storageRequest) storageBreakdown = value;
    }).catch(() => {
      if (!cancelled && request === storageRequest) storageBreakdownFailed = true;
    });
    return () => { cancelled = true; };
  });
  async function clearStorageCategories(categories: CacheCategory[]) {
    const slot = accountSlot;
    const request = ++storageRequest;
    const before = storageBreakdown;
    const fresh = await api.clearCacheCategories(categories, slot || undefined);
    forgetMediaUrls(slot || undefined);
    if (slot !== accountSlot || request !== storageRequest) return;
    storageBreakdown = fresh;
    storageBreakdownFailed = false;
    // The legacy row also includes shared picker thumbnails. Subtract only
    // the account bytes just removed so that its size remains consistent.
    if (before && cacheBytes !== null) {
      const beforeClearable = before.totalBytes - before.dbBytes - before.antiDeleteBytes;
      const afterClearable = fresh.totalBytes - fresh.dbBytes - fresh.antiDeleteBytes;
      cacheBytes = Math.max(0, cacheBytes - Math.max(0, beforeClearable - afterClearable));
    }
  }
  const memoryMediaPill = $derived(
    `${prefs.stripMediaMetadata ? "EXIF: очистка" : "EXIF: сохр."} · JPEG ${prefs.defaultJpegQuality}%`,
  );
  const accountDevicePill = $derived(
    DEVICE_PRESETS.find((p) => p.id === devicePreset)?.label ?? (deviceModelDraft.trim() || "Свой"),
  );

  function onVisualRadioKeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    const previous = event.key === "ArrowLeft" || event.key === "ArrowUp";
    const next = event.key === "ArrowRight" || event.key === "ArrowDown";
    if (!previous && !next && event.key !== "Home" && event.key !== "End") return;
    const current = event.currentTarget;
    if (!(current instanceof HTMLButtonElement) || current.disabled || current.closest("[inert]")) return;
    const group = current.closest('[role="radiogroup"]');
    if (!group) return;
    const options = [...group.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)')];
    const index = options.indexOf(current);
    if (index < 0) return;
    const dest = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1
      : (index + (previous ? -1 : 1) + options.length) % options.length;
    event.preventDefault();
    event.stopPropagation();
    options[dest].focus();
    if (dest !== index) options[dest].click();
  }

  function onNestedTabKeydown<T extends string>(
    event: KeyboardEvent,
    tabs: readonly T[],
    current: T,
    select: (next: T) => void,
    idPrefix: string,
  ) {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    const idx = tabs.indexOf(current);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = tabs.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    event.stopPropagation();
    const nextId = tabs[nextIdx];
    select(nextId);
    document.getElementById(`${idPrefix}-${nextId}`)?.focus();
  }

  function onTabKeydown(event: KeyboardEvent, current: SettingsTab) {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    const idx = TABS.findIndex((t) => t.id === current);
    if (idx === -1) return;
    const prevKey = compactLayout ? "ArrowLeft" : "ArrowUp";
    const nextKey = compactLayout ? "ArrowRight" : "ArrowDown";
    let nextIdx = -1;
    if (event.key === nextKey) nextIdx = (idx + 1) % TABS.length;
    else if (event.key === prevKey) nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = TABS.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    const nextId = TABS[nextIdx].id;
    selectTab(nextId);
    railEl?.querySelector<HTMLButtonElement>(`#settings-tab-${nextId}`)?.focus();
  }
  function readShowNotes(): boolean {
    if (typeof localStorage === "undefined") return true;
    try {
      const v = localStorage.getItem("project_alpha.settings.showNotes");
      if (v === null) return true;
      return v !== "0" && v !== "false";
    } catch {
      return true;
    }
  }
  let showNotes = $state(readShowNotes());
  let searchOpenKeys = $state<Record<string, boolean>>({});
  function toggleNotes() {
    showNotes = !showNotes;
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem("project_alpha.settings.showNotes", showNotes ? "1" : "0");
      } catch {}
    }
  }
  let hubStageEl = $state<HTMLDivElement>();
  let searchMatchCount = $state(0);
  let searchHint = $state("");

  async function jumpToMatch(backwards = false) {
    const container = hubStageEl;
    const q = normalizedQuery;
    if (!q || !container || !searchMatchCount || searchScanning) return;
    searchInput?.focus({ preventScroll: true });
    if (jumpToSettingsMatch(container, q, backwards)) return;
    // An explicit jump may reopen a match the user previously collapsed.
    const { count, open } = filterSettingsSections(container, q);
    searchMatchCount = count;
    searchOpenKeys = { ...searchOpenKeys, ...open };
    await tick();
    if (container === hubStageEl && q === normalizedQuery) jumpToSettingsMatch(container, q, backwards);
  }
  let showGroqKey = $state(false);
  let autoArchiveRunning = $state(false);
  let autoArchiveSeq = 0;
  let autoArchiveSummary = $state<string | null>(null);
  let checkingSessionDevice = $state(false);
  let sessionDeviceReport = $state<SessionDeviceInfo | null>(null);
  let sessionDeviceError = $state<string | null>(null);
  let sessionDeviceSeq = 0;

  $effect(() => {
    void accountSlot;
    void me.id;
    clearSettingsSearchIndex();
    searchMatchedTabs = [];
    searchProbeTab = null;
    draftPanels.translation = false;
    draftPanels.network = false;
    pendingPrivacyPreset = null;
    confirmDisablePasscode = false;
    sessionDeviceSeq += 1;
    autoArchiveSeq += 1;
    autoArchiveRunning = false;
    autoArchiveSummary = null;
    sessionDeviceReport = null;
    sessionDeviceError = null;
    checkingSessionDevice = false;
  });

  $effect(() => {
    const slotKey = accountSlot ?? "";
    if (slotKey !== lastGhostInitSlot) {
      lastGhostInitSlot = slotKey;
      selectedPrivacySlot = slotKey;
      ghostScopeMode = "loading";
      ghostEditorGen += 1;
      ghostActionError = null;
      ghostActionNotice = null;
      pendingPrivacyPreset = null;
      pendingPrivacyPresetSlot = "";
    }
  });

  // Bug #3: auto-select "account" vs "global" when `privacy` transitions from
  // null -> loaded for the same slot, unless the user manually picked a tab.
  $effect(() => {
    if (ghostScopeMode === "manual") return;
    if (!privacy) {
      ghostScopeMode = "loading";
      return;
    }
    const initTarget = accountSlot || "";
    const hasOverride =
      isValidPrivacySlot(initTarget) &&
      Boolean(
        privacy.accountPrivacy &&
          Object.prototype.hasOwnProperty.call(privacy.accountPrivacy, initTarget),
      );
    ghostScope = hasOverride ? "account" : "global";
    ghostScopeMode = "auto";
  });

  // Privacy sections are local to this dialog. Searching must not overwrite
  // their normal expansion or the stored state of the other tabs.
  // svelte-ignore state_referenced_locally
  const privacyOpen = $state({
    ghost: Boolean(
      privacy?.ghostRead ||
        privacy?.ghostTyping ||
        privacy?.ghostOnline ||
        (accountSlot && privacy?.accountPrivacy?.[accountSlot]),
    ),
    retention: false,
    access: false,
    protection: false,
    allowlist: false,
    adblock: false,
  });
  const expanded = $derived(isSearching ? {
    ghost: !!searchOpenKeys.ghost,
    retention: !!searchOpenKeys.retention,
    access: !!searchOpenKeys.access,
    protection: !!searchOpenKeys.protection,
    allowlist: !!searchOpenKeys.allowlist,
    adblock: !!searchOpenKeys.adblock,
  } : privacyOpen);

  // G3: Single authoritative write target derived from card expansion + tab + slots.
  const ghostTarget = $derived<GhostEditorTarget>(
    resolveGhostEditorTarget({
      privacy,
      cardExpanded: Boolean(expanded.ghost),
      ghostScope,
      activeSlot: accountSlot || null,
      selectedSlot: selectedPrivacySlot || null,
    }),
  );
  const ghostTargetLockKey = $derived(ghostTargetKey(ghostTarget));
  const activeEditorSlot = $derived(
    ghostTarget.kind === "account" ? ghostTarget.slot : "",
  );
  const ghostModeState = $derived.by(() => {
    if (ghostTarget.kind === "loading") {
      return computeGhostModeState(null, null, { theLookerEnabled: prefs.theLookerEnabled });
    }
    if (ghostTarget.kind === "invalid") {
      return computeGhostModeState(privacy, ghostTarget.slot, { theLookerEnabled: prefs.theLookerEnabled });
    }
    if (ghostTarget.kind === "global") {
      // Force global source even if activeSlot has an account override (G3 row 2).
      return computeGhostModeState(privacy, null, { theLookerEnabled: prefs.theLookerEnabled });
    }
    return computeGhostModeState(privacy, ghostTarget.slot, { theLookerEnabled: prefs.theLookerEnabled });
  });
  const ghostTargetScopeLine = $derived.by(() => {
    if (ghostTarget.kind === "loading") return "Загружаем настройки…";
    if (ghostTarget.kind === "invalid") return "Действие недоступно";
    if (ghostTarget.kind === "global") {
      const otherCount = Object.keys(privacy?.accountPrivacy ?? {}).length;
      const base = otherCount > 0
        ? `По умолчанию · у ${otherCount} аккаунтов свой профиль`
        : "По умолчанию (для всех аккаунтов без своего профиля)";
      return ghostModeState.globalFeatures.ghostStories
        ? `${base} · истории скрыты для всех аккаунтов`
        : base;
    }
    const label = formatPrivacyRecipient(ghostTarget.slot, "account");
    const kindNote = ghostTarget.hasOverride ? "Свой профиль" : "Наследует общие настройки";
    const storiesNote = ghostModeState.globalFeatures.ghostStories
      ? " · истории скрыты для всех аккаунтов"
      : "";
    return `${label} · ${kindNote}${storiesNote}`;
  });
  const ghostMasterBusy = $derived(
    ghostTargetLockKey !== null &&
      (isAnyFieldBusy(privacyBusyFields, ghostTargetLockKey, GHOST_TRIPLE_KEYS) ||
        (ghostTarget.kind === "account" && (privacyBusyBySlot[ghostTarget.slot] ?? 0) > 0)),
  );
  const currentAccountHasOverride = $derived(ghostModeState.hasOverride);
  const ghostMasterOn = $derived(ghostModeState.state === "on");
  const ghostMasterIndeterminate = $derived(ghostModeState.state === "partial");
  const activePresetScope = $derived<PrivacyScope>(ghostScope);
  const activePresetSlot = $derived(
    activePresetScope === "account" ? (selectedPrivacySlot || accountSlot || "") : "",
  );
  const presetSnapshot = $derived(
    presetSnapshotFromSettings(privacy, activePresetSlot || null, activePresetScope),
  );
  const activePresetId = $derived(computePrivacyPresetId(presetSnapshot, activePresetScope));
  const pendingPresetDiff = $derived(
    pendingPrivacyPreset
      ? diffPrivacyPreset(
          presetSnapshotFromSettings(privacy, pendingPrivacyPresetSlot || null, pendingPrivacyPresetScope),
          pendingPrivacyPreset,
          pendingPrivacyPresetScope,
        )
      : [],
  );
  const pendingPresetDef = $derived(
    pendingPrivacyPreset ? getPresetDef(pendingPrivacyPreset) : null,
  );
  const pendingPresetRecipientLabel = $derived(
    pendingPrivacyPreset
      ? formatPrivacyRecipient(pendingPrivacyPresetSlot, pendingPrivacyPresetScope)
      : "",
  );
  const presetsDisabled = $derived.by(() => {
    if (!privacy) return true;
    const lockKey = activePresetScope === "account" ? activePresetSlot : "global";
    if (activePresetScope === "account" && !isValidPrivacySlot(activePresetSlot)) return true;
    if (activePresetScope === "account" && (privacyBusyBySlot[activePresetSlot] ?? 0) > 0) return true;
    return isAnyFieldBusy(
      privacyBusyFields,
      lockKey,
      activePresetScope === "account"
        ? ALL_ACCOUNT_PRIVACY_LOCK_FIELDS
        : [
            ...GHOST_TRIPLE_KEYS,
            "saveDeleted",
            "saveTtl",
            "cacheRemovedChats",
            "shredBeforeDelete",
          ],
    );
  });
  let ghostMasterInputEl = $state<HTMLInputElement | null>(null);
  function syncGhostMasterDom() {
    if (!ghostMasterInputEl) return;
    ghostMasterInputEl.checked = ghostMasterOn;
    ghostMasterInputEl.indeterminate = ghostMasterIndeterminate;
  }
  $effect(() => {
    void ghostMasterOn;
    void ghostMasterIndeterminate;
    void ghostTargetLockKey;
    void ghostMasterInputEl;
    syncGhostMasterDom();
  });

  // Reset session scope when modal unmounts so reopening never keeps stale locks/tabs.
  onMount(() => {
    return () => {
      privacySessionId += 1;
    };
  });

  let scamBusy = $state(false);
  let scamStatus = $state<string | null>(null);
  let scamFileInput = $state<HTMLInputElement>();
  let heldDesc = $state<HoldDescriptionPayload | null>(null);
  let blockedModalOpen = $state(false);
  let currencyBusy = $state(false);

  function setPrivacyOpen(key: keyof typeof privacyOpen, open: boolean) {
    if (isSearching) searchOpenKeys[key] = open;
    else privacyOpen[key] = open;
    if (key === "access" && !open) {
      confirmDisablePasscode = false;
    }
  }

  function togglePrivacySection(key: keyof typeof privacyOpen) {
    setPrivacyOpen(key, !expanded[key]);
  }

  /**
   * Changes ONLY the Ghost Mode triple (`ghostRead`, `ghostTyping`, `ghostOnline`).
   * Never touches `markReadAfterSend`, retention (`saveDeleted`, `saveTtl`, `cacheRemovedChats`),
   * `spoilerChatIds`, `ghostStories`, `shredBeforeDelete`, or `theLookerEnabled`.
   */
  async function applyGhostTriple(targetEnabled: boolean) {
    const target = ghostTarget;
    const lockKey = ghostTargetKey(target);
    if (!privacy || !lockKey || target.kind === "loading" || target.kind === "invalid") {
      syncGhostMasterDom();
      return;
    }
    if (
      isAnyFieldBusy(privacyBusyFields, lockKey, GHOST_TRIPLE_KEYS) ||
      (target.kind === "account" && (privacyBusyBySlot[target.slot] ?? 0) > 0)
    ) {
      syncGhostMasterDom();
      return;
    }

    const isAccountTarget = target.kind === "account";
    const reqSlot = isAccountTarget ? target.slot : "";
    const sessionId = privacySessionId;
    const reqSeq = (privacyReqSeqByTarget[lockKey] ?? 0) + 1;
    privacyReqSeqByTarget[lockKey] = reqSeq;
    const editorGen = ghostEditorGen;

    addTargetFieldsBusy(lockKey, GHOST_TRIPLE_KEYS);
    if (!isAccountTarget) ghostActionBusy = true;
    pendingPrivacyPreset = null;
    pendingPrivacyPresetSlot = "";
    ghostActionError = null;
    ghostActionNotice = null;

    const isStillVisible = () =>
      sessionId === privacySessionId &&
      editorGen === ghostEditorGen &&
      ghostTargetKey(ghostTarget) === lockKey;

    try {
      // G1 & G3: explicit atomic target values so stale snapshots never invert intent.
      const patch = buildExplicitTriplePatch(targetEnabled);
      const updated = isAccountTarget
        ? await api.patchAccountPrivacy(reqSlot, patch)
        : await api.patchGlobalPrivacy(patch);

      // Gap #3 & G4: ALWAYS deliver confirmed snapshot to parent even if modal closed/unmounted.
      onprivacyUpdated?.(updated);

      if (!isStillVisible() || reqSeq !== privacyReqSeqByTarget[lockKey]) return;

      const confirmed = computeGhostModeState(
        updated,
        isAccountTarget ? reqSlot : null,
        { theLookerEnabled: prefs.theLookerEnabled },
      );
      const expectedState = targetEnabled ? "on" : "off";
      if (confirmed.state !== expectedState) {
        ghostActionError = `Не удалось подтвердить состояние: сейчас «${confirmed.statusLabel}»${confirmed.statusDetail ? ` (${confirmed.statusDetail})` : ""}.`;
      }
    } catch (err) {
      const fresh = await api.getSettings().catch(() => null);
      if (fresh) {
        onprivacyUpdated?.(fresh);
      }
      if (!isStillVisible() || reqSeq !== privacyReqSeqByTarget[lockKey]) return;
      const msg = describeError(err);
      ghostActionError = msg;
      showToast(msg, "error");
    } finally {
      // G1: request's OWN finally ALWAYS releases its own lock even after tab/slot/modal change.
      removeTargetFieldsBusy(lockKey, GHOST_TRIPLE_KEYS);
      if (!isAccountTarget) {
        ghostActionBusy = isAnyFieldBusy(privacyBusyFields, "global", [
          ...GHOST_TRIPLE_KEYS,
          "saveDeleted",
          "saveTtl",
          "cacheRemovedChats",
          "shredBeforeDelete",
        ]);
      }
      // G6: always resync native checkbox DOM to confirmed model state after click or error.
      syncGhostMasterDom();
    }
  }

  function toggleGhostMaster() {
    if (ghostModeState.toggleAction === "none") {
      syncGhostMasterDom();
      return;
    }
    const nextEnabled = ghostModeState.toggleAction === "enable";
    void applyGhostTriple(nextEnabled);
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
  let editingHex = $state(false);
  $effect(() => {
    if (!editingHex) customHexDraft = prefs.customAccentColor;
  });

  function setCustomAccentColor(rawHex: string, persist = true, fromSystemSync = false) {
    const clean = normalizeHexColor(rawHex, prefs.customAccentColor);
    if (!fromSystemSync && prefs.systemAccentSync) {
      prefs.systemAccentSync = false;
    }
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
      prefs.systemAccentSync = false;
      prefs.accentPalette = "custom";
      prefs.customAccentColor = clean;
      applyVisualSettings();
      saveSettingsDebounced();
    }
  }

  function setTextScalePct(raw: number, persist = true) {
    const pct = normalizeTextScalePct(raw);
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
    const seq = ++autoArchiveSeq;
    autoArchiveRunning = true;
    autoArchiveSummary = null;
    try {
      const result = await onrunautoarchive();
      if (modalAlive && seq === autoArchiveSeq) autoArchiveSummary = autoArchiveSummaryText(result);
    } catch {
      if (modalAlive && seq === autoArchiveSeq) autoArchiveSummary = "Не удалось выполнить архивацию";
    } finally {
      if (modalAlive && seq === autoArchiveSeq) autoArchiveRunning = false;
    }
  }

  let phoneRevealed = $state(false);
  let backupDraft = $state("");
  let backupFileInput = $state<HTMLInputElement>();
  let backupStatus = $state("");
  let backupPersistence = $state<PersistStatus | null>(null);
  let backupPersistenceBusy = $state(false);
  let backupWallpaperState = $state<"pending" | "failed" | "superseded" | null>(null);
  let backupWallpaperRetry: (() => Promise<WallpaperImportOutcome>) | null = null;
  let backupAppliedLabels: { success: string; applied: string; toast: string } | null = null;

  $effect(() => {
    const expected = backupPersistence;
    const actual = settingsStorage.status;
    if ((expected === "deferred" || expected === "failed") && actual !== expected) {
      // A late vault hydration or later preference save may commit the latest
      // state without another click. Update this notice, not old backup data.
      untrack(() => {
        if (!backupAppliedLabels) return;
        backupPersistence = actual;
        renderBackupApplied(false);
      });
    }
  });
  let includeBackupTheme = $state(true);
  $effect(() => {
    void me.id;
    void masked;
    phoneRevealed = false;
  });

  const backupSlot = $derived(accountSlot || String(me.id));
  let backupGeneration = 0;
  let savedRequest = 0;
  type SavedTagScanState = {
    tag: string;
    cursor: string | null;
    done: boolean;
    candidate: SavedMessagesBackupCandidate | null;
    pagesScanned: number;
    requestsMade: number;
    retryable: boolean;
    error: string;
    floodWaitSec: number | null;
  };
  type SavedSearchContinuation = {
    slot: string;
    meId: number;
    fullSettingsAtStart: string;
    revisionAtStart: number;
    regexDraftAtStart: string;
    regexDirtyAtStart: boolean;
    tags: SavedTagScanState[];
  };
  type PendingSavedRestore = {
    name: string;
    json: string;
    date: number;
    partial?: boolean;
    floodWait?: boolean;
    canContinue?: boolean;
  };

  let presetSearch: AbortController | undefined;
  let savedSearchContinuation = $state<SavedSearchContinuation | null>(null);
  let pendingSavedRestore = $state<PendingSavedRestore | null>(null);
  let savedBackupBusy = $state<"save" | "load" | null>(null);
  let presetFloodWaitUntilMs = $state<number | null>(null);
  let presetFloodNowMs = $state(Date.now());
  let presetFloodTimer: ReturnType<typeof setInterval> | null = null;
  const presetFloodWaitSec = $derived(
    presetFloodWaitUntilMs !== null
      ? Math.max(0, Math.ceil((presetFloodWaitUntilMs - presetFloodNowMs) / 1000))
      : 0,
  );
  const pendingSavedDate = $derived(pendingSavedRestore ? formatBackupDate(pendingSavedRestore.date) : "");
  const pendingSavedPreview = $derived(
    pendingSavedRestore
      ? previewSettingsChanges(pendingSavedRestore.json, {
          theme,
          slot: backupSlot,
          includeSecurity: false,
        })
      : null,
  );
  const canContinueSavedSearch = $derived(
    Boolean(
      savedSearchContinuation &&
      savedSearchContinuation.slot === backupSlot &&
      savedSearchContinuation.meId === me.id &&
      savedSearchContinuation.tags.some(canResumeSavedTag),
    ),
  );

  function clearPresetFloodTimer() {
    if (presetFloodTimer !== null) {
      clearInterval(presetFloodTimer);
      presetFloodTimer = null;
    }
  }

  function canResumeSavedTag(t: SavedTagScanState) {
    return !t.done && t.retryable && t.requestsMade < SAVED_SEARCH_MAX_PAGES &&
      (t.cursor !== null || t.pagesScanned === 0);
  }

  function syncPresetFloodCooldown() {
    presetFloodNowMs = Date.now();
    presetFloodWaitUntilMs = savedSearchCooldownUntil(backupSlot, me.id, presetFloodNowMs);
    if (presetFloodWaitUntilMs === null) {
      clearPresetFloodTimer();
    } else if (presetFloodTimer === null) {
      presetFloodTimer = setInterval(syncPresetFloodCooldown, 1000);
    }
  }

  function notePresetFloodCooldown(slot: string, meId: number, waitSec: number) {
    rememberSavedSearchCooldown(slot, meId, waitSec);
  }

  function renderBackupApplied(notify: boolean) {
    const labels = backupAppliedLabels;
    if (!labels || !backupPersistence) return;
    const { success, applied, toast } = labels;
    if (backupWallpaperState) {
      const wallpaperNote = backupWallpaperState === "pending" ? "сохраняем узор фона"
        : backupWallpaperState === "failed" ? "не удалось сохранить узор фона, оставлен предыдущий"
        : "узор фона из копии не применён: настройки узора изменились";
      const other = backupPersistence === "written" ? "Остальные настройки сохранены"
        : backupPersistence === "deferred" ? "Остальные настройки применены, ожидается сохранение на диск"
        : "Остальные настройки применены, но не сохранены";
      backupStatus = `${other}; ${wallpaperNote}`;
      if (notify) showToast(backupStatus, "warn");
      return;
    }
    backupStatus = backupPersistence === "written" ? success
      : backupPersistence === "deferred" ? `${applied}, ожидается сохранение на диск`
      : applied.startsWith("Пресет") ? `${applied}, но не сохранён на диск` : `${applied}, но не сохранены`;
    if (notify) showToast(backupPersistence === "written" ? toast : backupStatus, backupPersistence === "written" ? "ok" : "warn");
  }

  function recordBackupApplied(persistence: PersistStatus, success: string, applied: string, toast = success) {
    backupAppliedLabels = { success, applied, toast };
    backupPersistence = persistence;
    renderBackupApplied(true);
  }

  function clearBackupPersistence() {
    backupPersistence = null;
    backupPersistenceBusy = false;
    backupAppliedLabels = null;
    backupWallpaperState = null;
    backupWallpaperRetry = null;
  }

  async function retryBackupPersistence() {
    if (backupPersistenceBusy) return;
    const gen = backupGeneration;
    backupPersistenceBusy = true;
    try {
      const persistence = await retrySettingsPersistence();
      if (!currentBackup(gen)) return;
      if (!backupWallpaperState) {
        recordBackupApplied(persistence, "Настройки сохранены", "Текущие настройки применены");
      } else {
        backupPersistence = persistence;
        renderBackupApplied(true);
      }
    } finally {
      if (currentBackup(gen)) backupPersistenceBusy = false;
    }
  }

  async function finishBackupWallpaper(gen: number, completion: Promise<WallpaperImportOutcome>) {
    const outcome = await completion;
    if (!currentBackup(gen)) return;
    backupWallpaperState = outcome.kind === "written" ? null : outcome.kind;
    if (outcome.kind !== "failed") backupWallpaperRetry = null;
    if (outcome.kind !== "superseded") backupPersistence = outcome.persistence;
    renderBackupApplied(true);
  }

  function retryBackupWallpaper() {
    if (!backupWallpaperRetry || backupWallpaperState !== "failed") return;
    backupWallpaperState = "pending";
    renderBackupApplied(true);
    void finishBackupWallpaper(backupGeneration, backupWallpaperRetry());
  }

  function releaseSavedContinuation() {
    const cont = savedSearchContinuation;
    savedSearchContinuation = null;
    if (!cont) return;
    for (const tagState of cont.tags) {
      if (tagState.cursor) {
        api.releaseSearchCursor(tagState.cursor, cont.slot, tagState.tag, cont.meId);
        tagState.cursor = null;
      }
    }
  }

  function startBackupAction() {
    presetSearch?.abort();
    releaseSavedContinuation();
    if (pendingSavedRestore) pendingSavedRestore = null;
    backupStatus = "";
    clearBackupPersistence();
    if (savedBackupBusy === "load") savedBackupBusy = null;
    return ++backupGeneration;
  }

  function currentBackup(gen: number) {
    return modalAlive && gen === backupGeneration;
  }

  function trackBackupWallpaper(gen: number, wallpaper: WallpaperImport | null | undefined) {
    if (!wallpaper) return;
    backupWallpaperState = "pending";
    backupWallpaperRetry = wallpaper.retry;
    void finishBackupWallpaper(gen, wallpaper.completion);
  }

  function applyPendingSavedRestore() {
    const pending = pendingSavedRestore;
    if (!pending) return;
    const gen = startBackupAction();
    try {
      const restored = importSettingsJsonWithStatus(pending.json, { slot: backupSlot });
      applyBackupTheme(restored.theme);
      trackBackupWallpaper(gen, restored.wallpaper);
      recordBackupApplied(restored.persistence,
        pending.partial ? `Применена найденная копия «${pending.name}» из неполного поиска`
          : `Загружен пресет «${pending.name}» из «Избранного»`,
        `Пресет «${pending.name}» применён`, `Пресет «${pending.name}» восстановлен`);
    } catch (err) {
      backupStatus = err instanceof Error ? err.message : "Не удалось применить найденный пресет";
    } finally {
      pendingSavedRestore = null;
    }
  }

  function keepCurrentSettings() {
    releaseSavedContinuation();
    pendingSavedRestore = null;
    backupStatus = "Текущие изменения оставлены без изменений";
  }

  async function searchSavedPage(tag: string, targetSlot: string, targetMeId: number, cursor: string | null) {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const request = api.searchChat(targetMeId, tag, targetSlot, cursor).catch(error => {
      // Register immediately, even when the foreground request timed out or closed.
      const floodSec = parseFloodWaitSec(error);
      if (floodSec !== null) notePresetFloodCooldown(targetSlot, targetMeId, floodSec);
      throw error;
    });
    void request.then(page => {
      if (timedOut && page.nextCursor) {
        api.releaseSearchCursor(page.nextCursor, targetSlot, tag, targetMeId);
      }
    }).catch(() => {});
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            reject(new Error("Истекло время ожидания поиска пресетов"));
          }, 15_000);
        }),
        request,
      ]);
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  function prepareBackup() {
    if (regexCustomTimer !== null) commitRegexCustom();
  }

  async function handleExportSettingsBackup() {
    const gen = startBackupAction();
    prepareBackup();
    try {
      backupDraft = exportSettingsJson(includeBackupTheme, theme, backupSlot);
    } catch (err) {
      backupStatus = err instanceof Error ? err.message : "Не удалось создать копию";
      return;
    }
    const manual = "Скопируйте JSON из поля вручную";
    try {
      if (!navigator.clipboard?.writeText) {
        backupStatus = manual;
        return;
      }
      await navigator.clipboard.writeText(backupDraft);
      if (!currentBackup(gen)) return;
      backupStatus = "Настройки экспортированы и скопированы в буфер";
      showToast("Настройки скопированы", "ok");
    } catch {
      if (currentBackup(gen)) backupStatus = manual;
    }
  }

  function handleImportSettingsBackup(raw = backupDraft) {
    const gen = startBackupAction();
    try {
      const restored = importSettingsJsonWithStatus(raw, { slot: backupSlot });
      applyBackupTheme(restored.theme);
      trackBackupWallpaper(gen, restored.wallpaper);
      recordBackupApplied(restored.persistence, "Настройки импортированы", "Настройки применены");
    } catch (err) {
      backupStatus = err instanceof Error ? err.message : "Ошибка импорта настроек";
    }
  }

  function applyBackupTheme(restored: typeof theme | undefined) {
    // Includes presets and cloud imports. An earlier editor timer must not undo the import.
    if (regexCustomTimer !== null) clearTimeout(regexCustomTimer);
    regexCustomTimer = null;
    regexCustomText = (prefs.adRegexCustom ?? []).join("\n");
    invalidateRegexProbe();
    systemAccentGen++;
    syncingDwmAccent = false;
    if (restored && restored !== theme) ontoggleTheme();
  }

  let presets = $state<SettingsPreset[]>([]);
  let presetNameDraft = $state("");
  $effect(() => {
    void me.id;
    const slot = backupSlot;
    untrack(() => {
      presets = listSettingsPresets(slot);
      presetNameDraft = "";
      backupDraft = "";
      backupStatus = "";
      backupGeneration++;
      presetSearch?.abort();
      releaseSavedContinuation();
      clearPresetFloodTimer();
      syncPresetFloodCooldown();
      clearBackupPersistence();
      pendingSavedRestore = null;
      savedRequest++;
      savedBackupBusy = null;
    });
  });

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

  let notifyPreviewBusy = $state(false);

  async function previewCustomNotification() {
    if (notifyPreviewBusy || !prefs.customNotifications) return;
    notifyPreviewBusy = true;
    try {
      await api.notifyPopupPreview();
    } catch {
      showToast("Не удалось показать тестовое уведомление", "error");
    } finally {
      notifyPreviewBusy = false;
    }
  }

  function handleSavePreset() {
    try {
      prepareBackup();
      saveSettingsPreset(presetNameDraft, theme, backupSlot);
      presets = listSettingsPresets(backupSlot);
      presetNameDraft = "";
      showToast("Пресет настроек сохранён", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Ошибка сохранения пресета", "error");
    }
  }

  function handleApplyPreset(id: string) {
    try {
      const { preset, persistence, wallpaper } = applySettingsPresetWithStatus(id, applyBackupTheme, backupSlot);
      const gen = startBackupAction();
      trackBackupWallpaper(gen, wallpaper);
      recordBackupApplied(persistence, `Применён пресет «${preset.name}»`, `Пресет «${preset.name}» применён`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Ошибка применения пресета", "error");
    }
  }

  function handleDeletePreset(id: string) {
    try {
      presets = deleteSettingsPreset(id, backupSlot);
      showToast("Пресет удалён", "ok");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Ошибка удаления пресета", "error");
    }
  }

  let modalAlive = true;
  const unsubscribePresetCooldown = subscribeSavedSearchCooldown((slot, meId) => {
    if (modalAlive && backupSlot === slot && me.id === meId) syncPresetFloodCooldown();
  });
  onDestroy(() => {
    modalAlive = false;
    unsubscribePresetCooldown();
    presetSearch?.abort();
    releaseSavedContinuation();
    clearPresetFloodTimer();
    regexProbeGen += 1;
    heldDesc = null;
    if (regexCustomTimer !== null) {
      commitRegexCustom();
    }
    flushSettings();
    if (previewAtmTimer !== null) {
      clearTimeout(previewAtmTimer);
      previewAtmTimer = null;
    }
  });

  async function handleSavePresetToSavedMessages() {
    if (savedBackupBusy) return;
    const gen = startBackupAction();
    const request = ++savedRequest;
    const targetSlot = backupSlot;
    const targetMeId = me.id;
    savedBackupBusy = "save";
    try {
      prepareBackup();
      const payload = buildSavedMessagesBackupPayload(presetNameDraft || "project_alpha", includeBackupTheme, theme, targetSlot);
      await api.sendMessage(targetMeId, payload, null, targetSlot, { plain: true });
      if (!currentBackup(gen)) return;
      backupStatus = "Пресет отправлен в «Избранное» (без секретных ключей)";
      showToast("Пресет сохранён в «Избранное»", "ok");
    } catch (err) {
      if (currentBackup(gen)) {
        backupStatus = err instanceof Error ? err.message : "Не удалось сохранить в «Избранное»";
      }
    } finally {
      if (modalAlive && request === savedRequest) savedBackupBusy = null;
    }
  }

  async function handleLoadPresetFromSavedMessages(continueSearch = false) {
    syncPresetFloodCooldown();
    if (savedBackupBusy || presetFloodWaitSec > 0) return;
    const prevContinuation =
      continueSearch &&
      savedSearchContinuation &&
      savedSearchContinuation.slot === backupSlot &&
      savedSearchContinuation.meId === me.id
        ? savedSearchContinuation
        : null;
    if (!prevContinuation) {
      releaseSavedContinuation();
    } else {
      // Keep the held cursors alive for this continuation pass.
      savedSearchContinuation = null;
      presetSearch?.abort();
      if (pendingSavedRestore) pendingSavedRestore = null;
      backupStatus = "";
      clearBackupPersistence();
    }
    const gen = prevContinuation ? ++backupGeneration : startBackupAction();
    const request = ++savedRequest;
    const targetSlot = prevContinuation ? prevContinuation.slot : backupSlot;
    const targetMeId = prevContinuation ? prevContinuation.meId : me.id;
    if (!prevContinuation) prepareBackup();
    savedBackupBusy = "load";
    const search = new AbortController();
    presetSearch = search;
    const initialTags: SavedTagScanState[] = prevContinuation
      ? prevContinuation.tags.map((t) => ({ ...t, error: canResumeSavedTag(t) ? "" : t.error, floodWaitSec: null }))
      : [SAVED_PRESET_TAG, LEGACY_SAVED_PRESET_TAG].map((tag) => ({
          tag,
          cursor: null,
          done: false,
          candidate: null,
          pagesScanned: 0,
          requestsMade: 0,
          retryable: true,
          error: "",
          floodWaitSec: null,
        }));

    try {
      const fullSettingsAtStart = prevContinuation
        ? prevContinuation.fullSettingsAtStart
        : exportSettingsJson(true, theme, targetSlot, true);
      const revisionAtStart = prevContinuation ? prevContinuation.revisionAtStart : getSettingsRevision();
      const regexDraftAtStart = prevContinuation ? prevContinuation.regexDraftAtStart : regexCustomText;
      const regexDirtyAtStart = prevContinuation ? prevContinuation.regexDirtyAtStart : regexCustomTimer !== null;
      const scanTag = async (state: SavedTagScanState): Promise<SavedTagScanState> => {
        if (!canResumeSavedTag(state)) {
          if (state.cursor) api.releaseSearchCursor(state.cursor, targetSlot, state.tag, targetMeId);
          return { ...state, cursor: null };
        }
        let cursor = state.cursor;
        let candidate = state.candidate;
        let pagesScanned = state.pagesScanned;
        let requestsMade = state.requestsMade;
        const release = () => {
          if (cursor) {
            api.releaseSearchCursor(cursor, targetSlot, state.tag, targetMeId);
            cursor = null;
          }
        };
        const onAbort = () => release();
        search.signal.addEventListener("abort", onAbort);
        try {
          let done = false;
          for (let pageIndex = 0; pageIndex < SAVED_SEARCH_PAGE_CAP; pageIndex += 1) {
            // The sibling tag can learn Telegram's wait while this request is in
            // progress. Never dispatch another page after an observed wait.
            if (search.signal.aborted || requestsMade >= SAVED_SEARCH_MAX_PAGES ||
                savedSearchCooldownUntil(targetSlot, targetMeId) !== null) break;
            requestsMade += 1;
            const page = await searchSavedPage(state.tag, targetSlot, targetMeId, cursor);
            cursor = page.nextCursor; // successful Rust page rotates the token
            pagesScanned += 1;
            if (search.signal.aborted) break;
            candidate = selectLatestBackupCandidate(page.messages, candidate, validateSettingsJson);
            if (!page.hasMore) { done = true; break; }
            if (!cursor) break; // inconsistent/partial result, not an exhausted scan
          }
          const retryable = !done && !search.signal.aborted && requestsMade < SAVED_SEARCH_MAX_PAGES &&
            (cursor !== null || pagesScanned === 0);
          if (!retryable) release();
          return { tag: state.tag, cursor, done, candidate, pagesScanned, requestsMade, retryable, error: "", floodWaitSec: null };
        } catch (error) {
          const floodSec = parseFloodWaitSec(error);
          // Rust retains the live published cursor/buffer on a *returned* network
          // error. A local timeout or invalid cursor cannot safely resume it;
          // searchSavedPage releases any late token on a timed-out request.
          const retryable = !search.signal.aborted && requestsMade < SAVED_SEARCH_MAX_PAGES &&
            (errorCode(error) === "NETWORK" || floodSec !== null);
          if (!retryable) release();
          return { tag: state.tag, cursor, done: false, candidate, pagesScanned, requestsMade, retryable,
            error: describeError(error), floodWaitSec: floodSec };
        } finally {
          search.signal.removeEventListener("abort", onAbort);
        }
      };

      const results = await Promise.all(initialTags.map(scanTag));
      if (!currentBackup(gen)) {
        for (const r of results) {
          if (r.cursor) api.releaseSearchCursor(r.cursor, targetSlot, r.tag, targetMeId);
        }
        return;
      }

      const maxFloodWaitSec = results.reduce<number | null>(
        (max, r) => (r.floodWaitSec !== null ? (max === null ? r.floodWaitSec : Math.max(max, r.floodWaitSec)) : max),
        null,
      );
      syncPresetFloodCooldown();

      const resumable = results.some(canResumeSavedTag);
      const limitReached = results.some(r => !r.done && r.requestsMade >= SAVED_SEARCH_MAX_PAGES);
      if (resumable) {
        savedSearchContinuation = {
          slot: targetSlot,
          meId: targetMeId,
          fullSettingsAtStart,
          revisionAtStart,
          regexDraftAtStart,
          regexDirtyAtStart,
          tags: results,
        };
      } else {
        for (const r of results) {
          if (r.cursor) {
            api.releaseSearchCursor(r.cursor, targetSlot, r.tag, targetMeId);
            r.cursor = null;
          }
        }
        savedSearchContinuation = null;
      }

      const candidates = results.flatMap((result) => (result.candidate ? [result.candidate] : []));
      const parsed = candidates.sort((a, b) => b.id - a.id)[0] ?? null;
      const incomplete = results.some((result) => !result.done);
      const errors = results.map((result) => result.error).filter(Boolean);
      const floodNote = presetFloodWaitSec > 0
        ? "Ограничение Telegram (FLOOD_WAIT): поиск прерван"
        : maxFloodWaitSec !== null ? "Ограничение Telegram (FLOOD_WAIT): поиск прерван" : "";

      if (!parsed) {
        if (floodNote) {
          backupStatus = floodNote;
        } else if (errors.length) {
          backupStatus = `Ошибка поиска в «Избранном»: ${errors.join("; ")}`;
        } else if (limitReached && !resumable) {
          backupStatus = "Достигнут предел поиска пресетов. Поиск неполный: совместимая копия может оставаться в «Избранном».";
        } else if (resumable) {
          backupStatus = `Проверено ${results.reduce((s, r) => s + r.pagesScanned, 0)} стр. — пресет не найден. Можно продолжить поиск.`;
        } else if (incomplete) {
          backupStatus = "Поиск пресетов завершился не полностью. Повторите попытку позже.";
        } else {
          backupStatus = "В «Избранном» не найдено совместимых пресетов project_alpha";
        }
        return;
      }

      const selected: PendingSavedRestore = {
        name: parsed.name,
        json: parsed.json,
        date: parsed.date,
        partial: incomplete,
        floodWait: maxFloodWaitSec !== null,
        canContinue: resumable,
      };
      if (incomplete) {
        pendingSavedRestore = selected;
        if (floodNote) {
          backupStatus = `Поиск прерван. ${floodNote}. Найдена копия «${parsed.name}» — проверьте её перед применением`;
        } else if (resumable) {
          backupStatus = `Поиск завершился не полностью. Найдена копия «${parsed.name}» — можно продолжить поиск или применить её`;
        } else if (limitReached) {
          backupStatus = `Достигнут предел поиска. Найдена копия «${parsed.name}», но она может быть не последней — проверьте её перед применением`;
        } else {
          backupStatus = `Поиск завершился не полностью. Найдена копия «${parsed.name}»; проверьте её перед применением`;
        }
        return;
      }

      const settingsChanged =
        getSettingsRevision() !== revisionAtStart ||
        exportSettingsJson(true, theme, targetSlot, true) !== fullSettingsAtStart ||
        regexCustomText !== regexDraftAtStart ||
        (regexCustomTimer !== null && !regexDirtyAtStart);
      if (settingsChanged) {
        pendingSavedRestore = selected;
        backupStatus = `Настройки изменились во время поиска пресета «${parsed.name}»`;
        return;
      }

      const restored = importSettingsJsonWithStatus(parsed.json, { slot: targetSlot });
      applyBackupTheme(restored.theme);
      trackBackupWallpaper(gen, restored.wallpaper);
      recordBackupApplied(restored.persistence, `Загружен пресет «${parsed.name}» из «Избранного»`,
        `Пресет «${parsed.name}» применён`, `Пресет «${parsed.name}» восстановлен`);
    } catch (err) {
      if (currentBackup(gen)) {
        const floodSec = parseFloodWaitSec(err);
        if (floodSec !== null) {
          notePresetFloodCooldown(targetSlot, targetMeId, floodSec);
          backupStatus = `Ограничение Telegram (FLOOD_WAIT): повторите через ${floodSec} с`;
        } else {
          backupStatus = err instanceof Error ? err.message : "Не удалось загрузить из «Избранного»";
        }
      }
    } finally {
      search.abort(); // Stop the sibling tag search if Promise.all rejected.
      if (presetSearch === search) presetSearch = undefined;
      if (modalAlive && request === savedRequest) savedBackupBusy = null;
    }
  }

  async function handleImportSettingsFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const gen = startBackupAction();
    if (file.size > SETTINGS_BACKUP_MAX_BYTES) {
      backupStatus = BACKUP_SIZE_ERROR;
      return;
    }
    try {
      const raw = await file.text();
      if (!currentBackup(gen)) return;
      backupDraft = raw;
      handleImportSettingsBackup(raw);
    } catch {
      if (currentBackup(gen)) backupStatus = "Не удалось прочитать файл настроек";
    }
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

  const tabScrollPositions = new Map<SettingsTab, number>();
  let preSearchScrollTop: number | null = null;
  let wasSearching = false;

  function restoreStageScroll(el: HTMLElement | undefined, target: number) {
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    el.scrollTop = maxScroll > 0 ? Math.min(target, maxScroll) : Math.max(0, target);
  }

  function selectTab(next: SettingsTab) {
    heldDesc = null;
    const clearedSearch = Boolean(searchQuery);
    if (!isSearching && hubStageEl) {
      tabScrollPositions.set(activeTab, hubStageEl.scrollTop);
    }
    if (clearedSearch) {
      preSearchScrollTop = null;
      wasSearching = false;
      searchQuery = "";
    }
    if (next === activeTab) {
      if (clearedSearch) {
        void tick().then(() => {
          restoreStageScroll(hubStageEl, tabScrollPositions.get(next) ?? 0);
        });
      }
      return;
    }
    const prevIdx = TABS.findIndex((t) => t.id === activeTab);
    const nextIdx = TABS.findIndex((t) => t.id === next);
    tabDir = nextIdx >= prevIdx ? 1 : -1;
    activeTab = next;
    enteringTab = false;
    const seq = ++tabSwitchSeq;
    const savedScroll = tabScrollPositions.get(next) ?? 0;
    void tick().then(() => {
      if (seq !== tabSwitchSeq) return;
      const stagePanel = hubStageEl?.querySelector<HTMLElement>(".stage-panel");
      void stagePanel?.offsetWidth;
      if (isUiMotionAllowed()) enteringTab = true;
      restoreStageScroll(hubStageEl, savedScroll);
      railSpring?.sync(railEl?.querySelector<HTMLElement>(".rail-tab.on") ?? null);
    });
  }

  let box = $state<HTMLDivElement>();
  let railEl = $state<HTMLDivElement>();
  let railPillEl = $state<HTMLSpanElement>();
  let railSpring: ReturnType<typeof createPillSpring> | null = null;
  let hubWidth = $state(typeof window === "undefined" ? 904 : window.innerWidth);
  // The floating settings window resizes independently of the main WebView.
  let hubHeight = $state(typeof window === "undefined" ? 684 : window.innerHeight);
  const compactLayout = $derived(
    hubWidth <= 740 || hubHeight < 490 || (prefs.textScalePct >= 150 && hubHeight < 780),
  );
  let invoker: HTMLElement | null = null;
  onMount(() => {
    invoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    box?.focus();
  const stage = hubStageEl;
  stage?.addEventListener("click", invalidateSettingsSearchIndex);
    const measure = () => {
      hubWidth = box?.clientWidth || window.innerWidth;
      hubHeight = box?.clientHeight || window.innerHeight;
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    if (observer && box) observer.observe(box);
    else window.addEventListener("resize", measure);
    return () => {
      stage?.removeEventListener("click", invalidateSettingsSearchIndex);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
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

  // Capture the offset while the original cards are still expanded. Once the
  // results replace them the browser can clamp scrollTop to zero.
  $effect.pre(() => {
    const container = hubStageEl;
    if (!container) return;
    if (isSearching && !wasSearching) {
      preSearchScrollTop = container.scrollTop;
      tabScrollPositions.set(activeTab, container.scrollTop);
      wasSearching = true;
    } else if (!isSearching && wasSearching) {
      jumpingToSection = true;
    }
  });

  $effect(() => {
    const container = hubStageEl;
    const q = normalizedQuery;
    void searchMutationRevision;
    // A new account replaces both draft forms, even if the query is unchanged.
    void draftOwner;
    void activeTab;
    if (!container) return;
    container.querySelector("[data-search-hit]")?.removeAttribute("data-search-hit");
    const generation = ++searchGeneration;
    if (!q) {
      const shouldRestore = wasSearching;
      const savedTop = preSearchScrollTop ?? tabScrollPositions.get(activeTab) ?? 0;
      wasSearching = false;
      preSearchScrollTop = null;
      searchProbeTab = null;
      searchMatchedTabs = [];
      searchScanning = false;
      const result = filterSettingsSections(container, q);
      searchMatchCount = result.count;
      searchOpenKeys = result.open;
      searchHint = "";
      if (shouldRestore) {
        void tick().then(() => {
          if (hubStageEl === container && !normalizedQuery) {
            restoreStageScroll(container, savedTop);
          }
          jumpingToSection = false;
        });
      }
      return;
    }
    container.scrollTop = 0;

    let cancelled = false;
    searchScanning = true;
    searchMatchCount = 0;
    searchHint = "";
    searchProbeTab = null;
    // Reuse indexed tabs immediately. Only tabs not yet indexed need a one-at-
    // a-time mount; matching tabs are mounted once the scan has finished.
    const matches = new Set<SettingsTab>();
    for (const tab of TABS.map(({ id }) => id)) {
      if (tab === activeTab) continue;
      const index = searchSectionIndex.get(tab);
      if (index && countIndexedSettingsSections(index, q) > 0) matches.add(tab);
    }
    const needsProbe = TABS.some(({ id }) => id !== activeTab && !searchSectionIndex.has(id));
    if (needsProbe) {
      searchMatchedTabs = [];
    }
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    // Hold descriptions arrive after mount. Add newly found cards without
    // changing scroll or reopening cards the user collapsed in the meantime.
    const observer = new MutationObserver((entries) => {
      if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery || searchScanning) return;
      const changedSections = new Set<HTMLElement>();
      for (const { target } of entries) {
        const section = settingsSectionForMutation(target);
        if (section && container.contains(section)) changedSections.add(section);
      }
      if (!changedSections.size) return;

      const changedTabs = new Set<SettingsTab>();
      for (const section of changedSections) {
        const owner = searchIndexedSectionOwners.get(section) ?? settingsTabForSection(section);
        if (owner) changedTabs.add(owner);
      }
      for (const tab of changedTabs) {
        const tabSections = [...container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")]
          .filter((section) => settingsIndexedSectionOwner(section, tab));
        const index = cacheSettingsTabIndex(tab, container, tabSections);
        if (countIndexedSettingsSections(index, q) > 0) matches.add(tab);
        else matches.delete(tab);
      }

      for (const section of changedSections) {
        const wasHidden = section.style.display === "none";
        const stillMatches = countIndexedSettingsSections(indexSettingsSections(container, [section]), q) > 0;
        if (wasHidden && stillMatches) {
          const more = filterSettingsSections(container, q, true, [section]);
          searchOpenKeys = { ...more.open, ...searchOpenKeys };
        } else if (!wasHidden && !stillMatches) {
          section.style.display = "none";
        }
      }

      searchMatchCount = [...container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")]
        .filter((section) => section.style.display !== "none").length;
      searchMatchedTabs = [...matches];
      // A selector can reveal its dependent controls without a new query.
      searchHint = searchMatchCount === 1 ? settingsSearchHint(container, q) : "";
    });

    const scanTabs = async () => {
      const directSections = () => [...container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")];
      // Let old hit tabs unmount before indexing; otherwise their sections would
      // be accidentally attributed to whichever tab happens to be active.
      await tick();
      if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
      const activeSections = directSections().filter((section) => {
        const translation = section.querySelector('[data-search-key="tools-translation"]');
        const network = section.querySelector('[data-search-key="memory-network"]');
        if (translation && activeTab !== "tools") return false;
        if (network && activeTab !== "memory") return false;
        return true;
      });
      const activeIndex = cacheSettingsTabIndex(activeTab, container, activeSections);
      if (countIndexedSettingsSections(activeIndex, q) > 0) matches.add(activeTab);
      for (const tab of TABS.map(({ id }) => id)) {
        if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
        if (tab === activeTab) continue;
        const cached = searchSectionIndex.get(tab);
        if (cached) continue;
        const before = new Set(directSections());
        searchProbeTab = tab;
        await tick();
        if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
        const mountedSections = directSections();
        const probeSections = settingsSectionsToIndexForTab(
          tab,
          mountedSections.filter((section) => !before.has(section)),
          mountedSections,
        );
        const index = cacheSettingsTabIndex(tab, container, probeSections);
        if (countIndexedSettingsSections(index, q) > 0) matches.add(tab);
        searchProbeTab = null;
        await tick();
      }
      if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
      searchMatchedTabs = [...matches];
      searchProbeTab = null;
      await tick();
      if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
      const result = filterSettingsSections(container, q);
      searchMatchCount = result.count;
      searchOpenKeys = result.open;
      searchHint = result.count === 1 ? settingsSearchHint(container, q) : "";
      searchScanning = false;
      await tick();
      if (cancelled || generation !== searchGeneration || container !== hubStageEl || q !== normalizedQuery) return;
      observer.observe(container, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["data-search-notes", "aria-label", "title", "placeholder"],
      });
    };
    if (needsProbe) {
      scanTimer = setTimeout(() => {
        scanTimer = null;
        void scanTabs();
      }, 110);
    } else {
      void scanTabs();
    }
    return () => {
      cancelled = true;
      if (scanTimer !== null) clearTimeout(scanTimer);
      observer.disconnect();
    };
  });

  function onkeydown(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    // Yield all keys (including Escape and Ctrl+F) while the command catalog editor is capturing a binding.
    if (box?.querySelector("[data-command-capturing='true']")) return;
    if (
      (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
      (event.code === "KeyF" || event.key.toLowerCase() === "f")
    ) {
      if (heldDesc || blockedModalOpen || confirmSignOut || overlayAboveDrawerOpen(box)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      searchInput?.focus();
      searchInput?.select();
      return;
    }
    if (event.key === "Escape" && !event.repeat) {
      // Yield Escape to top-priority security/DLP dialogs mounted above SettingsModal.
      if (document.querySelector(".security-curtain, .lock-overlay, .hidden-pin-backdrop, .dlp-overlay, .dlp-box")) return;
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
      if (pendingPrivacyPreset) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        pendingPrivacyPreset = null;
        return;
      }
      if (confirmDisablePasscode) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        confirmDisablePasscode = false;
        return;
      }
      if (overlayAboveDrawerOpen(box)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (searchQuery) clearSearch();
      else onclose();
    } else if (event.key === "Tab") {
      if (overlayAboveDrawerOpen(box)) return;
      trapFocusInContainer(event, box);
    }
  }

  function commitVisual() {
    saveSettings();
  }

  const BUILTIN_BUBBLE_OUT: Record<Theme, Record<Exclude<AccentPalette, "custom">, string>> = {
    dark: {
      glacier: "#23354f",
      emerald: "#1b5e46",
      violet: "#4c3582",
      amber: "#6b4416",
      rose: "#702944",
      graphite: "#363c44",
    },
    light: {
      glacier: "#d9e7f8",
      emerald: "#3cae7e",
      violet: "#9d80ef",
      amber: "#e09234",
      rose: "#e46c92",
      graphite: "#8a99aa",
    },
  };

  function parseColorRgb(color: string): [number, number, number] | null {
    const hex = normalizeHexAccent(color);
    if (!hex) return null;
    const n = Number.parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function relativeLuminance(rgb: [number, number, number]): number {
    const linear = rgb.map((channel) => {
      const s = Math.max(0, Math.min(255, channel)) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
  }

  function wcagContrastRatio(a: [number, number, number], b: [number, number, number]): number {
    const l1 = relativeLuminance(a);
    const l2 = relativeLuminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function readableBubbleInk(fillColor: string, fallbackTheme: Theme): string {
    const rgb = parseColorRgb(fillColor);
    if (!rgb) return fallbackTheme === "light" ? "#06121f" : "#ffffff";
    const darkInk: [number, number, number] = [6, 18, 31]; // #06121f
    const lightInk: [number, number, number] = [255, 255, 255]; // #ffffff
    return wcagContrastRatio(rgb, darkInk) >= wcagContrastRatio(rgb, lightInk) ? "#06121f" : "#ffffff";
  }

  const outgoingPreviewBubbleHex = $derived.by(() => {
    if (prefs.accentPalette === "custom") {
      return deriveCustomAccentTokens(prefs.customAccentColor, theme).bubbleOut;
    }
    return BUILTIN_BUBBLE_OUT[theme][prefs.accentPalette] ?? BUILTIN_BUBBLE_OUT[theme].glacier;
  });

  const outgoingPreviewInk = $derived(readableBubbleInk(outgoingPreviewBubbleHex, theme));

  const iconGradient = $derived(
    prefs.iconGradients[theme] ?? resolveDefaultIconGradient(theme, $desktopAppearance.accent),
  );
  const oppositeTheme = $derived<Theme>(theme === "dark" ? "light" : "dark");
  const resolvedIconGradient = $derived.by(() => {
    const saved = prefs.iconGradients[theme];
    if (!saved || prefs.iconTint === "mono") return null;
    const tintStrength = prefs.iconTint === "accent" ? "accent" : "adaptive";
    const alphas = computeGlassSurfaceAlphas(prefs.glassTier, prefs.glassTransparency, theme);
    return resolveAdaptiveGradientForGlass({
      source: saved,
      theme,
      tint: tintStrength,
      surfaceAlpha: alphas.surfaceAlpha,
      elevatedAlpha: alphas.elevatedAlpha,
    });
  });
  const partnerGradientAuthored = $derived(deriveThemePartner(iconGradient, theme, oppositeTheme));
  const partnerGradientPreview = $derived.by(() => {
    const tintStrength = prefs.iconTint === "mono" || prefs.iconTint === "accent" ? "accent" : "adaptive";
    const alphas = computeGlassSurfaceAlphas(prefs.glassTier, prefs.glassTransparency, oppositeTheme);
    return resolveAdaptiveGradientForGlass({
      source: partnerGradientAuthored,
      theme: oppositeTheme,
      tint: tintStrength,
      surfaceAlpha: alphas.surfaceAlpha,
      elevatedAlpha: alphas.elevatedAlpha,
    }).icon;
  });
  const activeGradientPresetId = $derived.by(() => {
    const saved = prefs.iconGradients[theme];
    if (!saved) return null;
    const s0 = saved[0].toLowerCase();
    const s1 = saved[1].toLowerCase();
    return (
      ICON_GRADIENT_PRESETS.find((preset) => {
        const pair = preset[theme];
        return pair[0].toLowerCase() === s0 && pair[1].toLowerCase() === s1;
      })?.id ?? null
    );
  });

  function applyIconGradientPair(start: string, end: string, persist: boolean) {
    const pair: [string, string] = [
      normalizeHexColor(start, iconGradient[0]),
      normalizeHexColor(end, iconGradient[1]),
    ];
    prefs.iconGradients[theme] = pair;
    if (prefs.iconTint === "mono") prefs.iconTint = "accent";
    if (persist) saveSettings();
    else {
      applyVisualSettings();
      saveSettingsDebounced();
    }
  }

  function adaptGradientForBothThemes() {
    const currentPair: [string, string] = [iconGradient[0], iconGradient[1]];
    const partner = deriveThemePartner(currentPair, theme, oppositeTheme);
    prefs.iconGradients[theme] = currentPair;
    prefs.iconGradients[oppositeTheme] = [partner[0], partner[1]];
    if (prefs.iconTint === "mono") prefs.iconTint = "accent";
    saveSettings();
  }

  function setIconGradientColor(stop: 0 | 1, hex: string, persist: boolean) {
    if (stop === 0) applyIconGradientPair(hex, iconGradient[1], persist);
    else applyIconGradientPair(iconGradient[0], hex, persist);
  }

  function swapIconGradientStops() {
    applyIconGradientPair(iconGradient[1], iconGradient[0], true);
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

<svelte:window onkeydowncapture={onkeydown} />

{#snippet settingSwitch(key: ToggleKey, save = saveSettings)}
  <input
    type="checkbox"
    class="sr-only-input"
    checked={prefs[key]}
    onchange={(event) => {
      prefs[key] = event.currentTarget.checked;
      save();
    }}
  />
  <span class="os-switch" class:on={prefs[key]} aria-hidden="true"></span>
{/snippet}

{#snippet saverOption(option: (typeof SAVER)[number], compact = false)}
  <label
    class="pref-row"
    class:compact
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
    {@render settingSwitch(option.key)}
  </label>
{/snippet}

<div class="settings-overlay">
  <div class="backdrop modal-backdrop" onclick={onclose} role="presentation"></div>
  <div
    class="modal glass-panel-static glass-sheet settings-hub"
    class:show-notes={showNotes}
    class:searching={isSearching}
    class:compact-layout={compactLayout}
    role="dialog"
    aria-modal="true"
    aria-label={mode === "saver" ? "Экономия памяти" : "Настройки"}
    tabindex="-1"
    bind:this={box}
    use:floatingWindow={{ key: "settings", minWidth: 520, minHeight: 420 }}
    use:holdDescriptionScope={{ onshow: (p) => (heldDesc = p) }}
  >
    <header class="hub-head">
      <div class="hub-head-brand">
        <span class="hub-head-ico" aria-hidden="true">
          <Icon name={mode === "saver" ? "database" : "settings"} size={15} />
        </span>
        <h2>{mode === "saver" ? "Экономия памяти" : "Настройки"}</h2>
      </div>
      <div class="hub-search">
        <span class="hub-search-ico" aria-hidden="true">
          <Icon name="search" size={15} strokeWidth={1.9} />
        </span>
        <input
          type="text"
          role="searchbox"
          class="hub-search-input"
          placeholder={compactLayout ? "Поиск" : "Поиск по настройкам…"}
          aria-keyshortcuts="Control+f Meta+f Enter Shift+Enter"
          onkeydown={(event) => {
            if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
                event.ctrlKey || event.metaKey || event.altKey || !searchMatchCount || overlayAboveDrawerOpen(box)) return;
            event.preventDefault();
            event.stopPropagation();
            jumpToMatch(event.shiftKey);
          }}
          bind:this={searchInput}
          aria-label="Поиск по настройкам"
          bind:value={searchQuery}
        />
        {#if searchQuery}
          <button
            type="button"
            class="hub-search-clear"
            aria-label="Очистить поиск"
            use:squish={{ dragPull: true, scale: 0.94 }}
            onclick={clearSearch}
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
        aria-label="Показывать описания под настройками"
        title={isSearching
          ? "Во время поиска описания показываются автоматически"
          : "Показывать описания под настройками"}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={toggleNotes}
      >
        <span class="hub-notes-aa" aria-hidden="true">Aa</span>
        <span class="hub-notes-label">Описания</span>
      </button>
      <button
        type="button"
        class="hub-deeplink-btn"
        title={theme === "dark" ? "Переключить на светлую тему" : "Переключить на тёмную тему"}
        aria-label={theme === "dark" ? "Переключить на светлую тему" : "Переключить на тёмную тему"}
        use:squish={{ dragPull: true, scale: 0.94 }}
        onclick={ontoggleTheme}
      >
        <ThemeGlyph {theme} size={15} />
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

    {#if settingsStorage.failed}
      <div class="storage-warning" role="alert">
        <span>Не удалось сохранить настройки. Изменения действуют до закрытия приложения.</span>
        <button type="button" class="ghost" onclick={flushSettings}>Повторить сохранение</button>
      </div>
    {/if}
    <div class="hub-body">
      <aside class="hub-sidebar">
        <button
          type="button"
          class="rail-profile"
          class:on={activeTab === "account" && !isSearching}
          onclick={() => selectTab("account")}
          title="Перейти в профиль и аккаунт"
          use:squish={{ scale: 0.98 }}
          use:glassShine
        >
          <span class="rail-avatar-wrap" aria-hidden="true">
            <Avatar peerId={me.id} photoId={me.photoId} title={railDisplayName} size={34} slot={accountSlot} />
          </span>
          <span class="rail-profile-copy">
            <span class="rail-profile-name">{railDisplayName}</span>
            <span class="rail-profile-sub">{masked ? "Режим стримера" : me.username ? "@" + me.username : "ID " + me.id}</span>
          </span>
        </button>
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
              id={`settings-tab-${tab.id}`}
              aria-controls="settings-tabpanel"
              aria-selected={activeTab === tab.id}
              tabindex={activeTab === tab.id ? 0 : -1}
              class="rail-tab"
              title={tab.label}
              aria-label={tab.label}
              class:on={activeTab === tab.id}
              use:squish={{ scale: 0.97 }}
              onkeydown={(e) => onTabKeydown(e, tab.id)}
              onclick={() => selectTab(tab.id)}
            >
              <span class="rail-ico cat-badge tone-{tab.tone}" aria-hidden="true">
                <Icon name={tab.icon} size={compactLayout ? 20 : 17} strokeWidth={1.85} />
              </span>
              <span class="rail-label">{tab.label}</span>
            </button>
          {/each}
        </div>
      </aside>

    <div
      class="hub-stage"
      aria-busy={searchScanning}
      data-search-tabs={mountedSearchTabs.join(" ")}
      id="settings-tabpanel"
      role="tabpanel"
      aria-labelledby={isSearching ? undefined : `settings-tab-${activeTab}`}
      aria-label={isSearching ? "Результаты поиска по настройкам" : undefined}
      bind:this={hubStageEl}
      onscroll={() => {
        if (heldDesc) heldDesc = null;
      }}
    >
        <div
          class="stage-panel"
          class:jumping={jumpingToSection}
          class:compact={compactLayout}
          class:entering={enteringTab}
          onanimationend={(event) => { if (event.target === event.currentTarget) enteringTab = false; }}
          oninput={retainEditedPanel}
          onchange={retainEditedPanel}
          style:--dir={tabDir}
        >
          {#if isSearching}
            <div class="search-summary">
              <span class="search-status" role="status" aria-live="polite">{searchScanning ? "Ищем настройки…" : "Найдено разделов — " + searchMatchCount}</span>
              {#if !searchScanning && searchMatchedTabs.length > 0}
                <span class="search-categories" aria-label="Категории результатов">
                  Категории: {TABS.filter((tab) => searchMatchedTabs.includes(tab.id)).map((tab) => tab.label).join(" · ")}
                </span>
              {/if}
              {#if searchMatchCount > 0}
                <button type="button" class="ghost search-jump" title="Enter — следующее совпадение, Shift + Enter — предыдущее"
                  aria-label="Перейти к совпадению" disabled={searchScanning} onclick={() => jumpToMatch()}>
                  <Icon name="arrow-down" size={14} /> <span>Перейти</span>
                </button>
              {/if}
            </div>
            {#if searchHint}<p class="search-hint">{searchHint}</p>{/if}
          {:else}
            <div class="stage-hero">
              <span class="cat-badge lg tone-{activeTabMeta.tone}" aria-hidden="true">
                <Icon name={activeTabMeta.icon} size={19} />
              </span>
              <div class="stage-hero-copy">
                <div class="stage-hero-title">{activeTabMeta.heroTitle}</div>
                <p class="stage-hero-sub">{activeTabMeta.subtitle}</p>
              </div>
              <select
                class="stage-jump"
                aria-label="Перейти к разделу вкладки"
                onchange={(event) => {
                  const select = event.currentTarget;
                  const key = select.value;
                  select.value = "";
                  void jumpToSection(key);
                }}
              >
                <option value="" disabled selected>К разделу</option>
                {#each Object.entries(TAB_SECTIONS[activeTab]) as [key, title] (key)}
                  <option value={key}>{title}</option>
                {/each}
              </select>
              <button
                type="button"
                class="stage-fold-btn"
                aria-label={activeTabAnyOpen ? "Свернуть все разделы вкладки" : "Развернуть все разделы вкладки"}
                title={activeTabAnyOpen ? "Свернуть все разделы вкладки" : "Развернуть все разделы вкладки"}
                onclick={toggleAllSectionsInActiveTab}
              >
                <span class="stage-fold-ico" class:collapsed={!activeTabAnyOpen} aria-hidden="true">
                  <Icon name="chevron-down" size={13} />
                </span>
                <span class="stage-fold-label">{activeTabAnyOpen ? "Свернуть все" : "Развернуть все"}</span>
              </button>
            </div>
          {/if}
  {#if shouldRenderTab("privacy")}
            <div class="stage-section">
              <div class="card-group">
                <div class="pref-row wrap ghost-master-row ghost-hero-row" data-search-notes="невидимка призрак ghost mode галочки прочтение скрытие онлайн набор">
                  <div class="ghost-hero-left">
                    <span class="ghost-master-ico cat-badge md tone-violet" aria-hidden="true">
                      <Icon name="ghost" size={16} />
                    </span>
                    <div class="ghost-hero-copy">
                      <span class="pref-title">Ghost Mode</span>
                      <span
                        class="ghost-status-text ghost-status-pill"
                        class:on={ghostModeState.state === "on"}
                        class:partial={ghostModeState.state === "partial"}
                        class:loading={ghostModeState.state === "loading"}
                        id="ghost-master-status-note"
                        role="status"
                      >
                        {ghostModeState.statusLabel}{ghostModeState.statusDetail ? ` · ${ghostModeState.statusDetail}` : ""}
                      </span>
                      <span class="ghost-scope-line" id="ghost-master-scope-note">
                        {ghostTargetScopeLine}
                      </span>
                    </div>
                  </div>
                  <div class="ghost-master-controls">
                    {#if !expanded.ghost}
                      <button
                        type="button"
                        class="ghost-configure-btn"
                        aria-expanded={false}
                        onclick={() => {
                          ghostScope = currentAccountHasOverride ? "account" : "global";
                          setPrivacyOpen("ghost", true);
                        }}
                      >
                        Настроить ›
                      </button>
                    {/if}
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={expanded.ghost}
                      aria-label={expanded.ghost ? "Свернуть Ghost Мод" : "Развернуть Ghost Мод"}
                      data-search-notes="Свернуть Ghost Мод Развернуть Ghost Мод"
                      onclick={() => togglePrivacySection("ghost")}
                    >
                      <span class="ghost-chevron-ico" class:open={expanded.ghost} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                    <label
                      class="ghost-master-switch"
                      aria-label={ghostModeState.actionAriaLabel}
                      title={ghostModeState.source === "account"
                        ? "Переключает только тройку (прочтение, набор, онлайн) этого аккаунта"
                        : ghostModeState.source === "global"
                          ? "Переключает только тройку (прочтение, набор, онлайн) по умолчанию"
                          : ghostModeState.statusLabel}
                    >
                      <input
                        bind:this={ghostMasterInputEl}
                        type="checkbox"
                        class="sr-only-input"
                        checked={ghostMasterOn}
                        disabled={ghostMasterBusy || ghostModeState.toggleAction === "none"}
                        aria-describedby="ghost-master-status-note ghost-master-scope-note"
                        onchange={() => toggleGhostMaster()}
                      />
                      <span
                        class="os-switch"
                        class:on={ghostMasterOn}
                        class:partial={ghostModeState.state === "partial"}
                        aria-hidden="true"
                      ></span>
                    </label>
                  </div>
                </div>

                {#if ghostModeState.state === "partial"}
                  <div class="ghost-partial-bar" role="group" aria-label="Быстрые действия для частичного Ghost Mode">
                    <button
                      type="button"
                      class="ghost"
                      disabled={ghostMasterBusy}
                      onclick={() => void applyGhostTriple(false)}
                    >
                      Выключить все три
                    </button>
                    <button
                      type="button"
                      class="ghost"
                      disabled={ghostMasterBusy}
                      onclick={() => void applyGhostTriple(true)}
                    >
                      Включить все три
                    </button>
                  </div>
                {/if}

                {#if ghostActionError}
                  <div class="ghost-action-banner err" role="alert">{ghostActionError}</div>
                {:else if ghostActionNoticeText}
                  <div class="ghost-action-banner ok" role="status">{ghostActionNoticeText}</div>
                {/if}

                {#if pendingPrivacyPreset && pendingPresetDef}
                  <div class="preset-confirm-box" role="region" aria-label="Подтверждение профиля приватности">
                    <div class="preset-confirm-title">
                      Применить набор «{pendingPresetDef.label}»?
                    </div>
                    <p class="preset-confirm-target" data-testid="preset-confirm-target">
                      <strong>Получатель:</strong> {pendingPresetRecipientLabel}
                    </p>
                    <p class="preset-confirm-desc">
                      {pendingPrivacyPresetScope === "account"
                        ? "Будут изменены параметры только для выбранного аккаунта (общие настройки, истории и затирание не затрагиваются):"
                        : "Будут изменены общие настройки (проверка и блокировка выполняются в Rust):"}
                    </p>
                    <ul class="preset-confirm-list">
                      {#each pendingPresetDiff as change (change.key)}
                        <li>
                          <strong>{change.label}:</strong> {change.from ? "вкл" : "выкл"} → {change.to ? "вкл" : "выкл"}
                          {#if change.scope === "global" && change.key === "shredBeforeDelete"}
                            <span class="dim">(для всех аккаунтов)</span>
                          {/if}
                        </li>
                      {/each}
                    </ul>
                    {#if pendingPrivacyPresetScope === "global" && currentAccountHasOverride}
                      <p class="preset-confirm-note">
                        Для текущего аккаунта задан индивидуальный профиль — набор изменит значения «По умолчанию» и не перезапишет профиль этого аккаунта.
                      </p>
                    {/if}
                    {#if pendingPresetDef.requiresConfirm}
                      <p class="preset-confirm-warn">
                        Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
                      </p>
                    {/if}
                    <div class="preset-confirm-actions">
                      <button type="button" class="ghost" onclick={() => (pendingPrivacyPreset = null)}>
                        Отмена
                      </button>
                      <button
                        type="button"
                        class="primary"
                        disabled={isAnyFieldBusy(
                          privacyBusyFields,
                          pendingPrivacyPresetScope === "account" ? pendingPrivacyPresetSlot : "global",
                          pendingPrivacyPresetScope === "account"
                            ? ALL_ACCOUNT_PRIVACY_LOCK_FIELDS
                            : presetOwnedFields(pendingPrivacyPreset, pendingPrivacyPresetScope),
                        ) || (pendingPrivacyPresetScope === "account" && (privacyBusyBySlot[pendingPrivacyPresetSlot] ?? 0) > 0)}
                        onclick={() => void confirmPrivacyPreset()}
                      >
                        Применить «{pendingPresetDef.label}»
                      </button>
                    </div>
                  </div>
                {/if}

                <div class="smooth-collapse" class:open={expanded.ghost} data-search-key="ghost" inert={!expanded.ghost}>
                  <div class="smooth-collapse-inner">
                    <div class="scope-bar-row">
                      <div class="scope-bar" role="tablist" aria-label="Область Ghost Мода" aria-orientation="horizontal">
                        <button
                          type="button"
                          role="tab"
                          id="ghost-scope-tab-global"
                          class="scope-tab"
                          class:on={ghostScope === "global"}
                          aria-selected={ghostScope === "global"}
                          aria-controls="ghost-scope-panel-global"
                          tabindex={ghostScope === "global" ? 0 : -1}
                          onkeydown={(e) => onNestedTabKeydown(e, ["global", "account"] as const, ghostScope, chooseGhostScope, "ghost-scope-tab")}
                          onclick={() => chooseGhostScope("global")}
                        >
                          По умолчанию
                        </button>
                        <button
                          type="button"
                          role="tab"
                          id="ghost-scope-tab-account"
                          class="scope-tab"
                          class:on={ghostScope === "account"}
                          aria-selected={ghostScope === "account"}
                          aria-controls="ghost-scope-panel-account"
                          tabindex={ghostScope === "account" ? 0 : -1}
                          onkeydown={(e) => onNestedTabKeydown(e, ["global", "account"] as const, ghostScope, chooseGhostScope, "ghost-scope-tab")}
                          onclick={() => chooseGhostScope("account")}
                        >
                          <span>Этот аккаунт</span>
                          {#if ghostOverrideCount > 0}
                            <span class="scope-badge">{ghostOverrideCount}</span>
                          {/if}
                        </button>
                      </div>
                    </div>
                    {#if ghostScope === "global" || isSearching}
                      <div role="tabpanel" id="ghost-scope-panel-global" aria-labelledby="ghost-scope-tab-global">
                      <p class="ghost-inherit-banner" role="note">
                        Действует на аккаунты без своего профиля.
                        {#if ghostOverrideCount > 0}
                          У {ghostOverrideCount} аккаунтов заданы отдельные профили — общие правки их не перезаписывают.
                        {/if}
                      </p>
                      <div class="ghost-preset-bar">
                        <span class="ghost-preset-title">Набор параметров приватности</span>
                        <div class="privacy-presets" role="group" aria-label="Набор параметров приватности">
                          {#each PRIVACY_PRESET_DEFS as def (def.id)}
                            <button
                              type="button"
                              class="preset-chip"
                              class:on={activePresetId === def.id && activePresetScope === "global"}
                              aria-pressed={activePresetId === def.id && activePresetScope === "global"}
                              aria-expanded={pendingPrivacyPreset === def.id && pendingPrivacyPresetScope === "global"}
                              disabled={presetsDisabled}
                              use:squish={{ dragPull: true, scale: 0.94 }}
                              onclick={() => requestPrivacyPreset(def.id, "global")}
                            >{def.label}</button>
                          {/each}
                          {#if activePresetId === "custom" && activePresetScope === "global"}
                            <span class="ghost-preset-custom" role="status">Свой</span>
                          {/if}
                        </div>
                      </div>
                      <div class="ghost-subhead">Тройка Ghost Mode (по умолчанию)</div>
                    <div class="pref-grid-3">
                      <label class="pref-row compact" data-search-notes="невидимка призрак галочки прочтение двойные галочки read receipts">
                        <span class="pref-copy">
                          <span class="pref-title">Не отправлять прочтения</span>
                          <span class="pref-note">Скрывает галочки прочтения при открытии чатов</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Не отправлять прочтения"
                          checked={privacy?.ghostRead ?? false}
                          disabled={isFieldBusy(privacyBusyFields, "global", "ghostRead")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "ghostRead") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("ghostRead", event.currentTarget.checked, event)}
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
                          disabled={isFieldBusy(privacyBusyFields, "global", "ghostTyping")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "ghostTyping") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("ghostTyping", event.currentTarget.checked, event)}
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
                          disabled={isFieldBusy(privacyBusyFields, "global", "ghostOnline")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "ghostOnline") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("ghostOnline", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostOnline ?? false} aria-hidden="true"></span>
                      </label>
                    </div>

                    <div class="ghost-subhead">Для всех аккаунтов</div>
                    <div class="pref-grid-3">
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Скрывать просмотр Stories</span>
                          <span class="pref-note">Жёстко блокирует отправку просмотра Stories в Rust (для всех аккаунтов)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Скрывать просмотр Stories"
                          checked={privacy?.ghostStories ?? false}
                          onchange={(event) => ontoggleSetting("ghostStories", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostStories ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Спрашивать перед Story</span>
                          <span class="pref-note">Предупреждать, если скрытый просмотр Stories выключен</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Спрашивать перед Story"
                          checked={prefs.warnStoryWithoutGhost}
                          onchange={(event) => {
                            prefs.warnStoryWithoutGhost = event.currentTarget.checked;
                            saveSettings();
                          }}
                        />
                        <span class="os-switch" class:on={prefs.warnStoryWithoutGhost} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Читать при ответе</span>
                          <span class="pref-note">Снимает невидимку для чата при отправке сообщения (для всех аккаунтов)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Читать при ответе"
                          checked={privacy?.ghostReadOnReply ?? false}
                          onchange={(event) => ontoggleSetting("ghostReadOnReply", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostReadOnReply ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Читать при реакции</span>
                          <span class="pref-note">Отмечает чат прочитанным после постановки реакции (для всех аккаунтов)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Читать при реакции"
                          checked={privacy?.ghostReadOnReact ?? false}
                          onchange={(event) => ontoggleSetting("ghostReadOnReact", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostReadOnReact ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact">
                        <span class="pref-copy">
                          <span class="pref-title">Читать голосовые</span>
                          <span class="pref-note">Отправлять отметку прослушивания голосовых и кружков (для всех аккаунтов)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Читать голосовые"
                          checked={privacy?.ghostReadOnVoice ?? false}
                          onchange={(event) => ontoggleSetting("ghostReadOnVoice", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.ghostReadOnVoice ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact" data-search-notes="читать после отправки показывать прочтение после ответа">
                        <span class="pref-copy">
                          <span class="pref-title">Показывать прочтение после ответа</span>
                          <span class="pref-note">Отмечает сообщения прочитанными только после отправки ответа (значение по умолчанию)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Показывать прочтение после ответа"
                          checked={privacy?.markReadAfterSend ?? false}
                          onchange={(event) => ontoggleSetting("markReadAfterSend", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.markReadAfterSend ?? false} aria-hidden="true"></span>
                      </label>
                    </div>
                      </div>
                    {/if}
                    {#if ghostScope === "account" || isSearching}
                      <div class="scope-body" role="tabpanel" id="ghost-scope-panel-account" aria-labelledby="ghost-scope-tab-account">
                        {#if isValidPrivacySlot(activePresetSlot) && privacy}
                          <div class="ghost-preset-bar">
                            <span class="ghost-preset-title">Набор параметров приватности ({formatPrivacyRecipient(activePresetSlot, "account")})</span>
                            <div class="privacy-presets" role="group" aria-label="Набор параметров приватности аккаунта">
                              {#each PRIVACY_PRESET_DEFS as def (def.id)}
                                <button
                                  type="button"
                                  class="preset-chip"
                                  class:on={activePresetId === def.id && activePresetScope === "account"}
                                  aria-pressed={activePresetId === def.id && activePresetScope === "account"}
                                  aria-expanded={pendingPrivacyPreset === def.id && pendingPrivacyPresetScope === "account"}
                                  disabled={presetsDisabled}
                                  use:squish={{ dragPull: true, scale: 0.94 }}
                                  onclick={() => requestPrivacyPreset(def.id, "account")}
                                >{def.label}</button>
                              {/each}
                              {#if activePresetId === "custom" && activePresetScope === "account"}
                                <span class="ghost-preset-custom" role="status">Свой</span>
                              {/if}
                            </div>
                          </div>
                        {/if}
                        <PrivacySecuritySection
                          section="ghost"
                          embedded={true}
                          searchOnly={searchScanning && activeTab !== "privacy"}
                          {privacy}
                          {accounts}
                          activeSlot={accountSlot}
                          selectedSlot={selectedPrivacySlot}
                          onselectslot={selectPrivacySlot}
                          busySlots={privacyBusyBySlot}
                          onbusySlotChange={setPrivacySlotBusy}
                          busyFieldsMap={privacyBusyFields}
                          onbusyFieldsChange={handleChildBusyFields}
                          streamerActive={isStreamerMasked}
                          {securityStatus}
                          {onprivacyUpdated}
                          {onsecurityUpdated}
                        />
                        <div class="ghost-subhead">Для всех аккаунтов (не зависит от профиля)</div>
                        <div class="pref-row compact">
                          <span class="pref-copy">
                            <span class="pref-title">Скрывать просмотр историй</span>
                            <span class="pref-note">Настраивается во вкладке «По умолчанию» и действует на все аккаунты</span>
                          </span>
                          <span class="ghost-status-pill" class:on={ghostModeState.globalFeatures.ghostStories}>
                            {ghostModeState.globalFeatures.ghostStories ? "Включено" : "Выключено"}
                          </span>
                        </div>
                      </div>
                    {/if}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section" data-search-notes="сохранение удаление анти-удаление anti-delete исчезающие медиа view-once ttl кэш удалённых чатов затирание shred">
              <div class="card-group">
                <div
                  class="pref-row wrap ghost-master-row accordion-head-row"
                  role="button"
                  tabindex="0"
                  aria-expanded={expanded.retention}
                  onclick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    togglePrivacySection("retention");
                  }}
                  onkeydown={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      togglePrivacySection("retention");
                    }
                  }}
                >
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico cat-badge md tone-rose" aria-hidden="true">
                      <Icon name="archive" size={16} />
                    </span>
                    <span class="pref-title">Сохранение и удаление</span>
                    <span
                      class="ghost-status-pill"
                      class:on={Boolean(privacy?.saveDeleted || privacy?.saveTtl || privacy?.cacheRemovedChats || privacy?.shredBeforeDelete)}
                    >
                      {privacy?.saveDeleted || privacy?.saveTtl || privacy?.cacheRemovedChats || privacy?.shredBeforeDelete ? "Включено" : "Выкл"}
                    </span>
                  </div>
                  <div class="ghost-master-controls">
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={expanded.retention}
                      aria-label={expanded.retention ? "Свернуть Сохранение и удаление" : "Развернуть Сохранение и удаление"}
                      data-search-notes="Свернуть Сохранение и удаление Развернуть Сохранение и удаление"
                      onclick={() => togglePrivacySection("retention")}
                    >
                      <span class="ghost-chevron-ico" class:open={expanded.retention} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={expanded.retention} data-search-key="retention" inert={!expanded.retention}>
                  <div class="smooth-collapse-inner">
                    <p class="dim hint w02-always-warn" role="note">
                      Область: значения по умолчанию для аккаунтов без своего профиля («Затирание» — для всех аккаунтов). Эти режимы нарушают условия Telegram API и могут привести к бану аккаунта.
                    </p>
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
                          disabled={isFieldBusy(privacyBusyFields, "global", "saveDeleted")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "saveDeleted") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("saveDeleted", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.saveDeleted ?? false} aria-hidden="true"></span>
                      </label>
                      <label class="pref-row compact" data-search-notes="исчезающие медиа view-once ttl однократного просмотра">
                        <span class="pref-copy">
                          <span class="pref-title">Сохранять фото и видео однократного просмотра</span>
                          <span class="pref-note">Фиксирует исчезающие медиа с таймером до удаления</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Сохранять фото и видео однократного просмотра"
                          data-search-notes={privacy?.saveTtl ? undefined : "Авто-сохранение View-Once в Downloads/project_alpha/View Once"}
                          data-search-hint="Настройка загрузки View-Once доступна при сохранении фото и видео однократного просмотра."
                          checked={privacy?.saveTtl ?? false}
                          disabled={isFieldBusy(privacyBusyFields, "global", "saveTtl")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "saveTtl") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("saveTtl", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.saveTtl ?? false} aria-hidden="true"></span>
                      </label>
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
                          disabled={isFieldBusy(privacyBusyFields, "global", "cacheRemovedChats")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "cacheRemovedChats") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("cacheRemovedChats", event.currentTarget.checked, event)}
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
                          <span class="pref-note">Заменяет текст на короткие символы перед удалением у всех (для всех аккаунтов)</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          checked={privacy?.shredBeforeDelete ?? false}
                          disabled={isFieldBusy(privacyBusyFields, "global", "shredBeforeDelete")}
                          aria-busy={isFieldBusy(privacyBusyFields, "global", "shredBeforeDelete") || undefined}
                          onchange={(event) => void toggleGlobalSettingWithLock("shredBeforeDelete", event.currentTarget.checked, event)}
                        />
                        <span class="os-switch" class:on={privacy?.shredBeforeDelete ?? false} aria-hidden="true"></span>
                      </label>
                    </div>
                    {#if privacy?.saveTtl}
                      <label class="pref-row compact sub-dependent-row">
                        <span class="pref-copy">
                          <span class="pref-title">Авто-сохранение View-Once в Downloads/project_alpha/View Once</span>
                          <span class="pref-note">Сохраняет входящие исчезающие фото и видео прямо в папку загрузок</span>
                        </span>
                        <input
                          type="checkbox"
                          class="sr-only-input"
                          aria-label="Авто-сохранение View-Once в Downloads/project_alpha/View Once"
                          checked={prefs.autoSaveTtlDownloads}
                          onchange={(event) => {
                            prefs.autoSaveTtlDownloads = event.currentTarget.checked;
                            saveSettings();
                          }}
                        />
                        <span class="os-switch" class:on={prefs.autoSaveTtlDownloads} aria-hidden="true"></span>
                      </label>
                    {/if}
                  </div>
                </div>
              </div>
            </div>

            <div class="stage-section" data-search-notes="безопасность pin код-пароль блокировка скрытые аккаунты panic">
              <div class="card-group">
                <div
                  class="pref-row wrap ghost-master-row accordion-head-row"
                  role="button"
                  tabindex="0"
                  aria-expanded={expanded.access}
                  onclick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    togglePrivacySection("access");
                  }}
                  onkeydown={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      togglePrivacySection("access");
                    }
                  }}
                >
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico cat-badge md tone-indigo" aria-hidden="true">
                      <Icon name="lock" size={16} />
                    </span>
                    <span class="pref-title">Безопасность · PIN и блокировка</span>
                    <span class="ghost-status-pill" class:on={passcodeState.enabled || Boolean(securityStatus?.hasPin)}>
                      {passcodeState.enabled || securityStatus?.hasPin ? "Настроен" : "Выкл"}
                    </span>
                  </div>
                  <div class="ghost-master-controls">
                    <button
                      type="button"
                      class="ghost-chevron-btn"
                      aria-expanded={expanded.access}
                      aria-label={expanded.access ? "Свернуть Доступ и приватность" : "Развернуть Доступ и приватность"}
                      data-search-notes="Свернуть Доступ и приватность Развернуть Доступ и приватность"
                      onclick={() => togglePrivacySection("access")}
                    >
                      <span class="ghost-chevron-ico" class:open={expanded.access} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={expanded.access} data-search-key="access" inert={!expanded.access}>
                  <div class="smooth-collapse-inner">
                <div class="scope-bar-row">
                  <div class="scope-bar" role="tablist" aria-label="Режим защиты доступа" aria-orientation="horizontal">
                    <button
                      type="button"
                      role="tab"
                      id="access-tab-passcode"
                      class="scope-tab"
                      class:on={securitySubTab === "passcode"}
                      aria-selected={securitySubTab === "passcode"}
                      aria-controls="access-panel-passcode"
                      tabindex={securitySubTab === "passcode" ? 0 : -1}
                      onkeydown={(e) => onNestedTabKeydown(e, ["passcode", "hidden"] as const, securitySubTab, (next) => { securitySubTab = next; if (next !== "passcode") confirmDisablePasscode = false; }, "access-tab")}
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
                      id="access-tab-hidden"
                      class="scope-tab"
                      class:on={securitySubTab === "hidden"}
                      aria-selected={securitySubTab === "hidden"}
                      aria-controls="access-panel-hidden"
                      tabindex={securitySubTab === "hidden" ? 0 : -1}
                      onkeydown={(e) => onNestedTabKeydown(e, ["passcode", "hidden"] as const, securitySubTab, (next) => { securitySubTab = next; if (next !== "passcode") confirmDisablePasscode = false; }, "access-tab")}
                      onclick={() => {
                        securitySubTab = "hidden";
                        confirmDisablePasscode = false;
                      }}
                    >
                      <span>Скрытые аккаунты (PIN)</span>
                      {#if securityStatus?.hasPin}
                        <span class="scope-dot" aria-hidden="true"></span>
                      {/if}
                    </button>
                  </div>
                </div>

                {#if securitySubTab === "passcode" || isSearching}
                  <div role="tabpanel" id="access-panel-passcode" aria-labelledby="access-tab-passcode">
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
                            aria-expanded={confirmDisablePasscode}
                            onclick={() => (confirmDisablePasscode = true)}
                          >
                            Отключить код-пароль
                          </button>
                        </div>
                      {/if}
                    </div>
                    {#if passcodeState.enabled && confirmDisablePasscode}
                      <div class="passcode-confirm-box" role="region" aria-label="Подтверждение отключения код-пароля">
                        <p class="passcode-confirm-text">
                          Отключить защиту код-паролем? Приложение перестанет запрашивать PIN при запуске и при автоблокировке.{passcodeState.hasPanicCode ? " Настроенный код паники также будет удалён." : ""}
                        </p>
                        <div class="inline-row">
                          <button
                            type="button"
                            class="ghost"
                            disabled={passcodeBusy}
                            onclick={() => (confirmDisablePasscode = false)}
                          >
                            Отмена
                          </button>
                          <button
                            type="button"
                            class="danger"
                            disabled={passcodeBusy}
                            onclick={removePinSettings}
                          >
                            {passcodeBusy ? "Отключение…" : "Подтвердить отключение"}
                          </button>
                        </div>
                      </div>
                    {/if}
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
                          disabled={passcodeBusy}
                          value={String(passcodeState.autoLockMinutes)}
                          onchange={async (e) => {
                            const mins = Number(e.currentTarget.value) as AutoLockMinutes;
                            if (!passcodeState.enabled) {
                              passcodeState = { ...passcodeState, autoLockMinutes: mins };
                              return;
                            }
                            if (passcodeBusy) return;
                            passcodeBusy = true;
                            try {
                              const next = await setPasscodeAutoLock(mins);
                              passcodeState = next;
                              onpasscodeChanged?.(next);
                            } catch (err) {
                              passcodeState = getPasscodeState();
                              showToast(err instanceof Error ? err.message : String(err), "error");
                            } finally {
                              passcodeBusy = false;
                            }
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
                  </div>
                {/if}

                {#if securitySubTab === "hidden" || isSearching}
                  <div class="scope-body" role="tabpanel" id="access-panel-hidden" aria-labelledby="access-tab-hidden">
                    <PrivacySecuritySection
                      section="security"
                      embedded={true}
                      searchOnly={searchScanning && activeTab !== "privacy"}
                      {privacy}
                      {accounts}
                      activeSlot={accountSlot}
                      streamerActive={isStreamerMasked}
                      {securityStatus}
                      {onprivacyUpdated}
                      {onsecurityUpdated}
                    />
                  </div>
                {/if}

                <div class="sec-divider-head">Экран и номер телефона</div>
                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Режим стримера (Ctrl+Shift+P)</span>
                    <span class="pref-note">Мгновенно скрывает превью, аватарки, телефоны и уведомления</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    aria-label="Режим стримера"
                    checked={prefs.streamerMode || (privacy?.streamerMode ?? false)}
                    onchange={(event) => {
                      ontoggleSetting("streamerMode", event.currentTarget.checked, event);
                    }}
                  />
                  <span class="os-switch" class:on={prefs.streamerMode || (privacy?.streamerMode ?? false)} aria-hidden="true"></span>
                </label>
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
                  aria-expanded={expanded.protection}
                  onclick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    togglePrivacySection("protection");
                  }}
                  onkeydown={(e) => {
                    if ((e.target as HTMLElement | null)?.closest("button, input, label, select")) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      togglePrivacySection("protection");
                    }
                  }}
                >
                  <div class="ghost-master-left">
                    <span class="ghost-master-ico cat-badge md tone-emerald" aria-hidden="true">
                      <Icon name="shield-check" size={16} />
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
                          setPrivacyOpen("protection", true);
                        }}
                      >Базовая</button>
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={shieldPreset === "strict"}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => {
                          applyShieldPreset("strict");
                          setPrivacyOpen("protection", true);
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
                      aria-expanded={expanded.protection}
                      aria-label={expanded.protection ? "Свернуть Защиту" : "Развернуть Защиту"}
                      data-search-notes="Свернуть Защиту Развернуть Защиту"
                      onclick={() => togglePrivacySection("protection")}
                    >
                      <span class="ghost-chevron-ico" class:open={expanded.protection} aria-hidden="true">
                        <Icon name="chevron-down" size={14} />
                      </span>
                    </button>
                  </div>
                </div>

                <div class="smooth-collapse" class:open={expanded.protection} data-search-key="protection" inert={!expanded.protection}>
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
                    {@render settingSwitch("cleanUrlsOnSend")}
                  </label>
                  <label id="settings-exif" class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Очищать метаданные фото (EXIF / GPS)</span>
                      <span class="pref-note">Без перекодирования удаляет EXIF, GPS и XMP из JPEG, PNG и WebP</span>
                    </span>
                    {@render settingSwitch("stripMediaMetadata")}
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Автообновление при запуске Telegram</span>
                      <span class="pref-note">Подтягивает свежие правила очистки ссылок при старте</span>
                    </span>
                    {@render settingSwitch("autoUpdateTrackingFilter")}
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
                    <span class="pref-title" data-search-notes="фильтр трекеров">Фильтр трекинга{filterDate ? ` от ${filterDate}` : ""}</span>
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
                    aria-expanded={expanded.allowlist}
                    onclick={() => togglePrivacySection("allowlist")}
                  >
                    <span>Разрешённые домены ({prefs.linkGuardAllowlist.length})</span>
                    <span class="pref-details-chevron" class:open={expanded.allowlist} aria-hidden="true">
                      <Icon name="arrow-down" size={14} />
                    </span>
                  </button>
                  <div class="smooth-collapse" class:open={expanded.allowlist} data-search-key="allowlist" inert={!expanded.allowlist}>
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
                          <span class="pref-note" data-essential="true">Список разрешённых доменов пуст.</span>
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
                  {@render settingSwitch("adBlockEnabled")}
                </label>

                <details class="pref-details regex-filter-box" ontoggle={(e) => { if (e.currentTarget.open) void ensureRegexPacks(); }}>
                  <summary class="pref-details-summary">
                    <span>Rust Regex-фильтр спама и рекламы</span>
                    <span class="pref-note" data-essential="true">{(prefs.adRegexPresets?.length ?? 0) + (prefs.adRegexCustom?.length ?? 0)} акт.</span>
                    <span class="pref-details-chevron" aria-hidden="true">▾</span>
                  </summary>
                  <div class="regex-filter-body">
                    <p class="pref-note">Линейный движок Rust regex (защита от ReDoS). Скрытые сообщения остаются доступными по кнопке раскрытия.</p>
                    {#if regexPacksLoading}
                      <span class="pref-note" role="status">Загрузка наборов правил…</span>
                    {:else if regexPacksError}
                      <div class="inline-row">
                        <span class="regex-probe-err" role="alert">Не удалось загрузить наборы правил</span>
                        <button type="button" class="ghost regex-retry" onclick={() => void ensureRegexPacks()}>Повторить</button>
                      </div>
                    {:else if regexPacks.length > 0}
                      <div class="pref-grid-2">
                        {#each regexPacks as pack (pack.id)}
                          {@const activePack = (prefs.adRegexPresets ?? []).includes(pack.id)}
                          <label class="pref-row compact">
                            <span class="pref-copy">
                              <span class="pref-title">{pack.title}</span>
                              <span class="pref-note">{pack.description}</span>
                            </span>
                            <input
                              type="checkbox"
                              class="sr-only-input"
                              checked={activePack}
                              onchange={(e) => toggleRegexPreset(pack.id, e.currentTarget.checked)}
                            />
                            <span class="os-switch" class:on={activePack} aria-hidden="true"></span>
                          </label>
                        {/each}
                      </div>
                    {/if}
                    <label class="regex-field">
                      <span class="pref-title">Свои правила (по одному regex на строку)</span>
                      <textarea
                        class="os-input regex-textarea"
                        rows="3"
                        placeholder={"(?i)промокод\\s+[A-Z0-9]{4,}"}
                        bind:value={regexCustomText}
                        oninput={scheduleRegexCustomCommit}
                        onblur={commitRegexCustom}
                      ></textarea>
                      {#if regexOversizedCount > 0}
                        <span class="regex-probe-err">
                          {regexOversizedCount} правил(а) длиннее 512 символов — будут отклонены фильтром.
                        </span>
                      {/if}
                    </label>
                    <div class="regex-probe-row">
                      <input
                        type="text"
                        class="os-input"
                        aria-label="Проверить текст на совпадение с regex-правилами"
                        placeholder="Проверить текст на совпадение…"
                        bind:value={regexProbeText}
                        oninput={invalidateRegexProbe}
                        onkeydown={(e) => {
                          if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.repeat) return;
                          e.preventDefault();
                          void runRegexProbe();
                        }}
                      />
                      <button type="button" class="ghost compact-reset" disabled={regexProbeBusy} onclick={() => void runRegexProbe()} use:squish>
                        {regexProbeBusy ? "Проверка…" : "Тест"}
                      </button>
                    </div>
                    {#if regexProbeResult}
                      {@const hit = regexProbeResult.matches[0]}
                      <div class="regex-probe-out" role="status" class:matched={hit?.matched}>
                        {#if hit?.matched}
                          Совпадение: <code>{hit.rule}</code>{hit.packId ? ` (${hit.packId})` : ""}
                        {:else}
                          Не сработало ({regexProbeResult.compiledCount} правил проверено)
                        {/if}
                      </div>
                      {#if regexProbeResult.errors.length > 0}
                        <div class="regex-probe-err">
                          Ошибки правил: {regexProbeResult.errors.map((e) => `${e.rule}: ${e.error}`).join("; ")}
                        </div>
                      {/if}
                    {/if}
                  </div>
                </details>

                <div class="pref-details">
                  <button
                    type="button"
                    class="pref-details-summary"
                    aria-expanded={expanded.adblock}
                    onclick={() => togglePrivacySection("adblock")}
                  >
                    <span>Ключевые слова и белый список ({prefs.adBlockWhitelist.length})</span>
                    <span class="pref-details-chevron" class:open={expanded.adblock} aria-hidden="true">
                      <Icon name="arrow-down" size={14} />
                    </span>
                  </button>
                  <div class="smooth-collapse" class:open={expanded.adblock} data-search-key="adblock" inert={!expanded.adblock}>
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
                  {@render settingSwitch("scamRegistryEnabled")}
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
                          aria-label="Импорт JSON локального реестра мошенников"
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
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Скрывать сообщения заблокированных</span><span class="pref-note">Прячет сообщения от пользователей из чёрного списка</span></span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      checked={Boolean(privacy?.hideBlockedMessages)}
                      onchange={(event) => ontoggleSetting("hideBlockedMessages", event.currentTarget.checked, event)}
                    />
                    <span class="os-switch" class:on={privacy?.hideBlockedMessages} aria-hidden="true"></span>
                  </label>
                  <label class="pref-row compact" class:dimmed={!privacy?.hideBlockedMessages}>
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
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Скрывать ботов в чёрном списке</span><span class="pref-note">Скрывает сообщения и упоминания заблокированных ботов</span></span>
                    {@render settingSwitch("hideBotsInBlacklist")}
                  </label>
                  <div class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Список заблокированных</span><span class="pref-note">Управление локальным чёрным списком пользователей и ботов</span></span>
                    <button
                      type="button"
                      class="ghost compact-reset"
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
            </div>
          {/if}
  {#if shouldRenderTab("appearance")}
            <SettingsAccordionCard
              id="appearance-text"
              searchKey="appearance-text"
              searchNotes="ночной режим тема светлая тёмная размер текста шрифт масштаб"
              title="Тема и размер текста"
              subtitle="Ночной режим и масштаб текста от 80 до 200%"
              icon="palette"
              tone="violet"
              pill={prefs.textScalePct + "%"}
              open={isSectionOpen("appearance-text")}
              ontoggle={() => toggleSection("appearance-text")}
            >
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title" data-search-notes="тёмная тема светлая тема">Ночной режим</span>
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
                      <span class="pref-note" data-essential="true">{prefs.textScalePct}%</span>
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
                      use:rangeFill={prefs.textScalePct}
                      aria-valuetext="{prefs.textScalePct}%"
                      type="range"
                      min={MIN_TEXT_SCALE_PCT}
                      max={MAX_TEXT_SCALE_PCT}
                      step="1"
                      value={prefs.textScalePct}
                      oninput={(event) => setTextScalePct(Number(event.currentTarget.value), false)}
                      onchange={(event) => setTextScalePct(Number(event.currentTarget.value), true)}
                    />
                    <div class="chip-row">
                      {#each [80, 100, 125, 150, 200] as pct (pct)}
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
            </SettingsAccordionCard>
            <TelegramAppearance {theme} bind:undo={undoTelegramAppearance} />
            <WallpaperPattern {theme} />
            <div class="stage-section">
              <div
                class="preview-stage"
                data-theme={theme}
                data-atm={prefs.atmosphere}
                data-accent={prefs.accentPalette}
                data-icon-tint={prefs.iconTint}
                style:--bubble-radius={previewBubbleRadius}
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
                <span class="stage-orb orb-a" aria-hidden="true"></span>
                <span class="stage-orb orb-b" aria-hidden="true"></span>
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
                  <g class="wave-grid" stroke="currentColor" stroke-width="1.2">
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
                    <Icon name="heart" pack={prefs.iconPack} size={16} strokeWidth={1.8} />
                    <Icon name="edit" pack={prefs.iconPack} size={16} strokeWidth={1.8} />
                    <Icon name="search" pack={prefs.iconPack} size={16} strokeWidth={1.8} />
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
                    <Icon name="send" pack={prefs.iconPack} size={17} strokeWidth={1.8} />
                  </div>
                </div>
              </div>
            </div>

            <SettingsAccordionCard
              id="appearance-glass"
              searchKey="appearance-glass"
              searchNotes="стекло прозрачность блики текстуры режим атмосфера фон акцентная палитра цвет dwm windows тонирование собеседник"
              title="Стекло, палитра и атмосфера"
              subtitle="Режим стекла, прозрачность, блики, атмосфера фона и акцентный цвет"
              icon="palette"
              tone="violet"
              pill={appearanceGlassPill}
              pillActive={prefs.highQuality}
              open={isSectionOpen("appearance-glass")}
              ontoggle={() => toggleSection("appearance-glass")}
            >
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
                  {@render settingSwitch("highQuality", commitVisual)}
                </label>

              <div class="sec-divider-head">Режим стекла</div>
              <div class="acc-inner-pad">
                <div class="tier-list" class:dimmed={!prefs.highQuality} role="radiogroup" aria-label="Режим стекла">
                {#each TIERS as tier (tier.id)}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={prefs.glassTier === tier.id}
                    tabindex={prefs.glassTier === tier.id ? 0 : -1}
                    onkeydown={onVisualRadioKeydown}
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
              <div class:dimmed={!prefs.highQuality}>
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="glass-transparency-pct" class="pref-title">Прозрачность стекла</label>
                    <span class="text-scale-meta">
                      <span class="pref-note" data-essential="true">{prefs.glassTransparency}%</span>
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
                      use:rangeFill={prefs.glassTransparency}
                      aria-valuetext="{prefs.glassTransparency}%"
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
              <div class:dimmed={!prefs.highQuality}>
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
                      <span class="pref-note" data-essential="true">{prefs.glassGlareIntensity}%</span>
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
                      use:rangeFill={prefs.glassGlareIntensity}
                      aria-valuetext="{prefs.glassGlareIntensity}%"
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

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Стекло в цвет собеседника</span>
                      <span class="pref-note">Мягкое тонирование шапки, плеера и поля ввода</span>
                    </span>
                    {@render settingSwitch("peerTintedGlass", commitVisual)}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Акцентный фон профиля</span>
                      <span class="pref-note">Подсветка панели профиля и карточек в цвет аватарки</span>
                    </span>
                    {@render settingSwitch("profileAccentBackground", saveSettingsOnly)}
                  </label>
                </div>

              <div class="sec-divider-head">Атмосфера фона</div>
              <div class="acc-inner-pad">
                <div class="atm-group" role="radiogroup" aria-label="Атмосфера фона">
                  {#each ATMOSPHERE_OPTIONS as atm (atm.id)}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.atmosphere === atm.id}
                      tabindex={prefs.atmosphere === atm.id ? 0 : -1}
                      onkeydown={onVisualRadioKeydown}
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

              <div class="sec-divider-head">Акцентная палитра</div>
              <div class="acc-inner-pad">
                <div class="palette-grid" role="group" aria-label="Акцентная палитра">
                {#each ACCENT_PALETTES_UI as p (p.id)}
                  <button
                    type="button"
                    class="palette-swatch"
                    class:on={prefs.accentPalette === p.id}
                    aria-pressed={prefs.accentPalette === p.id}
                    use:squish={{ scale: 0.92 }}
                    onclick={() => {
                      prefs.systemAccentSync = false;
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
                    prefs.systemAccentSync = false;
                    prefs.accentPalette = "custom";
                    commitVisual();
                  }}
                >
                  <span
                    class="palette-dot custom-dot"
                    style:background={prefs.accentPalette === "custom" ? prefs.customAccentColor : undefined}
                    aria-hidden="true"
                  ></span>
                  <span class="palette-label" data-search-notes={prefs.accentPalette === "custom" ? undefined : "Выбрать свой цвет акцента HEX цвет акцента HEX-код цвета"}
                      data-search-hint="Для ввода HEX-кода выберите «Свой цвет».">Свой цвет</span>
                </button>
              </div>
              {#if prefs.accentPalette === "custom"}
                <div class="custom-palette-bar">
                  <GlassColorPicker
                    id="custom-accent-color"
                    value={prefs.customAccentColor}
                    label="Выбрать свой цвет акцента"
                    oninput={(hex) => setCustomAccentColor(hex, false)}
                    oncommit={(hex) => setCustomAccentColor(hex, true)}
                  />
                  <input
                    type="text"
                    class="custom-hex-input"
                    value={customHexDraft}
                    maxlength="7"
                    spellcheck="false"
                    aria-label="HEX цвет акцента"
                    oninput={(e) => handleCustomHexInput(e.currentTarget.value)}
                    onfocus={() => (editingHex = true)}
                    onblur={() => (editingHex = false)}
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
              {#if isWindowsDesktop()}
                <div class="card-group dwm-accent-row">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Системный акцент Windows</span>
                      <span class="pref-note">Подхватывать цвет акцента DWM при запуске и фокусе окна</span>
                    </span>
                    <input
                      type="checkbox"
                      class="sr-only-input"
                      aria-label="Системный акцент Windows"
                      disabled={syncingDwmAccent}
                      checked={prefs.systemAccentSync}
                      onchange={(e) => void toggleSystemAccentSync(e.currentTarget.checked)}
                    />
                    <span class="os-switch" class:on={prefs.systemAccentSync} aria-hidden="true"></span>
                  </label>
                </div>
              {/if}
              </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="appearance-icons"
              searchKey="appearance-icons"
              searchNotes="набор иконок эллада оттенок трей стиль пузырей скругление аватаров хвостики стикеры радиус"
              title="Иконки и стиль пузырей"
              subtitle="Набор иконок, оттенок, трей, скругление пузырей и аватаров"
              icon="star"
              tone="amber"
              pill={appearanceIconsPill}
              open={isSectionOpen("appearance-icons")}
              ontoggle={() => toggleSection("appearance-icons")}
            >
              <div class="sec-divider-bar">
                <span class="sec-divider-head">Набор иконок</span>
                <div class="segmented" role="radiogroup" aria-label="Оттенок иконок">
                  {#each ICON_TINT_OPTIONS as opt (opt.id)}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.iconTint === opt.id}
                      tabindex={prefs.iconTint === opt.id ? 0 : -1}
                      onkeydown={onVisualRadioKeydown}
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
                    tabindex={prefs.iconPack === pack.id ? 0 : -1}
                    onkeydown={onVisualRadioKeydown}
                    data-icon-pack={pack.id}
                    class="icon-pack-card"
                    class:on={prefs.iconPack === pack.id}
                    use:squish={{ scale: 0.97 }}
                    onclick={() => {
                      prefs.iconPack = pack.id;
                      commitVisual();
                    }}
                  >
                    <div class="icon-pack-preview" aria-hidden="true">
                      {#each ["menu", "archive", "music", "theme-day"] as const as sampleName, sampleIndex (sampleName)}
                        <span class="icon-pack-sample" style:--sample-index={sampleIndex}>
                          <Icon name={sampleName} pack={pack.id} size={16} strokeWidth={1.8} />
                        </span>
                      {/each}
                    </div>
                    <span class="icon-pack-title">{pack.label}</span>
                    <span class="icon-pack-note">{pack.caption}</span>
                  </button>
                {/each}
              </div>
              <div class="card-group icon-grad-card">
                <div class="pref-row compact wrap icon-grad-head">
                  <span class="pref-copy">
                    <span class="pref-title icon-grad-title-row">
                      <span>Градиент иконок · {THEME_LABEL[theme]}</span>
                      {#if resolvedIconGradient?.adjusted}
                        <span
                          class="icon-grad-badge"
                          title="Яркость автоматически откалибрована до WCAG ≥ 4.5:1 для читаемости иконок"
                        >
                          Контраст адаптирован
                        </span>
                      {/if}
                    </span>
                    <span class="pref-note">
                      {prefs.iconTint === "mono"
                        ? "Монохром скрывает цвет — выбор градиента включит «Акцент»"
                        : "Калибрует читаемость иконок, жидкого стекла и иридисцентных граней"}
                    </span>
                  </span>
                  <button
                    type="button"
                    class="ghost compact-reset"
                    aria-label="Сбросить градиент текущей темы"
                    disabled={!prefs.iconGradients[theme]}
                    use:squish={{ scale: 0.94 }}
                    onclick={() => {
                      prefs.iconGradients[theme] = null;
                      commitVisual();
                    }}
                  >
                    Сброс
                  </button>
                </div>

                <div
                  class="icon-grad-stage"
                  style:--ig-start={iconGradient[0]}
                  style:--ig-end={iconGradient[1]}
                >
                  <div
                    class="icon-grad-capsule glass-surface"
                    data-icon-tint={prefs.iconTint}
                    use:liquidGlass={{ radius: 20, tier: "capsule", chromatic: true }}
                    use:glassShine
                    aria-hidden="true"
                  >
                    {#each ["heart", "chat", "music", "star"] as const as previewName (previewName)}
                      <span class="icon-grad-glyph">
                        <Icon name={previewName} pack={prefs.iconPack} size={18} strokeWidth={1.8} />
                      </span>
                    {/each}
                  </div>
                </div>

                <div class="icon-grad-body">
                  <div class="icon-grad-presets" role="group" aria-label="Пресеты градиента иконок">
                    {#each ICON_GRADIENT_PRESETS as preset (preset.id)}
                      {@const pair = preset[theme]}
                      <button
                        type="button"
                        class="icon-grad-preset"
                        class:on={activeGradientPresetId === preset.id}
                        aria-pressed={activeGradientPresetId === preset.id}
                        use:squish={{ scale: 0.95 }}
                        onclick={() => applyIconGradientPair(pair[0], pair[1], true)}
                      >
                        <span
                          class="icon-grad-swatch"
                          style:background={`linear-gradient(135deg, ${pair[0]}, ${pair[1]})`}
                          aria-hidden="true"
                        ></span>
                        <span>{preset.label}</span>
                      </button>
                    {/each}
                  </div>

                  <div class="icon-grad-stops">
                    <div class="icon-grad-field">
                      <GlassColorPicker
                        value={iconGradient[0]}
                        label="Начало градиента"
                        preview={{ kind: "icon-gradient", stops: iconGradient, stopIndex: 0 }}
                        oninput={(hex) => setIconGradientColor(0, hex, false)}
                        oncommit={(hex) => setIconGradientColor(0, hex, true)}
                      />
                      <span class="icon-grad-field-copy">
                        <span class="icon-grad-field-label">Начало</span>
                        <code>{iconGradient[0].toUpperCase()}</code>
                      </span>
                    </div>

                    <button
                      type="button"
                      class="ghost icon-grad-swap"
                      aria-label="Поменять цвета градиента местами"
                      title="Поменять цвета местами"
                      use:squish={{ scale: 0.92 }}
                      onclick={swapIconGradientStops}
                    >
                      <Icon name="flip" size={14} />
                    </button>

                    <div class="icon-grad-field">
                      <GlassColorPicker
                        value={iconGradient[1]}
                        label="Конец градиента"
                        preview={{ kind: "icon-gradient", stops: iconGradient, stopIndex: 1 }}
                        oninput={(hex) => setIconGradientColor(1, hex, false)}
                        oncommit={(hex) => setIconGradientColor(1, hex, true)}
                      />
                      <span class="icon-grad-field-copy">
                        <span class="icon-grad-field-label">Конец</span>
                        <code>{iconGradient[1].toUpperCase()}</code>
                      </span>
                    </div>
                  </div>

                  <div class="icon-grad-partner-row">
                    <span class="icon-grad-partner-info">
                      <span
                        class="icon-grad-swatch"
                        style:background={`linear-gradient(135deg, ${partnerGradientPreview[0]}, ${partnerGradientPreview[1]})`}
                        aria-hidden="true"
                      ></span>
                      <span class="pref-note">
                        Пара для {oppositeTheme === "light" ? "светлой" : "тёмной"} темы
                      </span>
                    </span>
                    <button
                      type="button"
                      class="ghost compact-reset"
                      use:squish={{ scale: 0.95 }}
                      onclick={adaptGradientForBothThemes}
                    >
                      Адаптировать под обе темы
                    </button>
                  </div>
                </div>
              </div>
              {#if isWindowsDesktop()}
                <div class="acc-inner-pad" data-search-notes="Предпросмотр трея Windows Трей Windows">
                  {#if isSectionOpen("appearance-icons")}
                    <TrayIconPreview />
                  {/if}
                </div>
              {/if}

              <div class="sec-divider-head">Стиль пузырей</div>
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="bubble-radius-pct" class="pref-title">Скругление пузырей</label>
                    <span class="text-scale-meta">
                      <span class="pref-note" data-essential="true">{prefs.bubbleRadiusPct}% ({bubblePctToPx(prefs.bubbleRadiusPct).outer}px)</span>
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
                      use:rangeFill={prefs.bubbleRadiusPct}
                      aria-valuetext="{prefs.bubbleRadiusPct}% ({bubblePctToPx(prefs.bubbleRadiusPct).outer} px)"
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
                      <span class="pref-note" data-essential="true">{prefs.avatarRadiusPct === 50 ? "Круг (50%)" : `${prefs.avatarRadiusPct}%`}</span>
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
                      use:rangeFill={prefs.avatarRadiusPct}
                      aria-valuetext="{prefs.avatarRadiusPct}%"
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
                    {@render settingSwitch("hideBubbleTails", commitVisual)}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Карандаш вместо «изменено»</span><span class="pref-note">Заменяет текстовую пометку «изменено» компактной иконкой</span></span>
                    {@render settingSwitch("replaceEditedWithIcon")}
                  </label>
                </div>

                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Широкие посты в каналах</span>
                    <span class="pref-note">Увеличивает максимальную ширину постов и подложек в каналах</span>
                  </span>
                  {@render settingSwitch("wideChannelPosts")}
                </label>
                <div class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Размер видеокружков в чате</span>
                    <span class="pref-note">Размер видеосообщений в ленте чата</span>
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
                    <span class="pref-note" data-essential="true">{prefs.stickerSizePx}px</span>
                  </span>
                  <input
                    use:rangeFill={prefs.stickerSizePx}
                    aria-valuetext="{prefs.stickerSizePx} px"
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
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="appearance-motion"
              searchKey="appearance-motion"
              searchNotes="тактильность glass touch нажатие пружина желе скорость анимаций приветственная блик волна интерфейс физика прокрутка скролл"
              title="Нажатия и анимации"
              subtitle="Отклик кнопок, скорость эффектов и плавная прокрутка"
              icon="sliders"
              tone="emerald"
              pill={pressStyleLabel}
              open={isSectionOpen("appearance-motion")}
              ontoggle={() => toggleSection("appearance-motion")}
            >
              <div class="sec-divider-head">Тактильность (Glass Touch)</div>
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
                        tabindex={prefs.pressStyle === styleId ? 0 : -1}
                        onkeydown={onVisualRadioKeydown}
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
                        tabindex={prefs.animSpeed === speedId ? 0 : -1}
                        onkeydown={onVisualRadioKeydown}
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
                {#if onreplayWelcome}
                  <div class="pref-row">
                    <span class="pref-copy">
                      <span class="pref-title">Приветственная анимация</span>
                      <span class="pref-note">
                        Жидкое стекло, приветствие Γεια σου → язык Windows и пружинная физика · иконка по теме Windows: {$systemTheme === "light" ? "светлая" : "тёмная"}
                      </span>
                    </span>
                    <button
                      type="button"
                      class="ghost"
                      use:squish={{ scale: 0.96 }}
                      onclick={onreplayWelcome}
                    >Показать</button>
                  </div>
                {/if}
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Живой блик за курсором</span><span class="pref-note">Подсвечивает карточки и кнопки мягким бликом при наведении</span></span>
                  {@render settingSwitch("glassTouchShine", commitVisual)}
                </label>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Стеклянная рамка выделения</span><span class="pref-note">Добавляет светящуюся окантовку выделенным сообщениям</span></span>
                  {@render settingSwitch("glassSelectionFrame", commitVisual)}
                </label>
                <label class="pref-row">
                  <span class="pref-copy"><span class="pref-title">Стеклянная волна при нажатии</span><span class="pref-note">Лёгкий акцентный отклик на клик (автоматически скрывается в Эко и при снижении движения)</span></span>
                  {@render settingSwitch("touchRippleFx")}
                </label>

              <div class="sec-divider-head">Прокрутка и переходы</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Анимация открытия чата</span>
                      <span class="pref-note">Плавный переход при переключении между диалогами</span>
                    </span>
                    {@render settingSwitch("chatEnterAnim")}
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Пауза анимаций при прокрутке</span>
                      <span class="pref-note">Снижает нагрузку на GPU при быстром скролле</span>
                    </span>
                    {@render settingSwitch("pauseAnimationsOnScroll")}
                  </label>
                </div>

                <div class="pref-stack">
                  <span class="pref-title">Пружинящий скролл</span>
                  <span class="pref-note">Эластичная отдача вверху и внизу ленты сообщений</span>
                  <div class="chip-row" role="radiogroup" aria-label="Пружинящий скролл"
                    data-search-notes={prefs.overscrollPreset === "off" ? "Отскок пружины Зум глубины" : undefined}
                    data-search-hint="Сначала выберите режим пружинящего скролла.">
                    {#each OVERSCROLL_PRESET_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.overscrollPreset === opt.id}
                        tabindex={prefs.overscrollPreset === opt.id ? 0 : -1}
                        onkeydown={onVisualRadioKeydown}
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
                  <div class="pref-grid-2">
                    <label class="pref-row compact">
                      <span class="pref-copy">
                        <span class="pref-title">Отскок пружины</span>
                        <span class="pref-note">Упругий возврат при перетягивании границы списка</span>
                      </span>
                      {@render settingSwitch("overscrollBounce")}
                    </label>

                    <label class="pref-row compact">
                      <span class="pref-copy">
                        <span class="pref-title">Зум глубины</span>
                        <span class="pref-note">Лёгкое масштабирование ленты во время перетягивания</span>
                      </span>
                      {@render settingSwitch("overscrollZoom")}
                    </label>
                  </div>
                {/if}

                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title" data-search-notes={prefs.smoothWheelScroll ? undefined : "Скорость прокрутки Скорость плавной прокрутки колёсиком"}
                        data-search-hint="Скорость регулируется при включённой плавной прокрутке колёсиком.">Плавная прокрутка колёсиком</span>
                      <span class="pref-note">Мягкая инерция для колеса мыши без влияния на тачпад</span>
                    </span>
                    {@render settingSwitch("smoothWheelScroll")}
                  </label>

                  {#if prefs.smoothWheelScroll}
                    <div class="pref-stack compact-slider-card">
                      <div class="range-head">
                        <span class="pref-title">Скорость прокрутки</span>
                        <span class="pref-note">{prefs.smoothWheelSpeed.toFixed(2)}×</span>
                      </div>
                      <input
                        use:rangeFill={prefs.smoothWheelSpeed}
                        aria-valuetext="{prefs.smoothWheelSpeed.toFixed(2)}×"
                        type="range"
                        class="os-range"
                        min="0.5"
                        max="2"
                        step="0.05"
                        aria-label="Скорость плавной прокрутки колёсиком"
                        value={prefs.smoothWheelSpeed}
                        oninput={(event) => {
                          prefs.smoothWheelSpeed = Number(event.currentTarget.value);
                          saveSettings();
                        }}
                      />
                    </div>
                  {/if}
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="appearance-typing"
              searchKey="appearance-typing"
              searchNotes="анимация тайпинга нейросеть эллада греческий печатная машинка расшифровка свечение курсор"
              title="Анимация тайпинга"
              subtitle="Живой предпросмотр, пресет «Эллада» и тонкая настройка печати"
              icon="keyboard"
              tone="cyan"
              pill={appearanceTypingPill}
              pillActive={prefs.neuralTyping.enabled}
              open={isSectionOpen("appearance-typing")}
              ontoggle={() => toggleSection("appearance-typing")}
            >
                <div class="pref-stack" data-search-notes="Тип сообщения для предпросмотра Входящее Исходящее Повторить">
                  {#if isSectionOpen("appearance-typing")}
                    <NeuralTypingPreview config={prefs.neuralTyping} />
                  {/if}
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
                        aria-pressed={prefs.neuralTyping.preset === preset.id}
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
                          use:rangeFill={prefs.neuralTyping.cps}
                          aria-valuetext="{prefs.neuralTyping.cps} симв/с"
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
                          <span class="pref-note" data-essential="true">{Math.round(prefs.neuralTyping.glow * 100)}%</span>
                        </div>
                        <input
                          id="neural-glow"
                          class="os-range"
                          use:rangeFill={prefs.neuralTyping.glow}
                          aria-valuetext="{Math.round(prefs.neuralTyping.glow * 100)}%"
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
                              aria-pressed={prefs.neuralTyping.cursorStyle === style}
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
                          <option value="marble">Эллада (золото)</option>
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

                    <div class="pref-row compact" class:dimmed={!prefs.neuralTyping.scramble}>
                      <span class="pref-copy">
                        <span class="pref-title">Алфавит подмены</span>
                        <span class="pref-note">Матрица или древнегреческая каллиграфия Эллады</span>
                      </span>
                      <select
                        class="os-select compact-select"
                        aria-label="Алфавит подмены"
                        disabled={!prefs.neuralTyping.scramble}
                        value={prefs.neuralTyping.scrambleScript}
                        onchange={(event) =>
                          updateNeural({
                            scrambleScript: event.currentTarget.value as NeuralScrambleScript,
                          })}
                      >
                        <option value="cyber">Матрица</option>
                        <option value="hellas">Эллада (греческий)</option>
                      </select>
                    </div>
                  </div>
                </details>
            </SettingsAccordionCard>
          {/if}
  {#if shouldRenderTab("interface")}
            <SettingsAccordionCard
              id="interface-folders"
              searchKey="interface-folders"
              searchNotes="папки расположение сбоку сверху плотность списка чатов ширина сбросить колонка разделитель дни рождения кольца ждут ответа аватар собеседника лс шапка quick chats dock док быстрая панель чатов"
              title="Папки и список диалогов"
              subtitle="Папки, плотность списка, аватары и быстрая панель чатов"
              icon="folder"
              tone="blue"
              pill={interfaceFoldersPill}
              open={isSectionOpen("interface-folders")}
              ontoggle={() => toggleSection("interface-folders")}
            >
                <div class="ghost-subhead">Расположение</div>
                <div class="pref-stack">
                  <div class="layout-picker" role="radiogroup" aria-label="Расположение папок">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={prefs.folderPosition === "side"}
                      tabindex={prefs.folderPosition === "side" ? 0 : -1}
                      onkeydown={onVisualRadioKeydown}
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
                      tabindex={prefs.folderPosition === "top" ? 0 : -1}
                      onkeydown={onVisualRadioKeydown}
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
                </div>
                <div class="ghost-subhead">Счётчики</div>
                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Учитывать чаты без звука в счётчиках папок</span>
                    <span class="pref-note">Добавляет замьюченные чаты в бейдж непрочитанных папки</span>
                  </span>
                  {@render settingSwitch("countMutedInFolders")}
                </label>

              <div class="sec-divider-head">Список диалогов и собеседники</div>
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="list-density-pct" class="pref-title">Плотность списка чатов</label>
                    <span class="text-scale-meta">
                      <span class="pref-note" data-essential="true">{listDensityPctToMetrics(prefs.listDensityPct).rowHeight}px</span>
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
                      use:rangeFill={prefs.listDensityPct}
                      aria-valuetext="{listDensityPctToMetrics(prefs.listDensityPct).rowHeight} px"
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
                          tabindex={opt.checked ? 0 : -1}
                          onkeydown={onVisualRadioKeydown}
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

                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Виджет дней рождений</span>
                    <span class="pref-note">Показывает баннер ближайших дней рождений контактов</span>
                  </span>
                  {@render settingSwitch("showBirthdaysPill")}
                </label>

                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Кольца «Ждут ответа»</span>
                    <span class="pref-note">Мягкое кольцо вокруг аватара в личных чатах, прочитанных без ответа (скрыто в режиме стримера)</span>
                  </span>
                  {@render settingSwitch("showOwedRings", saveSettingsOnly)}
                </label>

                <div class="pref-row compact" data-search-notes="ширина сбросить список чатов колонка разделитель">
                  <span class="pref-copy">
                    <span class="pref-title">Ширина списка чатов</span>
                    <span class="pref-note">Возвращает панель диалогов к стандартной ширине (360 px)</span>
                  </span>
                  <button
                    type="button"
                    class="ghost compact-reset"
                    disabled={!onresetwidth}
                    onclick={() => {
                      onresetwidth?.();
                      showToast("Ширина списка чатов сброшена");
                    }}
                  >
                    Сбросить ширину списка чатов
                  </button>
                </div>

                <div class="ghost-subhead">Личные чаты</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Аватар собеседника в ЛС</span>
                      <span class="pref-note">Отображает аватар собеседника рядом с его сообщениями</span>
                    </span>
                    {@render settingSwitch("avatarInDm")}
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
                </div>
              <div class="sec-divider-head">Быстрая панель чатов (Quick Chats Dock)</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title" data-search-notes={prefs.quickChatsBarEnabled ? undefined : "Названия чатов в доке"}
                        data-search-hint="Названия чатов в доке доступны, когда включена быстрая панель.">Показывать быструю панель</span>
                      <span class="pref-note">Закреплённые чаты над перепиской (Alt+1..9, СКМ — рядом)</span>
                    </span>
                    {@render settingSwitch("quickChatsBarEnabled")}
                  </label>

                  {#if prefs.quickChatsBarEnabled}
                    <label class="pref-row compact">
                      <span class="pref-copy">
                        <span class="pref-title">Названия чатов в доке</span>
                        <span class="pref-note">Выключите для компактного ряда одних аватарок</span>
                      </span>
                      {@render settingSwitch("quickChatsBarShowNames")}
                    </label>
                  {/if}
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-notifications"
              searchKey="interface-notifications"
              searchNotes="уведомления звуки звук мелодия колокольчик всплывающие карточки легкий встроенный сигнал без задержки беззвучка новые чаты каналы радар упоминаний пинг слова keyword radar"
              title="Уведомления и звуки"
              subtitle="Сигнал, предпросмотр, новые чаты и радар ключевых слов"
              icon="bell"
              tone="amber"
              pill={NOTIFY_SOUND_LABELS[prefs.customNotifySound]}
              pillActive={prefs.customNotifySound !== "mute"}
              open={isSectionOpen("interface-notifications")}
              ontoggle={() => toggleSection("interface-notifications")}
            >
              <div class="pref-grid-2">
                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Кастомные уведомления</span>
                    <span class="pref-note">Всплывающие карточки в стиле приложения вместо системных Windows</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    aria-label="Кастомные уведомления"
                    checked={prefs.customNotifications}
                    onchange={(event) => {
                      prefs.customNotifications = event.currentTarget.checked;
                      saveSettings();
                    }}
                  />
                  <span class="os-switch" class:on={prefs.customNotifications} aria-hidden="true"></span>
                </label>
                <div class="pref-row compact notification-preview-row">
                  <span class="pref-copy">
                    <span class="pref-title">Предпросмотр карточки</span>
                    <span class="pref-note">
                      {prefs.customNotifications
                        ? "Показывает тестовое всплывающее уведомление"
                        : "Включите кастомные уведомления, чтобы проверить"}
                    </span>
                  </span>
                  <div class="pref-actions">
                    <button
                      type="button"
                      class="ghost notify-preview-btn"
                      disabled={!prefs.customNotifications || notifyPreviewBusy}
                      title={prefs.customNotifications
                        ? "Показать тестовое уведомление"
                        : "Включите кастомные уведомления, чтобы проверить"}
                      onclick={previewCustomNotification}
                    >
                      <Icon name="bell" size={14} tone="solid" />
                      <span>Проверить</span>
                    </button>
                  </div>
                </div>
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
                <div class="pref-row compact notification-sound-row">
                  <span class="pref-copy">
                    <span class="pref-title">Звук уведомлений</span>
                    <span class="pref-note">Лёгкий встроенный сигнал Web Audio (0 МБ в простое)</span>
                  </span>
                  <div class="pref-actions">
                    <Icon name={prefs.customNotifySound === "mute" ? "mute" : "volume"} size={16} tone="solid" />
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
              </div>
              <div class="sec-divider-head">Новые чаты</div>
                <label class="pref-row auto-mute-row" class:enabled={privacy?.autoMuteNewChats ?? false}>
                  <span class="pref-copy">
                    <span class="pref-title">Новые чаты без звука</span>
                    <span class="pref-note">Автоматически выключает уведомления у новых личных чатов, групп и каналов. Существующие чаты сохраняют свои настройки. Начинает работать после первой полной загрузки списка чатов.</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={privacy?.autoMuteNewChats ?? false}
                    onchange={(event) => ontoggleSetting("autoMuteNewChats", event.currentTarget.checked, event)}
                  />
                  <span class="os-switch" class:on={privacy?.autoMuteNewChats ?? false} aria-hidden="true"></span>
                </label>
              <div class="sec-divider-head">Радар упоминаний (Keyword Radar)</div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить радар пинг-слов</span>
                    <span class="pref-note">Подсветка сообщений, падежи и защита от подмены букв</span>
                  </span>
                  {@render settingSwitch("keywordRadarEnabled")}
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
                    {@render settingSwitch("keywordRadarAutoSelf")}
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Пробивать мьют уведомлений</span><span class="pref-note">Показывать уведомление при совпадении даже в чатах без звука</span></span>
                    {@render settingSwitch("keywordRadarBreakMute")}
                  </label>
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-chat"
              searchKey="interface-chat"
              searchNotes="шапка чата панель статусов pillstack шкала времени"
              title="Окно чата"
              subtitle="Шапка, непрочитанные сообщения, статусы и шкала времени"
              icon="layout"
              tone="blue"
              open={isSectionOpen("interface-chat")}
              ontoggle={() => toggleSection("interface-chat")}
            >
                <div class="pref-stack">
                  <span class="pref-title">Шапка чата</span>
                  <span class="pref-note">Стиль верхней панели переписки</span>
                  <div class="chip-row" role="radiogroup" aria-label="Шапка чата">
                    {#each CHAT_HEADER_STYLE_OPTIONS as opt (opt.id)}
                      <button
                        type="button"
                        role="radio"
                        aria-checked={prefs.chatHeaderStyle === opt.id}
                        tabindex={prefs.chatHeaderStyle === opt.id ? 0 : -1}
                        onkeydown={onVisualRadioKeydown}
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
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Счётчик непрочитанных в шапке</span>
                      <span class="pref-note">Показывает число непрочитанных чатов на кнопке «Назад»</span>
                    </span>
                    {@render settingSwitch("chatHeaderUnreadBadge")}
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Панель статусов (PillStack)</span><span class="pref-note">Компактная стопка плашек закреплённых и активных событий</span></span>
                    {@render settingSwitch("showPillStack")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Прятать шапку чата при прокрутке</span>
                      <span class="pref-note">Сворачивает шапку вверх в компактную плашку</span>
                    </span>
                    {@render settingSwitch("collapseHeaderOnScroll")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Шкала времени в чатах</span>
                      <span class="pref-note">Правый ползунок навигации с датами и закрепами</span>
                    </span>
                    {@render settingSwitch("chatTimelineScrubber")}
                  </label>
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-messages"
              searchKey="interface-messages"
              searchNotes="сообщения день недели даты фильтр zalgo код latex формулы метаданные антиспам спам флуд txt md код калькулятор математика секунды пересылка дата опросы закрепления прочтение счётчик упоминания аватары реакции"
              title="Сообщения, метаданные и антиспам"
              subtitle="Фильтры, форматирование текста, даты, реакции и упоминания"
              icon="chat"
              tone="indigo"
              pill={`Активно: ${interfaceMessagesActiveCount}`}
              pillActive={interfaceMessagesActiveCount > 0}
              open={isSectionOpen("interface-messages")}
              ontoggle={() => toggleSection("interface-messages")}
            >
                <div class="pref-row wrap">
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
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Фильтр Zalgo и краш-символов</span>
                      <span class="pref-note">Блокирует Cuneiform/Arabic-краш, bidi, Zalgo и невидимый флуд</span>
                    </span>
                    {@render settingSwitch("zalgoFilter")}
                  </label>
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Подсветка синтаксиса кода</span><span class="pref-note">Выделяет ключевые слова, строки и код в сообщениях</span></span>
                    {@render settingSwitch("codeSyntaxHighlight")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Рендерить формулы LaTeX</span><span class="pref-note">Показывает формулы в сообщениях; неподдерживаемые команды остаются текстом</span></span>
                    {@render settingSwitch("renderLatex")}
                  </label>
                </div>
                <div class="ghost-subhead">Фильтры спама и флуда</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Схлопывать одинаковый спам (×N)</span>
                      <span class="pref-note">Объединяет повторяющиеся подряд сообщения в одну строку</span>
                    </span>
                    {@render settingSwitch("antiSpamCollapse")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Умное схлопывание флуда (+N)</span>
                      <span class="pref-note">Группирует серии однотипных сообщений от одного автора</span>
                    </span>
                    {@render settingSwitch("smartFloodCollapse")}
                  </label>
                </div>

                <div class="pref-stack">
                  <span class="pref-title">Исключить фильтры (спам / реклама)</span>
                  <span class="pref-note">Отключает антиспам и фильтр рекламы для выбранных чатов</span>
                  <div class="chip-row">
                    <button
                      type="button"
                      class="preset-chip"
                      class:on={prefs.filterExcludePrivate}
                      aria-pressed={prefs.filterExcludePrivate}
                      onclick={() => {
                        prefs.filterExcludePrivate = !prefs.filterExcludePrivate;
                        saveSettings();
                      }}
                    >Личные</button>
                    <button
                      type="button"
                      class="preset-chip"
                      class:on={prefs.filterExcludeGroups}
                      aria-pressed={prefs.filterExcludeGroups}
                      onclick={() => {
                        prefs.filterExcludeGroups = !prefs.filterExcludeGroups;
                        saveSettings();
                      }}
                    >Группы</button>
                    <button
                      type="button"
                      class="preset-chip"
                      class:on={prefs.filterExcludeChannels}
                      aria-pressed={prefs.filterExcludeChannels}
                      onclick={() => {
                        prefs.filterExcludeChannels = !prefs.filterExcludeChannels;
                        saveSettings();
                      }}
                    >Каналы</button>
                  </div>
                </div>

                <div class="ghost-subhead">Текст и ввод</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Предпросмотр .txt / .md / кода в чате</span>
                      <span class="pref-note">Показывает содержимое текстовых файлов внутри пузыря</span>
                    </span>
                    {@render settingSwitch("inlineTextPreview")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Вычисления в поле ввода (2+2=)</span>
                      <span class="pref-note">Подставляет результат выражения после знака «=»</span>
                    </span>
                    {@render settingSwitch("inlineMathEnabled")}
                  </label>
                </div>

                <div class="ghost-subhead">Сведения о сообщениях</div>
                <div class="pref-grid-2">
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
                    {@render settingSwitch("showReadTimeUnderMessage")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Счётчик пересылок</span>
                      <span class="pref-note">Отображает количество пересылок сообщения в каналах</span>
                    </span>
                    {@render settingSwitch("showForwardCount")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Аватары в @упоминаниях</span>
                      <span class="pref-note">Мини-аватар для известных контактов из кэша (без запросов к сети)</span>
                    </span>
                    {@render settingSwitch("showMentionAvatars")}
                  </label>

                  <div class="pref-row compact pref-span-full">
                    <span class="pref-copy">
                      <span class="pref-title">Сумма реакций под сообщением</span>
                      <span class="pref-note">Общее число реакций рядом с просмотрами (при 2+ разных реакциях)</span>
                    </span>
                    <select
                      class="os-select"
                      aria-label="Сумма реакций под сообщением"
                      value={prefs.reactionsTotalMode}
                      onchange={(event) => {
                        prefs.reactionsTotalMode = event.currentTarget.value as ReactionsTotalMode;
                        saveSettings();
                      }}
                    >
                      {#each REACTIONS_TOTAL_MODES as mode (mode)}
                        <option value={mode}>
                          {mode === "off" ? "Выключено" : mode === "heart" ? "♥ + число" : "Только число"}
                        </option>
                      {/each}
                    </select>
                  </div>
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-rounds"
              searchKey="interface-rounds"
              searchNotes="видеокружки кружок устройство ios android плавающий масштаб видеосообщения быстрый медиа-пикер фото"
              title="Видеокружки и выбор медиа"
              subtitle="Устройство записи, плавающие кружки и выбор фото"
              icon="rss"
              tone="violet"
              pill={interfaceRoundsPill}
              pillActive={prefs.floatingRoundVideo || prefs.roundClientBadge || prefs.roundClientDetails}
              open={isSectionOpen("interface-rounds")}
              ontoggle={() => toggleSection("interface-rounds")}
            >
              <div class="sec-divider-head">Видеосообщения</div>
                <div class="pref-grid-2">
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
                    {@render settingSwitch("roundClientBadge")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Подробный отчёт устройства кружка</span>
                      <span class="pref-note">Добавляет детали кодека и устройства в меню кружка</span>
                    </span>
                    {@render settingSwitch("roundClientDetails")}
                  </label>
                </div>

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
                  {@render settingSwitch("floatingRoundVideo")}
                </label>

                <div class="smooth-collapse" class:open={prefs.floatingRoundVideo || isSearching}>
                  <div class="smooth-collapse-inner">
                    <div class="pref-stack" class:dimmed={!prefs.floatingRoundVideo}>
                      <div class="range-head">
                        <label for="floating-round-scale" class="pref-title">Масштаб плавающего кружка</label>
                        <span class="pref-note" data-essential="true">{prefs.floatingRoundScale}%</span>
                      </div>
                      <input
                        id="floating-round-scale"
                        class="os-range"
                        use:rangeFill={prefs.floatingRoundScale}
                        aria-valuetext="{prefs.floatingRoundScale}%"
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
              <div class="sec-divider-head">Выбор фото и видео</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact" class:pref-span-full={!prefs.photoPickerPlus}>
                    <span class="pref-copy">
                      <span class="pref-title" data-search-notes={prefs.photoPickerPlus ? undefined : "Плашка даты при скролле"}
                        data-search-hint="Плашка даты доступна при включённом быстром медиа-пикере.">Быстрый медиа-пикер</span>
                      <span class="pref-note">Улучшенная галерея с плавной прокруткой и выбором фото</span>
                    </span>
                    {@render settingSwitch("photoPickerPlus")}
                  </label>

                  {#if prefs.photoPickerPlus}
                    <label class="pref-row compact">
                      <span class="pref-copy">
                        <span class="pref-title">Плашка даты при скролле</span>
                        <span class="pref-note">Показывает дату просматриваемых фото поверх галереи</span>
                      </span>
                      {@render settingSwitch("photoPickerDatePill")}
                    </label>
                  {/if}
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-context"
              searchKey="interface-context"
              searchNotes="контекстное меню пкм быстрые действия иконки шапка меню"
              title="Контекстное меню и ПКМ"
              subtitle="Быстрые иконки в шапке меню и настройка действий правой кнопки"
              icon="menu"
              tone="slate"
              pill={`${prefs.contextQuickActions.length} / 5 кнопок`}
              open={isSectionOpen("interface-context")}
              ontoggle={() => toggleSection("interface-context")}
            >
                <div class="ghost-subhead">Быстрые действия</div>
                <div class="pref-stack">
                  <div class="range-head">
                    <span class="pref-title" data-search-notes={prefs.contextQuickActions.length < 2 ? "Порядок быстрых иконок Сдвинуть вправо Сдвинуть влево" : undefined}
                      data-search-hint="Для изменения порядка выберите хотя бы две быстрые иконки.">Быстрые иконки в шапке меню</span>
                    <span class="pref-note">{prefs.contextQuickActions.length} / 5</span>
                  </div>
                  <span class="pref-note">Кнопки быстрого действия вверху контекстного меню</span>
                  <div class="chip-row">
                    {#each QUICK_CONTEXT_ACTION_IDS as qId (qId)}
                      {@const selected = prefs.contextQuickActions.includes(qId)}
                      <button
                        type="button"
                        class="preset-chip"
                        class:on={selected}
                        aria-pressed={selected}
                        disabled={!selected && prefs.contextQuickActions.length >= 5}
                        onclick={() => {
                          if (selected) {
                            prefs.contextQuickActions = prefs.contextQuickActions.filter((x) => x !== qId);
                            saveSettings();
                          } else if (prefs.contextQuickActions.length < 5) {
                            prefs.contextQuickActions = [...prefs.contextQuickActions, qId];
                            saveSettings();
                          }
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
                  {#if prefs.contextQuickActions.length > 1}
                    <div class="quick-order-row" aria-label="Порядок быстрых иконок">
                      {#each prefs.contextQuickActions as qId, idx (qId)}
                        <span class="quick-order-pill">
                          <button
                            type="button"
                            class="quick-order-move"
                            disabled={idx === 0}
                            aria-label="Сдвинуть влево"
                            onclick={() => {
                              const next = [...prefs.contextQuickActions];
                              [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                              prefs.contextQuickActions = next;
                              saveSettings();
                            }}
                          >←</button>
                          <span>{{
                            reply: "Ответить",
                            copy: "Копировать",
                            forward: "Переслать",
                            pin: "Закрепить",
                            delete: "Удалить",
                            edit: "Изменить",
                            select: "Выделить",
                          }[qId]}</span>
                          <button
                            type="button"
                            class="quick-order-move"
                            disabled={idx === prefs.contextQuickActions.length - 1}
                            aria-label="Сдвинуть вправо"
                            onclick={() => {
                              const next = [...prefs.contextQuickActions];
                              [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                              prefs.contextQuickActions = next;
                              saveSettings();
                            }}
                          >→</button>
                        </span>
                      {/each}
                    </div>
                  {/if}
                </div>
                <div class="ghost-subhead">Двойной ПКМ</div>
                <div class="pref-row wrap">
                  <span class="pref-copy">
                    <span class="pref-title">Двойной правый клик (ПКМ) по сообщению</span>
                    <span class="pref-note">Быстрое действие при двойном нажатии правой кнопки мыши</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Двойной правый клик (ПКМ) по сообщению"
                    value={prefs.doubleRmbAction}
                    onchange={(event) => {
                      setDoubleRmbAction(event.currentTarget.value as DoubleRmbAction);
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
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="interface-gestures"
              searchKey="interface-gestures"
              searchNotes="взаимодействия ввод клавиша отправки отправлять по enter ctrl+enter cmd+enter перенос строки клавиатура двойной клик предпросмотр команды wiki github жесты"
              title="Ввод, клавиши и жесты"
              subtitle="Отправка по Enter, горячие клавиши, команды и двойной клик"
              icon="edit"
              tone="emerald"
              pill={prefs.sendWithCtrlEnter ? sendModifier + "+Enter" : "Enter"}
              open={isSectionOpen("interface-gestures")}
              ontoggle={() => toggleSection("interface-gestures")}
            >
                <div class="pref-stack">
                  <span class="pref-title" id="send-shortcut-label">Клавиша отправки</span>
                  <div class="segmented undo-modes" role="radiogroup" aria-labelledby="send-shortcut-label" aria-describedby="send-shortcut-note">
                    {#each [false, true] as modified (modified)}
                      <label class="undo-mode-option">
                        <input
                          type="radio"
                          class="sr-only-input"
                          name="send-shortcut"
                          checked={prefs.sendWithCtrlEnter === modified}
                          onchange={() => {
                            prefs.sendWithCtrlEnter = modified;
                            saveSettingsOnly();
                          }}
                        />
                        <span>{modified ? sendModifier + " + Enter" : "Enter"}</span>
                      </label>
                    {/each}
                  </div>
                  <span class="pref-note" id="send-shortcut-note">
                    {prefs.sendWithCtrlEnter ? "Enter и Shift + Enter переводят строку" : "Для новой строки нажмите Shift + Enter"}
                  </span>
                </div>
                  <label class="pref-row compact">
                    <span class="pref-copy"><span class="pref-title">Подсветка разметки в редакторе</span><span class="pref-note">Выделяет Markdown, ссылки и формулы при вводе сообщения</span></span>
                    {@render settingSwitch("composerMarkdownHighlight")}
                  </label>
              <div class="sec-divider-head">Команды и горячие клавиши</div>
                <CommandsCatalogEditor value={commandOverrides} context={commandContext} capabilities={commandCapabilities} onChange={onCommandOverridesChange ?? oncommandsChanged} />
                <CommandsTrainer />
                <div class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Быстрые команды (ПКМ и чат)</span>
                    <span class="pref-note">ПКМ по полю ввода, кнопке отправки или сообщению → «Команды (Wiki / GitHub)», либо текстом <code>.wiki</code> / <code>.gh</code> — запросы идут через ваш прокси</span>
                  </span>
                </div>
              <div class="sec-divider-head">Двойной клик</div>
                <div class="pref-grid-2">
                  <label class="pref-stack">
                    <span class="pref-title">Двойной клик: входящее сообщение</span>
                    <span class="pref-note">Действие по двойному клику на сообщение собеседника</span>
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
                  </label>

                  <label class="pref-stack">
                    <span class="pref-title">Двойной клик: исходящее сообщение</span>
                    <span class="pref-note">Действие по двойному клику на ваше сообщение</span>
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
                  </label>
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
                      style:color={outgoingPreviewInk}
                      aria-label="Исходящее сообщение в предпросмотре"
                      onclick={(event) => { if (event.detail === 0) doubleTapPreview = "outgoing"; }}
                      ondblclick={() => { doubleTapPreview = "outgoing"; }}
                    >Исходящее</button>
                  </div>
                  <span class="pref-note" role="status" aria-label="Действие в предпросмотре">
                    {doubleTapPreview ? doubleTapPreviewLabel : ""}
                  </span>
                </div>
            </SettingsAccordionCard>
          {/if}
  {#if shouldRenderTab("tools")}
            <SettingsAccordionCard
              id="tools-sending"
              searchKey="tools-sending"
              searchNotes="отмена отправки задержка отозвать автоархив архивация архивировать неактивные чаты"
              title="Отправка и автоматизация"
              subtitle="Задержка отправки и автоматический архив неактивных чатов"
              icon="clock"
              tone="blue"
              pill={toolsSendingPill}
              pillActive={prefs.undoSendEnabled || prefs.autoArchiveEnabled}
              open={isSectionOpen("tools-sending")}
              ontoggle={() => toggleSection("tools-sending")}
            >
              <div class="sec-divider-head">Отмена отправки</div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Включить отмену отправки</span>
                    <span class="pref-note">Даёт паузу или отзывает сообщение после отправки</span>
                  </span>
                  {@render settingSwitch("undoSendEnabled")}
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
                      use:rangeFill={prefs.undoSendSeconds}
                      aria-valuetext="{prefs.undoSendSeconds} с"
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
              <div class="sec-divider-bar">
                <span class="sec-divider-head">Автоархив</span>
                <button
                  type="button"
                  class="ghost compact-reset"
                  use:squish={{ dragPull: true, scale: 0.94 }}
                  onclick={triggerAutoArchive}
                  disabled={autoArchiveRunning || !onrunautoarchive}
                >
                  {autoArchiveRunning ? "Архивация…" : "Архивировать сейчас"}
                </button>
              </div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Автоматический архив</span>
                    {#if autoArchiveSummary}
                      <span class="pref-note" role="status">{autoArchiveSummary}</span>
                    {/if}
                  </span>
                  {@render settingSwitch("autoArchiveEnabled")}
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
                        {@render settingSwitch("autoArchiveOnlyPrivate")}
                      </label>

                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Беззвучные чаты</span><span class="pref-note">Переносить в архив чаты с отключёнными уведомлениями</span></span>
                        {@render settingSwitch("autoArchiveMuted")}
                      </label>

                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Не из контактов</span><span class="pref-note">Архивировать переписки с людьми не из контактов</span></span>
                        {@render settingSwitch("autoArchiveNonContacts")}
                      </label>

                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Боты</span><span class="pref-note">Переносить диалоги с ботами в архив автоматически</span></span>
                        {@render settingSwitch("autoArchiveBots")}
                      </label>
                    </div>

                    <label class="pref-row compact">
                      <span class="pref-copy"><span class="pref-title">Неактивные чаты</span><span class="pref-note">Архивировать чаты без новых сообщений дольше порога</span></span>
                      {@render settingSwitch("autoArchiveInactive")}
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
                          aria-pressed={prefs.autoArchiveInactiveHours === 24}
                          onclick={() => {
                            prefs.autoArchiveInactiveHours = 24;
                            saveSettings();
                          }}
                        >24ч</button>
                        <button
                          type="button"
                          class="mini-chip"
                          class:on={prefs.autoArchiveInactiveHours === 168}
                          aria-pressed={prefs.autoArchiveInactiveHours === 168}
                          onclick={() => {
                            prefs.autoArchiveInactiveHours = 168;
                            saveSettings();
                          }}
                        >7д</button>
                        <button
                          type="button"
                          class="mini-chip"
                          class:on={prefs.autoArchiveInactiveHours === 720}
                          aria-pressed={prefs.autoArchiveInactiveHours === 720}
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
                        {@render settingSwitch("autoArchiveSkipPinned")}
                      </label>

                      <label class="pref-row compact">
                        <span class="pref-copy"><span class="pref-title">Не трогать с непрочитанными</span><span class="pref-note">Оставляет во входящих чаты с непрочитанными</span></span>
                        {@render settingSwitch("autoArchiveSkipUnread")}
                      </label>
                    </div>
                  </div>
                </div>
            </SettingsAccordionCard>

          {/if}
  {#if shouldRenderTab("tools") || draftPanels.translation}
            <SettingsAccordionCard
              id="tools-translation"
              hidden={!isSearching && activeTab !== "tools"}
              searchKey="tools-translation"
              searchNotes="перевод переводчик язык автоперевод deepl google lingva словарь настройки перевода"
              title="Переводчик сообщений"
              subtitle="Автоперевод, выбор движка, исключения и локальный кэш"
              icon="languages"
              tone="emerald"
              pill={toolsTranslationPill}
              pillActive={Boolean(privacy?.translationProvider)}
              embedded
              open={isSectionOpen("tools-translation")}
              ontoggle={() => toggleSection("tools-translation")}
            >
              {#key draftOwner}
                <TranslationSettingsSection
                  {privacy}
                  open={isSectionOpen("tools-translation")}
                  {onprivacyUpdated}
                  ontoggleSetting={(k, v, e) => ontoggleSetting(k as SettingKey, v, e)}
                  onclearCache={() => api.clearTranslationsCache(accountSlot || undefined)}
                />
              {/key}
            </SettingsAccordionCard>

          {/if}
  {#if shouldRenderTab("tools")}
            <SettingsAccordionCard
              id="tools-media"
              searchKey="tools-media"
              searchNotes="расшифровка голосовых whisper groq запись звук музыка crossfade плавный старт треков"
              title="Голосовые и музыка"
              subtitle="Звук при записи, расшифровка речи и плавный старт треков"
              icon="mic"
              tone="violet"
              pill={toolsMediaPill}
              pillActive={Boolean(prefs.groqApiKey || prefs.muteSystemOnRecord || prefs.audioCrossfadeMs > 0)}
              open={isSectionOpen("tools-media")}
              ontoggle={() => toggleSection("tools-media")}
            >
              <div class="sec-divider-head">Запись и воспроизведение</div>
                  <label class="pref-row compact pref-span-full">
                    <span class="pref-copy">
                      <span class="pref-title">Глушить системные звуки при записи</span>
                      <span class="pref-note">Приглушает звук Windows на время записи голосовых</span>
                    </span>
                    {@render settingSwitch("muteSystemOnRecord")}
                  </label>
                <div class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Плавный старт треков (Crossfade)</span>
                    <span class="pref-note">Мягкое нарастание громкости при переключении музыки (не влияет на голосовые)</span>
                  </span>
                  <select
                    class="os-select"
                    aria-label="Плавный старт треков"
                    value={String(prefs.audioCrossfadeMs)}
                    onchange={(event) => {
                      prefs.audioCrossfadeMs = Number(event.currentTarget.value) as AudioCrossfadeMs;
                      saveSettings();
                    }}
                  >
                    {#each AUDIO_CROSSFADE_OPTIONS as ms (ms)}
                      <option value={String(ms)}>
                        {ms === 0 ? "Выключено" : `${(ms / 1000).toFixed(1)} с`}
                      </option>
                    {/each}
                  </select>
                </div>
              <div class="sec-divider-head">Расшифровка Groq Whisper</div>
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
                        editGroqKey(event.currentTarget.value);
                      }}
                    />
                    <button
                      type="button"
                      class="ghost groq-vis-btn"
                      aria-pressed={showGroqKey}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={() => (showGroqKey = !showGroqKey)}
                    >
                      <PasswordEyeIcon revealed={showGroqKey} size={14} />
                      <span>{showGroqKey ? "Скрыть" : "Показать"}</span>
                    </button>
                  </div>
                  {#if groqKeyVaultState.error}
                    <div class="inline-row" role="alert">
                      <span class="pref-note">Не удалось сохранить ключ в хранилище: {groqKeyVaultState.error}</span>
                      <button
                        type="button"
                        class="ghost"
                        disabled={groqKeyVaultState.saving}
                        onclick={() => void retryGroqKeyVaultSave()}
                      >
                        Повторить
                      </button>
                    </div>
                  {/if}
                </div>

                <div class="pref-grid-2">
                  <label class="pref-stack">
                    <span class="pref-title">Модель</span>
                    <span class="pref-note">Модель Whisper для расшифровки голоса</span>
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
                  </label>

                  <label class="pref-stack">
                    <span class="pref-title">Язык</span>
                    <span class="pref-note">Ожидаемый язык речи или автоопределение</span>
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
                  </label>
                </div>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="tools-content"
              searchKey="tools-content"
              searchNotes="валюты currency lens курсы рубль доллар ссылки better previews превью"
              title="Валюты и ссылки"
              subtitle="Конвертация цен и предпросмотр ссылок при отправке"
              icon="globe"
              tone="emerald"
              open={isSectionOpen("tools-content")}
              ontoggle={() => toggleSection("tools-content")}
            >
              <div class="sec-divider-head">Конвертер валют (Currency Lens)</div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Подсвечивать цены в сообщениях</span>
                    <span class="pref-note">Превращает суммы в кликабельные чипы с пересчётом валют</span>
                  </span>
                  {@render settingSwitch("currencyLensEnabled")}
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
                    class="ghost compact-reset"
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
              <div class="sec-divider-head">Ссылки</div>
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Умные превью ссылок (Better Previews)</span>
                    <span class="pref-note">При отправке подменяет домены X, TikTok, Reddit, Instagram и Pixiv на зеркала с богатым предпросмотром</span>
                  </span>
                  {@render settingSwitch("betterPreviews")}
                </label>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="tools-channels"
              searchKey="tools-channels"
              searchNotes="каналы локальные обновления подписка посты"
              title="Локальные каналы"
              subtitle="Подписка, проверка обновлений и уведомления о постах"
              icon="bell"
              tone="cyan"
              open={isSectionOpen("tools-channels")}
              ontoggle={() => toggleSection("tools-channels")}
            >
                <div class="ghost-subhead">Кнопки доступа</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Кнопка «Локальные» в списке чатов</span>
                      <span class="pref-note">Показывает быстрый доступ к локальным подпискам</span>
                    </span>
                    {@render settingSwitch("localChannelsBarButton")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Кнопка подписки в шапке канала</span>
                      <span class="pref-note">Позволяет следить за каналом без официальной подписки</span>
                    </span>
                    {@render settingSwitch("localChannelsJoinButton")}
                  </label>
                </div>

                <div class="ghost-subhead">Фоновая проверка</div>
                <div class="pref-grid-2">
                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Автопроверка обновлений</span>
                      <span class="pref-note">Периодически запрашивает новые посты локальных каналов</span>
                    </span>
                    {@render settingSwitch("localChannelsAutoCheck")}
                  </label>

                  <label class="pref-row compact">
                    <span class="pref-copy">
                      <span class="pref-title">Уведомлять о новых постах</span>
                      <span class="pref-note">Отправляет уведомление при выходе новых записей</span>
                    </span>
                    {@render settingSwitch("localChannelsNotify")}
                  </label>
                </div>

                <label
                  class="pref-row compact"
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
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="tools-utils"
              searchKey="tools-utils"
              searchNotes="утилиты групповые упоминания @all очистка сообщений обновить список чатов зеркалирование плагины"
              title="Утилиты и плагины"
              subtitle="Быстрый запуск инструментов, зеркалирования и песочницы плагинов"
              icon="wrench"
              tone="amber"
              pill="5 модулей"
              open={isSectionOpen("tools-utils")}
              ontoggle={() => toggleSection("tools-utils")}
            >
              <div class="action-grid acc-pad-grid">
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
                  class="action-card pref-span-full"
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
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="tools-advanced"
              searchKey="tools-advanced"
              searchNotes="дополнительные параметры функции наблюдатель thelooker активность собеседник общий чат"
              title="Дополнительные функции"
              subtitle="Экспериментальные и технические инструменты (для всех аккаунтов)"
              icon="settings"
              tone="slate"
              pill={prefs.theLookerEnabled ? "Активно" : "Выкл"}
              pillActive={prefs.theLookerEnabled}
              open={isSectionOpen("tools-advanced")}
              ontoggle={() => toggleSection("tools-advanced")}
            >
              <p class="dim hint w02-always-warn" role="note">
                Область: все аккаунты. Функции ниже не входят в Ghost Mode и не сбрасываются его переключателем.
              </p>
              <label
                class="pref-row"
                use:holdDescription={{
                  title: "Наблюдатель за чатами (TheLooker)",
                  text: "Показывает действия в общих чатах и время последнего сигнала из личной переписки. Время получения сигнала может отличаться от времени выхода из сети.",
                  onshow: (p) => (heldDesc = p),
                }}
              >
                <span class="pref-copy">
                  <span class="pref-title">Наблюдатель за чатами (TheLooker)</span>
                  <span class="pref-note">Показывает недавние действия в личных и общих чатах</span>
                </span>
                <input
                  type="checkbox"
                  class="sr-only-input"
                  bind:checked={prefs.theLookerEnabled}
                  onchange={saveSettings}
                />
                <span class="os-switch" class:on={prefs.theLookerEnabled} aria-hidden="true"></span>
              </label>
            </SettingsAccordionCard>
          {/if}
  {#if shouldRenderTab("memory")}
            <div class="stage-section">
              {#key accountSlot}
                <StorageRing bytes={cacheBytes} breakdown={storageBreakdown} failed={storageBreakdownFailed}
                  disabled={clearingMedia} onclear={clearStorageCategories} />
              {/key}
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

            <SettingsAccordionCard
              id="memory-storage"
              searchKey="memory-storage"
              searchNotes="загрузка память кэш экономия озу ram медиа лимит автозагрузка"
              title="Загрузка и память"
              subtitle="Контроль потребления ОЗУ, автозагрузка медиа и лимиты кэша"
              icon="database"
              tone="blue"
              pill={memoryStoragePill}
              open={isSectionOpen("memory-storage")}
              ontoggle={() => toggleSection("memory-storage")}
            >
                <div class="pref-grid-2">
                  {#each SAVER.slice(0, 4) as option (option.key)}
                    {@render saverOption(option, true)}
                  {/each}
                </div>
                {#each SAVER.slice(4) as option (option.key)}
                  {@render saverOption(option)}
                {/each}

                <label
                  class="pref-row"
                  use:holdDescription={{
                    title: "Неактивные аккаунты без фонового соединения",
                    text: "Экономит память и трафик. При включении фоновые соединения неактивных аккаунтов закрываются сразу. Уведомления приходят только для подключённого аккаунта. При выключении остальные аккаунты подключаются снова.",
                    onshow: (p) => (heldDesc = p),
                  }}
                >
                  <span class="pref-copy">
                    <span class="pref-title">Неактивные аккаунты без фонового соединения</span>
                    <span class="pref-note">Настройка применяется сразу. Уведомления будут приходить только для активного аккаунта.</span>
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
                      ] as opt, idx (opt.id)}
                        <button
                          type="button"
                          role="radio"
                          aria-checked={boostLevel === opt.id}
                          tabindex={boostLevel === opt.id ? 0 : -1}
                          class:on={boostLevel === opt.id}
                          disabled={privacy === null}
                          onclick={() => onsetDownloadBoost?.(opt.id)}
                          onkeydown={(e) => {
                            let nextIdx = -1;
                            if (e.key === "ArrowRight" || e.key === "ArrowDown") nextIdx = (idx + 1) % 3;
                            else if (e.key === "ArrowLeft" || e.key === "ArrowUp") nextIdx = (idx + 2) % 3;
                            else if (e.key === "Home") nextIdx = 0;
                            else if (e.key === "End") nextIdx = 2;
                            if (nextIdx === -1) return;
                            e.preventDefault();
                            onsetDownloadBoost?.(nextIdx);
                            const btns = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button[role="radio"]');
                            btns?.[nextIdx]?.focus();
                          }}
                        >{opt.label}</button>
                      {/each}
                    </div>
                  </div>
                {/if}
            </SettingsAccordionCard>

          {/if}
  {#if shouldRenderTab("memory") || draftPanels.network}
            <SettingsAccordionCard
              id="memory-network"
              hidden={!isSearching && activeTab !== "memory"}
              searchKey="memory-network"
              searchNotes="сеть прокси socks5 mtproto dd ee fake tls webproxy https wss doh dns vpn ws-proxy tg-ws-proxy ротация авто-выбор загрузка exe скрипты архивы инспектор сети"
              title="Сеть, прокси и DoH"
              subtitle="Встроенный WS-обход, пул прокси, DoH и защита загрузок"
              icon="globe"
              tone="cyan"
              pill={netQuickLabel}
              pillActive={Boolean(privacy?.tgWsProxyEnabled || privacy?.proxyEnabled)}
              embedded
              open={isSectionOpen("memory-network")}
              ontoggle={() => toggleSection("memory-network")}
            >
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
              </div>
              {#key draftOwner}
                <NetworkSettingsSection
                  {privacy}
                  onupdated={onprivacyUpdated}
                  searchOnly={searchScanning && activeTab !== "memory"}
                />
              {/key}
            </SettingsAccordionCard>

          {/if}
  {#if shouldRenderTab("memory")}
            <SettingsAccordionCard
              id="memory-launch"
              searchKey="memory-launch"
              searchNotes="запуск автозапуск трей система windows окно"
              title="Запуск и поведение окна"
              subtitle="Автостарт вместе с Windows и работа в системном трее"
              icon="zap"
              tone="amber"
              pill={autostart ? "Автозапуск: вкл" : "Автозапуск: выкл"}
              pillActive={autostart}
              open={isSectionOpen("memory-launch")}
              ontoggle={() => toggleSection("memory-launch")}
            >
                <label class="pref-row">
                  <span class="pref-copy">
                    <span class="pref-title">Запускать с системой (в трей)</span>
                    <span class="pref-note">Автозапуск свёрнутым в системный трей при входе в систему</span>
                  </span>
                  <input
                    type="checkbox"
                    class="sr-only-input"
                    checked={autostart}
                    disabled={autostartBusy}
                    onchange={(event) => ontoggleAutostart(event.currentTarget.checked)}
                  />
                  <span class="os-switch" class:on={autostart} aria-hidden="true"></span>
                </label>
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="memory-media"
              searchKey="memory-media"
              searchNotes="отправка медиа фото jpeg качество сжатие exif метаданные геолокация очистка"
              title="Качество фото при отправке"
              subtitle="Сжатие JPEG и переход к настройке очистки EXIF"
              icon="image"
              tone="violet"
              pill={memoryMediaPill}
              pillActive={prefs.stripMediaMetadata}
              open={isSectionOpen("memory-media")}
              ontoggle={() => toggleSection("memory-media")}
            >
                <div class="pref-stack">
                  <div class="range-head">
                    <label for="default-jpeg-quality" class="pref-title">Качество JPEG по умолчанию</label>
                    <span class="pref-note" data-essential="true">{prefs.defaultJpegQuality}%</span>
                  </div>
                  <div class="range-control-row">
                    <input
                      id="default-jpeg-quality"
                      class="os-range"
                      use:rangeFill={prefs.defaultJpegQuality}
                      aria-valuetext="{prefs.defaultJpegQuality}%"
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
              <button type="button" class="ghost" onclick={jumpToExif}>
                Настроить очистку EXIF в «Приватности»
              </button>
            </SettingsAccordionCard>
          {/if}
  {#if shouldRenderTab("account")}
            <div class="stage-section">
              <div class="account-badge">
                <Avatar peerId={me.id} photoId={me.photoId} title={me.name} size={40} />
                <div class="account-meta">
                  <div class="account-title-row">
                    <span class="account-title">{masked ? "Мой аккаунт" : sanitizeDisplayLabel(me.name)}</span>
                    {#if !masked && Number.isSafeInteger(me.id) && me.id > 0}
                      <button
                        type="button"
                        class="account-id-pill"
                        title="Нажмите, чтобы скопировать ID"
                        aria-label={`Скопировать ID ${me.id}`}
                        onclick={(e) => void copyAccountText(String(me.id), "ID скопирован", e)}
                      >{me.id}</button>
                    {/if}
                  </div>
                  {#if !masked && (me.username || me.phone)}
                    <div class="account-contact-row">
                      {#if me.username}
                        <button
                          type="button"
                          class="account-copy-btn"
                          aria-label={`Скопировать юзернейм @${me.username}`}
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
                <div class="version-actions">
                  <button
                    type="button"
                    class="version-pill version-pill-btn"
                    data-testid="settings-version-btn"
                    title="Открыть «Что нового»"
                    onclick={() => onopenwhatsnew?.()}
                  >
                    <Logo size={18} />
                    <span>project_alpha {formatVersionBadge(version, formatDisplayVersion(version))}</span>
                  </button>
                  <p class="about-build-meta" data-testid="about-installed-build">
                    Установлено: <code>{version}</code> · Канал: {updater.channel === "stable" ? "Stable" : "Unstable"}
                  </p>
                  <div class="updater-inline-controls">
                    <select
                      class="os-select updater-channel-select"
                      aria-label="Канал обновлений"
                      value={updater.channel}
                      disabled={updater.isBusy}
                      onchange={async (e) => {
                        const sel = e.currentTarget;
                        const next = sel.value === "stable" ? "stable" : "unstable";
                        const ok = await updater.setChannel(next);
                        if (!ok) sel.value = updater.channel;
                      }}
                    >
                      <option value="stable">Stable</option>
                      <option value="unstable">Unstable</option>
                    </select>
                    <button
                      type="button"
                      class="ghost compact-reset"
                      disabled={!updater.canCheck}
                      onclick={() => void updater.check(false)}
                    >
                      {updater.state.kind === "checking" ? "Проверка…" : "Проверить"}
                    </button>
                  </div>
                  {#if updater.channelError}
                    <div class="updater-inline-status error" role="alert">{updater.channelError}</div>
                  {/if}
                  {#if updater.state.kind === "available"}
                    {@const verLabel = formatVersionBadge(updater.state.release.version, updater.state.release.displayVersion)}
                    <div class="updater-inline-status" role="status">
                      <span>Доступна {verLabel}{updater.state.release.manualOnly ? "" : " · после загрузки приложение перезапустится"}</span>
                      {#if updater.state.release.manualOnly}
                        <span>Обновите приложение через менеджер пакетов или GitHub Releases.</span>
                      {:else}
                        <button
                          type="button"
                          class="primary compact-reset"
                          onclick={() => void updater.startDownload(true)}
                        >
                          Обновить и перезапустить
                        </button>
                      {/if}
                    </div>
                  {:else if updater.state.kind === "downloading"}
                    {@const verLabel = formatVersionBadge(updater.state.release.version, updater.state.release.displayVersion)}
                    {@const pct =
                      updater.state.totalBytes && updater.state.totalBytes > 0
                        ? Math.min(100, Math.round((updater.state.receivedBytes / updater.state.totalBytes) * 100))
                        : null}
                    <div class="updater-inline-status" role="status">
                      <span>Загрузка {verLabel}{pct !== null ? ` · ${pct}%` : "…"}{updater.state.autoInstall && !updater.state.cancelError ? " · перезапуск после загрузки" : ""}</span>
                      <button
                        type="button"
                        class="ghost compact-reset"
                        disabled={updater.state.cancelPending}
                        onclick={() => void updater.cancelDownload()}
                      >
                        {updater.state.cancelPending ? "Отменяем…" : updater.state.cancelError ? "Повторить отмену" : "Отменить загрузку"}
                      </button>
                    </div>
                    {#if updater.state.cancelError}
                      <div class="updater-inline-status error" role="alert">
                        Не удалось отменить загрузку. Автоустановка отключена для этой загрузки.
                      </div>
                    {/if}
                  {:else if updater.state.kind === "verifying"}
                    <div class="updater-inline-status" role="status">
                      <span>{updater.state.step === "drafts"
                        ? updater.state.autoInstall ? "Сохранение черновиков перед перезапуском…" : "Сохранение черновиков…"
                        : updater.state.autoInstall ? "Проверка подписи перед перезапуском…" : "Проверка подписи…"}</span>
                    </div>
                  {:else if updater.state.kind === "waiting_recording"}
                    <div class="updater-inline-status" role="status">
                      <span>После обработки голосового сообщения приложение перезапустится.</span>
                      <button type="button" class="ghost compact-reset" onclick={() => updater.postponeInstall()}>
                        Позже
                      </button>
                    </div>
                  {:else if updater.state.kind === "ready_to_install"}
                    {@const verLabel = formatVersionBadge(updater.state.release.version, updater.state.release.displayVersion)}
                    <div class="updater-inline-status" role="status">
                      <span>Готово · {verLabel} · потребуется перезапуск</span>
                      <button
                        type="button"
                        class="primary compact-reset"
                        onclick={() => void updater.installNow()}
                      >
                        Перезапустить и установить
                      </button>
                    </div>
                  {:else if updater.state.kind === "installing"}
                    <div class="updater-inline-status" role="status">
                      <span>Установка обновления…</span>
                    </div>
                  {:else if updater.state.kind === "disabled"}
                    <div class="updater-inline-status dim" role="status">{updater.state.reason}</div>
                  {:else if updater.state.kind === "error"}
                    <div class="updater-inline-status error" role="alert">
                      <span>{updater.state.message}</span>
                      {#if updater.state.retryable}
                        <button
                          type="button"
                          class="ghost compact-reset"
                          onclick={() => void updater.retry()}
                        >
                          Повторить
                        </button>
                      {/if}
                    </div>
                  {:else if updater.lastCheckOutcome === "up_to_date"}
                    <div class="updater-inline-status ok" role="status">Установлена актуальная версия</div>
                  {/if}
                </div>
              </div>
              <p class="dim hint">
                Ключи API: встроенные ключи Telegram Desktop; свои можно задать после выхода из аккаунта.
              </p>
            </div>

            <SettingsAccordionCard
              id="account-device"
              searchKey="account-device"
              searchNotes="подмена устройства модель система приложение сессия маскировка spoofing"
              title="Подмена устройства (Telegram)"
              subtitle="Техническая маскировка сессии Telegram — не меняет версию установленного приложения"
              icon="smartphone"
              tone="indigo"
              pill={accountDevicePill}
              pillActive={devicePreset !== "default"}
              open={isSectionOpen("account-device")}
              ontoggle={() => toggleSection("account-device")}
            >
              <div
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
            </SettingsAccordionCard>

            <SettingsAccordionCard
              id="account-backup"
              searchKey="account-backup"
              searchNotes="резервная копия экспорт импорт json пресеты сброс настроек"
              title="Резервная копия и пресеты"
              subtitle="Экспорт, импорт JSON и сохранённые профили"
              icon="upload"
              tone="emerald"
              pill="Экспорт / Импорт"
              open={isSectionOpen("account-backup")}
              ontoggle={() => toggleSection("account-backup")}
            >
                <div class="ghost-subhead">Экспорт</div>
                <label class="pref-row compact">
                  <span class="pref-copy">
                    <span class="pref-title">Оформление в копии</span>
                    <span class="pref-note">Сохранить тему, цвета и анимацию. Ключи API в копию не входят.</span>
                  </span>
                  <input type="checkbox" class="sr-only-input" bind:checked={includeBackupTheme} />
                  <span class="os-switch" class:on={includeBackupTheme} aria-hidden="true"></span>
                </label>
                <div class="pref-stack">
                  <div class="pref-actions">
                    <input
                      type="file"
                      accept=".json"
                      tabindex="-1"
                      aria-label="Загрузить JSON файл настроек"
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
                  </div>
                </div>
                <div class="ghost-subhead">Импорт JSON</div>
                <span class="pref-note">Файл до 512 КБ. Быстрые чаты восстановятся только для текущего аккаунта.</span>
                <div class="pref-stack">
                  <textarea
                    class="os-input"
                    rows="3"
                    placeholder="JSON настроек…"
                    aria-label="JSON настроек"
                    bind:value={backupDraft}
                    oninput={startBackupAction}
                  ></textarea>
                  <div class="pref-actions">
                    <button type="button" class="ghost" disabled={!backupDraft.trim()} use:squish={{ dragPull: true, scale: 0.94 }} onclick={() => handleImportSettingsBackup()}>
                      Применить JSON
                    </button>
                  </div>
                  {#if backupStatus}
                    <span class="pref-note" role="status">{backupStatus}</span>
                  {/if}
                  {#if backupPersistence === "deferred" || backupPersistence === "failed"}
                    <button type="button" class="ghost" disabled={backupPersistenceBusy} onclick={retryBackupPersistence}>
                      {backupPersistenceBusy ? "Сохраняем настройки…" : "Повторить сохранение настроек"}
                    </button>
                  {/if}
                  {#if backupWallpaperState === "failed"}
                    <button type="button" class="ghost" onclick={retryBackupWallpaper}>Повторить сохранение узора</button>
                  {/if}
                  {#if presetFloodWaitSec > 0}
                    <span class="pref-note" data-testid="preset-flood-wait" role="alert">
                      Ограничение Telegram (FLOOD_WAIT): повторная попытка через {presetFloodWaitSec} с
                    </span>
                  {/if}
                  {#if pendingSavedRestore}
                    <div class="pref-stack" data-testid="preset-restore-preview">
                      {#if pendingSavedDate}
                        <span class="pref-note">Дата копии: {pendingSavedDate}</span>
                      {/if}
                      {#if pendingSavedPreview && (pendingSavedPreview.themeChange || pendingSavedPreview.changes.length > 0)}
                        <span class="pref-note">
                          Изменения ({pendingSavedPreview.changes.length + (pendingSavedPreview.themeChange ? 1 : 0)}):
                          {[
                            ...(pendingSavedPreview.themeChange
                              ? [`тема: ${pendingSavedPreview.themeChange.from} → ${pendingSavedPreview.themeChange.to}`]
                              : []),
                            ...pendingSavedPreview.changes.slice(0, 5).map((c) => c.key),
                          ].join(", ")}{pendingSavedPreview.changes.length > 5 ? ` и ещё ${pendingSavedPreview.changes.length - 5}` : ""}
                        </span>
                      {:else}
                        <span class="pref-note">Отличий от текущих настроек нет</span>
                      {/if}
                    </div>
                    <div class="pref-actions">
                      <button type="button" class="ghost" onclick={applyPendingSavedRestore}>Применить найденную копию</button>
                      <button type="button" class="ghost" onclick={keepCurrentSettings}>Оставить изменения</button>
                    </div>
                  {/if}
                </div>
                <div class="ghost-subhead">Избранное Telegram</div>
                <div class="pref-stack">
                  <div class="pref-actions">
                    <button
                      type="button"
                      class="ghost"
                      disabled={savedBackupBusy !== null}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={() => void handleSavePresetToSavedMessages()}
                    >
                      {savedBackupBusy === "save" ? "Сохраняем…" : "Сохранить в «Избранное»"}
                    </button>
                    <button
                      type="button"
                      class="ghost"
                      disabled={savedBackupBusy !== null || presetFloodWaitSec > 0}
                      use:squish={{ dragPull: true, scale: 0.94 }}
                      onclick={() => void handleLoadPresetFromSavedMessages(false)}
                    >
                      {savedBackupBusy === "load"
                        ? "Загружаем…"
                        : presetFloodWaitSec > 0
                          ? `Повторить через ${presetFloodWaitSec} с`
                          : "Загрузить из «Избранного»"}
                    </button>
                    {#if canContinueSavedSearch}
                      <button
                        type="button"
                        class="ghost"
                        disabled={savedBackupBusy !== null || presetFloodWaitSec > 0}
                        use:squish={{ dragPull: true, scale: 0.94 }}
                        onclick={() => void handleLoadPresetFromSavedMessages(true)}
                      >
                        Продолжить поиск
                      </button>
                    {/if}
                  </div>
                </div>
                <div class="ghost-subhead">Локальные пресеты</div>
                <div class="pref-stack">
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
                </div>
                {#if presets.length > 0}
                  {#each presets as preset (preset.id)}
                    <div class="pref-row compact">
                      <span class="pref-title">{preset.name}</span>
                      <div class="pref-actions">
                        <button type="button" class="ghost" aria-label={`Применить пресет «${preset.name}»`} onclick={() => handleApplyPreset(preset.id)}>
                          Применить
                        </button>
                        <button type="button" class="ghost danger" aria-label={`Удалить пресет «${preset.name}»`} onclick={() => handleDeletePreset(preset.id)}>
                          Удалить
                        </button>
                      </div>
                    </div>
                  {/each}
                {/if}
            </SettingsAccordionCard>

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
    </div>
  </div>
  {#if blockedModalOpen}
    <BlockedUsersModal slot={accountSlot} onclose={() => (blockedModalOpen = false)} />
  {/if}
  </div>
  <HoldDescriptionPopover item={heldDesc} ondismiss={() => (heldDesc = null)} />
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
    animation: settings-backdrop-in calc(170ms * var(--anim-speed-scale, 1)) ease backwards;
  }

  .settings-hub {
    position: relative;
    z-index: 1;
    isolation: isolate;
    width: min(calc(904px * var(--ui-scale, 1)), 94vw);
    height: auto;
    max-width: 94vw;
    max-height: min(calc(684px * var(--ui-scale, 1)), 88vh);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: var(--radius-sheet);
    border: 1px solid var(--contour-edge, var(--hairline));
    box-shadow: var(--glass-shadow);
    --glass-sheet-min: 0.79;
    color: var(--text);
    font-size: var(--fs-md);
    animation: settings-hub-in calc(200ms * var(--anim-speed-scale, 1)) var(--ease-out-expo) backwards;
  }

  @keyframes settings-backdrop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  @keyframes settings-hub-in {
    from {
      opacity: 0;
      transform: translateY(6px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  :global(:root[data-theme="light"]) .settings-hub {
    --glass-sheet-min: 0.84;
  }

  .hub-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 11px 16px;
    border-bottom: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--bg-raised) 36%, transparent);
    flex: none;
  }

  .hub-head-brand {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    flex: none;
  }

  .hub-head-ico {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 24%, transparent);
  }

  .hub-head h2 {
    margin: 0;
    font-size: calc(15px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.02em;
    flex: none;
  }

  .hub-search {
    position: relative;
    display: flex;
    align-items: center;
    flex: 1;
    max-width: 276px;
    margin-left: auto;
    min-width: 0;
  }

  .hub-search-ico {
    position: absolute;
    left: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    pointer-events: none;
  }

  .hub-search-input {
    width: 100%;
    height: 32px;
    padding: 4px 32px 4px 34px;
    border-radius: 10px;
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    box-shadow: var(--field-inset);
    color: var(--text);
    font: inherit;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    min-width: 0;
    transition: border-color 140ms ease, background-color 140ms ease;
  }

  .hub-search-input:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  .hub-deeplink-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    flex: none;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .hub-deeplink-btn:hover {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    border-color: var(--hairline);
  }

  .hub-notes-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: 0 0 auto;
    height: 32px;
    padding: 0 10px;
    border-radius: 9px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--text) 4%, transparent);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 550;
    line-height: 1;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .hub-notes-btn:hover {
    background: color-mix(in srgb, var(--text) 8%, transparent);
    color: var(--text);
  }

  .hub-notes-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .hub-notes-btn.on {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 42%, transparent);
    background: color-mix(in srgb, var(--accent) 13%, transparent);
    font-weight: 600;
  }

  .hub-notes-aa {
    font-weight: 700;
    letter-spacing: -0.02em;
  }

  .hub-notes-label {
    white-space: nowrap;
  }

  .search-summary {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 6px;
  }

  .search-jump {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 10px;
    min-height: 30px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    border-radius: 16px;
  }

  .search-categories {
    flex-basis: 100%;
    min-width: 0;
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .search-hint {
    margin: 0;
    color: var(--text);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    overflow-wrap: anywhere;
  }

  .hub-stage :global([data-search-hit]) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
    background-color: color-mix(in srgb, var(--accent) 13%, transparent);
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
    border: 1px solid var(--hairline);
    border-radius: var(--radius-pill);
    background: color-mix(in srgb, var(--text) 7%, transparent);
    color: var(--text-dim);
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    line-height: 1;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }

  .hub-search-clear:hover {
    background: color-mix(in srgb, var(--text) 14%, transparent);
    color: var(--text);
  }

  .storage-warning {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    padding: 8px 16px;
    max-height: 32%;
    overflow: auto;
    overflow-wrap: anywhere;
    color: var(--text);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
  }

  .hub-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .hub-sidebar {
    width: min(calc(224px * var(--ui-scale, 1)), 31%);
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 10px;
    border-right: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--bg) 52%, transparent);
    min-height: 0;
  }

  :global(:root[data-theme="light"]) .hub-sidebar {
    background: color-mix(in srgb, var(--text) 2.5%, transparent);
  }

  .rail-profile {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 8px 9px;
    border-radius: 12px;
    border: 1px solid transparent;
    background: color-mix(in srgb, var(--text) 4%, transparent);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .rail-profile:hover {
    background: color-mix(in srgb, var(--text) 7.5%, transparent);
    border-color: var(--hairline);
  }

  .rail-profile.on {
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
  }

  .rail-avatar-wrap {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent);
  }

  .rail-profile-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 1px;
  }

  .rail-profile-name {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text);
  }

  .rail-profile-sub {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    font-variant-numeric: tabular-nums;
  }

  .hub-rail {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 3px 2px;
    overflow-y: auto;
  }

  .rail-foot {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--hairline);
    flex: none;
  }

  .rail-theme-btn {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    padding: 7px 9px;
    border-radius: 11px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--bg-raised) 76%, transparent);
    color: var(--text);
    text-align: left;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .rail-theme-btn:hover {
    background: var(--bg-hover);
    border-color: color-mix(in srgb, var(--accent) 36%, var(--hairline));
  }

  .rail-theme-copy {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 1px;
  }

  .rail-theme-title {
    font-size: calc(12.2px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    line-height: 1.2;
    color: var(--text);
  }

  .rail-theme-sub {
    font-size: calc(10.8px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.2;
  }

  .cat-badge {
    width: 24px;
    height: 24px;
    border-radius: 7px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    background: var(--cat-slate-bg, rgb(148 163 184 / 14%));
    color: var(--cat-slate-fg, #cbd5e1);
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo), opacity 140ms ease;
  }

  .rail-tab:not(.on) .cat-badge {
    opacity: 0.82;
  }

  .rail-tab:hover .cat-badge,
  .rail-tab.on .cat-badge {
    opacity: 1;
    transform: scale(1.05);
  }

  .cat-badge.sm { width: 22px; height: 22px; border-radius: 6px; }
  .cat-badge.md { width: 28px; height: 28px; border-radius: 8px; }
  .cat-badge.lg { width: 34px; height: 34px; border-radius: 10px; }

  .cat-badge.tone-blue { background: var(--cat-blue-bg); color: var(--cat-blue-fg); }
  .cat-badge.tone-indigo { background: var(--cat-indigo-bg); color: var(--cat-indigo-fg); }
  .cat-badge.tone-violet { background: var(--cat-violet-bg); color: var(--cat-violet-fg); }
  .cat-badge.tone-cyan { background: var(--cat-cyan-bg); color: var(--cat-cyan-fg); }
  .cat-badge.tone-emerald { background: var(--cat-emerald-bg); color: var(--cat-emerald-fg); }
  .cat-badge.tone-amber { background: var(--cat-amber-bg); color: var(--cat-amber-fg); }
  .cat-badge.tone-rose { background: var(--cat-rose-bg); color: var(--cat-rose-fg); }
  .cat-badge.tone-slate { background: var(--cat-slate-bg); color: var(--cat-slate-fg); }

  .stage-hero {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 12px;
    padding: 2px 2px 12px;
    border-radius: 0;
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--hairline);
  }

  .stage-hero-copy {
    flex: 1 1 min(60%, calc(200px * var(--text-scale, var(--scale, 1))));
    overflow-wrap: anywhere;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .stage-panel.jumping :global(.smooth-collapse.open) {
    transition: none;
  }

  .stage-jump {
    flex: 0 1 auto;
    min-width: 0;
    width: 9.6em;
    max-width: 100%;
    height: 30px;
    padding: 0 8px;
    font: inherit;
    font-size: calc(12px * var(--text-scale, 1));
    font-weight: 550;
    color: var(--text);
    background: color-mix(in srgb, var(--text) 4.5%, var(--bg-raised));
    border: 1px solid var(--hairline);
    border-radius: 8px;
    cursor: pointer;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .stage-jump:hover {
    background: color-mix(in srgb, var(--text) 8%, var(--bg-raised));
  }

  .stage-jump:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .stage-fold-btn {
    flex: none;
    margin-inline-start: auto;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--text) 4.5%, transparent);
    color: var(--text-dim);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 550;
    cursor: pointer;
    transition:
      background-color calc(140ms * var(--anim-speed-scale, 1)) ease,
      color calc(140ms * var(--anim-speed-scale, 1)) ease,
      border-color calc(140ms * var(--anim-speed-scale, 1)) ease;
  }

  .stage-fold-btn:hover {
    background: color-mix(in srgb, var(--text) 9%, transparent);
    color: var(--text);
  }

  :global(:root[data-theme="light"]) .stage-fold-btn {
    background: rgb(15 23 42 / 4.5%);
  }

  :global(:root[data-theme="light"]) .stage-fold-btn:hover {
    background: rgb(15 23 42 / 9%);
  }

  .stage-fold-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .stage-fold-ico {
    display: inline-flex;
    transition: transform calc(180ms * var(--anim-speed-scale, 1)) ease;
  }

  .stage-fold-ico.collapsed {
    transform: rotate(-90deg);
  }

  .sec-divider-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 15px 4px;
  }

  .sec-divider-bar > .sec-divider-head {
    padding: 0;
  }

  .acc-inner-pad {
    padding: 10px 15px 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .acc-pad-grid {
    padding: 12px 15px;
  }

  .stage-hero-title {
    font-size: calc(18px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    letter-spacing: -0.025em;
    color: var(--text);
    line-height: 1.2;
  }

  .stage-hero-sub {
    margin: 0;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.38;
  }

  .rail-pill {
    position: absolute;
    left: 0;
    top: 0;
    opacity: 0;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--accent) 32%, rgb(255 255 255 / 12%));
    background:
      linear-gradient(180deg, rgb(255 255 255 / 9%) 0%, rgb(255 255 255 / 2%) 100%),
      color-mix(in srgb, var(--accent) 16%, rgb(255 255 255 / 4%));
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 14%),
      0 2px 8px rgb(0 0 0 / 16%);
    pointer-events: none;
    z-index: 0;
  }

  :global(:root[data-theme="light"]) .rail-pill {
    border-color: color-mix(in srgb, var(--accent) 26%, rgb(15 23 42 / 8%));
    background: color-mix(in srgb, var(--accent) 11%, #ffffff);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / 90%),
      0 2px 6px rgb(15 23 42 / 7%);
  }

  .rail-tab {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    padding: 7px 9px;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 520;
    text-align: left;
    transition: color var(--dur-ui) var(--ease-ui), background-color var(--dur-ui) var(--ease-ui);
  }

  .rail-tab:hover:not(.on) {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 4.5%, transparent);
  }

  .rail-tab.on {
    color: var(--text);
    font-weight: 600;
  }

  .rail-tab.on .rail-ico {
    box-shadow: 0 0 0 1px color-mix(in srgb, currentColor 26%, transparent);
  }

  .rail-ico {
    display: inline-flex;
    flex: none;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: color var(--dur-ui) var(--ease-ui);
  }

  .rail-label {
    min-width: 0;
    line-height: 1.25;
    overflow-wrap: anywhere;
  }

  .hub-stage {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-gutter: stable;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    padding: 16px 22px 24px;
  }

  .stage-panel {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
    container: settings-stage / inline-size;
  }

  .stage-panel.entering {
    animation: stage-enter-y calc(120ms * var(--anim-speed-scale, 1)) var(--ease-out-expo) backwards;
  }

  .stage-panel.compact.entering {
    animation-name: stage-enter-x;
  }

  @keyframes stage-enter-y {
    from {
      opacity: 0;
      transform: translate3d(0, calc(var(--dir, 1) * 4px), 0);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @keyframes stage-enter-x {
    from {
      opacity: 0;
      transform: translate3d(calc(var(--dir, 1) * 4px), 0, 0);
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
    overflow-wrap: anywhere;
    text-align: center;
    font-size: calc(13.5px * var(--text-scale, var(--scale, 1)));
  }

  .group-title {
    margin: 2px 0 0;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
  }

  .card-group {
    display: flex;
    flex-direction: column;
    gap: 0;
    min-width: 0;
    border-radius: 13px;
    background: color-mix(in srgb, var(--bg-raised) 86%, transparent);
    border: 1px solid var(--hairline);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 4%);
    overflow: hidden;
  }

  :global(:root[data-theme="light"]) .card-group {
    background: var(--bg-raised);
    box-shadow: 0 1px 3px rgb(15 23 42 / 5%), inset 0 1px 0 rgb(255 255 255 / 70%);
  }

  .card-group > * + * {
    border-top: 1px solid color-mix(in srgb, var(--text) 7%, transparent);
  }

  .settings-hub :global(.acc-inner > .pref-actions) {
    padding: 11px 15px;
  }

  .pref-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 11px 15px;
    min-height: 44px;
    border-radius: 0;
    background: transparent;
    cursor: pointer;
    min-width: 0;
    transition: background-color 120ms ease;
  }

  @media (hover: hover) and (pointer: fine) {
    .pref-row:hover {
      background: color-mix(in srgb, var(--text) 2.5%, transparent);
    }
  }

  .pref-row.compact {
    padding: 9px 15px;
    gap: 12px;
    min-height: 42px;
  }

  .auto-mute-row {
    transition: background-color calc(140ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .auto-mute-row.enabled {
    background-color: color-mix(in srgb, var(--accent) 5%, transparent);
  }

  .auto-mute-row:focus-within {
    background-color: color-mix(in srgb, var(--accent) 8%, transparent);
  }

  @media (hover: hover) and (pointer: fine) {
    .auto-mute-row:hover {
      background-color: color-mix(in srgb, var(--accent) 8%, transparent);
    }
  }

  .auto-mute-row .os-switch {
    transition:
      background-color calc(140ms * var(--anim-speed-scale, 1)) ease-out,
      box-shadow calc(140ms * var(--anim-speed-scale, 1)) ease-out;
  }

  .auto-mute-row .os-switch::after {
    transition:
      transform calc(150ms * var(--anim-speed-scale, 1)) var(--ease-out-expo),
      box-shadow calc(140ms * var(--anim-speed-scale, 1)) ease-out;
  }

  :global(:root[data-reduced-motion="true"]) .auto-mute-row,
  :global(:root[data-reduced-motion="true"]) .auto-mute-row .os-switch,
  :global(:root[data-reduced-motion="true"]) .auto-mute-row .os-switch::after {
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .auto-mute-row,
    .auto-mute-row .os-switch,
    .auto-mute-row .os-switch::after {
      transition: none !important;
    }
  }

  .pref-row.wrap {
    flex-wrap: wrap;
    cursor: default;
  }

  .pref-stack {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 9px 14px;
    border-radius: 0;
    background: transparent;
    min-width: 0;
  }

  .sub-dependent-row {
    padding-left: 24px;
    background: color-mix(in srgb, var(--accent) 4%, transparent);
  }

  .range-control-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .range-control-row .os-range {
    flex: 1;
    min-width: min(140px, 100%);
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
    color: var(--text);
  }

  .double-tap-preview:not(.without-tail) .preview-incoming {
    border-bottom-left-radius: var(--bubble-inner-radius, 6px);
  }

  .double-tap-preview:not(.without-tail) .preview-outgoing {
    border-bottom-right-radius: var(--bubble-inner-radius, 6px);
  }

  .pref-grid-2 .os-select {
    max-width: none;
    width: 100%;
  }

  .pref-grid-2 .pref-row .os-select {
    width: auto;
    min-width: 0;
    max-width: min(220px, 56%);
    flex-shrink: 1;
  }

  .icon-pack-sample {
    display: inline-grid;
    place-items: center;
    flex: none;
  }

  .icon-pack-card[data-icon-pack="hellas"] .icon-pack-sample {
    --glyph-delay: calc(var(--sample-index) * 32ms);
  }

  .icon-pack-card[data-icon-pack="hellas"]:focus-visible .icon-pack-sample {
    --interaction-delay: calc(var(--sample-index) * 28ms);
  }

  @media (hover: hover) and (pointer: fine) {
    .icon-pack-card[data-icon-pack="hellas"]:hover .icon-pack-sample {
      --interaction-delay: calc(var(--sample-index) * 28ms);
    }
  }

  .icon-pack-card[data-icon-pack="hellas"]:active .icon-pack-sample {
    --interaction-delay: 0ms;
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
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--text) 4.5%, transparent);
    color: var(--text-dim);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 520;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .preset-chip:hover,
  .mini-chip:hover {
    background: color-mix(in srgb, var(--text) 9%, transparent);
    border-color: color-mix(in srgb, var(--accent) 32%, var(--hairline));
    color: var(--text);
  }

  .preset-chip.on,
  .mini-chip.on {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border-color: color-mix(in srgb, var(--accent) 44%, transparent);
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
    padding: 9px 14px;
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
    transition: transform calc(160ms * var(--anim-speed-scale, 1)) var(--ease-ui, ease);
  }

  .pref-details[open] > .pref-details-summary .pref-details-chevron {
    transform: rotate(180deg);
  }

  .pref-details[open] > :not(summary) {
    animation: pref-details-in var(--dur-reveal) var(--ease-out-expo) backwards;
  }

  @keyframes pref-details-in {
    from {
      opacity: 0;
      transform: translate3d(0, -4px, 0);
    }
    to {
      opacity: 1;
      transform: translate3d(0, 0, 0);
    }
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

  .settings-hub:not(.show-notes):not(.searching) .pref-note:not([data-essential="true"]):not([role="alert"]):not([role="status"]),
  .settings-hub:not(.show-notes):not(.searching) :global(.pref-note:not([data-essential="true"]):not([role="alert"]):not([role="status"])),
  .settings-hub:not(.show-notes):not(.searching) .upload-note:not([data-essential="true"]),
  .settings-hub:not(.show-notes):not(.searching) :global(.upload-note:not([data-essential="true"])),
  .settings-hub:not(.show-notes):not(.searching) .dim.hint:not(.w02-always-warn):not([data-essential="true"]):not([role="alert"]):not([role="status"]) {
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
    padding-inline: 12px;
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

  .notification-sound-row { flex-wrap: wrap; }
  .notification-sound-row .pref-copy { flex: 1 1 12em; }
  .notification-sound-row .pref-actions {
    margin-inline-start: auto;
    flex-wrap: nowrap;
  }
  .notification-sound-row .os-select {
    flex-shrink: 1;
    max-width: min(18em, 100% - 24px);
  }
  .notification-preview-row { flex-wrap: wrap; }
  .notification-preview-row .pref-copy { flex: 1 1 11em; }
  .notification-preview-row .pref-actions {
    margin-inline-start: auto;
    flex-wrap: nowrap;
  }
  .notify-preview-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
  }

  .pref-actions.end {
    justify-content: flex-end;
  }

  .pref-actions .os-input {
    flex: 1 1 180px;
    width: auto;
  }

  .inline-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }

  .compact-layout .hub-notes-label { display: none; }
  .compact-layout .hub-notes-btn { padding: 4px 8px; }

  @container settings-stage (max-width: 38em) {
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
    flex: 1 1 min(11em, 100%);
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
    padding: 3px;
    gap: 2px;
    border-radius: 11px;
    background: color-mix(in srgb, var(--text) 5%, var(--bg));
    overflow: hidden;
    border: 1px solid var(--hairline);
  }

  .segmented button {
    max-width: 100%;
    padding: 6px 11px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text-dim);
    font-size: calc(12.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 520;
    white-space: nowrap;
    transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }

  .segmented button:hover:not(.on) {
    color: var(--text);
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .segmented button.on {
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-raised));
    border-color: color-mix(in srgb, var(--accent) 36%, var(--hairline));
    box-shadow: 0 1px 3px rgb(0 0 0 / 12%);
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
    --stage-accent: var(--accent);
    border: 1px solid color-mix(in srgb, var(--stage-accent) 36%, var(--contour-edge));
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--stage-accent) 24%, transparent);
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
    --wave-a1: color-mix(in srgb, var(--stage-accent) 72%, #ffffff 28%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 56%, #6e8ab8 44%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 42%, #1d2940 58%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 58%, #e4eeff 42%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 52%, #172133 48%);
    background:
      radial-gradient(240px 120px at 18% 24%, color-mix(in srgb, var(--stage-accent) 34%, transparent), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, color-mix(in srgb, var(--irid-violet, var(--stage-accent)) 65%, transparent), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 18%, #101726) 0%, #0c121e 100%);
    user-select: none;
  }

  .preview-stage[data-atm="classic"] {
    --wave-a1: color-mix(in srgb, #4f9be8 68%, var(--stage-accent) 32%);
    --wave-a2: color-mix(in srgb, #3875c4 72%, var(--stage-accent) 28%);
    --wave-a3: #244880;
    --wave-b1: color-mix(in srgb, #7dc4ff 64%, var(--stage-accent) 36%);
    --wave-b2: #3866a8;
    background:
      radial-gradient(220px 120px at 20% 25%, color-mix(in srgb, var(--stage-accent) 32%, rgb(94 165 232 / 38%)), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(58 122 204 / 36%), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 14%, #0f1c2e) 0%, #0c1522 100%);
  }

  .preview-stage[data-atm="aurora"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 68%, #f3f6fc 32%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 52%, #8fa3c4 48%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 38%, #34435e 62%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 54%, #e6edf8 46%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 44%, #445675 56%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 36%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--irid-cyan, var(--stage-accent)) 85%, transparent), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 20%, #1d2638) 0%, color-mix(in srgb, var(--stage-accent) 10%, #111722) 100%);
  }

  .preview-stage[data-atm="glacier"] {
    --wave-a1: color-mix(in srgb, #4aa9ff 72%, var(--stage-accent) 28%);
    --wave-a2: #38bdf8;
    --wave-a3: #1d4ed8;
    --wave-b1: color-mix(in srgb, #93c5fd 72%, var(--stage-accent) 28%);
    --wave-b2: #0284c7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(74 169 255 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 34%, rgb(56 210 245 / 34%)), transparent 72%),
      linear-gradient(135deg, #071320 0%, #0d253d 100%);
  }

  .preview-stage[data-atm="emerald"] {
    --wave-a1: color-mix(in srgb, #34d399 76%, var(--stage-accent) 24%);
    --wave-a2: #14b8a6;
    --wave-a3: #059669;
    --wave-b1: #6ee7b7;
    --wave-b2: #0d9488;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(52 211 153 / 40%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 30%, rgb(20 184 166 / 34%)), transparent 72%),
      linear-gradient(135deg, #061813 0%, #0c2c23 100%);
  }

  .preview-stage[data-atm="amethyst"] {
    --wave-a1: color-mix(in srgb, #a78bfa 74%, var(--stage-accent) 26%);
    --wave-a2: #60a5fa;
    --wave-a3: #7c3aed;
    --wave-b1: #c4b5fd;
    --wave-b2: #6366f1;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 139 250 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 30%, rgb(96 165 250 / 38%)), transparent 72%),
      linear-gradient(135deg, #0e0b1f 0%, #1d1538 100%);
  }

  .preview-stage[data-atm="rose"] {
    --wave-a1: color-mix(in srgb, #f47296 74%, var(--stage-accent) 26%);
    --wave-a2: #e879f9;
    --wave-a3: #be185d;
    --wave-b1: #fda4af;
    --wave-b2: #a855f7;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(244 114 150 / 44%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 30%, rgb(192 132 252 / 36%)), transparent 72%),
      linear-gradient(135deg, #190b16 0%, #2b1224 100%);
  }

  .preview-stage[data-atm="graphite"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 46%, #94a3b8 54%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 32%, #64748b 68%);
    --wave-a3: #475569;
    --wave-b1: color-mix(in srgb, var(--stage-accent) 40%, #cbd5e1 60%);
    --wave-b2: #334155;
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 28%, rgb(182 194 207 / 22%)), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(120 136 154 / 22%), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 10%, #0d1015) 0%, #171c24 100%);
  }

  .preview-stage[data-atm="amber"] {
    --wave-a1: color-mix(in srgb, #f59e0b 76%, var(--stage-accent) 24%);
    --wave-a2: #d97706;
    --wave-a3: #92400e;
    --wave-b1: #fcd34d;
    --wave-b2: #b45309;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(245 158 11 / 42%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 28%, rgb(217 119 6 / 34%)), transparent 72%),
      linear-gradient(135deg, #211408 0%, #120b05 100%);
  }

  .preview-stage[data-atm="fog"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 44%, #cbd5e1 56%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 32%, #94a3b8 68%);
    --wave-a3: #475569;
    --wave-b1: color-mix(in srgb, var(--stage-accent) 38%, #e2e8f0 62%);
    --wave-b2: #64748b;
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 28%, rgb(238 241 246 / 20%)), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 26%), transparent 72%),
      linear-gradient(155deg, color-mix(in srgb, var(--stage-accent) 12%, #131820) 0%, #0a0d13 100%);
  }

  .preview-stage[data-atm="apricot"] {
    --wave-a1: color-mix(in srgb, #ffb380 76%, var(--stage-accent) 24%);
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
    --wave-a1: color-mix(in srgb, #a3b18a 76%, var(--stage-accent) 24%);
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
    --wave-a1: color-mix(in srgb, #8d99ae 68%, var(--stage-accent) 32%);
    --wave-a2: #68729c;
    --wave-a3: #383c60;
    --wave-b1: #b8c0d4;
    --wave-b2: #4a4e7a;
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 28%, rgb(141 153 174 / 30%)), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(104 114 156 / 34%), transparent 72%),
      linear-gradient(155deg, #23253a 0%, #121422 100%);
  }

  .preview-stage[data-atm="accent"] {
    --wave-a1: var(--stage-accent);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 72%, #38bdf8 28%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 65%, #8b5cf6 35%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 76%, #ffffff 24%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 60%, #1e293b 40%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 44%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 24%, #0d1420) 0%, #0b1019 100%);
  }

  .preview-stage[data-theme="light"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme]) {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 66%, #ffffff 34%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 52%, #93c5fd 48%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 72%, #64748b 28%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 40%, #ffffff 60%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 58%, #cbd5e1 42%);
    background:
      radial-gradient(240px 120px at 18% 24%, color-mix(in srgb, var(--stage-accent) 28%, transparent), transparent 72%),
      radial-gradient(240px 120px at 84% 78%, color-mix(in srgb, var(--irid-cyan, var(--stage-accent)) 85%, transparent), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 14%, #f6f9fe) 0%, color-mix(in srgb, var(--stage-accent) 22%, #e6effb) 100%);
  }

  .preview-stage[data-theme="light"][data-atm="classic"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="classic"] {
    --wave-a1: color-mix(in srgb, #60a5fa 66%, var(--stage-accent) 34%);
    --wave-a2: #3b82f6;
    --wave-a3: #2563eb;
    --wave-b1: #bfdbfe;
    --wave-b2: #60a5fa;
    background:
      radial-gradient(220px 120px at 20% 25%, color-mix(in srgb, var(--stage-accent) 26%, rgb(156 206 252 / 68%)), transparent 72%),
      radial-gradient(220px 120px at 82% 76%, rgb(164 232 212 / 64%), transparent 72%),
      linear-gradient(135deg, #d7e9fb 0%, #dcf1e4 100%);
  }

  .preview-stage[data-theme="light"][data-atm="aurora"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="aurora"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 62%, #dbeafe 38%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 48%, #94a3b8 52%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 66%, #64748b 34%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 36%, #ffffff 64%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 52%, #b6c4d8 48%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 26%, #ffffff), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, color-mix(in srgb, var(--stage-accent) 24%, #bac9df), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 12%, #f4f7fc) 0%, color-mix(in srgb, var(--stage-accent) 20%, #dfe8f4) 100%);
  }

  .preview-stage[data-theme="light"][data-atm="glacier"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="glacier"] {
    --wave-a1: color-mix(in srgb, #60a5fa 72%, var(--stage-accent) 28%);
    --wave-a2: #38bdf8;
    --wave-a3: #2563eb;
    --wave-b1: #bae6fd;
    --wave-b2: #0ea5e9;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(174 216 255 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(182 232 252 / 72%), transparent 72%),
      linear-gradient(135deg, #eef6ff 0%, #ddeeff 100%);
  }

  .preview-stage[data-theme="light"][data-atm="emerald"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="emerald"] {
    --wave-a1: color-mix(in srgb, #34d399 74%, var(--stage-accent) 26%);
    --wave-a2: #10b981;
    --wave-a3: #059669;
    --wave-b1: #a7f3d0;
    --wave-b2: #14b8a6;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(167 243 208 / 76%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(153 246 228 / 70%), transparent 72%),
      linear-gradient(135deg, #ecfdf5 0%, #daf5ea 100%);
  }

  .preview-stage[data-theme="light"][data-atm="amethyst"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="amethyst"] {
    --wave-a1: color-mix(in srgb, #a78bfa 74%, var(--stage-accent) 26%);
    --wave-a2: #818cf8;
    --wave-a3: #6d28d9;
    --wave-b1: #ddd6fe;
    --wave-b2: #7c3aed;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(221 214 254 / 80%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(191 219 254 / 74%), transparent 72%),
      linear-gradient(135deg, #f4f1ff 0%, #eae3ff 100%);
  }

  .preview-stage[data-theme="light"][data-atm="rose"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="rose"] {
    --wave-a1: color-mix(in srgb, #fb7185 74%, var(--stage-accent) 26%);
    --wave-a2: #e879f9;
    --wave-a3: #db2777;
    --wave-b1: #fecdd3;
    --wave-b2: #f472b6;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(254 205 211 / 78%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(243 216 254 / 72%), transparent 72%),
      linear-gradient(135deg, #fff1f6 0%, #fde3ec 100%);
  }

  .preview-stage[data-theme="light"][data-atm="graphite"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="graphite"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 44%, #94a3b8 56%);
    --wave-a2: #64748b;
    --wave-a3: #475569;
    --wave-b1: #cbd5e1;
    --wave-b2: #64748b;
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 22%, rgb(218 225 234 / 76%)), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(208 217 228 / 70%), transparent 72%),
      linear-gradient(135deg, #f2f4f7 0%, #e6eaf0 100%);
  }

  .preview-stage[data-theme="light"][data-atm="amber"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="amber"] {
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

  .preview-stage[data-theme="light"][data-atm="fog"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="fog"] {
    --wave-a1: color-mix(in srgb, var(--stage-accent) 42%, #cbd5e1 58%);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 30%, #a9b4c6 70%);
    --wave-a3: #7a8aa4;
    --wave-b1: #eef1f6;
    --wave-b2: #94a3b8;
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 22%, rgb(247 249 252 / 86%)), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(169 180 198 / 58%), transparent 72%),
      linear-gradient(150deg, #eef1f6 0%, #c2ccd9 100%);
  }

  .preview-stage[data-theme="light"][data-atm="apricot"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="apricot"] {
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

  .preview-stage[data-theme="light"][data-atm="moss"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="moss"] {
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

  .preview-stage[data-theme="light"][data-atm="dusk"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="dusk"] {
    --wave-a1: color-mix(in srgb, #a5aebf 72%, var(--stage-accent) 28%);
    --wave-a2: #8d99ae;
    --wave-a3: #68729c;
    --wave-b1: #eef1f7;
    --wave-b2: #7c87a3;
    background:
      radial-gradient(240px 120px at 18% 20%, rgb(238 241 247 / 82%), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, rgb(141 153 174 / 52%), transparent 72%),
      linear-gradient(150deg, #eceff5 0%, #cfd6e4 100%);
  }

  .preview-stage[data-theme="light"][data-atm="accent"],
  :global(:root[data-theme="light"]) .preview-stage:not([data-theme])[data-atm="accent"] {
    --wave-a1: var(--stage-accent);
    --wave-a2: color-mix(in srgb, var(--stage-accent) 68%, #60a5fa 32%);
    --wave-a3: color-mix(in srgb, var(--stage-accent) 62%, #a78bfa 38%);
    --wave-b1: color-mix(in srgb, var(--stage-accent) 52%, #ffffff 48%);
    --wave-b2: color-mix(in srgb, var(--stage-accent) 70%, #cbd5e1 30%);
    background:
      radial-gradient(240px 120px at 18% 20%, color-mix(in srgb, var(--stage-accent) 30%, transparent), transparent 72%),
      radial-gradient(220px 120px at 84% 82%, var(--irid-cyan), transparent 72%),
      linear-gradient(135deg, color-mix(in srgb, var(--stage-accent) 18%, #f4f8fd) 0%, color-mix(in srgb, var(--stage-accent) 24%, #e8eff8) 100%);
  }

  .stage-orb {
    position: absolute;
    z-index: 1;
    border-radius: 50%;
    pointer-events: none;
  }

  .stage-orb.orb-a {
    left: 22%;
    top: 12px;
    width: 44px;
    height: 44px;
    background: radial-gradient(
      circle at 38% 36%,
      color-mix(in srgb, var(--wave-a1) 82%, #ffffff 18%) 0%,
      color-mix(in srgb, var(--wave-a1) 34%, transparent) 62%,
      transparent 100%
    );
    opacity: 0.72;
  }

  .stage-orb.orb-b {
    left: 66%;
    top: 8px;
    width: 52px;
    height: 52px;
    background: radial-gradient(
      circle at 40% 36%,
      color-mix(in srgb, var(--stage-accent) 70%, #ffffff 30%) 0%,
      color-mix(in srgb, var(--wave-b1) 34%, transparent) 64%,
      transparent 100%
    );
    opacity: 0.68;
  }

  .wave-grid {
    opacity: 0.14;
  }

  .preview-stage[data-theme="light"] .wave-grid {
    opacity: 0.1;
  }

  .preview-atm-fade {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    opacity: 0;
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

  .preview-stage[data-icon-tint="accent"] .crystal-capsule,
  .preview-stage[data-icon-tint="accent"] .crystal-orb {
    color: var(--stage-accent);
  }

  .preview-stage[data-accent="custom"] {
    border-color: color-mix(in srgb, var(--stage-accent) 44%, var(--contour-edge));
    box-shadow: inset 0 1px 0 color-mix(in srgb, var(--stage-accent) 30%, transparent);
  }

  .crystal-capsule {
    gap: 10px;
    height: 36px;
    padding: 0 12px;
    border-radius: calc(var(--bubble-radius, 18px) + 4px);
    box-shadow:
      0 0 0 0.5px var(--glass-outer-stroke, rgb(0 0 0 / 40%)),
      0 6px 18px -6px rgb(0 0 0 / 32%),
      inset 0 -1px 1.5px rgb(0 0 0 / 16%);
    transition: border-radius 180ms var(--ease-out-expo), box-shadow 180ms ease, color 180ms ease;
  }

  .crystal-orb {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    box-shadow:
      0 0 0 0.5px var(--glass-outer-stroke, rgb(0 0 0 / 40%)),
      0 6px 18px -6px rgb(0 0 0 / 32%),
      inset 0 -1px 1.5px rgb(0 0 0 / 16%);
    transition: box-shadow 180ms ease, color 180ms ease;
  }

  .groq-vis-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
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
    gap: 8px;
    width: 100%;
    padding: 10px 12px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--text) 3.5%, transparent);
    border: 1px solid var(--hairline);
    color: var(--text);
    font-weight: 400;
    text-align: left;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .tier-row:hover {
    background: color-mix(in srgb, var(--text) 7%, transparent);
    border-color: color-mix(in srgb, var(--accent) 30%, var(--hairline));
  }

  .tier-row.selected {
    background: color-mix(in srgb, var(--accent) 13%, transparent);
    border-color: color-mix(in srgb, var(--accent) 46%, var(--hairline));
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
    animation: stage-enter-y var(--dur-ui) var(--ease-out-expo) backwards;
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
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--hairline);
    background: color-mix(in srgb, var(--text) 3.5%, transparent);
    color: var(--text);
    cursor: pointer;
    transition:
      box-shadow 160ms ease,
      border-color 140ms ease,
      background-color 140ms ease;
  }

  .layout-card:hover {
    border-color: color-mix(in srgb, var(--accent) 32%, var(--hairline));
    background: color-mix(in srgb, var(--text) 7%, transparent);
  }

  .layout-card.on {
    border-color: color-mix(in srgb, var(--accent) 56%, var(--hairline));
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 32%, transparent);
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
    gap: 3px;
    width: 100%;
    padding: 10px 12px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--text) 3.5%, var(--bg-raised));
    border: 1px solid var(--hairline);
    color: var(--text);
    text-align: left;
    transition: background-color 140ms ease, border-color 140ms ease;
  }

  .action-card:hover {
    background: color-mix(in srgb, var(--text) 7%, var(--bg-raised));
    border-color: color-mix(in srgb, var(--accent) 32%, var(--hairline));
  }

  .action-title {
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
  }

  /* Account Badge & Signout */
  .account-badge {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 13px;
    background: color-mix(in srgb, var(--bg-raised) 88%, transparent);
    border: 1px solid var(--hairline);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 4%);
    min-width: 0;
  }

  @container settings-stage (max-width: 480px) {
    .account-badge .version-actions {
      align-items: flex-start;
      text-align: left;
      width: 100%;
    }
  }

  .account-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1 1 min(12em, 100%);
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

  .version-actions {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    flex: none;
  }

  .version-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
    padding: 4px 8px;
    border: 1px solid transparent;
    border-radius: 10px;
    background: none;
    box-shadow: none;
    font-size: var(--fs-xs);
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }

  .version-pill-btn {
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }

  .version-pill-btn:hover {
    color: var(--text);
    background: rgb(255 255 255 / 6%);
    border-color: var(--contour-edge);
  }

  :global(:root[data-theme="light"]) .version-pill-btn:hover {
    background: rgb(15 23 42 / 6%);
  }

  .version-pill-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .updater-inline-controls {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }

  .updater-channel-select {
    min-height: 28px;
    padding: 2px 24px 2px 8px;
    font-size: var(--fs-xs);
  }

  .updater-inline-status {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
    font-size: var(--fs-xs);
    color: var(--text-dim);
    text-align: right;
  }

  .updater-inline-status.ok {
    color: var(--accent);
  }

  .updater-inline-status.error {
    color: var(--danger);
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
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .os-number {
    width: max(70px, 6ch);
    max-width: 100%;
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

  .quick-order-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }

  .quick-order-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 6px;
    border-radius: 999px;
    border: 1px solid var(--contour-edge, var(--border));
    background: color-mix(in srgb, var(--bg-input, var(--bg)) 65%, transparent);
    font-size: calc(11.5px * var(--text-scale, var(--scale, 1)));
    color: var(--text);
  }

  .quick-order-move {
    border: none;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    padding: 0 3px;
    border-radius: 4px;
    line-height: 1;
  }

  .quick-order-move:hover:not(:disabled) {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }

  .quick-order-move:disabled {
    opacity: 0.3;
    cursor: default;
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
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
  }

  .icon-grad-head {
    cursor: default;
  }

  .icon-grad-title-row {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .icon-grad-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  }

  .icon-grad-partner-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--hairline);
  }

  .icon-grad-partner-info {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .icon-grad-stage {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px var(--row-pad-x, 12px);
    background:
      radial-gradient(200px 76px at 26% 50%, color-mix(in srgb, var(--ig-start) 16%, transparent), transparent 72%),
      radial-gradient(200px 76px at 74% 50%, color-mix(in srgb, var(--ig-end) 15%, transparent), transparent 72%),
      color-mix(in srgb, var(--bg-input) 42%, transparent);
  }

  :global(:root[data-theme="light"]) .icon-grad-stage {
    background:
      radial-gradient(200px 76px at 26% 50%, color-mix(in srgb, var(--ig-start) 12%, transparent), transparent 72%),
      radial-gradient(200px 76px at 74% 50%, color-mix(in srgb, var(--ig-end) 11%, transparent), transparent 72%),
      color-mix(in srgb, var(--bg-input) 58%, transparent);
  }

  .icon-grad-capsule {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 14px;
    padding: 9px 18px;
    border-radius: 999px;
    color: var(--text);
  }

  .icon-grad-capsule[data-icon-tint="accent"] {
    color: var(--accent);
  }

  .icon-grad-glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .icon-grad-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 9px var(--row-pad-x, 12px) 11px;
  }

  .icon-grad-presets {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .icon-grad-preset {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    color: var(--text);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    cursor: pointer;
    transition: border-color 140ms ease, background-color 140ms ease;
  }

  .icon-grad-preset:hover {
    border-color: color-mix(in srgb, var(--accent) 40%, var(--field-border));
    background: var(--bg-hover);
  }

  .icon-grad-preset.on {
    border-color: color-mix(in srgb, var(--accent) 56%, var(--contour-top));
    background: color-mix(in srgb, var(--accent) 18%, var(--field-bg));
    font-weight: 600;
  }

  .icon-grad-swatch {
    width: 12px;
    height: 12px;
    border-radius: 999px;
    flex: none;
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / 26%);
  }

  :global(:root[data-theme="light"]) .icon-grad-swatch {
    box-shadow: inset 0 0 0 1px rgb(15 23 42 / 18%);
  }

  .icon-grad-stops {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 7px;
  }

  .icon-grad-field {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    padding: 6px 9px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid var(--field-border);
    background: var(--field-bg);
    cursor: pointer;
    transition: border-color 140ms ease, background-color 140ms ease;
  }

  .icon-grad-field:hover {
    background: var(--bg-hover);
  }

  .icon-grad-field:focus-within {
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }

  .icon-grad-field-copy {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }

  .icon-grad-field-label {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text);
    line-height: 1.2;
  }

  .icon-grad-field code {
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  .icon-grad-swap {
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-control, 10px);
  }

  @container settings-stage (max-width: 440px) {
    .icon-grad-stops {
      grid-template-columns: minmax(0, 1fr);
    }

    .icon-grad-swap {
      width: 100%;
      height: 28px;
    }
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

  :global(:root[data-theme="light"]) .action-card,
  :global(:root[data-theme="light"]) .account-badge,
  :global(:root[data-theme="light"]) .custom-palette-bar,
  :global(:root[data-theme="light"]) .icon-pack-card,
  :global(:root[data-theme="light"]) .tier-row {
    background: var(--bg-raised);
    border-color: rgb(15 23 42 / 9%);
    box-shadow: 0 1px 3px rgb(15 23 42 / 4.5%);
  }

  :global(:root[data-theme="light"]) .icon-pack-card:hover {
    border-color: rgb(15 23 42 / 24%);
  }

  :global(:root[data-theme="light"]) .hub-head,
  :global(:root[data-theme="light"]) .compact-stack {
    border-color: rgb(15 23 42 / 9%);
  }

  :global(:root[data-theme="light"]) .hub-sidebar {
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

  :global(:root[data-theme="light"]) .tier-row:hover:not(:disabled),
  :global(:root[data-theme="light"]) .action-card:hover:not(:disabled) {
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
      grid-template-rows calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo),
      opacity calc(150ms * var(--anim-speed-scale, 1)) var(--ease-ui),
      visibility 0s linear calc(180ms * var(--anim-speed-scale, 1));
  }

  .card-group > .smooth-collapse:not(.open) {
    border-top: 0;
  }

  .smooth-collapse.open {
    grid-template-rows: 1fr;
    opacity: 1;
    visibility: visible;
    transition:
      grid-template-rows calc(180ms * var(--anim-speed-scale, 1)) var(--ease-out-expo),
      opacity calc(150ms * var(--anim-speed-scale, 1)) var(--ease-ui),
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
    flex: none;
  }

  .rail-profile:focus-visible,
  .rail-theme-btn:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .w02-always-warn {
    margin: 0;
    padding: 8px var(--row-pad-x, 12px) 6px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.4;
  }

  .about-build-meta {
    margin: 2px 0 0;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
  }

  .about-build-meta code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.95em;
    color: var(--text);
  }

  @container settings-stage (max-width: 639.98px) {
    .hub-stage :global(.pref-grid-2),
    .hub-stage :global(.pref-grid-3) {
      grid-template-columns: 1fr;
    }

    .hub-stage :global(.pref-grid-2 > *),
    .hub-stage :global(.pref-grid-3 > *) {
      border-right: none;
    }

    .hub-stage :global(.pref-grid-2 > * + *),
    .hub-stage :global(.pref-grid-3 > * + *) {
      border-top: 1px solid var(--hairline);
    }
  }

  .ghost-hero-left {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    flex: 1 1 200px;
    min-width: 0;
  }

  .ghost-hero-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .ghost-status-text {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    padding: 0;
    border: none;
    background: transparent;
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text-dim);
    overflow-wrap: anywhere;
  }

  .ghost-status-text.on {
    color: var(--accent);
    background: transparent;
    border: none;
  }

  .ghost-status-text.partial {
    color: var(--warning-fg, #f1d38a);
    background: transparent;
    border: none;
  }

  .ghost-status-text.loading {
    color: var(--text-dim);
  }

  .ghost-scope-line {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .ghost-configure-btn {
    border: none;
    background: transparent;
    color: var(--accent);
    font-size: calc(13px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    padding: 6px 8px;
    border-radius: 8px;
    cursor: pointer;
  }

  .ghost-configure-btn:hover {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }

  .ghost-configure-btn:focus-visible {
    outline: 2px solid var(--focus-ring, var(--accent));
    outline-offset: 2px;
  }

  .ghost-partial-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 0 var(--row-pad-x, 12px) 10px;
  }

  .ghost-action-banner {
    margin: 0 var(--row-pad-x, 12px) 10px;
    padding: 8px 10px;
    border-radius: 9px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
    overflow-wrap: anywhere;
  }

  .ghost-action-banner.err {
    color: var(--danger);
    border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
  }

  .ghost-action-banner.ok {
    color: var(--ok);
    border: 1px solid color-mix(in srgb, var(--ok) 40%, transparent);
    background: color-mix(in srgb, var(--ok) 12%, transparent);
  }

  .ghost-inherit-banner {
    margin: 0;
    padding: 4px 14px 8px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.4;
  }

  .ghost-preset-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 6px 14px 8px;
    border-bottom: 1px solid var(--hairline);
  }

  .ghost-preset-title {
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--text-dim);
  }

  .ghost-preset-custom {
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    font-weight: 600;
    color: var(--text-dim);
  }

  .os-switch.partial {
    background: color-mix(in srgb, var(--warning-fg, #f1d38a) 32%, var(--bg-input));
  }

  .os-switch.partial::after {
    transform: translateX(7px);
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

  .ghost-status-pill.warn {
    color: var(--warning-fg, #f1d38a);
    background: var(--warning-bg, #4a3a17);
    border-color: var(--warning-border, #7a5c22);
  }

  .ghost-scope-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: calc(11px * var(--text-scale, var(--scale, 1)));
    font-weight: 500;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    cursor: pointer;
  }

  .ghost-scope-pill.subtle {
    cursor: default;
    color: var(--text-dim);
    background: rgb(255 255 255 / 6%);
    border-color: rgb(255 255 255 / 12%);
  }

  .ghost-scope-pill.warn {
    color: var(--warning-fg, #f1d38a);
    background: var(--warning-bg, #4a3a17);
    border-color: var(--warning-border, #7a5c22);
  }

  .ghost-scope-banner {
    padding: 8px var(--row-pad-x, 12px);
    border-top: 1px solid var(--hairline);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    color: var(--text-dim);
    line-height: 1.4;
  }

  .preset-confirm-box,
  .passcode-confirm-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0 var(--row-pad-x, 12px) 10px;
    padding: 10px 12px;
    border-radius: var(--radius-control, 10px);
    border: 1px solid color-mix(in srgb, var(--accent) 34%, var(--hairline));
    background: color-mix(in srgb, var(--bg-input) 84%, transparent);
    font-size: calc(12px * var(--text-scale, var(--scale, 1)));
    line-height: 1.4;
  }

  .passcode-confirm-box {
    border-color: color-mix(in srgb, var(--danger) 40%, var(--hairline));
    background: color-mix(in srgb, var(--danger) 8%, var(--bg-input));
  }

  .preset-confirm-title {
    font-weight: 600;
    color: var(--text);
  }

  .preset-confirm-target,
  .preset-confirm-desc,
  .preset-confirm-note,
  .preset-confirm-warn,
  .passcode-confirm-text {
    margin: 0;
    color: var(--text-dim);
  }

  .preset-confirm-warn {
    color: var(--danger);
  }

  .preset-confirm-list {
    margin: 0;
    padding-inline-start: 1.25em;
    display: flex;
    flex-direction: column;
    gap: 4px;
    color: var(--text);
  }

  .preset-confirm-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 8px;
  }

  .ghost-hero-row .ghost-master-controls {
    flex-wrap: nowrap;
    flex: none;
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
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 7px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease;
  }

  .ghost-chevron-btn:hover {
    background: color-mix(in srgb, var(--text) 7%, transparent);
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
    padding: 8px 14px 4px;
    font-size: calc(10.5px * var(--text-scale, var(--scale, 1)));
    font-weight: 700;
    color: var(--text-dim);
    text-transform: uppercase;
    letter-spacing: 0.04em;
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
  }

  .settings-hub :global([data-has-hold-desc="true"]) {
    position: relative;
  }

  .settings-hub :global([data-has-hold-desc="true"] .pref-title),
  .settings-hub :global([data-has-hold-desc="true"] .action-title),
  .settings-hub :global([data-has-hold-desc="true"] .tr-title),
  .settings-hub :global([data-has-hold-desc="true"] .sec-title) {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    align-self: flex-start;
  }

  .settings-hub :global([data-has-hold-desc="true"] .pref-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .action-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .tr-title::after),
  .settings-hub :global([data-has-hold-desc="true"] .sec-title::after) {
    content: "?";
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    margin-left: 0;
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

  :global(:root[data-theme="light"]) .ghost-status-pill:not(.ghost-status-text) {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 10%);
  }

  :global(:root[data-theme="light"]) .ghost-status-text.on {
    color: var(--accent);
  }

  :global(:root[data-theme="light"]) .ghost-status-text.partial {
    color: var(--warning-fg, #7a5c22);
  }

  :global(:root[data-theme="light"]) .ghost-chevron-btn {
    background: rgb(15 23 42 / 6%);
    border-color: rgb(15 23 42 / 12%);
  }

  :global(:root[data-theme="light"]) .ghost-chevron-btn:hover {
    background: rgb(15 23 42 / 12%);
  }

  @media (max-height: 560px), (max-width: 520px) {
    .settings-overlay { padding: 8px; }
    .settings-hub {
      width: min(calc(904px * var(--ui-scale, 1)), 100vw - 16px);
      height: auto;
      max-width: calc(100vw - 16px);
      max-height: calc(100vh - 16px);
    }
  }

  /* Use the same measured window size for layout, keyboard navigation and pill animation. */
  .compact-layout .hub-head {
    gap: 7px;
    padding: 8px 10px;
  }
  .compact-layout .hub-head-brand h2,
  .compact-layout .rail-label,
  .compact-layout .stage-fold-label {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .compact-layout .hub-search {
    flex: 1 1 auto;
    max-width: none;
    margin-left: 0;
  }
  .compact-layout .hub-search-input {
    height: max(34px, 1.6em);
    padding-block: 1px;
  }
  .compact-layout .hub-deeplink-btn,
  .compact-layout .sheet-close-btn,
  .compact-layout .hub-notes-btn {
    min-width: 34px;
    min-height: 34px;
    justify-content: center;
  }
  .compact-layout .hub-body { flex-direction: column; }
  .compact-layout .hub-sidebar {
    flex-direction: row;
    align-items: center;
    width: 100%;
    padding: 3px 8px;
    border-right: none;
    border-bottom: 1px solid var(--hairline);
    gap: 5px;
  }
  .compact-layout .rail-profile,
  .compact-layout .rail-hold-hint,
  .compact-layout .rail-theme-copy,
  .compact-layout .stage-hero > .cat-badge,
  .compact-layout .stage-hero-sub { display: none; }
  .compact-layout .rail-foot {
    padding: 0 0 0 5px;
    border-top: 0;
    border-left: 1px solid var(--hairline);
  }
  .compact-layout .rail-theme-btn {
    padding: 4px;
    border-color: transparent;
    background: transparent;
  }
  .compact-layout .rail-theme-btn:hover { background: var(--bg-hover); }
  .compact-layout .hub-rail {
    flex-direction: row;
    padding: 3px;
    min-width: 0;
    overflow: visible;
  }
  .compact-layout .rail-tab {
    flex: 1 1 0;
    justify-content: center;
    padding: 4px 0;
    min-width: 0;
  }
  .compact-layout .rail-ico {
    width: 30px;
    height: 30px;
    border-radius: 9px;
  }
  .compact-layout .hub-stage { padding: 8px 10px 12px; }
  .compact-layout .stage-panel { gap: 10px; }
  .compact-layout .stage-hero {
    background: transparent;
    border: none;
    padding: 0 2px;
    gap: 6px;
    flex-wrap: nowrap;
  }
  .compact-layout .stage-hero-copy { flex: 1 1 0; }
  .compact-layout .stage-jump { flex-shrink: 0; }
  @container settings-stage (max-width: 380px) {
    .compact-layout .stage-hero { flex-wrap: wrap; }
    .compact-layout .stage-hero-copy { flex-basis: 100%; }
  }
  .compact-layout .stage-hero-title {
    font-size: calc(14.5px * var(--text-scale, var(--scale, 1)));
  }
  .compact-layout .stage-fold-btn {
    width: 34px;
    height: 34px;
    justify-content: center;
    padding: 0;
  }
  @container settings-stage (max-width: 36em) {
    .icon-pack-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .layout-picker,
    .tier-list,
    .action-grid { grid-template-columns: 1fr; }
  }

  :global(:root[data-eco="true"]) .preview-atm-fade,
  :global(:root[data-hq="false"]) .preview-atm-fade,
  :global(:root[data-bg-idle="true"]) .preview-atm-fade {
    animation: none !important;
  }

  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"]))
    :is(.custom-palette-bar, .stage-panel, .preview-atm-fade),
  :global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"])) .pref-details[open] > :not(summary) {
    animation-duration: 0s !important;
  }

  :global(:root:is([data-eco="true"], [data-bg-idle="true"])) :is(.rail-tab, .rail-ico),
  :global(:root[data-reduced-motion="true"]) .smooth-collapse,
  :global(:root[data-reduced-motion="true"]) .ghost-chevron-ico,
  :global(:root[data-reduced-motion="true"]) .pref-details-chevron,
  :global(:root[data-reduced-motion="true"]) .preview-stage,
  :global(:root[data-reduced-motion="true"]) .settings-hub :global([data-has-hold-desc="true"][data-holding="true"]::after) {
    transition: none !important;
  }

  @media (prefers-reduced-motion: reduce) {
    .backdrop,
    .settings-hub {
      animation-duration: 0s !important;
      animation-delay: 0s !important;
    }

    .preview-atm-fade {
      animation: none !important;
    }

    .custom-palette-bar,
    .stage-panel,
    .pref-details[open] > :not(summary) {
      animation-duration: 0s !important;
    }

    .smooth-collapse,
    .ghost-chevron-ico,
    .pref-details-chevron,
    .preview-stage,
    .settings-hub :global([data-has-hold-desc="true"][data-holding="true"]::after) {
      transition: none !important;
    }
  }
  .dwm-accent-row {
    margin-top: 10px;
  }

  .regex-filter-box {
    margin-top: 0;
  }

  .regex-filter-body {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 8px var(--row-pad-x, 12px) 12px;
  }

  .regex-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .regex-textarea {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    resize: vertical;
  }

  .regex-probe-row input { flex: 1 1 10em; min-width: 0; }
  .regex-probe-row {
    flex-wrap: wrap;
    display: flex;
    gap: 8px;
    align-items: center;
  }

  .regex-probe-out,
  .regex-probe-err { overflow-wrap: anywhere; }
  .regex-probe-out {
    font-size: var(--fs-sm);
    padding: 6px 10px;
    border-radius: 10px;
    background: var(--bg-input);
    color: var(--text-dim);
  }

  .regex-probe-out.matched {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }

  .regex-probe-err {
    font-size: var(--fs-sm);
    color: var(--danger);
  }
</style>
