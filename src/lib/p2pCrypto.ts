const STORAGE_KEY = "project_alpha:p2p:v1";
const LEGACY_STORAGE_KEY = "kyus:p2p:v1";

export type P2pEnvelope =
  | { kind: "key"; pubKey: string }
  | { kind: "ink"; iv: string; ct: string }
  | { kind: "capsule"; unlockAt: number; iv: string; ct: string };

type StoredPeerKeys = {
  ownPrivJwk: JsonWebKey;
  ownPubSpki: string;
  peerPubSpki?: string;
  /** Peer public key SPKI explicitly confirmed out-of-band by fingerprint comparison. */
  verifiedPeerPubSpki?: string;
  /** Persisted 128-bit SHA-256 safety fingerprint of the verified sorted key pair. */
  verifiedFingerprint?: string;
  ownHistory?: JsonWebKey[];
  peerHistory?: string[];
  /** True once we generated an outbound offer or confirmed delivery of a reply offer for this ownPubSpki. */
  ownOfferDelivered?: boolean;
  /** Peer public key for which our reply offer send succeeded. */
  replySentToPeerPub?: string;
};

const MAX_KEY_HISTORY = 16;

function pushUniqueKey<T>(
  list: T[] | undefined,
  value: T,
  keyOf: (item: T) => string,
  excludeKey?: string,
): T[] {
  const valKey = keyOf(value);
  const out: T[] = [];
  const seen = new Set<string>();
  if (excludeKey) seen.add(excludeKey);
  if (!seen.has(valKey)) {
    out.push(value);
    seen.add(valKey);
  }
  for (const item of list ?? []) {
    const k = keyOf(item);
    if (!seen.has(k)) {
      out.push(item);
      seen.add(k);
    }
    if (out.length >= MAX_KEY_HISTORY) break;
  }
  return out;
}

type KeyStore = Record<string, StoredPeerKeys>;

const memoryFallback = new Map<string, string>();
type QueuedKeyOfferIntent =
  | { kind: "own-offer"; ownPubSpki: string; seenInQueue?: boolean }
  | { kind: "reply"; ownPubSpki: string; peerPubSpki: string; seenInQueue?: boolean };
const queuedKeyIntents = new Map<string, QueuedKeyOfferIntent>();
const p2pStateListeners = new Set<(slot: string, peerId: number | null) => void>();

function notifyP2pState(slot: string, peerId: number | null): void {
  for (const listener of [...p2pStateListeners]) {
    try {
      listener(slot, peerId);
    } catch {
      // Keep notifying other listeners.
    }
  }
}

export function subscribeP2pState(cb: (slot: string, peerId: number | null) => void): () => void {
  p2pStateListeners.add(cb);
  return () => {
    p2pStateListeners.delete(cb);
  };
}
const KEY_PREFIX = "project_alpha-p2p:key:v1:";
const INK_PREFIX = "project_alpha-ink:v1:";
const CAPSULE_PREFIX = "project_alpha-capsule:v1:";
const LEGACY_KEY_PREFIX = "kyus-p2p:key:v1:";
const LEGACY_INK_PREFIX = "kyus-ink:v1:";
const LEGACY_CAPSULE_PREFIX = "kyus-capsule:v1:";

function peerStorageKey(slot: string, peerId: number): string {
  return `${slot}:${peerId}`;
}

let writeFailed = false;
/** Tombstones for wiped slots whose deletion could not be persisted to localStorage,
 * so `readStore()` never resurrects deleted P2P keys from stale storage. */
const wipedSlotTombstones = new Set<string>();

function parseStoreJson(raw: string | null): KeyStore {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as KeyStore) : {};
  } catch {
    return {};
  }
}

function readStoreWithStatus(): { store: KeyStore; storageReadFailed: boolean } {
  let base: KeyStore = {};
  let storageReadFailed = false;
  if (typeof localStorage !== "undefined") {
    try {
      const legacy = parseStoreJson(localStorage.getItem(LEGACY_STORAGE_KEY));
      const primary = parseStoreJson(localStorage.getItem(STORAGE_KEY));
      base = { ...legacy, ...primary };
    } catch {
      base = {};
      storageReadFailed = true;
    }
  }
  // Only filter stale localStorage entries with tombstones; freshly written
  // in-memory fallback entries after a failed wipe remain readable.
  if (wipedSlotTombstones.size > 0) {
    for (const k of Object.keys(base)) {
      const sep = k.indexOf(":");
      if (sep > 0 && wipedSlotTombstones.has(k.slice(0, sep))) {
        delete base[k];
      }
    }
  }
  const fallbackRaw = memoryFallback.get(STORAGE_KEY) ?? null;
  const store = fallbackRaw ? { ...base, ...parseStoreJson(fallbackRaw) } : base;
  return { store, storageReadFailed };
}

function readStore(): KeyStore {
  return readStoreWithStatus().store;
}

