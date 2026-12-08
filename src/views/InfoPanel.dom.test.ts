import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount, type PeerInfo } from "../lib/ipc";
import { ICON_PATHS } from "../lib/iconPaths";
import { settings } from "../lib/settings.svelte";
import { toastState } from "../lib/notify.svelte";
import { onTestCleanup } from "../lib/test-setup/cleanup";
import { makeMessage } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../lib/test-setup/tauri";
import InfoPanel from "./InfoPanel.svelte";

function makePeerInfo(
  id: number,
  media: PeerInfo["media"] = [{ kind: "file", count: 1 }],
  overrides: Partial<PeerInfo> = {},
): PeerInfo {
  return {
    id,
    kind: "user",
    title: `Peer ${id}`,
    photoId: null,
    username: null,
    phone: null,
    about: "",
    members: null,
    online: null,
    birthday: null,
    commonChats: null,
    inviteLink: null,
    muted: false,
    media,
    telegramWarnings: null,
    ...overrides,
  };
}

function mountPanel(peerId = 7, options: { docked?: boolean; onmuted?: (muted: boolean) => void; onopenchat?: (target: { id: number }) => void } = {}) {
  const target = document.createElement("div");
  document.body.append(target);
  const view = render(InfoPanel, {
    target,
    props: {
      peerId,
      slot: "111",
      docked: options.docked ?? false,
      onclose: vi.fn(),
      onmuted: options.onmuted ?? vi.fn(),
      onopenchat: options.onopenchat,
    },
  });
  flushSync();
  onTestCleanup(view.unmount);
  return view;
}

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function buttonContaining(target: HTMLElement, text: string): HTMLButtonElement {
  const button = [...target.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text),
  );
  if (!button) throw new Error(`button containing ${text} is not rendered`);
  return button as HTMLButtonElement;
}

function setVisibility(value: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value,
  });
}

beforeEach(() => {
  activateAccount("111");
  settings.scamRegistryEnabled = false;
  settings.linkGuardMode = "warn";
  settings.linkGuardAllowlist = [];
  stubCommand("contact_last_seen", null);
  stubCommand("scam_registry_lookup", null);
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: undefined });
  Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: undefined });
});

describe("InfoPanel discussion and technical details", () => {
  const channelId = -1000000000123;
  const linkedDiscussion = { id: -1000000000456, title: "Discussion group", photoId: "987" };

  it("opens the linked group with its group identity and preserves the notification action", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel", linkedDiscussion }));
    const onopenchat = vi.fn();
    const view = mountPanel(channelId, { onopenchat });
    await settle();

    buttonContaining(view.container, "Обсуждение").click();

    expect(onopenchat).toHaveBeenCalledWith({ ...linkedDiscussion, kind: "group" });
    expect(buttonContaining(view.container, "Уведомления").disabled).toBe(false);
    expect(callsOf("set_muted")).toHaveLength(0);
    expect(callsOf("get_discussion_message")).toHaveLength(0);
  });

  it("ignores the linked-group button after its account is invalidated", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel", linkedDiscussion }));
    const onopenchat = vi.fn();
    const view = mountPanel(channelId, { onopenchat });
    await settle();

    activateAccount("");
    buttonContaining(view.container, "Обсуждение").click();

    expect(onopenchat).not.toHaveBeenCalled();
  });

  it("hides the discussion action when the channel has no reachable linked group", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], { kind: "channel" }));
    const view = mountPanel(channelId, { onopenchat: vi.fn() });
    await settle();

    expect(view.queryByRole("button", { name: "Обсуждение" })).toBeNull();
  });

  it("shows technical profile JSON and only copies the allowed profile fields", async () => {
    stubCommand("peer_info", makePeerInfo(channelId, [], {
      kind: "channel",
      phone: "1234567890",
      inviteLink: "https://t.me/+private-token",
      username: "example",
      members: 89,
      linkedDiscussion,
      technical: { rawId: "123", peerType: "channel", flags: ["verified", "broadcast"] },
    }));
    const copy = vi.fn(async (_value: string) => {});
    const clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue({ writeText: copy } as unknown as Clipboard);
    try {
      const view = mountPanel(channelId);
      await settle();
      const disclosure = view.getByText("Технические данные");
      disclosure.click();
      await settle();
      const preview = view.container.querySelector("pre")?.textContent;
      expect(preview).toBeTruthy();
      buttonContaining(view.container, "Копировать JSON").click();
      await settle();

      expect(copy).toHaveBeenCalledWith(preview);
      expect(JSON.parse(preview!)).toMatchObject({
        id: { raw: "123", botApi: "-1000000000123", type: "channel" },
        kind: "channel",
        username: "example",
        members: 89,
        flags: expect.arrayContaining(["verified", "broadcast"]),
        linkedDiscussion: { id: "-1000000000456", title: "Discussion group" },
      });
      expect(preview).not.toContain("1234567890");
      expect(preview).not.toContain("private-token");
    } finally {
      clipboard.mockRestore();
    }
  });
});

