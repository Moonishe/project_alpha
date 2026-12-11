import { fetch as httpFetch } from "@tauri-apps/plugin-http";
import projectAlphaRoles from "./assets/project-alpha-roles.json";
import { readMigratedStorage } from "./storageMigration";

type ProjectAlphaBadge = "project_alpha-user" | "project_alpha-supporter" | "project_alpha-admin";
type ExteraBadge = "extera-supporter" | "extera-developer";
export type ClientBadge = ProjectAlphaBadge | ExteraBadge;
export const LOCAL_PROJECT_ALPHA_ACCOUNTS = Symbol("local project_alpha accounts");

const EXTERA_PROFILES_URL = "https://api.exteragram.app/api/v1/profiles";
const CACHE_KEY = "project_alpha.extera-badges.v1";
const LEGACY_CACHE_KEY = "kyus.extera-badges.v1";
const REFRESH_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const MAX_PROFILES_BYTES = 4 * 1024 * 1024;

function validPeerId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const projectAlphaById = new Map<number, ProjectAlphaBadge>();
// Later entries win when a user belongs to several groups.
for (const [badge, ids] of [
  ["project_alpha-user", projectAlphaRoles.users],
  ["project_alpha-supporter", projectAlphaRoles.supporters],
  ["project_alpha-admin", projectAlphaRoles.admins],
] as const) {
  for (const id of ids) {
    if (validPeerId(id)) projectAlphaById.set(id, badge);
  }
}

let exteraDevs = $state.raw<Float64Array>(new Float64Array(0));
let exteraSupporters = $state.raw<Float64Array>(new Float64Array(0));
let cacheLoaded = false;
let refreshAfter = 0;

function hasSortedId(arr: Float64Array, target: number): boolean {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = arr[mid];
    if (val === target) return true;
    if (val < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function toSortedFloat64(ids: Iterable<number>): Float64Array {
  const set = ids instanceof Set ? ids : new Set(ids);
  const out = new Float64Array(set.size);
  let i = 0;
  for (const id of set) {
    out[i++] = id;
  }
  out.sort();
  return out;
}

export function badgesForPeer(id: number | null, localProjectAlpha = false): ClientBadge[] {
  if (!validPeerId(id)) return [];
  const projectAlpha = projectAlphaById.get(id) ?? (localProjectAlpha ? "project_alpha-user" : null);
  const extera: ExteraBadge | null = hasSortedId(exteraDevs, id)
    ? "extera-developer"
    : hasSortedId(exteraSupporters, id)
      ? "extera-supporter"
      : null;
  const badges: ClientBadge[] = [];
  if (projectAlpha) badges.push(projectAlpha);
  if (extera) badges.push(extera);
  return badges;
}

const MAX_CACHE_CHARS = 4 * 1024 * 1024;

function restoreCache(now: number) {
  try {
    const stored = readMigratedStorage(CACHE_KEY, LEGACY_CACHE_KEY);
    if (!stored || stored.length > MAX_CACHE_CHARS) return;
    const parsed = JSON.parse(stored) as {
      v?: unknown;
      time?: unknown;
      d?: unknown;
      s?: unknown;
      roles?: unknown;
    };
    const time = parsed?.time;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0 || time > now) return;

    const devIds: number[] = [];
    const supporterIds: number[] = [];

    if (parsed.v === 2 && Array.isArray(parsed.d) && Array.isArray(parsed.s)) {
      for (const id of parsed.d) {
        if (validPeerId(id)) devIds.push(id);
      }
      const devSet = new Set(devIds);
      for (const id of parsed.s) {
        if (validPeerId(id) && !devSet.has(id)) supporterIds.push(id);
      }
    } else if (Array.isArray(parsed.roles)) {
      const devSet = new Set<number>();
      const supSet = new Set<number>();
      for (const entry of parsed.roles) {
        if (!Array.isArray(entry)) continue;
        const [id, badge] = entry;
        if (!validPeerId(id)) continue;
        if (badge === "extera-developer") {
          devSet.add(id);
          supSet.delete(id);
        } else if (badge === "extera-supporter" && !devSet.has(id)) {
          supSet.add(id);
        }
      }
      for (const id of devSet) devIds.push(id);
      for (const id of supSet) supporterIds.push(id);
    } else {
      return;
    }

    exteraDevs = toSortedFloat64(devIds);
    exteraSupporters = toSortedFloat64(supporterIds);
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

    const devSet = new Set<number>();
    const supporterSet = new Set<number>();
    for (const profile of profiles) {
      if (!profile || profile.type !== "USER" || profile.deleted === true || !validPeerId(profile.id)) continue;
      if (profile.status === "DEVELOPER") {
        devSet.add(profile.id);
        supporterSet.delete(profile.id);
      } else if (profile.status === "SUPPORTER" && !devSet.has(profile.id)) {
        supporterSet.add(profile.id);
      }
    }
    const nextDevs = toSortedFloat64(devSet);
    const nextSupporters = toSortedFloat64(supporterSet);
    exteraDevs = nextDevs;
    exteraSupporters = nextSupporters;
    const time = Date.now();
    refreshAfter = time + REFRESH_MS;
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ v: 2, time, d: Array.from(nextDevs), s: Array.from(nextSupporters) }),
    );
  } catch {
    // Keep the last known directory while offline or if the service is unavailable.
  }
}