function mirrorStoreToDpapiVault(store: KeyStore): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const bySlot = new Map<string, KeyStore>();
  for (const [key, val] of Object.entries(store)) {
    const colon = key.indexOf(":");
    if (colon <= 0) continue;
    const slot = key.slice(0, colon);
    let bucket = bySlot.get(slot);
    if (!bucket) {
      bucket = {};
      bySlot.set(slot, bucket);
    }
    bucket[key] = val;
  }
  const myEpoch = storeEpoch;
  const serialized = JSON.stringify(store);
  vaultChain = vaultChain
    .then(async () => {
      if (myEpoch !== storeEpoch) return;
      const { api } = await import("./ipc");
      if (myEpoch !== storeEpoch) return;
      for (const [slot, bucket] of bySlot) {
        if (myEpoch !== storeEpoch) return;
        await api.secretSet(`slot:${slot}:p2p`, JSON.stringify(bucket));
      }
      // Once mirrored to Win32 DPAPI vault, keep store in memory fallback and
      // remove plaintext ECDH private JWKs from localStorage.
      if (myEpoch !== storeEpoch) return;
      try {
        if (bySlot.size > 0 && typeof localStorage !== "undefined") {
          memoryFallback.set(STORAGE_KEY, serialized);
          localStorage.removeItem(STORAGE_KEY);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      } catch {
        // Ignore storage errors after DPAPI write succeeded.
      }
    })
    .catch(() => {});
}

let storeEpoch = 0;
let vaultChain: Promise<void> = Promise.resolve();
const pendingVaultDeleteSeq = new Map<string, number>();
const slotWipeGeneration = new Map<string, number>();

function enqueueSlotVaultDelete(slot: string): void {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const seq = (pendingVaultDeleteSeq.get(slot) ?? 0) + 1;
  pendingVaultDeleteSeq.set(slot, seq);
  // Never cancel a mandatory slot deletion via global `storeEpoch`: wiping slot B
  // must never drop slot A's queued `secretDelete`. Because `vaultChain` is FIFO,
  // any later `secretSet` for the same slot executes cleanly after this delete.
  vaultChain = vaultChain
    .then(async () => {
      const { api } = await import("./ipc");
      await api.secretDelete(`slot:${slot}:p2p`);
      if (pendingVaultDeleteSeq.get(slot) === seq) {
        pendingVaultDeleteSeq.delete(slot);
      }
    })
    .catch(() => {
      // Keep the slot marked in `pendingVaultDeleteSeq` if vault deletion failed so
      // a subsequent `hydrateP2pKeysFromVault(slot)` won't silently resurrect it.
    });
}

/** Hydrates slot P2P keys from the DPAPI-encrypted Rust vault (and migrates any legacy localStorage entry). */
export async function hydrateP2pKeysFromVault(slot: string): Promise<void> {
  if (!slot || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const myEpoch = storeEpoch;
  if (wipedSlotTombstones.has(slot) || pendingVaultDeleteSeq.has(slot)) return;
  const run = vaultChain
    .then(async () => {
      if (myEpoch !== storeEpoch || wipedSlotTombstones.has(slot) || pendingVaultDeleteSeq.has(slot)) return;
      const { api } = await import("./ipc");
      if (myEpoch !== storeEpoch || wipedSlotTombstones.has(slot) || pendingVaultDeleteSeq.has(slot)) return;
      const raw = await api.secretGet(`slot:${slot}:p2p`);
      if (myEpoch !== storeEpoch || wipedSlotTombstones.has(slot) || pendingVaultDeleteSeq.has(slot)) return;
      const current = readStore();
      if (raw) {
        const parsed = parseStoreJson(raw);
        // Prefer fresher in-memory keys over older vaulted entries on same peer key.
        const merged: KeyStore = { ...parsed, ...current };
        const prefix = `${slot}:`;
        const mergedSlotEntries: KeyStore = {};
        let hasNewLocalKeys = false;
        for (const [k, v] of Object.entries(merged)) {
          if (k.startsWith(prefix)) {
            mergedSlotEntries[k] = v;
            if (JSON.stringify(parsed[k]) !== JSON.stringify(v)) {
              hasNewLocalKeys = true;
            }
          }
        }
        if (hasNewLocalKeys && Object.keys(mergedSlotEntries).length > 0) {
          await api.secretSet(`slot:${slot}:p2p`, JSON.stringify(mergedSlotEntries));
          if (myEpoch !== storeEpoch || wipedSlotTombstones.has(slot) || pendingVaultDeleteSeq.has(slot)) return;
        }
        memoryFallback.set(STORAGE_KEY, JSON.stringify(merged));
        // Scrub any leftover plaintext copies for this slot from both localStorage keys
        // only after all fresher local entries are safely persisted to the vault.
        scrubSlotFromLocalStorageKey(STORAGE_KEY, slot);
        scrubSlotFromLocalStorageKey(LEGACY_STORAGE_KEY, slot);
      } else {
        const prefix = `${slot}:`;
        const legacyEntries: KeyStore = {};
        for (const [k, v] of Object.entries(current)) {
          if (k.startsWith(prefix)) legacyEntries[k] = v;
        }
        if (Object.keys(legacyEntries).length > 0) {
          await api.secretSet(`slot:${slot}:p2p`, JSON.stringify(legacyEntries));
          if (myEpoch !== storeEpoch || wipedSlotTombstones.has(slot)) return;
          memoryFallback.set(STORAGE_KEY, JSON.stringify(current));
          // Scrub ONLY the migrated slot from both primary and legacy localStorage keys;
          // never re-serialize other in-memory vaulted slots back to plaintext localStorage.
          scrubSlotFromLocalStorageKey(STORAGE_KEY, slot);
          scrubSlotFromLocalStorageKey(LEGACY_STORAGE_KEY, slot);
        }
      }
    })
    .catch(() => {
      // Vault unavailable: keep local store gracefully.
    });
  vaultChain = run;
  await run;
}

function writeStore(store: KeyStore): boolean {
  storeEpoch += 1;
  const raw = JSON.stringify(store);
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    writeFailed = false;
    memoryFallback.set(STORAGE_KEY, raw);
    // Keep any existing wipedSlotTombstones until legacy/primary localStorage
    // plaintext copies are explicitly scrubbed by `clearP2pKeysForSlot` or vault mirror.
    mirrorStoreToDpapiVault(store);
    return true;
  }
  if (typeof localStorage === "undefined") {
    writeFailed = false;
    memoryFallback.set(STORAGE_KEY, raw);
    wipedSlotTombstones.clear();
    return true;
  }
  try {
    localStorage.setItem(STORAGE_KEY, raw);
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Best-effort cleanup of legacy key once migrated.
    }
    writeFailed = false;
    memoryFallback.delete(STORAGE_KEY);
    // Persisted cleanly: tombstones are now reflected in localStorage.
    wipedSlotTombstones.clear();
    return true;
  } catch {
    // Fall through to memory fallback; subsequent writes retry localStorage.
  }
  writeFailed = true;
  memoryFallback.set(STORAGE_KEY, raw);
  return false;
}

