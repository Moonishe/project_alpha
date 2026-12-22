import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
}));

import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { forgetMediaUrls } from "../../lib/ipc";
import { toastState } from "../../lib/notify.svelte";
import { settings } from "../../lib/settings.svelte";
import { click, messageMenuAction, mountChat, openContextMenu, query, runMenuAction, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

// MessageImage only learns that a bubble scrolled near the viewport through an
// IntersectionObserver, and the global stub is inert: install a controllable
// one and fire its near/far callbacks on demand (same pattern as
// src/lib/__tests__/messageImage.dom.test.ts).
type IO = {
  cb: IntersectionObserverCallback;
  opts: IntersectionObserverInit;
  targets: Element[];
};
const ios: IO[] = [];
class TestIO {
  cb: IntersectionObserverCallback;
  opts: IntersectionObserverInit;
  targets: Element[] = [];
  constructor(cb: IntersectionObserverCallback, opts: IntersectionObserverInit = {}) {
    this.cb = cb;
    this.opts = opts;
    ios.push(this);
  }
  observe(el: Element) {
    this.targets.push(el);
  }
  unobserve() {}
  disconnect() {
    this.targets = [];
  }
  takeRecords() {
    return [];
  }
}
function fire(rootMargin: string, isIntersecting: boolean) {
  for (const io of ios) {
    if (io.opts.rootMargin === rootMargin && io.targets.length) {
      io.cb(
        io.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
        io as unknown as IntersectionObserver,
      );
    }
  }
}

// The URL cache is module-level and keyed by slot:peerId:messageId; every
// test here reuses slot 111 / message 1, so clear it like clearCache does.
beforeEach(() => {
  forgetMediaUrls();
  ios.length = 0;
  vi.stubGlobal("IntersectionObserver", TestIO);
  // Pictures load by themselves (the default); a previous test switching
  // autoload off must not make the inline bubble wait for a click.
  settings.autoloadImages = true;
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

describe("message media cache eviction", () => {
  const photo = (id: number, groupedId: string | null = null) => makeMessage(id, {
    text: "", kind: "photo", imageW: 400, imageH: 240, groupedId,
  });
  const loaded = (id: number) => query(`.message[data-key="${id}"] .image img`);

  it("invalidates an individual photo and waits for a click before fetching it again", async () => {
    stubCommand("message_image", (args: unknown[]) => `C:/cache/${(args[0] as { messageId: number }).messageId}.jpg`);
    stubCommand("evict_message_media_cache", () => ({ messageIds: [88], removedFiles: 2, failedPaths: 0 }));
    mountChat({ cached: [photo(88), photo(89)] });
    await settle();
    fire("400px", true);
    await vi.waitFor(() => expect(loaded(88)).not.toBeNull());
    await vi.waitFor(() => expect(loaded(89)).not.toBeNull());

    messageMenuAction(88, "Очистить кэш файла");
    await settle();
    expect(callsOf("evict_message_media_cache")[0].args[0]).toEqual({
      slot: "111", peerId: 7, messageId: 88, album: false,
    });
    expect(loaded(88)).toBeNull();
    expect(loaded(89)).not.toBeNull();
    fire("400px", false);
    fire("400px", true);
    await settle();
    expect(callsOf("message_image")).toHaveLength(2);

    click('.message[data-key="88"] button.image');
    fire("400px", true);
    await vi.waitFor(() => expect(loaded(88)).not.toBeNull());
    expect(callsOf("message_image")).toHaveLength(3);
  });

  it("targets the clicked album cell and waits for the server-reported local album IDs", async () => {
    stubCommand("message_image", (args: unknown[]) => `C:/cache/${(args[0] as { messageId: number }).messageId}.jpg`);
    stubCommand("evict_message_media_cache", () => ({ messageIds: [90, 91], removedFiles: 3, failedPaths: 1 }));
    mountChat({ cached: [photo(90, "122"), photo(91, "122")] });
    await settle();
    fire("400px", true);
    await vi.waitFor(() => expect(document.querySelectorAll(".album .image img")).toHaveLength(2));

    const second = [...document.querySelectorAll<HTMLElement>(".album button.image")][1];
    const menu = openContextMenu(second);
    expect(menu.find((item) => item.label === "Очистить кэш файла")?.icon).toBe("clear");
    expect(menu.find((item) => item.label === "Очистить кэш альбома")?.icon).toBe("layers");
    expect(menu.find((item) => item.label === "Удалить")?.icon).toBe("delete");
    runMenuAction("Очистить кэш альбома");
    await settle();
    expect(callsOf("evict_message_media_cache")[0].args[0]).toEqual({
      slot: "111", peerId: 7, messageId: 91, album: true,
    });
    expect(document.querySelectorAll(".album .image img")).toHaveLength(0);
    expect(toastState.text).toContain("Не удалось удалить: 1");
  });

  it("keeps the existing image when the backend reports a busy writer", async () => {
    stubCommand("message_image", () => "C:/cache/92.jpg");
    const eviction = deferredInvoke("evict_message_media_cache");
    mountChat({ cached: [photo(92)] });
    await settle();
    fire("400px", true);
    await vi.waitFor(() => expect(loaded(92)).not.toBeNull());

    messageMenuAction(92, "Очистить кэш файла");
    eviction.reject({ code: "MEDIA_CACHE_BUSY", message: "busy", waitSeconds: null });
    await settle();
    expect(loaded(92)).not.toBeNull();
    expect(toastState.text).toContain("Файл загружается или очищается");
    expect(callsOf("message_image")).toHaveLength(1);
  });

  it("ignores a stale thumbnail result delivered after eviction", async () => {
    const old = deferredInvoke<string>("message_image");
    stubCommand("evict_message_media_cache", () => ({ messageIds: [93], removedFiles: 1, failedPaths: 0 }));
    mountChat({ cached: [photo(93)] });
    await settle();
    fire("400px", true);
    expect(callsOf("message_image")).toHaveLength(1);

    messageMenuAction(93, "Очистить кэш файла");
    await settle();
    old.resolve("C:/cache/93.jpg");
    await settle();
    expect(loaded(93)).toBeNull();
    expect(callsOf("message_image")).toHaveLength(1);
  });

  it("discards a cached text preview and leaves the explicit preview button available", async () => {
    let version = 0;
    stubCommand("read_text_preview", () => ({ text: `preview ${++version}`, totalBytes: 9, truncated: false, ext: "txt" }));
    stubCommand("evict_message_media_cache", () => ({ messageIds: [94], removedFiles: 1, failedPaths: 0 }));
    mountChat({ cached: [makeMessage(94, { kind: "document", text: "", fileName: "notes.txt", fileSize: 9 })] });
    await settle();
    click(".tfp-load-btn");
    await settle();
    expect(query(".tfp-code")?.textContent).toBe("preview 1");

    messageMenuAction(94, "Очистить кэш файла");
    await settle();
    expect(query(".tfp-code")).toBeNull();
    expect(ios.some((io) => io.opts.threshold === 0.05 && io.targets.length > 0)).toBe(false);
    expect(callsOf("read_text_preview")).toHaveLength(1);

    click(".tfp-load-btn");
    await settle();
    expect(query(".tfp-code")?.textContent).toBe("preview 2");
  });
});

it("resumes an expanded round at its inline frame and marks only the current playing video", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  stubCommand("message_file", (args: unknown[]) => `C:/cache/${(args[0] as { messageId: number }).messageId}.mp4`);
  stubCommand("mark_voice_read", null);
  try {
    const media = { text: "", playable: true, duration: 50, outgoing: false };
    mountChat({ cached: [makeMessage(98, { ...media, kind: "round" }), makeMessage(99, { ...media, kind: "round" })] });
    await settle();
    click('.message[data-key="98"] .round-player .center');
    await settle();
    const inline = query('.message[data-key="98"] video') as HTMLVideoElement;
    inline.currentTime = 4.25;
    inline.dispatchEvent(new Event("timeupdate"));
    click('.message[data-key="98"] button.expand');
    await settle();
    const expanded = query(".viewer video") as HTMLVideoElement;
    // Hold playback between a successful seek and the first actual playing event.
    vi.spyOn(expanded, "play").mockResolvedValue(undefined);
    Object.defineProperties(expanded, { readyState: { value: 1 }, duration: { value: 50 } });
    expanded.dispatchEvent(new Event("loadedmetadata"));
    expect.soft(expanded.currentTime).toBe(4.25);
    expect(callsOf("mark_voice_read")).toHaveLength(0);
    click(".viewer-next");
    await settle();
    const next = query(".viewer video") as HTMLVideoElement;
    expect(next).not.toBe(expanded);
    Object.defineProperty(expanded, "paused", { value: false });
    Object.defineProperty(next, "paused", { value: false });
    expanded.dispatchEvent(new Event("playing"));
    expect(callsOf("mark_voice_read")).toHaveLength(0);
    next.dispatchEvent(new Event("playing"));
    next.dispatchEvent(new Event("playing"));
    await settle();
    expect(callsOf("mark_voice_read")).toHaveLength(1);
    expect(callsOf("mark_voice_read")[0].args[0]).toMatchObject({ messageId: 99 });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("opens an inline GIF at its displayed frame and starts viewer navigation from zero", async () => {
  settings.autoplayGifs = true;
  stubCommand("message_file", (args: unknown[]) => `C:/cache/${(args[0] as { messageId: number }).messageId}.mp4`);
  const media = { text: "", imageW: 400, imageH: 240, playable: true };
  mountChat({ cached: [makeMessage(96, { ...media, kind: "gif" }), makeMessage(97, { ...media, kind: "video" })] });
  await settle();
  fire("100px", true);
  await vi.waitFor(() => expect(query('.message[data-key="96"] video')).not.toBeNull());
  const inline = query('.message[data-key="96"] video') as HTMLVideoElement;
  inline.currentTime = 3.75;

  click('.message[data-key="96"] button.image');
  await settle();
  const firstView = query(".viewer video") as HTMLVideoElement;
  Object.defineProperties(firstView, { readyState: { value: 1 }, duration: { value: 6 } });
  firstView.dispatchEvent(new Event("loadedmetadata"));
  expect(firstView.currentTime).toBe(3.75);

  click(".viewer-next");
  await settle();
  const next = query(".viewer video") as HTMLVideoElement;
  expect(next.currentTime).toBe(0);
  expect(next.autoplay).toBe(true);

  click(".viewer-prev");
  await settle();
  const back = query(".viewer video") as HTMLVideoElement;
  expect(back.currentTime).toBe(0);
  expect(back.autoplay).toBe(true);
});

it.each(["video", "voice"] as const)("releases the pending %s only when its message is removed", async (kind) => {
  const request = deferredInvoke<string>("message_file");
  stubCommand("cancel_download", true);
  const size = kind === "video" ? 160 : 0;
  const row = makeMessage(190, { kind, imageW: size, imageH: size, text: "", playable: true, duration: 12 });
  const { component, target } = mountChat({ cached: [row] });
  await settle();
  click(kind === "video" ? '.message[data-key="190"] button.image' : '.message[data-key="190"] .voice-play');
  await settle();
  expect(callsOf("message_file")).toHaveLength(1);
  component.receive({ type: "deleted", peerId: 8, ids: [190], keepLocally: false });
  await settle();
  expect(callsOf("cancel_download")).toHaveLength(0);
  component.receive({ type: "deleted", peerId: 7, ids: [190], keepLocally: false });
  await settle();
  expect.soft(callsOf("cancel_download").map((call) => call.args[0])).toEqual([
    { peerId: 7, messageId: 190, slot: "111", channelId: expect.any(Number) },
  ]);
  request.resolve("C:/cache/late.mp4");
  await settle();
  expect(target.querySelector('.message[data-key="190"]')).toBeNull();
  expect(target.querySelector(".viewer, audio")).toBeNull();
});

it.each([false, true])("releases only a removed video and respects local retention (keep=%s)", async (keepLocally) => {
  stubCommand("message_file", "C:/cache/clip.mp4");
  const row = makeMessage(191, { kind: "video", imageW: 160, imageH: 160, text: "", playable: true });
  const { component, target } = mountChat({ cached: [row] });
  await settle();
  click('.message[data-key="191"] button.image');
  await settle();
  const video = target.querySelector<HTMLVideoElement>(".viewer video")!;
  expect(video).toBeTruthy();
  component.receive({ type: "deleted", peerId: 7, ids: [191], keepLocally });
  await settle();
  expect(video.isConnected).toBe(keepLocally);
  expect(video.hasAttribute("src")).toBe(keepLocally);
});

it("lets higher overlays and native fullscreen handle Escape before closing the current media", async () => {
  mountChat({ cached: [makeMessage(192, { kind: "photo", imageW: 400, imageH: 240 })] });
  await settle();
  click('.message[data-key="192"] button.image');
  await settle();
  const viewer = query(".viewer")!;
  const escape = async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    await settle();
  };
  expect(viewer).not.toBeNull();
  const overlay = document.createElement("div");
  overlay.className = "stories-modal";
  overlay.style.zIndex = "9000";
  document.body.append(overlay);
  try {
    await escape();
    expect(query(".viewer")).toBe(viewer);
  } finally {
    overlay.remove();
  }
  const original = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: viewer });
  try {
    await escape();
    expect(query(".viewer")).toBe(viewer);
  } finally {
    if (original) Object.defineProperty(document, "fullscreenElement", original);
    else Reflect.deleteProperty(document, "fullscreenElement");
  }
  await escape();
  expect(viewer.hasAttribute("inert")).toBe(true);
  expect(query(".viewer:not(.closing)")).toBeNull();
});

it("searches and closes search only in the focused split pane", async () => {
  const first = mountChat({ dialog: { id: 41 } });
  await settle();
  const second = mountChat({ dialog: { id: 42 }, activate: false });
  await settle();
  const input = second.target.querySelector<HTMLTextAreaElement>("footer textarea")!;
  input.focus();
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, cancelable: true, bubbles: true }));
  await settle();
  expect(first.target.querySelector(".chat-search")).toBeNull();
  const search = second.target.querySelector<HTMLInputElement>(".chat-search input")!;
  expect(search).not.toBeNull();
  search.focus();
  search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));
  await settle();
  expect(second.target.querySelector(".chat-search")).toBeNull();
});

