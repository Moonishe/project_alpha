import { readMigratedStorage } from "./storageMigration";

export type AutoLockMinutes = 0 | 1 | 5 | 15 | 60;

export type PasscodeState = {
  enabled: boolean;
  hasPanicCode: boolean;
  autoLockMinutes: AutoLockMinutes;
};

type StoredPasscode = {
  version: 1;
  saltHex: string;
  pinHashHex: string;
  panicSaltHex: string | null;
  panicHashHex: string | null;
  autoLockMinutes: AutoLockMinutes;
};

const STORAGE_KEY = "project_alpha.passcode.v1";
const LEGACY_STORAGE_KEY = "kyus.passcode.v1";
const PBKDF2_ITERS = 100_000;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    out[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return out;
}

function randomSaltHex(): string {
  const buf = new Uint8Array(16);
  globalThis.crypto.getRandomValues(buf);
  return toHex(buf);
}

async function deriveHashHex(secret: string, saltHex: string): Promise<string> {
  const salt = fromHex(saltHex);
  if (!salt) throw new Error("Некорректная соль код-пароля");
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERS },
    key,
    256,
  );
  return toHex(new Uint8Array(bits));
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeAutoLock(value: unknown): AutoLockMinutes {
  const num = Number(value);
  return num === 1 || num === 5 || num === 15 || num === 60 ? num : 0;
}

type StoredReadResult =
  | { kind: "missing" }
  | { kind: "corrupt" }
  | { kind: "ok"; value: StoredPasscode };

function readStoredResult(): StoredReadResult {
  try {
    if (typeof localStorage === "undefined") return { kind: "missing" };
    const raw = readMigratedStorage(STORAGE_KEY, LEGACY_STORAGE_KEY);
    if (raw === null) return { kind: "missing" };
    if (!raw.trim()) return { kind: "corrupt" };
    const parsed = JSON.parse(raw) as Partial<StoredPasscode>;
    const isEvenHex = (value: string) =>
      value.length >= 2 && value.length % 2 === 0 && /^[0-9a-f]+$/i.test(value);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.saltHex !== "string" ||
      typeof parsed.pinHashHex !== "string" ||
      !isEvenHex(parsed.saltHex) ||
      !isEvenHex(parsed.pinHashHex)
    ) {
      return { kind: "corrupt" };
    }
    const hasAnyPanic =
      (parsed.panicSaltHex !== undefined && parsed.panicSaltHex !== null) ||
      (parsed.panicHashHex !== undefined && parsed.panicHashHex !== null);
    const validPanic =
      typeof parsed.panicSaltHex === "string" &&
      typeof parsed.panicHashHex === "string" &&
      isEvenHex(parsed.panicSaltHex) &&
      isEvenHex(parsed.panicHashHex);
    if (hasAnyPanic && !validPanic) {
      return { kind: "corrupt" };
    }
    return {
      kind: "ok",
      value: {
        version: 1,
        saltHex: parsed.saltHex,
        pinHashHex: parsed.pinHashHex,
        panicSaltHex: validPanic ? parsed.panicSaltHex! : null,
        panicHashHex: validPanic ? parsed.panicHashHex! : null,
        autoLockMinutes: normalizeAutoLock(parsed.autoLockMinutes),
      },
    };
  } catch {
    return { kind: "corrupt" };
  }
}

function readStored(): StoredPasscode | null {
  const res = readStoredResult();
  return res.kind === "ok" ? res.value : null;
}

export type DetailedPasscodeVerify = {
  outcome: "ok" | "panic" | "wrong" | "cooldown";
  failedAttempts: number;
  cooldownRemainingSec: number;
};

let backendStatusCache: {
  enabled: boolean;
  hasPanicCode: boolean;
  autoLockMinutes: AutoLockMinutes;
  cooldownRemainingSec: number;
  failedAttempts: number;
  corrupt: boolean;
} | null = null;

