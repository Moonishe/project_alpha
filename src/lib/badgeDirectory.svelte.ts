import { fetch as httpFetch } from "@tauri-apps/plugin-http";
import kyusRoles from "./assets/kyus-roles.json";

type KyusBadge = "kyus-user" | "kyus-supporter" | "kyus-admin";
type ExteraBadge = "extera-supporter" | "extera-developer";
export type ClientBadge = KyusBadge | ExteraBadge;
export const LOCAL_KYUS_ACCOUNTS = Symbol("local kyus accounts");

const EXTERA_PROFILES_URL = "https://api.exteragram.app/api/v1/profiles";
const CACHE_KEY = "kyus.extera-badges.v1";
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_PROFILES_BYTES = 4 * 1024 * 1024;

function validPeerId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const kyusById = new Map<number, KyusBadge>();
// Later entries win when a user belongs to several groups.
for (const [badge, ids] of [
  ["kyus-user", kyusRoles.users],
  ["kyus-supporter", kyusRoles.supporters],
  ["kyus-admin", kyusRoles.admins],
] as const) {
  for (const id of ids) {
    if (validPeerId(id)) kyusById.set(id, badge);
  }
}

let exteraById = $state.raw(new Map<number, ExteraBadge>());
let cacheLoaded = false;
let refreshAfter = 0;

export function badgesForPeer(id: number | null, localKyus = false): ClientBadge[] {
  if (!validPeerId(id)) return [];
  const kyus = kyusById.get(id) ?? (localKyus ? "kyus-user" : null);
  const extera = exteraById.get(id);
  const badges: ClientBadge[] = [];
  if (kyus) badges.push(kyus);
  if (extera) badges.push(extera);
  return badges;
}

function restoreCache(now: number) {
  try {
    const stored = localStorage.getItem(CACHE_KEY);
    if (!stored) return;
    const { time, roles } = JSON.parse(stored);
    if (!Number.isSafeInteger(time) || time <= 0 || time > now || !Array.isArray(roles)) return;
    const loaded = new Map<number, ExteraBadge>();
    for (const entry of roles) {
      if (!Array.isArray(entry)) continue;
      const [id, badge] = entry;
      if (validPeerId(id) && (badge === "extera-supporter" || badge === "extera-developer")) {
        loaded.set(id, badge);
      }
    }
    exteraById = loaded;
    refreshAfter = time + REFRESH_MS;
  } catch {
    // An unavailable or corrupt cache can be rebuilt from the public directory.
  }
}

async function readProfiles(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > MAX_PROFILES_BYTES) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/** Uses exteraGram's bulk public directory. No account or chat IDs are sent. */
export async function refreshExteraBadges(): Promise<void> {
  const now = Date.now();
  if (!cacheLoaded) {
    cacheLoaded = true;
    restoreCache(now);
  }
  if (now < refreshAfter) return;
  refreshAfter = now + RETRY_MS;

  try {
    const response = await httpFetch(EXTERA_PROFILES_URL, {
      credentials: "omit",
      maxRedirections: 0,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_PROFILES_BYTES) {
      await response.body?.cancel();
      return;
    }
    const profiles = await readProfiles(response);
    if (!Array.isArray(profiles)) return;

    const roles = new Map<number, ExteraBadge>();
    for (const profile of profiles) {
      if (!profile || profile.type !== "USER" || profile.deleted === true || !validPeerId(profile.id)) continue;
      if (profile.status === "DEVELOPER") roles.set(profile.id, "extera-developer");
      else if (profile.status === "SUPPORTER" && !roles.has(profile.id)) roles.set(profile.id, "extera-supporter");
    }
    exteraById = roles;
    const time = Date.now();
    refreshAfter = time + REFRESH_MS;
    localStorage.setItem(CACHE_KEY, JSON.stringify({ time, roles: [...roles] }));
  } catch {
    // Keep the last known directory while offline or if the service is unavailable.
  }
}
