/**
 * Opt-in outgoing social link rewriter for richer Telegram embeds
 * (Twitter/X -> fixupx.com, TikTok -> kktiktok.com, Reddit -> vxreddit.com,
 * Instagram -> kkinstagram.com, Pixiv -> phixiv.net).
 *
 * Safety invariants:
 * - Only rewrites explicit `http://` and `https://` URLs.
 * - Never touches text inside fenced code blocks (```) or inline code (`...`).
 * - Skips URLs with embedded userinfo (`user:pass@host`) or non-standard ports.
 * - Preserves trailing sentence punctuation cleanly outside the URL.
 */

export type PreviewRewriteMatch = {
  fromHost: string;
  toHost: string;
  originalUrl: string;
  rewrittenUrl: string;
};

export type BetterPreviewResult = {
  text: string;
  rewrites: PreviewRewriteMatch[];
};

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

function mapSocialHost(host: string): string | null {
  const lower = host.toLowerCase();
  if (
    lower === "twitter.com" ||
    lower === "www.twitter.com" ||
    lower === "mobile.twitter.com" ||
    lower === "x.com" ||
    lower === "www.x.com" ||
    lower === "mobile.x.com"
  ) {
    return "fixupx.com";
  }
  // Skip short redirector hosts (vm.tiktok.com, vt.tiktok.com) whose mirror subdomains are unreliable.
  if (lower === "tiktok.com" || lower === "www.tiktok.com" || lower === "m.tiktok.com") {
    return "kktiktok.com";
  }
  if (lower === "reddit.com" || lower === "www.reddit.com" || lower === "old.reddit.com") {
    return "vxreddit.com";
  }
  if (lower === "instagram.com" || lower === "www.instagram.com") {
    return "kkinstagram.com";
  }
  if (lower === "pixiv.net" || lower === "www.pixiv.net") {
    return "phixiv.net";
  }
  return null;
}

function trimTrailingPunctuation(raw: string): { url: string; suffix: string } {
  // Compute bracket balances in O(n) once so long runs of trailing `)` never scan quadratically.
  let roundBal = 0;
  let squareBal = 0;
  let curlyBal = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "(") roundBal++;
    else if (c === ")") roundBal--;
    else if (c === "[") squareBal++;
    else if (c === "]") squareBal--;
    else if (c === "{") curlyBal++;
    else if (c === "}") curlyBal--;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (".,!?;:".includes(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")" && roundBal < 0) {
      roundBal += 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && squareBal < 0) {
      squareBal += 1;
      end -= 1;
      continue;
    }
    if (ch === "}" && curlyBal < 0) {
      curlyBal += 1;
      end -= 1;
      continue;
    }
    break;
  }
  return { url: raw.slice(0, end), suffix: raw.slice(end) };
}

function rewritePlainSegment(segment: string, rewrites: PreviewRewriteMatch[]): string {
  return segment.replace(URL_RE, (fullMatch) => {
    const { url, suffix } = trimTrailingPunctuation(fullMatch);
    const schemeEnd = url.indexOf("://");
    if (schemeEnd === -1) return fullMatch;
    const afterScheme = url.slice(schemeEnd + 3);
    const authEnd = afterScheme.search(/[/?#]/);
    const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
    // Reject any userinfo delimiter `@` (including empty `https://@x.com/path`) or explicit port `:`.
    if (!authority || authority.includes("@") || authority.includes(":")) return fullMatch;

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return fullMatch;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fullMatch;
    if (parsed.username || parsed.password || parsed.port) return fullMatch;
    // Skip bare domain homepages with no path content.
    if (!parsed.pathname || parsed.pathname === "/") return fullMatch;

    const mappedHost = mapSocialHost(parsed.hostname);
    if (!mappedHost) return fullMatch;

    const fromHost = parsed.hostname.toLowerCase();
    // Splice only the authority hostname in the original URL to preserve exact path/query spelling.
    const rest = authEnd === -1 ? "" : afterScheme.slice(authEnd);
    const rewrittenUrl = `${url.slice(0, schemeEnd + 3)}${mappedHost}${rest}`;
    rewrites.push({
      fromHost,
      toHost: mappedHost,
      originalUrl: url,
      rewrittenUrl,
    });
    return rewrittenUrl + suffix;
  });
}

/**
 * Splits message text around fenced/inline code spans so links inside code
 * blocks are never rewritten, then rewrites matching social media URLs.
 */
export function rewriteBetterPreviewLinks(text: string): BetterPreviewResult {
  if (!text || !text.includes("://")) {
    return { text, rewrites: [] };
  }
  const rewrites: PreviewRewriteMatch[] = [];
  let out = "";
  let i = 0;
  let plainStart = 0;

  while (i < text.length) {
    if (text.startsWith("```", i)) {
      out += rewritePlainSegment(text.slice(plainStart, i), rewrites);
      const close = text.indexOf("```", i + 3);
      if (close === -1) {
        out += text.slice(i);
        return { text: out, rewrites };
      }
      out += text.slice(i, close + 3);
      i = close + 3;
      plainStart = i;
      continue;
    }
    if (text[i] === "`") {
      out += rewritePlainSegment(text.slice(plainStart, i), rewrites);
      const close = text.indexOf("`", i + 1);
      if (close === -1) {
        out += text.slice(i);
        return { text: out, rewrites };
      }
      out += text.slice(i, close + 1);
      i = close + 1;
      plainStart = i;
      continue;
    }
    i += 1;
  }

  if (plainStart < text.length) {
    out += rewritePlainSegment(text.slice(plainStart), rewrites);
  }
  return { text: out, rewrites };
}
