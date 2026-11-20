import { beforeEach, describe, expect, it, vi } from "vitest";
import bundledText from "./assets/adguard_url_tracking.txt?raw";

const http = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: http.fetch }));

import { cleanTextUrls, parseFilter, parseTimeUpdated } from "./urlCleaner";

const store = new Map<string, string>();

beforeEach(() => {
  vi.resetModules();
  http.fetch.mockReset();
  store.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
});

describe("balanced URL punctuation", () => {
  it("keeps nested wiki parentheses and strips only the unmatched sentence closer", () => {
    const clean = parseFilter("||wiki.org^$removeparam=utm_source").clean;
    expect(cleanTextUrls("see https://wiki.org/A_(b_(c))?utm_source=x).", clean)).toBe(
      "see https://wiki.org/A_(b_(c))).",
    );
  });
});

describe("tracking filter validation and fallback", () => {
  it("falls back to the bundled filter when the stored override has no usable rules", async () => {
    store.set("adguard_url_tracking_override", "! TimeUpdated: 2999-01-01T00:00:00Z\nnot a rule\n");
    const cleanerModule = await import("./urlCleaner");

    expect(cleanerModule.getTrackingCleaner()?.ruleCount).toBeGreaterThan(500);
    expect(cleanerModule.trackingFilterDate()).toBe(parseTimeUpdated(bundledText));
  });

  it("rejects a downloaded filter with no usable rules", async () => {
    http.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => "! TimeUpdated: 2999-01-01T00:00:00Z\nnot a rule\n",
    });
    const cleanerModule = await import("./urlCleaner");

    await expect(cleanerModule.updateTrackingFilter()).rejects.toThrow("no usable rules");
    expect(store.has("adguard_url_tracking_override")).toBe(false);
  });

  it("keeps the current filter active when localStorage quota rejects an update", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: () => { throw new DOMException("quota", "QuotaExceededError"); },
      removeItem: (key: string) => store.delete(key),
    });
    http.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => "! TimeUpdated: 2999-01-01T00:00:00Z\n||example.com^$removeparam=utm_source\n",
    });
    const cleanerModule = await import("./urlCleaner");

    // A quota failure is an explicit error (the UI shows a toast), not a silent
    // "already current"; the last known-good bundled filter stays active.
    await expect(cleanerModule.updateTrackingFilter()).rejects.toThrow(
      "Не удалось сохранить обновлённый фильтр",
    );
    expect(cleanerModule.getTrackingCleaner()?.ruleCount).toBeGreaterThan(500);
    expect(store.has("adguard_url_tracking_override")).toBe(false);
  });
});
