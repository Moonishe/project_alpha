import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/svelte";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
}));

import { contextMenu } from "../../lib/menu.svelte";
import { toastState } from "../../lib/notify.svelte";
import { settings } from "../../lib/settings.svelte";
import { clickSend, mountChat, settle, typeDraft } from "../../lib/test-setup/chat";
import { makeMessage, makeSettings } from "../../lib/test-setup/fixtures";
import { callsOf } from "../../lib/test-setup/tauri";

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
  return callsOf("open_checked_external_url").length;
}

describe("Chat link copying", () => {
  it.each([
    [true, "https://example.com/sub/token?plain=1"],
    [false, "https://example.com/sub/token?utm_source=test&plain=1"],
  ])("copies a forwarded monospace URL on click with tracking cleanup set to %s", async (stripTrackingOnOpen, expected) => {
    const url = "https://example.com/sub/token?utm_source=test&plain=1";
    const prefix = "Ваша ссылка:\n";
    mountChat({
      slot: "111",
      cached: [makeMessage(1, {
        fwdName: "Bot",
        text: `${prefix}${url}`,
        entities: [
          { kind: "bold", offset: 0, length: prefix.length - 1 },
          { kind: "code", offset: prefix.length, length: url.length },
        ],
      })],
      appSettings: makeSettings({ stripTrackingOnOpen }),
    });
    await settle();

    const copyButton = document.querySelector<HTMLButtonElement>('.message[data-key="1"] button.code');
    expect(copyButton?.textContent).toBe(url);
    copyButton!.click();
    await waitFor(() => expect(writes).toEqual([expected]));
    await settle();

    expect(writes).toEqual([expected]);
    expect(toastState.text).toBe("Ссылка скопирована");
    expect(openAttempts()).toBe(0);
  });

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
    await waitFor(() => expect(writes).toEqual(["https://example.com/item?id=42"]));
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
    expect(item?.icon).toBe("link");
    expect(contextMenu.items.find((it) => it.label === "Открыть ссылку")?.icon).toBe("open");
    expect(contextMenu.items.find((it) => it.label === "Проверить ссылки")?.icon).toBe("shield");
    item!.action();
    await waitFor(() => expect(writes).toEqual(["https://example.com/item?ref=1"]));
    await settle();

    expect(writes).toEqual(["https://example.com/item?ref=1"]);
    expect(toastState.text).toBe("Ссылка скопирована");
  });

  it("mismatched textUrl opens Link Guard alertdialog, restores focus on Отмена, and opens only on Открыть", async () => {
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1, {
          text: "https://good.com",
          entities: [
            {
              kind: "textUrl",
              offset: 0,
              length: "https://good.com".length,
              target: "https://evil.test/phish",
            },
          ],
        }),
      ],
    });
    await settle();

    const anchor = link();
    expect(anchor.textContent).toBe("https://good.com");
    expect(anchor.getAttribute("href")).toBe("https://evil.test/phish");

    anchor.focus();
    expect(document.activeElement).toBe(anchor);

    anchor.click();
    await settle();

    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(openAttempts()).toBe(0);

    const cancelBtn = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Отмена",
    );
    expect(cancelBtn).toBeDefined();
    cancelBtn!.click();
    await settle();

    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(openAttempts()).toBe(0);
    expect(document.activeElement).toBe(anchor);

    anchor.click();
    await settle();

    const dialog2 = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog2).not.toBeNull();
    expect(openAttempts()).toBe(0);

    const openBtn = [...dialog2!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Открыть",
    );
    expect(openBtn).toBeDefined();
    openBtn!.click();
    await settle();

    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(openAttempts()).toBe(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://evil.test/phish",
    });
  });

  it("cleanUrlsOnSend strips tracking parameters before putting text in the queue", async () => {
    const prev = settings.cleanUrlsOnSend;
    settings.cleanUrlsOnSend = true;
    try {
      mountChat({
        slot: "111",
        cached: [],
      });
      await settle();

      typeDraft("see https://example.com/item?utm_source=test&id=42 now");
      clickSend();
      await waitFor(() => expect(callsOf("submit_outgoing")).toHaveLength(1));
      await settle();

      const sent = callsOf("submit_outgoing");
      expect(sent).toHaveLength(1);
      expect(sent[0].args[0]).toMatchObject({
        submission: { body: "see https://example.com/item?id=42 now" },
      });
    } finally {
      settings.cleanUrlsOnSend = prev;
    }
  });
});
