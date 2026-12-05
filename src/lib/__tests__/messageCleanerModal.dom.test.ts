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

  it("passes slot to cleaner_cancel when stopping an active purge", async () => {
    const first = makeDialog({ id: 10, kind: "user", title: "First", lastId: 2, lastText: "a" });
    const pendingPurge = deferredInvoke<void>("cleaner_purge_own");

    const { container, getByRole } = render(MessageCleanerModal, {
      props: {
        dialogs: [first],
        slot: "acc1",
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

  it("shows hint and localized error when revoke=false is used on a channel", async () => {
    const channel = makeDialog({
      id: -100123,
      kind: "channel",
      title: "My Channel",
      lastId: 1,
      lastText: "post",
    });

    stubCommand("cleaner_purge_own", () => {
      throw {
        code: "CLEANER_LOCAL_DELETE_UNSUPPORTED",
        message: "Channel messages cannot be deleted only for you.",
      };
    });

    const { container, getByLabelText, getByRole, getByText } = render(MessageCleanerModal, {
      props: {
        dialogs: [channel],
        slot: "acc1",
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(checkboxFor(container, "My Channel"));
    await fireEvent.click(getByLabelText("Удалить также у собеседника (если возможно)"));

    expect(
      getByText("В каналах и супергруппах сообщения можно удалить только для всех."),
    ).toBeTruthy();

    await fireEvent.click(getByRole("button", { name: "Удалить мои сообщения" }));
    await fireEvent.click(getByRole("button", { name: "Удалить" }));

    await waitFor(() => {
      expect(getByRole("alert").textContent).toContain(
        "В каналах и супергруппах сообщения нельзя удалить только у себя",
      );
    });
    const purgeCalls = callsOf("cleaner_purge_own");
    expect(purgeCalls).toHaveLength(1);
    expect((purgeCalls[0].args[0] as { revoke: boolean }).revoke).toBe(false);
  });
});
