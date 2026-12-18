import { shouldCleanOnOpen } from "./trackingSettings";

type Cleaner = typeof import("./urlCleaner");
type CleanUrl = (href: string) => string;
let cleaner: Cleaner | undefined;
let loading: Promise<Cleaner> | undefined;
const unchanged: CleanUrl = (href) => href;

function loadCleaner(): Promise<Cleaner> {
  return loading ??= import("./urlCleaner").then((module) => {
    cleaner = module;
    return module;
  }).catch((error) => {
    loading = undefined;
    throw error;
  });
}

/** Keep plain messages and disabled cleanup synchronous without loading rules. */
export function cleanTextUrls(text: string): string | Promise<string> {
  if (!text.includes("?") || !/https?:\/\//.test(text)) return text;
  return cleaner ? cleaner.cleanTextUrls(text) : loadCleaner().then((module) => module.cleanTextUrls(text));
}

export function cleanTrackingUrl(href: string): string | Promise<string> {
  if (!href.includes("?") || href.length > 4096) return href;
  return cleaner ? cleaner.cleanTrackingUrl(href) : loadCleaner().then((module) => module.cleanTrackingUrl(href));
}

export function cleanUrlForOpen(href: string): string | Promise<string> {
  if (!shouldCleanOnOpen() || !href.includes("?") || href.length > 4096) return href;
  return cleaner ? cleaner.cleanUrlForOpen(href) : loadCleaner().then((module) => module.cleanUrlForOpen(href));
}

/** Link Guard must apply cleanup to its canonical checked target. */
export function getUrlCleanerForOpen(href: string): CleanUrl | Promise<CleanUrl> {
  if (!shouldCleanOnOpen() || !href.includes("?") || href.length > 4096) return unchanged;
  return cleaner ? cleaner.cleanUrlForOpen : loadCleaner().then((module) => module.cleanUrlForOpen);
}
