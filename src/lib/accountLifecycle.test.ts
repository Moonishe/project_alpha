import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  channels: [] as { onmessage: ((bytes: number) => void) | null }[],
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  convertFileSrc: (path: string) => path,
  Channel: class {
    onmessage: ((bytes: number) => void) | null = null;
    constructor() {
      tauri.channels.push(this);
    }
  },
}));

import {
  accountJobIsCurrent,
  activateAccount,
  avatarUrl,
  forgetMediaUrls,
  messageFileUrl,
  startAccountJob,
} from "./ipc";

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.channels.length = 0;
  forgetMediaUrls();
});

describe("account operation registry", () => {
  it("invalidates an in-flight job on switch", () => {
    activateAccount("111");
    const job = startAccountJob();
    expect(accountJobIsCurrent(job)).toBe(true);

    activateAccount("222");

    expect(accountJobIsCurrent(job)).toBe(false);
    expect(accountJobIsCurrent(startAccountJob())).toBe(true);

    activateAccount("");
    expect(accountJobIsCurrent(startAccountJob())).toBe(false);
    activateAccount("222");
    expect(accountJobIsCurrent(startAccountJob())).toBe(true);
  });

  it("does not revive the first job after switching back", () => {
    activateAccount("111");
    const first = startAccountJob();
    activateAccount("222");
    activateAccount("111");

    expect(accountJobIsCurrent(first)).toBe(false);
  });
});

describe("account-scoped media state", () => {
  it("does not reuse an image URL across slots", async () => {
    tauri.invoke.mockResolvedValueOnce("alice.jpg").mockResolvedValueOnce("bob.jpg");

    const alice = await avatarUrl(7, "same-photo", "111");
    const bob = await avatarUrl(7, "same-photo", "222");

    expect(alice).toBe("alice.jpg");
    expect(bob).toBe("bob.jpg");
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
    expect(await avatarUrl(7, "same-photo", "111")).toBe("alice.jpg");
    expect(tauri.invoke).toHaveBeenCalledTimes(2);
  });

  it("routes same-message download progress only to its own slot", async () => {
    tauri.invoke.mockResolvedValueOnce("alice.mp4").mockResolvedValueOnce("bob.mp4");
    const aliceBytes: number[] = [];
    const bobBytes: number[] = [];

    const alice = messageFileUrl(7, 9, (bytes) => aliceBytes.push(bytes), "111");
    const bob = messageFileUrl(7, 9, (bytes) => bobBytes.push(bytes), "222");
    expect(tauri.channels).toHaveLength(2);
    tauri.channels[0].onmessage?.(10);
    tauri.channels[1].onmessage?.(20);

    expect(aliceBytes).toEqual([10]);
    expect(bobBytes).toEqual([20]);
    expect(await alice).toBe("alice.mp4");
    expect(await bob).toBe("bob.mp4");
  });
});
