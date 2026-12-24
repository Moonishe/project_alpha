import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import ProfileMusic from "../lib/ProfileMusic.svelte";
import { claimChatPlayback, stopChatPlayback } from "../lib/chatPlayback";
import {
  accountJobIsCurrent, activateAccount, startAccountJob,
  type ProfileMusicPage, type ProfileTrack,
} from "../lib/ipc";
import * as peerTint from "../lib/peerTint";
import { onTestCleanup } from "../lib/test-setup/cleanup";
import { callsOf, deferredInvoke, stubCommand } from "../lib/test-setup/tauri";

const first: ProfileTrack = {
  id: "9007199254740992", title: "Маяк", artist: "Море", duration: 90, cover: null, position: 2,
};
const second: ProfileTrack = {
  ...first, id: "9007199254740993", title: "Бриз", artist: "Ветер", position: 5,
};
const third: ProfileTrack = { ...first, id: "33", title: "Штиль", position: 10 };
const elements: TestAudio[] = [];

// Keep the real player, IPC adapter, artwork component and shared audio owner.
// happy-dom has no decoder, so expose only the media events used by the player.
class TestAudio {
  src = "";
  paused = true;
  ended = false;
  duration = NaN;
  currentTime = 0;
  onloadedmetadata: (() => void) | null = null;
  ontimeupdate: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  onwaiting: (() => void) | null = null;
  onpause: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { elements.push(this); }
  play = vi.fn(async () => { this.paused = false; });
  pause = vi.fn(() => { this.paused = true; this.onpause?.(); });
  removeAttribute = vi.fn((name: string) => { if (name === "src") this.src = ""; });
  load = vi.fn();
}

function mountMusic(peerId = 7, track = first) {
  const job = startAccountJob("111");
  const view = render(ProfileMusic, { props: {
    slot: job.slot, peerId, first: track, current: () => accountJobIsCurrent(job),
  } });
  onTestCleanup(view.unmount);
  flushSync();
  return view;
}

async function settle() {
  for (let i = 0; i < 4; i++) {
    await tick();
    flushSync();
  }
}

function visibility(value: "hidden" | "visible") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
  document.dispatchEvent(new Event("visibilitychange"));
  flushSync();
}

function expectDisposed(audio: TestAudio) {
  expect(audio.paused).toBe(true);
  expect(audio.src).toBe("");
  expect(audio.removeAttribute).toHaveBeenCalledWith("src");
  expect(audio.load).toHaveBeenCalledTimes(1);
  expect([audio.onplaying, audio.onended, audio.onwaiting, audio.onpause, audio.onerror,
    audio.onloadedmetadata, audio.ontimeupdate]).toEqual(Array(7).fill(null));
}

beforeEach(() => {
  activateAccount("111");
  elements.length = 0;
  vi.stubGlobal("Audio", TestAudio);
  vi.stubGlobal("IntersectionObserver", undefined);
  onTestCleanup(() => { stopChatPlayback(); vi.unstubAllGlobals(); });
  stubCommand("profile_music_url", "blob:mock-song");
  stubCommand("profile_music", { tracks: [first, second], nextOffset: null, total: 2 });
});

