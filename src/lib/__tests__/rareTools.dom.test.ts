import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import { activateAccount, type CleanerProgress, type Dialog, type Message } from "../ipc";
import { loadGroupMentions, saveGroupMentions } from "../groupMentions";
import { settings } from "../settings.svelte";
import { makeDialog, makeMessage } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, stubCommand } from "../test-setup/tauri";
import Confirm from "../Confirm.svelte";
import MirrorModal from "../MirrorModal.svelte";
import MessageCleanerModal from "../MessageCleanerModal.svelte";
import GroupMentionsModal from "../GroupMentionsModal.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
const key = "project_alpha:mirror:a:10->20";
const dialogs = [makeDialog({ id: 10, title: "Редакция" }), makeDialog({ id: 20, title: "Лена" })];
const group = { id: "team", trigger: "команда", usernames: ["elena"], cooldownSec: 30, enabled: true };
const masked = settings.streamerMode;
beforeEach(() => {
  localStorage.clear();
  activateAccount("a");
  settings.streamerMode = false;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  settings.streamerMode = masked;
  localStorage.clear();
});

async function settle() {
  for (let i = 0; i < 12; i++) await tick();
}
function button(name: RegExp | string) { return screen.getByRole("button", { name }); }
function mirror(rows: Dialog[] = dialogs) {
  return render(MirrorModal, { props: { dialogs: rows, accountSlot: "a", onclose: vi.fn() } });
}
function msg(id: number, peerId = 10) { return makeMessage(id, { peerId, kind: "text" }); }
async function selectOptionValue(select: HTMLSelectElement, value: string) {
  const idx = Array.from(select.options).findIndex((o) => o.value === value);
  if (idx < 0) throw new Error(`Option ${value} not found`);
  select.selectedIndex = idx;
  const query = select.querySelector.bind(select);
  const spy = vi.spyOn(select, "querySelector").mockImplementation((selector: string) =>
    selector === ":checked" ? select.options[select.selectedIndex] : query(selector));
  await fireEvent.change(select);
  spy.mockRestore();
  await settle();
}
async function selectPair(srcId = "10", dstId = "20") {
  const selects = document.querySelectorAll<HTMLSelectElement>("select");
  await selectOptionValue(selects[0], srcId);
  await selectOptionValue(selects[1], dstId);
}
async function prepare() {
  await fireEvent.click(button("Подготовить"));
  await settle();
}
async function start() {
  await prepare();
  const confirmBtn = screen.queryByRole("button", { name: /^Копировать \d+ сообщ\. в/ });
  if (confirmBtn) {
    await fireEvent.click(confirmBtn);
    await settle();
  }
}
function stubHistory() {
  stubCommand("history", [msg(7)]);
  stubCommand("forward_messages", { rows: [], skipped: 0, forwardedSourceIds: [7] });
}

