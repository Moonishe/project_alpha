import { flushSync, mount, tick, unmount } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EmojiPicker from "./EmojiPicker.svelte";
import { onTestCleanup } from "./test-setup/cleanup";

function mountPicker() {
  const target = document.createElement("div");
  document.body.append(target);
  const onclose = vi.fn();
  const onpick = vi.fn();
  const component = mount(EmojiPicker, { target, props: { onclose, onpick } });
  flushSync();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unmount(component);
    flushSync();
  };
  onTestCleanup(dispose);
  return { target, onclose, onpick, unmount: dispose };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function press(target: Element, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

function emojiButtons(target: HTMLElement): HTMLButtonElement[] {
  return [...target.querySelectorAll<HTMLButtonElement>(".grid button")];
}

function searchInput(target: HTMLElement): HTMLInputElement {
  const input = target.querySelector<HTMLInputElement>('input[type="search"]');
  if (!input) throw new Error("search input not found");
  return input;
}

function activeCatTab(target: HTMLElement): HTMLButtonElement {
  const tab = target.querySelector<HTMLButtonElement>('.emoji-cats button[role="tab"][tabindex="0"]');
  if (!tab) throw new Error("active category tab not found");
  return tab;
}

beforeEach(() => {
  localStorage.clear();
});

describe("EmojiPicker recent emoji validation", () => {
  it("treats JSON null as no recent emoji", async () => {
    localStorage.setItem("project_alpha.recentEmoji", "null");
    const view = mountPicker();
    await settle();

    expect(view.target.textContent).not.toContain("Недавние");
    expect(emojiButtons(view.target).length).toBeGreaterThan(0);
  });

  it("keeps only strings from a stored recent array", async () => {
    localStorage.setItem("project_alpha.recentEmoji", JSON.stringify(["😀", null, 42, "👍"]));
    const view = mountPicker();
    await settle();

    const recent = [...view.target.querySelectorAll<HTMLButtonElement>(".grid")][0]
      .querySelectorAll("button");
    expect([...recent].map((button) => button.textContent)).toEqual(["😀", "👍"]);
  });
});

describe("EmojiPicker keyboard, search, and focus management", () => {
  it("associates mode tabs with one panel and keeps keyboard focus roving", async () => {
    const ipc = await import("./ipc");
    const stickerSets = vi.spyOn(ipc.api, "stickerSetsList").mockResolvedValue([]);
    const gifs = vi.spyOn(ipc.api, "savedGifsList").mockResolvedValue([]);
    const target = document.createElement("div");
    document.body.append(target);
    const component = mount(EmojiPicker, {
      target,
      props: {
        slot: "1",
        onpick: vi.fn(),
        onpicksticker: vi.fn(),
        onpickgif: vi.fn(),
        onclose: vi.fn(),
      },
    });
    onTestCleanup(() => {
      unmount(component);
      target.remove();
      stickerSets.mockRestore();
      gifs.mockRestore();
    });
    flushSync();
    await settle();

    const tabs = [...target.querySelectorAll<HTMLButtonElement>('.picker-mode-bar button[role="tab"]')];
    const panel = target.querySelector<HTMLElement>("#emoji-picker-mode-panel")!;
    expect(tabs.map((tab) => tab.id)).toEqual([
      "emoji-picker-tab-emoji",
      "emoji-picker-tab-stickers",
      "emoji-picker-tab-gifs",
    ]);
    expect(tabs.every((tab) => tab.getAttribute("aria-controls") === panel.id)).toBe(true);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0].id);

    tabs[0].focus();
    press(tabs[0], "ArrowRight");
    await settle();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[1].id);

    press(tabs[1], "End");
    await settle();
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, -1, 0]);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[2].id);
    expect(stickerSets).toHaveBeenCalledOnce();
    expect(gifs).toHaveBeenCalledOnce();
  });

  it("focuses search on open, filters emojis, and keeps category pills outside .grid", async () => {
    const view = mountPicker();
    await settle();
    const input = searchInput(view.target);
    const allCount = emojiButtons(view.target).length;

    expect(document.activeElement).toBe(input);
    expect(view.target.querySelector(".grid .emoji-cats")).toBeNull();
    expect(view.target.querySelectorAll('.emoji-cats button[role="tab"]').length).toBeGreaterThan(0);

    input.value = "ракета";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    const filtered = emojiButtons(view.target);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(allCount);
    expect(filtered.some((b) => b.textContent === "🚀")).toBe(true);
    expect(filtered.some((b) => b.tabIndex === 0)).toBe(true);

    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    expect(emojiButtons(view.target).length).toBe(allCount);
  });

  it("labels emoji and navigates by arrows/Home/End inside the grid", async () => {
    const view = mountPicker();
    await settle();
    const buttons = emojiButtons(view.target);

    buttons[0].focus();
    expect(document.activeElement).toBe(buttons[0]);
    expect(buttons[0].getAttribute("aria-label")).toContain(buttons[0].textContent);

    press(buttons[0], "ArrowRight");
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons[0].tabIndex).toBe(-1);
    expect(buttons[1].tabIndex).toBe(0);

    press(buttons[1], "ArrowDown");
    expect(document.activeElement).toBe(buttons[9]);
    press(buttons[9], "ArrowUp");
    expect(document.activeElement).toBe(buttons[1]);
    press(buttons[1], "End");
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    press(buttons[buttons.length - 1], "Home");
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("shares one grid lookup across arrow keys and rebuilds it after filtering", async () => {
    const view = mountPicker();
    await settle();
    const first = emojiButtons(view.target)[0];
    const panel = view.target.querySelector<HTMLElement>(".emoji-panel")!;
    const scroll = view.target.querySelector<HTMLElement>(".emoji-scroll")!;
    const panelScan = vi.spyOn(panel, "querySelectorAll");
    const gridScan = vi.spyOn(scroll, "querySelectorAll");
    first.focus();
    for (let i = 0; i < 10; i++) press(document.activeElement!, "ArrowRight");
    expect.soft(panelScan.mock.calls.length + gridScan.mock.calls.length).toBeLessThanOrEqual(1);
    const input = searchInput(view.target);
    input.value = "ракета";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    press(input, "ArrowDown");
    press(document.activeElement!, "End");
    expect(document.activeElement).toBe(emojiButtons(view.target).at(-1));
    expect(scroll.querySelectorAll('.grid button[tabindex="0"]')).toHaveLength(1);
  });

  it("traps Tab across search -> pin -> category tab -> active emoji and returns focus to invoker", async () => {
    const invoker = document.createElement("button");
    document.body.append(invoker);
    invoker.focus();
    const view = mountPicker();
    await settle();

    const input = searchInput(view.target);
    const pin = view.target.querySelector<HTMLButtonElement>("button.emoji-pin-btn")!;
    const tab = activeCatTab(view.target);
    const buttons = emojiButtons(view.target);

    expect(pin).toBeTruthy();
    expect(pin.getAttribute("aria-label")).toBe("Не закрывать панель после выбора эмодзи");
    expect(document.activeElement).toBe(input);

    press(input, "Tab");
    expect(document.activeElement).toBe(pin);

    press(pin, "Tab");
    expect(document.activeElement).toBe(tab);

    press(tab, "Tab");
    expect(document.activeElement).toBe(buttons[0]);

    press(buttons[0], "Tab");
    expect(document.activeElement).toBe(input);

    press(input, "Tab", true);
    expect(document.activeElement).toBe(buttons[0]);

    press(buttons[0], "Tab", true);
    expect(document.activeElement).toBe(tab);

    press(tab, "Tab", true);
    expect(document.activeElement).toBe(pin);

    press(pin, "Tab", true);
    expect(document.activeElement).toBe(input);

    view.unmount();
    expect(document.activeElement).toBe(invoker);
  });

  it("clears non-empty search on first Escape before closing on second Escape", async () => {
    const view = mountPicker();
    await settle();
    const input = searchInput(view.target);
    input.value = "ракета";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();

    press(input, "Escape");
    expect(input.value).toBe("");
    expect(view.onclose).not.toHaveBeenCalled();

    press(input, "Escape");
    expect(view.onclose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape without reaching another window layer", async () => {
    const view = mountPicker();
    await settle();
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    onTestCleanup(() => window.removeEventListener("keydown", outer));

    const event = press(view.target.querySelector(".emoji-panel")!, "Escape");

    expect(view.onclose).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("picks emoji and toggles favorites via delegated events without breaking roving tabIndex", async () => {
    const view = mountPicker();
    await settle();

    const firstBtn = emojiButtons(view.target)[0];
    const emoji = firstBtn.dataset.emoji!;

    firstBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();
    expect(JSON.parse(localStorage.getItem("project_alpha.favoriteEmojis") || "[]")).toContain(emoji);
    expect(view.target.querySelectorAll('.grid button[tabindex="0"]')).toHaveLength(1);

    const favBtn = view.target.querySelector<HTMLButtonElement>('.grid button.fav-emoji[data-emoji]')!;
    favBtn.click();
    await settle();
    expect(view.onpick).toHaveBeenCalledWith(emoji);
  });

  it("shares pending sticker sets across fast navigation and bounds the per-account cache", async () => {
    const { api } = await import("./ipc");
    const sets = Array.from({ length: 14 }, (_, index) => ({
      id: String(index), accessHash: "20", title: "Cats " + index, shortName: "cats", count: 1,
    }));
    const list = vi.spyOn(api, "stickerSetsList").mockResolvedValue(sets);
    let resolve!: (items: []) => void;
    const items = vi.spyOn(api, "stickerSetItems").mockResolvedValue([])
      .mockImplementationOnce(() => new Promise<[]>((done) => { resolve = done; }));
    const props = { slot: "1", onpick: vi.fn(), onpicksticker: vi.fn(), onclose: vi.fn() };
    const view = render(EmojiPicker, { props });
    try {
      const tabs = view.container.querySelectorAll<HTMLButtonElement>(".picker-mode-bar button");
      tabs[1].click();
      await settle();
      const packs = view.container.querySelectorAll<HTMLButtonElement>(".sticker-pack-pill");
      packs[1].click();
      packs[0].click();
      expect.soft(items).toHaveBeenCalledTimes(2);
      resolve([]);
      await settle();
      for (const pack of Array.from(packs).slice(2)) {
        pack.click();
        await settle();
      }
      items.mockClear();
      packs[12].click();
      packs[1].click();
      await settle();
      expect.soft(items).toHaveBeenCalledTimes(1);
      expect.soft(items).toHaveBeenCalledWith("1", "20", "1");
      await view.rerender({ ...props, slot: "2" });
      await settle();
      expect(items).toHaveBeenLastCalledWith("0", "20", "2");
    } finally {
      view.unmount();
      list.mockRestore();
      items.mockRestore();
    }
  });

  it("lazy-loads Sticker and GIF tabs only when opened and fires callbacks on pick", async () => {
    const { api } = await import("./ipc");
    const setsSpy = vi.spyOn(api, "stickerSetsList").mockResolvedValue([
      { id: "10", accessHash: "20", title: "Cats", shortName: "cats", count: 1 },
    ]);
    const itemsSpy = vi.spyOn(api, "stickerSetItems").mockResolvedValue([
      { docId: "555", alt: "😺", mimeType: "image/webp", width: 512, height: 512, animated: false, video: false },
    ]);
    const gifsSpy = vi.spyOn(api, "savedGifsList").mockResolvedValue([
      { docId: "777", mimeType: "video/mp4", width: 320, height: 240 },
    ]);

    const target = document.createElement("div");
    document.body.append(target);
    const onpick = vi.fn();
    const onpicksticker = vi.fn();
    const onpickgif = vi.fn();
    const onclose = vi.fn();
    const comp = mount(EmojiPicker, {
      target,
      props: { slot: "1", onpick, onpicksticker, onpickgif, onclose },
    });
    flushSync();
    await settle();

    // Opening on Emoji tab must make zero sticker/GIF IPC calls.
    expect(setsSpy).not.toHaveBeenCalled();
    expect(gifsSpy).not.toHaveBeenCalled();

    const tabs = [...target.querySelectorAll<HTMLButtonElement>('.picker-mode-bar button[role="tab"]')];
    expect(tabs).toHaveLength(3);

    tabs[1].click();
    await settle();
    expect(setsSpy).toHaveBeenCalledTimes(1);
    expect(itemsSpy).toHaveBeenCalledWith("10", "20", "1");

    target.querySelector<HTMLButtonElement>(".sticker-cell")!.click();
    await settle();
    expect(onpicksticker).toHaveBeenCalledWith("555");
    expect(onclose).toHaveBeenCalledTimes(1);

    tabs[2].click();
    await settle();
    expect(gifsSpy).toHaveBeenCalledTimes(1);
    target.querySelector<HTMLButtonElement>(".gif-cell")!.click();
    await settle();
    expect(onpickgif).toHaveBeenCalledWith("777");

    unmount(comp);
    setsSpy.mockRestore();
    itemsSpy.mockRestore();
    gifsSpy.mockRestore();
  });

  it("pauses hidden previews, resumes the active page once and ignores old account completions", async () => {
    const ipc = await import("./ipc");
    const gifs = Array.from({ length: 26 }, (_, i) => ({
      docId: String(i), mimeType: "video/mp4", width: 320, height: 240,
    }));
    const saved = vi.spyOn(ipc.api, "savedGifsList").mockResolvedValue(gifs);
    const replies: Array<() => void> = [];
    const thumbs = vi.spyOn(ipc, "pickerMediaThumbUrl").mockImplementation((id, slot) =>
      new Promise<string>(resolve => replies.push(() => resolve(`asset://${slot}/${id}.webp`))),
    );
    const props = { slot: "1", onpick: vi.fn(), onpickgif: vi.fn(), onclose: vi.fn() };
    const view = render(EmojiPicker, { props });
    onTestCleanup(() => view.unmount());
    const tabs = document.querySelectorAll<HTMLButtonElement>(".picker-mode-bar button");
    const visibility = async (value: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    };
    tabs[1].click();
    await settle();
    expect(thumbs).toHaveBeenCalledTimes(4);
    document.querySelector<HTMLButtonElement>(".picker-more-btn")!.click();
    await settle();
    replies.shift()!();
    await settle();
    expect(thumbs.mock.calls.map(([id]) => id)).toEqual(["0", "1", "2", "3", "4"]);
    await visibility("hidden");
    for (const resolve of replies.splice(0)) resolve();
    await settle();
    expect(thumbs).toHaveBeenCalledTimes(5);
    await visibility("visible");
    expect(thumbs).toHaveBeenCalledTimes(9);
    tabs[0].click();
    await settle();
    for (const resolve of replies.splice(0)) resolve();
    await settle();
    expect(thumbs).toHaveBeenCalledTimes(9);
    tabs[1].click();
    await settle();
    expect(thumbs).toHaveBeenCalledTimes(13);
    const stale = replies.splice(0);
    await view.rerender({ ...props, slot: "2" });
    await settle();
    expect(thumbs).toHaveBeenCalledTimes(17);
    for (const resolve of stale) resolve();
    await settle();
    expect(document.querySelector(".gif-cell img")).toBeNull();
    while (replies.length) {
      for (const resolve of replies.splice(0)) resolve();
      await settle();
    }
    expect(document.querySelectorAll('.gif-cell img[src^="asset://2/"]')).toHaveLength(24);
    expect(thumbs).toHaveBeenCalledTimes(13 + 24);

    tabs[0].click();
    await settle();
    saved.mockClear().mockResolvedValue([]);
    await view.rerender({ ...props, slot: "3" });
    await settle();
    expect(saved).not.toHaveBeenCalled();
    tabs[1].click();
    await settle();
    expect(saved).toHaveBeenCalledWith("3");
    expect(document.querySelector(".gif-cell")).toBeNull();
    expect(thumbs).toHaveBeenCalledTimes(13 + 24);
  });

  it("re-queues missing GIF and sticker previews on tab switch and paginates beyond the first page", async () => {
    const gifItems = Array.from({ length: 26 }, (_, i) => ({
      docId: String(900 + i),
      mimeType: "video/mp4",
      width: 320,
      height: 240,
    }));
    const stickerItems = Array.from({ length: 35 }, (_, i) => ({
      docId: String(500 + i),
      alt: "😺",
      mimeType: "image/webp",
      width: 512,
      height: 512,
      animated: false,
      video: false,
    }));
    const ipc = await import("./ipc");
    const setsSpy = vi.spyOn(ipc.api, "stickerSetsList").mockResolvedValue([
      { id: "10", accessHash: "20", title: "Cats", shortName: "cats", count: 35 },
    ]);
    const itemsSpy = vi.spyOn(ipc.api, "stickerSetItems").mockResolvedValue(stickerItems);
    const gifsSpy = vi.spyOn(ipc.api, "savedGifsList").mockResolvedValue(gifItems);

    let resolveSecondGif!: (url: string) => void;
    const secondGifPending = new Promise<string>((res) => {
      resolveSecondGif = res;
    });
    const thumbSpy = vi.spyOn(ipc, "pickerMediaThumbUrl").mockImplementation(async (docId) => {
      if (docId === "901") return secondGifPending;
      return `asset://thumb/${docId}.webp`;
    });

    const target = document.createElement("div");
    document.body.append(target);
    const comp = mount(EmojiPicker, {
      target,
      props: {
        slot: "1",
        onpick: vi.fn(),
        onpicksticker: vi.fn(),
        onpickgif: vi.fn(),
        onclose: vi.fn(),
      },
    });
    flushSync();
    await settle();

    const tabs = [...target.querySelectorAll<HTMLButtonElement>('.picker-mode-bar button[role="tab"]')];
    // Open GIF tab: loads first 24 items, with 901 still pending.
    tabs[2].click();
    await settle();
    expect(target.querySelectorAll(".gif-cell")).toHaveLength(24);
    expect(target.querySelector(".picker-more-btn")?.textContent).toContain("Показать ещё (2)");

    // Switch to Stickers tab while 901 is still pending, then resolve 901.
    tabs[1].click();
    await settle();
    expect(target.querySelectorAll(".sticker-cell")).toHaveLength(32);
    expect(target.querySelector(".picker-more-btn")?.textContent).toContain("Показать ещё (3)");

    resolveSecondGif("asset://thumb/901.webp");
    await settle();

    // Switch back to GIF tab: 901 must now have its preview (not stuck on GIF badge),
    // and clicking "Показать ещё" loads the remaining 2 GIFs.
    tabs[2].click();
    await settle();
    const gifImgs = [...target.querySelectorAll<HTMLImageElement>(".gif-cell img")];
    expect(gifImgs.some((img) => img.getAttribute("src") === "asset://thumb/901.webp")).toBe(true);

    target.querySelector<HTMLButtonElement>(".picker-more-btn")!.click();
    await settle();
    expect(target.querySelectorAll(".gif-cell")).toHaveLength(26);

    // Switch back to Stickers and load remaining 3 stickers.
    tabs[1].click();
    await settle();
    target.querySelector<HTMLButtonElement>(".picker-more-btn")!.click();
    await settle();
    expect(target.querySelectorAll(".sticker-cell")).toHaveLength(35);

    unmount(comp);
    setsSpy.mockRestore();
    itemsSpy.mockRestore();
    gifsSpy.mockRestore();
    thumbSpy.mockRestore();
  });

  it("skips canvas re-encode for compact /emoji/ and /picker/ native assets and batches cached picker thumbs", async () => {
    const ipc = await import("./ipc");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const compactEmoji = await ipc.acquireSharedSizedImage("asset://localhost/cache/emoji/42.webp", 24, "1");
      expect(compactEmoji.url).toBe("asset://localhost/cache/emoji/42.webp");
      expect(fetchSpy).not.toHaveBeenCalled();
      compactEmoji.release();

      const compactPicker = await ipc.acquireSharedSizedImage("asset://localhost/cache/picker/99.webp", 64, "1");
      expect(compactPicker.url).toBe("asset://localhost/cache/picker/99.webp");
      expect(fetchSpy).not.toHaveBeenCalled();
      compactPicker.release();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