function clearMemoryFallbackSlot(slot: string): void {
  const raw = memoryFallback.get(STORAGE_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as KeyStore;
    const prefix = `${slot}:`;
    let changed = false;
    for (const k of Object.keys(parsed)) {
      if (k.startsWith(prefix)) {
        delete parsed[k];
        changed = true;
      }
    }
    if (changed) memoryFallback.set(STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    memoryFallback.delete(STORAGE_KEY);
  }
}

function scrubSlotFromLocalStorageKey(storageKey: string, slot: string): boolean {
  if (typeof localStorage === "undefined") return true;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return true;
    const parsed = parseStoreJson(raw);
    const prefix = `${slot}:`;
    let changed = false;
    for (const k of Object.keys(parsed)) {
      if (k.startsWith(prefix)) {
        delete parsed[k];
        changed = true;
      }
    }
    if (!changed) return true;
    if (Object.keys(parsed).length === 0) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, JSON.stringify(parsed));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearP2pKeysForSlot(slot: string): boolean {
  if (!slot) return true;
  storeEpoch += 1;
  slotWipeGeneration.set(slot, (slotWipeGeneration.get(slot) ?? 0) + 1);
  const slotPrefix = `${slot}:`;
  for (const key of [...queuedKeyIntents.keys()]) {
    if (key.startsWith(slotPrefix)) queuedKeyIntents.delete(key);
  }
  notifyP2pState(slot, null);
  const { store, storageReadFailed } = readStoreWithStatus();
  if (storageReadFailed) {
    // Do not overwrite localStorage with an empty snapshot (which could erase
    // other slots), and do not report success while unreadable keys may remain;
    // still re-mirror surviving in-memory slots to the vault (replacing any
    // mirror invalidated by `storeEpoch`) and request DPAPI deletion for `slot`.
    wipedSlotTombstones.add(slot);
    clearMemoryFallbackSlot(slot);
    const survivingRaw = memoryFallback.get(STORAGE_KEY);
    if (survivingRaw && typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
      mirrorStoreToDpapiVault(parseStoreJson(survivingRaw));
    }
    enqueueSlotVaultDelete(slot);
    return false;
  }
  const prefix = `${slot}:`;
  let changed = false;
  for (const k of Object.keys(store)) {
    if (k.startsWith(prefix)) {
      delete store[k];
      changed = true;
    }
  }
  const scrubbedPrimary = scrubSlotFromLocalStorageKey(STORAGE_KEY, slot);
  const scrubbedLegacy = scrubSlotFromLocalStorageKey(LEGACY_STORAGE_KEY, slot);
  // Always enqueue a fresh store write after bumping `storeEpoch` so another
  // slot's pending vault mirror invalidated by this wipe is replaced cleanly.
  const wrote = writeStore(store);
  const persisted = scrubbedPrimary && scrubbedLegacy && wrote;
  if (persisted) {
    wipedSlotTombstones.delete(slot);
  } else {
    wipedSlotTombstones.add(slot);
  }
  clearMemoryFallbackSlot(slot);
  enqueueSlotVaultDelete(slot);
  return persisted;
}

/** Awaits pending DPAPI vault mirror/delete promises (for deterministic tests). */
export function _flushP2pVaultChainForTest(): Promise<void> {
  return vaultChain;
}

export function _resetP2pVaultStateForTest(): void {
  pendingVaultDeleteSeq.clear();
  wipedSlotTombstones.clear();
  memoryFallback.delete(STORAGE_KEY);
  queuedKeyIntents.clear();
  p2pStateListeners.clear();
}

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64Url(b64u: string): Uint8Array<ArrayBuffer> {
  const padLen = (4 - (b64u.length % 4)) % 4;
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto недоступен в текущей среде");
  }
  return subtle;
}

