import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { activateAccount, type PeerInfo } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";
import VoiceRecorder from "../../lib/VoiceRecorder.svelte";
import InfoPanel from "../InfoPanel.svelte";

function makePeerInfo(id: number): PeerInfo {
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
    media: [],
    telegramWarnings: null,
  };
}

beforeEach(() => {
  stubCommand("peer_info", makePeerInfo(7));
  stubCommand("contact_last_seen", null);
  // Keep the deferred last-seen request off the idle queue; it is irrelevant
  // here and a pending timer would only add noise to the Escape assertion.
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: undefined });
  Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: undefined });
  // happy-dom's own getUserMedia returns a stream-like object without the
  // track API; give the recorder a real one so it reaches the live state.
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn(), onended: null }] }),
    },
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InfoPanel Escape above a live voice recorder", () => {
  it("keeps the profile photo open while a confirmation above it owns Escape", async () => {
    activateAccount("111");
    stubCommand("peer_info", { ...makePeerInfo(7), photoId: "777" });
    stubCommand("avatar", "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=");
    const view = render(InfoPanel, {
      props: { peerId: 7, slot: "111", onclose: vi.fn(), onmuted: vi.fn() },
    });
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Открыть фотографию профиля" }));
    await settle();
    expect(view.container.querySelector(".viewer")).not.toBeNull();
    const modal = document.createElement("div");
    modal.className = "confirm";
    modal.style.zIndex = "99999";
    document.body.append(modal);
    try {
      await fireEvent.keyDown(document.body, { key: "Escape" });
      await settle();
      expect(view.container.querySelector(".viewer")).not.toBeNull();
    } finally {
      modal.remove();
    }
    await fireEvent.keyDown(document.body, { key: "Escape" });
    await settle();
    expect(view.container.querySelector(".viewer")).toBeNull();
  });

  it("closes the overlay panel and leaves the recording running", async () => {
    // The recorder is mounted first, as in Main (Chat owns it, the panel is
    // rendered above): its Escape listener sits on the window bubble phase.
    const onsend = vi.fn<(blob: Blob) => void>();
    const oncancel = vi.fn<() => void>();
    render(VoiceRecorder, { props: { onsend, oncancel } });
    await settle();
    expect(document.querySelector(".recorder .dot")).not.toBeNull();

    const onclose = vi.fn<() => void>();
    render(InfoPanel, {
      props: { peerId: 7, slot: "111", onclose, onmuted: vi.fn() },
    });
    await settle();
    expect(document.querySelector(".panel:not(.docked)")).not.toBeNull();

    // Dispatch from the document, not the window: a real key event travels
    // through the capture phase first, so the panel's handler must stop it
    // before the recorder's bubble listener sees it.
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    flushSync();
    await settle();

    expect(onclose).toHaveBeenCalledTimes(1);
    expect(oncancel).not.toHaveBeenCalled();
    // One layer peeled: the recording is still live underneath.
    expect(document.querySelector(".recorder")).not.toBeNull();
    expect(document.querySelector(".recorder .dot")).not.toBeNull();
  });
});