import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { api, type ProfileCommonGroupsPage } from "../ipc";
import { settings } from "../settings.svelte";
import { settle } from "../test-setup/chat";
import ProfileCommonGroups from "../ProfileCommonGroups.svelte";

const first = { id: -29, title: "Книжный клуб", photoId: null };
const second = { id: -1000000000029, title: "Супергруппа", photoId: null };
const page = { groups: [first], nextMaxId: 29 };
const last = { groups: [second], nextMaxId: null };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const toggle = () => button(/Общие группы/);
const show = (current = () => true, onopenchat = vi.fn()) => render(ProfileCommonGroups, {
  props: { slot: "111", peerId: 22, count: 2, current, onopenchat },
});
const deferred = () => {
  let resolve!: (page: ProfileCommonGroupsPage) => void;
  const promise = new Promise<ProfileCommonGroupsPage>((done) => { resolve = done; });
  return { promise, resolve };
};

describe("common groups on a user profile", () => {
  const streamerBefore = settings.streamerMode;
  beforeEach(() => {
    settings.streamerMode = false;
    vi.spyOn(api, "profileCommonGroups").mockResolvedValue(page);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    settings.streamerMode = streamerBefore;
  });

  it("waits for expansion, pages by bare ID, merges distinct dialogs and opens the right group", async () => {
    const visit = vi.fn();
    vi.mocked(api.profileCommonGroups).mockResolvedValueOnce(page).mockResolvedValueOnce({
      groups: [first, { ...second, title: "Супер\u202eгруппа" }], nextMaxId: 29,
    });
    show(() => true, visit);
    expect(api.profileCommonGroups).not.toHaveBeenCalled();
    await fireEvent.click(toggle());
    await settle();
    expect(api.profileCommonGroups).toHaveBeenCalledExactlyOnceWith(22, "111", 0);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const more = button("Показать ещё");
    more.focus();
    await fireEvent.click(more, { detail: 0 });
    await settle();
    expect(api.profileCommonGroups).toHaveBeenLastCalledWith(22, "111", 29);
    expect(screen.getAllByRole("button", { name: first.title })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Показать ещё" })).toBeNull();
    expect(document.activeElement).toBe(button(second.title));
    await fireEvent.click(button(second.title));
    expect(visit).toHaveBeenCalledExactlyOnceWith({ ...second, kind: "group" });
    await fireEvent.click(toggle());
    expect(screen.queryByText(second.title)).toBeNull();
    await fireEvent.click(toggle());
    expect(button(first.title)).toBeTruthy();
    expect(api.profileCommonGroups).toHaveBeenCalledTimes(2);
  });

  it("does not let an older request update a new visit or a different slot", async () => {
    const pending = deferred();
    vi.mocked(api.profileCommonGroups).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(last);
    const view = show();
    await fireEvent.click(toggle());
    await view.rerender({ slot: "222", peerId: 23 });
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await fireEvent.click(toggle());
    pending.resolve(page);
    await settle();
    expect(api.profileCommonGroups).toHaveBeenLastCalledWith(23, "222", 0);
    expect(screen.queryByText(first.title)).toBeNull();
    expect(button(second.title)).toBeTruthy();
  });

  it("hides names, invalidates in-flight replies and restarts after streamer mode", async () => {
    const pending = deferred();
    vi.mocked(api.profileCommonGroups).mockResolvedValueOnce(page).mockReturnValueOnce(pending.promise);
    show();
    await fireEvent.click(toggle());
    await settle();
    await fireEvent.click(button("Показать ещё"));
    settings.streamerMode = true;
    await settle();
    expect(screen.queryByText(first.title)).toBeNull();
    expect(screen.queryByText("Общие группы")).toBeNull();
    pending.resolve(last);
    settings.streamerMode = false;
    await settle();
    expect(screen.queryByText(second.title)).toBeNull();
    await fireEvent.click(toggle());
    expect(api.profileCommonGroups).toHaveBeenLastCalledWith(22, "111", 0);
  });

  it("keeps earlier rows and retries the same cursor after a failure", async () => {
    vi.mocked(api.profileCommonGroups).mockResolvedValueOnce(page).mockRejectedValueOnce(new Error("rpc"))
      .mockResolvedValueOnce(last);
    show();
    await fireEvent.click(toggle());
    await settle();
    await fireEvent.click(button("Показать ещё"));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Не удалось");
    expect(button(first.title)).toBeTruthy();
    await fireEvent.click(button("Повторить"));
    await settle();
    expect(api.profileCommonGroups).toHaveBeenLastCalledWith(22, "111", 29);
    expect(button(second.title)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("allows pagination after an entirely filtered page and signals the end", async () => {
    vi.mocked(api.profileCommonGroups).mockResolvedValueOnce({ groups: [], nextMaxId: 9 })
      .mockResolvedValueOnce({ groups: [], nextMaxId: null });
    show();
    await fireEvent.click(toggle());
    await settle();
    await fireEvent.click(button("Показать ещё"));
    await settle();
    expect(api.profileCommonGroups).toHaveBeenLastCalledWith(22, "111", 9);
    expect(screen.getByRole("status").textContent).toBe("Нет доступных общих групп");
  });

  it("refuses navigation and pagination from a stale panel", async () => {
    let current = true;
    const visit = vi.fn();
    show(() => current, visit);
    await fireEvent.click(toggle());
    await settle();
    current = false;
    await fireEvent.click(button(first.title));
    await fireEvent.click(button("Показать ещё"));
    expect(visit).not.toHaveBeenCalled();
    expect(api.profileCommonGroups).toHaveBeenCalledTimes(1);
  });
});
