/** Schemes the backend parser (src-tauri/src/markup.rs valid_url) accepts for
 * the `[текст](target)` link form; everything else stays literal text. */
const TEXT_URL_SCHEMES = new Set(["http", "https", "tg", "mailto", "tel"]);

/** Rust reads balanced parentheses as part of a URL. Escape unmatched ones
 * so a stored text link cannot consume the rest of the draft or close early. */
export function escapeUnbalancedParens(target: string): string {
  let depth = 0;
  for (const ch of target) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      if (!depth) return encodeLinkParens(target);
      depth--;
    }
  }
  return depth === 0 ? target : encodeLinkParens(target);
}

function encodeLinkParens(target: string): string {
  return target.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** Check the address that will actually be handed to markup.rs valid_url,
 * including the UTF-16 limit after escaping. */
export function textUrlTargetOk(target: string): boolean {
  const colon = target.indexOf(":");
  if (colon < 1 || target.length > 2048 || /[\s\p{Cc}\\]/u.test(target)) return false;
  const scheme = target.slice(0, colon).toLowerCase();
  if (!TEXT_URL_SCHEMES.has(scheme) || escapeUnbalancedParens(target).length > 2048) return false;
  const rest = target.slice(colon + 1);
  if (scheme === "http" || scheme === "https") {
    if (!/^\/\/[^/?#]/.test(rest)) return false;
    try {
      const { hostname } = new URL(target);
      return !!hostname && !/[()]/.test(hostname);
    } catch { return false; }
  }
  const recipient = rest.split(/[?#]/, 1)[0];
  if (scheme === "mailto") return recipient.split(",").every(s => /^[^@/]+@[^@/]+$/.test(s));
  if (scheme === "tel") return /\d/.test(recipient) && !recipient.includes("/");
  return /^(?:\/\/)?[^/]/.test(recipient);
}

/** Normalize input from the link dialog only. Preserve the exact path,
 * query and existing escapes instead of serializing them through URL. */
export function composerLinkTarget(value: string): string | null {
  const raw = value.trim();
  if (!raw || /[\s\p{Cc}\\]/u.test(raw) || /^[/?#]/.test(raw)) return null;
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(raw)?.[1].toLowerCase();
  // A host with a numeric port also looks like a URI scheme. Never silently
  // reinterpret unsupported protocols (e.g. javascript:) as a destination.
  const hostPort = /^(?:localhost|[^:/?#]+\.[^:/?#]+):\d+(?:[/?#]|$)/i.test(raw);
  if (scheme && !TEXT_URL_SCHEMES.has(scheme) && !hostPort) return null;
  const target = encodeLinkParens(scheme && !hostPort ? raw : "https://" + raw);
  return textUrlTargetOk(target) ? target : null;
}
