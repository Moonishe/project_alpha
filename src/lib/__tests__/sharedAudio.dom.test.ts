import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SharedAudio from "../SharedAudio.svelte";
import { claimChatPlayback, stopChatPlayback } from "../chatPlayback";
import { activateAccount, type Message } from "../ipc";
import { beginMessageCacheEviction } from "../messageMediaCache.svelte";
import { onTestCleanup } from "../test-setup/cleanup";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand, type MockChannel } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

const elements: TestAudio[] = [];
class TestAudio {
  src = "";
  currentTime = 0;
  duration = 60;
  paused = true;
  constructor() { elements.push(this); }
  play = vi.fn(async () => { this.paused = false; });
  pause = vi.fn(() => { this.paused = true; });
  removeAttribute = vi.fn(() => { this.src = ""; });
  load = vi.fn();
  onloadedmetadata?: () => void;
  onended?: () => void;
  onplaying?: () => void;
}

function preview(id: number, extra: Partial<Message> = {}, current = () => true) {
  const message = makeMessage(id, { kind: "voice", playable: true, duration: 55, fileSize: 200, ...extra });
  const view = render(SharedAudio, { props: { slot: "111", message, current } });
  onTestCleanup(view.unmount);
  flushSync();
  return view;
}

async function settle() {
  for (let i = 0; i < 6; i++) await tick();
  flushSync();
}

beforeEach(() => {
  activateAccount("111");
  elements.length = 0;
  vi.stubGlobal("Audio", TestAudio);
  onTestCleanup(() => { stopChatPlayback(); vi.unstubAllGlobals(); });
  stubCommand("message_file", "asset:mock");
});

describe("shared audio preview", () => {
  it("loads on demand, reports download progress and seeks without sending a read receipt", async () => {
    const pending = deferredInvoke<string>("message_file");
    const view = preview(901);
    const button = view.getByRole("button", { name: /Слушать/ });
    expect(elements).toHaveLength(0);
    expect(callsOf("message_file")).toHaveLength(0);
    button.click();
    const request = callsOf("message_file")[0].args[0] as { onProgress: MockChannel };
    expect(request).toMatchObject({ slot: "111", peerId: 7, messageId: 901 });
    request.onProgress.onmessage?.(100);
    flushSync();
    expect(view.container.textContent).toContain("50%");
    pending.resolve("asset:voice");
    await settle();
    const [audio] = elements;
    expect(audio.src).toBe("asset:voice");
    audio.onloadedmetadata?.();
    audio.onplaying?.();
    flushSync();
    const slider = view.getByRole("slider") as HTMLInputElement;
    slider.value = "30";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    expect(slider.getAttribute("aria-valuetext")).toBe("0:30 из 1:00");
    expect(audio.currentTime).toBe(30);
    button.click();
    expect(audio.paused).toBe(true);
    button.click();
    await settle();
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(callsOf("message_file")).toHaveLength(1);
    expect(callsOf("mark_voice_read")).toHaveLength(0);
    view.unmount();
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe("");
    expect(audio.load).toHaveBeenCalledOnce();
  });

  it("cancels an old transfer when chat or profile music claims the speaker", async () => {
    const pending = deferredInvoke<string>("message_file");
    const previous = vi.fn();
    claimChatPlayback(previous);
    const view = preview(902, { kind: "audio" });
    view.getByRole("button").click();
    expect(previous).toHaveBeenCalledOnce();
    const newer = vi.fn();
    claimChatPlayback(newer);
    expect(callsOf("cancel_download")[0].args[0]).toEqual({
      slot: "111", peerId: 7, messageId: 902, channelId: expect.any(Number),
    });
    pending.resolve("asset:late");
    await settle();
    expect(elements).toHaveLength(0);
    stopChatPlayback();
    expect(newer).toHaveBeenCalledOnce();
  });

  it("rejects late account responses and releases an explicit cancellation", async () => {
    let valid = true;
    const cancelled = deferredInvoke<string>("message_file");
    const view = preview(903, {}, () => valid);
    const button = view.getByRole("button");
    button.click();
    flushSync();
    view.getByRole("button", { name: /Отменить загрузку/ }).click();
    expect(callsOf("cancel_download")).toHaveLength(1);
    cancelled.resolve("asset:cancelled");
    const late = deferredInvoke<string>("message_file");
    button.click();
    valid = false;
    late.resolve("asset:stale");
    await settle();
    expect(elements).toHaveLength(0);
  });

  it("offers a retry and stops when the cached source is removed", async () => {
    const failed = deferredInvoke<string>("message_file");
    const view = preview(904);
    view.getByRole("button").click();
    failed.reject(new Error("offline"));
    await settle();
    view.getByRole("button", { name: /Повторить/ }).click();
    await settle();
    const [audio] = elements;
    expect(audio.src).toBe("asset:mock");
    const finish = beginMessageCacheEviction("111", 7, [904]);
    flushSync();
    finish?.([904]);
    expect(audio.paused).toBe(true);
    expect(audio.src).toBe("");
  });

  it.each([{ ephemeral: true }, { exportProtected: true }, { playable: false }, { deleted: true }, { kind: "round" }])(
    "keeps unsupported and protected messages out of the persistent cache (%o)", (extra) => {
      const view = preview(905, extra);
      expect(view.queryByRole("button")).toBeNull();
      expect(callsOf("message_file")).toHaveLength(0);
    },
  );
});
