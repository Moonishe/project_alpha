import type { LinkPreviewOptions } from "./ipc";

/** Only explicit web URLs outside fenced/inline code are sent to Telegram. */
export function firstPreviewUrl(text: string): string | null {
  const plain = text.slice(0, 32768).replace(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g, " ");
  for (const match of plain.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const value = match[0].replace(/[.,!?;:]+$/, "").replace(/\)+$/, (tail) => {
      const opens = (match[0].match(/\(/g) ?? []).length;
      const closes = (match[0].match(/\)/g) ?? []).length;
      return tail.slice(0, Math.max(0, tail.length - Math.max(0, closes - opens)));
    });
    try {
      const url = new URL(value);
      if (value.length <= 2048 && url.hostname && !url.username && !url.password) return value;
    } catch { /* Incomplete URLs stay ordinary draft text. */ }
  }
  return null;
}

export function previewDefaults(url: string): LinkPreviewOptions {
  return { url, disabled: false, aboveText: false, mediaSize: "auto" };
}

/** Drop stale choices when a send hook or URL rewrite replaces the link. */
export function previewForText(text: string, choice: LinkPreviewOptions | null): LinkPreviewOptions | undefined {
  return choice && firstPreviewUrl(text) === choice.url ? { ...choice } : undefined;
}
