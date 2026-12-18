import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const listeners = new Map<string, (ev: { payload: unknown }) => void>();
  return {
    listeners,
    listen: vi.fn(async (event: string, cb: (ev: { payload: unknown }) => void) => {
      listeners.set(event, cb);
      return () => {
        listeners.delete(event);
      };
    }),
  };
});

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/event", () => ({
  listen: hoisted.listen,
}));

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import PluginDlpModal from "../PluginDlpModal.svelte";
import FloatingRoundWindow from "../FloatingRoundWindow.svelte";
import MediaViewer, { type ViewerState } from "../MediaViewer.svelte";
import SendFiles from "../SendFiles.svelte";
import UndoSendBar from "../UndoSendBar.svelte";
import { callsOf, stubCommand } from "../test-setup/tauri";
import { makeMessage } from "../test-setup/fixtures";
import type { PluginDlpPrompt } from "../plugins/dlp";

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  hoisted.listeners.clear();
  hoisted.listen.mockClear();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginDlpModal", () => {
  const samplePrompt: PluginDlpPrompt = {
    id: 1,
    pluginId: "ext-1",
    pluginName: "Helper Plugin",
    action: "sendMessage",
    findings: [{ kind: "phone", label: "Номер телефона", preview: "+79•••67" }],
  };

  it("handles Escape, backdrop deny, once, disable, and restores invoker focus", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Invoker";
    document.body.appendChild(trigger);
    trigger.focus();

    const onresolve = vi.fn();
    const view = render(PluginDlpModal, { props: { prompt: samplePrompt, onresolve } });
    await settle();

    expect(view.container.textContent).toContain("Helper Plugin");
    expect(view.container.textContent).toContain("Номер телефона");

    // Escape resolves "deny" and stops propagation.
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(onresolve).toHaveBeenLastCalledWith("deny");

    // Backdrop click resolves "deny".
    await fireEvent.click(view.container.querySelector(".dlp-backdrop")!);
    expect(onresolve).toHaveBeenCalledTimes(2);
    expect(onresolve).toHaveBeenLastCalledWith("deny");

    // Explicit action buttons resolve "once" and "disable".
    await fireEvent.click(screen.getByRole("button", { name: /^Один раз$/i }));
    expect(onresolve).toHaveBeenLastCalledWith("once");
    await fireEvent.click(screen.getByRole("button", { name: /Отключить плагин/i }));
    expect(onresolve).toHaveBeenLastCalledWith("disable");

    // Unmount restores focus to invoker.
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe("FloatingRoundWindow", () => {
  it("does not retry blocked autoplay after the user closes the window", async () => {
    stubCommand("round_window_command", () => undefined);
    stubCommand("round_window_session", () => ({
      sessionId: "a", slot: "1", peerId: 10, messageId: 42, src: "asset://localhost/round.mp4",
      playing: true, muted: false, positionSec: 0, durationSec: 30, playbackRate: 1,
    }));
    const view = render(FloatingRoundWindow);
    await vi.waitFor(() => expect(view.container.querySelector("video")).not.toBeNull());
    const video = view.container.querySelector("video")!;
    let rejectPlay!: (error: DOMException) => void;
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined)
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectPlay = reject; }));
    video.dispatchEvent(new Event("loadedmetadata"));
    view.container.querySelector<HTMLButtonElement>('button[aria-label="Закрыть"]')!.click();
    rejectPlay(new DOMException("Autoplay blocked", "NotAllowedError"));
    await settle();
    expect(play).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(false);
  });

  it("isolates events, buffers and progress when the floating session changes", async () => {
    stubCommand("round_window_command", () => undefined);
    stubCommand("round_window_session", () => null);
    const view = render(FloatingRoundWindow);
    await vi.waitFor(() => expect(hoisted.listeners.has("round:session")).toBe(true));
    const emit = hoisted.listeners.get("round:session")!;
    const base = {
      peerId: 10, messageId: 42, slot: "1", src: "asset://localhost/round.mp4",
      playing: false, muted: false, positionSec: 0, durationSec: 30, playbackRate: 1,
    };
    emit({ payload: { ...base, sessionId: "a" } });
    await settle();
    const previous = view.container.querySelector("video")!;
    const load = vi.spyOn(previous, "load").mockImplementation(() => {});
    const play = vi.spyOn(previous, "play").mockResolvedValue(undefined);
    emit({ payload: { ...base, sessionId: "b" } });
    // A second IPC update can arrive before the keyed video is mounted.
    emit({ payload: { ...base, sessionId: "b", playing: true, positionSec: 4 } });
    expect.soft(play).not.toHaveBeenCalled();
    expect.soft(previous.currentTime).toBe(0);
    await settle();
    const current = view.container.querySelector("video")!;
    expect(current).not.toBe(previous);
    const playCurrent = vi.spyOn(current, "play").mockResolvedValue(undefined);
    current.dispatchEvent(new Event("loadedmetadata"));
    expect(current.currentTime).toBe(4);
    expect(playCurrent).toHaveBeenCalledTimes(1);
    current.currentTime = 9;
    const count = callsOf("round_window_command").length;
    for (const event of ["timeupdate", "ended", "error"]) previous.dispatchEvent(new Event(event));
    await settle();
    expect.soft(current.currentTime).toBe(9);
    expect.soft(callsOf("round_window_command")).toHaveLength(count);
    expect.soft(view.container.querySelector("video")).toBe(current);
    expect.soft(previous.hasAttribute("src")).toBe(false);
    expect.soft(load).toHaveBeenCalled();
  });

  it("fetches initial session, rejects unsafe src schemes, pauses old video on switch, and emits commands", async () => {
    stubCommand("round_window_command", () => undefined);
    stubCommand("round_window_session", () => ({
      peerId: 10,
      messageId: 1,
      slot: "1",
      src: "javascript:alert(1)",
      title: "Unsafe",
      playing: true,
      muted: false,
      positionSec: 0,
      durationSec: 15,
      playbackRate: 1,
      scale: 100,
    }));

    const view = render(FloatingRoundWindow);
    await vi.waitFor(() => {
      const cmds = callsOf("round_window_command").map(
        (c) => (c.args[0] as { command: { command: string } }).command.command,
      );
      expect(cmds).toContain("ready");
      expect(cmds).toContain("error");
    });

    // Unsafe javascript: URL must NOT render a <video> source.
    expect(view.container.querySelector("video")).toBeNull();

    // Push a safe asset:// session over round:session event.
    const emitSession = hoisted.listeners.get("round:session");
    expect(emitSession).toBeTypeOf("function");
    emitSession!({
      payload: {
        peerId: 10,
        messageId: 2,
        slot: "1",
        src: "asset://localhost/round2.mp4",
        title: "Safe 1",
        playing: true,
        muted: false,
        positionSec: 2,
        durationSec: 30,
        playbackRate: 1,
        scale: 100,
      },
    });
    await settle();

    const videoEl = view.container.querySelector("video") as HTMLVideoElement | null;
    expect(videoEl).not.toBeNull();
    const pauseSpy = vi.spyOn(videoEl!, "pause").mockImplementation(() => {});

    // Switching to another media must pause the previous <video>.
    emitSession!({
      payload: {
        peerId: 10,
        messageId: 3,
        slot: "1",
        src: "asset://localhost/round3.mp4",
        title: "Safe 2",
        playing: false,
        muted: true,
        positionSec: 0,
        durationSec: 20,
        playbackRate: 1,
        scale: 100,
      },
    });
    await settle();
    expect(pauseSpy).toHaveBeenCalled();
  });
});

