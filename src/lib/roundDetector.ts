import { formatFileSize, type RoundVideoReport } from "./ipc";
import type { IconName } from "./iconPaths";

export type RoundClientTag = {
  badge: string;
  icon: IconName;
  label: string;
};

const MODEL_ICONS: Record<string, IconName> = {
  iPad: "tablet", "Android-планшет": "tablet", iPhone: "smartphone", iPod: "smartphone",
  MacBook: "laptop", "MacBook Air": "laptop", "MacBook Pro": "laptop",
  Mac: "monitor", iMac: "monitor", "Mac mini": "monitor", "Mac Studio": "monitor", "Mac Pro": "monitor",
};

/**
 * Fast 0-IPC heuristic to identify the recording client from a round video's fileName.
 */
export function detectRoundClientFromFilename(fileName?: string | null): RoundClientTag | null {
  if (fileName === undefined || fileName === null) return null;
  const lower = fileName.trim().toLowerCase();
  if (lower === "") {
    return { badge: "Android", icon: "smartphone", label: "Android (предположение, имя файла отсутствует)" };
  }
  if (lower === "video.mp4") {
    return { badge: "iOS", icon: "video", label: "Apple (предположение по имени файла, модель неизвестна)" };
  }
  if (lower.startsWith("round_") || lower.includes("desktop")) {
    return { badge: "Desktop", icon: "monitor", label: "Компьютер (предположение по имени файла, ОС неизвестна)" };
  }
  return { badge: "custom", icon: "video", label: "Устройство неизвестно" };
}

export function roundClientFromReport(report: RoundVideoReport): RoundClientTag | null {
  if (report.confidence === "low") return null;
  const { platform } = report;
  if (platform === "iOS/macOS" || platform === "iOS") {
    return { badge: "Apple", icon: "video", label: "Формат Apple, модель устройства неизвестна" };
  }
  if (platform === "Android") {
    return { badge: "Android", icon: "smartphone", label: "Кодер Android, модель устройства неизвестна" };
  }
  if (platform === "Desktop/FFmpeg") {
    return { badge: "Desktop", icon: "monitor", label: "Кодер FFmpeg, устройство и ОС неизвестны" };
  }
  if (!Object.hasOwn(MODEL_ICONS, platform)) return null;
  return { badge: platform, icon: MODEL_ICONS[platform], label: `${platform} · модель указана в метаданных видео` };
}

/**
 * Formats a Rust RoundVideoReport into a concise multi-line description for modal display.
 */
export function formatRoundReport(report: RoundVideoReport): string {
  const lines = [
    `Платформа: ${report.platform}`,
    `Уверенность: ${report.confidence}`,
    `Файл: ${report.fileName || "—"} (${formatFileSize(report.fileSize)})`,
  ];
  if (report.majorBrand) lines.push(`Контейнер (ftyp): ${report.majorBrand}`);
  if (report.encoder) lines.push(`Кодер: ${report.encoder}`);
  if (report.note) lines.push(report.note);
  return lines.join("\n");
}
