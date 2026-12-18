import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";

const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
    let set = eventListeners.get(name);
    if (!set) {
      set = new Set();
      eventListeners.set(name, set);
    }
    set.add(cb);
    return () => {
      set?.delete(cb);
    };
  }),
}));

import {
  portalToOverlays,
  viewerChromeTransition,
  viewerMediaTransition,
  watchViewerMotion,
} from "../portal";
import { notifyMotionPolicyChange } from "../liquidGlass/motionPolicy";
import EmojiPicker from "../EmojiPicker.svelte";
import MediaViewer from "../MediaViewer.svelte";
import VoiceRecorder from "../VoiceRecorder.svelte";
import ProfileMusic from "../ProfileMusic.svelte";
import FloatingRoundWindow from "../FloatingRoundWindow.svelte";
import { floatingRound } from "../floatingRoundController.svelte";
import { roundPlayback, roundSessionId } from "../roundPlayback.svelte";
import RoundVideo from "../RoundVideo.svelte";
import MessageImage from "../MessageImage.svelte";
import { api, forgetMediaUrls, type ProfileTrack } from "../ipc";
import { settings } from "../settings.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";
import { stopChatPlayback } from "../chatPlayback";

async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function clearMotionRootFlags(): void {
  const root = document.documentElement;
  delete root.dataset.reducedMotion;
  delete root.dataset.eco;
  delete root.dataset.bgIdle;
  notifyMotionPolicyChange();
}

afterEach(() => {
  cleanup();
  clearMotionRootFlags();
  eventListeners.clear();
  floatingRound.resetForTests();
  roundPlayback.clearSession();
  stopChatPlayback();
  forgetMediaUrls();
  document.querySelector(".app-overlays-root")?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R10-1: portal.ts settles running viewer transitions when motion restricts", () => {
  it("finishes running WAAPI animations on tracked viewer transitions and viewer roots", () => {
    const host = document.createElement("div");
    host.className = "app-overlays-root";
    document.body.appendChild(host);

    const viewerRoot = document.createElement("div");
    viewerRoot.className = "viewer";
    const mediaEl = document.createElement("div");
    const chromeEl = document.createElement("div");
    viewerRoot.append(mediaEl, chromeEl);
    document.body.appendChild(viewerRoot);

    const finishMedia = vi.fn();
    const finishChrome = vi.fn();
    const finishRootSubtree = vi.fn();

    mediaEl.getAnimations = vi.fn(
      () => [{ playState: "running", finish: finishMedia }] as unknown as Animation[],
    );
    chromeEl.getAnimations = vi.fn(
      () => [{ playState: "paused", finish: finishChrome }] as unknown as Animation[],
    );
    viewerRoot.getAnimations = vi.fn(
      () => [{ playState: "running", finish: finishRootSubtree }] as unknown as Animation[],
    );

    const portal = portalToOverlays(viewerRoot);
    const mediaCfg = viewerMediaTransition(mediaEl);
    const chromeCfg = viewerChromeTransition(chromeEl);
    expect(mediaCfg.duration).toBeGreaterThan(0);
    expect(chromeCfg.duration).toBeGreaterThan(0);

    document.documentElement.dataset.eco = "true";
    notifyMotionPolicyChange();

    expect(finishMedia).toHaveBeenCalledTimes(1);
    expect(finishChrome).toHaveBeenCalledTimes(1);
    expect(finishRootSubtree).toHaveBeenCalledTimes(1);

    portal.destroy();
  });

  it("watchViewerMotion settles descendant animations on reduced-motion change and unsubscribes on destroy", () => {
    const rootEl = document.createElement("div");
    const finish = vi.fn();
    rootEl.getAnimations = vi.fn(
      () => [{ playState: "running", finish }] as unknown as Animation[],
    );

    const handle = watchViewerMotion(rootEl);
    document.documentElement.dataset.reducedMotion = "true";
    notifyMotionPolicyChange();
    expect(finish).toHaveBeenCalledTimes(1);

    handle.destroy();
    document.documentElement.dataset.bgIdle = "true";
    notifyMotionPolicyChange();
    expect(finish).toHaveBeenCalledTimes(1);
  });
});

