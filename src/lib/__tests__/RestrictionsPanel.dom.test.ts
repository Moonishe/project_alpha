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

  it("shows no identities when the server denies permission", async () => {
    stubCommand("moderation_restrictions", (): RestrictionsPage => ({ permitted: false, rows: [], nextOffset: null }));
    render(RestrictionsPanel, { props: { slot: "1", peerId: -1000000001234 } });

    await fireEvent.click(screen.getByRole("button", { name: /Ограничения участников/ }));
    expect(await screen.findByText("Список доступен администраторам с правом ограничивать участников.")).toBeTruthy();
    expect(screen.queryByRole("list")).toBeNull();
  });
});
