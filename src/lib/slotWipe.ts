import { forgetMediaUrls } from "./ipc";
import { clearEvictedMediaCache } from "./messageMediaCache.svelte";
import { clearP2pKeysForSlot } from "./p2pCrypto";
import { clearRecentChats } from "./recentChats";
import { clearSettingsPresetsSlot } from "./settingsPresets";
import { clearTextPreviewCache } from "./TextFilePreview.svelte";
import { clearLookerSlot } from "./theLooker.svelte";

const DRAFTS_KEY = "kyus.drafts";
const RECENT_FORWARDS_PREFIX = "kyus.recentForwards.v1:";
const CHAT_ORDER_PREFIX = "kyus.chatOrder:";
const FOLDER_ORDER_PREFIX = "kyus.folderOrder:";
const MIRROR_PREFIX = "kyus:mirror:";

/**
 * Erases every WebView-side localStorage / in-memory cache entry belonging to
 * a wiped or logged-out account slot. Shared by both Login.svelte (panic wipe
 * from the login screen) and Main.svelte (panic wipe / logout in-app) so both
 * entry points clear the exact same set of artifacts.
 */
export function clearSlotWebData(slot: string): boolean {
  if (!slot) return true;
  let storageOk = true;
  const draftPrefix = `${slot}:`;

  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(DRAFTS_KEY);
      if (raw !== null) {
        let parsed: unknown = null;
        let parseFailed = false;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parseFailed = true;
        }
        if (parseFailed || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          // Corrupt/unexpected shape must not leave stale data behind on wipe.
          if (parseFailed) storageOk = false;
          localStorage.removeItem(DRAFTS_KEY);
        } else {
          const next = Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(
              ([key]) => !key.startsWith(draftPrefix),
            ),
          );
          localStorage.setItem(DRAFTS_KEY, JSON.stringify(next));
        }
      }
    }
  } catch {
    // Never delete the shared DRAFTS_KEY on a storage/quota error (that would wipe other slots).
    storageOk = false;
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(`${RECENT_FORWARDS_PREFIX}${slot}`);
      localStorage.removeItem(`${FOLDER_ORDER_PREFIX}${slot}`);
      const chatOrderPrefix = `${CHAT_ORDER_PREFIX}${slot}:`;
      const mirrorPrefix = `${MIRROR_PREFIX}${slot}:`;
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && (key.startsWith(chatOrderPrefix) || key.startsWith(mirrorPrefix))) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    storageOk = false;
  }

  const cleanupSteps: Array<() => boolean | void> = [
    () => clearLookerSlot(slot),
    () => clearRecentChats(slot),
    () => clearSettingsPresetsSlot(slot),
    () => clearP2pKeysForSlot(slot),
    () => forgetMediaUrls(slot),
    () => clearEvictedMediaCache(slot),
    () => clearTextPreviewCache(slot),
  ];
  for (const step of cleanupSteps) {
    try {
      if (step() === false) storageOk = false;
    } catch {
      storageOk = false;
    }
  }

  return storageOk;
}