describe("R15-1, R15-2, R15-3: EmojiPicker category tab stop, keyword coverage, and GIF labels", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("moves the roving grid tab stop to the newly selected category's first emoji while keeping focus on the tab (R15-1)", async () => {
    const view = render(EmojiPicker, {
      props: { onpick: vi.fn(), onclose: vi.fn() },
    });
    await settle();

    const foodTab = view.container.querySelector<HTMLButtonElement>(
      '.emoji-cats button[role="tab"][aria-label="Еда"]',
    )!;
    expect(foodTab).not.toBeNull();

    foodTab.focus();
    foodTab.click();
    await settle();

    // Selecting the tab must keep focus on the tab until the user tabs into the grid.
    expect(document.activeElement).toBe(foodTab);

    // Pressing Tab from the Food category tab must land on Food's first emoji (🍏), not Smileys (😀).
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    foodTab.dispatchEvent(tabEvent);
    flushSync();

    const focused = document.activeElement as HTMLButtonElement | null;
    expect(focused?.dataset.emoji).toBe("🍏");
    expect(focused?.closest(".emoji-group-block")?.querySelector("[data-group]")?.getAttribute("data-group")).toBe("food");
  });

  it("finds previously unindexed emojis by Russian and English keywords and provides descriptive aria-labels (R15-2)", async () => {
    const view = render(EmojiPicker, {
      props: { onpick: vi.fn(), onclose: vi.fn() },
    });
    await settle();

    const input = view.container.querySelector<HTMLInputElement>('input[type="search"]')!;

    for (const [term, expectedEmoji] of [
      ["единорог", "🦄"],
      ["unicorn", "🦄"],
      ["черника", "🫐"],
      ["blueberry", "🫐"],
      ["авокадо", "🥑"],
    ] as const) {
      input.value = term;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      flushSync();
      const buttons = [...view.container.querySelectorAll<HTMLButtonElement>(".grid button[data-emoji]")];
      const match = buttons.find((b) => b.dataset.emoji === expectedEmoji);
      expect(match, `Expected "${term}" to match ${expectedEmoji}`).toBeTruthy();
      expect(match!.getAttribute("aria-label")).toContain(expectedEmoji);
      expect(match!.getAttribute("aria-label")!.length).toBeGreaterThan(`Эмодзи ${expectedEmoji}`.length);
    }
  });

  it("assigns distinct accessible names to saved GIF tiles (R15-3)", async () => {
    const gifsSpy = vi.spyOn(api, "savedGifsList").mockResolvedValue([
      { docId: "g1", mimeType: "video/mp4", width: 320, height: 240 },
      { docId: "g2", mimeType: "video/mp4", width: 480, height: 360 },
      { docId: "g3", mimeType: "video/mp4", width: 200, height: 200 },
    ]);

    const view = render(EmojiPicker, {
      props: {
        slot: "1",
        onpick: vi.fn(),
        onpickgif: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    const gifTab = [...view.container.querySelectorAll<HTMLButtonElement>('.picker-mode-bar button[role="tab"]')].find(
      (b) => b.textContent?.trim() === "GIF",
    )!;
    gifTab.click();
    await settle();

    const cells = [...view.container.querySelectorAll<HTMLButtonElement>(".gif-cell")];
    expect(cells).toHaveLength(3);
    const names = cells.map((c) => c.getAttribute("aria-label") ?? "");
    expect(new Set(names).size).toBe(3);
    expect(names[0]).toContain("1 из 3");
    expect(names[0]).toContain("320×240");
    expect(names[1]).toContain("2 из 3");
    expect(names[2]).toContain("3 из 3");

    gifsSpy.mockRestore();
  });
});

describe("R16-1 & R16-2: MediaViewer keyboard panning and in-viewer retry", () => {
  it("pans zoomed photos with Arrow keys and allows Alt+Arrow navigation while zoomed (R16-1)", async () => {
    const onprev = vi.fn();
    const onnext = vi.fn();
    const viewer = {
      video: false,
      src: "blob:large-photo",
      loading: false,
      error: "",
      size: 4096,
      message: makeMessage(10, { kind: "photo" }),
    };

    const view = render(MediaViewer, {
      props: { viewer, hasPrev: true, hasNext: true, onprev, onnext, onclose: vi.fn() },
    });
    const stage = view.container.querySelector<HTMLElement>(".viewer-stage")!;

    // At 100%, ArrowRight navigates to next item.
    await fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onnext).toHaveBeenCalledTimes(1);

    // Zoom in with '+'.
    await fireEvent.keyDown(window, { key: "+" });
    expect(stage.style.transform).toContain("scale(1.25)");

    // While zoomed in, Arrow keys pan instead of navigating.
    await fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onnext).toHaveBeenCalledTimes(1);
    expect(stage.style.transform).toContain("translate3d(-64px, 0px, 0)");

    await fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(stage.style.transform).toContain("translate3d(-64px, -64px, 0)");

    await fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(stage.style.transform).toContain("translate3d(0px, -64px, 0)");

    await fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(stage.style.transform).toContain("translate3d(0px, 0px, 0)");

    // Modified Alt+Arrow still navigates gallery items while zoomed.
    await fireEvent.keyDown(window, { key: "ArrowLeft", altKey: true });
    expect(onprev).toHaveBeenCalledTimes(1);
    await fireEvent.keyDown(window, { key: "ArrowRight", altKey: true });
    expect(onnext).toHaveBeenCalledTimes(2);
  });

  it("renders a Retry button on image/video error that remounts the element and invokes onretry (R16-2)", async () => {
    const onretry = vi.fn();
    const viewer = {
      video: false,
      src: "blob:flaky-photo",
      loading: false,
      error: "",
      size: 1024,
      message: makeMessage(11, { kind: "photo" }),
    };

    const view = render(MediaViewer, {
      props: { viewer, onretry, onclose: vi.fn() },
    });

    const firstImg = view.container.querySelector("img")!;
    await fireEvent.error(firstImg);

    expect(view.container.querySelector("img")).toBeNull();
    const retryBtn = screen.getByRole("button", { name: "Повторить" });
    expect(retryBtn).toBeTruthy();

    await fireEvent.click(retryBtn);
    expect(onretry).toHaveBeenCalledTimes(1);
    const secondImg = view.container.querySelector("img");
    expect(secondImg).not.toBeNull();
    expect(secondImg).not.toBe(firstImg);
  });
});

