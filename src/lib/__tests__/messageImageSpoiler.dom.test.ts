import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { flushSync, tick } from "svelte";
import MessageImage from "../MessageImage.svelte";
import { forgetMediaUrls } from "../ipc";
import { settings } from "../settings.svelte";
import { makeMessage } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
vi.mock("../ipc", async (original) => ({
  ...await original<typeof import("../ipc")>(),
  sizedImageUrl: vi.fn(async (url: string) => url),
}));

const observers: { callback: IntersectionObserverCallback; elements: Element[]; options: IntersectionObserverInit }[] = [];
class TestObserver {
  elements: Element[] = [];
  constructor(public callback: IntersectionObserverCallback, public options: IntersectionObserverInit = {}) { observers.push(this); }
  observe(element: Element) { this.elements.push(element); }
  unobserve(element: Element) { this.elements = this.elements.filter((item) => item !== element); }
  disconnect() { this.elements = []; }
}
function enter() {
  for (const observer of observers) {
    observer.callback(observer.elements.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry), observer as unknown as IntersectionObserver);
  }
}
async function settle() { await tick(); flushSync(); await Promise.resolve(); }

beforeEach(() => {
  observers.length = 0;
  forgetMediaUrls();
  vi.stubGlobal("IntersectionObserver", TestObserver);
  settings.autoloadImages = true;
  settings.autoplayGifs = true;
  stubCommand("message_image", "asset://spoiler-photo.jpg");
  stubCommand("message_file", "asset://spoiler-video.mp4");
});
afterEach(() => { cleanup(); forgetMediaUrls(); vi.unstubAllGlobals(); });

describe("media spoiler", () => {
  it("does not fetch or open media before reveal, then loads the scoped preview and opens on a second click", async () => {
    const onopen = vi.fn();
    const view = render(MessageImage, { props: { message: makeMessage(701, { kind: "photo", imageW: 800, imageH: 600, mediaSpoiler: true }), slot: "111", onopen } });
    enter(); await settle();
    const button = view.getByRole("button", { name: "Показать скрытое медиа" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector("img, video")).toBeNull();
    expect(callsOf("message_image")).toHaveLength(0);
    expect(callsOf("message_file")).toHaveLength(0);
    await fireEvent.click(button);
    expect(onopen).not.toHaveBeenCalled();
    enter(); await vi.waitFor(() => expect(callsOf("message_image")).toHaveLength(1));
    expect(callsOf("message_image")[0].args[0]).toMatchObject({ slot: "111", peerId: 7, messageId: 701 });
    await vi.waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
    await fireEvent.click(button);
    expect(onopen).toHaveBeenCalledWith("asset://spoiler-photo.jpg");
  });

  it("reveals through the native keyboard action and conceals a new account identity", async () => {
    const message = makeMessage(702, { kind: "gif", playable: true, mediaSpoiler: true });
    const view = render(MessageImage, { props: { message, slot: "111", onopen: vi.fn() } });
    enter(); await settle();
    const button = view.getByRole("button", { name: "Показать скрытое медиа" });
    button.focus(); await userEvent.keyboard("{Enter}");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // No observer entry after reveal: switching slots must not start either transfer.
    await view.rerender({ message, slot: "222", onopen: vi.fn() });
    enter(); await settle();
    expect(view.getByRole("button", { name: "Показать скрытое медиа" }).getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector("img, video")).toBeNull();
    expect(callsOf("message_file")).toHaveLength(0);
    expect(callsOf("message_image")).toHaveLength(0);
  });
});
