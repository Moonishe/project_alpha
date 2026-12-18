import { flushSync, tick } from "svelte";
import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("./test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount, type ChatActivityDay, type PublicActivity } from "./ipc";
import { callsOf, deferredInvoke, stubCommand } from "./test-setup/tauri";
import { onTestCleanup } from "./test-setup/cleanup";
import { clearSlotWebData } from "./slotWipe";
import { ACTIVITY_PREFIX, getActivityProfile, getActivityView, localToday, saveActivityView, setActivityLogin } from "./activityCalendar";
import ProfileActivity from "./ProfileActivity.svelte";
import { chatHistoryChanged } from "./chatActivityUpdates";
import { settings } from "./settings.svelte";

const today = localToday();
const localRows = [{ date: today, count: 23, messageId: 74 }];
const sample: PublicActivity = {
  provider: "github", username: "Octocat", total: 12,
  days: [{ date: today, value: 12, level: 4 }], week: null,
};

async function settle() {
  for (let i = 0; i < 5; i++) { await Promise.resolve(); await tick(); flushSync(); }
}

function mountActivity(current = () => true, filtered = false) {
  const onjump = vi.fn();
  const view = render(ProfileActivity, { props: { kind: "group", slot: "111", peerId: -93, current, filtered, onjump } });
  flushSync();
  onTestCleanup(view.unmount);
  const one = (selector: string) => view.container.querySelector<HTMLButtonElement>(selector)!;
  const click = async (selector: string) => { one(selector).click(); await settle(); };
  const submit = async (value: string) => {
    await fireEvent.input(one("input"), { target: { value } });
    await fireEvent.submit(one("form"));
    await settle();
  };
  return { view, click, one, submit, onjump };
}

beforeEach(() => {
  activateAccount("111");
  localStorage.clear();
  stubCommand("chat_activity", localRows);
  stubCommand("public_activity", sample);
});

describe("local activity", () => {
  it("keeps explicit view choices per service and account, resets to adaptive defaults and honours logout", async () => {
    const { one, click, submit, view } = mountActivity();
    await settle();
    const defaults = { palette: "service", zoom: null, wakaView: "both" };
    const key = ACTIVITY_PREFIX + "111:view:chat";
    expect(localStorage.getItem(key)).toBeNull();
    await click(".palette");
    await click(".swatches [data-palette=iris]");
    await click(".zoom");
    expect(getActivityView("111", "chat")).toEqual({ ...defaults, palette: "iris", zoom: true });
    await click(".sources button:nth-child(2)");
    await submit("Octocat");
    expect(one(".calendar").dataset.palette).toBe("service");
    await click(".sources button:first-child");
    expect(one(".calendar.large").dataset.palette).toBe("iris");
    await view.rerender({ slot: "1111" });
    await settle();
    expect(one(".calendar").dataset.palette).toBe("service");
    expect(one(".calendar.large")).toBeNull();
    await view.rerender({ slot: "111" });
    await settle();
    expect(one(".calendar.large").dataset.palette).toBe("iris");
    await click(".palette");
    await click(".swatches .reset");
    expect(localStorage.getItem(key)).toBeNull();
    expect(one(".calendar.large")).toBeNull();
    saveActivityView("111", "github", { palette: "mint" });
    saveActivityView("1111", "github", { palette: "mono" });
    clearSlotWebData("111");
    expect(getActivityView("111", "github")).toEqual(defaults);
    expect(getActivityView("1111", "github").palette).toBe("mono");
    for (const bad of ["{", "null", '{"palette":"constructor","zoom":"yes","wakaView":"unknown"}']) {
      localStorage.setItem(key, bad);
      expect(getActivityView("111", "chat")).toEqual(defaults);
    }
    saveActivityView("a:b", "chat", { palette: "mono" });
    expect(localStorage.getItem(ACTIVITY_PREFIX + "a:b:view:chat")).toBeNull();
  });

  it("passes the topic for the selected message of a forum, and only for a group", async () => {
    stubCommand("chat_activity", [{ ...localRows[0], topicId: 39 }]);
    const { click, view, onjump } = mountActivity();
    await settle();
    await click(".jump");
    expect(onjump).toHaveBeenCalledWith(74, 39);
    await view.rerender({ kind: "user", peerId: 77 });
    await settle();
    await click(".jump");
    expect(onjump).toHaveBeenLastCalledWith(74);
  });

  it("only requests this account's chat, moves across periods, and jumps to the selected day", async () => {
    const { click, one, onjump, view } = mountActivity();
    await settle();
    expect(callsOf("chat_activity")[0].args[0]).toEqual({ slot: "111", peerId: -93 });
    expect(one('.sources [aria-pressed=true]').textContent).toContain("Группа");
    const selected = () => one('.day[tabindex="0"]');
    expect(selected().dataset.day).toBe(today);
    expect(one(".selection").textContent).toContain("23 сообщения");
    await fireEvent.keyDown(selected(), { key: "Home" });
    await settle();
    expect(document.activeElement).toBe(selected());
    expect(selected().dataset.day).not.toBe(today);
    expect(one(".jump")).toBeNull();
    await click(".period");
    expect(view.container.querySelectorAll("[data-day]")).toHaveLength(365);
    expect(view.container.querySelectorAll('.day[tabindex="0"]')).toHaveLength(1);
    await fireEvent.keyDown(selected(), { key: "End" });
    await settle();
    expect(selected().dataset.day).toBe(today);
    await click(".jump");
    expect(onjump).toHaveBeenCalledWith(74);
    expect(callsOf("public_activity")).toHaveLength(0);
  });

  it("recomputes applicable rules and ignores the response for an obsolete whitelist", async () => {
    const initial = {
      adBlockEnabled: settings.adBlockEnabled, adBlockKeywords: settings.adBlockKeywords,
      adBlockWhitelist: settings.adBlockWhitelist, adRegexCustom: settings.adRegexCustom,
      filterExcludeChannels: settings.filterExcludeChannels,
    };
    try {
      Object.assign(settings, { adBlockEnabled: true, adBlockKeywords: "sale", adBlockWhitelist: [],
        adRegexCustom: ["^ad$"], filterExcludeChannels: false });
      const { view, one } = mountActivity();
      await settle();
      expect(callsOf("chat_activity").at(-1)?.args[0]).toMatchObject({ filters: {
        channelAds: false, keywords: "", customRules: ["^ad$"],
      } });
      const pending = deferredInvoke<ChatActivityDay[]>("chat_activity");
      await view.rerender({ kind: "channel" });
      await settle();
      expect(callsOf("chat_activity").at(-1)?.args[0]).toMatchObject({ filters: {
        channelAds: true, keywords: "sale", customRules: ["^ad$"],
      } });
      stubCommand("chat_activity", []);
      settings.adBlockWhitelist = [-93];
      await settle();
      expect(callsOf("chat_activity").at(-1)?.args[0]).toMatchObject({ filters: {
        channelAds: false, keywords: "", customRules: ["^ad$"],
      } });
      settings.filterExcludeChannels = true;
      await settle();
      pending.resolve(localRows);
      await settle();
      expect(callsOf("chat_activity").at(-1)?.args[0]).toEqual({ slot: "111", peerId: -93 });
      expect(one(".calendar")).toBeNull();
      expect(one(".blank")).toBeTruthy();
    } finally {
      Object.assign(settings, initial);
    }
  });

  it("queues a single refresh during long reads and ignores deleted anchors", async () => {
    vi.useFakeTimers();
    try {
      const pending = deferredInvoke<ChatActivityDay[]>("chat_activity");
      const { one } = mountActivity();
      await settle();
      for (let i = 0; i < 5; i++) {
        chatHistoryChanged("111", -93, i === 2 ? "removed" : "messages");
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(callsOf("chat_activity")).toHaveLength(1);
      stubCommand("chat_activity", []);
      pending.resolve(localRows);
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(2);
      expect(one(".blank")).toBeTruthy();
      expect(one(".jump")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes one annual scan after hidden changes and invalidates deleted jumps immediately", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const show = (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    };
    try {
      vi.setSystemTime(new Date(today + "T12:00:00"));
      const { view, one } = mountActivity();
      await settle();
      const calendar = one(".calendar");
      chatHistoryChanged("111", -93);
      show("hidden");
      for (let i = 0; i < 60; i++) {
        chatHistoryChanged("111", -93);
        await vi.advanceTimersByTimeAsync(1000);
      }
      chatHistoryChanged("111", -93, "removed");
      await settle();
      expect(one(".jump")).toBeNull();
      document.documentElement.dataset.eco = "true";
      show("visible");
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(1);
      delete document.documentElement.dataset.eco;
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(2);
      expect(one(".calendar")).toBe(calendar);
      expect(one(".jump")).toBeTruthy();
      show("hidden");
      chatHistoryChanged("111", -93);
      await view.unmount();
      show("visible");
      await vi.advanceTimersByTimeAsync(3000);
      expect(callsOf("chat_activity")).toHaveLength(2);
    } finally {
      visibility.mockRestore();
      delete document.documentElement.dataset.eco;
      vi.useRealTimers();
    }
  });

  it("drops a delayed hidden scan when a different account opens the same peer", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    try {
      const prior = deferredInvoke<ChatActivityDay[]>("chat_activity");
      const { view, one } = mountActivity();
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      activateAccount("222");
      await view.rerender({ slot: "222" });
      stubCommand("chat_activity", []);
      prior.resolve(localRows);
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(1);
      expect(one(".jump")).toBeNull();
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(callsOf("chat_activity").map(call => call.args[0])).toEqual([
        { slot: "111", peerId: -93 }, { slot: "222", peerId: -93 },
      ]);
      expect(one(".blank")).toBeTruthy();
    } finally {
      visibility.mockRestore();
    }
  });

  it("limits annual scans on busy channels and brings forward deletion checks", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(today + "T12:00:00"));
      const { one } = mountActivity();
      await settle();
      for (let i = 0; i < 60; i++) {
        chatHistoryChanged("111", -93);
        await vi.advanceTimersByTimeAsync(100);
      }
      // First load, one update after 240 ms and two more at 2 s intervals.
      expect(callsOf("chat_activity")).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(350);
      expect(callsOf("chat_activity")).toHaveLength(5);
      chatHistoryChanged("111", -93);
      chatHistoryChanged("111", -93, "removed");
      await settle();
      expect(one(".jump")).toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(6);
      expect(one(".jump")).toBeTruthy();
      await vi.advanceTimersByTimeAsync(2000);
      expect(callsOf("chat_activity")).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces new history for the current chat, preserves focus and drops stale jump targets", async () => {
    vi.useFakeTimers();
    try {
      const { one, click, view } = mountActivity();
      await settle();
      await click(".period");
      const day = one('.day[aria-pressed="true"]');
      day.focus();
      chatHistoryChanged("222", -93);
      chatHistoryChanged("111", -99);
      await vi.advanceTimersByTimeAsync(300);
      expect(callsOf("chat_activity")).toHaveLength(1);
      stubCommand("chat_activity", [{ date: today, count: 24, messageId: 74 }]);
      for (let i = 0; i < 50; i++) chatHistoryChanged("111", -93);
      await vi.advanceTimersByTimeAsync(300);
      await settle();
      expect(callsOf("chat_activity")).toHaveLength(2);
      expect(document.activeElement).toBe(day);
      expect(one(".selection").textContent).toContain("24 сообщения");
      expect(view.container.querySelectorAll("[data-day]")).toHaveLength(365);
      const stale = deferredInvoke<ChatActivityDay[]>("chat_activity");
      chatHistoryChanged("111", null, "removed");
      await settle();
      expect(one(".jump")).toBeNull();
      await vi.advanceTimersByTimeAsync(300);
      chatHistoryChanged("111", -93, "cleared");
      stale.resolve(localRows);
      await settle();
      expect(one(".calendar")).toBeNull();
      expect(one(".blank")).toBeTruthy();
      stubCommand("chat_activity", []);
      await vi.advanceTimersByTimeAsync(300);
      await settle();
      expect(one(".blank")).toBeTruthy();
      expect(callsOf("chat_activity")).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains keyboard focus and ignores repeat activation at both period boundaries", async () => {
    const { one } = mountActivity();
    await settle();
    const selected = () => one('.day[tabindex="0"]').dataset.day;
    const previous = one('[aria-label="Предыдущий период"]');
    const next = one('[aria-label="Следующий период"]');
    for (const button of [previous, next]) {
      button.focus();
      expect(button.getAttribute("aria-disabled")).toBe("false");
      for (let i = 0; i < 12 && button.getAttribute("aria-disabled") === "false"; i++) {
        button.click();
        await settle();
      }
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.disabled).toBe(false);
      const boundary = selected();
      button.click();
      await settle();
      expect(selected()).toBe(boundary);
      expect(document.activeElement).toBe(button);
    }
    expect(selected()).toBe(today);
  });

  it("keeps the selected day across zooms and pages by whole weeks", async () => {
    const { click, one, view } = mountActivity();
    await settle();
    await click(".zoom");
    const selected = () => one('.day[tabindex="0"]');
    expect(selected().dataset.day).toBe(today);
    expect(view.container.querySelectorAll("[data-day]").length).toBeLessThanOrEqual(49);
    await fireEvent.keyDown(selected(), { key: "PageUp" });
    await settle();
    const previous = selected().dataset.day!;
    expect(new Date(previous).getUTCDay()).toBe(new Date(today).getUTCDay());
    expect(previous).not.toBe(today);
    await click(".zoom");
    expect(selected().dataset.day).toBe(previous);
    await click(".palette");
    await click('.swatches [data-palette="mono"]');
    expect(one('.calendar').dataset.palette).toBe('mono');
    await click(".period");
    await click(".zoom");
    expect(view.container.querySelectorAll("[data-day]")).toHaveLength(365);
    expect(selected().dataset.day).toBe(previous);
  });

  it.each([false, true])("retains keyboard navigation when the calendar repaginates (year %s)", async (year) => {
    const { click, one } = mountActivity();
    await settle();
    if (year) await click(".period");
    const selected = () => one('.day[tabindex="0"]');
    selected().focus();
    await fireEvent.keyDown(selected(), { key: "ArrowLeft" });
    await settle();
    const day = selected().dataset.day;
    // Like a resize across the automatic zoom threshold, a programmatic
    // zoom leaves keyboard focus on the day while replacing its week.
    await click(".zoom");
    expect(document.activeElement).toBe(selected());
    expect(selected().dataset.day).toBe(day);
    await fireEvent.keyDown(selected(), { key: "ArrowUp" });
    await settle();
    expect(selected().dataset.day).not.toBe(day);
    const control = one(".zoom");
    control.focus();
    await click(".zoom");
    expect(document.activeElement).toBe(control);
  });

  it("previews a different day on mouse movement, never on keyboard-induced layout shifts", async () => {
    const { one } = mountActivity();
    await settle();
    const other = one('.day[tabindex="-1"]');
    const paint = async (type: string, pointerType = "mouse") => {
      other.dispatchEvent(Object.assign(new Event(type, { bubbles: type === "pointermove" }), { pointerType }));
      await settle();
    };
    const text = () => one(".selection span").textContent;
    const value = text();
    await paint("pointerenter");
    expect(text()).toBe(value);
    await paint("pointermove", "touch");
    expect(text()).toBe(value);
    await paint("pointermove");
    expect(text()).not.toBe(value);
    expect(one('.day[tabindex="0"]').dataset.day).toBe(today);
    one(".chart").dispatchEvent(new Event("pointerleave"));
    await settle();
    expect(text()).toBe(value);
  });

  it("does not expose a pending query when a plugin is enabled or an account is invalidated", async () => {
    const task = deferredInvoke<ChatActivityDay[]>("chat_activity");
    let current = true;
    const { view, one, click, onjump } = mountActivity(() => current, true);
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(0);
    await view.rerender({ filtered: false });
    await settle();
    expect(callsOf("chat_activity")).toHaveLength(1);
    await view.rerender({ filtered: true });
    task.resolve(localRows);
    await settle();
    expect(one(".calendar")).toBeNull();
    expect(view.container.textContent).toContain("плагины");
    await view.rerender({ filtered: false });
    await settle();
    current = false;
    await click(".jump");
    expect(onjump).not.toHaveBeenCalled();
  });

  it("keeps focus and the expanded calendar while updating, suppressing duplicate requests", async () => {
    const { click, one, view } = mountActivity();
    await settle();
    await click(".period");
    const chart = one(".calendar");
    const button = one(".icon-btn");
    const task = deferredInvoke<ChatActivityDay[]>("chat_activity");
    button.focus();
    await click(".icon-btn");
    await click(".icon-btn");
    expect(callsOf("chat_activity")).toHaveLength(2);
    expect(document.activeElement).toBe(button);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(one(".calendar")).toBe(chart);
    task.resolve([{ ...localRows[0], count: 25 }]);
    await settle();
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("false");
    expect(view.container.querySelectorAll("[data-day]")).toHaveLength(365);
    expect(one(".selection").textContent).toContain("25 сообщений");
  });

  it("offers recovery when the block list is not ready, with an explicit empty state", async () => {
    const task = deferredInvoke("chat_activity");
    const { view, click, one } = mountActivity();
    task.reject({ code: "BLOCK_LIST_NOT_READY", message: "not ready" });
    await settle();
    expect(one('[role="alert"]').textContent).toContain("заблокированных");
    stubCommand("chat_activity", []);
    await click(".surface .action");
    expect(document.activeElement).toBe(one(".icon-btn"));
    expect(view.container.textContent).toContain("нет сохранённых сообщений");
    await click('.heading button');
    expect(callsOf("chat_activity")).toHaveLength(3);
  });
});

describe("optional public activity", () => {
  it("loads only on submit, sends only provider/login and never leaves a mismatched profile visible", async () => {
    setActivityLogin("111", -93, "github", "octocat");
    const { view, click, one, submit } = mountActivity();
    await click(".sources button:nth-child(2)");
    expect(one("input").value).toBe("octocat");
    expect(callsOf("public_activity")).toHaveLength(0);
    await submit(" @octocat ");
    expect(callsOf("public_activity")[0].args[0]).toEqual({ provider: "github", username: "octocat" });
    expect(one(".calendar").dataset.source).toBe("github");
    await submit("bad/name");
    expect(callsOf("public_activity")).toHaveLength(1);
    expect(one(".calendar")).toBeNull();
    expect(one(".external-heading")).toBeNull();
    expect(view.container.textContent).toContain("Проверьте имя");
    await submit("another");
    expect(one(".calendar")).toBeNull();
    expect(one('[role="alert"]').textContent).toContain("другого профиля");
    await click(".actions button:last-child");
    expect(getActivityProfile("111", -93)).toEqual({});
    expect(document.activeElement).toBe(one("input"));
  });

  it("discards late results of other sources and renders a WakaTime profile with weekly stats alone", async () => {
    const task = deferredInvoke<PublicActivity>("public_activity");
    const { view, click, one, submit } = mountActivity();
    await click(".sources button:nth-child(2)");
    await submit("octocat");
    expect(one("input").hasAttribute("readonly")).toBe(true);
    await click(".sources button:last-child");
    task.resolve(sample);
    stubCommand("public_activity", { provider: "wakatime", username: "demo_1", days: [], total: null,
      week: { totalSeconds: 3660, languages: [{name: "Rust", percent: 70.5}] } });
    await submit("demo_1");
    expect(one(".week-card").textContent).toContain("1 ч 1 мин");
    expect(one(".language").textContent).toContain("70,5%");
    expect(one(".calendar")).toBeNull();
    expect(getActivityProfile("111", -93)).toEqual({});
    await click(".external-heading button");
    expect(getActivityProfile("111", -93)).toEqual({ wakatime: "demo_1" });
    expect(document.activeElement).toBe(one("input"));
    await click(".sources button:nth-child(2)");
    expect(one(".calendar")).toBeNull();
    await view.rerender({ peerId: -94, kind: "channel" });
    await settle();
    expect(one('.sources [aria-pressed=true]').textContent).toContain("Канал");
    await click(".sources button:last-child");
    expect(one("input").value).toBe("");
    expect(one(".week-card")).toBeNull();
    expect(callsOf("public_activity")).toHaveLength(2);
  });

  it("preserves input focus during a pending request and prevents duplicate submissions", async () => {
    const task = deferredInvoke<PublicActivity>("public_activity");
    const { click, one, submit } = mountActivity();
    await click(".sources button:nth-child(2)");
    const input = one("input");
    input.focus();
    await submit("octocat");
    expect(document.activeElement).toBe(input);
    expect(input.disabled).toBe(false);
    expect(one("form").getAttribute("aria-busy")).toBe("true");
    await fireEvent.submit(one("form"));
    expect(callsOf("public_activity")).toHaveLength(1);
    task.resolve(sample);
    await settle();
    expect(document.activeElement).toBe(input);
    expect(input.hasAttribute("readonly")).toBe(false);
  });

  it("switches between WakaTime's chart and weekly languages without a new request", async () => {
    stubCommand("public_activity", { ...sample, provider: "wakatime", week: { totalSeconds: 120, languages: [{ name: "Rust", percent: 100 }] } });
    const { click, one, submit } = mountActivity();
    await click(".sources button:last-child");
    await submit("octocat");
    expect(one(".week-card")).toBeTruthy();
    expect(one(".calendar")).toBeTruthy();
    await click(".waka-mode button:nth-child(2)");
    expect(one(".week-card")).toBeNull();
    await click(".waka-mode button:last-child");
    expect(one(".calendar")).toBeNull();
    expect(one(".language").textContent).toContain("Rust");
    expect(callsOf("public_activity")).toHaveLength(1);
    expect(getActivityView("111", "wakatime").wakaView).toBe("stats");
    const again = mountActivity();
    await again.click(".sources button:last-child");
    await again.submit("octocat");
    expect(again.one(".calendar")).toBeNull();
    expect(again.one(".week-card")).toBeTruthy();
    await again.click(".waka-mode button:first-child");
    expect(again.one(".calendar")).toBeTruthy();
    expect(getActivityView("111", "wakatime").wakaView).toBe("both");
  });

  it("isolates saved names by peer and account and wipes only the intended slot", () => {
    expect(setActivityLogin("", 7, "github", "octocat")).toBe(false);
    expect(setActivityLogin("111", 0, "github", "octocat")).toBe(false);
    expect(setActivityLogin("111", 7, "github", "bad/name")).toBe(false);
    expect(setActivityLogin("111", 7, "github", "octocat")).toBe(true);
    expect(setActivityLogin("111", -7, "wakatime", "abc_d")).toBe(true);
    expect(setActivityLogin("1111", 7, "github", "someone")).toBe(true);
    expect(getActivityProfile("111", 7)).toEqual({ github: "octocat" });
    localStorage.setItem(ACTIVITY_PREFIX + "111:9", '{"github":"https://example.org"}');
    expect(getActivityProfile("111", 9)).toEqual({});
    clearSlotWebData("111");
    expect(getActivityProfile("111", 7)).toEqual({});
    expect(getActivityProfile("111", -7)).toEqual({});
    expect(getActivityProfile("1111", 7)).toEqual({ github: "someone" });
  });
});
