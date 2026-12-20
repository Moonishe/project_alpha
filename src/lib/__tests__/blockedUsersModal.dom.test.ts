vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import BlockedUsersModal from "../BlockedUsersModal.svelte";
import { settings } from "../settings.svelte";
import { callsOf, stubCommand } from "../test-setup/tauri";

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("BlockedUsersModal", () => {
  beforeEach(() => {
    settings.hideBotsInBlacklist = true;
    stubCommand("moderation_blocked_details", () => [
      { id: 101, name: "Alice", username: "alice", isBot: false, blockedDate: 300 },
      { id: 202, name: "SpamBot", username: "spam_bot", isBot: true, blockedDate: 200 },
      { id: 303, name: "Bob", username: null, isBot: false, blockedDate: 100 },
    ]);
    stubCommand("moderation_set_peer_blocked", () => ({
      peers: [202, 303],
      revision: 2,
      ready: true,
    }));
  });

  it("hides bots by default, shows hidden-bot count, reveals bots on click, and unblocks", async () => {
    render(BlockedUsersModal, { props: { slot: "1", onclose: () => {} } });
    await settle();

    expect(document.querySelector(".bu-count-pill")?.textContent?.trim()).toBe("2");
    expect(document.body.textContent).toContain("Alice");
    expect(document.body.textContent).toContain("Bob");
    expect(document.body.textContent).not.toContain("SpamBot");
    expect(document.querySelector(".bu-hidden-banner")?.textContent).toContain("Скрыто ботов: 1");

    await fireEvent.click(document.querySelector<HTMLButtonElement>(".bu-link-btn")!);
    await settle();
    expect(document.querySelector(".bu-count-pill")?.textContent?.trim()).toBe("3");
    expect(document.body.textContent).toContain("SpamBot");

    const search = document.querySelector<HTMLInputElement>(".bu-search")!;
    await fireEvent.input(search, { target: { value: "alice" } });
    await settle();
    expect(document.querySelectorAll(".bu-row")).toHaveLength(1);

    await fireEvent.click(document.querySelector<HTMLButtonElement>(".bu-unblock-btn")!);
    await settle();
    expect(callsOf("moderation_set_peer_blocked")).toHaveLength(1);
    expect(document.querySelectorAll(".bu-row")).toHaveLength(0);
  });

  it("renders grapheme-safe avatar initials without splitting surrogate pairs or ZWJ emoji (U2)", async () => {
    stubCommand("moderation_blocked_details", () => [
      { id: 401, name: "🦊 Fox", username: null, isBot: false, blockedDate: 400 },
      { id: 402, name: "👩‍💻 Dev", username: null, isBot: false, blockedDate: 300 },
      { id: 403, name: "🇷🇺 User", username: null, isBot: false, blockedDate: 200 },
      { id: 404, name: "е\u0308жик", username: null, isBot: false, blockedDate: 100 },
    ]);
    render(BlockedUsersModal, { props: { slot: "1", onclose: () => {} } });
    await settle();

    const avatars = [...document.querySelectorAll(".bu-avatar")].map((el) => el.textContent?.trim());
    expect(avatars).toEqual(["🦊", "👩‍💻", "🇷🇺", "Е\u0308"]);
    for (const a of avatars) {
      expect(a).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