function hasTauriBackend(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function cacheBackendStatus(st: {
  enabled: boolean;
  hasPanicCode: boolean;
  autoLockMinutes: number;
  failedAttempts: number;
  cooldownRemainingSec: number;
  corrupt: boolean;
}): PasscodeState {
  const autoLockMinutes = normalizeAutoLock(st.autoLockMinutes);
  backendStatusCache = {
    enabled: st.enabled,
    hasPanicCode: st.hasPanicCode,
    autoLockMinutes,
    failedAttempts: st.failedAttempts,
    cooldownRemainingSec: st.cooldownRemainingSec,
    corrupt: st.corrupt,
  };
  return {
    enabled: st.enabled || st.corrupt,
    hasPanicCode: st.hasPanicCode,
    autoLockMinutes,
  };
}

/**
 * Hydrates Rust-backed passcode status and performs one-time transparent migration
 * of any legacy `localStorage` PBKDF2 record into `app-passcode.json` + anti-strip marker.
 */
export async function syncPasscodeWithBackend(): Promise<
  PasscodeState & {
    cooldownRemainingSec: number;
    failedAttempts: number;
    corrupt: boolean;
    unavailable?: boolean;
  }
> {
  if (!hasTauriBackend()) {
    const local = getPasscodeState();
    return { ...local, cooldownRemainingSec: 0, failedAttempts: 0, corrupt: false };
  }
  try {
    const { api } = await import("./ipc");
    let st = await api.appPasscodeStatus();
    if (!st.enabled && !st.corrupt) {
      const legacy = readStoredResult();
      if (legacy.kind === "corrupt") {
        // Fail closed: tampered/corrupt legacy localStorage passcode must never
        // degrade into `enabled: false` when the Rust store is still unprovisioned.
        const lockedCorrupt = {
          enabled: true,
          hasPanicCode: false,
          autoLockMinutes: 0,
          failedAttempts: 0,
          cooldownRemainingSec: 0,
          corrupt: true,
        };
        const base = cacheBackendStatus(lockedCorrupt);
        return {
          ...base,
          cooldownRemainingSec: 0,
          failedAttempts: 0,
          corrupt: true,
        };
      }
      if (legacy.kind === "ok") {
        st = await api.appPasscodeMigrate({
          saltHex: legacy.value.saltHex,
          pinHashHex: legacy.value.pinHashHex,
          panicSaltHex: legacy.value.panicSaltHex,
          panicHashHex: legacy.value.panicHashHex,
          autoLockMinutes: legacy.value.autoLockMinutes,
        });
        try {
          localStorage.removeItem(STORAGE_KEY);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        } catch {
          // Best-effort scrub after confirmed Rust migration.
        }
      }
    }
    const base = cacheBackendStatus(st);
    return {
      ...base,
      cooldownRemainingSec: st.cooldownRemainingSec,
      failedAttempts: st.failedAttempts,
      corrupt: st.corrupt,
    };
  } catch {
    if (backendStatusCache) {
      return {
        enabled: backendStatusCache.enabled || backendStatusCache.corrupt,
        hasPanicCode: backendStatusCache.hasPanicCode,
        autoLockMinutes: backendStatusCache.autoLockMinutes,
        cooldownRemainingSec: backendStatusCache.cooldownRemainingSec,
        failedAttempts: backendStatusCache.failedAttempts,
        corrupt: backendStatusCache.corrupt,
        unavailable: true,
      };
    }
    // Cold-start IPC failure in Tauri runtime MUST fail closed: localStorage is
    // scrubbed after migration, so reading it would falsely return enabled=false.
    return {
      enabled: true,
      hasPanicCode: false,
      autoLockMinutes: 0,
      cooldownRemainingSec: 0,
      failedAttempts: 0,
      corrupt: true,
      unavailable: true,
    };
  }
}

/** Re-locks the Rust backend passcode store when the lock screen activates. */
export async function lockPasscodeBackend(): Promise<void> {
  if (!hasTauriBackend()) return;
  try {
    const { api } = await import("./ipc");
    await api.appPasscodeLock();
  } catch {
    // Best-effort backend relock.
  }
}

/** Resets cached backend status (for deterministic unit tests only). */
export function _resetPasscodeBackendCacheForTest(): void {
  backendStatusCache = null;
}

export async function verifyPasscodeDetailed(input: string): Promise<DetailedPasscodeVerify> {
  if (hasTauriBackend()) {
    try {
      const { api } = await import("./ipc");
      const res = await api.appPasscodeVerify(input);
      if (backendStatusCache) {
        backendStatusCache = {
          ...backendStatusCache,
          failedAttempts: res.failedAttempts,
          cooldownRemainingSec: res.cooldownRemainingSec,
        };
      }
      return res;
    } catch {
      // Fail closed in Tauri runtime: localStorage is scrubbed after migration,
      // so falling through to local verify would return "ok" on missing storage.
      return {
        outcome: "wrong",
        failedAttempts: backendStatusCache?.failedAttempts ?? 0,
        cooldownRemainingSec: backendStatusCache?.cooldownRemainingSec ?? 0,
      };
    }
  }
  const outcome = await verifyPasscode(input);
  return { outcome, failedAttempts: 0, cooldownRemainingSec: 0 };
}

export function getPasscodeState(): PasscodeState {
  if (backendStatusCache) {
    return {
      enabled: backendStatusCache.enabled || backendStatusCache.corrupt,
      hasPanicCode: backendStatusCache.hasPanicCode,
      autoLockMinutes: backendStatusCache.autoLockMinutes,
    };
  }
  const res = readStoredResult();
  if (res.kind === "missing") {
    return { enabled: false, hasPanicCode: false, autoLockMinutes: 0 };
  }
  if (res.kind === "corrupt") {
    // Fail closed if a persisted passcode record was corrupted/tampered with.
    return { enabled: true, hasPanicCode: false, autoLockMinutes: 0 };
  }
  const stored = res.value;
  return {
    enabled: true,
    hasPanicCode: Boolean(stored.panicSaltHex && stored.panicHashHex),
    autoLockMinutes: stored.autoLockMinutes,
  };
}

let passcodeSetEpoch = 0;
let passcodeClearEpoch = 0;
let panicClearEpoch = 0;
let backendMutationTail: Promise<void> = Promise.resolve();

/** Serializes Tauri passcode mutations in strict FIFO order, reserving each
 * slot synchronously before any async import/IPC work begins. */
function enqueueBackendMutation<T>(task: () => Promise<T>): Promise<T> {
  const prev = backendMutationTail;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  backendMutationTail = prev.then(() => gate);
  return (async () => {
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  })();
}

export async function setPasscode(
  pin: string,
  panicPin?: string,
  autoLockMinutes: AutoLockMinutes = 0,
  options?: { keepExistingPanic?: boolean },
): Promise<PasscodeState> {
  const cleanPin = pin.trim();
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error("Код-пароль должен содержать от 4 до 32 символов");
  }
  const cleanPanic = panicPin?.trim() ?? "";
  if (cleanPanic) {
    if (cleanPanic.length < 4 || cleanPanic.length > 32) {
      throw new Error("Код паники должен содержать от 4 до 32 символов");
    }
    if (cleanPanic === cleanPin) {
      throw new Error("Код паники должен отличаться от основного код-пароля");
    }
  }

  if (hasTauriBackend()) {
    const normAutoLock = normalizeAutoLock(autoLockMinutes);
    const panicArg =
      panicPin !== undefined ? (cleanPanic || "") : options?.keepExistingPanic ? undefined : "";
    return enqueueBackendMutation(async () => {
      const { api } = await import("./ipc");
      const st = await api.appPasscodeSet(cleanPin, normAutoLock, panicArg);
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(STORAGE_KEY);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      } catch {
        // Best-effort scrub once Rust store owns the passcode.
      }
      return cacheBackendStatus(st);
    });
  }

  const mySetEpoch = ++passcodeSetEpoch;
  const myClearEpoch = passcodeClearEpoch;
  const myPanicClearEpoch = panicClearEpoch;
  const saltHex = randomSaltHex();
  const pinHashHex = await deriveHashHex(cleanPin, saltHex);

  let panicSaltHex: string | null = null;
  let panicHashHex: string | null = null;
  if (cleanPanic) {
    panicSaltHex = randomSaltHex();
    panicHashHex = await deriveHashHex(cleanPanic, panicSaltHex);
  } else if (options?.keepExistingPanic) {
    const latest = readStored();
    if (latest?.panicSaltHex && latest?.panicHashHex) {
      const panicCollision = await deriveHashHex(cleanPin, latest.panicSaltHex);
      if (timingSafeEqualHex(panicCollision, latest.panicHashHex)) {
        throw new Error("Основной PIN должен отличаться от текущего кода паники");
      }
      // Re-read synchronously after the final await so a concurrent clearPanicCode()
      // cannot have its cleared panic hash resurrected by this write.
      const afterCollision = readStored();
      if (
        afterCollision?.panicSaltHex === latest.panicSaltHex &&
        afterCollision?.panicHashHex === latest.panicHashHex
      ) {
        panicSaltHex = afterCollision.panicSaltHex;
        panicHashHex = afterCollision.panicHashHex;
      }
    }
  }

  if (mySetEpoch !== passcodeSetEpoch || myClearEpoch !== passcodeClearEpoch) {
    throw new Error("Код-пароль был изменён во время сохранения, повторите попытку");
  }
  if (myPanicClearEpoch !== panicClearEpoch) {
    panicSaltHex = null;
    panicHashHex = null;
  }

  const payload: StoredPasscode = {
    version: 1,
    saltHex,
    pinHashHex,
    panicSaltHex,
    panicHashHex,
    autoLockMinutes: normalizeAutoLock(autoLockMinutes),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    throw new Error("Не удалось сохранить код-пароль: хранилище недоступно");
  }
  return getPasscodeState();
}