describe("ProfileMusic playback", () => {
  it("plays on demand, seeks before and after metadata, and resumes the same element", async () => {
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    expect(callsOf("profile_music_url")).toHaveLength(0);
    expect(callsOf("profile_music")).toHaveLength(0);
    expect(callsOf("profile_artwork")).toHaveLength(0);
    cover.click();
    await settle();
    expect(callsOf("profile_music_url")[0].args[0]).toEqual({
      slot: "111", peerId: 7, documentId: first.id, position: 2,
    });
    const [audio] = elements;
    expect(audio.src).toBe("blob:mock-song");
    expect(cover.getAttribute("aria-label")).toBe("Пауза «Маяк»");
    expect(view.container.querySelector(".meter")?.getAttribute("aria-hidden")).toBe("true");
    const slider = view.getByRole("slider", { name: "Перемотать трек" }) as HTMLInputElement;
    slider.value = "46";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(audio.currentTime).toBe(0);
    audio.duration = 132;
    audio.onloadedmetadata?.();
    flushSync();
    expect(audio.currentTime).toBe(46);
    // Seek belongs to the same header row, not a second block below it.
    expect(slider.closest(".now-playing")).toBe(cover.parentElement);
    const description = document.getElementById(slider.getAttribute("aria-describedby")!);
    expect(description?.textContent).toContain(first.artist);
    expect(description?.querySelector("button, [tabindex]")).toBeNull();
    expect(view.getByRole("button", { name: "Открыть плейлист" }).contains(slider)).toBe(false);
    expect(slider.max).toBe("132");
    audio.currentTime = 66;
    audio.ontimeupdate?.();
    await settle();
    expect(slider.getAttribute("aria-valuetext")).toBe("1:06 из 2:12");
    expect(slider.style.getPropertyValue("--range-fill")).toBe("0.5");
    slider.value = "80.5";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(audio.currentTime).toBe(80.5);
    cover.click();
    flushSync();
    expect(audio.paused).toBe(true);
    expect(cover.getAttribute("aria-label")).toBe("Продолжить «Маяк»");
    expect(view.container.querySelector(".meter")).toBeNull();
    cover.click();
    await settle();
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(callsOf("profile_music_url")).toHaveLength(1);
    view.unmount();
    expectDisposed(audio);
  });

  it("cancels a pending URL without reviving playback on a late response", async () => {
    const url = deferredInvoke<string>("profile_music_url");
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    cover.click();
    flushSync();
    expect(cover.getAttribute("aria-label")).toBe("Отменить загрузку «Маяк»");
    cover.click();
    url.resolve("blob:cancelled");
    await settle();
    expect(elements).toHaveLength(0);
    expect(cover.getAttribute("aria-label")).toBe("Слушать «Маяк»");
  });

  it("releases chat audio immediately and yields to a newer chat before its own URL arrives", async () => {
    const view = mountMusic();
    const url = deferredInvoke<string>("profile_music_url");
    const chat = vi.fn();
    const newer = vi.fn();
    claimChatPlayback(chat);
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    expect(chat).toHaveBeenCalledTimes(1);
    claimChatPlayback(newer);
    url.resolve("blob:old");
    await settle();
    expect(elements).toHaveLength(0);
    view.unmount();
    expect(newer).not.toHaveBeenCalled();
    stopChatPlayback();
    expect(newer).toHaveBeenCalledTimes(1);
  });

  it("disposes a live player on hide and cannot start in the background from a late URL", async () => {
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    cover.click();
    await settle();
    visibility("hidden");
    expectDisposed(elements[0]);
    expect(view.queryByRole("slider")).toBeNull();
    visibility("visible");
    expect(callsOf("profile_music_url")).toHaveLength(1);
    const url = deferredInvoke<string>("profile_music_url");
    cover.click();
    visibility("hidden");
    url.resolve("blob:hidden");
    await settle();
    expect(elements).toHaveLength(1);
    expect(cover.getAttribute("aria-label")).toBe("Слушать «Маяк»");
  });

  it("rejects late playback and playlist updates after an account round trip", async () => {
    const page = deferredInvoke<ProfileMusicPage>("profile_music");
    const url = deferredInvoke<string>("profile_music_url");
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    view.getByRole("button", { name: "Открыть плейлист" }).click();
    cover.click();
    activateAccount("222");
    activateAccount("111");
    url.resolve("blob:stale");
    page.resolve({ tracks: [second], total: 1, nextOffset: null });
    await settle();
    expect(elements).toHaveLength(0);
    expect(view.queryByText(second.title)).toBeNull();
    cover.click();
    await settle();
    expect(callsOf("profile_music_url")).toHaveLength(1);
  });

  it("disposes audio on an account change and ignores queued media events", async () => {
    const view = mountMusic();
    view.getByRole("button", { name: "Открыть плейлист" }).click();
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    await settle();
    const [audio] = elements;
    const staleEnd = audio.onended;
    const staleError = audio.onerror;
    activateAccount("222");
    expectDisposed(audio);
    staleEnd?.();
    staleError?.();
    await settle();
    expect(view.queryByText(/Не удалось воспроизвести/)).toBeNull();
    expect(callsOf("profile_music_url")).toHaveLength(1);
  });

  it("lets a newly mounted peer keep control when the old request rejects", async () => {
    const url = deferredInvoke<string>("profile_music_url");
    const old = mountMusic();
    old.getByRole("button", { name: "Слушать «Маяк»" }).click();
    old.unmount();
    const view = mountMusic(8, second);
    view.getByRole("button", { name: "Слушать «Бриз»" }).click();
    await settle();
    url.reject(new Error("late error"));
    await settle();
    expect(elements).toHaveLength(1);
    expect(callsOf("profile_music_url")[1].args[0]).toEqual({
      peerId: 8, slot: "111", documentId: second.id, position: second.position,
    });
    expect(view.queryByText(/Не удалось воспроизвести/)).toBeNull();
    expect(elements[0].paused).toBe(false);
    stopChatPlayback();
    expectDisposed(elements[0]);
  });

  it("retries URL and decoder failures without keeping stale audio elements", async () => {
    const url = deferredInvoke<string>("profile_music_url");
    const view = mountMusic();
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    url.reject(new Error("network"));
    await settle();
    expect(view.getByRole("status").textContent).toContain("Не удалось воспроизвести трек");
    expect(elements).toHaveLength(0);
    view.getByRole("button", { name: "Повторить" }).click();
    await settle();
    elements[0].onerror?.();
    flushSync();
    expectDisposed(elements[0]);
    view.getByRole("button", { name: "Повторить" }).click();
    await settle();
    expect(view.queryByRole("status")).toBeNull();
    expect(callsOf("profile_music_url")).toHaveLength(3);
    expect(elements[1].paused).toBe(false);
  });

  it("ignores a delayed play rejection after selecting a different song", async () => {
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    view.getByRole("button", { name: "Открыть плейлист" }).click();
    cover.click();
    await settle();
    const [previous] = elements;
    cover.click();
    flushSync();
    let reject!: (reason: Error) => void;
    const started = new Promise<void>((_, fail) => { reject = fail; });
    previous.play.mockReturnValueOnce(started);
    cover.click();
    flushSync();
    expect(cover.getAttribute("aria-label")).toBe("Отменить загрузку «Маяк»");
    view.getByRole("button", { name: "Слушать «Бриз», Ветер" }).click();
    await settle();
    expectDisposed(previous);
    reject(new Error("interrupted by new source"));
    await settle();
    expect(cover.getAttribute("aria-label")).toBe("Пауза «Бриз»");
    expect(elements[1].paused).toBe(false);
    expect(view.queryByRole("status")).toBeNull();
  });

  it("handles a failed play promise and creates a fresh audio element on retry", async () => {
    const view = mountMusic();
    const cover = view.getByRole("button", { name: "Слушать «Маяк»" });
    cover.click();
    await settle();
    cover.click();
    flushSync();
    elements[0].play.mockRejectedValueOnce(new Error("decoder unavailable"));
    cover.click();
    await settle();
    expectDisposed(elements[0]);
    view.getByRole("button", { name: "Повторить" }).click();
    await settle();
    expect(cover.getAttribute("aria-label")).toBe("Пауза «Маяк»");
    expect(elements[1].paused).toBe(false);
  });

  it("abandons a stalled URL and restarts the deadline when audio buffers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const url = deferredInvoke<string>("profile_music_url");
    const view = mountMusic();
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    vi.advanceTimersByTime(40_000);
    flushSync();
    view.getByRole("button", { name: "Повторить" }).click();
    await settle();
    url.resolve("blob:stale");
    await settle();
    expect(elements).toHaveLength(1);
    const [audio] = elements;
    audio.onwaiting?.();
    vi.advanceTimersByTime(39_999);
    audio.onplaying?.();
    vi.advanceTimersByTime(40_000);
    expect(audio.paused).toBe(false);
    audio.onwaiting?.();
    vi.advanceTimersByTime(40_000);
    flushSync();
    expectDisposed(audio);
    expect(view.getByRole("status").textContent).toContain("Не удалось воспроизвести");
  });
});