describe("MediaViewer guards", () => {
  it("sets controlsList=nodownload when canSave=false and ignores stale image errors after switching src", async () => {
    const baseMsg = makeMessage(1, { kind: "video" });
    const videoViewer: ViewerState = {
      video: true,
      src: "asset://localhost/v1.mp4",
      loading: false,
      error: "",
      size: 1024,
      message: baseMsg,
    };
    const v1 = render(MediaViewer, {
      props: { viewer: videoViewer, canSave: false, onclose: vi.fn() },
    });
    await settle();
    const vid = v1.container.querySelector("video");
    expect(vid?.getAttribute("controlslist")).toBe("nodownload");
    v1.unmount();

    // Image viewer: stale error event on detached/old img element does not corrupt new image.
    const imgViewer1: ViewerState = {
      video: false,
      src: "asset://localhost/pic1.jpg",
      loading: false,
      error: "",
      size: 512,
      message: makeMessage(2, { kind: "photo" }),
    };
    const imgView = render(MediaViewer, {
      props: { viewer: imgViewer1, canSave: true, onclose: vi.fn() },
    });
    await settle();
    const imgEl = imgView.container.querySelector("img");
    expect(imgEl).not.toBeNull();

    // Switch to a new photo cleanly, then fire a stale error on the detached old img element.
    await imgView.rerender({
      viewer: {
        ...imgViewer1,
        src: "asset://localhost/pic2.jpg",
        message: makeMessage(3, { kind: "photo" }),
      },
      canSave: true,
      onclose: vi.fn(),
    });
    await settle();
    imgEl!.dispatchEvent(new Event("error"));
    await settle();
    const currentImg = imgView.container.querySelector("img");
    expect(currentImg?.getAttribute("src")).toBe("asset://localhost/pic2.jpg");
    expect(imgView.container.textContent).not.toContain("Не удалось загрузить");
  });
});

