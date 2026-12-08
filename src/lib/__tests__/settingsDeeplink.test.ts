import { describe, expect, it } from "vitest";
import { buildSettingsDeeplink, parseSettingsDeeplink } from "../settingsDeeplink";

describe("settingsDeeplink", () => {
  it("builds and parses valid settings deeplinks", () => {
    const link = buildSettingsDeeplink("appearance");
    expect(link).toBe("project-alpha://settings/appearance");
    expect(parseSettingsDeeplink(link)).toBe("appearance");
    expect(parseSettingsDeeplink("  KYUS://settings/Tools/ ")).toBe("tools");
  });

  it("returns null for unknown tabs or non-settings URLs", () => {
    expect(parseSettingsDeeplink("kyus://settings/unknown")).toBeNull();
    expect(parseSettingsDeeplink("https://example.com/settings/privacy")).toBeNull();
    expect(parseSettingsDeeplink("javascript:alert(1)")).toBeNull();
  });
});
