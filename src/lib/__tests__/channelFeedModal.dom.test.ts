import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import ChannelFeedModal from "../ChannelFeedModal.svelte";
import type { FeedPost } from "../ipc";
import { saveSettings, settings } from "../settings.svelte";
import { callsOf, resetTauriMock, stubCommand } from "../test-setup/tauri";

function makePost(overrides: Partial<FeedPost> & { id: number }): FeedPost {
  const peerId = overrides.peerId ?? -10010;
  return {
    peerId,
    peerTitle: overrides.peerTitle ?? "Tech News",
    peerPhotoId: null,
    isLocal: overrides.isLocal ?? false,
    message: {
      id: overrides.id,
      peerId,
      senderId: peerId,
      senderName: overrides.peerTitle ?? "Tech News",
      date: overrides.message?.date ?? 1_700_000_000 + overrides.id,
      text: overrides.message?.text ?? `Post ${overrides.id}`,
      kind: overrides.message?.kind ?? "text",
      outgoing: false,
      edited: false,
      imageW: 0,
      imageH: 0,
      fileName: "",
      fileSize: 0,
      playable: false,
      groupedId: null,
      reactions: [],
      duration: 0,
      entities: [],
      web: null,
      replyToId: null,
      deleted: false,
      deletedAt: null,
      mediaPath: null,
      ephemeral: false,
      forwards: overrides.message?.forwards ?? 0,
    },
  };
}

describe("ChannelFeedModal", () => {
  beforeEach(() => {
    resetTauriMock();
  });

  afterEach(() => {
    cleanup();
  });

  it("loads feed, filters locally, paginates with keyset cursor, and opens clicked posts", async () => {
    const firstPage: FeedPost[] = Array.from({ length: 40 }, (_, i) =>
      makePost({
        id: 200 - i,
        peerId: i === 0 ? -10020 : -10010,
        peerTitle: i === 0 ? "Local Mirror" : "Tech News",
        isLocal: i === 0,
        message: {
          ...makePost({ id: 200 - i }).message,
          date: 1_700_001_000 - i * 10,
          text: i === 0 ? "Breaking release" : `News item ${i}`,
          forwards: i === 0 ? 12 : 0,
        },
      }),
    );
    const secondPage: FeedPost[] = [
      makePost({ id: 50, peerId: -10010, peerTitle: "Tech News", isLocal: false }),
    ];

    const feedSpy = vi.fn().mockReturnValueOnce(firstPage).mockReturnValueOnce(secondPage);
    stubCommand("channel_feed", () => feedSpy());

    const onopenpost = vi.fn();
    const onclose = vi.fn();
    render(ChannelFeedModal, { props: { accountSlot: "0", onopenpost, onclose } });

    await waitFor(() => expect(screen.getByText("Breaking release")).toBeTruthy());
    expect(screen.getByText("Локальный")).toBeTruthy();

    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), {
      target: { value: "Breaking" },
    });
    expect(screen.queryByText("News item 1")).toBeNull();
    expect(screen.getByText("Breaking release")).toBeTruthy();

    await fireEvent.input(screen.getByPlaceholderText("Поиск по ленте…"), {
      target: { value: "" },
    });

    await fireEvent.click(screen.getByRole("button", { name: "Показать ещё" }));
    await waitFor(() => expect(callsOf("channel_feed")).toHaveLength(2));
    expect(callsOf("channel_feed")[1].args[0]).toMatchObject({
      slot: "0",
      limit: 40,
      beforeDate: firstPage[39].message.date,
      beforeId: firstPage[39].message.id,
      beforePeerId: firstPage[39].peerId,
      peerId: null,
    });

    await fireEvent.click(screen.getByText("Breaking release"));
    expect(onopenpost).toHaveBeenCalledWith(firstPage[0]);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("reloads channel_feed with peerId=null when switching from a single channel to a category", async () => {
    settings.feedCategories = [{ id: "cat-b", name: "CatB", emoji: "🛰️", peerIds: [-10020] }];
    saveSettings();

    const chA = makePost({
      id: 10,
      peerId: -10010,
      peerTitle: "Channel A",
      message: { ...makePost({ id: 10 }).message, text: "Alpha post" },
    });
    const chB = makePost({
      id: 20,
      peerId: -10020,
      peerTitle: "Channel B",
      message: { ...makePost({ id: 20 }).message, text: "Beta post" },
    });

    stubCommand("channel_feed", (args: unknown[]) => {
      const req = args[0] as { peerId?: number | null };
      if (req.peerId === -10010) return [chA];
      return [chA, chB];
    });

    render(ChannelFeedModal, {
      props: { accountSlot: "0", onopenpost: vi.fn(), onclose: vi.fn() },
    });

    await waitFor(() => expect(screen.getByText("Alpha post")).toBeTruthy());
    const tabs = screen.getByRole("tablist", { name: "Фильтр по каналу" });
    const chanABtn = [...tabs.querySelectorAll("button")].find((b) => b.textContent?.includes("Channel A"))!;
    await fireEvent.click(chanABtn);

    await waitFor(() =>
      expect(callsOf("channel_feed").some((c) => (c.args[0] as { peerId?: number | null }).peerId === -10010)).toBe(true),
    );
    expect(screen.queryByText("Beta post")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "🛰️ CatB" }));
    await waitFor(() => expect(screen.getByText("Beta post")).toBeTruthy());
    const lastReq = callsOf("channel_feed").at(-1)!.args[0] as { peerId?: number | null };
    expect(lastReq.peerId).toBeNull();
  });
});
