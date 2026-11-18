import { describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class {},
}));

import { api } from "./ipc";

describe("burn IPC account identity", () => {
  it("passes the captured account slot to the burn command", async () => {
    tauri.invoke.mockResolvedValueOnce(null);
    await api.burnEphemeral(7, 9, "111");
    expect(tauri.invoke).toHaveBeenCalledWith("burn_ephemeral", {
      peerId: 7,
      messageId: 9,
      slot: "111",
    });
  });
});
