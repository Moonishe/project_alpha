import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { activateAccount } from "../../lib/ipc";
import { downloadRegistry } from "../../lib/downloadRegistry.svelte";
import { lyricsTrackKey, parseSyncedLyrics, syncedLyricsStore } from "../../lib/syncedLyrics";
import { makeDialog, makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, stubCommand } from "../../lib/test-setup/tauri";
import Chat from "../Chat.svelte";

const peerId = -1000000000777;
const encoder = new TextEncoder();
const DEMO_PDF_BYTES = Array.from(
  encoder.encode(
    [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
      "4 0 obj << /Length 44 >> stream",
      "BT /F1 12 Tf 40 700 Td (Chat local PDF) Tj ET",
      "endstream endobj",
      "trailer << /Root 1 0 R >>",
      "%%EOF",
    ].join("\n"),
  ),
);

function renderChat(messages: ReturnType<typeof makeMessage>[], slot = "1") {
  activateAccount(slot);
  stubCommand("cached_history", []);
  stubCommand("history", messages);
  return render(Chat, {
    props: {
      dialog: makeDialog({ id: peerId, kind: "user", title: "Wave B Chat" }),
      slot,
      now: 1_700_000_000,
      onread: vi.fn(),
      onsent: vi.fn(),
      oninfo: vi.fn(),
      onforward: vi.fn(),
      onopenchat: vi.fn(),
      onjumped: vi.fn(),
      ondraft: vi.fn(),
    },
  });
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  downloadRegistry.clearSlot("1");
  syncedLyricsStore.clear();
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
  createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chat-local-pdf/1");
  revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  fetchSpy.mockRestore();
  createObjectUrlSpy.mockRestore();
  revokeObjectUrlSpy.mockRestore();
});

