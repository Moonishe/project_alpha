import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { click, messageMenuAction, mountChat, query, settle } from "../../lib/test-setup/chat";
import { activateAccount } from "../../lib/ipc";
import * as jpegQuality from "../../lib/jpegQuality";
import { settings } from "../../lib/settings.svelte";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

describe("Chat media replacement", () => {
  it.each([
    { kind: "document", groupedId: null },
    { kind: "gif", groupedId: null },
    { kind: "document", groupedId: "42" },
  ])("replaces a $kind attachment (album: $groupedId)", async ({ kind, groupedId }) => {
    const edited = makeMessage(1, {
      outgoing: true,
      kind: "document",
      text: "updated caption",
      fileName: "replacement.pdf",
      fileSize: 3,
      edited: true,
      mediaSpoiler: true,
      mediaPath: null,
    });
    stubCommand("stage_file", () => 0);
    stubCommand("edit_message_media", () => edited);

    mountChat({
      slot: "111",
      cached: [makeMessage(1, {
        outgoing: true,
        kind,
        groupedId,
        text: "original caption",
        fileName: "old.pdf",
        mediaPath: "C:/cache/old.pdf",
        mediaSpoiler: true,
      })],
    });
    await settle();

    messageMenuAction(1, "Изменить");
    await settle();
    click(".cb-replace");
    await settle();

    const fileInput = query('input[type="file"]') as HTMLInputElement;
    const file = new File(["pdf"], "replacement.pdf", { type: "application/pdf" });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();

    expect((query('.sendfiles input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
    click(".sendfiles button.primary");
    await settle();

    expect(callsOf("stage_file")).toHaveLength(1);
    expect(callsOf("edit_message_media")).toHaveLength(1);
    expect(callsOf("edit_message_media")[0].args[0]).toMatchObject({
      slot: "111",
      peerId: 7,
      messageId: 1,
      name: "replacement.pdf",
      asFile: true,
      spoiler: true,
      caption: "original caption",
      video: "",
    });
    expect(query(".sendfiles")).toBeNull();
    expect(query('.message[data-key="1"]')).not.toBeNull();
  });

  it("accepts the re-encoded File returned for a compressed image replacement", async () => {
    const previousCompression = settings.sendImagesCompressed;
    const previousMetadataStrip = settings.stripMediaMetadata;
    settings.sendImagesCompressed = true;
    settings.stripMediaMetadata = false;
    const edited = makeMessage(1, {
      outgoing: true,
      kind: "document",
      fileName: "replacement.jpg",
      edited: true,
      mediaPath: null,
    });
    const compressed = new File(["compressed"], "replacement.jpg", { type: "image/jpeg" });
    const reencode = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (file) => ({
      file: compressed,
      fallback: false,
      width: 80,
      height: 60,
      originalBytes: file.size,
      compressedBytes: compressed.size,
    }));
    stubCommand("stage_file", () => 0);
    stubCommand("edit_message_media", () => edited);

    try {
      mountChat({
        slot: "111",
        cached: [makeMessage(1, {
          outgoing: true,
          kind: "document",
          text: "original caption",
          fileName: "old.pdf",
          mediaPath: "C:/cache/old.pdf",
        })],
      });
      await settle();
      messageMenuAction(1, "Изменить");
      await settle();
      click(".cb-replace");
      await settle();

      const fileInput = query('input[type="file"]') as HTMLInputElement;
      const source = new File(["image"], "replacement.png", { type: "image/png" });
      Object.defineProperty(fileInput, "files", { configurable: true, value: [source] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();
      click(".sendfiles button.primary");
      await settle();

      expect(reencode).toHaveBeenCalled();
      expect(callsOf("edit_message_media")).toHaveLength(1);
      expect(callsOf("edit_message_media")[0].args[0]).toMatchObject({
        slot: "111",
        peerId: 7,
        messageId: 1,
        name: "replacement.jpg",
        asFile: false,
      });
      expect(query(".sendfiles")).toBeNull();
    } finally {
      reencode.mockRestore();
      settings.sendImagesCompressed = previousCompression;
      settings.stripMediaMetadata = previousMetadataStrip;
    }
  });

  it("routes a dropped file into media replacement while editing", async () => {
    stubCommand("stage_file", () => 0);
    stubCommand("edit_message_media", () => makeMessage(1, {
      outgoing: true, kind: "document", fileName: "replacement.pdf", edited: true,
    }));
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { outgoing: true, kind: "document", fileName: "old.pdf" })],
    });
    await settle();
    messageMenuAction(1, "Изменить");
    await settle();

    const file = new File(["pdf"], "replacement.pdf", { type: "application/pdf" });
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [file], types: ["Files"] } });
    query(".chat")!.dispatchEvent(event);
    await settle();
    expect(query(".sendfiles")).not.toBeNull();

    click(".sendfiles button.primary");
    await settle();
    expect(callsOf("edit_message_media")).toHaveLength(1);
    expect(callsOf("send_file")).toHaveLength(0);
    expect(query(".sendfiles")).toBeNull();
  });

  it("clears a staged replacement when the chat account slot changes", async () => {
    activateAccount("111");
    const original = makeMessage(1, {
      outgoing: true,
      kind: "document",
      fileName: "old.pdf",
      mediaPath: "C:/cache/old.pdf",
    });
    deferredInvoke("cached_history").resolve([original]);
    stubCommand("history", []);
    const view = render(Chat, { props: {
      dialog: makeDialog({ id: 7 }),
      slot: "111",
      now: 1_700_000_000,
      onread: vi.fn(),
      onsent: vi.fn(),
      oninfo: vi.fn(),
      onforward: vi.fn(),
      onopenchat: vi.fn(),
      onjumped: vi.fn(),
      ondraft: vi.fn(),
    } });

    try {
      await settle();
      messageMenuAction(1, "Изменить");
      await settle();
      click(".cb-replace");
      await settle();
      const fileInput = view.container.querySelector('input[type="file"]') as HTMLInputElement;
      const file = new File(["pdf"], "replacement.pdf", { type: "application/pdf" });
      Object.defineProperty(fileInput, "files", { configurable: true, value: [file] });
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();
      expect(view.container.querySelector(".sendfiles")).not.toBeNull();

      activateAccount("222");
      await view.rerender({ slot: "222" });
      await settle();

      expect(view.container.querySelector(".sendfiles")).toBeNull();
      expect(callsOf("edit_message_media")).toHaveLength(0);
    } finally {
      view.unmount();
      activateAccount("111");
    }
  });
});
