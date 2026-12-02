import { cleanup, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    let set = listeners.get(name);
    if (!set) {
      set = new Set();
      listeners.set(name, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }),
}));

import { forgetMediaUrls } from "../ipc";
import RoundVideo from "../RoundVideo.svelte";
import { roundPlayback } from "../roundPlayback.svelte";
import { settings } from "../settings.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";

describe("RoundVideo floating PiP handoff", () => {
  beforeEach(() => {
    listeners.clear();
    forgetMediaUrls();
    roundPlayback.clearSession();
    stubCommand("message_file", () => "asset://round.mp4");
  });

  afterEach(() => {
    cleanup();
    roundPlayback.clearSession();
    listeners.clear();
  });

  it("passes (scale, session) in the exact IPC order on round:command ready", async () => {
    settings.floatingRoundScale = 145;

    const { container } = render(RoundVideo, {
      props: {
        slot: "1",
        active: true,
        message: makeMessage(501, {
          peerId: 77,
          senderId: 77,
          senderName: "Alice",
          kind: "round",
          playable: true,
          duration: 12,
        }),
      },
    });

    const playBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Воспроизвести"]');
    expect(playBtn).not.toBeNull();
    playBtn!.click();
    await new Promise((r) => setTimeout(r, 30));

    const inline = roundPlayback.activateInline("1", 77, 501, 3.5, 1, true);
    roundPlayback.handoffToFloating(145, inline.generation);

    for (const cb of listeners.get("round:command") ?? []) {
      cb({ payload: { command: "ready", value: null } });
    }
    await new Promise((r) => setTimeout(r, 30));

    const calls = callsOf("round_window_update");
    expect(calls.length).toBe(1);
    const payload = calls[0].args[0] as { scale: unknown; session: Record<string, unknown> };
    expect(typeof payload.scale).toBe("number");
    expect(payload.scale).toBe(145);
    expect(payload.session).toBeTruthy();
    expect(payload.session.peerId).toBe(77);
    expect(payload.session.messageId).toBe(501);
  });
});