describe("Chat Wave B PDF viewer, download registry, and mini-player lyrics", () => {
  it("opens a .pdf attachment in LocalPdfViewerModal from local bytes with zero fetch calls", async () => {
    stubCommand("read_local_pdf_bytes", DEMO_PDF_BYTES);
    const view = renderChat([
      makeMessage(50, {
        peerId,
        kind: "file",
        fileName: "oxigram-roadmap.pdf",
        fileSize: DEMO_PDF_BYTES.length,
        text: "",
      }),
    ]);

    const openBtn = await view.findByRole("button", { name: "Открыть PDF" });
    await fireEvent.click(openBtn);

    const dialog = await view.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const backdrop = dialog.closest<HTMLElement>(".local-pdf-backdrop")!;
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.closest(".chat-top-chrome")).toBeNull();
    expect(dialog.textContent).toContain("oxigram-roadmap.pdf");
    expect(dialog.textContent).toContain("v1.4");
    expect(callsOf("read_local_pdf_bytes")).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    await fireEvent.click(view.getByRole("tab", { name: "Текст" }));
    expect(dialog.textContent).toContain("Chat local PDF");

    view.unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:chat-local-pdf/1");
  });

  it("tracks explicit file saves in downloadRegistry for completed and failed downloads", async () => {
    stubCommand("save_file", "C:\\Downloads\\report.pdf");
    const okView = renderChat([
      makeMessage(60, {
        peerId,
        kind: "document",
        fileName: "report.pdf",
        fileSize: 2048,
        text: "",
      }),
    ]);

    const saveBtn = await okView.findByRole("button", { name: "Сохранить в «Загрузки»" });
    await fireEvent.click(saveBtn);

    await waitFor(() => {
      const done = downloadRegistry.completedItems("1");
      expect(done).toHaveLength(1);
      expect(done[0].fileName).toBe("report.pdf");
      expect(done[0].localPath).toBe("C:\\Downloads\\report.pdf");
      expect(done[0].progress).toBe(100);
    });
    okView.unmount();

    stubCommand("save_file", () => Promise.reject({ code: "NETWORK", message: "offline", waitSeconds: null }));
    const failView = renderChat([
      makeMessage(61, {
        peerId,
        kind: "document",
        fileName: "broken.zip",
        fileSize: 1024,
        text: "",
      }),
    ]);

    const failBtn = await failView.findByRole("button", { name: "Сохранить в «Загрузки»" });
    await fireEvent.click(failBtn);

    await waitFor(() => {
      const failed = downloadRegistry.failedItems("1");
      expect(failed).toHaveLength(1);
      expect(failed[0].fileName).toBe("broken.zip");
      expect(failed[0].status).toBe("failed");
    });
    failView.unmount();
  });

  it("displays the active synced lyric line from syncedLyricsStore in .audio-mini-player without network calls", async () => {
    stubCommand("message_file", () => "asset://track.mp3");
    const fileName = "Artist - Track.mp3";
    const key = lyricsTrackKey("Artist", "Track");
    syncedLyricsStore.set({
      key,
      synced: parseSyncedLyrics("[00:01.00]First line\n[00:05.00]Second chorus line"),
      plain: "First line\nSecond chorus line",
      status: "loaded",
      error: "",
      fetchedAt: Date.now(),
    });

    const msgs = [
      makeMessage(1, {
        peerId,
        kind: "audio",
        fileName,
        duration: 120,
        playable: true,
        text: "",
      }),
      ...Array.from({ length: 34 }, (_, i) =>
        makeMessage(i + 2, { peerId, outgoing: i % 2 === 0, text: `msg ${i + 2}` }),
      ),
    ];

    const view = renderChat(msgs);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 35));

    const scroller = view.container.querySelector<HTMLElement>(".messages")!;
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, get: () => msgs.length * 72 },
      clientHeight: { configurable: true, get: () => 400 },
    });
    scroller.scrollTop = 0;
    await fireEvent.scroll(scroller);
    await tick();

    const playBtn = await view.findByRole("button", { name: "Воспроизвести" });
    await fireEvent.click(playBtn);
    await tick();

    scroller.scrollTop = 2000;
    await fireEvent.scroll(scroller);
    await tick();

    const miniPlayer = await waitFor(() => {
      const el = view.container.querySelector(".audio-mini-player");
      expect(el).toBeTruthy();
      return el!;
    });

    const audioEl = await waitFor(() => {
      const el = view.container.querySelector("audio");
      expect(el).toBeTruthy();
      return el!;
    });

    Object.defineProperty(audioEl, "duration", { configurable: true, value: 120 });
    Object.defineProperty(audioEl, "currentTime", { configurable: true, writable: true, value: 2 });
    audioEl.dispatchEvent(new Event("timeupdate"));
    await tick();
    await waitFor(() => expect(miniPlayer.querySelector(".amp-lyric")?.textContent).toBe("First line"));

    audioEl.currentTime = 6;
    audioEl.dispatchEvent(new Event("timeupdate"));
    await tick();
    await waitFor(() => expect(miniPlayer.querySelector(".amp-lyric")?.textContent).toBe("Second chorus line"));

    expect(fetchSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it("passes cancelToken to save_file and invokes cancel_save_file when cancelled via downloadRegistry", async () => {
    let resolveSave!: (path: string) => void;
    stubCommand(
      "save_file",
      () =>
        new Promise<string>((resolve) => {
          resolveSave = resolve;
        }),
    );
    stubCommand("cancel_save_file", () => true);

    const view = renderChat([
      makeMessage(61, {
        peerId,
        kind: "document",
        fileName: "big-video.mp4",
        fileSize: 50_000_000,
        text: "",
      }),
    ]);

    const saveBtn = await view.findByRole("button", { name: "Сохранить в «Загрузки»" });
    await fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(downloadRegistry.activeItems("1")).toHaveLength(1);
    });
    const saveCall = callsOf("save_file")[0];
    expect(saveCall).toBeTruthy();
    const token = (saveCall.args[0] as { cancelToken?: string })?.cancelToken;
    expect(typeof token).toBe("string");
    expect(token!.length).toBeGreaterThan(0);

    const active = downloadRegistry.activeItems("1")[0];
    downloadRegistry.cancelDownload("1", active.id);
    await waitFor(() => {
      expect(callsOf("cancel_save_file")).toHaveLength(1);
    });
    expect((callsOf("cancel_save_file")[0].args[0] as { cancelToken?: string })?.cancelToken).toBe(token);

    resolveSave("C:\\Downloads\\big-video.mp4");
    await waitFor(() => {
      expect(view.container.textContent).toContain("Загрузка отменена.");
      expect(view.queryByText("Сохранено · показать в папке")).toBeNull();
      expect(downloadRegistry.completedItems("1")).toHaveLength(0);
      expect(downloadRegistry.failedItems("1")).toHaveLength(1);
    });
    view.unmount();
  });
});