describe("mirror history consistency", () => {
  it("sends each valid source id once across overlapping pages and counts unique confirmations", async () => {
    const pages = [
      { messages: [msg(9), msg(8)], serverHeadId: 9, nextBeforeId: 8 },
      { messages: [msg(8), msg(6), msg(7), msg(5, 11), msg(0)], serverHeadId: 8, nextBeforeId: null },
    ];
    stubCommand("history", () => pages.shift());
    stubCommand("forward_messages", { rows: [], skipped: 0, forwardedSourceIds: [6, 7, 8, 9, 9, 100] });
    mirror();
    await selectPair();
    await start();
    expect.soft(callsOf("forward_messages")[0]?.args[0]).toMatchObject({ ids: [6, 7, 8, 9] });
    expect(document.body.textContent).toContain("скопировано 4");
  });

  it("reports a partial failure and keeps only the confirmed ids for retry", async () => {
    stubCommand("history", [msg(9), msg(7)]);
    stubCommand("forward_messages", { rows: [], skipped: 1, forwardedSourceIds: [7], partialError: "Telegram offline" });
    mirror();
    await selectPair();
    await start();
    expect.soft(document.body.textContent).not.toContain("Готово");
    expect.soft(screen.queryByRole("alert")?.textContent).toContain("Telegram offline");
    expect(localStorage.getItem(key)).toBe('{"v":2,"ranges":[[7,7]]}');
    await start();
    expect(callsOf("forward_messages")[1]?.args[0]).toMatchObject({ ids: [9] });
  });

  it("prevents an incomplete legacy echo from marking an entire batch copied", async () => {
    stubCommand("history", [msg(9), msg(7)]);
    stubCommand("forward_messages", { rows: [msg(70, 20)], skipped: 0 });
    mirror();
    await selectPair();
    await start();
    expect(localStorage.getItem(key)).toBeNull();
    expect(screen.queryByRole("alert")).toBeTruthy();
  });

  it("keeps unsaved confirmations on quota failure and retries persistence before another send", async () => {
    stubHistory();
    mirror();
    await selectPair();
    const setter = localStorage.setItem.bind(localStorage);
    const fail = vi.spyOn(localStorage, "setItem").mockImplementation((k, v) => {
      if (k === key) throw new Error("quota");
      setter(k, v);
    });
    await start();
    expect.soft(screen.queryByRole("alert")?.textContent).toMatch(/сохранить.*истори/i);
    expect.soft(document.body.textContent).not.toContain("Готово");
    fail.mockRestore();
    await start();
    expect.soft(callsOf("forward_messages")).toHaveLength(1);
    expect(localStorage.getItem(key)).toContain("7");
  });

  it("does not claim a cleared history after a failed local removal", async () => {
    localStorage.setItem(key, "[1,2]");
    mirror();
    await selectPair();
    const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(() => { throw new Error("denied"); });
    await fireEvent.click(button(/Очистить историю/));
    const confirm = screen.queryByRole("button", { name: "Очистить" });
    if (confirm) await fireEvent.click(confirm);
    expect.soft(remove).toHaveBeenCalledWith(key);
    remove.mockRestore();
    expect.soft(snapshot()).not.toContain("история дубликатов очищена");
    expect.soft(screen.queryByRole("alert")?.textContent).toMatch(/очистить/i);
    expect(button(/Очистить историю/).textContent).toContain("2");
  });

  it("requires explicit removal of corrupt duplicate history before forwarding", async () => {
    stubHistory();
    localStorage.setItem(key, '{"v":2,"ranges":[[1,5], [7,null]]}');
    mirror();
    await selectPair();
    await start();
    expect(callsOf("history")).toHaveLength(0);
    expect(screen.getByRole("alert").textContent).toMatch(/истори/i);
    await fireEvent.click(button(/Очистить историю/));
    await fireEvent.click(button("Очистить"));
    expect(localStorage.getItem(key)).toBeNull();
    await start();
    expect(callsOf("forward_messages")).toHaveLength(1);
  });

  it.each(["dates", "types"])('avoids empty scans for invalid %s', async (kind) => {
    stubHistory();
    mirror();
    await selectPair();
    if (kind === "dates") {
      const dates = document.querySelectorAll('input[type="date"]');
      await fireEvent.input(dates[0], { target: { value: "2026-12-14" } });
      await fireEvent.input(dates[1], { target: { value: "2026-12-13" } });
    } else {
      for (const input of document.querySelectorAll(".chip-check input")) await fireEvent.click(input);
    }
    await start();
    expect(callsOf("history")).toHaveLength(0);
    expect(screen.queryByRole("alert")?.textContent).toMatch(kind === "dates" ? /дат/i : /тип/i);
  });

  it.each(["epoch", "peer"])('does not start forwarding after a changed %s during the scan', async (kind) => {
    const history = deferredInvoke<Message[]>("history");
    stubCommand("forward_messages", { rows: [], skipped: 0, forwardedSourceIds: [7] });
    const view = mirror();
    await selectPair();
    await prepare();
    if (kind === "epoch") {
      activateAccount("b");
      activateAccount("a");
    } else {
      await view.rerender({ dialogs: [dialogs[0], makeDialog({ id: 30 })], accountSlot: "a", onclose: vi.fn() });
    }
    history.resolve([msg(7)]);
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(0);
    expect(screen.queryByText("Стоп")).toBeNull();
  });

  it("unlocks the next account while awaiting a cancelled history request", async () => {
    const history = deferredInvoke<Message[]>("history");
    const view = mirror();
    await selectPair();
    await prepare();
    activateAccount("b");
    await view.rerender({ dialogs, accountSlot: "b", onclose: vi.fn() });
    await settle();
    expect.soft(screen.queryByText("Подготовить")).toBeTruthy();
    history.resolve([msg(7)]);
    await settle();
    expect(callsOf("forward_messages")).toHaveLength(0);
  });
});

function snapshot() { return document.body.textContent?.toLocaleLowerCase() ?? ""; }

