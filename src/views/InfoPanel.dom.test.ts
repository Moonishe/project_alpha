import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { PeerInfo } from "../lib/ipc";
import { onTestCleanup } from "../lib/test-setup/cleanup";
import { makeMessage } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../lib/test-setup/tauri";
import InfoPanel from "./InfoPanel.svelte";

function makePeerInfo(id: number, media: PeerInfo["media"] = [{ kind: "file", count: 1 }]): PeerInfo {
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
  };
}

function mountPanel(peerId = 7, options: { docked?: boolean; onmuted?: (muted: boolean) => void } = {}) {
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
  stubCommand("contact_last_seen", null);
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: undefined });
  Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: undefined });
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