it("routes Escape from outside split panes to the pane that owns its overlay", async () => {
  const first = mountChat({ dialog: { id: 41 } });
  await settle();
  const firstInput = first.target.querySelector<HTMLTextAreaElement>("footer textarea")!;
  firstInput.value = "keep this draft";
  firstInput.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();

  const second = mountChat({ dialog: { id: 42 }, activate: false });
  await settle();
  const input = second.target.querySelector<HTMLTextAreaElement>("footer textarea")!;
  input.focus();
  input.dispatchEvent(new KeyboardEvent("keydown", {
    key: "f", code: "KeyF", ctrlKey: true, cancelable: true, bubbles: true,
  }));
  await settle();
  expect(second.target.querySelector(".chat-search")).not.toBeNull();

  input.blur();
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  await settle();

  expect(second.target.querySelector(".chat-search")).toBeNull();
  expect(first.target.querySelector<HTMLTextAreaElement>("footer textarea")?.value).toBe("keep this draft");
});

it("keeps protected attachments readable while hiding export actions", async () => {
  mountChat({ cached: [makeMessage(191, {
    kind: "photo", imageW: 400, imageH: 240, text: "Protected photo", exportProtected: true,
  })] });
  await settle();
  const menu = openContextMenu(query('.message[data-key="191"]')!);
  expect(menu.some((entry) => entry.label.startsWith("Сохранить"))).toBe(false);
  expect(menu.some((entry) => entry.label.startsWith("Переслать"))).toBe(false);
  expect(menu.some((entry) => entry.label === "Ответить")).toBe(true);
  click('.message[data-key="191"] button.image');
  await settle();
  expect(query(".viewer")).not.toBeNull();
  expect(query(".viewer-save")).toBeNull();
  const viewerMenu = openContextMenu(query(".viewer")!);
  expect(viewerMenu.some((entry) => entry.label.startsWith("Переслать"))).toBe(false);
  expect(viewerMenu.some((entry) => entry.label === "Копировать подпись")).toBe(false);
  expect(callsOf("save_file")).toHaveLength(0);
});

