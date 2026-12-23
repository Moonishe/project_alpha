import { fireEvent, render } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WhatsNewModal from "../WhatsNewModal.svelte";
import {
  foreignLayerOpen, layerAboveBirthdaysOpen, layerAboveCompactSearchOpen,
  layerOpen, modalOpen, overlayAboveDrawerOpen,
} from "../overlay";
let {
  CHANGELOG,
  LAST_SEEN_VERSION_KEY,
  buildPreviewChangelogEntry,
  compareDisplayVersions,
  getBundledChangelog,
  formatDisplayVersion,
  formatVersionBadge,
  isUnstableVersion,
  markVersionSeen,
  shouldShowWhatsNew,
} = await import("../changelog");

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  ({
    CHANGELOG,
    LAST_SEEN_VERSION_KEY,
    buildPreviewChangelogEntry,
    compareDisplayVersions,
    getBundledChangelog,
    formatDisplayVersion,
    formatVersionBadge,
    isUnstableVersion,
    markVersionSeen,
    shouldShowWhatsNew,
  } = await import("../changelog"));
});

describe("0.001 / 0.010 changelog & WhatsNewModal", () => {
  it("maps machine SemVer to readable display versions and orders across channels monotonically", () => {
    expect(formatDisplayVersion("0.0.1-alpha.1")).toBe("0.0.1 unstable");
    expect(formatDisplayVersion("0.0.1-unstable.1")).toBe("0.0.1 unstable");
    expect(formatDisplayVersion("0.0.2-unstable.1")).toBe("0.0.2 unstable");
    expect(formatDisplayVersion("0.0.4-unstable.2")).toBe("0.0.4 unstable");
    expect(formatDisplayVersion("0.0.10")).toBe("0.0.10");
    expect(formatDisplayVersion("0.0.20")).toBe("0.0.20");
    expect(formatDisplayVersion("0.0.100")).toBe("0.0.100");
    expect(formatDisplayVersion("0.0.110")).toBe("0.0.110");
    expect(formatVersionBadge("0.0.2-unstable.1")).toBe("0.0.2 unstable");
    expect(formatVersionBadge("0.0.10")).toBe("0.0.10");
    expect(formatVersionBadge("0.0.10+build.42")).toBe("0.0.10");
    expect(isUnstableVersion("0.0.2-unstable.1")).toBe(true);
    expect(isUnstableVersion("0.0.10")).toBe(false);
    expect(isUnstableVersion("0.100")).toBe(false);

    expect(compareDisplayVersions("0.0.1-unstable.1", "0.0.1-alpha.1")).toBe(1);
    expect(compareDisplayVersions("0.0.2-unstable.2", "0.0.2-unstable.1")).toBe(1);
    expect(compareDisplayVersions("0.0.10", "0.0.9-unstable.1")).toBe(1);
    expect(compareDisplayVersions("0.002", "0.1.0")).toBe(-1);
    expect(compareDisplayVersions("0.0.2-unstable.1+build.7", "0.0.2-unstable.1")).toBe(0);

    // Preview changelog must not reuse bundled .1 entry for a different machine SemVer (.2).
    const preview = buildPreviewChangelogEntry("0.0.2-unstable.2", ["Hotfix note"]);
    expect(preview.semver).toBe("0.0.2-unstable.2");
    expect(preview.changes).toEqual(["Hotfix note"]);

    expect(shouldShowWhatsNew("0.0.1-alpha.1")).toBe(false);
    markVersionSeen("0.0.1-alpha.1");
    expect(localStorage.getItem(LAST_SEEN_VERSION_KEY)).toBe("0.0.1-alpha.1");
    expect(shouldShowWhatsNew("0.0.1-alpha.1")).toBe(false);
    expect(shouldShowWhatsNew("0.0.2-unstable.1")).toBe(true);
  });

  it("compares legacy alpha revisions by their machine version, including seen markers", () => {
    expect(compareDisplayVersions("0.0.1-alpha.15", "0.0.2-unstable.1")).toBe(-1);
    expect(compareDisplayVersions("0.0.0.15", "0.0.1-alpha.15")).toBe(0);
    expect(compareDisplayVersions("0.002", "0.0.2-unstable.1")).toBe(0);
    expect(compareDisplayVersions("0.0.2-unstable.9007199254740993", "0.0.2-unstable.9007199254740992")).toBe(1);
    localStorage.setItem(LAST_SEEN_VERSION_KEY, "0.0.0.15");
    expect(shouldShowWhatsNew("0.0.2-unstable.1")).toBe(true);
  });

  it("acknowledges an unbundled patch once without borrowing notes from its predecessor", () => {
    const version = "0.0.2-unstable.2";
    const entry = getBundledChangelog(version);
    expect(entry.semver).toBe(version);
    expect(entry.layout).toBe("compact");
    expect(entry.changes).toEqual(["Описание этой версии пока недоступно."]);
    markVersionSeen(entry.semver);
    expect(shouldShowWhatsNew(version)).toBe(false);
    expect(getBundledChangelog("0.0.1-alpha.2").semver).toBe("0.0.1-alpha.2");
    expect(getBundledChangelog("0.002")).toBe(CHANGELOG["0.0.2 unstable"]);
  });

  it.each(["whats-new-backdrop", "whats-new-err-backdrop"])("registers %s above the menu and chat", (name) => {
    const root = document.createElement("div");
    root.className = name;
    document.body.append(root);
    try {
      expect([
        layerOpen(), foreignLayerOpen(), modalOpen(), overlayAboveDrawerOpen(),
        layerAboveCompactSearchOpen(), layerAboveBirthdaysOpen(),
      ]).toEqual([true, true, true, true, true, true]);
      expect(overlayAboveDrawerOpen(root)).toBe(false);
    } finally {
      root.remove();
    }
  });

  it("peels only the foreground dialog and restores keyboard focus", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const view = render(WhatsNewModal, { props: {
      release: buildPreviewChangelogEntry("0.0.3-unstable.1", ["Новое оформление"]),
      onClose, onOpenAppearance: vi.fn(),
    } });
    const other = document.createElement("div");
    other.className = "confirm";
    other.style.zIndex = "99999";
    document.body.append(other);
    try {
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      other.remove();
      await fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(view.getByText("Понятно"));
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledOnce();
      view.unmount();
      expect(document.activeElement).toBe(trigger);
    } finally {
      other.remove();
      trigger.remove();
    }
  });

  it("renders bundled 0.0.1 unstable header without codename/calendar, interactive hero reaction, and Appearance CTA", async () => {
    const onClose = vi.fn();
    const onPresented = vi.fn();
    const onOpenAppearance = vi.fn();

    const { container, getByTestId, getByText } = render(WhatsNewModal, {
      props: {
        release: CHANGELOG["0.0.1 unstable"],
        motion: true,
        onClose,
        onPresented,
        onOpenAppearance,
      },
    });

    expect(onPresented).toHaveBeenCalledWith("0.0.1-alpha.1");
    expect(getByText("Версия 0.0.1 unstable")).toBeTruthy();
    expect(container.querySelector(".whats-new__calendar")).toBeNull();
    expect(getByTestId("whats-new-hero")).toBeTruthy();
    expect(getByTestId("whats-new-all-changes")).toBeTruthy();

    const reactBtn = getByTestId("whats-new-reaction");
    expect(reactBtn.textContent).toContain("12");
    await fireEvent.click(reactBtn);
    expect(reactBtn.textContent).toContain("13");
    expect(reactBtn.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(getByTestId("whats-new-open-appearance"));
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
  });

  it("renders bundled 0.0.3 unstable craft-and-speed release cleanly", async () => {
    const onClose = vi.fn();
    const onPresented = vi.fn();
    const onOpenAppearance = vi.fn();

    const { container, getByTestId, getByText } = render(WhatsNewModal, {
      props: {
        release: CHANGELOG["0.0.3 unstable"],
        motion: true,
        onClose,
        onPresented,
        onOpenAppearance,
      },
    });

    expect(onPresented).toHaveBeenCalledWith(CHANGELOG["0.0.3 unstable"].semver);
    expect(getByText("Версия 0.0.3 unstable", { selector: "h2" })).toBeTruthy();
    expect(container.querySelector(".whats-new__calendar")).toBeNull();
    expect(getByTestId("whats-new-hero")).toBeTruthy();
    expect(container.querySelectorAll(".craft-chip")).toHaveLength(6);
    expect(getByTestId("whats-new-all-changes").textContent).toContain(`(${CHANGELOG["0.0.3 unstable"].changes!.length})`);

    await fireEvent.click(getByTestId("whats-new-open-appearance"));
    expect(onOpenAppearance).toHaveBeenCalledTimes(1);
  });

  it("renders bundled 0.0.4 unstable release cleanly without codename or Greek calendar", async () => {
    const onPresented = vi.fn();
    const { container, getByTestId, getByText } = render(WhatsNewModal, {
      props: {
        release: CHANGELOG["0.0.4 unstable"],
        motion: true,
        onClose: vi.fn(),
        onPresented,
        onOpenAppearance: vi.fn(),
      },
    });

    expect(onPresented).toHaveBeenCalledWith("0.0.4-unstable.2");
    expect(getByText("Версия 0.0.4 unstable", { selector: "h2" })).toBeTruthy();
    expect(container.querySelector(".whats-new__calendar")).toBeNull();
    expect(getByText("Версия 0.0.4 unstable", { selector: ".release-hero__badge" })).toBeTruthy();
    expect(container.querySelectorAll(".craft-chip")).toHaveLength(6);
    expect(getByTestId("whats-new-all-changes").textContent).toContain(`(${CHANGELOG["0.0.4 unstable"].changes!.length})`);
  });

  it("keeps craft chips aligned with the user text scale", () => {
    const source = readFileSync(resolve(process.cwd(), "src/lib/WhatsNewModal.svelte"), "utf8");
    const block = source.match(/(?:^|[\s}])\.craft-chip\s*\{([^}]*)\}/s)?.[1];
    expect(block).toBeTruthy();
    const normalized = block!.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim();
    expect(normalized).toMatch(
      /(?:^|;\s*)font-size\s*:\s*calc\(\s*12px\s*\*\s*var\(\s*--text-scale\s*,\s*var\(\s*--scale\s*,\s*1\s*\)\s*\)\s*\)\s*(?:;|$)/,
    );
  });
});