export function hasP2pEnvelopePrefix(text: string): boolean {
  return (
    text.startsWith("project_alpha-p2p:") ||
    text.startsWith("project_alpha-ink:") ||
    text.startsWith("project_alpha-capsule:") ||
    text.startsWith("kyus-p2p:") ||
    text.startsWith("kyus-ink:") ||
    text.startsWith("kyus-capsule:")
  );
}

export function parseP2pEnvelope(text: string): P2pEnvelope | null {
  const trimmed = text.trim();
  const keyPrefix = trimmed.startsWith(KEY_PREFIX)
    ? KEY_PREFIX
    : trimmed.startsWith(LEGACY_KEY_PREFIX)
      ? LEGACY_KEY_PREFIX
      : null;
  if (keyPrefix) {
    const pubKey = trimmed.slice(keyPrefix.length).trim();
    if (/^[A-Za-z0-9_-]{40,256}$/.test(pubKey)) {
      return { kind: "key", pubKey };
    }
    return null;
  }
  const inkPrefix = trimmed.startsWith(INK_PREFIX)
    ? INK_PREFIX
    : trimmed.startsWith(LEGACY_INK_PREFIX)
      ? LEGACY_INK_PREFIX
      : null;
  if (inkPrefix) {
    const rest = trimmed.slice(inkPrefix.length).trim();
    const dot = rest.indexOf(".");
    if (dot <= 0) return null;
    const iv = rest.slice(0, dot);
    const ct = rest.slice(dot + 1);
    if (/^[A-Za-z0-9_-]{12,64}$/.test(iv) && /^[A-Za-z0-9_-]{20,}$/.test(ct)) {
      return { kind: "ink", iv, ct };
    }
    return null;
  }
  const capsulePrefix = trimmed.startsWith(CAPSULE_PREFIX)
    ? CAPSULE_PREFIX
    : trimmed.startsWith(LEGACY_CAPSULE_PREFIX)
      ? LEGACY_CAPSULE_PREFIX
      : null;
  if (capsulePrefix) {
    const rest = trimmed.slice(capsulePrefix.length).trim();
    const colon = rest.indexOf(":");
    if (colon <= 0) return null;
    const unlockStr = rest.slice(0, colon);
    const payload = rest.slice(colon + 1);
    const unlockAt = Number(unlockStr);
    if (!Number.isSafeInteger(unlockAt) || unlockAt <= 0) return null;
    const dot = payload.indexOf(".");
    if (dot <= 0) return null;
    const iv = payload.slice(0, dot);
    const ct = payload.slice(dot + 1);
    if (/^[A-Za-z0-9_-]{12,64}$/.test(iv) && /^[A-Za-z0-9_-]{20,}$/.test(ct)) {
      return { kind: "capsule", unlockAt, iv, ct };
    }
    return null;
  }
  return null;
}

export function hasPeerKey(slot: string, peerId: number): boolean {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  return Boolean(entry?.ownPrivJwk && entry?.peerPubSpki);
}

export function isPeerKeyVerified(slot: string, peerId: number): boolean {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  return Boolean(
    entry?.ownPrivJwk &&
      entry?.ownPubSpki &&
      entry?.peerPubSpki &&
      entry.verifiedPeerPubSpki === entry.peerPubSpki &&
      entry.verifiedFingerprint,
  );
}

async function computePairFingerprint(ownPubSpki: string, peerPubSpki: string): Promise<string> {
  const ordered = ownPubSpki <= peerPubSpki ? `${ownPubSpki}|${peerPubSpki}` : `${peerPubSpki}|${ownPubSpki}`;
  const data = toOwnedBytes(new TextEncoder().encode(`project_alpha:p2p:fp:v1:${ordered}`));
  const digest = new Uint8Array(await requireSubtle().digest("SHA-256", data));
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return hex.match(/.{1,4}/g)?.join("-") ?? hex;
}

