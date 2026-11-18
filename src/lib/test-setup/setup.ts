import { afterEach, beforeEach, vi } from "vitest";
import { runTestCleanup } from "./cleanup";
import { resetTauriMock } from "./tauri";

// happy-dom is missing a few browser APIs the chat touches. Stubs are
// deliberately inert: tests assert IPC/lifecycle behaviour, not layout.
class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubIntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds: number[] = [];
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): [] {
    return [];
  }
}

class StubAudioContext {
  sampleRate = 48_000;
  state = "running";
  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }
  createAnalyser() {
    return {
      fftSize: 2048,
      frequencyBinCount: 1024,
      connect: () => {},
      disconnect: () => {},
      getByteTimeDomainData: () => {},
    };
  }
  createMediaStreamDestination() {
    return { stream: new MediaStream() };
  }
  async close(): Promise<void> {}
  async resume(): Promise<void> {}
}

class StubMediaRecorder {
  static isTypeSupported(): boolean {
    return true;
  }
  state = "inactive";
  ondataavailable: ((event: unknown) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(
    public stream: unknown,
    public options?: unknown,
  ) {}
  start(): void {
    this.state = "recording";
  }
  stop(): void {
    this.state = "inactive";
    this.onstop?.();
  }
  pause(): void {}
  resume(): void {}
}

let nextAccount = 0;

function installGlobals(): void {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  }
  if (typeof globalThis.IntersectionObserver === "undefined") {
    globalThis.IntersectionObserver =
      StubIntersectionObserver as unknown as typeof IntersectionObserver;
  }
  if (typeof globalThis.requestAnimationFrame === "undefined") {
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16)) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((handle: number) =>
      clearTimeout(handle)) as typeof cancelAnimationFrame;
  }
  if (typeof globalThis.AudioContext === "undefined") {
    globalThis.AudioContext = StubAudioContext as unknown as typeof AudioContext;
  }
  if (typeof globalThis.MediaRecorder === "undefined") {
    globalThis.MediaRecorder = StubMediaRecorder as unknown as typeof MediaRecorder;
  }
  if (typeof MediaStreamTrack !== "undefined" && !MediaStreamTrack.prototype.stop) {
    MediaStreamTrack.prototype.stop = function stop(): void {};
  }
  // happy-dom does not implement layout scrolling; Chat/revealMessage call it.
  Element.prototype.scrollIntoView = function scrollIntoView(): void {};
  if (!navigator.mediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => new MediaStream(),
      },
    });
  }
  if (!navigator.clipboard) {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {},
        write: async () => {},
      },
    });
  }
}

installGlobals();

beforeEach(async () => {
  resetTauriMock();
  document.body.innerHTML = "";
  // A fresh epoch for every test: activateAccount ignores the current slot,
  // so switching to a unique one guarantees in-flight jobs die. Imported at
  // runtime so `@tauri-apps/api/core` is already replaced by the test mock.
  nextAccount += 1;
  const { activateAccount } = await import("../ipc");
  activateAccount(`test-setup-${nextAccount}`);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  if (typeof document.hasFocus === "function") {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  } else {
    Object.defineProperty(document, "hasFocus", {
      configurable: true,
      value: () => true,
    });
  }
  URL.createObjectURL = vi.fn(() => "blob:mock-url");
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  runTestCleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.useRealTimers();
});