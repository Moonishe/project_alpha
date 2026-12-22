import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("./test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync } from "svelte";
import VoiceRecorder from "./VoiceRecorder.svelte";
import { settle } from "./test-setup/chat";

/**
 * A MediaRecorder that behaves like the real one where it matters: chunks
 * arrive via ondataavailable, onstop fires ASYNCHRONOUSLY after stop(), and
 * requestData/stop on an inactive recorder throw InvalidStateError — so a
 * second stop racing the first one fails loudly instead of passing silently.
 */
class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  /** How long the real recorder's stop event lags behind stop(); the race
   * test widens it so the 10-minute tick lands inside the window. */
  static onstopDelay = 0;
  static isTypeSupported(): boolean {
    return true;
  }
  state = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(
    public stream: unknown,
    public options?: unknown,
  ) {
    FakeMediaRecorder.instances.push(this);
  }
  start(): void {
    if (this.state !== "inactive") {
      throw new DOMException("The recorder is not inactive", "InvalidStateError");
    }
    this.state = "recording";
    this.ondataavailable?.({ data: new Blob(["head"]) });
  }
  pause(): void {
    if (this.state !== "recording") throw new DOMException("The recorder is not recording", "InvalidStateError");
    this.state = "paused";
  }
  resume(): void {
    if (this.state !== "paused") throw new DOMException("The recorder is not paused", "InvalidStateError");
    this.state = "recording";
  }
  requestData(): void {
    if (this.state === "inactive") {
      throw new DOMException("The recorder is inactive", "InvalidStateError");
    }
    this.ondataavailable?.({ data: new Blob(["tail"]) });
  }
  stop(): void {
    if (this.state === "inactive") {
      throw new DOMException("The recorder is inactive", "InvalidStateError");
    }
    this.state = "inactive";
    setTimeout(() => this.onstop?.(), FakeMediaRecorder.onstopDelay);
  }
}

const trackStop = vi.fn();
/** The single mic track of the fake stream; tests fire its onended. */
let micTrack: { stop: () => void; onended: (() => void) | null };

/** Queued animation-frame callbacks, so a test can run one pulse round. */
const rafCallbacks: FrameRequestCallback[] = [];
function stubRafQueue(): void {
  rafCallbacks.length = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    rafCallbacks.push(callback);
    return rafCallbacks.length;
  });
}
function runPulseRound(): void {
  const pending = rafCallbacks.splice(0);
  for (const callback of pending) callback(0);
  flushSync();
}

function mountRecorder() {
  FakeMediaRecorder.instances = [];
  const onsend = vi.fn<(blob: Blob) => void>();
  const oncancel = vi.fn<() => void>();
  const view = render(VoiceRecorder, { props: { onsend, oncancel } });
  return { view, onsend, oncancel };
}

function sendButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Отправить" }) as HTMLButtonElement;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeMediaRecorder.onstopDelay = 0;
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  // The pulse loop is irrelevant here; a no-op keeps 600 s of fake time cheap.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  micTrack = { stop: trackStop, onended: null };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getTracks: () => [micTrack] }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  trackStop.mockClear();
});

