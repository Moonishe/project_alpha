import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("./tauri");
  return mock.tauriCoreMock();
});

import {
  callsOf,
  deferredInvoke,
  handleInvoke,
  resetTauriMock,
} from "./tauri";

describe("deferred invoke test helper", () => {
  it("records per-command call indices", async () => {
    resetTauriMock();
    await handleInvoke("history", { beforeId: null });
    await handleInvoke("history", { beforeId: 10 });
    await handleInvoke("mark_read", { peerId: 7 });

    expect(callsOf("history").map((call) => call.index)).toEqual([0, 1]);
    expect(callsOf("history")[1].args[0]).toEqual({ beforeId: 10 });
  });

  it("answers a pinned call index and leaves earlier calls to defaults", async () => {
    resetTauriMock();
    const second = deferredInvoke<string>("history", { callIndex: 1 });

    await expect(handleInvoke("history", { page: 1 })).resolves.toEqual([]);
    const pending = handleInvoke("history", { page: 2 });
    second.resolve("second page");
    await expect(pending).resolves.toBe("second page");
    expect(callsOf("history")).toHaveLength(2);
  });

  it("uses the default response when no route is registered", async () => {
    resetTauriMock();
    await expect(handleInvoke("get_settings")).resolves.toMatchObject({
      saveTtl: false,
      saveDeleted: false,
    });
    await expect(handleInvoke("mark_read", { peerId: 7 })).resolves.toBeUndefined();
  });
});