describe("SendFiles fast-path busy guard and cleanup", () => {
  it("prevents double-submit during async fast-path send and resets busy state in finally", async () => {
    let resolveSend = () => {};
    const onsend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );
    const docFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    const view = render(SendFiles, {
      props: {
        files: [docFile],
        onsend,
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    const submitBtn = screen.getByRole("button", { name: /^Отправить$/i });
    await fireEvent.click(submitBtn);
    await fireEvent.click(submitBtn);
    expect(onsend).toHaveBeenCalledTimes(1);

    resolveSend();
    await settle();
    // Dialog is no longer stuck busy after promise resolves.
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);

    // Rejection path: fast-path send rejects -> finally must STILL clear busy state.
    let rejectSend = (_err: Error) => {};
    onsend.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    await fireEvent.click(submitBtn);
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true);
    rejectSend(new Error("network failed"));
    await settle();
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
    expect(view.container.textContent).toContain("Не удалось отправить файлы.");
    view.unmount();
  });
});

describe("UndoSendBar", () => {
  it("renders delayed vs revoke labels, handles zero totalMs safely, and invokes callbacks", async () => {
    const onsendnow = vi.fn();
    const oncancel = vi.fn();
    const view = render(UndoSendBar, {
      props: {
        mode: "delayed",
        remainingMs: 3200,
        totalMs: 0,
        previewText: "  hello\nworld  ",
        onsendnow,
        oncancel,
      },
    });
    await settle();
    expect(view.container.textContent).toContain("Ожидает отправки");
    expect(view.container.textContent).toContain("hello world");

    await fireEvent.click(screen.getByRole("button", { name: /^Отправить сейчас$/i }));
    expect(onsendnow).toHaveBeenCalledTimes(1);
    expect(oncancel).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole("button", { name: /^Отменить$/i }));
    expect(oncancel).toHaveBeenCalledTimes(1);

    await view.rerender({
      mode: "revoke",
      remainingMs: 1500,
      totalMs: 5000,
      previewText: "sent",
      onsendnow,
      oncancel,
    });
    await settle();
    expect(view.container.textContent).toContain("Можно отменить отправку");
  });
});
