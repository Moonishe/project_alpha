import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync } from "svelte";
import { settings } from "../settings.svelte";
import StoriesViewerModal from "../StoriesViewerModal.svelte";
import { notifyOverlayMutationSubscribers } from "../overlay";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";
import type { PeerStoryGroup } from "../ipc";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

let visibility: DocumentVisibilityState;
function setVisibility(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
  flushSync();
}

beforeEach(() => {
  resetTauriMock();
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  stubCommand("story_media", "/tmp/story");
  stubCommand("stories_mark_read", true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function openStory(kind: "photo" | "video", twoStories = false, own = false) {
  const groups: PeerStoryGroup[] = [{
    peerId: 500, title: "Алиса", username: null, maxReadId: 0, unreadCount: 1,
    items: [{
      id: 1, peerId: 500, date: 1700000000, expireDate: 1700086400, kind,
      caption: "Story", duration: 0, pinned: false, closeFriends: false,
      mediaKey: kind === "photo" ? "1.jpg" : "1.webm",
      noforwards: false, out: own, viewsCount: null,
    }],
  }];
  if (twoStories) groups[0].items.push({ ...groups[0].items[0], id: 2, mediaKey: kind === "photo" ? "2.jpg" : "2.webm" });
  const onclose = vi.fn();
  const view = render(StoriesViewerModal, { props: { groups, initialPeerId: 500, slot: "acc1", onclose } });
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  return { ...view, onclose };
}

it.each(["photo", "video"] as const)("never acknowledges a late %s behind the screen mask", async (kind) => {
  const previous = settings.streamerMode;
  try {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const { container, onclose } = await openStory(kind);
    expect(callsOf("stories_mark_read")).toHaveLength(0);
    const el = container.querySelector<HTMLImageElement | HTMLVideoElement>(".stories-media")!;
    expect(el).not.toBeNull();
    settings.streamerMode = true;
    if (el instanceof HTMLVideoElement) {
      Object.defineProperty(el, "paused", { value: false });
      el.dispatchEvent(new Event("playing"));
    } else el.dispatchEvent(new Event("load"));
    flushSync();
    expect.soft(callsOf("stories_mark_read")).toHaveLength(0);
    expect.soft(onclose).toHaveBeenCalledTimes(1);
    expect.soft(container.querySelector(".stories-media")).toBeNull();
  } finally {
    settings.streamerMode = previous;
  }
});

it("ignores Back on the first paused story and lets the user retry a failed photo", async () => {
  const { container, getByLabelText, getByRole } = await openStory("photo");
  await fireEvent.click(getByLabelText("Пауза"));
  await fireEvent.keyDown(window, { key: "ArrowLeft" });
  expect.soft(container.querySelector('[aria-label="Продолжить"]')).toBeTruthy();
  const image = container.querySelector("img.stories-media")!;
  await fireEvent.error(image);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  await fireEvent.click(getByRole("button", { name: "Повторить" }));
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  const retry = container.querySelector("img.stories-media")!;
  expect(retry === image).toBe(false);
  const payload = { slot: "acc1", peerId: 500, storyId: 1, mediaKey: "1.jpg" };
  expect(callsOf("story_media").map((call) => call.args[0])).toStrictEqual([payload, { ...payload, refresh: true }]);
  expect(getByLabelText("Продолжить")).toBeTruthy();
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  await fireEvent.load(retry);
  expect(callsOf("stories_mark_read")).toHaveLength(1);
});

it("sanitizes story titles and captions before rendering", async () => {
  const groups: PeerStoryGroup[] = [{
    peerId: 500, title: "Али\u202Eса", username: null, maxReadId: 0, unreadCount: 1,
    items: [{
      id: 1, peerId: 500, date: 1700000000, expireDate: 1700086400, kind: "photo",
      caption: "Тест\u0301\u0301\u0301\u0301\u0301\u0301", duration: 0, pinned: false, closeFriends: false,
      mediaKey: "1.jpg", noforwards: false, out: false, viewsCount: null,
    }],
  }];
  const { container } = render(StoriesViewerModal, { props: { groups, initialPeerId: 500, slot: "acc1", onclose: vi.fn() } });
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  expect(container.querySelector(".stories-title")?.textContent).toBe("Алиса");
  expect(container.querySelector(".stories-caption")?.textContent).toBe("Тест\u0301\u0301");
  expect(container.textContent).not.toContain("\u202E");
});

it("keeps the selected story when a single explicit video refresh completes late", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const { container, getByLabelText, getByRole } = await openStory("video", true);
  await fireEvent.error(container.querySelector("video.stories-media")!);
  const request = deferredInvoke<string>("story_media");
  const retry = getByRole("button", { name: "Повторить" });
  retry.click();
  retry.click();
  flushSync();
  await fireEvent.click(getByLabelText("Следующая Story"));
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  const second = container.querySelector("video.stories-media")!;
  expect(second.getAttribute("src")).toBe("/tmp/story");
  request.resolve("/tmp/late");
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  expect(container.querySelector("video.stories-media") === second).toBe(true);
  expect(second.getAttribute("src")).toBe("/tmp/story");
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  const first = { slot: "acc1", peerId: 500, storyId: 1, mediaKey: "1.webm" };
  expect(callsOf("story_media").map((call) => call.args[0])).toStrictEqual([
    first, { ...first, refresh: true }, { ...first, storyId: 2, mediaKey: "2.webm" },
  ]);
});

it("reuses a pending decoder refresh when navigating away and back", async () => {
  const { container, getByLabelText, getByRole } = await openStory("photo", true);
  await fireEvent.error(container.querySelector("img.stories-media")!);
  const request = deferredInvoke<string>("story_media");
  await fireEvent.click(getByRole("button", { name: "Повторить" }));
  await fireEvent.click(getByLabelText("Следующая Story"));
  await vi.advanceTimersByTimeAsync(0);
  await fireEvent.click(getByLabelText("Предыдущая Story"));
  await vi.advanceTimersByTimeAsync(0);
  expect.soft(callsOf("story_media")).toHaveLength(3);
  expect.soft(container.querySelector("img.stories-media")).toBeNull();
  request.resolve("/tmp/refreshed");
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  expect(container.querySelector("img.stories-media")?.getAttribute("src")).toBe("/tmp/refreshed");
});

it("allows arrow navigation after a pause button click and reserves native video shortcuts", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const { container, getByLabelText } = await openStory("video", true);
  await fireEvent.keyDown(container.querySelector("video.stories-media")!, { key: "ArrowRight" });
  expect(callsOf("story_media")).toHaveLength(1);
  const pause = getByLabelText("Пауза");
  await fireEvent.click(pause);
  await fireEvent.keyDown(pause, { key: "ArrowRight" });
  await vi.advanceTimersByTimeAsync(0);
  expect(callsOf("story_media")).toHaveLength(2);
});

it("retries a missing story through the normal cache path", async () => {
  stubCommand("story_media", null);
  const { getByRole, container } = await openStory("photo");
  stubCommand("story_media", "/tmp/ready");
  await fireEvent.click(getByRole("button", { name: "Повторить" }));
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  expect(container.querySelector("img.stories-media")?.getAttribute("src")).toBe("/tmp/ready");
  const payload = { slot: "acc1", peerId: 500, storyId: 1, mediaKey: "1.jpg" };
  expect(callsOf("story_media").map((call) => call.args[0])).toStrictEqual([payload, payload]);
});

it("defers a hidden photo receipt and counts only visible time across repeated hides", async () => {
  const { container, onclose } = await openStory("photo");
  setVisibility("hidden");
  await fireEvent.load(container.querySelector("img.stories-media")!);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  setVisibility("visible");
  vi.advanceTimersByTime(2000);
  setVisibility("hidden");
  vi.advanceTimersByTime(9000);
  expect(onclose).not.toHaveBeenCalled();
  setVisibility("visible");
  expect(callsOf("stories_mark_read")).toHaveLength(1);
  vi.advanceTimersByTime(3400);
  expect(onclose).not.toHaveBeenCalled();
  vi.advanceTimersByTime(150);
  expect(onclose).toHaveBeenCalledOnce();
});

it("suspends the story and its receipt while the application is out of focus", async () => {
  const { container, onclose } = await openStory("photo");
  window.dispatchEvent(new Event("blur"));
  await fireEvent.load(container.querySelector("img.stories-media")!);
  vi.advanceTimersByTime(6000);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  expect(onclose).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("focus"));
  flushSync();
  expect(callsOf("stories_mark_read")).toHaveLength(1);
  vi.advanceTimersByTime(5600);
  expect(onclose).toHaveBeenCalledOnce();
});

