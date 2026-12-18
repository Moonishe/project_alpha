import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { forgetMediaUrls } from "../../lib/ipc";
import { mountChat, settle, messageElement } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

// The media URL cache is module-level and keyed by slot:peerId:messageId; the
// tests reuse message 1, so clear it like clearCache does.
beforeEach(() => {
  forgetMediaUrls();
});

describe("Voice message seekable player", () => {
  it("renders a play button and a seek bar instead of a file card", async () => {
    stubCommand("message_file", () => "asset://voice.ogg");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { kind: "voice", playable: true, duration: 5 })],
    });
    await settle();

    const row = messageElement(1);
    // No file card for a voice note: a real player with a scrub bar.
    expect(row.querySelector("button.file-icon")).toBeNull();
    expect(row.querySelector('button[aria-label="Воспроизвести"]')).not.toBeNull();
    const seek = row.querySelector<HTMLInputElement>('input[aria-label="Перемотка"]');
    expect(seek).not.toBeNull();
    expect(seek?.max).toBe("5");
    expect(document.querySelector<HTMLAudioElement>('audio[data-audio-id="1"]')).toBeNull();

    row.querySelector<HTMLButtonElement>('button[aria-label="Воспроизвести"]')!.click();
    await settle();
    expect(document.querySelector<HTMLAudioElement>('audio[data-audio-id="1"]')).not.toBeNull();
    expect(callsOf("message_file")).toHaveLength(1);
  });

  it("scrubbing seeks the shared player", async () => {
    stubCommand("message_file", () => "asset://voice.ogg");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { kind: "voice", playable: true, duration: 10 })],
    });
    await settle();
    const row = messageElement(1);
    row.querySelector<HTMLButtonElement>('button[aria-label="Воспроизвести"]')!.click();
    await settle();

    const seek = row.querySelector<HTMLInputElement>('input[aria-label="Перемотка"]')!;
    seek.value = "4";
    seek.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    const audio = document.querySelector<HTMLAudioElement>('audio[data-audio-id="1"]')!;
    expect(audio.currentTime).toBe(4);
  });
});

describe("Round video note player", () => {
  it("renders a round player (not a file card) and loads the file on play", async () => {
    stubCommand("message_file", () => "asset://round.mp4");
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, { kind: "round", playable: true, duration: 8, imageW: 0, imageH: 0 }),
      ],
    });
    await settle();

    const row = messageElement(1);
    expect(row.querySelector("button.file-icon")).toBeNull();
    expect(row.querySelector(".round-player")).not.toBeNull();

    row.querySelector<HTMLButtonElement>('.round-player button[aria-label="Воспроизвести"]')!.click();
    await settle();
    expect(callsOf("message_file")).toHaveLength(1);
    expect(row.querySelector(".round-player video")).not.toBeNull();
  });
});