export async function setPasscodeAutoLock(minutes: AutoLockMinutes): Promise<PasscodeState> {
  const norm = normalizeAutoLock(minutes);
  if (hasTauriBackend()) {
    return enqueueBackendMutation(async () => {
      const { api } = await import("./ipc");
      const st = await api.appPasscodeSetAutolock(norm);
      return cacheBackendStatus(st);
    });
  }
  const stored = readStored();
  if (!stored) return getPasscodeState();
  stored.autoLockMinutes = norm;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
  return getPasscodeState();
}

export async function clearPasscode(): Promise<PasscodeState> {
  passcodeClearEpoch += 1;
  if (hasTauriBackend()) {
    return enqueueBackendMutation(async () => {
      const { api } = await import("./ipc");
      const st = await api.appPasscodeClear();
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(STORAGE_KEY);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      } catch {
        // Ignore legacy storage removal errors once Rust store acknowledged clear.
      }
      return cacheBackendStatus(st);
    });
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  } catch {
    // Ignore storage removal errors in restricted environments.
  }
  return getPasscodeState();
}

export async function clearPanicCode(): Promise<PasscodeState> {
  panicClearEpoch += 1;
  if (hasTauriBackend()) {
    return enqueueBackendMutation(async () => {
      const { api } = await import("./ipc");
      const st = await api.appPasscodeClearPanic();
      return cacheBackendStatus(st);
    });
  }
  const stored = readStored();
  if (!stored) return getPasscodeState();
  stored.panicSaltHex = null;
  stored.panicHashHex = null;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
  return getPasscodeState();
}