it("reports the path returned by the save command when it uses a fallback folder", async () => {
  stubCommand("save_file", () => "C:/Users/Test/Documents/project_alpha/notes.txt");
  mountChat({ cached: [makeMessage(192, { kind: "document", text: "", fileName: "notes.txt" })] });
  await settle();
  const menu = openContextMenu(query('.message[data-key="192"]')!);
  const save = menu.find((entry) => entry.label.startsWith("Сохранить"));
  expect(save).toBeDefined();
  runMenuAction(save!.label);
  await settle();
  expect(toastState.text).toContain("C:/Users/Test/Documents/project_alpha/notes.txt");
});

describe("preserved media without dimensions opens from the UI (N-10)", () => {
  it("opens a preserved photo inline through deleted_media_path, not a download", async () => {
    stubCommand("deleted_media_path", () => "C:/kept/photo.jpg");
    mountChat({
      slot: "111",
      cached: [preservedMedia({ kind: "photo", mediaPath: "C:/kept/photo.jpg" })],
    });
    await settle();

    // No thumbnail dimensions: the row must still be an inline picture bubble
    // (MessageImage), not the "Сохранено · показать в папке" file card.
    expect(query('.message[data-key="1"] button.file-icon')).toBeNull();
    const open = query('.message[data-key="1"] button.image') as HTMLButtonElement;
    expect(open).not.toBeNull();
    // The bubble is clickable immediately (it opens the viewer); the preserved
    // thumbnail loads when the row scrolls near the viewport.
    expect(open.disabled).toBe(false);

    // Scrolling the bubble near the viewport is what makes MessageImage load
    // the preserved copy (the inert global stub never fires by itself).
    fire("400px", true);
    await vi.waitFor(() =>
      expect(query('.message[data-key="1"] button.image img')?.getAttribute("src")).toBe(
        "C:/kept/photo.jpg",
      ),
    );

    open.click();
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("deleted_media_path")[0].args[0]).toEqual({ slot: "111", peerId: 7, messageId: 1 });
    // The message is gone from Telegram: neither a fetch nor a save may run.
    expect(callsOf("message_file")).toHaveLength(0);
    expect(callsOf("save_file")).toHaveLength(0);
    expect(query(".viewer img")?.getAttribute("src")).toBe("C:/kept/photo.jpg");
    expect(query(".viewer-state.error")).toBeNull();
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

    // Playable media needs no poster fetch, so the inline bubble is clickable
    // straight away and no file card is drawn.
    expect(query('.message[data-key="1"] button.file-icon')).toBeNull();
    const open = query('.message[data-key="1"] button.image') as HTMLButtonElement;
    expect(open).not.toBeNull();
    expect(open.disabled).toBe(false);

    open.click();
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("message_file")).toHaveLength(0);
    expect(callsOf("save_file")).toHaveLength(0);
    const video = query(".viewer video");
    expect(video).not.toBeNull();
    expect(video?.getAttribute("src")).toBe("C:/kept/clip.mp4");
    // The local copy is offered for playback instead of the format refusal.
    expect(query(".viewer-state.error")).toBeNull();
  });

  it("renders a live TTL photo inline instead of the file card", async () => {
    stubCommand("message_image", () => "asset://ttl.jpg");
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          text: "",
          kind: "photo",
          ephemeral: true,
          deleted: false,
          deletedAt: null,
          imageW: 0,
          imageH: 0,
          mediaPath: null,
        }),
      ],
    });
    await settle();

    // No dimensions and nothing preserved: only the ephemeral flag can put the
    // picture inline; the file card must not appear.
    expect(query('.message[data-key="1"] button.file-icon')).toBeNull();
    const open = query('.message[data-key="1"] button.image') as HTMLButtonElement;
    expect(open).not.toBeNull();

    fire("400px", true);
    await vi.waitFor(() =>
      expect(query('.message[data-key="1"] button.image img')?.getAttribute("src")).toBe(
        "asset://ttl.jpg",
      ),
    );

    open.click();
    await settle();

    // A live TTL picture is not preserved locally: it opens from its thumbnail
    // and never touches the deleted-media store or the save command.
    expect(callsOf("deleted_media_path")).toHaveLength(0);
    expect(callsOf("message_file")).toHaveLength(0);
    expect(callsOf("save_file")).toHaveLength(0);
    expect(query(".viewer img")?.getAttribute("src")).toBe("asset://ttl.jpg");
    expect(query(".viewer-state.error")).toBeNull();
  });

  it("plays a preserved voice note without the playable flag", async () => {
    stubCommand("deleted_media_path", () => "C:/kept/voice.ogg");
    const { target } = mountChat({
      slot: "111",
      cached: [
        preservedMedia({ kind: "voice", mediaPath: "C:/kept/voice.ogg", duration: 5 }),
      ],
    });
    await settle();

    click('.message[data-key="1"] button.voice-play');
    await settle();

    expect(callsOf("deleted_media_path")).toHaveLength(1);
    expect(callsOf("message_file")).toHaveLength(0);
    // The decoder belongs to this chat and survives virtualization of the row.
    const audio = target.querySelector<HTMLAudioElement>('audio[data-audio-id="1"]');
    expect(target.querySelectorAll("audio")).toHaveLength(1);
    expect(audio?.autoplay).toBe(true);
    expect(audio?.getAttribute("src")).toBe("C:/kept/voice.ogg");
  });

  it("shows download, saving, and saved-folder states for a regular document", async () => {
    const saved = deferredInvoke<string>("save_file");
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { kind: "document", fileName: "note.txt", playable: false })],
    });
    await settle();

    const action = '.message[data-key="1"] button.file-icon';
    const button = () => query(action) as HTMLButtonElement | null;
    expect(button()?.dataset.saveState).toBe("ready");
    click(action);
    await settle();
    expect(button()?.dataset.saveState).toBe("saving");
    expect(button()?.getAttribute("aria-busy")).toBe("true");
    expect(button()?.disabled).toBe(true);

    saved.resolve("C:/Downloads/note.txt");
    await settle();
    expect(button()?.dataset.saveState).toBe("saved");
    expect(button()?.getAttribute("aria-label")).toBe("Показать в папке");
    click(action);
    await settle();
    expect(callsOf("save_file")).toHaveLength(1);
    expect(revealItemInDir).toHaveBeenCalledWith("C:/Downloads/note.txt");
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
