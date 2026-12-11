import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WhatsNewModal from "../WhatsNewModal.svelte";
import {
  CHANGELOG,
  LAST_SEEN_VERSION_KEY,
  buildPreviewChangelogEntry,
  compareDisplayVersions,
  formatDisplayVersion,
  formatVersionBadge,
  isUnstableVersion,
  markVersionSeen,
  shouldShowWhatsNew,
} from "../changelog";

beforeEach(() => {
  localStorage.clear();
});

describe("0.001 / 0.010 changelog & WhatsNewModal", () => {
  it("maps machine SemVer to 0.001 / 0.010 display versions and orders across channels monotonically", () => {
    expect(formatDisplayVersion("0.0.1-alpha.1")).toBe("0.001");
    expect(formatDisplayVersion("0.0.1-unstable.1")).toBe("0.001");
    expect(formatDisplayVersion("0.0.2-unstable.1")).toBe("0.002");
    expect(formatDisplayVersion("0.0.10")).toBe("0.010");
    expect(formatDisplayVersion("0.0.20")).toBe("0.020");
    expect(formatDisplayVersion("0.0.100")).toBe("0.100");
    expect(formatDisplayVersion("0.0.110")).toBe("0.110");
    expect(formatVersionBadge("0.0.2-unstable.1")).toBe("0.002");
    expect(formatVersionBadge("0.0.10")).toBe("0.010");
    expect(formatVersionBadge("0.0.10+build.42")).toBe("0.010");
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

  it("renders Ellada Attic calendar header, interactive hero reaction, and Appearance CTA", async () => {
    const onClose = vi.fn();
    const onPresented = vi.fn();
    const onOpenAppearance = vi.fn();

    const { getByTestId, getByText } = render(WhatsNewModal, {
      props: {
        release: CHANGELOG["0.001"],
        motion: true,
        onClose,
        onPresented,
        onOpenAppearance,
      },
    });

    expect(onPresented).toHaveBeenCalledWith("0.0.1-alpha.1");
    expect(getByText(/Версия 0\.001 — «Исток»/)).toBeTruthy();
    expect(getByText(/Олимпиада I · Гекатомбеон/)).toBeTruthy();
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
});
