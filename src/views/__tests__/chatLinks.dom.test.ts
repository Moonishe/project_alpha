import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));

import { openUrl } from "@tauri-apps/plugin-opener";
import { contextMenu } from "../../lib/menu.svelte";
import { toastState } from "../../lib/notify.svelte";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";

let writes: string[];
beforeEach(() => {
  writes = [];
  // The toast is module state shared by every test in the file.
  toastState.text = "";
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => writes.push(text)), write: async () => {} },
  });
});

/** One message whose text auto-links a URL (RichText renders an <a>). */
function mountWithLink() {
  mountChat({
    slot: "111",
    cached: [makeMessage(1, { text: "look at https://example.com/x please" })],
  });
}

/** One message carrying a mention entity: RichText renders an <a href="#">. */
function mountWithMention() {
  mountChat({
    slot: "111",
    cached: [
      makeMessage(1, {
        text: "hi @alice there",
        entities: [{ kind: "mention", offset: 3, length: 6 }],
      }),
    ],
  });
}

function link(): HTMLAnchorElement {
  const anchor = document.querySelector<HTMLAnchorElement>('.message[data-key="1"] a');
  if (!anchor) throw new Error("message link is not rendered");
  return anchor;
}

function altClick(anchor: HTMLElement): void {
  anchor.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true }),
  );
}

/** Every route a click can take towards opening: the opener plugin (browser)
 * and the t.me in-app chat open (wired as onlink → openLink → onopenchat). */
function openAttempts(): number {
  return vi.mocked(openUrl).mock.calls.length;
}

describe("Chat link copying", () => {
  it("Alt+Click copies the href, shows a toast and never opens the link", async () => {
    mountWithLink();
    await settle();

    altClick(link());
    await settle();

    expect(writes).toEqual(["https://example.com/x"]);
    expect(toastState.text).toBe("Ссылка скопирована");
    expect(openAttempts()).toBe(0);
  });

  it("a plain click does not copy and opens through openLink", async () => {
    mountWithLink();
    await settle();

    link().click();
    await settle();

    expect(writes).toEqual([]);
    expect(toastState.text).toBe("");
    expect(openAttempts()).toBe(1);
  });

  it("Alt+Click on an action link (href=\"#\") copies and opens nothing", async () => {
    mountWithMention();
    await settle();

    const anchor = link();
    expect(anchor.getAttribute("href")).toBe("#");
    altClick(anchor);
    await settle();

    expect(writes).toEqual([]);
    expect(toastState.text).toBe("");
    expect(openAttempts()).toBe(0);
  });

  it("Alt+Click strips tracking parameters before copying", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "https://example.com/item?utm_source=test&id=42" })],
      appSettings: {
        stripTrackingOnOpen: true,
        stripTrackingOnPaste: true,
        customTrackingParams: [],
        showSeconds: false,
      } as never,
    });
    await settle();

    altClick(link());
    await settle();

    expect(writes).toEqual(["https://example.com/item?id=42"]);
    expect(toastState.text).toBe("Ссылка скопирована");
    expect(openAttempts()).toBe(0);
  });

  it("right-click 'Копировать ссылку' copies the cleaned URL and shows toast", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "https://example.com/item?utm_source=test&ref=1" })],
      appSettings: {
        stripTrackingOnOpen: true,
        stripTrackingOnPaste: true,
        customTrackingParams: [],
        showSeconds: false,
      } as never,
    });
    await settle();

    const anchor = link();
    anchor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();

    const item = contextMenu.items.find((it) => it.label === "Копировать ссылку");
    expect(item).toBeDefined();
    item!.action();
    await settle();

    expect(writes).toEqual(["https://example.com/item?ref=1"]);
    expect(toastState.text).toBe("Ссылка скопирована");
  });
});
