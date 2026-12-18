import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());

import { activateAccount, type ChatUiEvent } from "../../lib/ipc";
import { settings } from "../../lib/settings.svelte";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { makeMessage, makePeer } from "../../lib/test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";

const defaults = {
  adRegexCustom: settings.adRegexCustom,
  filterExcludePrivate: settings.filterExcludePrivate,
  antiSpamCollapse: settings.antiSpamCollapse,
};
const hits = { matches: [{ index: 0, matched: true, rule: "test", packId: null }] };
const command = "filter_match_batch";

function appendMany(component: ReturnType<typeof mountChat>["component"], start: number, length: number) {
  const rows = Array.from({ length }, (_, i) => makeMessage(start + i));
  const batch = component as typeof component & { receiveBatch(events: ChatUiEvent[]): void };
  batch.receiveBatch(rows.map((message) => ({ type: "message", peer: makePeer(), message })));
  return rows;
}

beforeEach(() => {
  settings.filterExcludePrivate = false;
  settings.antiSpamCollapse = true;
  vi.stubGlobal("__TAURI_INTERNALS__", {});
});
afterEach(() => {
  Object.assign(settings, defaults);
  vi.unstubAllGlobals();
});

it("updates an unchanged bubble when preferences, duplicate membership and metadata change", async () => {
  const cached = [makeMessage(1, { text: "проверка" }), makeMessage(2, { text: "Проверка" })];
  stubCommand("history", () => [...cached].reverse());
  const { target, component } = mountChat({ cached });
  await settle();
  const badge = () => target.querySelector<HTMLButtonElement>(".spam-badge");
  expect(badge()).not.toBeNull();
  badge()!.click();
  await settle();
  expect(target.querySelector('[data-key="2"]')).not.toBeNull();
  settings.antiSpamCollapse = false;
  await settle();
  expect(badge()).toBeNull();
  settings.antiSpamCollapse = true;
  await settle();
  expect(badge()).not.toBeNull();
  component.receive({ type: "edited", message: makeMessage(2, { text: "изменено", edited: true }) });
  await settle();
  expect(badge()).toBeNull();
  expect(target.textContent).toContain("изменено");
  component.receive({ type: "reactions", id: 2, peerId: 7, reactions: [{ emoji: "🔥", count: 3, mine: false }] });
  await settle();
  expect(target.querySelector('[data-key="2"]')?.textContent).toContain("🔥");
});

it("skips pending matches, rejects stale edits and resets matches when live rules change", async () => {
  settings.adRegexCustom = ["test"];
  const pending = deferredInvoke(command);
  const cached = [makeMessage(1, { text: "test" })];
  stubCommand("history", () => [...cached]);
  stubCommand(command, () => ({ matches: [] }));
  const { component, target } = mountChat({ cached });
  await settle();
  const hidden = () => target.querySelector(".ad-hidden-pill");
  component.receive({ type: "reactions", id: 1, peerId: 7, reactions: [] });
  await settle();
  expect(callsOf(command)).toHaveLength(1);
  component.receive({ type: "edited", message: makeMessage(1, { text: "новый текст", edited: true }) });
  await settle();
  pending.resolve(hits);
  await settle();
  expect(callsOf(command)).toHaveLength(2);
  expect(hidden()).toBeNull();
  stubCommand(command, () => hits);
  settings.adRegexCustom = ["текст"];
  await settle();
  expect(hidden()).not.toBeNull();
  component.receive({ type: "edited", message: makeMessage(1, { text: " ", edited: true }) });
  await settle();
  expect(hidden()).toBeNull();
  expect(callsOf(command)).toHaveLength(3);
  component.receive({ type: "edited", message: makeMessage(1, { text: "новый текст", edited: true }) });
  await settle();
  expect(hidden()).not.toBeNull();
  settings.filterExcludePrivate = true;
  await settle();
  expect(hidden()).toBeNull();
  expect(target.textContent).toContain("новый текст");
});

