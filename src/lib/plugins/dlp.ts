export type DlpMatchKind =
  | "api_key"
  | "jwt"
  | "private_key"
  | "card"
  | "phone"
  | "telegram_code";

export type DlpFinding = {
  kind: DlpMatchKind;
  label: string;
  preview: string;
};

export type PluginDlpAction = "sendMessage" | "insertDraft" | "copyToClipboard";
export type PluginDlpDecision = "deny" | "once" | "disable";

export type PluginDlpPrompt = {
  id: number;
  pluginId: string;
  pluginName: string;
  action: PluginDlpAction;
  findings: DlpFinding[];
  /** Epoch timestamp (ms) after which the prompt expires and fails closed to `"deny"`. */
  expiresAt?: number;
  /** Marked true once the prompt times out or is cancelled so stale decisions cannot take effect. */
  expired?: boolean;
  /** Aborted when the prompt times out (`"expired"`) or its handler unregisters (`"cancelled"`). */
  signal?: AbortSignal;
};

function maskPreview(raw: string): string {
  const s = raw.trim();
  if (s.length <= 6) return "••••";
  return `${s.slice(0, 3)}•••${s.slice(-2)}`;
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

function isWordCharCode(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 95 // _
  );
}

function isBase64UrlCode(c: number): boolean {
  return isWordCharCode(c) || c === 45; // -
}

/** Single-pass O(n) JWT detector matching `\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`
 * without regex backtracking on long dot-less `eyJ...` runs or chunk-boundary misses. */
function findJwtLinear(text: string, limit: number): string | null {
  let pos = 0;
  while (pos < limit) {
    const start = text.indexOf("eyJ", pos);
    if (start === -1 || start >= limit) return null;
    if (start > 0 && isWordCharCode(text.charCodeAt(start - 1))) {
      pos = start + 3;
      continue;
    }
    let p1 = start + 3;
    while (p1 < limit && isBase64UrlCode(text.charCodeAt(p1))) p1++;
    if (p1 >= limit || text.charCodeAt(p1) !== 46 /* '.' */) {
      // No '.' exists anywhere in [start..p1], so no later 'eyJ' inside this run can form a JWT.
      pos = p1 + 1;
      continue;
    }
    if (p1 - start < 13 || !text.startsWith("eyJ", p1 + 1)) {
      pos = p1 + 1;
      continue;
    }
    let p2 = p1 + 4;
    while (p2 < limit && isBase64UrlCode(text.charCodeAt(p2))) p2++;
    if (p2 >= limit || text.charCodeAt(p2) !== 46 || p2 - (p1 + 1) < 13) {
      pos = p1 + 1;
      continue;
    }
    let p3 = p2 + 1;
    while (p3 < limit && isBase64UrlCode(text.charCodeAt(p3))) p3++;
    const sigLen = p3 - (p2 + 1);
    if (sigLen >= 10 && (p3 === limit || !isWordCharCode(text.charCodeAt(p3)))) {
      return text.slice(start, p3);
    }
    pos = p1 + 1;
  }
  return null;
}
const API_KEY_RES: RegExp[] = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
];
const CARD_CANDIDATE_RE = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g;
const PHONE_RE = /(?<![\dA-Za-z])\+\d{1,3}[\s().-]*(?:\d[\s().-]*){8,12}\d(?![\dA-Za-z])/;
const LOGIN_CODE_CONTEXT_RE =
  /(?:код|code|login|вход|парол|telegram|тг|подтвержд|otp|2fa)[^\n\d]{0,24}(\d{5})\b/i;
const BARE_5_DIGIT_RE = /^\s*(\d{5})\s*$/;

const CHUNK_SIZE = 32_768;
const CHUNK_OVERLAP = 2048;
const MAX_SCAN_CHARS = 512 * 1024;

/**
 * Scans outbound plugin text for secrets, tokens, private keys, Luhn-valid cards,
 * international phone numbers, and 5-digit Telegram login codes.
 * Scans in overlapping chunks up to 512 KB so padding cannot hide secrets past 32 KB.
 */