describe("InfoPanel deferred loading", () => {
  it("docks with profile summary only, then loads last-seen at idle and media on tab select", async () => {
    vi.useFakeTimers();
    stubCommand("peer_info", makePeerInfo(7));
    const view = mountPanel(7, { docked: true });
    await settle();

    expect(callsOf("peer_info")).toHaveLength(1);
    expect(callsOf("contact_last_seen")).toHaveLength(0);
    expect(callsOf("shared_media")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(1);
    expect(callsOf("shared_media")).toHaveLength(0);

    buttonContaining(view.container, "Файлы").click();
    await settle();
    expect(callsOf("shared_media")).toHaveLength(1);
  });

  it("does not start the idle last-seen request while the document is hidden", async () => {
    vi.useFakeTimers();
    setVisibility("hidden");
    stubCommand("peer_info", makePeerInfo(7));
    mountPanel(7, { docked: true });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(0);

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(callsOf("contact_last_seen")).toHaveLength(1);
  });

  it("retries a failed shared-media page instead of marking it done", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    const failed = deferredInvoke("shared_media");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.container.textContent).toContain("Нет связи с Telegram");
    expect(view.container.textContent).not.toContain("Пусто");

    const retried = deferredInvoke("shared_media");
    buttonContaining(view.container, "Повторить").click();
    retried.resolve([makeMessage(10, { kind: "file", fileName: "retry.txt" })]);
    await settle();

    expect(callsOf("shared_media")).toHaveLength(2);
    expect(view.container.textContent).toContain("retry.txt");
  });

  it("retries a failed profile-summary request", async () => {
    const failed = deferredInvoke<PeerInfo>("peer_info");
    const view = mountPanel();
    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.container.textContent).toContain("Нет связи с Telegram");

    const retried = deferredInvoke<PeerInfo>("peer_info");
    buttonContaining(view.container, "Повторить").click();
    retried.resolve(makePeerInfo(7));
    await settle();

    expect(callsOf("peer_info")).toHaveLength(2);
    expect(view.container.textContent).toContain("Peer 7");
  });
});

describe("InfoPanel stale responses and busy guards", () => {
  it("does not publish a mute response captured for the previous peer", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId);
    });
    const pending = deferredInvoke<void>("set_muted");
    const onmuted = vi.fn();
    const view = mountPanel(7, { onmuted });
    await settle();

    buttonContaining(view.container, "Уведомления").click();
    await view.rerender({ peerId: 8 });
    await settle();
    pending.resolve(undefined);
    await settle();

    expect(onmuted).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain("Peer 8");
    expect(view.container.textContent).toContain("Уведомления: Вкл.");
  });

  it("allows only one save for a message while the request is pending", async () => {
    stubCommand("peer_info", makePeerInfo(7));
    stubCommand("shared_media", [makeMessage(10, { kind: "file", fileName: "one.txt" })]);
    const pending = deferredInvoke<string>("save_file");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();

    const save = view.container.querySelector<HTMLButtonElement>("button.item.file");
    expect(save).not.toBeNull();
    save!.click();
    flushSync();
    save!.click();
    await settle();
    expect(callsOf("save_file")).toHaveLength(1);

    pending.resolve("C:/Downloads/one.txt");
    await settle();
    expect(view.container.textContent).toContain("Сохранено");
  });

  it("does not apply an old save completion to the same message id on a new peer", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId);
    });
    stubCommand("shared_media", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return [makeMessage(10, { peerId: payload.peerId, kind: "file", fileName: `peer-${payload.peerId}.txt` })];
    });
    const pending = deferredInvoke<string>("save_file");
    const view = mountPanel();
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    view.container.querySelector<HTMLButtonElement>("button.item.file")!.click();
    await settle();

    await view.rerender({ peerId: 8 });
    await settle();
    buttonContaining(view.container, "Файлы").click();
    await settle();
    expect(view.container.textContent).toContain("peer-8.txt");

    pending.resolve("C:/Downloads/peer-7.txt");
    await settle();
    expect(view.container.textContent).not.toContain("Сохранено");
  });
});

