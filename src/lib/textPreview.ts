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

export const TEXT_PREVIEW_DOTFILES = new Set([
  ".env",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".yarnrc",
  ".prettierrc",
  ".eslintrc",
  ".babelrc",
  ".dockerignore",
  ".htaccess",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".vimrc",
]);

export function fileExtensionLower(fileName: string): string {
  const trimmed = fileName.trim();
  const base = trimmed.split(/[/\\]/).pop() ?? trimmed;
  const lower = base.toLowerCase();
  if (!lower) return "";
  if (TEXT_PREVIEW_DOTFILES.has(lower)) {
    return lower.slice(1);
  }
  if (lower.startsWith(".env.") && lower.length > 5) {
    return "env";
  }
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot >= lower.length - 1) return "";
  return lower.slice(dot + 1);
}

export function isTextPreviewableFile(fileName: string, fileSize: number): boolean {
  if (!fileName || !Number.isSafeInteger(fileSize) || fileSize <= 0 || fileSize > MAX_TEXT_PREVIEW_BYTES) return false;
  const trimmed = fileName.trim();
  const base = (trimmed.split(/[/\\]/).pop() ?? trimmed).toLowerCase();
  if (TEXT_PREVIEW_DOTFILES.has(base) || (base.startsWith(".env.") && base.length > 5)) {
    return true;
  }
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
    // Never leave half a UTF-16 surrogate pair at the end of the preview.
    const last = visible.charCodeAt(maxChars - 1);
    const cut = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
    visible = visible.slice(0, Math.max(0, cut)).trimEnd();
    hasMore = true;
  }
  return { visible, hasMore, totalLines };
}
