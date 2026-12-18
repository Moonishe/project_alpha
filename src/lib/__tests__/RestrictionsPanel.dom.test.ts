import { fireEvent, render, screen } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import RestrictionsPanel from "../RestrictionsPanel.svelte";
import { activateAccount } from "../ipc";
import { callsOf, stubCommand } from "../test-setup/tauri";
import type { RestrictionRow, RestrictionsPage } from "../moderation";

const first: RestrictionRow = {
  target: { id: 401, name: "Участник", username: null },
  actor: { id: 402, name: "Модератор", username: "moderator" },
  appliedAt: 1_700_000_000,
  untilDate: null,
  removed: false,
  rights: ["sendPlain"],
};

describe("channel restrictions", () => {
  beforeEach(() => activateAccount("1"));

  it("pages results with the Telegram actor and keeps an unknown actor honest", async () => {
    stubCommand("moderation_restrictions", ([args]: unknown[]): RestrictionsPage => (args as { offset: number }).offset === 0
      ? { permitted: true, rows: [first], nextOffset: 50 }
      : { permitted: true, rows: [
          { ...first, target: { id: 403, name: null, username: null }, actor: { id: 404, name: null, username: null } },
        ], nextOffset: null });
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });

    expect(callsOf("moderation_restrictions")).toHaveLength(0);
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText(/Модератор/)).toBeTruthy();
    expect(screen.getByText(/отправка текста/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Показать ещё" }));
    expect(await screen.findByText(/Администратор неизвестен.*404/)).toBeTruthy();
    expect(callsOf("moderation_restrictions")).toHaveLength(2);
  });

  it("explicitly refreshes the first page and drops identities after permission is revoked", async () => {
    const responses: RestrictionsPage[] = [
      { permitted: true, rows: [first], nextOffset: 50 },
      { permitted: false, rows: [], nextOffset: null },
    ];
    stubCommand("moderation_restrictions", () => responses.shift());
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText(/Модератор/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Обновить список" }));
    expect(await screen.findByText(/Список доступен администраторам/)).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
    expect(callsOf("moderation_restrictions")[1].args[0]).toMatchObject({ offset: 0 });
  });

  it("retries a failed refresh from offset zero instead of fetching an older page", async () => {
    stubCommand("moderation_restrictions", () => ({ permitted: true, rows: [first], nextOffset: 50 }));
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText(/Модератор/)).toBeTruthy();
    stubCommand("moderation_restrictions", () => { throw new Error("offline"); });
    await fireEvent.click(screen.getByRole("button", { name: "Обновить список" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Повторить" }));
    expect(callsOf("moderation_restrictions")[2].args[0]).toMatchObject({ offset: 0 });
  });

  it("clears rows and restarts pagination on a new peer", async () => {
    stubCommand("moderation_restrictions", () => ({ permitted: true, rows: [first], nextOffset: 50 }));
    const view = render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText(/Модератор/)).toBeTruthy();
    await view.rerender({ peerId: -1000000005678 });
    expect(screen.queryByRole("list")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(callsOf("moderation_restrictions")[1].args[0]).toMatchObject({ peerId: -1000000005678, offset: 0 });
  });

  it("rejects stale actions even after returning to the same account", async () => {
    stubCommand("moderation_restrictions", () => ({ permitted: true, rows: [first], nextOffset: 50 }));
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });
    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText(/Модератор/)).toBeTruthy();
    activateAccount("2");
    activateAccount("1");
    await fireEvent.click(screen.getByRole("button", { name: "Показать ещё" }));
    expect(callsOf("moderation_restrictions")).toHaveLength(1);
  });

  it("shows no identities when the server denies permission", async () => {
    stubCommand("moderation_restrictions", (): RestrictionsPage => ({ permitted: false, rows: [], nextOffset: null }));
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });

    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText("Список доступен администраторам с правом ограничивать участников.")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });
});
