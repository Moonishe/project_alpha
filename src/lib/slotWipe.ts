import { forgetMediaUrls } from "./ipc";
import { clearFailedOutgoing } from "./failedOutgoing.svelte";
import { clearEvictedMediaCache } from "./messageMediaCache.svelte";
import { clearP2pKeysForSlot } from "./p2pCrypto";
import { clearRecentChats } from "./recentChats";
import { clearSettingsPresetsSlot } from "./settingsPresets";
import { clearTextPreviewCache } from "./TextFilePreview.svelte";
import { clearLookerSlot } from "./theLooker.svelte";
import { ACTIVITY_PREFIX } from "./activityCalendar";
import { clearInlineBotHistory } from "./inlineBotQuery";
import { clearPanelPlayerPool } from "./panelPlayerPool.svelte";
import { clearOwedState } from "./owedTracker";
import { clearQuickChatsBarSlot } from "./settings.svelte";
import { clearBlockedPeersSlot } from "./moderation.svelte";
import { clearHistoryFlights } from "./historyFlight";
import { clearEphemeralSlot } from "./welcomeMessages.svelte";

const DRAFTS_KEYS = ["project_alpha.drafts", "kyus.drafts"] as const;
const RECENT_FORWARDS_PREFIXES = ["project_alpha.recentForwards.v1:", "kyus.recentForwards.v1:"] as const;
const CHAT_ORDER_PREFIXES = ["project_alpha.chatOrder:", "kyus.chatOrder:"] as const;
const FOLDER_ORDER_PREFIXES = ["project_alpha.folderOrder:", "kyus.folderOrder:"] as const;
const MIRROR_PREFIXES = ["project_alpha:mirror:", "kyus:mirror:"] as const;

/**
 * Erases every WebView-side localStorage / in-memory cache entry belonging to
 * a wiped or logged-out account slot (both current `project_alpha.*` and legacy `kyus.*`).
 * Shared by both Login.svelte (panic wipe from the login screen) and Main.svelte
 * (panic wipe / logout in-app) so both entry points clear the exact same set of artifacts.
 */
export function clearSlotWebData(slot: string): boolean {
  if (!slot) return true;
  let storageOk = true;
  const draftPrefix = `${slot}:`;

  for (const draftsKey of DRAFTS_KEYS) {
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(draftsKey);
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
            localStorage.removeItem(draftsKey);
          } else {
            const next = Object.fromEntries(
              Object.entries(parsed as Record<string, unknown>).filter(
                ([key]) => !key.startsWith(draftPrefix),
              ),
            );
            if (Object.keys(next).length === 0) {
              localStorage.removeItem(draftsKey);
            } else {
              localStorage.setItem(draftsKey, JSON.stringify(next));
            }
          }
        }
      }
    } catch {
      // Never delete the shared drafts key on a storage/quota error (that would wipe other slots).
      storageOk = false;
    }
  }

  try {
    if (typeof localStorage !== "undefined") {
      for (const prefix of RECENT_FORWARDS_PREFIXES) {
        localStorage.removeItem(`${prefix}${slot}`);
      }
      for (const prefix of FOLDER_ORDER_PREFIXES) {
        localStorage.removeItem(`${prefix}${slot}`);
      }
      const matchPrefixes = [
        ACTIVITY_PREFIX + slot + ":",
        ...CHAT_ORDER_PREFIXES.map((p) => `${p}${slot}:`),
        ...MIRROR_PREFIXES.map((p) => `${p}${slot}:`),
      ];
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && matchPrefixes.some((p) => key.startsWith(p))) {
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
    () => clearInlineBotHistory(slot),
    () => clearOwedState(slot),
    () => clearQuickChatsBarSlot(slot),
    () => clearPanelPlayerPool(slot),
    () => forgetMediaUrls(slot),
    () => clearEvictedMediaCache(slot),
    () => clearTextPreviewCache(slot),
    () => clearFailedOutgoing(slot),
    () => clearBlockedPeersSlot(slot),
    () => clearHistoryFlights(slot),
    () => clearEphemeralSlot(slot),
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

/**
 * Async variant used by logout / Panic PIN paths: clears all WebView storage AND
 * awaits Rust DPAPI `secret_wipe_slot`, returning `false` if either step fails.
 */
export async function clearSlotWebDataAsync(slot: string): Promise<boolean> {
  if (!slot) return true;
  let ok = clearSlotWebData(slot);
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      const { api } = await import("./ipc");
      await api.secretWipeSlot(slot);
    } catch {
      ok = false;
    }
  }
  return ok;
}