describe("VoiceRecorder 10-minute auto-stop", () => {
  it("pauses and resumes capture without counting paused time", async () => {
    const { view } = mountRecorder();
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    await fireEvent.click(screen.getByRole("button", { name: "Приостановить запись" }));
    expect(FakeMediaRecorder.instances[0].state).toBe("paused");
    expect(view.container.querySelector('.mic[data-state="paused"]')?.getAttribute("aria-label")).toBe("Запись приостановлена");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(document.querySelector(".time")?.textContent).toBe("0:02");

    await fireEvent.click(screen.getByRole("button", { name: "Продолжить запись" }));
    expect(FakeMediaRecorder.instances[0].state).toBe("recording");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(document.querySelector(".time")?.textContent).toBe("0:03");
  });

  it("stops at 600000 ms into a ready state whose Отправить still sends the chunks", async () => {
    const { view, onsend } = mountRecorder();
    await settle();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(view.container.querySelector('.mic[data-state="recording"] svg')).not.toBeNull();
    expect(sendButton().querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Отмена" }).querySelector("svg")).not.toBeNull();

    await vi.advanceTimersByTimeAsync(600_000);
    // The real onstop arrives asynchronously after the limit tick; give the
    // queued callback one more millisecond to land.
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    // The limit stopped the recording by itself: ready, not disposed.
    expect(view.container.querySelector('.mic[data-state="ready"] svg')).not.toBeNull();
    expect(document.querySelector(".time")?.textContent).toBe("10:00");
    expect(document.querySelector(".dot")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(onsend).not.toHaveBeenCalled();

    await fireEvent.click(sendButton());

    expect(onsend).toHaveBeenCalledTimes(1);
    const blob = onsend.mock.calls[0][0];
    // The whole recording, in order: the start chunk plus the requestData
    // flush. A dropped or duplicated chunk changes both size and content.
    expect(blob.size).toBe(8);
    expect(await blob.text()).toBe("headtail");
    // The microphone was released by the auto-stop, not held hostage.
    expect(trackStop).toHaveBeenCalled();
  });

  it("sends once when the limit tick lands between submit and the pending onstop", async () => {
    // The real stop event lags behind stop(); widen the lag so the 600 s
    // interval tick fires while the recorder is already inactive but the
    // panel still thinks it is recording.
    FakeMediaRecorder.onstopDelay = 10;
    const { onsend } = mountRecorder();
    await settle();

    await vi.advanceTimersByTimeAsync(599_995);
    await fireEvent.click(sendButton());
    // The tick at 600_000 must not call requestData/stop a second time
    // (InvalidStateError on the inactive recorder); onstop lands at 600_005.
    await vi.advanceTimersByTimeAsync(10);
    await settle();

    expect(onsend).toHaveBeenCalledTimes(1);
    expect(await onsend.mock.calls[0][0].text()).toBe("headtail");
    expect(trackStop).toHaveBeenCalled();
  });

  it("does not send when the panel unmounts before the pending onstop fires", async () => {
    const { view, onsend } = mountRecorder();
    await settle();

    // «Отправить» while recording: stop first, hand over the blob in onstop.
    await fireEvent.click(sendButton());
    view.unmount();
    await vi.advanceTimersByTimeAsync(10);
    await settle();

    expect(onsend).not.toHaveBeenCalled();
  });
});

describe("VoiceRecorder device failures", () => {
  it("always releases the microphone when the browser rejects stop()", async () => {
    const { onsend } = mountRecorder();
    await settle();
    const recorder = FakeMediaRecorder.instances[0];
    vi.spyOn(recorder, "stop").mockImplementation(() => { throw new DOMException("Device failed"); });
    await fireEvent.click(sendButton());
    await settle();
    expect(trackStop).toHaveBeenCalledOnce();
    expect(micTrack.onended).toBeNull();
    expect(recorder.onerror).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("Запись голосового прервана.");
    expect(onsend).not.toHaveBeenCalled();
  });

  it("does not hand an empty recording to the send pipeline", async () => {
    const start = vi.spyOn(FakeMediaRecorder.prototype, "start").mockImplementation(function (this: FakeMediaRecorder) {
      this.state = "recording";
    });
    const request = vi.spyOn(FakeMediaRecorder.prototype, "requestData").mockImplementation(() => {});
    try {
      const { onsend } = mountRecorder();
      await settle();
      await fireEvent.click(sendButton());
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(onsend).not.toHaveBeenCalled();
      expect(trackStop).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert").textContent).toContain("Запись пуста");
    } finally {
      start.mockRestore();
      request.mockRestore();
    }
  });

  it("cancels a pending send synchronously before the parent unmounts", async () => {
    FakeMediaRecorder.onstopDelay = 20;
    const { onsend, oncancel } = mountRecorder();
    await settle();
    await fireEvent.click(sendButton());
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    await vi.advanceTimersByTimeAsync(30);
    expect(oncancel).toHaveBeenCalledOnce();
    expect(onsend).not.toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalledOnce();
  });

  it("stops into the ready-to-send state when the microphone track ends", async () => {
    const { onsend } = mountRecorder();
    await settle();
    expect(micTrack.onended).toBeTypeOf("function");

    // The mic was unplugged / revoked: everything recorded so far must stay
    // sendable instead of the panel pulsing forever against a dead track.
    micTrack.onended!();
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    expect(document.querySelector(".dot")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    await fireEvent.click(sendButton());
    expect(onsend).toHaveBeenCalledTimes(1);
    expect(await onsend.mock.calls[0][0].text()).toBe("headtail");
    expect(trackStop).toHaveBeenCalled();
  });

  it("surfaces a fatal error and releases the mic when the recorder errors", async () => {
    mountRecorder();
    await settle();
    const recorder = FakeMediaRecorder.instances[0];
    expect(recorder.onerror).toBeTypeOf("function");

    recorder.onerror!(new Event("error"));
    await settle();

    expect(screen.getByRole("alert").textContent).toBe("Запись голосового прервана.");
    expect(document.querySelector(".dot")).toBeNull();
    expect(trackStop).toHaveBeenCalled();
  });
});

describe("VoiceRecorder reduced motion", () => {
  it("skips the decorative sine floor for saturated bars and restores it on quiet input", async () => {
    stubRafQueue();
    let sample = 0;
    const analyser = vi.spyOn(AudioContext.prototype, "createAnalyser").mockReturnValue({
      fftSize: 256,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(sample),
      disconnect: () => {},
    } as unknown as AnalyserNode);
    mountRecorder();
    await settle();
    const bars = [...document.querySelectorAll<HTMLElement>(".wave-bar")];
    const sine = vi.spyOn(Math, "sin");
    try {
      runPulseRound();
      expect(bars).toHaveLength(28);
      expect(bars.every((bar) => bar.style.transform === "scaleY(1.000)")).toBe(true);
      expect(sine).not.toHaveBeenCalled();
      sample = 128;
      await vi.advanceTimersByTimeAsync(50);
      runPulseRound();
      expect(sine).toHaveBeenCalledTimes(28);
      expect(bars.every((bar) => bar.style.transform !== "scaleY(1.000)")).toBe(true);
    } finally {
      sine.mockRestore();
      analyser.mockRestore();
    }
  });

  it("pulses the mic with the live level by default", async () => {
    stubRafQueue();
    mountRecorder();
    await settle();

    // The analyser stub leaves the time-domain array zero-filled: RMS of
    // samples centered at 128 is 128, so level = min(1, 128/64) = 1 and the
    // icon scales by 1 + 1*0.45.
    runPulseRound();
    expect(document.querySelector<HTMLElement>(".mic")!.style.getPropertyValue("--mic-scale")).toBe("1.24");
  });

  it("keeps the mic still when reduced motion is preferred", async () => {
    stubRafQueue();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    mountRecorder();
    await settle();

    // The inline transform bypasses CSS transition guards, so the pulse loop
    // itself must not run: no frame scheduled, icon at its resting scale.
    runPulseRound();
    expect(rafCallbacks).toHaveLength(0);
    expect(document.querySelector<HTMLElement>(".mic")!.style.getPropertyValue("--mic-scale")).toBe("1");
  });
});
