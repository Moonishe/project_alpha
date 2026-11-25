import { formatFileSize, type RoundVideoReport } from "./ipc";

export type RoundClientTag = {
  badge: "iOS" | "Win" | "Android" | "custom";
  label: string;
};

/**
 * Fast 0-IPC heuristic to identify the recording client from a round video's fileName.
 */
export function detectRoundClientFromFilename(fileName?: string | null): RoundClientTag | null {
  if (fileName === undefined || fileName === null) return null;
  const lower = fileName.trim().toLowerCase();
  if (lower === "") return { badge: "Android", label: "Android" };
  if (lower === "video.mp4") return { badge: "iOS", label: "iPhone / iPad" };
  if (lower.startsWith("round_") || lower.includes("desktop")) {
    return { badge: "Win", label: "Desktop" };
  }
  return { badge: "custom", label: "Сторонний / Клиент" };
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