export async function verifyPasscode(input: string): Promise<"ok" | "panic" | "wrong"> {
  if (hasTauriBackend()) {
    const { outcome } = await verifyPasscodeDetailed(input);
    return outcome === "cooldown" ? "wrong" : outcome;
  }
  const mySetEpoch = passcodeSetEpoch;
  const myClearEpoch = passcodeClearEpoch;
  const myPanicClearEpoch = panicClearEpoch;
  const res = readStoredResult();
  if (res.kind === "missing") {
    if (backendStatusCache && (backendStatusCache.enabled || backendStatusCache.corrupt)) {
      return "wrong";
    }
    return "ok";
  }
  if (res.kind === "corrupt") return "wrong";
  const stored = res.value;
  const candidate = input.trim();
  if (!candidate) return "wrong";

  const candidateHash = await deriveHashHex(candidate, stored.saltHex);
  const pinMatches = timingSafeEqualHex(candidateHash, stored.pinHashHex);
  let panicMatches = false;
  if (stored.panicSaltHex && stored.panicHashHex) {
    const panicHash = await deriveHashHex(candidate, stored.panicSaltHex);
    panicMatches = timingSafeEqualHex(panicHash, stored.panicHashHex);
  }
  if (mySetEpoch !== passcodeSetEpoch || myClearEpoch !== passcodeClearEpoch) {
    return "wrong";
  }
  const latest = readStoredResult();
  if (latest.kind !== "ok") return "wrong";
  if (
    latest.value.saltHex !== stored.saltHex ||
    latest.value.pinHashHex !== stored.pinHashHex
  ) {
    return "wrong";
  }
  if (pinMatches) return "ok";
  if (
    panicMatches &&
    myPanicClearEpoch === panicClearEpoch &&
    latest.value.panicSaltHex === stored.panicSaltHex &&
    latest.value.panicHashHex === stored.panicHashHex
  ) {
    return "panic";
  }
  return "wrong";
}