describe("R17-1: VoiceRecorder Stop -> Review -> Send / Cancel workflow", () => {
  class FakeMediaRecorder {
    static isTypeSupported(): boolean {
      return true;
    }
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    start(): void {
      this.state = "recording";
      this.ondataavailable?.({ data: new Blob(["voice-part-1"]) });
    }
    requestData(): void {
      this.ondataavailable?.({ data: new Blob(["-part-2"]) });
    }
    stop(): void {
      this.state = "inactive";
      setTimeout(() => this.onstop?.(), 0);
    }
  }

  it("lets the user stop recording, preview audio locally, then send or cancel", async () => {
    vi.useFakeTimers();
    const trackStop = vi.fn();
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop: trackStop, onended: null }],
        }),
      },
    });
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice-review");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const onsend = vi.fn<(blob: Blob) => void>();
    const oncancel = vi.fn();
    const view = render(VoiceRecorder, { props: { onsend, oncancel } });
    await settle();

    // Stop button is available during active recording.
    const stopBtn = screen.getByRole("button", { name: "Остановить запись" });
    await fireEvent.click(stopBtn);
    await vi.advanceTimersByTimeAsync(5);
    await settle();

    expect(trackStop).toHaveBeenCalled();
    expect(onsend).not.toHaveBeenCalled();
    expect(createUrl).toHaveBeenCalledTimes(1);

    // Review controls are visible: play toggle, seek slider, and audio preview element.
    const playBtn = screen.getByRole("button", { name: "Прослушать запись" });
    const seek = screen.getByRole("slider", { name: "Перемотка записи" }) as HTMLInputElement;
    const audio = view.container.querySelector("audio")!;
    expect(playBtn).toBeTruthy();
    expect(seek.classList.contains("os-range")).toBe(true);
    expect(audio.getAttribute("src")).toBe("blob:voice-review");

    const playSpy = vi.spyOn(audio, "play").mockResolvedValue(undefined);
    await fireEvent.click(playBtn);
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Explicit Send commits the reviewed blob and revokes the temporary preview URL.
    await fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    expect(onsend).toHaveBeenCalledTimes(1);
    expect(await onsend.mock.calls[0][0].text()).toBe("voice-part-1-part-2");
    expect(revokeUrl).toHaveBeenCalledWith("blob:voice-review");
  });
});

