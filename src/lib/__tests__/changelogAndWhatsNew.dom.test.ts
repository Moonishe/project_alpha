import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WhatsNewModal from "../WhatsNewModal.svelte";
import {
  CHANGELOG,
  LAST_SEEN_VERSION_KEY,
  compareDisplayVersions,
  formatDisplayVersion,
  formatVersionBadge,
  markVersionSeen,
  shouldShowWhatsNew,
} from "../changelog";

beforeEach(() => {
  localStorage.clear();
});

describe("Ellada 0.0.0.1 changelog & WhatsNewModal", () => {
  it("maps machine SemVer to Ellada display version and compares 4-segment versions numerically", () => {
    expect(formatDisplayVersion("0.0.1-alpha.1")).toBe("0.0.0.1");
    expect(formatDisplayVersion("0.0.1-alpha.10")).toBe("0.0.0.10");
    expect(formatVersionBadge("0.0.1-alpha.1")).toBe("α 0.0.0.1");
    expect(formatVersionBadge("0.0.1")).toBe("0.0.1");
    expect(formatVersionBadge("0.0.1+build.42")).toBe("0.0.1");
    expect(compareDisplayVersions("0.0.1-alpha.1+build.7", "0.0.1-alpha.1")).toBe(0);
    expect(compareDisplayVersions("0.0.0.10", "0.0.0.2")).toBe(1);
    expect(compareDisplayVersions("0.0.0.1", "0.0.0.1")).toBe(0);

    expect(shouldShowWhatsNew("0.0.1-alpha.1")).toBe(false);
    markVersionSeen("0.0.1-alpha.1");
    expect(localStorage.getItem(LAST_SEEN_VERSION_KEY)).toBe("0.0.0.1");
    expect(shouldShowWhatsNew("0.0.1-alpha.1")).toBe(false);
    expect(shouldShowWhatsNew("0.0.1-alpha.2")).toBe(true);
  });

  it("renders Ellada Attic calendar header, interactive hero reaction, and Appearance CTA", async () => {
    const onClose = vi.fn();
    const onPresented = vi.fn();
    const onOpenAppearance = vi.fn();

    const { getByTestId, getByText } = render(WhatsNewModal, {
      props: {
        release: CHANGELOG["0.0.0.1"],
        motion: true,
        onClose,
        onPresented,
        onOpenAppearance,
      },
    });

    expect(onPresented).toHaveBeenCalledWith("0.0.0.1");
    expect(getByText(/Версия α 0\.0\.0\.1 — «Исток»/)).toBeTruthy();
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
