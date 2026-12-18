import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import ServiceMediaCard from "../chat/ServiceMediaCard.svelte";
import { makeMessage } from "../../lib/test-setup/fixtures";
import type { ServiceAction } from "../../lib/ipc";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
afterEach(cleanup);

describe("service media cards", () => {
  it.each<ServiceAction>([
    { kind: "call", video: true }, { kind: "photo_changed" }, { kind: "photo_removed" },
    { kind: "gift", title: "Real gift", days: null, stars: 20 }, { kind: "pin" },
    { kind: "boost", boosts: 2 }, { kind: "topic_created", title: "Topic" },
    { kind: "join" }, { kind: "leave" },
  ])("uses the structured $kind action even with unrelated text", (service) => {
    const view = render(ServiceMediaCard, { props: { message: makeMessage(50, { kind: "service", text: "unchanged server text", service }), slot: "111" } });
    expect(view.container.querySelector("[data-service-kind]")?.getAttribute("data-service-kind")).toBe(service.kind);
    expect(view.getByText("unchanged server text")).toBeTruthy();
    expect(view.container.querySelector(".service-icon")).not.toBeNull();
    expect(view.container.querySelector(".service-preview")).toBeNull();
  });

  it("keeps legacy service text and retention badges without guessing from Russian words", () => {
    const view = render(ServiceMediaCard, { props: { message: makeMessage(51, { kind: "service", text: "Подарок звонок буст фото" }), slot: "111", deleted: true, ephemeral: true } });
    expect(view.container.querySelector("[data-service-kind]")?.getAttribute("data-service-kind")).toBe("generic");
    expect(view.getByRole("img", { name: "удалено" })).toBeTruthy();
    expect(view.getByText("самоуничтожающееся")).toBeTruthy();
    expect(view.container.querySelector(".service-icon, .service-preview")).toBeNull();
  });

  it("exposes a native keyboard action only for a real pinned message target", async () => {
    const onjump = vi.fn();
    const message = makeMessage(52, { kind: "service", service: { kind: "pin" }, replyToId: 44 });
    const view = render(ServiceMediaCard, { props: { message, slot: "111", onjump } });
    view.getByRole("button", { name: "К сообщению" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(onjump).toHaveBeenCalledWith(44);
    await view.rerender({ message, slot: "111", onjump, deleted: true });
    expect(view.queryByRole("button", { name: "К сообщению" })).toBeNull();
  });

  it("shows a round group photo only when Telegram supplies preview dimensions", async () => {
    const message = makeMessage(53, { kind: "service", service: { kind: "photo_changed" }, imageW: 320, imageH: 320 });
    const view = render(ServiceMediaCard, { props: { message, slot: "111", onopen: vi.fn() } });
    expect(view.container.querySelector(".service-preview.photo")).not.toBeNull();
    expect(view.getByRole("button", { name: "Открыть медиа" })).toBeTruthy();
    await view.rerender({ message: { ...message, imageW: 0, imageH: 0 }, slot: "111", onopen: vi.fn() });
    expect(view.container.querySelector(".service-preview")).toBeNull();
  });
});