it("waits for the security curtain to clear before starting a loaded photo", async () => {
  const { container, onclose } = await openStory("photo");
  const curtain = document.body.appendChild(document.createElement("div"));
  curtain.className = "security-curtain";
  try {
    await fireEvent.load(container.querySelector("img.stories-media")!);
    await vi.advanceTimersByTimeAsync(6000);
    expect(callsOf("stories_mark_read")).toHaveLength(0);
    expect(onclose).not.toHaveBeenCalled();
  } finally {
    curtain.remove();
  }
  await vi.advanceTimersByTimeAsync(10);
  expect(callsOf("stories_mark_read")).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5500);
  expect(onclose).toHaveBeenCalledOnce();
});

it("waits for the visible alert, ignoring dialogs hidden or made inert by a parent", async () => {
  const { container, onclose } = await openStory("photo");
  const wrapper = document.body.appendChild(document.createElement("div"));
  wrapper.className = "app-overlays-root";
  wrapper.innerHTML = '<section hidden><div role="alertdialog"></div></section><section><div role="alertdialog"></div></section>';
  try {
    await fireEvent.load(container.querySelector("img.stories-media")!);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(callsOf("stories_mark_read")).toHaveLength(0);
    expect(onclose).not.toHaveBeenCalled();
    wrapper.lastElementChild!.setAttribute("inert", "");
    await vi.advanceTimersByTimeAsync(1);
    expect(callsOf("stories_mark_read")).toHaveLength(1);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
  } finally {
    wrapper.remove();
  }
});