export function scanPluginDlp(text: string): DlpFinding[] {
  if (!text || text.length < 5) return [];
  const limit = Math.min(text.length, MAX_SCAN_CHARS);
  const findings: DlpFinding[] = [];
  const seenKinds = new Set<DlpMatchKind>();

  const add = (kind: DlpMatchKind, label: string, raw: string) => {
    if (seenKinds.has(kind)) return;
    seenKinds.add(kind);
    findings.push({ kind, label, preview: maskPreview(raw) });
  };

  const trimmed = text.trim();
  const bare = trimmed.length <= 64 ? BARE_5_DIGIT_RE.exec(trimmed) : null;
  if (bare?.[1]) {
    add("telegram_code", "5-значный код входа", bare[1]);
  }

  // Single-pass O(n) JWT detector over the entire bounded prefix so >32 KB JWTs
  // spanning chunk boundaries are caught and dot-less `eyJ...` floods stay linear.
  const fullJwt = findJwtLinear(text, limit);
  if (fullJwt) {
    add("jwt", "JWT-токен", fullJwt);
  }

  for (let offset = 0; offset < limit; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
    const sample = text.slice(offset, Math.min(limit, offset + CHUNK_SIZE));

    if (!seenKinds.has("private_key")) {
      const pk = PRIVATE_KEY_RE.exec(sample);
      if (pk) add("private_key", "Приватный ключ", pk[0]);
    }

    if (!seenKinds.has("api_key")) {
      for (const re of API_KEY_RES) {
        const m = re.exec(sample);
        if (m) {
          add("api_key", "API-ключ / токен", m[0]);
          break;
        }
      }
    }

    if (!seenKinds.has("card")) {
      CARD_CANDIDATE_RE.lastIndex = 0;
      let cardMatch: RegExpExecArray | null;
      while ((cardMatch = CARD_CANDIDATE_RE.exec(sample)) !== null) {
        const digits = cardMatch[0].replace(/\D/g, "");
        if (luhnValid(digits)) {
          add("card", "Номер банковской карты", digits);
          break;
        }
      }
    }

    if (!seenKinds.has("phone")) {
      const phoneRe = new RegExp(PHONE_RE.source, "g");
      let phone: RegExpExecArray | null;
      while ((phone = phoneRe.exec(sample)) !== null) {
        const digits = phone[0].replace(/\D/g, "");
        if (digits.length >= 10 && digits.length <= 15) {
          add("phone", "Номер телефона", phone[0]);
          break;
        }
      }
    }

    if (!seenKinds.has("telegram_code")) {
      const codeCtx = LOGIN_CODE_CONTEXT_RE.exec(sample);
      if (codeCtx?.[1]) {
        add("telegram_code", "5-значный код входа", codeCtx[1]);
      }
    }

    if (seenKinds.size >= 6 || offset + CHUNK_SIZE >= limit) break;
  }

  return findings;
}

type DlpResolver = (prompt: PluginDlpPrompt) => Promise<PluginDlpDecision>;

let promptSeq = 0;
let activeHandler: DlpResolver | null = null;

export const DLP_PROMPT_TIMEOUT_MS = 60_000;
const pendingDlpCancels = new Set<() => void>();

/** Returns true once a DLP prompt has timed out or been cancelled and can no longer be approved. */
export function isDlpPromptExpired(
  prompt: Pick<PluginDlpPrompt, "expired" | "signal" | "expiresAt">,
): boolean {
  return Boolean(
    prompt.expired ||
      prompt.signal?.aborted ||
      (typeof prompt.expiresAt === "number" && Date.now() >= prompt.expiresAt),
  );
}

/** Registers the UI handler (e.g. Main.svelte modal) that resolves DLP prompts. */
export function registerPluginDlpHandler(handler: DlpResolver | null): void {
  activeHandler = handler;
  if (!handler) {
    for (const cancel of Array.from(pendingDlpCancels)) {
      cancel();
    }
    pendingDlpCancels.clear();
  }
}

/**
 * Checks `text` against DLP rules; when sensitive data is found, prompts the user
 * (failing closed to `"deny"` if no UI handler is attached or if the prompt times out/unmounts).
 */
export async function checkPluginOutboundDlp(
  pluginId: string,
  pluginName: string,
  action: PluginDlpAction,
  text: string,
): Promise<{ decision: PluginDlpDecision; findings: DlpFinding[]; expired?: boolean }> {
  // Fail closed on oversized outbound payloads so padding past MAX_SCAN_CHARS
  // can never sneak an unexamined suffix past DLP without prompting.
  if (text.length > MAX_SCAN_CHARS) {
    return { decision: "deny", findings: [] };
  }
  const findings = scanPluginDlp(text);
  if (findings.length === 0) {
    return { decision: "once", findings: [] };
  }
  const handler = activeHandler;
  if (!handler) {
    return { decision: "deny", findings };
  }
  const controller = new AbortController();
  const prompt: PluginDlpPrompt = {
    id: ++promptSeq,
    pluginId,
    pluginName,
    action,
    findings,
    expiresAt: Date.now() + DLP_PROMPT_TIMEOUT_MS,
    expired: false,
    signal: controller.signal,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelPending: (() => void) | null = null;
  try {
    const decision = await new Promise<PluginDlpDecision>((resolve) => {
      let settled = false;
      const done = (value: PluginDlpDecision) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const expire = (reason: "expired" | "cancelled") => {
        if (settled) return;
        prompt.expired = true;
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
        done("deny");
      };
      cancelPending = () => expire("cancelled");
      pendingDlpCancels.add(cancelPending);
      timer = setTimeout(() => expire("expired"), DLP_PROMPT_TIMEOUT_MS);
      Promise.resolve()
        .then(() => handler(prompt))
        .then((res) => {
          if (isDlpPromptExpired(prompt)) {
            prompt.expired = true;
            if (!controller.signal.aborted) controller.abort("expired");
            done("deny");
            return;
          }
          done(res);
        })
        .catch(() => done("deny"));
    });
    return { decision, findings, expired: Boolean(prompt.expired) };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (cancelPending) pendingDlpCancels.delete(cancelPending);
  }
}
