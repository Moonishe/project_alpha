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

beforeEach(() => {
  localStorage.clear();
});

describe("EmojiPicker recent emoji validation", () => {
  it("treats JSON null as no recent emoji", async () => {
    localStorage.setItem("oxigram.recentEmoji", "null");
    const view = mountPicker();
    await settle();

    expect(view.target.textContent).not.toContain("Недавние");
    expect(emojiButtons(view.target).length).toBeGreaterThan(0);
  });

  it("keeps only strings from a stored recent array", async () => {
    localStorage.setItem("oxigram.recentEmoji", JSON.stringify(["😀", null, 42, "👍"]));
    const view = mountPicker();
    await settle();

    const recent = [...view.target.querySelectorAll<HTMLButtonElement>(".grid")][0]
      .querySelectorAll("button");
    expect([...recent].map((button) => button.textContent)).toEqual(["😀", "👍"]);
  });
});

describe("EmojiPicker keyboard and focus management", () => {
  it("labels emoji, focuses the first one, and navigates by arrows/Home/End", async () => {
    const view = mountPicker();
    await settle();
    const buttons = emojiButtons(view.target);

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

  it("traps Tab and returns focus to the invoker on unmount", async () => {
    const invoker = document.createElement("button");
    document.body.append(invoker);
    invoker.focus();
    const view = mountPicker();
    await settle();
    const buttons = emojiButtons(view.target);
    const last = buttons[buttons.length - 1];
    last.focus();

    // The roving grid deliberately has exactly one tab stop. Tab and
    // Shift+Tab must keep focus inside the dialog rather than leaving it.
    press(last, "Tab");
    expect(document.activeElement).toBe(last);
    press(last, "Tab", true);
    expect(document.activeElement).toBe(last);
    press(last, "Home");
    expect(document.activeElement).toBe(buttons[0]);
    press(buttons[0], "Tab");
    expect(document.activeElement).toBe(buttons[0]);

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
});
