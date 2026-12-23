import { cleanup } from "@testing-library/svelte";
import { afterEach, beforeEach, vi } from "vitest";
import { closeMenu } from "../menu.svelte";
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

/** Mirrors the real MediaRecorder state machine: requestData/stop on an
 * inactive recorder throw InvalidStateError instead of silently no-opping,
 * so lifecycle races (a second stop after the first) surface in tests. */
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
    if (this.state !== "inactive") {
      throw new DOMException("The recorder is not inactive", "InvalidStateError");
    }
    this.state = "recording";
  }
  stop(): void {
    if (this.state === "inactive") {
      throw new DOMException("The recorder is inactive", "InvalidStateError");
    }
    this.state = "inactive";
    this.onstop?.();
  }
  requestData(): void {
    if (this.state === "inactive") {
      throw new DOMException("The recorder is inactive", "InvalidStateError");
    }
  }
  pause(): void {
    if (this.state !== "recording") {
      throw new DOMException("The recorder is not recording", "InvalidStateError");
    }
    this.state = "paused";
  }
  resume(): void {
    if (this.state !== "paused") {
      throw new DOMException("The recorder is not paused", "InvalidStateError");
    }
    this.state = "recording";
  }
}

let nextAccount = 0;
/** Per-test sequence so every created blob URL is distinct: a leak (a URL
 * created but never revoked) can be told apart from a correct revoke. */
let blobSeq = 0;

function installGlobals(): void {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  }
  if (typeof globalThis.IntersectionObserver === "undefined") {
    globalThis.IntersectionObserver =
      StubIntersectionObserver as unknown as typeof IntersectionObserver;
  }
  if (typeof globalThis.requestAnimationFrame === "undefined") {
    // `unknown` first: under node typings setTimeout returns a Timeout object,
    // not the number the DOM handle type expects.
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16)) as unknown as typeof requestAnimationFrame;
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
  closeMenu();
  resetTauriMock();
  document.body.innerHTML = "";
  // A fresh epoch for every test: activateAccount ignores the current slot,
  // so switching to a unique one guarantees in-flight jobs die. Imported at
  // runtime so `@tauri-apps/api/core` is already replaced by the test mock.
  nextAccount += 1;
  const { activateAccount } = await import("../ipc");
  activateAccount(`test-setup-${nextAccount}`);
  const [{ downloadRegistry }, { syncedLyricsStore }] = await Promise.all([
    import("../downloadRegistry.svelte"),
    import("../syncedLyrics"),
  ]);
  downloadRegistry.clearAll();
  syncedLyricsStore.clear();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  // The viewport module caches page visibility in a module singleton. A test
  // that hides the page leaves that cache false for every later test unless a
  // visibilitychange is dispatched after the getter is reset (order-dependence
  // trap). Harmless when the module has not been imported: it initialises from
  // the getter and starts visible anyway.
  document.dispatchEvent(new Event("visibilitychange"));
  if (typeof document.hasFocus === "function") {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  } else {
    Object.defineProperty(document, "hasFocus", {
      configurable: true,
      value: () => true,
    });
  }
  blobSeq = 0;
  URL.createObjectURL = vi.fn(() => `blob:mock-${(blobSeq += 1)}`);
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  closeMenu();
  runTestCleanup();
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
});