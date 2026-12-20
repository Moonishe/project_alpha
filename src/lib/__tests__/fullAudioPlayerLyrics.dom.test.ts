import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import FullAudioPlayerModal from "../FullAudioPlayerModal.svelte";
import { lyricsTrackKey, syncedLyricsStore } from "../syncedLyrics";

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  syncedLyricsStore.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  syncedLyricsStore.clear();
});

describe("FullAudioPlayerModal synced lyrics", () => {
  it("prefers syncedLyrics over plainLyrics, highlights active line by position, seeks on click, and reuses shared cache", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plainLyrics: "Unsynced fallback text",
        syncedLyrics: [
          "[ti: Demo Song]",
          "[00:05.00]First lyric line",
          "[00:15.50]Second lyric line",
          "[00:30.00]Third lyric line",
        ].join("\n"),
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const onseek = vi.fn();
    const view = render(FullAudioPlayerModal, {
      props: {
        title: "Demo Song",
        artist: "Demo Artist",
        allowLyrics: true,
        position: 2,
        duration: 120,
        ontoggle: vi.fn(),
        onseek,
        onrate: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    // Strictly click-only lookup.
    expect(fetchMock).not.toHaveBeenCalled();

    const lyricsBtn = view.getByRole("button", { name: "Текст песни" });
    await fireEvent.click(lyricsBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settle();

    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".fap-lyric-line")];
    expect(buttons).toHaveLength(3);
    expect(document.querySelector(".fap-lyrics pre")).toBeNull();
    // Position 2s is before first lyric (5s) -> none active yet.
    expect(document.querySelector(".fap-lyric-line.active")).toBeNull();

    // Advance playback to 16s -> second line active.
    await view.rerender({ position: 16 });
    await settle();
    expect(buttons[1].classList.contains("active")).toBe(true);
    expect(buttons[1].getAttribute("aria-current")).toBe("true");
    expect(buttons[0].getAttribute("aria-current")).toBeNull();

    // Clicking third line seeks playback to 30s.
    await fireEvent.click(buttons[2]);
    expect(onseek).toHaveBeenCalledWith(30);

    // Re-mounting the same track reuses syncedLyricsStore without issuing another fetch.
    view.unmount();
    expect(syncedLyricsStore.get(lyricsTrackKey("Demo Artist", "Demo Song"))?.synced).toHaveLength(3);

    render(FullAudioPlayerModal, {
      props: {
        title: "Demo Song",
        artist: "Demo Artist",
        allowLyrics: true,
        position: 31,
        duration: 120,
        ontoggle: vi.fn(),
        onseek,
        onrate: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const cachedActive = document.querySelector<HTMLButtonElement>(".fap-lyric-line.active");
    expect(cachedActive?.textContent).toContain("Third lyric line");
  });

  it("falls back to plainLyrics when syncedLyrics is absent or unparseable", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        plainLyrics: "Plain verse line one\nPlain verse line two",
        syncedLyrics: "not valid lrc",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const view = render(FullAudioPlayerModal, {
      props: {
        title: "Plain Song",
        artist: "Plain Artist",
        allowLyrics: true,
        position: 10,
        duration: 100,
        ontoggle: vi.fn(),
        onseek: vi.fn(),
        onrate: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    await fireEvent.click(view.getByRole("button", { name: "Текст песни" }));
    await waitFor(() => expect(document.querySelector(".fap-lyrics pre")).not.toBeNull());
    expect(document.querySelector(".fap-lyrics pre")?.textContent).toContain("Plain verse line one");
    expect(document.querySelectorAll(".fap-lyric-line")).toHaveLength(0);
  });
});
