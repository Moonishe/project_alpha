export const PLUGIN_PERMISSIONS = [
  "ui",
  "messages.read",
  "messages.send",
  "menus",
  "storage",
  "render",
  "filters",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<PluginPermission, { title: string; detail: string; sensitive?: boolean }> = {
  ui: {
    title: "Интерфейс и уведомления",
    detail: "Настройки, тосты, копирование текста по действию пользователя",
  },
  "messages.read": {
    title: "Чтение сообщений",
    detail: "Просмотр текста входящих и видимых сообщений",
    sensitive: true,
  },
  "messages.send": {
    title: "Отправка и изменение сообщений",
    detail: "Перехват и преобразование исходящего текста (.команды)",
    sensitive: true,
  },
  menus: {
    title: "Пункты меню",
    detail: "Добавление кнопок в меню сообщения, шапки чата и боковое меню",
  },
  storage: {
    title: "Настройки плагина",
    detail: "Сохранение собственных настроек и правил в профиле project_alpha",
  },
  render: {
    title: "Оформление сообщений",
    detail: "Добавление бейджей на пузыри сообщений",
  },
  filters: {
    title: "Фильтрация сообщений",
    detail: "Локальное скрытие сообщений с кнопкой показа",
    sensitive: true,
  },
};

export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  permissions: PluginPermission[];
  requires: string[];
};

export type PluginDependencyStatus = {
  missing: string[];
  disabled: string[];
  satisfied: string[];
};

export type PluginScanFinding = {
  severity: "warn" | "high";
  pattern: string;
  reason: string;
};

export type PluginScanReport = {
  risk: "low" | "medium" | "high";
  manifest: PluginManifest;
  findings: PluginScanFinding[];
  detectedCapabilities: PluginPermission[];
  valid: boolean;
  validationError: string | null;
};

/** Show an item while another control has the requested value, including its default. */
export type PluginSettingCondition = { key: string; equals: string | number | boolean };

export type PluginSettingItem = { when?: PluginSettingCondition } & (
  | { type: "header"; text: string }
  | { type: "divider" }
  | { type: "text"; text: string; subtext?: string }
  | { type: "switch"; key: string; text: string; subtext?: string; default?: boolean }
  | { type: "input"; key: string; text: string; placeholder?: string; default?: string }
  | { type: "textarea"; key: string; text: string; placeholder?: string; rows?: number; default?: string }
  | { type: "select"; key: string; text: string; options: { value: string; label: string }[]; default?: string }
  | { type: "slider"; key: string; text: string; min: number; max: number; step?: number; default?: number }
  | { type: "button"; id: string; text: string; danger?: boolean }
);

export type PluginMenuLocation = "message" | "chat_header" | "drawer";

/** Conditions are evaluated by the client, without invoking a plugin when a menu opens. */
export type PluginMenuContext = {
  chatKind: "user" | "group" | "channel";
  outgoing?: boolean;
  kind?: string;
  hasText?: boolean;
};

export type PluginMenuWhen = {
  chatKinds?: PluginMenuContext["chatKind"][];
  kinds?: string[];
  outgoing?: boolean;
  hasText?: boolean;
};

export type PluginMenuRegistration = {
  pluginId: string;
  id: string;
  location: PluginMenuLocation;
  label: string;
  icon?: string;
  danger?: boolean;
  when?: PluginMenuWhen;
  /** Fixed client operation. No message content is delivered to the plugin. */
  hostAction?: "copySingleLine";
};

export type SendMessageHookCtx = {
  peerId: number;
  chatKind: "user" | "group" | "channel";
  text: string;
  slot: string;
};

export type SendMessageHookResult = {
  action: "default" | "modify" | "cancel";
  text?: string;
  toast?: string;
};

export type IncomingMessageHookCtx = {
  peerId: number;
  messageId: number;
  chatKind: "user" | "group" | "channel";
  text: string;
  outgoing: boolean;
  senderName: string;
  slot: string;
};

export type IncomingMessageHookResult = {
  hide?: boolean;
  reason?: string;
  toast?: string;
};

export type RenderMessageHookCtx = {
  peerId: number;
  messageId: number;
  chatKind: "user" | "group" | "channel";
  text: string;
  outgoing: boolean;
  kind: string;
  senderName: string;
};

export type RenderMessageBadge = {
  label: string;
  tone?: "accent" | "muted" | "warn";
};

export type RenderMessageHookResult = {
  badges?: RenderMessageBadge[];
  hidden?: boolean;
  hideReason?: string;
};

export type PluginMenuActionCtx = {
  location?: PluginMenuLocation;
  kind?: string;
  outgoing?: boolean;
  peerId?: number;
  messageId?: number;
  chatKind?: "user" | "group" | "channel";
  text?: string;
  senderName?: string;
  slot?: string;
};

export type PluginMenuActionResult = {
  toast?: string;
  copyText?: string;
  insertDraft?: string;
};

export type PluginHookStat = {
  calls: number;
  errors: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
  lastError: string | null;
};

export type ComposerChangeHookCtx = {
  peerId: number;
  chatKind: "user" | "group" | "channel";
  draft: string;
  slot: string;
};

export type ComposerChangeHookResult = {
  setDraft?: string;
  toast?: string;
};

export type NotificationHookCtx = {
  peerId: number;
  title: string;
  body: string;
  muted: boolean;
  slot: string;
};

export type NotificationHookResult = {
  suppress?: boolean;
  title?: string;
  body?: string;
};

export type ProfileRenderHookCtx = {
  peerId: number;
  kind: "user" | "saved" | "group" | "channel";
  title: string;
  username: string | null;
};

export type ProfileRenderRow = {
  label: string;
  value: string;
  copyValue?: string;
  pluginId?: string;
};

export type ProfileRenderHookResult = {
  rows?: ProfileRenderRow[];
};

export type LinkClickHookCtx = {
  href: string;
  label?: string;
  peerId?: number;
};

export type LinkClickHookResult = {
  action: "allow" | "block" | "rewrite";
  href?: string;
  toast?: string;
};

export type CopyTextHookCtx = {
  text: string;
  peerId?: number;
};

export type CopyTextHookResult = {
  action: "allow" | "block" | "modify";
  text?: string;
  toast?: string;
};

export const PLUGIN_PROTECTION_LEVELS = ["maximum", "standard", "optimal"] as const;
export type PluginProtectionLevel = (typeof PLUGIN_PROTECTION_LEVELS)[number];

export type PluginActivityDecision = "allow" | "deny" | "error" | "timeout" | "crash" | "schema";

export type PluginActivityEntry = {
  id: number;
  at: number;
  pluginId: string;
  kind: "hook" | "dlp" | "sandbox" | "error";
  hook?: string;
  detail: string;
  decision?: PluginActivityDecision;
  durationMs?: number;
};

export type PluginLogEntry = {
  id: number;
  at: number;
  level: "info" | "warn" | "error";
  pluginId: string;
  message: string;
};