describe("InfoPanel warnings, Scam Registry, and Link Guard", () => {
  it("renders distinct Telegram scam and fake indicators when both are true", async () => {
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], { telegramWarnings: { scam: true, fake: true } }),
    );
    const view = mountPanel(7);
    await settle();

    expect(view.container.textContent).toContain("Метка Telegram: Мошенничество (Scam)");
    expect(view.container.textContent).toContain("Метка Telegram: Фейк (Fake)");
  });

  it("looks up local Scam Registry only when enabled and routes evidenceUrl via Link Guard", async () => {
    stubCommand("peer_info", makePeerInfo(7, []));
    stubCommand("scam_registry_lookup", {
      userId: "7",
      sourceId: "scam-db",
      evidenceUrl: "https://bit.ly/evidence-7",
      expiresAt: 1_900_000_000,
    });

    const disabledView = mountPanel(7);
    await settle();
    expect(callsOf("scam_registry_lookup")).toHaveLength(0);
    disabledView.unmount();

    settings.scamRegistryEnabled = true;
    const enabledView = mountPanel(7);
    await settle();
    expect(callsOf("scam_registry_lookup")).toHaveLength(1);
    expect(enabledView.container.textContent).toContain("Есть запись в scam-db");

    const evidenceBtn = buttonContaining(enabledView.container, "https://bit.ly/evidence-7");
    evidenceBtn.focus();
    evidenceBtn.click();
    await settle();

    const dialog = enabledView.container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    buttonContaining(dialog as HTMLElement, "Открыть").click();
    await settle();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://bit.ly/evidence-7",
    });
  });

  it("extracts textUrl entities in Links tab, prompts on mismatch, restores focus, and resets on peer switch", async () => {
    stubCommand("peer_info", (args: unknown[]) => {
      const payload = args[0] as { peerId: number };
      return makePeerInfo(payload.peerId, [{ kind: "link", count: 1 }], {
        inviteLink: "https://t.me/+invite7",
      });
    });
    stubCommand("shared_media", [
      makeMessage(10, {
        text: "Проверьте https://bank.com для входа",
        entities: [
          {
            kind: "textUrl",
            offset: "Проверьте ".length,
            length: "https://bank.com".length,
            target: "https://evil.example/login?utm_source=tg&step=1",
          },
        ],
      }),
    ]);

    const view = mountPanel(7);
    await settle();
    buttonContaining(view.container, "Ссылки").click();
    await settle();

    const linkBtn = buttonContaining(view.container, "https://bank.com");
    expect(view.container.textContent).toContain("https://evil.example/login");
    linkBtn.focus();
    linkBtn.click();
    await settle();

    const dialog = view.container.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("evil.example");
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    buttonContaining(dialog as HTMLElement, "Отмена").click();
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(linkBtn);
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    // Re-open confirmation and switch peer while dialog is open -> resets without opening.
    linkBtn.click();
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).not.toBeNull();

    await view.rerender({ peerId: 8 });
    await settle();
    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(0);

    // Invite link goes through open_checked_external_url when allowed.
    buttonContaining(view.container, "https://t.me/+invite7").click();
    await settle();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://t.me/+invite7",
    });
  });

  it("respects linkGuardMode and linkGuardAllowlist in InfoPanel", async () => {
    stubCommand(
      "peer_info",
      makePeerInfo(7, [], { inviteLink: "https://bit.ly/safe-invite" }),
    );
    settings.linkGuardMode = "warn";
    settings.linkGuardAllowlist = ["bit.ly"];

    const view = mountPanel(7);
    await settle();
    buttonContaining(view.container, "https://bit.ly/safe-invite").click();
    await settle();

    expect(view.container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(callsOf("open_checked_external_url")).toHaveLength(1);
    expect(callsOf("open_checked_external_url")[0].args[0]).toEqual({
      url: "https://bit.ly/safe-invite",
    });
  });

  it("displays the numeric profile ID next to the profile name and copies it on click", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      stubCommand("peer_info", makePeerInfo(1930060042, [], { kind: "user", title: "Alex" }));

      const view = mountPanel(1930060042);
      await settle();

      const pill = view.container.querySelector(".profile-name .hero-id-pill") as HTMLButtonElement | null;
      expect(pill).not.toBeNull();
      expect(pill?.textContent?.trim()).toBe("1930060042");
      expect(pill?.querySelector("path")?.getAttribute("d")).toBe(ICON_PATHS.copy);

      pill?.click();
      await settle();
      expect(writeText).toHaveBeenCalledWith("1930060042");
      expect(pill?.querySelector("path")?.getAttribute("d")).toBe(ICON_PATHS["check-circle"]);
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });

  it("falls back from malformed technical.rawId and stays clean when clipboard rejects", async () => {
    const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      stubCommand(
        "peer_info",
        makePeerInfo(1930060042, [], {
          kind: "user",
          title: "Alex",
          technical: {
            rawId: "not-a-number",
            peerType: "user",
            flags: [],
          },
        }),
      );

      const view = mountPanel(1930060042);
      await settle();

      const pill = view.container.querySelector(".profile-name .hero-id-pill") as HTMLButtonElement | null;
      expect(pill?.textContent?.trim()).toBe("1930060042");

      const seqBefore = toastState.seq;
      pill?.click();
      await settle();
      expect(writeText).toHaveBeenCalledWith("1930060042");
      expect(pill?.textContent?.trim()).toBe("1930060042");
      expect(toastState.seq).toBeGreaterThan(seqBefore);
      expect(toastState.kind).toBe("error");
      expect(toastState.text).toContain("Не удалось скопировать");
    } finally {
      if (prevClipboard) {
        Object.defineProperty(navigator, "clipboard", prevClipboard);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });
});
