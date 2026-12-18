import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { activateAccount } from "../ipc";
import { settings } from "../settings.svelte";
import { settle } from "../test-setup/chat";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand } from "../test-setup/tauri";
import ProfilePhotoViewer from "../ProfilePhotoViewer.svelte";

const current = { id: "9223372036854775807", date: 1700000000 };
const older = { id: "456", date: 1600000000 };
const earliest = { id: "789", date: 1500000000 };
const page = { photos: [current, older], nextCursor: null, total: 2 };
const props = () => ({ peerId: 700, slot: "111", photoId: current.id, title: "Анна", onclose: vi.fn() });
const source = (node: HTMLElement) => node.querySelector("img")?.getAttribute("src");
const photo = (id: string) => "/test-photos/" + id + ".jpg";

beforeEach(() => {
  resetTauriMock();
  activateAccount("111");
  settings.streamerMode = false;
  stubCommand("avatar", "/test-photos/preview.jpg");
  stubCommand("profile_photos", page);
  stubCommand("profile_photo", ([args]: [{ photoId: string }]) => photo(args.photoId));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  settings.streamerMode = false;
});

describe("ProfilePhotoViewer", () => {
  it("loads the original, shows local date and supports arrow keys, focus trap and focus restoration", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const properties = props();
    const view = render(ProfilePhotoViewer, { props: properties });
    await settle();
    expect(document.activeElement).toBe(view.getByRole("dialog"));
    expect(source(view.container)).toBe(photo(current.id));
    expect(view.container.querySelector("time")?.dateTime).toBe(new Date(current.date * 1000).toISOString());
    expect(callsOf("profile_photo")[0].args[0]).toEqual({ peerId: 700, slot: "111", photoId: current.id, cursor: 0 });
    expect(view.getByText("1 из 2")).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: "Tab" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Закрыть" }));
    await fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await settle();
    expect(source(view.container)).toBe(photo(older.id));
    expect(view.container.querySelector("time")?.dateTime).toBe(new Date(older.date * 1000).toISOString());
    expect(view.getByText("2 из 2")).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    await settle();
    expect(source(view.container)).toBe(photo(current.id));
    expect(callsOf("profile_photo")).toHaveLength(2);
    await fireEvent.keyDown(document.body, { key: "Escape" });
    expect(properties.onclose).toHaveBeenCalledOnce();
    view.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("keeps focus in the dialog at both ends of the photo history", async () => {
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    const viewer = view.getByRole("dialog");
    for (const name of ["Следующая фотография", "Предыдущая фотография"]) {
      const step = view.getByRole("button", { name });
      step.focus();
      await fireEvent.click(step);
      await settle();
      expect(view.queryByRole("button", { name })).toBeNull();
      expect(document.activeElement).toBe(viewer);
    }
    await fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(view.getByRole("button", { name: "Закрыть" }));
  });

  it("keeps the focused arrow until the last photo and leaves unrelated controls focused", async () => {
    stubCommand("profile_photos", { photos: [current, older, earliest], total: 3, nextCursor: null });
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    const next = view.getByRole("button", { name: "Следующая фотография" });
    next.focus();
    await fireEvent.click(next);
    await settle();
    expect(document.activeElement).toBe(next);
    const close = view.getByRole("button", { name: "Закрыть" });
    close.focus();
    await fireEvent.keyDown(window, { key: "ArrowRight" });
    await settle();
    expect(document.activeElement).toBe(close);
    expect(view.getByText("3 из 3")).toBeTruthy();
  });

  it("keeps focus inside the dialog when a retry disappears", async () => {
    const history = deferredInvoke("profile_photos");
    const view = render(ProfilePhotoViewer, { props: props() });
    history.reject(new Error("retry"));
    await settle();
    const retry = view.getByRole("button", { name: "Повторить загрузку истории" });
    retry.focus();
    await fireEvent.click(retry);
    await settle();
    expect(view.getByText("1 из 2")).toBeTruthy();
    expect(document.activeElement).toBe(view.getByRole("dialog"));
  });

  it("keeps focus in the viewer at both zoom limits", async () => {
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    const viewer = view.getByRole("dialog");
    for (const name of ["Увеличить", "Уменьшить"]) {
      const control = view.getByRole("button", { name }) as HTMLButtonElement;
      control.focus();
      for (let step = 1; step <= 8; step++) {
        await fireEvent.click(control);
        expect(document.activeElement).toBe(step < 8 ? control : viewer);
      }
      expect(control.disabled).toBe(true);
    }
  });

  it.each([".backdrop", "img", "header button"])("closes with a single click on %s", async (selector) => {
    const properties = props();
    const view = render(ProfilePhotoViewer, { props: properties });
    await settle();
    await fireEvent.click(view.container.querySelector(selector)!);
    expect(properties.onclose).toHaveBeenCalledOnce();
  });

  it("resets zoom before closing the image and ignores the click generated by a swipe", async () => {
    const properties = props();
    const view = render(ProfilePhotoViewer, { props: properties });
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Увеличить" }));
    expect(view.getByText("150%")).toBeTruthy();
    await fireEvent.click(view.container.querySelector("img")!);
    expect(view.getByText("100%")).toBeTruthy();
    const stage = view.container.querySelector(".stage")!;
    await fireEvent.pointerDown(stage, { pointerId: 3, button: 0, clientX: 220, clientY: 10 });
    await fireEvent.pointerMove(stage, { pointerId: 3, clientX: 120, clientY: 10 });
    await fireEvent.pointerUp(stage, { pointerId: 3, clientX: 100, clientY: 10 });
    await fireEvent.click(stage, { detail: 1 });
    await settle();
    expect(source(view.container)).toBe(photo(older.id));
    expect(properties.onclose).not.toHaveBeenCalled();
  });

  it("handles a pinch, limits wheel zoom and resets the scale on the next slide", async () => {
    const properties = props();
    const view = render(ProfilePhotoViewer, { props: properties });
    await settle();
    const stage = view.container.querySelector(".stage")!;
    await fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    await fireEvent.pointerDown(stage, { pointerId: 2, button: 0, clientX: 140, clientY: 100 });
    await fireEvent.pointerMove(stage, { pointerId: 2, clientX: 240, clientY: 100 });
    expect(view.getByText("200%")).toBeTruthy();
    await fireEvent.pointerUp(stage, { pointerId: 2, clientX: 240, clientY: 100 });
    await fireEvent.pointerUp(stage, { pointerId: 1, clientX: 40, clientY: 100 });
    await fireEvent.click(stage, { detail: 1 });
    expect(properties.onclose).not.toHaveBeenCalled();
    expect(view.getByText("200%")).toBeTruthy();
    await fireEvent.wheel(stage, { deltaY: -10_000 });
    expect(view.getByText("500%")).toBeTruthy();
    await fireEvent.keyDown(document.body, { key: "ArrowRight" });
    await settle();
    expect(view.getByText("100%")).toBeTruthy();
    expect(source(view.container)).toBe(photo(older.id));
  });

  it("loads a larger preview while history stalls, then upgrades without losing zoom", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const history = deferredInvoke<typeof page>("profile_photos");
    const view = render(ProfilePhotoViewer, { props: props() });
    await vi.advanceTimersByTimeAsync(249);
    expect(callsOf("profile_photo")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(callsOf("profile_photo")[0].args[0]).toMatchObject({ cursor: null, photoId: current.id });
    expect(source(view.container)).toBe(photo(current.id));
    await fireEvent.click(view.getByRole("button", { name: "Увеличить" }));
    const original = deferredInvoke<string>("profile_photo");
    history.resolve(page);
    await settle();
    expect(callsOf("profile_photo")[1].args[0]).toMatchObject({ cursor: 0, photoId: current.id });
    expect(source(view.container)).toBe(photo(current.id));
    original.resolve("/test-photos/original.jpg");
    await settle();
    expect(source(view.container)).toBe("/test-photos/original.jpg");
    expect(view.getByText("150%")).toBeTruthy();
  });

  it("does not fetch a redundant avatar when history resolves quickly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    render(ProfilePhotoViewer, { props: props() });
    await vi.advanceTimersByTimeAsync(500);
    expect(callsOf("profile_photo")).toHaveLength(1);
    expect(callsOf("profile_photo")[0].args[0]).toMatchObject({ cursor: 0 });
  });

  it("does not let a late avatar replace a different slide", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const history = deferredInvoke<typeof page>("profile_photos");
    const direct = deferredInvoke<string>("profile_photo");
    const view = render(ProfilePhotoViewer, { props: props() });
    await vi.advanceTimersByTimeAsync(250);
    history.resolve(page);
    await settle();
    await fireEvent.keyDown(document.body, { key: "ArrowRight" });
    direct.resolve("/test-photos/late.jpg");
    await settle();
    expect(source(view.container)).toBe(photo(older.id));
  });

  it("does not infer a private picture's date from a different first photo", async () => {
    stubCommand("profile_photos", { photos: [older], total: 1, nextCursor: null });
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    expect(callsOf("profile_photo")[0].args[0]).toMatchObject({ cursor: null, photoId: current.id });
    expect(view.queryByText("Дата неизвестна")).toBeTruthy();
    expect(view.getByText("1 из 2")).toBeTruthy();
    expect(view.container.querySelector("time")).toBeNull();
    await fireEvent.click(view.getByRole("button", { name: "Следующая фотография" }));
    await settle();
    expect(source(view.container)).toBe(photo(older.id));
  });

  it("deduplicates pages and ignores responses belonging to another slide", async () => {
    const image = deferredInvoke<string>("profile_photo");
    const history = deferredInvoke<Omit<typeof page, "nextCursor"> & { nextCursor: number }>("profile_photos");
    stubCommand("profile_photos", { photos: [older, earliest], total: 3, nextCursor: null });
    const view = render(ProfilePhotoViewer, { props: props() });
    history.resolve({ ...page, total: 3, nextCursor: 2 });
    await settle();
    await fireEvent.click(view.getByRole("button", { name: "Следующая фотография" }));
    await settle();
    image.resolve(photo(current.id));
    await settle();
    expect(source(view.container)).toBe(photo(older.id));
    expect(callsOf("profile_photos")[1].args[0]).toMatchObject({ cursor: 2 });
    await fireEvent.click(view.getByRole("button", { name: "Следующая фотография" }));
    await settle();
    expect(view.getByText("3 из 3")).toBeTruthy();
    expect(source(view.container)).toBe(photo(earliest.id));
    expect(callsOf("profile_photo")[2].args[0]).toMatchObject({ cursor: 2, photoId: earliest.id });
  });

  it("keeps the current full photo when history fails and supports retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const history = deferredInvoke("profile_photos");
    const view = render(ProfilePhotoViewer, { props: props() });
    await vi.advanceTimersByTimeAsync(250);
    history.reject(new Error("unavailable"));
    await settle();
    expect(callsOf("profile_photo")).toHaveLength(1);
    expect(source(view.container)).toBe(photo(current.id));
    await fireEvent.click(view.getByText("Повторить загрузку истории"));
    await settle();
    expect(view.getByText("1 из 2")).toBeTruthy();
  });

  it("requests a new image URL if decoding the original failed", async () => {
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    await fireEvent.error(view.container.querySelector("img")!);
    await settle();
    expect(source(view.container)).toBe("/test-photos/preview.jpg");
    stubCommand("profile_photo", "/test-photos/recovered.jpg");
    await fireEvent.click(view.container.querySelector(".retry")!);
    await settle();
    expect(callsOf("profile_photo")).toHaveLength(2);
    expect(source(view.container)).toBe("/test-photos/recovered.jpg");
  });

  it("ignores a late response after account replacement", async () => {
    const image = deferredInvoke<string>("profile_photo");
    const view = render(ProfilePhotoViewer, { props: props() });
    await settle();
    activateAccount("222");
    image.resolve("/old-account.jpg");
    await settle();
    expect(source(view.container)).not.toBe("/old-account.jpg");
  });

  it("does not fetch photos while streamer mode is active", async () => {
    settings.streamerMode = true;
    const properties = props();
    const view = render(ProfilePhotoViewer, { props: properties });
    await settle();
    expect(callsOf("profile_photos")).toHaveLength(0);
    expect(callsOf("profile_photo")).toHaveLength(0);
    expect(view.container.querySelector("img")).toBeNull();
    expect(properties.onclose).toHaveBeenCalledOnce();
  });
});