describe("R17-2: ProfileMusic seek bar uses shared os-range styling and rangeFill", () => {
  it("applies .os-range and updates --range-fill on the active track seek slider", async () => {
    const audioInstances: Array<{
      paused: boolean;
      duration: number;
      currentTime: number;
      onloadedmetadata: (() => void) | null;
      onplaying: (() => void) | null;
      ontimeupdate: (() => void) | null;
    }> = [];

    class MockAudio {
      src = "";
      paused = true;
      ended = false;
      duration = 120;
      currentTime = 30;
      onloadedmetadata: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onplaying: (() => void) | null = null;
      onwaiting: (() => void) | null = null;
      onpause: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        audioInstances.push(this);
      }
      play = vi.fn(async () => {
        this.paused = false;
        this.onloadedmetadata?.();
        this.onplaying?.();
        this.ontimeupdate?.();
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
      removeAttribute = vi.fn();
      load = vi.fn();
    }

    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("IntersectionObserver", undefined);
    stubCommand("profile_music_url", "blob:track-1");

    const track: ProfileTrack = {
      id: "t1",
      title: "Ocean",
      artist: "Waves",
      duration: 120,
      cover: null,
      position: 0,
    };
    const view = render(ProfileMusic, {
      props: { slot: "1", peerId: 42, first: track, current: () => true },
    });
    await settle();

    const playBtn = view.container.querySelector<HTMLButtonElement>("button.cover")!;
    await fireEvent.click(playBtn);
    await settle();

    const slider = view.container.querySelector<HTMLInputElement>('.progress-line input[type="range"]');
    expect(slider).not.toBeNull();
    expect(slider!.classList.contains("os-range")).toBe(true);
    expect(slider!.style.getPropertyValue("--range-fill")).toBe("0.25");
  });
});

describe("R18-1, R18-2, R18-3: Floating round volume, preserved error state, and RoundVideo PiP rejection feedback", () => {
  it("exposes accessible mute button, volume slider, and keyboard volume control in FloatingRoundWindow (R18-1)", async () => {
    stubCommand("round_window_command", () => undefined);
    stubCommand("round_window_session", () => ({
      sessionId: "s1",
      slot: "1",
      peerId: 10,
      messageId: 42,
      src: "asset://localhost/round.mp4",
      playing: true,
      muted: false,
      volume: 0.8,
      positionSec: 1,
      durationSec: 30,
      playbackRate: 1,
    }));

    const view = render(FloatingRoundWindow);
    await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());

    const muteBtn = screen.getByRole("button", { name: "Выключить звук" });
    const slider = screen.getByRole("slider", { name: "Громкость" }) as HTMLInputElement;
    expect(slider.classList.contains("os-range")).toBe(true);

    // Focusing volume control shows the current percentage HUD.
    await fireEvent.focus(slider);
    expect(view.container.querySelector(".vol-pill")?.textContent).toBe("80%");

    // Clicking mute sets volume to 0 and emits volume command.
    await fireEvent.click(muteBtn);
    expect(screen.getByRole("button", { name: "Включить звук" })).toBeTruthy();
    const cmds = () =>
      callsOf("round_window_command").map(
        (c) => (c.args[0] as { command: { command: string; value: number | null } }).command,
      );
    expect(cmds().at(-1)).toMatchObject({ command: "volume", value: 0 });

    // Clicking unmute restores the prior non-zero volume (0.8).
    await fireEvent.click(screen.getByRole("button", { name: "Включить звук" }));
    expect(cmds().at(-1)).toMatchObject({ command: "volume", value: 0.8 });

    // Range input updates volume directly.
    await fireEvent.input(slider, { target: { value: "0.45" } });
    expect(cmds().at(-1)).toMatchObject({ command: "volume", value: 0.45 });
  });

  it("preserves floating error state instead of closing immediately and allows in-player retry (R18-2)", async () => {
    settings.floatingRoundVideo = true;
    const unmountGlobal = floatingRound.mountGlobal({ onNavigateToMessage: vi.fn() });
    try {
      const ok = await floatingRound.initiateFloatingHandoff({
        slot: "1",
        peerId: 88,
        messageId: 602,
        src: "asset://round602.mp4",
        title: "Bob",
        duration: 20,
        position: 3,
        volume: 1,
        muted: false,
        playbackRate: 1,
        fileHandle: null,
      });
      expect(ok).toBe(true);
      await vi.waitFor(() => expect(eventListeners.get("round:command")?.size).toBe(1));

      const sid = roundSessionId(roundPlayback.session!);
      for (const cb of eventListeners.get("round:command") ?? []) {
        cb({ payload: { command: "error", value: null, sessionId: sid, slot: "1" } });
      }
      await settle();

      // Controller MUST NOT close the floating window on error; session remains floating & paused.
      expect(callsOf("round_window_close")).toHaveLength(0);
      expect(roundPlayback.session?.owner).toBe("floating");
      expect(roundPlayback.session?.playing).toBe(false);
    } finally {
      unmountGlobal();
    }

    // And inside FloatingRoundWindow, video error shows alert + Retry button that remounts <video>.
    stubCommand("round_window_command", () => undefined);
    stubCommand("round_window_session", () => ({
      sessionId: "s-err",
      slot: "1",
      peerId: 10,
      messageId: 42,
      src: "asset://localhost/round.mp4",
      playing: true,
      muted: false,
      volume: 1,
      positionSec: 1,
      durationSec: 30,
      playbackRate: 1,
    }));
    const view = render(FloatingRoundWindow);
    await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    const firstVideo = view.container.querySelector("video")!;
    await fireEvent.error(firstVideo);

    expect(screen.getByRole("alert").textContent).toContain("Ошибка видео");
    const retryBtn = screen.getByRole("button", { name: "Повторить воспроизведение" });
    await fireEvent.click(retryBtn);
    await settle();

    const remounted = view.container.querySelector("video");
    expect(remounted).not.toBeNull();
    expect(remounted).not.toBe(firstVideo);
  });

  it("shows visible status feedback when Picture-in-Picture request rejects in RoundVideo (R18-3)", async () => {
    stubCommand("message_file", () => "asset://round.mp4");
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, value: true });

    const message = makeMessage(700, { peerId: 77, kind: "round", playable: true });
    const view = render(RoundVideo, { props: { slot: "1", active: true, message } });

    const playBtn = view.container.querySelector<HTMLButtonElement>(".center")!;
    playBtn.click();
    await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());

    const video = view.container.querySelector("video")!;
    const reqPip = vi.fn().mockRejectedValue(new DOMException("PiP rejected", "NotAllowedError"));
    Object.defineProperty(video, "requestPictureInPicture", { configurable: true, value: reqPip });
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });

    // Trigger reactivity so canPip evaluates with requestPictureInPicture present.
    await view.rerender({ slot: "1", active: true, message: { ...message } });
    await settle();

    const pipBtn = view.container.querySelector<HTMLButtonElement>(".pip-btn")!;
    expect(pipBtn).not.toBeNull();
    pipBtn.focus();
    await fireEvent.click(pipBtn);
    await settle();

    expect(reqPip).toHaveBeenCalledTimes(1);
    const status = view.container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("PiP");
    expect(document.activeElement).toBe(pipBtn);
  });
});