it("rechecks alertdialogs opened and closed deep inside an existing chat pane", async () => {
  const main = document.body.appendChild(document.createElement("main"));
  const overlays = main.appendChild(document.createElement("div"));
  overlays.className = "app-overlays-root";
  const pane = main.appendChild(document.createElement("section"));
  pane.className = "chat-pane";
  const deep = pane.appendChild(document.createElement("article"))
    .appendChild(document.createElement("div"));

  try {
    const { container, onclose } = await openStory("photo");
    await fireEvent.load(container.querySelector("img.stories-media")!);
    expect(callsOf("stories_mark_read")).toHaveLength(1);

    const alert = deep.appendChild(document.createElement("div"));
    alert.setAttribute("role", "alertdialog");
    notifyOverlayMutationSubscribers();
    await vi.advanceTimersByTimeAsync(6000);
    expect(onclose).not.toHaveBeenCalled();

    alert.remove();
    notifyOverlayMutationSubscribers();
    await vi.advanceTimersByTimeAsync(5500);
    expect(onclose).toHaveBeenCalledOnce();
  } finally {
    main.remove();
  }
});

it("reacts when an observed portal node changes its role to alertdialog", async () => {
  const overlays = document.body.appendChild(document.createElement("div"));
  overlays.className = "app-overlays-root";
  const dialog = overlays.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");

  try {
    const { container, onclose } = await openStory("photo");
    await fireEvent.load(container.querySelector("img.stories-media")!);
    dialog.setAttribute("role", "alertdialog");
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(onclose).not.toHaveBeenCalled();

    dialog.setAttribute("role", "dialog");
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(5500);
    expect(onclose).toHaveBeenCalledOnce();
  } finally {
    overlays.remove();
  }
});

it("uses the scoped overlay observer instead of watching the document body subtree", async () => {
  const observe = vi.spyOn(MutationObserver.prototype, "observe");
  await openStory("photo");
  expect(observe.mock.calls.some(([target, options]) => target === document.body && options?.subtree)).toBe(false);
});

it("does not mark one's own story as an incoming story", async () => {
  const { container } = await openStory("photo", false, true);
  await fireEvent.load(container.querySelector("img.stories-media")!);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
});

it("ignores Escape during IME composition", async () => {
  const { onclose } = await openStory("photo");
  await fireEvent.keyDown(window, { key: "Escape", isComposing: true });
  await fireEvent.keyDown(window, { key: "Escape", keyCode: 229 });
  expect(onclose).not.toHaveBeenCalled();
  await fireEvent.keyDown(window, { key: "Escape" });
  expect(onclose).toHaveBeenCalledOnce();
});

it("keeps focus in a newer viewer when the previous one unmounts", async () => {
  const trigger = document.body.appendChild(document.createElement("button"));
  try {
    trigger.focus();
    const first = await openStory("photo");
    const second = await openStory("photo");
    const focused = document.activeElement;
    expect(second.container.contains(focused)).toBe(true);
    first.unmount();
    expect(document.activeElement).toBe(focused);
  } finally {
    trigger.remove();
  }
});

