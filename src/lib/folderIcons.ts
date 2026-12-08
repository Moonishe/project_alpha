import type { IconName } from "./iconPaths";
import type { Folder } from "./ipc";

export const FOLDER_ICON_PRESETS = [
  { emoji: "📁", icon: "folder", label: "Папка" },
  { emoji: "👤", icon: "user", label: "Личные" },
  { emoji: "💼", icon: "briefcase", label: "Работа" },
  { emoji: "📢", icon: "broadcast", label: "Каналы" },
  { emoji: "📥", icon: "inbox", label: "Непрочитанные" },
] as const satisfies readonly { emoji: string; icon: IconName; label: string }[];

export function folderIcon(folder: Folder): IconName | null {
  if (folder.emoticon) {
    return FOLDER_ICON_PRESETS.find(({ emoji }) => emoji === folder.emoticon)?.icon ?? null;
  }
  if (folder.excludeRead) return "inbox";
  if (folder.groups || folder.bots) return "folder";
  const people = folder.contacts || folder.nonContacts;
  if (folder.channels && !people) return "broadcast";
  if (people && !folder.channels) return "user";
  return "folder";
}
