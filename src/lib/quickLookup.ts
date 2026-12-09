/**
 * Explicit composer lookup command parser & formatter for `.wiki` and `.gh`.
 *
 * Commands run ONLY when the user explicitly submits `.wiki <query>` (or
 * `.wiki en:<query>`) or `.gh <user>` / `.gh <owner/repo>`. Typing never
 * triggers background network calls.
 */

import type { GithubLookupResult, WikiLookupResult } from "./ipc";

export type ComposerLookupCommand =
  | { kind: "wiki"; query: string; lang?: string }
  | { kind: "github"; target: string };

export function parseComposerLookupCommand(raw: string): ComposerLookupCommand | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(".")) return null;

  const wikiMatch = trimmed.match(/^\.wiki\s+(?:([a-z]{2,3}):\s*)?(.+)$/i);
  if (wikiMatch) {
    const lang = wikiMatch[1]?.toLowerCase();
    const query = wikiMatch[2].trim();
    if (!query || (!lang && /^[a-z]{2,3}:$/i.test(query))) return null;
    return { kind: "wiki", query, lang };
  }

  const ghMatch = trimmed.match(/^\.(?:gh|gha)\s+(\S+)$/i);
  if (ghMatch) {
    const target = ghMatch[1].trim();
    if (!target) return null;
    return { kind: "github", target };
  }

  return null;
}

function escapeMarkupText(raw: string): string {
  return raw.replace(/([\\*_~`[\]|>])/g, "\\$1");
}

export function extractGithubTargetHint(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = trimmed.match(
    /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?![A-Za-z0-9-])(?:\/[A-Za-z0-9._-]{1,100})?)/i,
  );
  if (urlMatch) {
    return urlMatch[1].replace(/\.git$/i, "").replace(/\/+$/, "");
  }
  const slugMatch = trimmed.match(
    /(?:^|\s)@?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100})(?=$|[\s.,!?;:)])/,
  );
  if (slugMatch) {
    return slugMatch[1].replace(/\.git$/i, "");
  }
  if (/^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(trimmed)) {
    return trimmed.replace(/^@/, "");
  }
  return null;
}

export function extractWikiQueryHint(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function formatWikiInsertText(res: WikiLookupResult): string {
  const title = escapeMarkupText(res.title);
  const desc = res.description ? escapeMarkupText(res.description) : "";
  const head = desc ? `**${title}** — ${desc}` : `**${title}**`;
  const parts = [head];
  if (res.extract) parts.push(escapeMarkupText(res.extract));
  if (res.url) parts.push(res.url);
  return parts.join("\n\n");
}

export function formatGithubInsertText(res: GithubLookupResult): string {
  const title = escapeMarkupText(res.title);
  const sub = res.subtitle ? escapeMarkupText(res.subtitle) : "";
  const head = sub ? `**${title}** (${sub})` : `**${title}**`;
  const metrics = `${escapeMarkupText(res.primaryMetricLabel)}: ${res.primaryMetricValue} · ${escapeMarkupText(res.secondaryMetricLabel)}: ${res.secondaryMetricValue} · ${escapeMarkupText(res.tertiaryMetricLabel)}: ${res.tertiaryMetricValue}`;
  const parts = [head];
  if (res.bio) parts.push(escapeMarkupText(res.bio));
  parts.push(metrics);
  if (res.url) parts.push(res.url);
  return parts.join("\n");
}
