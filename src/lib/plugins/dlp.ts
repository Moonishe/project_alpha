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
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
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

  for (let offset = 0; offset < limit; offset += CHUNK_SIZE - CHUNK_OVERLAP) {
    const sample = text.slice(offset, Math.min(limit, offset + CHUNK_SIZE));

    if (!seenKinds.has("private_key")) {
      const pk = PRIVATE_KEY_RE.exec(sample);
      if (pk) add("private_key", "Приватный ключ", pk[0]);
    }

    if (!seenKinds.has("jwt")) {
      const jwt = JWT_RE.exec(sample);
      if (jwt) add("jwt", "JWT-токен", jwt[0]);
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

const DLP_PROMPT_TIMEOUT_MS = 60_000;
const pendingDlpCancels = new Set<() => void>();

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
): Promise<{ decision: PluginDlpDecision; findings: DlpFinding[] }> {
  const findings = scanPluginDlp(text);
  if (findings.length === 0) {
    return { decision: "once", findings: [] };
  }
  const handler = activeHandler;
  if (!handler) {
    return { decision: "deny", findings };
  }
  const prompt: PluginDlpPrompt = {
    id: ++promptSeq,
    pluginId,
    pluginName,
    action,
    findings,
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
      cancelPending = () => done("deny");
      pendingDlpCancels.add(cancelPending);
      timer = setTimeout(() => done("deny"), DLP_PROMPT_TIMEOUT_MS);
      Promise.resolve()
        .then(() => handler(prompt))
        .then((res) => done(res))
        .catch(() => done("deny"));
    });
    return { decision, findings };
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (cancelPending) pendingDlpCancels.delete(cancelPending);
  }
}