describe("ProfileMusic playlist and artwork", () => {
  it("deduplicates overlapping pages, refuses a repeated offset and advances on ended", async () => {
    const firstPage = deferredInvoke<ProfileMusicPage>("profile_music");
    stubCommand("profile_music", { tracks: [second, third], total: 12, nextOffset: 9 });
    const view = mountMusic();
    const list = view.getByRole("button", { name: "Открыть плейлист" });
    list.click();
    flushSync();
    list.click();
    list.click();
    flushSync();
    expect(callsOf("profile_music")).toHaveLength(1);
    expect(view.getByRole("status").textContent).toContain("Загружаем музыку");
    firstPage.resolve({ tracks: [first, second, first], total: 12, nextOffset: 9 });
    await settle();
    view.getByRole("button", { name: "Ещё треки" }).click();
    await settle();
    expect(callsOf("profile_music").map((call) => call.args[0])).toEqual([
      { slot: "111", peerId: 7, offset: 0 }, { slot: "111", peerId: 7, offset: 9 },
    ]);
    expect(view.queryByRole("button", { name: "Ещё треки" })).toBeNull();
    expect(view.getAllByRole("button", { name: /^Слушать «.+», / })).toHaveLength(3);
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    await settle();
    elements[0].onended?.();
    await settle();
    expectDisposed(elements[0]);
    expect(view.getByRole("button", { name: "Пауза «Бриз», Ветер" }).getAttribute("aria-current")).toBe("true");
    expect(callsOf("profile_music_url")[1].args[0]).toMatchObject({ documentId: second.id, position: 5 });
    elements[1].onended?.();
    await settle();
    elements[2].onended?.();
    await settle();
    expectDisposed(elements[2]);
    expect(elements).toHaveLength(3);
    expect(view.queryByRole("slider")).toBeNull();
  });

  it("retries playlist failures at the same position and shows the final empty result", async () => {
    const page = deferredInvoke<ProfileMusicPage>("profile_music");
    const view = mountMusic();
    const open = view.getByRole("button", { name: "Открыть плейлист" });
    open.click();
    page.reject(new Error("offline"));
    await settle();
    expect(view.getByRole("status").textContent).toContain("Плейлист недоступен");
    stubCommand("profile_music", { tracks: [], total: 0, nextOffset: null });
    view.getByRole("button", { name: "Повторить" }).click();
    await settle();
    expect(view.getByRole("status").textContent).toContain("Нет доступных треков");
    expect(callsOf("profile_music")[1].args[0]).toEqual(callsOf("profile_music")[0].args[0]);
    open.click();
    open.click();
    expect(callsOf("profile_music")).toHaveLength(2);
  });

  it("ignores a late tint from the previous song and falls back on an undecodable cover", async () => {
    let resolve!: (value: string) => void;
    const pending = new Promise<string>((done) => { resolve = done; });
    const tint = vi.spyOn(peerTint, "extractImageDominantHex").mockReturnValueOnce(pending).mockResolvedValue("#226644");
    const songA = { ...first, cover: first.id };
    const songB = { ...second, cover: second.id };
    stubCommand("profile_music", { tracks: [songA, songB], total: 2, nextOffset: null });
    stubCommand("profile_artwork", "blob:art-first");
    const view = mountMusic(7, songA);
    await settle();
    const panel = view.getByRole("region", { name: "Музыка профиля" });
    const image = panel.querySelector("img")!;
    expect(image.getAttribute("src")).toBe("blob:art-first");
    image.dispatchEvent(new Event("load"));
    expect(tint).toHaveBeenCalledWith("blob:art-first", expect.any(String));
    view.getByRole("button", { name: "Открыть плейлист" }).click();
    await settle();
    stubCommand("profile_artwork", "blob:art-second");
    view.getByRole("button", { name: "Слушать «Бриз», Ветер" }).click();
    await settle();
    const next = panel.querySelector("img")!;
    expect(next.getAttribute("src")).toBe("blob:art-second");
    expect(callsOf("profile_artwork")[1].args[0]).toMatchObject({ slot: "111", peerId: 7, documentId: second.id });
    next.dispatchEvent(new Event("load"));
    await settle();
    expect(panel.style.getPropertyValue("--album-color")).toBe("#226644");
    resolve("#ff0011");
    await settle();
    expect(panel.style.getPropertyValue("--album-color")).toBe("#226644");
    next.dispatchEvent(new Event("error"));
    flushSync();
    expect(panel.querySelector("img")).toBeNull();
    expect(elements[0].paused).toBe(false);
  });

  it("does not fetch cover art while hidden and drops a stale result after hiding", async () => {
    const cover = deferredInvoke<string>("profile_artwork");
    visibility("hidden");
    const view = mountMusic(7, { ...first, cover: first.id });
    await settle();
    expect(callsOf("profile_artwork")).toHaveLength(0);
    visibility("visible");
    expect(callsOf("profile_artwork")).toHaveLength(1);
    visibility("hidden");
    cover.resolve("blob:hidden-cover");
    await settle();
    expect(view.container.querySelector("img")).toBeNull();
    stubCommand("profile_artwork", () => { throw new Error("missing art"); });
    visibility("visible");
    await settle();
    expect(callsOf("profile_artwork")).toHaveLength(2);
    expect(view.container.querySelector("img")).toBeNull();
    view.getByRole("button", { name: "Слушать «Маяк»" }).click();
    await settle();
    expect(elements[0].paused).toBe(false);
  });

  it("ignores showTracks clicks once the account job is no longer current", async () => {
    const view = mountMusic();
    activateAccount("222");
    view.getByRole("button", { name: "Открыть плейлист" }).click();
    await settle();
    expect(view.container.querySelector(".playlist")).toBeNull();
    expect(callsOf("profile_music")).toHaveLength(0);
  });
});
