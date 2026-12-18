import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { clearHistoryFlights } from "../../lib/historyFlight";
import { forgetMediaUrls, type ChatUiEvent } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

beforeEach(() => {
  forgetMediaUrls();
  clearHistoryFlights();
});

describe("Chat scroll performance & metadata pruning", () => {
  it("does not rebuild prefix-height Float64Array on non-structural edits or reactions, but rebuilds on structural append", async () => {
    const many = Array.from({ length: 120 }, (_, i) =>
      makeMessage(i + 1, { text: `msg-${i + 1}` }),
    );
    stubCommand("history", () => [...many].reverse());

    const OrigFloat64Array = globalThis.Float64Array;
    let layoutAllocCount = 0;
    const SpyFloat64 = new Proxy(OrigFloat64Array, {
      construct(target, args, newTarget) {
        if (typeof args[0] === "number" && args[0] >= 120) {
          layoutAllocCount += 1;
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("Float64Array", SpyFloat64);

    try {
      const chat = mountChat({ slot: "111", cached: many });
      await settle();

      const afterMountAllocs = layoutAllocCount;
      expect(afterMountAllocs).toBeGreaterThan(0);

      // Non-structural edit (same key, same part count, no ResizeObserver height change)
      const editEvent: ChatUiEvent = {
        type: "edited",
        message: makeMessage(120, { text: "msg-120-edited", edited: true }),
      };
      chat.component.receive(editEvent);
      flushSync();
      await settle();
      expect(layoutAllocCount).toBe(afterMountAllocs);

      // Non-structural reaction update
      const reactEvent: ChatUiEvent = {
        type: "reactions",
        peerId: 7,
        id: 120,
        reactions: [{ emoji: "👍", count: 1, mine: true }],
      };
      chat.component.receive(reactEvent);
      flushSync();
      await settle();
      expect(layoutAllocCount).toBe(afterMountAllocs);

      // Structural append (new message increases item count)
      const appendEvent: ChatUiEvent = {
        type: "message",
        peer: makePeer(),
        message: makeMessage(121, { text: "msg-121" }),
      };
      chat.component.receive(appendEvent);
      flushSync();
      await settle();
      expect(layoutAllocCount).toBeGreaterThan(afterMountAllocs);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves markedVoiceReadIds for live messages across eviction of older messages", async () => {
    const markVoiceCalls = vi.fn(() => undefined);
    stubCommand("mark_voice_read", markVoiceCalls);
    stubCommand("media_file", () => "asset://voice.ogg");

    const messages = Array.from({ length: 800 }, (_, i) =>
      makeMessage(i + 1, {
        kind: i === 799 ? "voice" : "text",
        outgoing: false,
        text: i === 799 ? "" : `m-${i + 1}`,
        duration: i === 799 ? 4 : undefined,
      }),
    );
    stubCommand("history", () => [...messages].reverse());

    const chat = mountChat({ slot: "111", cached: messages });
    await settle();

    // Play live voice message #800 -> sends mark_voice_read once
    const playBtn = document.querySelector<HTMLButtonElement>('[data-key="800"] button');
    if (playBtn) {
      playBtn.click();
      await settle();
      const audio = document.querySelector("audio");
      audio?.dispatchEvent(new Event("playing"));
      await settle();
    }

    const initialCalls = callsOf("mark_voice_read").length;

    // Append message #801 -> evicts #1 (MAX_LIVE_MESSAGES = 800), #800 remains live
    chat.component.receive({
      type: "message",
      peer: makePeer(),
      message: makeMessage(801, { text: "newest" }),
    });
    flushSync();
    await settle();

    // Playing #800 again must not re-fire mark_voice_read
    const audioAfter = document.querySelector("audio");
    audioAfter?.dispatchEvent(new Event("playing"));
    await settle();
    expect(callsOf("mark_voice_read").length).toBe(initialCalls);
  });
});
