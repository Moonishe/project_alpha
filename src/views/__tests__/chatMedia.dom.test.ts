import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { forgetMediaUrls } from "../../lib/ipc";
import { click, mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";

// The URL cache is module-level and keyed by slot:peerId:messageId; every
// test here reuses slot 111 / message 1, so clear it like clearCache does.
beforeEach(() => {
  forgetMediaUrls();
});

/** A TTL/burn row the backend preserved: no thumbnail dims, not playable. */
function preservedMedia(overrides: Parameters<typeof makeMessage>[1] = {}) {
  return makeMessage(1, {
    text: "",
    deleted: true,
    deletedAt: 1_700_000_100,
    ephemeral: true,
    imageW: 0,
    imageH: 0,
    playable: false,
    ...overrides,
  });
}

describe("preserved media without dimensions opens from the UI (N-10)", () => {
  it("opens a preserved photo through deleted_media_path, not a download", async () => {
    stubCommand("deleted_media_path", () => "C:/kept/photo.jpg");
    mountChat({
      slot: "111",
      cached: [preservedMedia({ kind: "photo", mediaPath: "C:/kept/photo.jpg" })],
    });
    await settle();

    const open = query('.message[data-key="1"] button.file-icon') as HTMLButtonElement;
    expect(open).not.toBeNull();
    expect(open.disabled).toBe(false);
    expect(open.getAttribute("aria-label")).toContain("Открыть");

    open.click();
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("deleted_media_path")[0].args[0]).toEqual({ slot: "111", peerId: 7, messageId: 1 });
    // The message is gone from Telegram: neither a fetch nor a save may run.
    expect(callsOf("message_file")).toHaveLength(0);
    expect(callsOf("save_file")).toHaveLength(0);
    expect(query(".viewer img")?.getAttribute("src")).toBe("C:/kept/photo.jpg");
  });

  it("plays a preserved video the WebView flagged as unplayable", async () => {
    stubCommand("deleted_media_path", () => "C:/kept/clip.mp4");
    mountChat({
      slot: "111",
      cached: [
        preservedMedia({
          kind: "video",
          mediaPath: "C:/kept/clip.mp4",
          fileName: "clip.mp4",
          fileSize: 2048,
        }),
      ],
    });
    await settle();

    click('.message[data-key="1"] button.file-icon');
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("message_file")).toHaveLength(0);
    const video = query(".viewer video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("C:/kept/clip.mp4");
    // The local copy is offered for playback instead of the format refusal.
    expect(query(".viewer-state.error")).toBeNull();
  });

  it("plays a preserved voice note without the playable flag", async () => {
    stubCommand("deleted_media_path", () => "C:/kept/voice.ogg");
    mountChat({
      slot: "111",
      cached: [
        preservedMedia({ kind: "voice", mediaPath: "C:/kept/voice.ogg", duration: 5 }),
      ],
    });
    await settle();

    click('.message[data-key="1"] button.file-icon');
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("message_file")).toHaveLength(0);
    const audio = query('.message[data-key="1"] audio');
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBe("C:/kept/voice.ogg");
  });

  it("still saves a regular unplayable document to Downloads", async () => {
    stubCommand("save_file", () => "C:/Downloads/note.txt");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { kind: "document", fileName: "note.txt", playable: false })],
    });
    await settle();

    click('.message[data-key="1"] button.file-icon');
    await settle();

    expect(callsOf("save_file")).toHaveLength(1);
    expect(callsOf("deleted_media_path")).toHaveLength(0);
  });

  it("still exports a preserved document to Downloads (local-first save)", async () => {
    stubCommand("save_file", () => "C:/Downloads/kept.pdf");
    mountChat({
      slot: "111",
      cached: [
        preservedMedia({ kind: "document", mediaPath: "C:/kept/kept.pdf", fileName: "kept.pdf" }),
      ],
    });
    await settle();

    click('.message[data-key="1"] button.file-icon');
    await settle();

    expect(callsOf("save_file")).toHaveLength(1);
    expect(callsOf("deleted_media_path")).toHaveLength(0);
  });
});