it("defers a hidden video end until visible without replaying it", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const { container, onclose } = await openStory("video");
  setVisibility("hidden");
  await fireEvent.ended(container.querySelector("video")!);
  expect(onclose).not.toHaveBeenCalled();
  setVisibility("visible");
  expect(onclose).toHaveBeenCalledOnce();
  expect(play).toHaveBeenCalledOnce();
});

it("discards deferred and late end events when another story takes over", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const { container, onclose } = await openStory("video", true);
  const previous = container.querySelector("video")!;
  setVisibility("hidden");
  await fireEvent.ended(previous);
  await fireEvent.click(container.querySelector(".stories-nav.next")!);
  await vi.advanceTimersByTimeAsync(0);
  flushSync();
  const current = container.querySelector("video")!;
  expect(current).not.toBe(previous);
  setVisibility("visible");
  await fireEvent.ended(previous);
  expect(onclose).not.toHaveBeenCalled();
  expect(play).toHaveBeenCalledTimes(2);
  await fireEvent.ended(current);
  expect(onclose).toHaveBeenCalledOnce();
});

it("does not resume or acknowledge a story on delayed autoplay events after manual pause", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const { container, getByLabelText } = await openStory("video");
  const video = container.querySelector("video")!;
  let paused = true;
  Object.defineProperty(video, "paused", { get: () => paused });
  await fireEvent.click(getByLabelText("Пауза"));
  await fireEvent.play(video);
  await fireEvent.playing(video);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  expect(getByLabelText("Продолжить")).toBeTruthy();
  // Native media controls can resume independently of the header button.
  paused = false;
  await fireEvent.play(video);
  await fireEvent.playing(video);
  expect(callsOf("stories_mark_read")).toHaveLength(1);
  expect(getByLabelText("Пауза")).toBeTruthy();
});

it("stops hidden video, ignores late playing events and preserves manual pause", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const { container, unmount } = await openStory("video");
  const video = container.querySelector("video")!;
  expect(play).toHaveBeenCalledOnce();
  setVisibility("hidden");
  expect(pause).toHaveBeenCalled();
  await fireEvent.pause(video);
  await fireEvent.playing(video);
  expect(callsOf("stories_mark_read")).toHaveLength(0);
  setVisibility("visible");
  expect(play).toHaveBeenCalledTimes(2);
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(false);
  await fireEvent.playing(video);
  expect(callsOf("stories_mark_read")).toHaveLength(1);
  paused.mockReturnValue(true);
  await fireEvent.pause(video);
  setVisibility("hidden");
  setVisibility("visible");
  expect(play).toHaveBeenCalledTimes(2);
  setVisibility("hidden");
  unmount();
  setVisibility("visible");
  expect(video.hasAttribute("src")).toBe(false);
  expect(play).toHaveBeenCalledTimes(2);
});

it("announces story position, author, and caption via polite live region on auto-advance without progress chatter", async () => {
  const groups: PeerStoryGroup[] = [{
    peerId: 500, title: "Алиса", username: null, maxReadId: 0, unreadCount: 2,
    items: [
      {
        id: 1, peerId: 500, date: 1700000000, expireDate: 1700086400, kind: "photo",
        caption: "Первая подпись", duration: 0, pinned: false, closeFriends: false,
        mediaKey: "1.jpg", noforwards: false, out: false, viewsCount: null,
      },
      {
        id: 2, peerId: 500, date: 1700000060, expireDate: 1700086400, kind: "photo",
        caption: "Вторая подпись", duration: 0, pinned: false, closeFriends: false,
        mediaKey: "2.jpg", noforwards: false, out: false, viewsCount: null,
      },
    ],
  }];
  const onclose = vi.fn();
  const { container } = render(StoriesViewerModal, { props: { groups, initialPeerId: 500, slot: "acc1", onclose } });
  await vi.advanceTimersByTimeAsync(0);
  flushSync();

  const live = container.querySelector<HTMLElement>('[aria-live="polite"][aria-atomic="true"]')!;
  expect(live).not.toBeNull();
  expect(live.textContent).toBe("Алиса: Story 1 из 2. Первая подпись");

  await fireEvent.load(container.querySelector("img.stories-media")!);
  await vi.advanceTimersByTimeAsync(2000);
  flushSync();
  // Progress ticks must not alter the live announcement.
  expect(live.textContent).toBe("Алиса: Story 1 из 2. Первая подпись");

  await vi.advanceTimersByTimeAsync(3600);
  flushSync();
  expect(live.textContent).toBe("Алиса: Story 2 из 2. Вторая подпись");
  expect(onclose).not.toHaveBeenCalled();
});