describe("R38-1: MessageImage gates inline GIF & video-sticker autoplay on motion policy while preserving manual play", () => {
  type IO = {
    cb: IntersectionObserverCallback;
    opts: IntersectionObserverInit;
    targets: Element[];
  };
  const ios: IO[] = [];
  class TestIO {
    cb: IntersectionObserverCallback;
    opts: IntersectionObserverInit;
    targets: Element[] = [];
    constructor(cb: IntersectionObserverCallback, opts: IntersectionObserverInit = {}) {
      this.cb = cb;
      this.opts = opts;
      ios.push(this);
    }
    observe(el: Element) {
      this.targets.push(el);
    }
    unobserve() {}
    disconnect() {
      this.targets = [];
    }
    takeRecords() {
      return [];
    }
  }
  function fireIO(rootMargin: string, isIntersecting: boolean) {
    for (const io of ios) {
      if (io.opts.rootMargin === rootMargin && io.targets.length) {
        io.cb(
          io.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
          io as unknown as IntersectionObserver,
        );
      }
    }
  }

  beforeEach(() => {
    ios.length = 0;
    vi.stubGlobal("IntersectionObserver", TestIO);
    HTMLVideoElement.prototype.play = vi.fn(() => Promise.resolve());
    HTMLVideoElement.prototype.pause = vi.fn();
    settings.autoplayGifs = true;
    settings.autoloadImages = true;
    stubCommand("message_file", () => "asset://loop.mp4");
    stubCommand("message_image", () => "asset://poster.jpg");
  });

  it.each(["reducedMotion", "eco", "bgIdle"] as const)(
    "stops GIF autoplay when %s becomes active and keeps manual open available",
    async (flag) => {
      const onopen = vi.fn();
      const view = render(MessageImage, {
        props: { message: makeMessage(801, { kind: "gif", playable: true }), onopen },
      });
      fireIO("100px", true);
      await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());

      document.documentElement.dataset[flag] = "true";
      notifyMotionPolicyChange();
      await settle();

      expect(view.container.querySelector("video")).toBeNull();
      expect(view.container.querySelector(".play")).not.toBeNull();

      // Manual click still opens the GIF.
      view.container.querySelector<HTMLButtonElement>("button.image")!.click();
      expect(onopen).toHaveBeenCalledTimes(1);

      // Clearing restriction resumes autoplay cleanly.
      document.documentElement.dataset[flag] = "false";
      notifyMotionPolicyChange();
      await settle();
      fireIO("100px", true);
      await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    },
  );

  it("blocks video-sticker autoplay under reduced motion but lets the user click to play manually", async () => {
    document.documentElement.dataset.reducedMotion = "true";
    notifyMotionPolicyChange();

    const view = render(MessageImage, {
      props: { message: makeMessage(802, { kind: "sticker", playable: true }) },
    });
    fireIO("100px", true);
    await settle();

    expect(view.container.querySelector("video")).toBeNull();
    expect(view.container.querySelector(".play")).not.toBeNull();

    // Clicking the sticker toggles manual inline playback on demand.
    const btn = view.container.querySelector<HTMLButtonElement>("button.image")!;
    expect(btn.disabled).toBe(false);
    btn.click();
    await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());

    // Clicking again stops manual playback.
    btn.click();
    await settle();
    expect(view.container.querySelector("video")).toBeNull();
  });
});
