import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { render, fireEvent, waitFor } from "@testing-library/svelte";
import {
  layerOpen,
  foreignLayerOpen,
  modalOpen,
  overlayAboveDrawerOpen,
  layerAboveCompactSearchOpen,
  layerAboveBirthdaysOpen,
} from "../overlay";
import { api } from "../ipc";
import QrProfileModal from "../QrProfileModal.svelte";
import StoriesViewerModal from "../StoriesViewerModal.svelte";
import InstantViewModal from "../InstantViewModal.svelte";

describe("roadmap modals & security invariants", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each([".iv-modal", ".stories-modal", ".qr-profile-modal"])(
    "registers %s across all 6 overlay.ts layer lists",
    (selector) => {
      const el = document.createElement("div");
      el.className = selector.slice(1);
      document.body.appendChild(el);
      expect(layerOpen()).toBe(true);
      expect(foreignLayerOpen()).toBe(true);
      expect(modalOpen()).toBe(true);
      expect(overlayAboveDrawerOpen()).toBe(true);
      expect(layerAboveCompactSearchOpen()).toBe(true);
      expect(layerAboveBirthdaysOpen()).toBe(true);
      el.remove();
    },
  );

  it("QrProfileModal renders SVG strictly via <img data:image/svg+xml> (no inline SVG injection) and closes on Escape", async () => {
    const spy = vi
      .spyOn(api, "renderUsernameQr")
      .mockResolvedValue('<svg xmlns="http://www.w3.org/2000/svg" width="280" height="280"><rect width="10" height="10"/></svg>');
    const onclose = vi.fn();
    const { getByAltText, getByRole, container } = render(QrProfileModal, {
      props: { username: "@alpha_user", displayTitle: "Alpha", onclose },
    });

    await waitFor(() => {
      const img = getByAltText("QR-код для @alpha_user") as HTMLImageElement;
      expect(img.tagName).toBe("IMG");
      expect(img.src.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    });
    expect(spy).toHaveBeenCalledWith("alpha_user", "#e2ecff", "#111827");
    expect(container.querySelector(".qrp-frame svg")).toBeNull();

    await fireEvent.click(getByRole("radio", { name: /Светлая/i }));
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("alpha_user", "#0f172a", "#ffffff");
    });

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("StoriesViewerModal blocks storiesMarkRead in ghost mode and gates public open when warnWithoutGhost is set", async () => {
    vi.spyOn(api, "storyMedia").mockResolvedValue("/tmp/alice-story.jpg");
    const readSpy = vi.spyOn(api, "storiesMarkRead").mockResolvedValue(true);
    const groups = [
      {
        peerId: 42,
        title: "Alice",
        username: "alice",
        maxReadId: 0,
        unreadCount: 1,
        items: [
          {
            id: 7,
            peerId: 42,
            date: 1_700_000_000,
            expireDate: 1_700_086_400,
            caption: "Hello story",
          mediaKey: "31.jpg",
            kind: "photo" as const,
            duration: 0,
            pinned: false,
            closeFriends: false,
            noforwards: false,
            out: false,
            viewsCount: 12,
          },
        ],
      },
    ];

    // Ghost mode ON: shows badge, never sends read receipt.
    const ghostRender = render(StoriesViewerModal, {
      props: { groups, initialPeerId: 42, slot: "1", ghostStories: true, warnWithoutGhost: true, onclose: vi.fn() },
    });
    expect(ghostRender.getByText(/Ghost/i)).toBeTruthy();
    await waitFor(() => expect(api.storyMedia).toHaveBeenCalledWith(42, 7, "1", "31.jpg"));
    expect(readSpy).not.toHaveBeenCalled();
    ghostRender.unmount();

    // Ghost mode OFF + warnWithoutGhost ON: shows confirmation before fetching/marking read.
    const pubRender = render(StoriesViewerModal, {
      props: { groups, initialPeerId: 42, slot: "1", ghostStories: false, warnWithoutGhost: true, onclose: vi.fn() },
    });
    expect(pubRender.getByText(/Открыть Story публично/i)).toBeTruthy();
    expect(readSpy).not.toHaveBeenCalled();
    await fireEvent.click(pubRender.getByRole("button", { name: "Смотреть" }));
    const pubImg = await waitFor(() => {
      const node = pubRender.container.querySelector("img.stories-media");
      expect(node).not.toBeNull();
      return node as HTMLImageElement;
    });
    // Must not mark publicly read before the story media actually loads.
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockResolvedValueOnce(false);
    await fireEvent.load(pubImg);
    await waitFor(() => expect(readSpy).toHaveBeenCalledTimes(1));
    await pubRender.rerender({ groups: [{ ...groups[0], items: [{ ...groups[0].items[0], mediaKey: "32.jpg" }] }] });
    await waitFor(() => expect(api.storyMedia).toHaveBeenCalledWith(42, 7, "1", "32.jpg"));
    const replaced = await waitFor(() => {
      const node = pubRender.container.querySelector("img.stories-media");
      expect(node).not.toBeNull();
      return node as HTMLImageElement;
    });
    await fireEvent.load(replaced);
    await waitFor(() => expect(readSpy).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(readSpy).toHaveBeenCalledWith(42, 7, "1"));
    pubRender.unmount();
  });

  it("InstantViewModal renders graceful unavailable state when backend returns null", async () => {
    vi.spyOn(api, "loadInstantView").mockResolvedValue(null);
    const { findByText } = render(InstantViewModal, {
      props: { url: "https://example.com/post", slot: "1", onclose: vi.fn(), onlink: vi.fn() },
    });
    expect(await findByText(/Instant View недоступен/i)).toBeTruthy();
  });
});