describe("Long confirmations", () => {
  it("connects the alert description to its text and pages the body from Cancel", async () => {
    render(Confirm, { props: { title: "Подтвердить", text: "Описание", confirmLabel: "Да", onconfirm: vi.fn(), oncancel: vi.fn() } });
    const box = screen.getByRole("alertdialog");
    const description = box.getAttribute("aria-describedby");
    expect(document.getElementById(description ?? "")).toBe(screen.getByText("Описание"));
    const body = box.querySelector<HTMLElement>(".confirm-body")!;
    Object.defineProperties(body, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } });
    expect(document.activeElement).toBe(button("Отмена"));
    await fireEvent.keyDown(button("Отмена"), { key: "End" });
    expect(body.scrollTop).toBe(400);
    await fireEvent.keyDown(button("Отмена"), { key: "Home" });
    expect(body.scrollTop).toBe(0);
    expect(document.activeElement).toBe(button("Отмена"));
  });
});

describe("Overlapping mirror visits", () => {
  it("blocks a second run of the same pair while its previous confirmation is in flight", async () => {
    stubCommand("history", [msg(7)]);
    const sent = deferredInvoke<{ rows: Message[]; skipped: number; forwardedSourceIds: number[] }>("forward_messages");
    const view = mirror();
    await selectPair();
    await start();
    activateAccount("b");
    await view.rerender({ dialogs, accountSlot: "b", onclose: vi.fn() });
    activateAccount("a");
    await view.rerender({ dialogs, accountSlot: "a", onclose: vi.fn() });
    await settle();
    await selectPair();
    await prepare();
    expect.soft(callsOf("forward_messages")).toHaveLength(1);
    sent.resolve({ rows: [], skipped: 0, forwardedSourceIds: [7] });
    await settle();
    await start();
    expect(callsOf("forward_messages")).toHaveLength(1);
  });

  it("stops waiting for history immediately and ignores a late error", async () => {
    const history = deferredInvoke<Message[]>("history");
    mirror();
    await selectPair();
    await prepare();
    await fireEvent.click(button("Стоп"));
    expect.soft(screen.queryByText("Подготовить")).toBeTruthy();
    history.reject(new Error("network"));
    await settle();
    expect(snapshot()).toContain("остановлено");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

function mentions() {
  saveGroupMentions({ enabled: true, groupsOnly: true, groups: [group] });
  const onclose = vi.fn();
  render(GroupMentionsModal, { props: { onclose } });
  return onclose;
}
function changeTrigger(value: string) {
  return fireEvent.input(screen.getByPlaceholderText("команда"), { target: { value } });
}

describe("Group mention drafts and the shared local configuration", () => {
  it("keeps a new cooldown time, global preferences and a group added during edit", async () => {
    mentions();
    await fireEvent.click(button("Изменить"));
    await changeTrigger("все");
    const other = { ...group, id: "second", trigger: "друзья" };
    saveGroupMentions({ enabled: false, groupsOnly: false, groups: [{ ...group, lastUsedAt: 5678 }, other] });
    await fireEvent.click(button("Сохранить группу"));
    expect(loadGroupMentions()).toEqual({
      enabled: false, groupsOnly: false, groups: [{ ...group, trigger: "все", lastUsedAt: 5678 }, other],
    });
  });

  it("keeps the draft after a remote edit to the same group and refuses to overwrite", async () => {
    mentions();
    await fireEvent.click(button("Изменить"));
    await changeTrigger("все");
    saveGroupMentions({ enabled: true, groupsOnly: true, groups: [{ ...group, trigger: "второй" }] });
    await fireEvent.click(button("Сохранить группу"));
    expect(loadGroupMentions().groups[0].trigger).toBe("второй");
    expect(screen.getByDisplayValue("все")).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("does not overwrite unreadable saved groups with an empty configuration", async () => {
    const name = "project_alpha.groupMentions";
    localStorage.setItem(name, "{broken");
    render(GroupMentionsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("switch", { name: /Только в группах/ }));
    expect(localStorage.getItem(name)).toBe("{broken");
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("asks before losing a changed draft and Escape returns from the editor first", async () => {
    const close = mentions();
    await fireEvent.click(button("Изменить"));
    await changeTrigger("все");
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByDisplayValue("все")).toBeTruthy();
    await fireEvent.keyDown(window, { key: "Escape" });
    await fireEvent.click(button("Не сохранять"));
    expect(screen.getByText("команда")).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves the cooldown unchanged when its field is cleared", async () => {
    mentions();
    await fireEvent.click(button("Изменить"));
    await fireEvent.input(screen.getByRole("spinbutton"), { target: { value: "" } });
    await fireEvent.click(button("Сохранить группу"));
    expect(loadGroupMentions().groups[0].cooldownSec).toBe(30);
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("detects duplicates with spaced trigger prefixes", async () => {
    mentions();
    await fireEvent.click(button("Добавить группу"));
    await changeTrigger("/ @ КОМАНДА");
    await fireEvent.input(screen.getByPlaceholderText(/@alice,/), { target: { value: "@alice" } });
    await fireEvent.click(button("Сохранить группу"));
    expect(loadGroupMentions().groups).toHaveLength(1);
    expect(screen.getByRole("alert").textContent).toContain("уже используется");
  });
});

function cleaner(rows = dialogs) {
  return render(MessageCleanerModal, { props: { dialogs: rows, slot: "a", initialPeerId: rows[0]?.id, onclose: vi.fn() } });
}
function selectLast() { return fireEvent.click(screen.getByRole("checkbox", { name: /Лена/ })); }
function removal(peerId: number, deleted: number): CleanerProgress {
  return { peerId, scanned: deleted, total: deleted, deleted, done: true, cancelled: false, error: null };
}
async function purge() {
  await fireEvent.click(button("Удалить мои сообщения"));
  await fireEvent.click(button("Удалить"));
  await settle();
}

describe("Cleaner interaction and account continuity", () => {
  it("stops a pending count without scheduling another peer or cancelling a purge", async () => {
    const pending = deferredInvoke<number>("cleaner_count_own");
    cleaner();
    await selectLast();
    await fireEvent.click(button("Подсчитать свои"));
    const stop = screen.queryByRole("button", { name: /Остановить подсчёт/ });
    expect.soft(stop).toBeTruthy();
    if (stop) await fireEvent.click(stop);
    pending.resolve(42);
    await settle();
    expect(callsOf("cleaner_count_own")).toHaveLength(1);
    expect(callsOf("cleaner_cancel")).toHaveLength(0);
    expect(snapshot()).not.toContain("найдено");
    expect(button("Подсчитать свои").hasAttribute("disabled")).toBe(false);
  });

  it("removes the former account search and selection on slot change", async () => {
    const view = cleaner();
    await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Лена" } });
    activateAccount("other");
    await view.rerender({ dialogs, slot: "other", onclose: vi.fn() });
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("");
    expect(snapshot()).toContain("выбрано чатов: 0");
  });

  it("hides a stale count after a selection change and invalidates a failed recount", async () => {
    stubCommand("cleaner_count_own", 0);
    cleaner();
    await fireEvent.click(button("Подсчитать свои"));
    await settle();
    expect(snapshot()).toContain("найдено");
    await selectLast();
    expect.soft(snapshot()).not.toContain("найдено");
    await selectLast();
    stubCommand("cleaner_count_own", () => { throw new Error("network"); });
    await fireEvent.click(button("Подсчитать свои"));
    await settle();
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Удалить пустой чат" })).toBeNull();
  });

  it("identifies hidden selected chats and deletion scope in the confirmation", async () => {
    cleaner();
    await selectLast();
    await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Лена" } });
    await fireEvent.click(button("Удалить мои сообщения"));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("Редакция");
    expect(dialog.textContent).toContain("Лена");
    expect(dialog.textContent).toMatch(/для всех|собеседник/);
  });

  it("does not start the next peer after it disappeared while the first was processing", async () => {
    const first = deferredInvoke<CleanerProgress>("cleaner_purge_own");
    const view = cleaner();
    await selectLast();
    await purge();
    await view.rerender({ dialogs: [dialogs[0]], slot: "a", onclose: vi.fn() });
    first.resolve(removal(10, 3));
    await settle();
    expect(callsOf("cleaner_purge_own")).toHaveLength(1);
    expect(snapshot()).toContain("частично удалено сообщений: 3");
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("stops on a terminal error even if invoke itself resolves", async () => {
    stubCommand("cleaner_purge_own", { ...removal(10, 2), error: "NETWORK" });
    cleaner();
    await selectLast();
    await purge();
    expect(callsOf("cleaner_purge_own")).toHaveLength(1);
    expect(snapshot()).toContain("частично удалено сообщений: 2");
    expect(snapshot()).not.toContain("готово");
  });

  it("bounds mounted peers while keeping a match outside the initial viewport selectable", async () => {
    const many = Array.from({ length: 800 }, (_, n) => makeDialog({ id: n + 1, title: "Профиль " + n }));
    const { container } = cleaner(many);
    expect.soft(container.querySelectorAll(".dialog-row").length).toBeLessThan(24);
    await fireEvent.input(screen.getByRole("searchbox"), { target: { value: "799" } });
    await fireEvent.click(screen.getByRole("checkbox", { name: /Профиль 799/ }));
    expect(snapshot()).toContain("выбрано чатов: 2");
  });
});
