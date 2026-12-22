import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { forgetMediaUrls } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { mountChat, settle, messageElement } from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

function mediaElement(id: number) {
  return document.querySelector<HTMLAudioElement>(`audio[data-audio-id="${id}"]`) ?? messageElement(id).querySelector("video");
}

function playButton(id: number): HTMLButtonElement {
  const button = messageElement(id).querySelector<HTMLButtonElement>(
    'button[aria-label="Воспроизвести"]',
  );
  if (!button) throw new Error(`no play button for message ${id}`);
  return button;
}

describe("Chat single audio player", () => {
  it.each([false, true])("hands sound to the other pane even with equal message IDs (pending=%s)", async (pending) => {
    forgetMediaUrls();
    const voice = (peerId: number) => makeMessage(191, { peerId, kind: "voice", playable: true, duration: 30 });
    const first = mountChat({ dialog: { id: 7 }, cached: [voice(7)] });
    await settle();
    const second = mountChat({ activate: false, dialog: { id: 8 }, cached: [voice(8)] });
    await settle();
    const delayed = pending ? deferredInvoke<string>("message_file") : null;
    stubCommand("message_file", "asset://voice-7.ogg");
    const playIn = (root: HTMLElement) => root.querySelector<HTMLButtonElement>("button.voice-play")!.click();
    playIn(first.target);
    await settle();
    const old = first.target.querySelector("audio");
    expect(!!old).toBe(!pending);
    if (old) old.currentTime = 9.75;
    const pause = old && vi.spyOn(old, "pause");
    stubCommand("message_file", "asset://voice-8.ogg");
    playIn(second.target);
    await settle();
    delayed?.resolve("asset://voice-7.ogg");
    await settle();
    const current = second.target.querySelector("audio")!;
    expect(current.src).toContain("voice-8");
    expect(current.currentTime).toBe(0);
    if (pause) expect.soft(pause).toHaveBeenCalled();
    expect.soft(first.target.querySelector("audio")).toBeNull();
    current.currentTime = 2;
    old?.dispatchEvent(new Event("ended"));
    await settle();
    expect.soft(current.currentTime).toBe(2);
    expect.soft(callsOf("message_file")).toHaveLength(2);
    if (old) {
      playIn(first.target);
      await settle();
      const back = first.target.querySelector("audio")!;
      back.dispatchEvent(new Event("loadedmetadata"));
      expect.soft(back.src).toContain("voice-7");
      expect.soft(back.currentTime).toBe(9.75);
      expect.soft(callsOf("message_file")).toHaveLength(2);
    }
  });

  it.each(["chat", "account", "topic"])("drops the old player on a %s switch with equal message IDs", async (change) => {
    forgetMediaUrls();
    stubCommand("message_file", "asset://local-song.ogg");
    const openPane = (first: boolean) => {
      const peerId = !first && change === "chat" ? 8 : 7;
      const slot = !first && change === "account" ? "222" : "111";
      const row = makeMessage(192, { peerId, kind: "voice", playable: true, duration: 30 });
      if (change !== "topic") return mountChat({ slot, dialog: { id: peerId }, cached: [row] });
      stubCommand("forum_topic_history", { messages: [row], nextBeforeId: null });
      return mountChat({ slot, dialog: { id: peerId, kind: "group" }, forumTopic: {
        id: first ? 1 : 2, title: "Тема", iconColor: 0, iconEmojiId: null, topMessageId: 192, lastDate: 0,
        readInboxMaxId: 0, readOutboxMaxId: 0, unread: 0, pinned: false, closed: false, hidden: false, preview: "",
      } });
    };
    const previous = openPane(true);
    await settle();
    playButton(192).click();
    await settle();
    const old = previous.target.querySelector("audio")!;
    old.currentTime = 13;
    old.dispatchEvent(new Event("timeupdate"));
    const pause = vi.spyOn(old, "pause");
    previous.unmount();
    const next = openPane(false);
    await settle();
    expect(pause).toHaveBeenCalled();
    expect(old.getAttribute("src")).toBeNull();
    old.dispatchEvent(new Event("ended"));
    old.dispatchEvent(new Event("playing"));
    await settle();
    expect(next.target.querySelector("audio")).toBeNull();
    expect(callsOf("message_file")).toHaveLength(1);
    playButton(192).click();
    await settle();
    const current = next.target.querySelector("audio")!;
    current.dispatchEvent(new Event("loadedmetadata"));
    expect(current === old).toBe(false);
    expect(current.currentTime).toBe(0);
  });

  it.each(["voice", "round"] as const)("silences %s on the screen mask before late play and playing events", async (kind) => {
    const previous = settings.streamerMode;
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubCommand("message_file", "C:/fake/audio-mask");
    stubCommand("mark_voice_read", null);
    try {
      mountChat({ cached: [makeMessage(81, { kind, outgoing: false, playable: true, duration: 10 })] });
      await settle();
      playButton(81).click();
      await settle();
      const media = mediaElement(81)!;
      expect(media).not.toBeNull();
      const pause = vi.spyOn(media, "pause");
      Object.defineProperty(media, "paused", { value: false });
      media.dispatchEvent(new Event("play"));
      await settle();
      pause.mockClear();
      settings.streamerMode = true;
      await settle();
      expect.soft(pause).toHaveBeenCalled();
      media.dispatchEvent(new Event("play"));
      media.dispatchEvent(new Event("playing"));
      await settle();
      expect.soft(callsOf("mark_voice_read")).toHaveLength(0);
      settings.streamerMode = false;
      await settle();
      expect.soft(messageElement(81).querySelector('[aria-label="Воспроизвести"]')).not.toBeNull();
      expect.soft(mediaElement(81)?.autoplay).not.toBe(true);
    } finally {
      settings.streamerMode = previous;
      vi.unstubAllGlobals();
    }
  });

  it.each(["voice", "round"] as const)("cancels a pending %s load across a screen mask toggle and allows retry", async (kind) => {
    const previous = settings.streamerMode;
    const id = kind === "round" ? 85 : 82;
    const pending = deferredInvoke<string>("message_file");
    try {
      mountChat({ cached: [makeMessage(id, { kind, outgoing: false, playable: true, duration: 10 })] });
      await settle();
      playButton(id).click();
      await settle();
      expect(callsOf("message_file")).toHaveLength(1);
      settings.streamerMode = true;
      await settle();
      expect.soft(callsOf("cancel_download")).toHaveLength(1);
      settings.streamerMode = false;
      pending.resolve("C:/fake/late-mask");
      await settle();
      expect.soft(mediaElement(id)).toBeNull();
      stubCommand("message_file", "C:/fake/retry-mask");
      messageElement(id).querySelector<HTMLButtonElement>(".voice-play,.center")!.click();
      await settle();
      expect.soft(mediaElement(id)?.src).toContain("retry-mask");
    } finally {
      settings.streamerMode = previous;
    }
  });

  it("does not autoplay a hidden voice download or mark it listened while minimized", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubCommand("mark_voice_read", null);
    const pending = deferredInvoke<string>("message_file");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      mountChat({ cached: [makeMessage(83, { kind: "voice", outgoing: false, playable: true, duration: 10 })] });
      await settle();
      playButton(83).click();
      await settle();
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      pending.resolve("C:/fake/minimized");
      await settle();
      const voice = mediaElement(83);
      expect.soft(voice?.autoplay).not.toBe(true);
      if (voice) {
        Object.defineProperty(voice, "paused", { value: false });
        voice.dispatchEvent(new Event("play"));
        voice.dispatchEvent(new Event("playing"));
      }
      expect.soft(callsOf("mark_voice_read")).toHaveLength(0);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect.soft(mediaElement(83)?.autoplay).not.toBe(true);
    } finally {
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
      vi.unstubAllGlobals();
    }
  });

  it.each(["voice", "round"] as const)("marks %s consumed only once playback really starts", async (kind) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const id = kind === "voice" ? 92 : 93;
    const pending = deferredInvoke<string>("message_file");
    stubCommand("mark_voice_read", null);
    try {
      mountChat({ cached: [makeMessage(id, { kind, outgoing: false, playable: true, duration: 20 })] });
      await settle();
      playButton(id).click();
      await settle();
      expect(callsOf("message_file")).toHaveLength(1);
      expect.soft(callsOf("mark_voice_read")).toHaveLength(0);
      pending.resolve(kind === "voice" ? "C:/fake/voice.ogg" : "C:/fake/round.mp4");
      await settle();
      const player = mediaElement(id)!;
      expect(player).not.toBeNull();
      Object.defineProperty(player, "paused", { value: false });
      player.dispatchEvent(new Event("play"));
      expect.soft(callsOf("mark_voice_read")).toHaveLength(0);
      player.dispatchEvent(new Event("playing"));
      player.dispatchEvent(new Event("playing"));
      await settle();
      expect(callsOf("mark_voice_read")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores a queued pause from before a rapid manual resume", async () => {
    stubCommand("message_file", "asset://voice-199.ogg");
    mountChat({ cached: [makeMessage(199, { kind: "voice", playable: true, duration: 30 })] });
    await settle();
    playButton(199).click();
    await settle();
    const audio = mediaElement(199)!;
    let paused = false;
    Object.defineProperty(audio, "paused", { get: () => paused });
    vi.spyOn(audio, "pause").mockImplementation(() => { paused = true; });
    vi.spyOn(audio, "play").mockImplementation(async () => { paused = false; });
    const button = messageElement(199).querySelector<HTMLButtonElement>("button.voice-play")!;
    button.click();
    button.click();
    audio.dispatchEvent(new Event("pause"));
    audio.dispatchEvent(new Event("play"));
    audio.dispatchEvent(new Event("playing"));
    await settle();
    expect.soft(paused).toBe(false);
    expect.soft(button.getAttribute("aria-label")).toBe("Пауза");
  });

  it("ignores queued playing events after pausing before audio could start", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubCommand("message_file", "C:/fake/voice.ogg");
    stubCommand("mark_voice_read", null);
    try {
      mountChat({ cached: [makeMessage(95, { kind: "voice", outgoing: false, playable: true })] });
      await settle();
      playButton(95).click();
      await settle();
      const audio = mediaElement(95)!;
      let paused = true;
      Object.defineProperty(audio, "paused", { get: () => paused });
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("playing"));
      expect(callsOf("mark_voice_read")).toHaveLength(0);
      paused = false;
      audio.dispatchEvent(new Event("play"));
      audio.dispatchEvent(new Event("playing"));
      expect(callsOf("mark_voice_read")).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])("respects ghost mode and the voice receipt exception (%s)", async (ghostReadOnVoice) => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    stubCommand("mark_voice_read", null);
    stubCommand("message_file", () => "C:/fake/ghost.ogg");
    try {
      mountChat({
        appSettings: makeSettings({ ghostRead: true, ghostReadOnVoice }),
        cached: [makeMessage(94, { kind: "voice", outgoing: false, playable: true })],
      });
      await settle();
      playButton(94).click();
      await settle();
      const audio = mediaElement(94)!;
      Object.defineProperty(audio, "paused", { value: false });
      audio.dispatchEvent(new Event("playing"));
      await settle();
      expect(callsOf("mark_voice_read")).toHaveLength(ghostReadOnVoice ? 1 : 0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("releases a pending download on return to a cached track and allows immediate retry", async () => {
    stubCommand("message_file", () => "asset://song.mp3");
    mountChat({ cached: [makeMessage(21, { kind: "audio", playable: true }), makeMessage(22, { kind: "voice", playable: true })] });
    await settle();
    playButton(21).click();
    await settle();
    const pending = deferredInvoke<string>("message_file");
    playButton(22).click();
    await settle();
    expect(playButton(22).disabled).toBe(true);
    playButton(21).click();
    await settle();
    expect.soft(callsOf("cancel_download")).toHaveLength(1);
    expect.soft(playButton(22).disabled).toBe(false);
    playButton(22).click();
    await settle();
    pending.reject(new Error("Отменено"));
    await settle();
    expect(mediaElement(22)).not.toBeNull();
    expect(messageElement(22).textContent).not.toContain("Отменено");
  });

  it("times out a stuck audio download and allows retry without reviving the old flight", async () => {
    forgetMediaUrls();
    stubCommand("message_file", "asset://retry.ogg");
    mountChat({ cached: [makeMessage(23, { kind: "voice", playable: true })] });
    await settle();
    const pending = deferredInvoke<string>("message_file");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      playButton(23).click();
      await settle();
      expect(playButton(23).disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(60_000);
      await settle();
      expect(playButton(23).disabled).toBe(false);
      expect(messageElement(23).textContent).toContain("Превышено время ожидания загрузки");
      expect(callsOf("cancel_download")).toHaveLength(1);

      playButton(23).click();
      await settle();
      const retry = mediaElement(23)!;
      expect(retry.src).toContain("retry.ogg");
      pending.resolve("asset://late-old-flight.ogg");
      await settle();
      expect(mediaElement(23)).toBe(retry);
      expect(retry.src).toContain("retry.ogg");
    } finally {
      if (!pending.settled) pending.resolve("asset://late-old-flight.ogg");
      vi.useRealTimers();
      forgetMediaUrls();
    }
  });

  it("recovers from a decoder error and does not let an old error destroy the next player", async () => {
    stubCommand("message_file", () => "asset://song.mp3");
    mountChat({ cached: [makeMessage(31, { kind: "audio", playable: true })] });
    await settle();
    playButton(31).click();
    await settle();
    const first = mediaElement(31)!;
    first.dispatchEvent(new Event("error"));
    await settle();
    expect(mediaElement(31)).toBeNull();
    expect(messageElement(31).textContent).toContain("Не удалось воспроизвести");
    playButton(31).click();
    await settle();
    const retry = mediaElement(31)!;
    first.dispatchEvent(new Event("error"));
    await settle();
    expect(retry).not.toBeNull();
    expect(retry).not.toBe(first);
    expect(mediaElement(31)).toBe(retry);
  });

  it("ignores delayed play and ended events from the previous audio element", async () => {
    stubCommand("message_file", () => "asset://song.mp3");
    mountChat({ slot: "111", cached: [
      makeMessage(10, { kind: "audio", playable: true, duration: 55 }),
      makeMessage(11, { kind: "voice", playable: true, duration: 20 }),
    ] });
    await settle();
    playButton(10).click();
    await settle();
    const previous = mediaElement(10)!;
    previous.currentTime = 6;
    previous.dispatchEvent(new Event("timeupdate"));
    await settle();
    playButton(11).click();
    // Svelte has not yet removed the old element while the new URL is pending.
    previous.dispatchEvent(new Event("ended"));
    previous.dispatchEvent(new Event("play"));
    await settle();
    expect.soft(messageElement(10).querySelector<HTMLInputElement>(".voice-seek")?.value).toBe("6");
    const current = mediaElement(11)!;
    current.currentTime = 7;
    previous.dispatchEvent(new Event("play"));
    await settle();
    expect.soft(messageElement(10).querySelector(".voice-play")?.getAttribute("aria-label")).toBe("Воспроизвести");
    previous.dispatchEvent(new Event("ended"));
    expect(current.currentTime).toBe(7);
    current.dispatchEvent(new Event("ended"));
    expect(current.currentTime).toBe(0);
  });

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

    const previous = mediaElement(1)!;
    const pause = vi.spyOn(previous, "pause").mockImplementation(() => {});
    const load = vi.spyOn(previous, "load").mockImplementation(() => {});
    // Playing a second voice unmounts the first player (its buffer is freed)
    // instead of stacking a second <audio> element.
    playButton(2).click();
    await settle();
    const audios = document.querySelectorAll("audio");
    expect(audios.length).toBe(1);
    expect(mediaElement(1)).toBeNull();
    expect(mediaElement(2)).not.toBeNull();
    expect(pause).toHaveBeenCalled();
    expect(previous.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalled();
  });
});
