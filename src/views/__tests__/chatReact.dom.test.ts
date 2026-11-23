import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { toastState } from "../../lib/notify.svelte";
import { contextMenu } from "../../lib/menu.svelte";
import { click, messageElement, mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { lastCallOf, stubCommand } from "../../lib/test-setup/tauri";

/** One message with one reaction pill, as the backend draws it. */
function mountWithPill(emoji: string) {
  mountChat({
    slot: "111",
    cached: [
      makeMessage(1, {
        outgoing: true,
        reactions: [{ emoji, count: 1, mine: false }],
      }),
    ],
  });
}

describe("Chat reaction errors", () => {
  it("shows a toast, not the sticky banner, when the server wants Premium", async () => {
    stubCommand("react", () =>
      Promise.reject({ code: "PREMIUM_ACCOUNT_REQUIRED", message: "PREMIUM_ACCOUNT_REQUIRED" }),
    );
    mountWithPill("👍");
    await settle();

    click('.message[data-key="1"] .reaction');
    await settle();

    expect(toastState.text).toBe("Для этой реакции нужен Telegram Premium.");
    expect(document.querySelector(".chat .error")).toBeNull();
    // The optimistic pill is rolled back.
    expect(document.querySelector('.message[data-key="1"] .reaction.mine')).toBeNull();
  });

  it("localizes REACTIONS_TOO_MANY into the same toast", async () => {
    stubCommand("react", () =>
      Promise.reject({ code: "REACTIONS_TOO_MANY", message: "REACTIONS_TOO_MANY" }),
    );
    mountWithPill("🔥");
    await settle();

    click('.message[data-key="1"] .reaction');
    await settle();

    expect(toastState.text).toBe("Слишком много разных реакций на это сообщение.");
    expect(document.querySelector(".chat .error")).toBeNull();
  });

  it("keeps the banner for failures that are not about the reaction itself", async () => {
    stubCommand("react", () => Promise.reject({ code: "NETWORK", message: "NETWORK" }));
    mountWithPill("❤");
    await settle();

    click('.message[data-key="1"] .reaction');
    await settle();

    expect(document.querySelector(".chat .error")?.textContent).toContain("Нет связи с Telegram");
  });

  it("still sends a plain quick emoji unchanged (QUICK is not premium-gated)", async () => {
    mountWithPill("😁");
    await settle();

    click('.message[data-key="1"] .reaction');
    await settle();

    expect(lastCallOf("react")?.args[0]).toMatchObject({ emoji: "😁", messageId: 1, peerId: 7 });
    expect(document.querySelector(".chat .error")).toBeNull();
  });

  it("shows free standard reactions 😁 and 😱 (not 😂/😮) in the context menu strip by default", async () => {
    mountWithPill("👍");
    await settle();

    messageElement(1).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await settle();

    const emojis = contextMenu.strip?.emojis ?? [];
    expect(emojis).toContain("😁");
    expect(emojis).toContain("😱");
    expect(emojis).not.toContain("😂");
    expect(emojis).not.toContain("😮");
  });
});