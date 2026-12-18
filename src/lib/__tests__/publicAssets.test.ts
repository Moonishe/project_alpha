import { describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { fetchExteraProfilesText, fetchTrackingFilterText } from "../publicAssets";

describe("public asset IPC", () => {
  it("uses fixed Rust commands instead of accepting frontend URLs", async () => {
    invokeMock.mockResolvedValueOnce("filter").mockResolvedValueOnce("[]");

    await expect(fetchTrackingFilterText()).resolves.toBe("filter");
    await expect(fetchExteraProfilesText()).resolves.toBe("[]");

    expect(invokeMock.mock.calls).toEqual([
      ["fetch_tracking_filter"],
      ["fetch_extera_profiles"],
    ]);
  });
});
