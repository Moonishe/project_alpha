import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { settle } from "../../lib/test-setup/chat";
import { makeDialog } from "../../lib/test-setup/fixtures";
import { stubCommand } from "../../lib/test-setup/tauri";
import Main from "../Main.svelte";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

const initialWidth = window.innerWidth;
const widthKey = "project_alpha.infoWidth";
afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: initialWidth });
  localStorage.clear();
});

it("changes the fresh 560px overlay to 340px on the first compact click, and back to 600px", async () => {
  localStorage.clear();
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1000 });
  const dialogs = [makeDialog({ id: 7, title: "Alice" })];
  stubCommand("cached_dialogs", () => dialogs);
  stubCommand("load_dialogs", () => ({ dialogs, done: true, start: 0, resync_id: 1 }));
  stubCommand("accounts_list", []);
  stubCommand("folders", []);
  stubCommand("peer_info", { id: 7, kind: "user", title: "Alice", about: "", media: [] });
  stubCommand("contact_last_seen", null);
  stubCommand("set_active_chat", () => undefined);
  stubCommand("set_unread", () => undefined);
  const { container } = render(Main, {
    props: { me: { id: 42, name: "Test", username: null, phone: null, photoId: null }, onstate: vi.fn() },
  });
  await settle();
  await fireEvent.click(container.querySelector<HTMLElement>('[data-dialog-id="7"]')!);
  await settle();
  await fireEvent.click(screen.getAllByRole("button", { name: "Информация о чате" })[0]);
  await settle();
  const panel = screen.getByRole("dialog", { name: "Информация о чате" });
  const renderedWidth = () => panel.style.getPropertyValue("--info-panel-w");
  expect(renderedWidth()).toBe("560px");
  expect(localStorage.getItem(widthKey)).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "Компактный вертикальный вид" }));
  await settle();
  expect(renderedWidth()).toBe("340px");
  expect(localStorage.getItem(widthKey)).toBe("340");
  await fireEvent.click(screen.getByRole("button", { name: "Широкий горизонтальный вид" }));
  await settle();
  expect(renderedWidth()).toBe("600px");
  expect(localStorage.getItem(widthKey)).toBe("600");
  expect(screen.getByRole("button", { name: "Компактный вертикальный вид" })).toBeTruthy();
});
