import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import PhotoPickerModal, { formatRussianDatePill } from "../PhotoPickerModal.svelte";
import type { LocalMediaFolder, LocalMediaItem } from "../ipc";
import { settings } from "../settings.svelte";
import { callsOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeFolders(customPaths: string[] = []): LocalMediaFolder[] {
  const base: LocalMediaFolder[] = [
    { id: "pictures", name: "Изображения", path: "C:\\Users\\Me\\Pictures", kind: "pictures", count: 2 },
    { id: "downloads", name: "Загрузки", path: "C:\\Users\\Me\\Downloads", kind: "downloads", count: 1 },
  ];
  const custom = customPaths.map((path, idx) => ({
    id: `custom-${idx}`,
    name: path.split(/[\\/]/).filter(Boolean).pop() || path,
    path,
    kind: "custom",
    count: 1,
  }));
  return [...base, ...custom];
}

function makeItems(): LocalMediaItem[] {
  const now = Date.now();
  return [
    {
      path: "C:\\Users\\Me\\Pictures\\a.jpg",
      name: "a.jpg",
      ext: "jpg",
      mime: "image/jpeg",
      size: 2048,
      modifiedMs: now,
      isVideo: false,
      folderName: "Изображения",
    },
    {
      path: "C:\\Users\\Me\\Pictures\\b.png",
      name: "b.png",
      ext: "png",
      mime: "image/png",
      size: 4096,
      modifiedMs: now - 86_400_000,
      isVideo: false,
      folderName: "Изображения",
    },
    {
      path: "C:\\Users\\Me\\Pictures\\clip.mp4",
      name: "clip.mp4",
      ext: "mp4",
      mime: "video/mp4",
      size: 1_500_000,
      modifiedMs: now - 5 * 86_400_000,
      isVideo: true,
      folderName: "Изображения",
    },
  ];
}

function mountPicker() {
  const onpick = vi.fn<(files: File[]) => void>();
  const onbrowse = vi.fn();
  const onclose = vi.fn();
  const view = render(PhotoPickerModal, {
    props: { onpick, onbrowse, onclose },
  });
  return { view, onpick, onbrowse, onclose };
}

beforeEach(() => {
  localStorage.clear();
  resetTauriMock();
  settings.photoPickerDatePill = true;
  settings.photoPickerCustomFolders = [];

  stubCommand("list_local_media_folders", (args: unknown[]) => {
    const payload = (args[0] ?? {}) as { customFolders?: string[] };
    return makeFolders(payload.customFolders ?? []);
  });
  stubCommand("list_local_media", (args: unknown[]) => {
    const payload = (args[0] ?? {}) as { folderPaths?: string[]; filter?: string };
    const paths = payload.folderPaths ?? [];
    const filter = payload.filter ?? "all";
    const all = makeItems();
    if (paths.length === 1 && paths[0] === "C:\\Users\\Me\\Downloads") {
      return [
        {
          path: "C:\\Users\\Me\\Downloads\\doc.png",
          name: "doc.png",
          ext: "png",
          mime: "image/png",
          size: 1024,
          modifiedMs: Date.now(),
          isVideo: false,
          folderName: "Загрузки",
        },
      ];
    }
    return all.filter((item) => {
      if (filter === "images") return !item.isVideo;
      if (filter === "videos") return item.isVideo;
      return true;
    });
  });
  stubCommand("read_local_media_bytes", (args: unknown[]) => {
    const payload = (args[0] ?? {}) as { path?: string };
    const bytes = new TextEncoder().encode(payload.path ?? "bytes");
    return bytes.buffer;
  });
  stubCommand("local_media_thumb", (args: unknown[]) => {
    const payload = (args[0] ?? {}) as { path?: string };
    const raw = payload.path ?? "";
    if (raw.endsWith(".mp4")) return null;
    const base = raw.split(/[\\/]/).pop() || "thumb";
    return `C:\\Cache\\media\\local-thumbs\\${base}.jpg`;
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

it("hands Escape and focus off to the newer dialog", async () => {
  const invoker = document.createElement("button");
  document.body.append(invoker);
  invoker.focus();
  const { view, onclose } = mountPicker();
  await settle();
  const covering = document.createElement("button");
  covering.className = "confirm";
  covering.style.zIndex = "800";
  document.body.append(covering);
  try {
    covering.focus();
    covering.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onclose).not.toHaveBeenCalled();
    view.unmount();
    expect(document.activeElement).toBe(covering);
  } finally {
    covering.remove();
    invoker.remove();
  }
});

describe("PhotoPickerModal", () => {
  it("uses roving focus and arrow-key activation for folder tabs and media filters", async () => {
    mountPicker();
    await settle();

    const folderTablist = document.querySelector<HTMLElement>('[role="tablist"][aria-label="Папки медиа"]')!;
    const folderTabs = [...folderTablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const folderPanel = document.querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(folderTabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    expect([...folderTablist.querySelectorAll<HTMLElement>("button, [tabindex]")].every((node) => node.getAttribute("role") === "tab")).toBe(true);
    expect(folderTabs.every((tab) => tab.getAttribute("aria-controls") === folderPanel.id)).toBe(true);
    expect(folderPanel.getAttribute("aria-labelledby")).toBe(folderTabs[0].id);

    await fireEvent.keyDown(folderTabs[0], { key: "ArrowRight" });
    await settle();
    expect(document.activeElement).toBe(folderTabs[1]);
    expect(folderTabs[1].getAttribute("aria-selected")).toBe("true");
    expect(folderTabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(folderPanel.getAttribute("aria-labelledby")).toBe(folderTabs[1].id);

    const radios = [...document.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] [role="radio"]')];
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    await fireEvent.keyDown(radios[0], { key: "ArrowRight" });
    await settle();
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1].getAttribute("aria-checked")).toBe("true");
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);

    await fireEvent.keyDown(radios[1], { key: "End" });
    await settle();
    expect(document.activeElement).toBe(radios[2]);
    expect(radios[2].getAttribute("aria-checked")).toBe("true");
  });

  it("renders folder chips from listLocalMediaFolders and switches active folder calling listLocalMedia", async () => {
    mountPicker();
    await settle();

    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map((t) => t.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Все",
      "Изображения 2",
      "Загрузки 1",
    ]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");

    const initialCalls = callsOf("list_local_media");
    expect(initialCalls.length).toBe(1);
    expect(initialCalls[0].args[0]).toEqual({
      folderPaths: ["C:\\Users\\Me\\Pictures", "C:\\Users\\Me\\Downloads"],
      filter: "all",
      limit: undefined,
    });

    await fireEvent.click(tabs[2]);
    await settle();

    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    const mediaCalls = callsOf("list_local_media");
    expect(mediaCalls.length).toBe(2);
    expect(mediaCalls[1].args[0]).toEqual({
      folderPaths: ["C:\\Users\\Me\\Downloads"],
      filter: "all",
      limit: undefined,
    });
    expect(document.querySelectorAll(".pp-tile")).toHaveLength(1);
  });

  it("adds and removes custom folders, updating settings.photoPickerCustomFolders", async () => {
    mountPicker();
    await settle();

    const addBtn = document.querySelector<HTMLButtonElement>(".pp-add-folder-btn")!;
    await fireEvent.click(addBtn);
    await settle();

    const input = document.querySelector<HTMLInputElement>('input[aria-label="Путь к папке"]')!;
    await fireEvent.input(input, { target: { value: "  C:\\Photos  " } });
    await fireEvent.submit(document.querySelector("form.pp-add-folder-form")!);
    await settle();

    expect(settings.photoPickerCustomFolders).toEqual(["C:\\Photos"]);
    const customTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) =>
      t.textContent?.includes("Photos"),
    );
    expect(customTab).toBeTruthy();
    expect(customTab?.getAttribute("aria-selected")).toBe("true");

    const removeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Удалить папку Photos"]')!;
    await fireEvent.click(removeBtn);
    await settle();

    expect(settings.photoPickerCustomFolders).toEqual([]);
    expect(document.querySelector('button[aria-label="Удалить папку Photos"]')).toBeNull();
  });

  it("selects a canonical Windows folder, deduplicates its spelling and removes it from settings", async () => {
    stubCommand("list_local_media_folders", (args: unknown[]) => {
      const { customFolders = [] } = args[0] as { customFolders?: string[] };
      return makeFolders(customFolders.length ? ["C:\\Photos"] : []);
    });
    mountPicker();
    await settle();
    const add = async (path: string) => {
      await fireEvent.click(document.querySelector(".pp-add-folder-btn")!);
      await fireEvent.input(document.querySelector('input[aria-label="Путь к папке"]')!, { target: { value: path } });
      await fireEvent.submit(document.querySelector("form.pp-add-folder-form")!);
      await settle();
    };
    await add("c:/photos/");
    expect([...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((tab) => tab.textContent?.includes("Photos"))?.getAttribute("aria-selected")).toBe("true");
    expect(callsOf("list_local_media").at(-1)?.args[0]).toMatchObject({ folderPaths: ["C:\\Photos"] });
    await add("C:\\Photos");
    expect(settings.photoPickerCustomFolders).toHaveLength(1);
    await fireEvent.click(document.querySelector(".pp-folder-remove")!);
    await settle();
    expect(settings.photoPickerCustomFolders).toEqual([]);
    expect([...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].some((tab) => tab.textContent?.includes("Photos"))).toBe(false);
  });

  it("removes selected files from a forgotten folder and cancels pending confirmation", async () => {
    settings.photoPickerCustomFolders = ["C:\\Photos"];
    const pic = makeItems()[0];
    const custom = { ...pic, path: "C:\\Photos\\x.jpg", name: "x.jpg", folderName: "Photos" };
    const sibling = { ...pic, path: "C:\\Photos-2\\y.jpg", name: "y.jpg", folderName: "Photos-2" };
    settings.photoPickerCustomFolders.push("C:\\Photos-2");
    stubCommand("list_local_media", (args: unknown[]) => {
      const { folderPaths } = args[0] as { folderPaths: string[] };
      return folderPaths.includes("C:\\Photos") ? [custom, sibling] : [sibling];
    });
    let resolve!: (bytes: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((done) => { resolve = done; });
    stubCommand("read_local_media_bytes", () => pending);
    const { onpick } = mountPicker();
    await settle();
    const tiles = document.querySelectorAll(".pp-tile");
    await fireEvent.click(tiles[0]);
    await fireEvent.click(tiles[1]);
    const confirm = document.querySelector<HTMLButtonElement>(".pp-foot-right .primary")!;
    await fireEvent.click(confirm);
    await fireEvent.click(document.querySelector('button[aria-label="Удалить папку Photos"]')!);
    await settle();
    resolve(new ArrayBuffer(4));
    await settle();
    expect(onpick).not.toHaveBeenCalled();
    expect(confirm.textContent).toContain("Выбрать (1)");
    await fireEvent.click(confirm);
    await settle();
    expect(onpick).toHaveBeenCalledOnce();
    expect(onpick.mock.calls[0][0].map((file) => file.name)).toEqual(["y.jpg"]);
  });

  it("drops files if the selection changed while bytes were pending, even when reselected", async () => {
    let resolve!: (bytes: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((done) => { resolve = done; });
    stubCommand("read_local_media_bytes", () => pending);
    const { onpick } = mountPicker();
    await settle();
    const tile = document.querySelector<HTMLButtonElement>(".pp-tile")!;
    const confirm = document.querySelector<HTMLButtonElement>(".pp-foot-right .primary")!;
    await fireEvent.click(tile);
    await fireEvent.click(confirm);
    expect(callsOf("read_local_media_bytes")).toHaveLength(1);
    await fireEvent.click(document.querySelector(".pp-clear-sel")!);
    await fireEvent.click(tile);
    resolve(new ArrayBuffer(16));
    await settle();
    expect(onpick).not.toHaveBeenCalled();
    expect(confirm.disabled).toBe(false);
    await fireEvent.click(confirm);
    await settle();
    expect(onpick).toHaveBeenCalledOnce();
  });

  it("assigns numbered selection order pills and passes constructed File[] to onpick", async () => {
    const { onpick } = mountPicker();
    await settle();

    const tiles = [...document.querySelectorAll<HTMLButtonElement>(".pp-tile")];
    expect(tiles).toHaveLength(3);

    // Click second tile first, then first tile -> order pills should be 2 and 1
    await fireEvent.click(tiles[1]);
    await fireEvent.click(tiles[0]);
    await settle();

    expect(tiles[1].querySelector(".pp-order-pill")?.textContent?.trim()).toBe("1");
    expect(tiles[0].querySelector(".pp-order-pill")?.textContent?.trim()).toBe("2");
    expect(tiles[0].querySelector(".pp-info-pill")?.textContent?.trim()).toContain("JPG");
    expect(document.querySelector(".pp-sel-summary")?.textContent).toContain("Выбрано: 2");

    const readCallsBeforeSubmit = callsOf("read_local_media_bytes");
    expect(readCallsBeforeSubmit).toHaveLength(0);
    const thumbCalls = callsOf("local_media_thumb").map((c) => (c.args[0] as { path: string }).path);
    expect(thumbCalls).toContain("C:\\Users\\Me\\Pictures\\a.jpg");
    expect(thumbCalls).toContain("C:\\Users\\Me\\Pictures\\b.png");
    const renderedImgs = [...document.querySelectorAll<HTMLImageElement>(".pp-tile img")];
    expect(renderedImgs.map((img) => img.getAttribute("src"))).toEqual([
      "C:\\Cache\\media\\local-thumbs\\a.jpg.jpg",
      "C:\\Cache\\media\\local-thumbs\\b.png.jpg",
    ]);

    const confirmBtn = document.querySelector<HTMLButtonElement>(".pp-foot-right button.primary")!;
    expect(confirmBtn.textContent?.trim()).toBe("Выбрать (2)");
    await fireEvent.click(confirmBtn);
    await settle();

    expect(onpick).toHaveBeenCalledTimes(1);
    const picked = onpick.mock.calls[0][0];
    expect(picked).toHaveLength(2);
    expect(picked[0]).toBeInstanceOf(File);
    expect(picked[0].name).toBe("b.png");
    expect(picked[0].type).toBe("image/png");
    expect(picked[1].name).toBe("a.jpg");
    expect(picked[1].type).toBe("image/jpeg");

    const readCalls = callsOf("read_local_media_bytes").map((c) => (c.args[0] as { path: string }).path);
    expect(readCalls).toContain("C:\\Users\\Me\\Pictures\\b.png");
    expect(readCalls).toContain("C:\\Users\\Me\\Pictures\\a.jpg");
  });

  it("calls onbrowse on 'Обзор файлов…' and onclose on Escape", async () => {
    const { onbrowse, onclose } = mountPicker();
    await settle();

    const browseBtn = document.querySelector<HTMLButtonElement>(".pp-browse")!;
    await fireEvent.click(browseBtn);
    expect(onbrowse).toHaveBeenCalledTimes(1);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("reveals .pp-date-pill with formatted date when scrolling the grid", async () => {
    vi.useFakeTimers();
    const now = new Date(2026, 10, 26, 12, 0, 0).getTime();
    vi.setSystemTime(now);

    expect(formatRussianDatePill(now, now)).toBe("Сегодня");
    expect(formatRussianDatePill(now - 86_400_000, now)).toBe("Вчера");
    expect(formatRussianDatePill(new Date(2026, 4, 15).getTime(), now)).toBe("15 мая");
    expect(formatRussianDatePill(new Date(2025, 9, 3).getTime(), now)).toBe("Октябрь 2025");

    mountPicker();
    await settle();

    expect(document.querySelector(".pp-date-pill")).toBeNull();

    const scroller = document.querySelector<HTMLDivElement>(".pp-grid-scroll")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 900, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true });
    scroller.scrollTop = 250;
    await fireEvent.scroll(scroller);
    await settle();

    const pill = document.querySelector<HTMLElement>(".pp-date-pill");
    expect(pill).not.toBeNull();
    expect(pill?.textContent?.trim()).toBe("Вчера");

    await vi.advanceTimersByTimeAsync(1150);
    await settle();
    expect(document.querySelector(".pp-date-pill")).toBeNull();
  });

  it("falls back to placeholder without retry loop when thumbnail image errors", async () => {
    mountPicker();
    await settle();

    const initialThumbCalls = callsOf("local_media_thumb").length;
    const firstImg = document.querySelector<HTMLImageElement>(".pp-tile img")!;
    expect(firstImg).not.toBeNull();

    await fireEvent.error(firstImg);
    await settle();

    expect(document.querySelectorAll(".pp-tile img")).toHaveLength(1);
    expect(document.querySelectorAll(".pp-image-placeholder")).toHaveLength(1);
    expect(callsOf("local_media_thumb").length).toBe(initialThumbCalls);
  });
});
