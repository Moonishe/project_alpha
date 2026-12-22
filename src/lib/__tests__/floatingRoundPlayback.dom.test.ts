import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { callsOf, stubCommand } from "../test-setup/tauri";
import FloatingRoundWindow from "../FloatingRoundWindow.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function open(playing: boolean, volume = 1) {
  stubCommand("round_window_command", () => undefined);
  stubCommand("round_window_session", () => ({
    sessionId: "a", slot: "1", peerId: 10, messageId: 42, src: "asset://localhost/round.mp4",
    playing, muted: false, volume, positionSec: 1, durationSec: 30, playbackRate: 1,
  }));
  const view = render(FloatingRoundWindow);
  await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
  const video = view.container.querySelector("video")!;
  expect(video.preload).toBe("metadata");
  const button = view.container.querySelector<HTMLButtonElement>(".ctrl-btn.primary")!;
  const commands = () => callsOf("round_window_command").map(
    (c) => (c.args[0] as { command: { command: string } }).command.command,
  );
  return { video, button, commands };
}

it("tells the controller when a requested play actually starts, once per resume", async () => {
  const { video, button, commands } = await open(false);
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  await fireEvent.click(button);
  expect(commands()).not.toContain("play");
  Object.defineProperty(video, "paused", { value: false });
  await fireEvent.play(video);
  await fireEvent.playing(video);
  await fireEvent.playing(video);
  expect(commands().filter((kind) => kind === "play")).toHaveLength(1);
});

it("does not report the stale start of a floating video that is already paused", async () => {
  const { video, commands } = await open(true);
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  await fireEvent.loadedMetadata(video);
  expect(video.paused).toBe(true);
  await fireEvent.playing(video);
  expect(commands()).not.toContain("play");
  await fireEvent.pause(video);
  expect(commands().at(-1)).toBe("pause");
});

it("propagates an external pause and ignores old playing events until the next manual play", async () => {
  const { video, button, commands } = await open(true);
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  await fireEvent.loadedMetadata(video);
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(false);
  await fireEvent.playing(video);
  paused.mockReturnValue(true);
  await fireEvent.pause(video);
  await fireEvent.playing(video);
  expect(commands().at(-1)).toBe("pause");
  expect(button.getAttribute("aria-label")).toBe("Воспроизвести");
  await fireEvent.click(button);
  paused.mockReturnValue(false);
  await fireEvent.playing(video);
  expect(commands().filter((kind) => kind === "play")).toHaveLength(2);
});

it("reports a rejected manual play as paused and allows a retry", async () => {
  const { video, button, commands } = await open(false);
  const play = vi.spyOn(video, "play").mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"))
    .mockResolvedValue(undefined);
  await fireEvent.click(button);
  await tick();
  expect(commands()).not.toContain("play");
  expect(commands().at(-1)).toBe("pause");
  await fireEvent.click(button);
  Object.defineProperty(video, "paused", { value: false });
  await fireEvent.playing(video);
  expect(play).toHaveBeenCalledTimes(2);
  expect(commands().at(-1)).toBe("play");
});

it("does not let a failed muted retry leave the floating session playing", async () => {
  const { video, button, commands } = await open(true);
  const play = vi.spyOn(video, "play").mockRejectedValue(new DOMException("Blocked", "NotAllowedError"));
  await fireEvent.loadedMetadata(video);
  await tick();
  expect(play).toHaveBeenCalledTimes(2);
  expect(commands().at(-1)).toBe("pause");
  expect(button.getAttribute("aria-label")).toBe("Воспроизвести");
});

it("ignores a late autoplay rejection and a stale playing event after returning to chat", async () => {
  const { video, commands } = await open(true);
  let reject!: (reason: Error) => void;
  const play = vi.spyOn(video, "play").mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
    .mockResolvedValue(undefined);
  await fireEvent.loadedMetadata(video);
  await fireEvent.click(document.querySelector('button[aria-label="Вернуться в чат"]')!);
  reject(new DOMException("Autoplay blocked", "NotAllowedError"));
  await fireEvent.playing(video);
  expect(play).toHaveBeenCalledTimes(1);
  expect(commands().at(-1)).toBe("return");
});

it("keeps confirmed playback alive until the controller actually returns to a mounted chat", async () => {
  const { video, commands } = await open(true);
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(video, "pause");
  Object.defineProperty(video, "paused", { value: false });
  await fireEvent.loadedMetadata(video);
  await fireEvent.playing(video);
  await fireEvent.click(document.querySelector('button[aria-label="Вернуться в чат"]')!);
  expect(commands().at(-1)).toBe("return");
  expect(pause).not.toHaveBeenCalled();
});

it("does not autounmute a silent session during metadata initialisation", async () => {
  const { video } = await open(true, 0);
  vi.spyOn(video, "play").mockResolvedValue(undefined);
  await fireEvent.loadedMetadata(video);
  expect(video.volume).toBe(0);
  expect(video.muted).toBe(true);
});