/** Computes a symmetric 128-bit out-of-band safety fingerprint over the sorted
 * `(ownPubSpki, peerPubSpki)` pair so both peers see the exact same code. */
export async function getPeerKeyFingerprint(slot: string, peerId: number): Promise<string | null> {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  if (!entry?.ownPubSpki || !entry?.peerPubSpki) return null;
  return computePairFingerprint(entry.ownPubSpki, entry.peerPubSpki);
}

/** Confirms the active peer ECDH key out-of-band and persists its verified fingerprint.
 * Must be called before `encryptInvisibleInk` / `encryptTimeCapsule` will encrypt. */
export async function verifyPeerKey(
  slot: string,
  peerId: number,
  expectedFingerprint?: string,
): Promise<string> {
  const key = peerStorageKey(slot, peerId);
  const store = readStore();
  const entry = store[key];
  if (!entry?.ownPubSpki || !entry?.peerPubSpki) {
    throw new Error("Сначала обменяйтесь P2P-ключом с собеседником");
  }
  const fp = await computePairFingerprint(entry.ownPubSpki, entry.peerPubSpki);
  if (expectedFingerprint !== undefined && expectedFingerprint.trim().toUpperCase() !== fp) {
    throw new Error("Отпечаток P2P-ключа не совпадает");
  }
  const latestStore = readStore();
  const latest = latestStore[key];
  if (!latest || latest.ownPubSpki !== entry.ownPubSpki || latest.peerPubSpki !== entry.peerPubSpki) {
    throw new Error("P2P-ключ изменился во время проверки, повторите сверку");
  }
  latestStore[key] = {
    ...latest,
    verifiedPeerPubSpki: latest.peerPubSpki,
    verifiedFingerprint: fp,
  };
  writeStore(latestStore);
  return fp;
}

export function isOwnKeyOffer(slot: string, peerId: number, pubKey: string): boolean {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  return Boolean(entry?.ownPubSpki && entry.ownPubSpki === pubKey);
}

let keyWriteChain: Promise<unknown> = Promise.resolve();

async function ensureOwnPair(
  slot: string,
  peerId: number,
  rotate = false,
  expectedWipeGen?: number,
): Promise<StoredPeerKeys> {
  const myWipeGen = expectedWipeGen ?? (slotWipeGeneration.get(slot) ?? 0);
  const task = keyWriteChain.then(async () => {
    if ((slotWipeGeneration.get(slot) ?? 0) !== myWipeGen) {
      throw new Error("P2P-ключи слота были очищены");
    }
    const store = readStore();
    const key = peerStorageKey(slot, peerId);
    const existing = store[key];
    if (!rotate && existing?.ownPrivJwk && existing?.ownPubSpki) {
      return existing;
    }
    const subtle = requireSubtle();
    const pair = await subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveKey"],
    );
    const ownPrivJwk = await subtle.exportKey("jwk", pair.privateKey);
    const spki = await subtle.exportKey("spki", pair.publicKey);
    if ((slotWipeGeneration.get(slot) ?? 0) !== myWipeGen) {
      throw new Error("P2P-ключи слота были очищены");
    }
    const latestStore = readStore();
    const latestExisting = latestStore[key];
    const ownHistory = latestExisting?.ownPrivJwk
      ? pushUniqueKey(
          latestExisting.ownHistory,
          latestExisting.ownPrivJwk,
          (j) => String(j.d ?? JSON.stringify(j)),
          String(ownPrivJwk.d ?? JSON.stringify(ownPrivJwk)),
        )
      : latestExisting?.ownHistory;
    const next: StoredPeerKeys = {
      ...(latestExisting ?? {}),
      ownPrivJwk,
      ownPubSpki: toB64Url(new Uint8Array(spki)),
      // New/rotated own pair has not been delivered yet; force reply on incoming offers.
      ownOfferDelivered: false,
      replySentToPeerPub: undefined,
      // Rotating own key changes the session fingerprint and requires re-verification.
      verifiedPeerPubSpki: undefined,
      verifiedFingerprint: undefined,
      ...(ownHistory?.length ? { ownHistory } : {}),
    };
    latestStore[key] = next;
    writeStore(latestStore);
    return next;
  });
  keyWriteChain = task.then(() => {}, () => {});
  return task;
}

