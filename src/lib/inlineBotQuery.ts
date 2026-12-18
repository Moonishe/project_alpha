export type InlineBotQuery = { username: string; query: string | null };

/** A mention inside an ordinary sentence never sends that sentence to a bot. */
export function parseInlineBotQuery(text: string): InlineBotQuery | null {
  const match = /^@([a-zA-Z0-9_]{0,32})(?: ([\s\S]*))?$/.exec(text);
  if (!match || (match[2] !== undefined && match[1].length < 3)) return null;
  return { username: match[1].toLowerCase(), query: match[2] ?? null };
}

const POPULAR = ["gif", "vid", "pic", "vote"];
function key(slot: string): string { return `alpha.inline-bots.${slot}`; }
export function inlineBotSuggestions(slot: string, prefix: string): string[] {
  let recent: string[] = [];
  try { const value: unknown = JSON.parse(localStorage.getItem(key(slot)) ?? "[]"); if (Array.isArray(value)) recent = value.filter((v): v is string => typeof v === "string" && /^[a-z0-9_]{3,32}$/.test(v)).slice(0, 12); } catch { /* Optional local history. */ }
  return [...new Set([...recent, ...POPULAR])].filter(name => name.startsWith(prefix)).slice(0, 8);
}
export function rememberInlineBot(slot: string, username: string): void {
  if (!/^[a-z0-9_]{3,32}$/.test(username)) return;
  try { localStorage.setItem(key(slot), JSON.stringify([username, ...inlineBotSuggestions(slot, "").filter(name => name !== username)].slice(0, 12))); } catch { /* Storage may be disabled. */ }
}

/** Removes account-local suggestions during logout or a slot wipe. */
export function clearInlineBotHistory(slot: string): boolean {
  if (!slot) return true;
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key(slot));
    return true;
  } catch {
    return false;
  }
}
