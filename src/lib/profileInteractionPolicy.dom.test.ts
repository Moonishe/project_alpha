import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProfileNavigation from "./ProfileNavigation.svelte";
import ProfileActivity from "./ProfileActivity.svelte";
import { activateAccount, type ChatActivityDay } from "./ipc";
import { chatHistoryChanged } from "./chatActivityUpdates";
import { callsOf, deferredInvoke, stubCommand } from "./test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("./test-setup/tauri")).tauriCoreMock());
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.eco;
  vi.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++) { await Promise.resolve(); await tick(); }
}
describe("foreground profile interactions", () => {
  it("allows an explicit calculation and retry in eco, without starting background or hidden scans", async () => {
    activateAccount("111");
    document.documentElement.dataset.eco = "true";
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const pending = deferredInvoke<ChatActivityDay[]>("chat_activity");
    const view = render(ProfileActivity, {props: {kind: "group", slot: "111", peerId: -93,
      current: () => true, filtered: false, onjump: vi.fn()}});
    await settle();
    expect(view.getByRole("status").textContent).toContain("приостановлен");
    const calculate = view.getByRole("button", {name: "Рассчитать активность"});
    const refresh = view.getByRole("button", {name: "Обновить активность"});
    expect(callsOf("chat_activity")).toHaveLength(0);
    calculate.click();
    refresh.click();
    chatHistoryChanged("111", -93);
    chatHistoryChanged("111", -93);
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(1);
    pending.reject(new Error("unavailable"));
    await settle();
    expect(view.getByRole("alert").textContent).toContain("Не удалось");
    const retry = view.getByRole("button", {name: "Повторить"});
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    retry.click();
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(1);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    stubCommand("chat_activity", []);
    retry.click();
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(2);
    expect(view.container.querySelector(".blank")).toBeTruthy();
    chatHistoryChanged("111", -93);
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(2);
    delete document.documentElement.dataset.eco;
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(3);
  });

  it("moves by visual row and column, including short final rows, and remeasures the visible axis", async () => {
    const kinds = ["media", "file", "link", "voice", "audio"] as const;
    const onselect = vi.fn();
    const view = render(ProfileNavigation, { props: {
      tabs: kinds.map(kind => ({kind, label: kind, count: 1, icon: "file" as const})),
      active: null, activityOpen: false, loading: false, kind: "user", prefix: "spatial",
      onselect, onactivity: vi.fn(),
    }});
    const tabs = view.getAllByRole("tab");
    const arrange = async (n: number) => {
      tabs.forEach((b, i) => { b.getBoundingClientRect = () => ({
        x: i % n * 82, y: Math.floor(i / n) * 55, left: i % n * 82, top: Math.floor(i / n) * 55,
        right: i % n * 82 + 80, bottom: Math.floor(i / n) * 55 + 53, width: 80, height: 53, toJSON: () => ({}),
      }); });
      window.dispatchEvent(new Event("resize"));
      await tick();
    };
    await arrange(3);
    expect(view.getByRole("tablist").getAttribute("aria-orientation")).toBe("horizontal");
    await fireEvent.keyDown(tabs[0], {key: "ArrowDown"});
    expect(document.activeElement).toBe(tabs[3]);
    await fireEvent.keyDown(tabs[2], {key: "ArrowDown"});
    expect(document.activeElement).toBe(tabs[4]);
    await fireEvent.keyDown(tabs[4], {key: "ArrowLeft"});
    expect(document.activeElement).toBe(tabs[3]);
    await arrange(1);
    expect(view.getByRole("tablist").getAttribute("aria-orientation")).toBe("vertical");
    onselect.mockClear();
    await fireEvent.keyDown(tabs[3], {key: "ArrowRight"});
    expect(onselect).not.toHaveBeenCalled();
    await fireEvent.keyDown(tabs[3], {key: "ArrowUp"});
    expect(document.activeElement).toBe(tabs[2]);
  });
});
