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

const STORAGE_KEY = "kyus.passcode.v1";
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
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return { kind: "missing" };
    if (!raw.trim()) return { kind: "corrupt" };
    const parsed = JSON.parse(raw) as Partial<StoredPasscode>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.version !== 1 ||
      typeof parsed.saltHex !== "string" ||
      typeof parsed.pinHashHex !== "string" ||
      !parsed.saltHex ||
      !parsed.pinHashHex
    ) {
      return { kind: "corrupt" };
    }
    return {
      kind: "ok",
      value: {
        version: 1,
        saltHex: parsed.saltHex,
        pinHashHex: parsed.pinHashHex,
        panicSaltHex: typeof parsed.panicSaltHex === "string" ? parsed.panicSaltHex : null,
        panicHashHex: typeof parsed.panicHashHex === "string" ? parsed.panicHashHex : null,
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

export function getPasscodeState(): PasscodeState {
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
  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  return getPasscodeState();
}

export function setPasscodeAutoLock(minutes: AutoLockMinutes): PasscodeState {
  const stored = readStored();
  if (!stored) return { enabled: false, hasPanicCode: false, autoLockMinutes: 0 };
  stored.autoLockMinutes = normalizeAutoLock(minutes);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
  return getPasscodeState();
}

export function clearPasscode(): PasscodeState {
  passcodeClearEpoch += 1;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage removal errors in restricted environments.
  }
  return getPasscodeState();
}

export function clearPanicCode(): PasscodeState {
  panicClearEpoch += 1;
  const stored = readStored();
  if (!stored) return { enabled: false, hasPanicCode: false, autoLockMinutes: 0 };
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
  const res = readStoredResult();
  if (res.kind === "missing") return "ok";
  if (res.kind === "corrupt") return "wrong";
  const stored = res.value;
  const candidate = input.trim();
  if (!candidate) return "wrong";

  const candidateHash = await deriveHashHex(candidate, stored.saltHex);
  if (timingSafeEqualHex(candidateHash, stored.pinHashHex)) {
    return "ok";
  }
  if (stored.panicSaltHex && stored.panicHashHex) {
    const panicHash = await deriveHashHex(candidate, stored.panicSaltHex);
    if (timingSafeEqualHex(panicHash, stored.panicHashHex)) {
      return "panic";
    }
  }
  return "wrong";
}
