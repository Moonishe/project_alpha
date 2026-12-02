import { flushSync, mount, tick, unmount } from "svelte";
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
    localStorage.setItem("kyus.recentEmoji", "null");
    const view = mountPicker();
    await settle();

    expect(view.target.textContent).not.toContain("Недавние");
    expect(emojiButtons(view.target).length).toBeGreaterThan(0);
  });

  it("keeps only strings from a stored recent array", async () => {
    localStorage.setItem("kyus.recentEmoji", JSON.stringify(["😀", null, 42, "👍"]));
    const view = mountPicker();
    await settle();

    const recent = [...view.target.querySelectorAll<HTMLButtonElement>(".grid")][0]
      .querySelectorAll("button");
    expect([...recent].map((button) => button.textContent)).toEqual(["😀", "👍"]);
  });
});

describe("EmojiPicker keyboard, search, and focus management", () => {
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

  it("traps Tab across search -> category tab -> active emoji and returns focus to invoker", async () => {
    const invoker = document.createElement("button");
    document.body.append(invoker);
    invoker.focus();
    const view = mountPicker();
    await settle();

    const input = searchInput(view.target);
    const tab = activeCatTab(view.target);
    const buttons = emojiButtons(view.target);

    expect(document.activeElement).toBe(input);

    press(input, "Tab");
    expect(document.activeElement).toBe(tab);

    press(tab, "Tab");
    expect(document.activeElement).toBe(buttons[0]);

    press(buttons[0], "Tab");
    expect(document.activeElement).toBe(input);

    press(input, "Tab", true);
    expect(document.activeElement).toBe(buttons[0]);

    press(buttons[0], "Tab", true);
    expect(document.activeElement).toBe(tab);

    view.unmount();
    expect(document.activeElement).toBe(invoker);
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
    expect(JSON.parse(localStorage.getItem("kyus.favoriteEmojis") || "[]")).toContain(emoji);
    expect(view.target.querySelectorAll('.grid button[tabindex="0"]')).toHaveLength(1);

    const favBtn = view.target.querySelector<HTMLButtonElement>('.grid button.fav-emoji[data-emoji]')!;
    favBtn.click();
    await settle();
    expect(view.onpick).toHaveBeenCalledWith(emoji);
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
});