async function deriveAesKeyFromPair(
  ownPrivJwk: JsonWebKey,
  peerPubSpki: string,
): Promise<CryptoKey> {
  const subtle = requireSubtle();
  const ownPriv = await subtle.importKey(
    "jwk",
    ownPrivJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveKey"],
  );
  const peerPub = await subtle.importKey(
    "spki",
    fromB64Url(peerPubSpki),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  return subtle.deriveKey(
    { name: "ECDH", public: peerPub },
    ownPriv,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function deriveAesKey(slot: string, peerId: number): Promise<CryptoKey> {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  if (!entry?.ownPrivJwk || !entry?.peerPubSpki) {
    throw new Error("Сначала обменяйтесь P2P-ключом с собеседником");
  }
  if (!entry.verifiedPeerPubSpki || entry.verifiedPeerPubSpki !== entry.peerPubSpki || !entry.verifiedFingerprint) {
    throw new Error("Подтвердите отпечаток P2P-ключа собеседника перед шифрованием");
  }
  return deriveAesKeyFromPair(entry.ownPrivJwk, entry.peerPubSpki);
}

async function decryptWithKeyHistory(
  slot: string,
  peerId: number,
  iv: string,
  ct: string,
  aad: BufferSource,
): Promise<string> {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  const ownKeys: JsonWebKey[] = [];
  if (entry?.ownPrivJwk) ownKeys.push(entry.ownPrivJwk);
  if (entry?.ownHistory?.length) ownKeys.push(...entry.ownHistory);

  const peerKeys: string[] = [];
  if (entry?.peerPubSpki) peerKeys.push(entry.peerPubSpki);
  if (entry?.peerHistory?.length) peerKeys.push(...entry.peerHistory);

  if (ownKeys.length === 0 || peerKeys.length === 0) {
    throw new Error("Сначала обменяйтесь P2P-ключом с собеседником");
  }

  const subtle = requireSubtle();
  const ivBytes = fromB64Url(iv);
  const ctBytes = fromB64Url(ct);
  let lastErr: unknown = null;

  for (const ownPriv of ownKeys) {
    for (const peerPub of peerKeys) {
      try {
        const aesKey = await deriveAesKeyFromPair(ownPriv, peerPub);
        const ptBuf = await subtle.decrypt(
          { name: "AES-GCM", iv: ivBytes, additionalData: aad },
          aesKey,
          ctBytes,
        );
        return new TextDecoder().decode(ptBuf);
      } catch (err) {
        lastErr = err;
      }
    }
  }
  throw lastErr ?? new Error("Не удалось расшифровать P2P-сообщение");
}

export async function createKeyOffer(
  slot: string,
  peerId: number,
  rotate = false,
  markDelivered = true,
): Promise<string> {
  const myWipeGen = slotWipeGeneration.get(slot) ?? 0;
  const entry = await ensureOwnPair(slot, peerId, rotate, myWipeGen);
  if ((slotWipeGeneration.get(slot) ?? 0) !== myWipeGen) {
    throw new Error("P2P-ключи слота были очищены");
  }
  if (markDelivered) {
    markOwnKeyOfferSent(slot, peerId);
  }
  return `${KEY_PREFIX}${entry.ownPubSpki}`;
}

export function markOwnKeyOfferSent(
  slot: string,
  peerId: number,
  expectedOwnPubSpki?: string,
): boolean {
  const store = readStore();
  const key = peerStorageKey(slot, peerId);
  const current = store[key];
  if (!current) return false;
  if (expectedOwnPubSpki !== undefined && current.ownPubSpki !== expectedOwnPubSpki) return false;
  store[key] = {
    ...current,
    ownOfferDelivered: true,
  };
  writeStore(store);
  const queued = queuedKeyIntents.get(key);
  if (queued && (!expectedOwnPubSpki || queued.ownPubSpki === expectedOwnPubSpki)) {
    queuedKeyIntents.delete(key);
  }
  notifyP2pState(slot, peerId);
  return true;
}

export function markKeyOfferReplySent(
  slot: string,
  peerId: number,
  peerPubKey: string,
  expectedOwnPubSpki?: string,
): boolean {
  const store = readStore();
  const key = peerStorageKey(slot, peerId);
  const current = store[key];
  if (!current) return false;
  if (expectedOwnPubSpki !== undefined && current.ownPubSpki !== expectedOwnPubSpki) return false;
  if (current.peerPubSpki !== peerPubKey) return false;
  store[key] = {
    ...current,
    ownOfferDelivered: true,
    replySentToPeerPub: peerPubKey,
  };
  writeStore(store);
  const queued = queuedKeyIntents.get(key);
  if (queued && (!expectedOwnPubSpki || queued.ownPubSpki === expectedOwnPubSpki)) {
    queuedKeyIntents.delete(key);
  }
  notifyP2pState(slot, peerId);
  return true;
}

export function markKeyOfferQueued(
  slot: string,
  peerId: number,
  ownPubSpki: string,
  peerPubSpki?: string,
): void {
  const key = peerStorageKey(slot, peerId);
  const current = readStore()[key];
  if (!current || current.ownPubSpki !== ownPubSpki || current.ownOfferDelivered) return;
  const previous = queuedKeyIntents.get(key);
  const seenInQueue = previous?.ownPubSpki === ownPubSpki && previous.seenInQueue === true;
  if (peerPubSpki !== undefined) {
    if (current.peerPubSpki !== peerPubSpki) return;
    queuedKeyIntents.set(key, { kind: "reply", ownPubSpki, peerPubSpki, seenInQueue });
  } else {
    queuedKeyIntents.set(key, { kind: "own-offer", ownPubSpki, seenInQueue });
  }
  notifyP2pState(slot, peerId);
}

export function clearQueuedKeyOffer(
  slot: string,
  peerId: number,
  expectedOwnPubSpki?: string,
): void {
  const key = peerStorageKey(slot, peerId);
  const queued = queuedKeyIntents.get(key);
  if (!queued) return;
  if (expectedOwnPubSpki !== undefined && queued.ownPubSpki !== expectedOwnPubSpki) return;
  queuedKeyIntents.delete(key);
  notifyP2pState(slot, peerId);
}

export function hasQueuedKeyOffer(slot: string, peerId: number): boolean {
  const key = peerStorageKey(slot, peerId);
  const queued = queuedKeyIntents.get(key);
  if (!queued) return false;
  const current = readStore()[key];
  if (!current || current.ownPubSpki !== queued.ownPubSpki || current.ownOfferDelivered) {
    queuedKeyIntents.delete(key);
    return false;
  }
  return true;
}

export function hasQueuedKeyReply(slot: string, peerId: number, peerPubKey: string): boolean {
  const key = peerStorageKey(slot, peerId);
  const queued = queuedKeyIntents.get(key);
  if (!queued) return false;
  const current = readStore()[key];
  if (
    !current ||
    current.ownPubSpki !== queued.ownPubSpki ||
    current.peerPubSpki !== peerPubKey ||
    current.ownOfferDelivered ||
    current.replySentToPeerPub === peerPubKey
  ) {
    if (!current || current.ownPubSpki !== queued.ownPubSpki || current.ownOfferDelivered) {
      queuedKeyIntents.delete(key);
    }
    return false;
  }
  return queued.kind === "own-offer" || queued.peerPubSpki === peerPubKey;
}

export function syncQueuedKeyOfferWithOutbox(
  slot: string,
  peerId: number,
  rows: readonly { label: string }[],
  forceReconcile = false,
): void {
  const key = peerStorageKey(slot, peerId);
  const queued = queuedKeyIntents.get(key);
  // A durable submission can outlive both Chat and its in-memory intent.
  // Match only the current account's own key, never infer a delivery here.
  const current = !queued && rows.length ? readStore()[key] : undefined;
  const ownPubSpki = queued?.ownPubSpki ?? current?.ownPubSpki;
  if (!ownPubSpki) return;
  const stillQueued = rows.some((row) => {
    if (!hasP2pEnvelopePrefix(row.label)) return false;
    const env = parseP2pEnvelope(row.label);
    return env?.kind === "key" && env.pubKey === ownPubSpki;
  });
  if (!queued) {
    if (stillQueued && current && !current.ownOfferDelivered) {
      queuedKeyIntents.set(key, { kind: "own-offer", ownPubSpki, seenInQueue: true });
      notifyP2pState(slot, peerId);
    }
    return;
  }
  if (stillQueued) {
    queued.seenInQueue = true;
    return;
  }
  if (queued.seenInQueue || forceReconcile) {
    queuedKeyIntents.delete(key);
    notifyP2pState(slot, peerId);
  }
}

export function reconcileDeliveredP2pMessages(
  slot: string,
  messages: readonly { peerId: number; outgoing: boolean; text: string; deleted?: boolean }[],
): boolean {
  let updated = false;
  for (const msg of messages) {
    if (!msg.outgoing || msg.deleted || !hasP2pEnvelopePrefix(msg.text)) continue;
    const env = parseP2pEnvelope(msg.text);
    if (!env || env.kind !== "key") continue;
    const key = peerStorageKey(slot, msg.peerId);
    const current = readStore()[key];
    if (!current || current.ownPubSpki !== env.pubKey) continue;
    const queued = queuedKeyIntents.get(key);
    if (
      queued &&
      queued.kind === "reply" &&
      queued.ownPubSpki === env.pubKey &&
      current.peerPubSpki === queued.peerPubSpki
    ) {
      if (markKeyOfferReplySent(slot, msg.peerId, queued.peerPubSpki, env.pubKey)) {
        updated = true;
      }
    } else if (!current.ownOfferDelivered || queued?.ownPubSpki === env.pubKey) {
      if (markOwnKeyOfferSent(slot, msg.peerId, env.pubKey)) {
        updated = true;
      }
    }
  }
  return updated;
}

export function hasPendingKeyReply(slot: string, peerId: number, peerPubKey: string): boolean {
  const entry = readStore()[peerStorageKey(slot, peerId)];
  if (!entry || !entry.ownPubSpki) return false;
  if (entry.peerPubSpki !== peerPubKey) return false;
  if (hasQueuedKeyReply(slot, peerId, peerPubKey)) return false;
  return !entry.ownOfferDelivered && entry.replySentToPeerPub !== peerPubKey;
}

export async function acceptKeyOffer(
  slot: string,
  peerId: number,
  peerPubKey: string,
): Promise<{ replyOffer: string | null }> {
  const myWipeGen = slotWipeGeneration.get(slot) ?? 0;
  const subtle = requireSubtle();
  // Validate peer SPKI before persisting.
  await subtle.importKey(
    "spki",
    fromB64Url(peerPubKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  if ((slotWipeGeneration.get(slot) ?? 0) !== myWipeGen) {
    throw new Error("P2P-ключи слота были очищены");
  }
  const store = readStore();
  const key = peerStorageKey(slot, peerId);
  const existing = store[key];
  // Legacy entries stored before `ownOfferDelivered` existed and with no peer key yet
  // came from `createKeyOffer`, so keep backward compatibility with them.
  const alreadyDeliveredOwn = Boolean(
    existing?.ownPrivJwk &&
      existing?.ownPubSpki &&
      (existing.ownOfferDelivered === true ||
        existing.replySentToPeerPub === peerPubKey ||
        (existing.ownOfferDelivered === undefined && !existing.peerPubSpki)),
  );
  const own = await ensureOwnPair(slot, peerId, false, myWipeGen);
  if ((slotWipeGeneration.get(slot) ?? 0) !== myWipeGen) {
    throw new Error("P2P-ключи слота были очищены");
  }
  const freshStore = readStore();
  const current = freshStore[key] ?? own;
  const prevPeer = current.peerPubSpki;
  const peerChanged = prevPeer !== peerPubKey;
  const peerHistory =
    prevPeer && peerChanged
      ? pushUniqueKey(current.peerHistory, prevPeer, (k) => k, peerPubKey)
      : current.peerHistory?.filter((k) => k !== peerPubKey);
  freshStore[key] = {
    ...current,
    peerPubSpki: peerPubKey,
    // Any new/changed peer key invalidates prior out-of-band verification (MITM protection).
    ...(peerChanged ? { verifiedPeerPubSpki: undefined, verifiedFingerprint: undefined } : {}),
    ownOfferDelivered: alreadyDeliveredOwn,
    ...(peerHistory?.length ? { peerHistory } : {}),
  };
  writeStore(freshStore);
  return {
    replyOffer: alreadyDeliveredOwn ? null : `${KEY_PREFIX}${own.ownPubSpki}`,
  };
}

export async function encryptInvisibleInk(
  slot: string,
  peerId: number,
  plaintext: string,
): Promise<string> {
  const aesKey = await deriveAesKey(slot, peerId);
  const iv = toOwnedBytes(globalThis.crypto.getRandomValues(new Uint8Array(12)));
  const pt = toOwnedBytes(new TextEncoder().encode(plaintext));
  const aad = toOwnedBytes(new TextEncoder().encode(INK_PREFIX));
  const ctBuf = await requireSubtle().encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    aesKey,
    pt,
  );
  return `${INK_PREFIX}${toB64Url(iv)}.${toB64Url(new Uint8Array(ctBuf))}`;
}

export async function decryptInvisibleInk(
  slot: string,
  peerId: number,
  envelope: { iv: string; ct: string },
): Promise<string> {
  const aad = toOwnedBytes(new TextEncoder().encode(INK_PREFIX));
  return decryptWithKeyHistory(slot, peerId, envelope.iv, envelope.ct, aad);
}

export async function encryptTimeCapsule(
  slot: string,
  peerId: number,
  plaintext: string,
  unlockAtSec: number,
): Promise<string> {
  const unlock = Math.trunc(unlockAtSec);
  if (!Number.isSafeInteger(unlock) || unlock <= 0) {
    throw new Error("Некорректное время открытия капсулы");
  }
  const aesKey = await deriveAesKey(slot, peerId);
  const iv = toOwnedBytes(globalThis.crypto.getRandomValues(new Uint8Array(12)));
  const pt = toOwnedBytes(new TextEncoder().encode(plaintext));
  const aad = toOwnedBytes(new TextEncoder().encode(`${CAPSULE_PREFIX}${unlock}`));
  const ctBuf = await requireSubtle().encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    aesKey,
    pt,
  );
  return `${CAPSULE_PREFIX}${unlock}:${toB64Url(iv)}.${toB64Url(new Uint8Array(ctBuf))}`;
}

export async function decryptTimeCapsule(
  slot: string,
  peerId: number,
  envelope: { unlockAt: number; iv: string; ct: string },
  nowMs = Date.now(),
): Promise<{ locked: true; remainingSec: number } | { locked: false; text: string }> {
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec < envelope.unlockAt) {
    return { locked: true, remainingSec: envelope.unlockAt - nowSec };
  }
  const aad = toOwnedBytes(new TextEncoder().encode(`${CAPSULE_PREFIX}${envelope.unlockAt}`));
  const text = await decryptWithKeyHistory(slot, peerId, envelope.iv, envelope.ct, aad);
  return { locked: false, text };
}
