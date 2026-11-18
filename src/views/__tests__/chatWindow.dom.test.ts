import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";

describe("Chat history windowing (T10)", () => {
  it("mounts a bounded window of a deep history, not every bubble", async () => {
    const many = Array.from({ length: 120 }, (_, i) => makeMessage(i + 1, { text: `m${i}` }));
    mountChat({ slot: "111", cached: many });
    await settle();

    const mounted = document.querySelectorAll("[data-key]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(120);
  });

  it("a short history renders fully", async () => {
    const few = [makeMessage(1), makeMessage(2), makeMessage(3)];
    mountChat({ slot: "111", cached: few });
    await settle();
    expect(document.querySelectorAll("[data-key]").length).toBe(3);
  });
});