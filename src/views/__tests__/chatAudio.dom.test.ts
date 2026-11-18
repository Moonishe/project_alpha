import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { mountChat, settle, messageElement } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { stubCommand } from "../../lib/test-setup/tauri";

function playButton(id: number): HTMLButtonElement {
  const button = messageElement(id).querySelector<HTMLButtonElement>(
    'button[aria-label="Воспроизвести"]',
  );
  if (!button) throw new Error(`no play button for message ${id}`);
  return button;
}

describe("Chat single audio player", () => {
  it("mounts only one audio element at a time", async () => {
    stubCommand("message_file", () => "asset://voice.ogg");
    const v1 = makeMessage(1, { kind: "voice", playable: true, duration: 5 });
    const v2 = makeMessage(2, { kind: "voice", playable: true, duration: 5 });
    mountChat({ slot: "111", cached: [v1, v2] });
    await settle();
    expect(document.querySelectorAll("audio").length).toBe(0);

    playButton(1).click();
    await settle();
    expect(document.querySelectorAll("audio").length).toBe(1);

    // Playing a second voice unmounts the first player (its buffer is freed)
    // instead of stacking a second <audio> element.
    playButton(2).click();
    await settle();
    const audios = document.querySelectorAll("audio");
    expect(audios.length).toBe(1);
    expect(messageElement(1).querySelector("audio")).toBeNull();
    expect(messageElement(2).querySelector("audio")).not.toBeNull();
  });
});