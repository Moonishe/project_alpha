export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
export const DEFAULT_PREVIEW_LINES = 15;
export const DEFAULT_PREVIEW_CHARS = 2000;

export const TEXT_PREVIEW_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "log",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "csv",
  "tsv",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "less",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "svelte",
  "vue",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "ps1",
  "sql",
  "diff",
  "patch",
  "lua",
  "r",
  "swift",
  "dart",
]);

export function fileExtensionLower(fileName: string): string {
  const base = fileName.trim();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot >= base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isTextPreviewableFile(fileName: string, fileSize: number): boolean {
  if (!fileName || fileSize <= 0 || fileSize > MAX_TEXT_PREVIEW_BYTES) return false;
  return TEXT_PREVIEW_EXTENSIONS.has(fileExtensionLower(fileName));
}

export function slicePreviewLines(
  text: string,
  maxLines = DEFAULT_PREVIEW_LINES,
  maxChars = DEFAULT_PREVIEW_CHARS,
): { visible: string; hasMore: boolean; totalLines: number } {
  if (!text) return { visible: "", hasMore: false, totalLines: 0 };
  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  let visible = lines.slice(0, maxLines).join("\n");
  let hasMore = lines.length > maxLines;
  if (visible.length > maxChars) {
    visible = visible.slice(0, maxChars).trimEnd();
    hasMore = true;
  }
  return { visible, hasMore, totalLines };
}