it.each(["inactive", "late miss", "late hit"])("retries a pending match after failed logout (%s)", async (timing) => {
  settings.adRegexCustom = ["test"];
  const pending = deferredInvoke(command);
  const cached = [makeMessage(1, { text: "test" })];
  stubCommand("history", () => [...cached]);
  stubCommand("cached_history", () => [...cached]);
  stubCommand(command, () => timing === "late hit" ? { matches: [] } : hits);
  const { component, target, slot } = mountChat({ cached });
  await settle();
  expect(callsOf(command)).toHaveLength(1);
  activateAccount("");
  if (timing === "inactive") {
    pending.resolve(hits);
    await settle();
  }
  activateAccount(slot);
  (component as typeof component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
  await settle();
  if (timing !== "inactive") pending.resolve(timing === "late hit" ? hits : { matches: [] });
  component.receive({ type: "reactions", id: 1, peerId: 7, reactions: [{ emoji: "🙂", count: 1, mine: false }] });
  await settle();
  expect(callsOf(command)).toHaveLength(2);
  expect(!!target.querySelector(".ad-hidden-pill")).toBe(timing !== "late hit");
});

it("retains completed matches and retries older pending rows outside the recent window", async () => {
  settings.adRegexCustom = ["test"];
  const cached = [makeMessage(1, { text: "test" })];
  const history = deferredInvoke("history");
  stubCommand(command, () => hits);
  const { component, target, slot } = mountChat({ cached });
  await settle();
  const pending = deferredInvoke(command);
  const second = makeMessage(2, { text: "test again" });
  history.resolve([second, ...cached]);
  await settle();
  const rows = appendMany(component, 3, 200);
  await settle();
  expect(callsOf(command)).toHaveLength(3);
  const all = [...cached, second, ...rows].reverse();
  stubCommand("history", () => [...all]);
  stubCommand("cached_history", () => [...all]);
  activateAccount("");
  activateAccount(slot);
  (component as typeof component & { resumeAfterFailedLogout(): void }).resumeAfterFailedLogout();
  await settle();
  pending.resolve({ matches: [] });
  await settle();
  expect(callsOf(command)).toHaveLength(4);
  expect(callsOf(command)[3]?.args[0]).toMatchObject({ texts: [second.text] });
  component.receive({ type: "deleted", peerId: 7, ids: rows.map((m) => m.id), keepLocally: false });
  await settle();
  expect(callsOf(command)).toHaveLength(4);
  expect(target.querySelectorAll(".ad-hidden-pill")).toHaveLength(2);
});

it("only rechecks edited text outside the last 200 eligible rows, including hidden rows", async () => {
  settings.adRegexCustom = ["test"];
  const cached = [makeMessage(1, { text: "test" })];
  stubCommand("history", () => [...cached]);
  stubCommand(command, () => hits);
  const { target, component } = mountChat({ cached });
  const row = () => target.querySelector('[data-row-key="1"]');
  const hidden = () => row()?.querySelector(".ad-hidden-pill");
  const edit = (text: string) => component.receive({ type: "edited", message: makeMessage(1, { text, edited: true }) });
  await settle();
  appendMany(component, 2, 205);
  await settle();
  expect(hidden()).toBeTruthy();
  const pending = deferredInvoke(command);
  edit("test second");
  await settle();
  expect(callsOf(command)[2]?.args[0]).toMatchObject({ texts: ["test second"] });
  expect(hidden()).toBeTruthy();
  pending.resolve(hits);
  await settle();
  expect(hidden()).toBeTruthy();
  stubCommand(command, () => ({ matches: [] }));
  edit("clean");
  await settle();
  expect(hidden()).toBeNull();
  expect(row()?.textContent).toContain("clean");
  edit("clean");
  component.receive({ type: "reactions", id: 1, peerId: 7, reactions: [] });
  await settle();
  expect(callsOf(command)).toHaveLength(4);
  stubCommand(command, () => hits);
  edit("test again");
  await settle();
  expect(hidden()).toBeTruthy();
  expect(callsOf(command)).toHaveLength(5);
  expect(callsOf(command)[4].args[0]).toMatchObject({ texts: ["test again"] });
});

it("uses the recent incoming window in order and isolates identical IDs across remounts", async () => {
  settings.adRegexCustom = ["test"];
  const pending = deferredInvoke(command);
  const cached = Array.from({ length: 203 }, (_, i) => makeMessage(i + 1));
  cached.push(makeMessage(204, { outgoing: true }), makeMessage(205, { text: "  " }));
  stubCommand("history", () => [...cached].reverse());
  const old = mountChat({ slot: "111", cached });
  await settle();
  expect(callsOf(command)[0]?.args[0]).toMatchObject({ texts: cached.slice(3, 203).map((m) => m.text) });
  old.unmount();
  const second = [makeMessage(4, { text: "второй аккаунт" })];
  stubCommand("history", () => [...second]);
  stubCommand(command, () => ({ matches: [] }));
  const { target } = mountChat({ slot: "222", cached: second });
  await settle();
  pending.resolve(hits);
  await settle();
  expect(callsOf(command).at(-1)?.args[0]).toMatchObject({ texts: ["второй аккаунт"] });
  expect(target.querySelector(".ad-hidden-pill")).toBeNull();
  expect(target.textContent).toContain("второй аккаунт");
});
