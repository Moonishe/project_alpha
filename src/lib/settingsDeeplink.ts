import type { SettingsTab } from "./devicePresets";

export const SETTINGS_TABS: readonly SettingsTab[] = [
  "privacy",
  "appearance",
  "interface",
  "tools",
  "memory",
  "account",
];

export function buildSettingsDeeplink(tab: SettingsTab): string {
  return `project-alpha://settings/${tab}`;
}

export function parseSettingsDeeplink(href: string): SettingsTab | null {
  const m = /^(?:project-alpha|kyus):\/\/settings\/([a-z]+)\/?$/i.exec(href.trim());
  if (!m) return null;
  const tab = m[1].toLowerCase() as SettingsTab;
  return SETTINGS_TABS.includes(tab) ? tab : null;
}
