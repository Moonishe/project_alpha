const LEGACY_PREFIXES = ["kyus.", "kyus:"] as const;
const TARGET_PREFIX = "project_alpha";

/**
 * One-time, idempotent soft migration of legacy `kyus.*` / `kyus:*` localStorage
 * keys to `project_alpha.*` / `project_alpha:*`.
 *
 * - Never overwrites a `project_alpha*` key that already exists.
 * - Removes the legacy key ONLY after `setItem` for the new key succeeds (fail-safe on quota errors).
 * - Never throws when `localStorage` is unavailable or restricted.
 */
export function migrateLegacyLocalStorage(): number {
  if (typeof localStorage === "undefined") return 0;
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(LEGACY_PREFIXES[0]) || k.startsWith(LEGACY_PREFIXES[1]))) {
        keys.push(k);
      }
    }
  } catch {
    return 0;
  }

  let migrated = 0;
  for (const oldKey of keys) {
    // Keep retired unscoped `kyus.folder` untouched (DialogList explicitly drops it).
    if (oldKey === "kyus.folder") continue;
    const nextKey = TARGET_PREFIX + oldKey.slice(4);
    try {
      if (localStorage.getItem(nextKey) !== null) continue;
      const value = localStorage.getItem(oldKey);
      if (value === null) continue;
      localStorage.setItem(nextKey, value);
      localStorage.removeItem(oldKey);
      migrated += 1;
    } catch {
      // Leave legacy key intact on storage/quota error.
    }
  }
  return migrated;
}

/** Reads `primaryKey`, softly migrating from `legacyKey` on first access if present. */
export function readMigratedStorage(primaryKey: string, legacyKey: string): string | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const primary = localStorage.getItem(primaryKey);
    if (primary !== null) return primary;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy === null) return null;
    try {
      localStorage.setItem(primaryKey, legacy);
      localStorage.removeItem(legacyKey);
    } catch {
      // Still return legacy value when storage is full or read-only.
    }
    return legacy;
  } catch {
    return null;
  }
}
