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

import * as ipc from "../ipc";
import { floatingRound } from "../floatingRoundController.svelte";
import RoundVideo from "../RoundVideo.svelte";
import { tick } from "svelte";
import { roundPlayback, roundSessionId } from "../roundPlayback.svelte";
import { settings } from "../settings.svelte";
import * as viewport from "../viewport.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";

function observeVisibleRound() {
  return vi.spyOn(viewport, "observeInViewport").mockImplementation((_, _margin, cb) => {
    cb({ isIntersecting: true } as IntersectionObserverEntry);
    return () => {};
  });
}

describe("RoundVideo floating PiP handoff", () => {
  it("preserves the session for redundant progress and metadata events", () => {
    const { generation } = roundPlayback.activateInline("1", 77, 51, 3, 1, true);
    const meta = { src: "asset://test.mp4", duration: 20, muted: false, playbackRate: 1 };
    roundPlayback.updateMeta(generation, meta);
    const initial = roundPlayback.session;
    for (let i = 0; i < 20; i++) {
      expect(roundPlayback.updateProgress(generation, 3, 1, true, false)).toBe(true);
      expect(roundPlayback.updateMeta(generation, meta)).toBe(true);
    }
    roundPlayback.updateProgress(generation, NaN, 2);
    roundPlayback.updateMeta(generation, { duration: -1, playbackRate: 0 });
    expect(roundPlayback.session).toBe(initial);
    roundPlayback.updateProgress(generation, 4);
    expect(roundPlayback.session).not.toBe(initial);
    expect(initial?.position).toBe(3);
    expect(roundPlayback.session?.position).toBe(4);
  });

  beforeEach(() => {
    listeners.clear();
    ipc.forgetMediaUrls();
    floatingRound.resetForTests();
    roundPlayback.clearSession();
    stubCommand("message_file", () => "asset://round.mp4");
  });

  afterEach(() => {
    cleanup();
    floatingRound.resetForTests();
    roundPlayback.clearSession();
    listeners.clear();
  });

  it("defers hidden round posters and drops distant ones even with a pending download", async () => {
    const callbacks = new Map<string, (entry: IntersectionObserverEntry) => void>();
    const observe = vi.spyOn(viewport, "observeInViewport").mockImplementation((_, margin, cb) => {
      callbacks.set(margin, cb);
      return () => callbacks.delete(margin);
    });
    const fire = (margin: string, isIntersecting: boolean) =>
      callbacks.get(margin)!({ isIntersecting } as IntersectionObserverEntry);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    const pending = deferredInvoke<string>("message_image");
    try {
      const message = makeMessage(49, { kind: "round", playable: true });
      const { container } = render(RoundVideo, { props: { message, slot: "1" } });
      fire("400px", true);
      await tick();
      expect.soft(callsOf("message_image")).toHaveLength(0);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      expect(callsOf("message_image")).toHaveLength(1);
      fire("600px", false);
      pending.resolve("asset://poster.jpg");
      for (let i = 0; i < 5; i++) await tick();
      expect.soft(container.querySelector("img")).toBeNull();
      fire("400px", true);
      await vi.waitFor(() => expect(container.querySelector("img")).not.toBeNull());
      fire("600px", false);
      await tick();
      expect(container.querySelector("img")).toBeNull();
      expect(callsOf("message_image")).toHaveLength(1);
    } finally {
      observe.mockRestore();
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });

  it("rejects invalidated posters, waits for visibility to retry and unsubscribes on unmount", async () => {
    const observe = observeVisibleRound();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const subscribe = ipc.subscribeMediaInvalidation;
    const request = vi.spyOn(ipc, "messageImageUrl");
    const stopped = vi.fn();
    const listener = vi.spyOn(ipc, "subscribeMediaInvalidation").mockImplementation((cb) => {
      const stop = subscribe(cb);
      return () => { stop(); stopped(); };
    });
    const old = deferredInvoke<string>("message_image");
    stubCommand("message_image", () => "asset://fresh.jpg");
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      const message = makeMessage(48, { kind: "round", playable: true });
      const { container, unmount } = render(RoundVideo, { props: { message, slot: "1" } });
      await tick();
      expect(callsOf("message_image")).toHaveLength(1);
      ipc.forgetMediaUrls("2");
      await tick();
      expect(request).toHaveBeenCalledOnce();
      ipc.forgetMediaUrls("1");
      await vi.waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toBe("asset://fresh.jpg"));
      old.resolve("asset://stale.jpg");
      for (let i = 0; i < 5; i++) await tick();
      expect(container.querySelector("img")?.getAttribute("src")).toBe("asset://fresh.jpg");
      const loaded = container.querySelector("img");
      ipc.forgetMediaUrls("2");
      await tick();
      expect(request).toHaveBeenCalledTimes(2);
      expect(container.querySelector("img")).toBe(loaded);

      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      ipc.forgetMediaUrls();
      await tick();
      expect(container.querySelector("img")).toBeNull();
      expect(callsOf("message_image")).toHaveLength(2);
      const late = deferredInvoke<string>("message_image");
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      expect(callsOf("message_image")).toHaveLength(3);
      await unmount();
      expect(stopped).toHaveBeenCalledOnce();
      late.resolve("asset://late.jpg");
      ipc.forgetMediaUrls("1");
      for (let i = 0; i < 5; i++) await tick();
      expect(container.querySelector("img")).toBeNull();
      expect(callsOf("message_image")).toHaveLength(3);
    } finally {
      listener.mockRestore();
      request.mockRestore();
      observe.mockRestore();
      visibility.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
    }
  });

  it("refreshes the poster without replacing or pausing the inline video", async () => {
    const observe = observeVisibleRound();
    stubCommand("message_image", () => "asset://before.jpg");
    try {
      const message = makeMessage(47, { kind: "round", playable: true });
      const { container, getByLabelText } = render(RoundVideo, { props: { message, slot: "1", active: true } });
      await vi.waitFor(() => expect(container.querySelector("img")).not.toBeNull());
      getByLabelText("Воспроизвести").click();
      await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
      const video = container.querySelector("video")!;
      Object.defineProperty(video, "paused", { value: false });
      video.dispatchEvent(new Event("play"));
      video.currentTime = 7;
      const pause = vi.spyOn(video, "pause");
      stubCommand("message_image", () => "asset://after.jpg");
      ipc.forgetMediaUrls("1");
      await vi.waitFor(() => expect(video.getAttribute("poster")).toBe("asset://after.jpg"));
      expect(container.querySelector("video")).toBe(video);
      expect(video.currentTime).toBe(7);
      expect(pause).not.toHaveBeenCalled();
      expect(callsOf("message_file")).toHaveLength(1);
    } finally {
      observe.mockRestore();
    }
  });

  it("keeps the inline host registered across progress ticks and unrelated row updates", async () => {
    const register = vi.spyOn(floatingRound, "registerInlineHost");
    try {
      const message = makeMessage(50, { peerId: 77, kind: "round", playable: true });
      const view = render(RoundVideo, { props: { message, slot: "1" } });
      const session = roundPlayback.activateInline("1", 77, 51);
      for (let i = 0; i < 20; i++) {
        roundPlayback.updateProgress(session.generation, i);
        await tick();
      }
      await view.rerender({ message: { ...message, senderName: "Bob" }, slot: "1" });
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0][0].getTitle()).toBe("Bob");
      await view.rerender({ message, slot: "2" });
      expect(register).toHaveBeenCalledTimes(2);
    } finally {
      register.mockRestore();
    }
  });

  it.each(["before", "after"])("cancels an inline round minimized %s download when floating is disabled", async (when) => {
    const previous = settings.floatingRoundVideo;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const pending = when === "before" ? deferredInvoke<string>("message_file") : null;
    const onplaying = vi.fn();
    try {
      settings.floatingRoundVideo = false;
      const { container, getByLabelText } = render(RoundVideo, { props: {
        message: makeMessage(51, { kind: "round", playable: true }), slot: "1", active: true, onplaying,
      } });
      getByLabelText("Воспроизвести").click();
      for (let n = 0; n < 4; n++) await tick();
      const video = container.querySelector("video");
      expect(!!video).toBe(!pending);
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      if (video) {
        Object.defineProperty(video, "paused", { value: false });
        video.dispatchEvent(new Event("play"));
        video.dispatchEvent(new Event("playing"));
        expect.soft(onplaying).not.toHaveBeenCalled();
      }
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await tick();
      pending?.resolve("asset://late.mp4");
      for (let n = 0; n < 4; n++) await tick();
      if (pending) expect.soft(container.querySelector("video")).toBeNull();
      if (video) {
        const play = vi.spyOn(video, "play").mockResolvedValue();
        video.dispatchEvent(new Event("loadedmetadata"));
        expect.soft(play).not.toHaveBeenCalled();
      }
    } finally {
      visibility.mockRestore();
      focus.mockRestore();
      document.dispatchEvent(new Event("visibilitychange"));
      settings.floatingRoundVideo = previous;
    }
  });

  it("does not clear a new slot's inline session when an empty-window close finishes", async () => {
    let resolve!: () => void;
    stubCommand("round_window_close", () => new Promise<void>((done) => { resolve = done; }));
    const closing = floatingRound.closeFloatingSession("switch");
    const next = roundPlayback.activateInline("2", 77, 501);
    resolve();
    await closing;
    expect(roundPlayback.session?.generation).toBe(next.generation);
  });

  it("coalesces concurrent closes so an old completion cannot release a new slot's media", async () => {
    settings.floatingRoundVideo = true;
    const pending: Array<() => void> = [];
    stubCommand("round_window_close", () => new Promise<void>((resolve) => pending.push(resolve)));
    const open = (slot: string, release: () => void) => floatingRound.initiateFloatingHandoff({
      slot, peerId: 77, messageId: 501, src: "asset://round.mp4", title: "Video",
      duration: 20, position: 2, volume: 1, muted: false, playbackRate: 1,
      fileHandle: { promise: Promise.resolve("asset://round.mp4"), release },
    });
    const oldRelease = vi.fn();
    const newRelease = vi.fn();
    expect(await open("1", oldRelease)).toBe(true);
    const first = floatingRound.closeFloatingSession("switch");
    const second = floatingRound.closeFloatingSession("close");
    expect.soft(pending).toHaveLength(1);
    pending[0]();
    await first;
    expect(oldRelease).toHaveBeenCalledTimes(1);
    expect(await open("2", newRelease)).toBe(true);
    pending[1]?.();
    await second;
    expect(roundPlayback.session?.slot).toBe("2");
    expect(newRelease).not.toHaveBeenCalled();
    const closeNew = floatingRound.closeFloatingSession("close");
    pending.at(-1)!();
    await closeNew;
    expect(newRelease).toHaveBeenCalledTimes(1);
  });

  it("drops an in-flight live download on deletion and retries from the preserved copy", async () => {
    const message = makeMessage(505, { peerId: 77, kind: "round", playable: true });
    const pending = deferredInvoke<string>("message_file");
    stubCommand("deleted_media_path", "C:/fake/kept505.mp4");
    const { container, rerender } = render(RoundVideo, { props: { slot: "1", active: true, message } });
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(callsOf("message_file")).toHaveLength(1));
    await rerender({ message: { ...message, deleted: true, mediaPath: "kept505.mp4" } });
    expect.soft(callsOf("cancel_download")).toHaveLength(1);
    pending.resolve("C:/fake/stale505.mp4");
    await pending.promise;
    await tick();
    expect.soft(container.querySelector("video")).toBeNull();
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(container.querySelector("video")?.src).toContain("kept505.mp4"));
    expect(callsOf("message_file")).toHaveLength(1);
  });

  it("keeps the round playing when a pause queued before manual resume arrives late", async () => {
    const message = makeMessage(506, { peerId: 77, kind: "round", playable: true });
    const { container, getByLabelText } = render(RoundVideo, { props: { slot: "1", active: true, message } });
    getByLabelText("Воспроизвести").click();
    await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    let paused = false;
    Object.defineProperty(video, "paused", { get: () => paused });
    video.dispatchEvent(new Event("play"));
    await tick();
    expect(getByLabelText("Пауза")).toBeTruthy();
    video.dispatchEvent(new Event("pause"));
    await tick();
    expect.soft(roundPlayback.session?.playing).toBe(true);
    expect.soft(container.querySelector(".center")?.getAttribute("aria-label")).toBe("Пауза");
    paused = true;
    video.dispatchEvent(new Event("pause"));
    await tick();
    expect(roundPlayback.session?.playing).toBe(false);
    expect(getByLabelText("Воспроизвести")).toBeTruthy();
  });

  it("does not let the previous row's delayed play steal the current player", async () => {
    const message = makeMessage(506, { peerId: 77, kind: "round", playable: true });
    const { container, rerender } = render(RoundVideo, { props: { slot: "1", active: true, message } });
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const previous = container.querySelector("video")!;
    await rerender({ active: false });
    const current = roundPlayback.activateInline("1", 77, 507, 3, 1, true);
    previous.dispatchEvent(new Event("play"));
    await tick();
    expect(roundPlayback.session?.generation).toBe(current.generation);
    expect(roundPlayback.session?.messageId).toBe(507);
  });

  it.each(["external", "native"])("ignores a stale playing event after a pause (%s)", async (mode) => {
    const onplaying = vi.fn();
    const message = makeMessage(509, { peerId: 77, kind: "round", playable: true });
    const { container } = render(RoundVideo, { props: { slot: "1", active: true, message, onplaying } });
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    // The controller can revoke playback before the element finishes pausing.
    let paused = false;
    Object.defineProperty(video, "paused", { get: () => paused });
    video.dispatchEvent(new Event("play"));
    if (mode === "external") roundPlayback.stopForExternalAudio();
    else {
      paused = true;
      video.dispatchEvent(new Event("pause"));
      paused = false; // Simulate a stale event before the next accepted play.
    }
    video.dispatchEvent(new Event("playing"));
    expect(onplaying).not.toHaveBeenCalled();
    video.dispatchEvent(new Event("play"));
    video.dispatchEvent(new Event("playing"));
    expect(onplaying).toHaveBeenCalledOnce();
  });

  it("ignores play queued before a user pause even if pause has not been dispatched", async () => {
    const message = makeMessage(510, { peerId: 77, kind: "round", playable: true });
    const { container } = render(RoundVideo, { props: { slot: "1", active: true, message } });
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    expect(video.paused).toBe(true);
    video.dispatchEvent(new Event("play"));
    expect(roundPlayback.session?.playing).not.toBe(true);
  });

  it("clears a failed inline session and ignores a late timeupdate after external pause", async () => {
    const message = makeMessage(508, { peerId: 77, kind: "round", playable: true });
    const { container } = render(RoundVideo, { props: { slot: "1", active: true, message } });
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    Object.defineProperty(video, "paused", { value: false });
    video.dispatchEvent(new Event("play"));
    expect(roundPlayback.session?.playing).toBe(true);
    roundPlayback.stopForExternalAudio();
    video.dispatchEvent(new Event("timeupdate"));
    expect.soft(roundPlayback.session?.playing).toBe(false);
    video.dispatchEvent(new Event("error"));
    await tick();
    expect(roundPlayback.session).toBeNull();
    expect(container.querySelector("video")).toBeNull();
    container.querySelector<HTMLButtonElement>(".center")!.click();
    await vi.waitFor(() => expect(callsOf("message_file")).toHaveLength(2));
  });

  it("reports real floating playback only to its live row and discards commands for the inline owner", async () => {
    const onplaying = vi.fn();
    render(RoundVideo, {
      props: {
        slot: "1", active: true, onplaying,
        message: makeMessage(504, { peerId: 77, kind: "round", playable: true }),
      },
    });
    await vi.waitFor(() => expect(listeners.get("round:command")?.size).toBe(1));
    const notify = (sessionId: string, slot = "1") => {
      for (const cb of listeners.get("round:command") ?? []) {
        cb({ payload: { command: "play", value: 7, sessionId, slot } });
      }
    };
    const inline = roundPlayback.activateInline("1", 77, 504, 3, 1, false);
    notify(roundSessionId(inline));
    expect.soft(roundPlayback.session?.playing).toBe(false);
    const floating = roundPlayback.handoffToFloating(120, inline.generation)!;
    roundPlayback.confirmHandoff(floating.generation);
    await tick();
    notify(roundSessionId(inline));
    notify(roundSessionId(floating), "2");
    expect(onplaying).not.toHaveBeenCalled();
    notify(roundSessionId(floating));
    expect(onplaying).toHaveBeenCalledTimes(1);
    const back = roundPlayback.handoffToInline(floating.generation)!;
    roundPlayback.confirmHandoff(back.generation);
    notify(roundSessionId(floating));
    expect(onplaying).toHaveBeenCalledTimes(1);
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
    expect(payload.session.volume).toBe(1);

    const floating = roundPlayback.session!;
    roundPlayback.confirmHandoff(floating.generation);
    await tick();
    for (const command of ["pause", "play"]) {
      for (const cb of listeners.get("round:command") ?? []) {
        cb({ payload: { command, value: 4, slot: "1", sessionId: roundSessionId(floating) } });
      }
      await tick();
      expect(roundPlayback.session?.playing).toBe(command === "play");
    }
    // A delayed echo of the pause must never stop the new playback.
    expect(callsOf("round_window_update")).toHaveLength(1);
    roundPlayback.updateProgress(floating.generation, 5, 1, false);
    await tick();
    expect(callsOf("round_window_update")).toHaveLength(2);
  });

  it("keeps floating playback alive across RoundVideo unmount, syncs volume, and navigates back on return", async () => {
    settings.floatingRoundVideo = true;
    settings.floatingRoundScale = 130;
    const navigated: Array<{ slot: string; peerId: number; messageId: number }> = [];
    const unmountGlobal = floatingRound.mountGlobal({
      onNavigateToMessage: (slot, peerId, messageId) => {
        navigated.push({ slot, peerId, messageId });
      },
    });
    try {
      const msg = makeMessage(602, {
        peerId: 88,
        senderId: 88,
        senderName: "Bob",
        kind: "round",
        playable: true,
        duration: 20,
      });
      const firstMount = render(RoundVideo, {
        props: { slot: "1", active: true, message: msg },
      });
      const ok = await floatingRound.initiateFloatingHandoff({
        slot: "1",
        peerId: 88,
        messageId: 602,
        src: "asset://round602.mp4",
        title: "Bob",
        duration: 20,
        position: 4.2,
        volume: 0.75,
        muted: false,
        playbackRate: 1.25,
        fileHandle: null,
      });
      expect(ok).toBe(true);
      expect(roundPlayback.session?.owner).toBe("floating");
      expect(roundPlayback.session?.volume).toBe(0.75);

      // Simulate switching to another chat: RoundVideo unmounts cleanly without closing PiP.
      firstMount.unmount();
      expect(roundPlayback.session?.owner).toBe("floating");
      expect(callsOf("round_window_close")).toHaveLength(0);

      await vi.waitFor(() => {
        expect(listeners.get("round:command")?.size).toBe(1);
      });

      const sid = roundSessionId(roundPlayback.session!);
      for (const cb of listeners.get("round:command") ?? []) {
        cb({ payload: { command: "volume", value: 0.4, sessionId: sid, slot: "1" } });
      }
      expect(roundPlayback.session?.volume).toBe(0.4);

      // Clicking "Вернуться в чат" while unmounted invokes global navigation callback.
      for (const cb of listeners.get("round:command") ?? []) {
        cb({ payload: { command: "return", value: 7.5, sessionId: sid, slot: "1" } });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(navigated).toEqual([{ slot: "1", peerId: 88, messageId: 602 }]);

      // Re-mounting the destination RoundVideo completes the deferred return inline.
      render(RoundVideo, {
        props: { slot: "1", active: true, message: msg },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(callsOf("round_window_close").length).toBeGreaterThanOrEqual(1);
      expect(roundPlayback.session?.owner).toBe("inline");
      expect(roundPlayback.session?.volume).toBe(0.4);
    } finally {
      unmountGlobal();
    }
  });
});
