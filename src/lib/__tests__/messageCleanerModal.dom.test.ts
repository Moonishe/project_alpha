import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { activateAccount, type CleanerProgress } from "../ipc";
import MessageCleanerModal from "../MessageCleanerModal.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock, stubCommand, type MockChannel } from "../test-setup/tauri";

function checkboxFor(container: HTMLElement, title: string): HTMLInputElement {
  const row = [...container.querySelectorAll<HTMLLabelElement>("label.dialog-row")].find((el) =>
    el.querySelector(".row-title")?.textContent?.trim() === title,
  );
  if (!row) throw new Error(`Dialog row not found: ${title}`);
  const input = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`Checkbox not found for: ${title}`);
  return input;
}

describe("MessageCleanerModal", () => {
  beforeEach(() => {
    resetTauriMock();
    activateAccount("acc1");
  });

  afterEach(() => {
    cleanup();
  });

  it("navigates virtualized results without selecting a dialog or moving during a scan", async () => {
    const dialogs = Array.from({ length: 30 }, (_, i) => makeDialog({ id: i + 1, title: "Чат " + (i + 1) }));
    const { container, getByRole } = render(MessageCleanerModal, { props: { dialogs, slot: "acc1", onclose: vi.fn() } });
    const search = getByRole("searchbox");
    const viewport = container.querySelector<HTMLElement>(".dialog-list .viewport")!;
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 100 });
    const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name });
    const at = (n: number) => waitFor(() => expect(document.activeElement).toBe(checkboxFor(container, "Чат " + n)));
    search.focus();
    await fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).toBe(search);
    await key("ArrowDown");
    await at(1);
    await key("ArrowUp");
    expect(document.activeElement).toBe(search);
    await key("ArrowDown");
    await key("End");
    await at(30);
    await key("PageUp");
    await at(28);
    await key("PageDown");
    await at(30);
    await key("Home");
    await at(1);
    expect(container.querySelectorAll(".dialog-row input:checked")).toHaveLength(0);
    await fireEvent.input(search, { target: { value: "Чат 2" } });
    search.focus();
    await key("ArrowDown");
    await at(2);
    await key("ArrowDown");
    await at(20);
    const pending = deferredInvoke<number>("cleaner_count_own");
    const current = checkboxFor(container, "Чат 20");
    await fireEvent.click(current);
    await fireEvent.click(getByRole("button", { name: "Подсчитать свои" }));
    expect(current.disabled).toBe(true);
    const event = new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true });
    current.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(callsOf("cleaner_purge_own")).toHaveLength(0);
    pending.resolve(0);
    await waitFor(() => expect(current.disabled).toBe(false));
  });

  it("hides 'Удалить пустой чат' for Saved Messages and non-empty user chats, but allows empty user chats with history warning", async () => {
    const saved = makeDialog({
      id: 1,
      kind: "saved",
      title: "Избранное",
      lastId: 5,
      lastText: "Заметка",
    });
    const nonEmptyUser = makeDialog({
      id: 2,
      kind: "user",
      title: "Bob",
      lastId: 10,
      lastText: "Привет",
    });
    const emptyUser = makeDialog({
      id: 3,
      kind: "user",
      title: "Empty",
      lastId: 0,
      lastText: "",
    });

    const { container, queryByRole, getByRole, getByText } = render(MessageCleanerModal, {
      props: {
        dialogs: [saved, nonEmptyUser, emptyUser],
        slot: "acc1",
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "Избранное"));
    expect(queryByRole("button", { name: "Удалить пустой чат" })).toBeNull();
    expect(callsOf("delete_chat")).toHaveLength(0);

    await fireEvent.click(checkboxFor(container, "Избранное"));
    await fireEvent.click(checkboxFor(container, "Bob"));
    expect(queryByRole("button", { name: "Удалить пустой чат" })).toBeNull();

    await fireEvent.click(checkboxFor(container, "Bob"));
    await fireEvent.click(checkboxFor(container, "Empty"));
    expect(queryByRole("button", { name: "Удалить пустой чат" })).toBeNull();

    stubCommand("cleaner_count_own", () => 2);
    await fireEvent.click(getByRole("button", { name: "Подсчитать свои" }));
    await waitFor(() => {
      expect(getByText("Найдено своих сообщений: 2.")).toBeTruthy();
    });
    expect(queryByRole("button", { name: "Удалить пустой чат" })).toBeNull();

    stubCommand("cleaner_count_own", () => 0);
    await fireEvent.click(getByRole("button", { name: "Подсчитать свои" }));
    const deleteBtn = await waitFor(() => getByRole("button", { name: "Удалить пустой чат" }));
    await fireEvent.click(deleteBtn);

    expect(
      getByText("Чат «Empty» и его история будут удалены у вас. Это нельзя отменить."),
    ).toBeTruthy();

    await fireEvent.click(getByRole("button", { name: "Удалить" }));
    await waitFor(() => {
      expect(callsOf("delete_chat")).toHaveLength(1);
    });
    expect(callsOf("delete_chat")[0].args[0]).toEqual({ slot: "acc1", peerId: 3 });
  });

  it("rechecks an empty dialog when new messages arrive during confirmation", async () => {
    const empty = makeDialog({ id: 10, title: "Empty" });
    const props = { dialogs: [empty], initialPeerId: 10, slot: "acc1", onclose: vi.fn() };
    const view = render(MessageCleanerModal, { props });
    stubCommand("cleaner_count_own", 0);
    await fireEvent.click(view.getByRole("button", { name: "Подсчитать свои" }));
    await fireEvent.click(await view.findByRole("button", { name: "Удалить пустой чат" }));
    await view.rerender({ ...props, dialogs: [{ ...empty, lastId: 12, lastText: "New arrival" }] });
    await fireEvent.click(view.getByRole("button", { name: "Удалить" }));
    expect(callsOf("delete_chat")).toHaveLength(0);
    expect(view.getByRole("alert").textContent).toContain("измен");
  });

  it.each(["purge", "leave"])("drops %s confirmation from a previous account generation", async (action) => {
    const view = render(MessageCleanerModal, {
      props: {
        dialogs: [makeDialog({ id: -10, kind: "group", title: "Group" })],
        initialPeerId: -10, slot: "acc1", onclose: vi.fn(),
      },
    });
    await fireEvent.click(view.getByRole("button", {
      name: action === "purge" ? "Удалить мои сообщения" : "Покинуть группу",
    }));
    activateAccount("acc2");
    activateAccount("acc1");
    await fireEvent.click(view.getByRole("button", { name: action === "purge" ? "Удалить" : "Покинуть" }));
    expect(callsOf("cleaner_purge_own")).toHaveLength(0);
    expect(callsOf("delete_chat")).toHaveLength(0);
    expect(view.getByRole("alert")).toBeTruthy();
  });

  it("requires a fresh purge confirmation if a selected dialog has disappeared", async () => {
    const dialogs = [makeDialog({ id: 10, title: "First" }), makeDialog({ id: 11, title: "Second" })];
    const props = { dialogs, initialPeerId: 10, slot: "acc1", onclose: vi.fn() };
    const view = render(MessageCleanerModal, { props });
    await fireEvent.click(checkboxFor(view.container, "Second"));
    await fireEvent.click(view.getByRole("button", { name: "Удалить мои сообщения" }));
    await view.rerender({ ...props, dialogs: [dialogs[1]] });
    await fireEvent.click(view.getByRole("button", { name: "Удалить" }));
    expect(callsOf("cleaner_purge_own")).toHaveLength(0);
    expect(view.getByRole("alert")).toBeTruthy();
  });

  it("never starts the next chat after Stop, even when cancellation of the current chat fails", async () => {
    const first = deferredInvoke<CleanerProgress>("cleaner_purge_own");
    stubCommand("cleaner_cancel", () => { throw new Error("cancel failed"); });
    const view = render(MessageCleanerModal, {
      props: {
        dialogs: [makeDialog({ id: 10, title: "First" }), makeDialog({ id: 11, title: "Second" })],
        initialPeerId: 10, slot: "acc1", onclose: vi.fn(),
      },
    });
    await fireEvent.click(checkboxFor(view.container, "Second"));
    await fireEvent.click(view.getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(view.getByRole("button", { name: "Удалить" }));
    await fireEvent.click(view.getByRole("button", { name: "Остановить" }));
    await view.findByRole("alert");
    first.resolve({ peerId: 10, scanned: 2, deleted: 2, total: 2, done: true, cancelled: false, error: null });
    await view.findByRole("button", { name: "Удалить мои сообщения" });
    expect(callsOf("cleaner_purge_own")).toHaveLength(1);
    expect(view.container.textContent).toContain("Остановлено. Удалено сообщений: 2.");
  });

  it("includes deleted count from a failed chat in partial purge summary", async () => {
    const first = makeDialog({ id: 10, kind: "user", title: "First", lastId: 2, lastText: "a" });
    const second = makeDialog({ id: 20, kind: "user", title: "Second", lastId: 4, lastText: "b" });

    stubCommand("cleaner_purge_own", (args: unknown[]) => {
      const payload = args[0] as {
        peerId: number;
        onProgress: MockChannel & { onmessage?: (p: CleanerProgress) => void };
      };
      if (payload.peerId === 10) {
        payload.onProgress.onmessage?.({
          peerId: 10,
          scanned: 2,
          deleted: 2,
          total: 2,
          done: true,
          cancelled: false,
          error: null,
        });
        return undefined;
      }
      payload.onProgress.onmessage?.({
        peerId: 20,
        scanned: 4,
        deleted: 4,
        total: 8,
        done: true,
        cancelled: false,
        error: "FLOOD_WAIT",
      });
      throw { code: "NETWORK", message: "connection lost" };
    });

    const { container, getByRole, getByText } = render(MessageCleanerModal, {
      props: {
        dialogs: [first, second],
        slot: "acc1",
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(checkboxFor(container, "Second"));
    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));

    await waitFor(() => {
      expect(getByText("Частично удалено сообщений: 6.")).toBeTruthy();
    });
    expect(getByRole("alert")).toBeTruthy();
  });

  it("updates partial purge summary when late onProgress packet arrives after reject", async () => {
    const first = makeDialog({ id: 10, kind: "user", title: "First", lastId: 2, lastText: "a" });
    const second = makeDialog({ id: 20, kind: "user", title: "Second", lastId: 4, lastText: "b" });

    stubCommand("cleaner_purge_own", (args: unknown[]) => {
      const payload = args[0] as {
        peerId: number;
        onProgress: MockChannel & { onmessage?: (p: CleanerProgress) => void };
      };
      if (payload.peerId === 10) {
        payload.onProgress.onmessage?.({
          peerId: 10,
          scanned: 2,
          deleted: 2,
          total: 2,
          done: true,
          cancelled: false,
          error: null,
        });
        return undefined;
      }
      queueMicrotask(() => {
        payload.onProgress.onmessage?.({
          peerId: 20,
          scanned: 4,
          deleted: 4,
          total: 8,
          done: true,
          cancelled: false,
          error: "FLOOD_WAIT",
        });
      });
      throw { code: "NETWORK", message: "connection lost" };
    });

    const { container, getByRole, getByText } = render(MessageCleanerModal, {
      props: {
        dialogs: [first, second],
        slot: "acc1",
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(checkboxFor(container, "Second"));
    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));

    await waitFor(() => {
      expect(getByText("Частично удалено сообщений: 6.")).toBeTruthy();
    });
    expect(getByRole("alert")).toBeTruthy();
  });

  it("keeps a new count when a prior failed purge reports late progress", async () => {
    let report: ((p: CleanerProgress) => void) | undefined;
    stubCommand("cleaner_purge_own", (args: unknown[]) => {
      report = (args[0] as { onProgress: { onmessage: typeof report } }).onProgress.onmessage;
      throw new Error("offline");
    });
    stubCommand("cleaner_count_own", 15);
    const { container, getByRole, findByText } = render(MessageCleanerModal, {
      props: { dialogs: [makeDialog({ id: 10, title: "First" })], slot: "acc1", onclose: vi.fn() },
    });
    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));
    await waitFor(() => expect(getByRole("alert")).toBeTruthy());
    await fireEvent.click(getByRole("button", { name: "Подсчитать свои" }));
    await findByText("Найдено своих сообщений: 15.");
    report?.({ peerId: 10, scanned: 5, deleted: 2, total: 5, done: true, cancelled: false, error: "offline" });
    await Promise.resolve();
    expect(container.textContent).toContain("Найдено своих сообщений: 15.");
  });

  it("releases the scan after a same-slot generation change", async () => {
    const count = deferredInvoke<number>("cleaner_count_own");
    const { container, getByRole } = render(MessageCleanerModal, {
      props: { dialogs: [makeDialog({ id: 10, title: "First" })], slot: "acc1", onclose: vi.fn() },
    });
    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(getByRole("button", { name: "Подсчитать свои" }));
    activateAccount("acc2");
    activateAccount("acc1");
    count.resolve(15);
    await waitFor(() => expect(getByRole("button", { name: "Подсчитать свои" }).hasAttribute("disabled")).toBe(false));
    expect(container.textContent).not.toContain("Найдено своих сообщений: 15");
  });

  it("stops before the second chat if the terminal result precedes the channel", async () => {
    const purge = deferredInvoke<CleanerProgress>("cleaner_purge_own");
    const { container, getByRole } = render(MessageCleanerModal, {
      props: {
        dialogs: [makeDialog({ id: 10, title: "First" }), makeDialog({ id: 11, title: "Second" })],
        slot: "acc1", onclose: vi.fn(),
      },
    });
    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(checkboxFor(container, "Second"));
    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));
    purge.resolve({ peerId: 10, scanned: 4, deleted: 2, total: 4, done: true, cancelled: true, error: null });
    await waitFor(() => expect(container.textContent).toContain("Остановлено. Удалено сообщений: 2."));
    expect(callsOf("cleaner_purge_own")).toHaveLength(1);
  });

  it.each(["acc1", undefined])("passes the captured slot to cleaner_cancel (prop = %s)", async (slot) => {
    const first = makeDialog({ id: 10, kind: "user", title: "First", lastId: 2, lastText: "a" });
    const pendingPurge = deferredInvoke<void>("cleaner_purge_own");

    const { container, getByRole } = render(MessageCleanerModal, {
      props: {
        dialogs: [first],
        slot,
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "First"));
    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));

    const stopBtn = await waitFor(() => getByRole("button", { name: "Остановить" }));
    await fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(callsOf("cleaner_cancel")).toHaveLength(1);
    });
    expect(callsOf("cleaner_cancel")[0].args[0]).toEqual({ slot: "acc1" });

    pendingPurge.resolve(undefined);
    await waitFor(() => {
      expect(getByRole("button", { name: "Удалить мои сообщения" })).toBeTruthy();
    });
  });

  it("disables local-only deletion with explanation when a channel is selected and re-enables for everyone", async () => {
    const channel = makeDialog({
      id: -100123,
      kind: "channel",
      title: "My Channel",
      lastId: 1,
      lastText: "post",
    });

    stubCommand("cleaner_purge_own", () => undefined);

    const { container, getByLabelText, getByRole } = render(MessageCleanerModal, {
      props: {
        dialogs: [channel],
        slot: "acc1",
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "My Channel"));
    await fireEvent.click(getByLabelText("Удалить также у собеседника (если возможно)"));

    expect(getByRole("alert").textContent).toContain(
      "В каналах и супергруппах сообщения можно удалить только для всех",
    );
    const deleteBtn = getByRole("button", { name: "Удалить мои сообщения" }) as HTMLButtonElement;
    expect(deleteBtn.disabled).toBe(true);
    await fireEvent.click(deleteBtn);
    expect(callsOf("cleaner_purge_own")).toHaveLength(0);

    await fireEvent.click(getByRole("button", { name: "Включить для всех" }));
    expect(deleteBtn.disabled).toBe(false);
    await fireEvent.click(deleteBtn);
    await fireEvent.click(getByRole("button", { name: "Удалить" }));

    await waitFor(() => {
      expect(callsOf("cleaner_purge_own")).toHaveLength(1);
    });
    expect((callsOf("cleaner_purge_own")[0].args[0] as { revoke: boolean }).revoke).toBe(true);
  });
});
