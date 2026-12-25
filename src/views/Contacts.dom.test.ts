import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import { callsOf, deferredInvoke, stubCommand } from "../lib/test-setup/tauri";
import Contacts from "./Contacts.svelte";
import contactsSource from "./Contacts.svelte?raw";
import { settings } from "../lib/settings.svelte";
import { componentCss } from "../lib/test-setup/styleCheck";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

afterEach(cleanup);
const alice = { id: 1, title: "Alice", username: "alice_test", phone: "79991112233", presence: null, photoId: null };
const bob = { ...alice, id: 2, title: "Bob", username: null, phone: null };
const mountContacts = () => render(Contacts, { props: { now: 0, slot: "A", onclose: vi.fn(), onpick: vi.fn() } });

it("disables contact-row motion in low-quality mode", () => {
  const css = componentCss(contactsSource);
  expect(css).toContain(':global(:root:is([data-reduced-motion="true"], [data-eco="true"], [data-bg-idle="true"], [data-hq="false"])) .contact');
});

it("preserves the new chat focus after choosing a contact and restores the launcher only on cancel", async () => {
  stubCommand("contacts", [alice]);
  const launcher = document.createElement("button");
  const composer = document.createElement("textarea");
  document.body.append(launcher, composer);
  try {
    launcher.focus();
    const view = render(Contacts, { props: { now: 0, slot: "A", onclose: vi.fn(), onpick: () => composer.focus() } });
    await tick();
    await fireEvent.click(view.container.querySelector(".contact")!);
    view.unmount();
    expect(document.activeElement).toBe(composer);

    launcher.focus();
    const cancelled = mountContacts();
    await tick();
    cancelled.unmount();
    expect(document.activeElement).toBe(launcher);
  } finally {
    launcher.remove();
    composer.remove();
  }
});

it("clears contact search before closing and respects composition, repeats and overlying menus", async () => {
  stubCommand("contacts", [alice, bob]);
  const onclose = vi.fn();
  const view = render(Contacts, { props: { now: 0, slot: "A", onclose, onpick: vi.fn() } });
  const input = view.getByRole("searchbox") as HTMLInputElement;
  await fireEvent.input(input, { target: { value: "Alice" } });
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  try {
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("Alice");
  } finally {
    menu.remove();
  }
  await fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  await fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
  await fireEvent.keyDown(input, { key: "Escape", repeat: true });
  expect(onclose).not.toHaveBeenCalled();
  expect(input.value).toBe("Alice");
  await fireEvent.keyDown(input, { key: "Escape" });
  expect(onclose).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("");
  await fireEvent.keyDown(input, { key: "Escape" });
  expect(onclose).toHaveBeenCalledOnce();
});

it("reopens during outro without keeping the exiting keyboard guard or restoring an old launcher", async () => {
  stubCommand("contacts", [alice]);
  const launcher = document.createElement("button");
  const composer = document.createElement("textarea");
  document.body.append(launcher, composer);
  const onclose = vi.fn();
  launcher.focus();
  const view = render(Contacts, { props: { now: 0, slot: "A", onclose, onpick: () => composer.focus() } });
  try {
    await tick();
    await fireEvent.click(view.container.querySelector(".contact")!);
    const box = view.getByRole("dialog");
    await fireEvent(box, new Event("outrostart"));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent(box, new Event("introstart"));
    expect(box.hasAttribute("data-sheet-exiting")).toBe(false);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledOnce();
    view.unmount();
    expect(document.activeElement).toBe(composer);
  } finally {
    view.unmount();
    launcher.remove();
    composer.remove();
  }
});

it("finds contacts despite е/ё and spacing and opens the first filtered result with Enter", async () => {
  const fyodor = { ...bob, title: "Фёдор  Лесов" };
  stubCommand("contacts", [alice, fyodor]);
  const onpick = vi.fn();
  const view = render(Contacts, { props: { now: 0, slot: "A", onclose: vi.fn(), onpick } });
  const input = view.getByRole("searchbox") as HTMLInputElement;
  await fireEvent.keyDown(input, { key: "Enter" });
  await fireEvent.input(input, { target: { value: "  ФЕДОР Лесов " } });
  await fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  await fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(onpick).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("Фёдор");
  await fireEvent.keyDown(input, { key: "Enter" });
  expect(onpick).toHaveBeenCalledWith(fyodor);
  const row = view.container.querySelector<HTMLButtonElement>(".contact")!;
  row.focus();
  await fireEvent.keyDown(row, { key: "а", code: "KeyF", ctrlKey: true });
  expect(document.activeElement).toBe(input);
  expect(input.selectionEnd).toBe(input.value.length);
});

it("grows the contact virtualization height at large text sizes", async () => {
  const original = settings.textScalePct;
  try {
    settings.textScalePct = 100;
    stubCommand("contacts", [alice, bob]);
    const view = mountContacts();
    await tick();
    const row = view.container.querySelector<HTMLElement>(".row")!;
    expect(row.style.height).toBe("58px");
    settings.textScalePct = 200;
    await tick();
    expect(parseInt(row.style.height, 10)).toBeGreaterThanOrEqual(82);
  } finally {
    settings.textScalePct = original;
  }
});

it("searches by username and formatted phone without reloading contacts", async () => {
  stubCommand("contacts", [alice, bob]);
  const view = mountContacts();
  const input = view.getByRole("searchbox");
  for (const value of ["@Alice_test", "+7 (999) 111-22-33", "alice"]) {
    await fireEvent.input(input, { target: { value } });
    expect(view.container.textContent).toContain("Alice");
    expect(view.container.textContent).not.toContain("Bob");
  }
  expect(callsOf("contacts")).toHaveLength(1);
});

it("resets search on account switch and ignores the old response", async () => {
  const previous = deferredInvoke("contacts");
  const current = deferredInvoke("contacts");
  const view = mountContacts();
  const input = view.getByRole("searchbox") as HTMLInputElement;
  await fireEvent.input(input, { target: { value: "Alice" } });
  await view.rerender({ slot: "B" });
  current.resolve([bob]);
  await tick();
  previous.resolve([alice]);
  await tick();
  expect(input.value).toBe("");
  expect(view.container.textContent).toContain("Bob");
  expect(view.container.textContent).not.toContain("Alice");
});

it("retries a failed read without closing the window or losing the search", async () => {
  const failed = deferredInvoke("contacts");
  const view = mountContacts();
  await fireEvent.input(view.getByRole("searchbox"), { target: { value: "Bob" } });
  failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
  await tick();
  stubCommand("contacts", [alice, bob]);
  await fireEvent.click(view.getByText("Повторить"));
  await tick();
  expect(view.container.textContent).toContain("Bob");
  expect(view.container.textContent).not.toContain("Alice");
  expect(callsOf("contacts")).toHaveLength(2);
});

it("moves past the mounted window and enters at the first match after scrolling", async () => {
  stubCommand("contacts", Array.from({ length: 500 }, (_, i) => ({ ...bob, id: i + 1, title: `Name #${i}` })));
  const view = mountContacts();
  const input = view.getByRole("searchbox");
  await tick();
  const viewport = view.container.querySelector<HTMLElement>(".viewport")!;
  const frame = async () => {
    await new Promise(requestAnimationFrame);
    await tick();
  };
  viewport.scrollTop = 58 * 100;
  await fireEvent.scroll(viewport);
  await frame();
  const rows = view.container.querySelectorAll<HTMLButtonElement>(".contact");
  expect(rows[0].textContent).not.toContain("Name #0");
  const numberOf = (row: HTMLButtonElement) => Number(row.querySelector(".title")!.textContent!.split("#")[1]);
  const previous = numberOf(rows[0]) - 1;
  rows[0].focus();
  await fireEvent.keyDown(rows[0], { key: "ArrowUp" });
  await frame();
  expect(document.activeElement?.querySelector(".title")?.textContent).toBe("Name #" + previous);
  const updated = view.container.querySelectorAll<HTMLButtonElement>(".contact");
  const last = updated[updated.length - 1];
  const next = numberOf(last) + 1;
  last.focus();
  await fireEvent.keyDown(last, { key: "ArrowDown" });
  await frame();
  expect(document.activeElement?.querySelector(".title")?.textContent).toBe("Name #" + next);
  input.focus();
  await fireEvent.keyDown(input, { key: "ArrowDown" });
  await frame();
  expect(document.activeElement?.querySelector(".title")?.textContent).toBe("Name #0");
});

it("starts a new filtered list at the top and moves between search and contacts", async () => {
  stubCommand("contacts", [alice, bob]);
  const view = mountContacts();
  const input = view.getByRole("searchbox");
  await tick();
  const viewport = view.container.querySelector<HTMLElement>(".viewport")!;
  viewport.scrollTop = 1400;
  await fireEvent.input(input, { target: { value: "bo" } });
  expect(view.container.querySelector(".viewport")?.scrollTop).toBe(0);
  await fireEvent.keyDown(input, { key: "ArrowDown", shiftKey: true });
  expect(document.activeElement).toBe(input);
  await fireEvent.keyDown(input, { key: "ArrowDown" });
  const row = view.container.querySelector(".contact")!;
  expect(document.activeElement).toBe(row);
  await fireEvent.keyDown(row, { key: "ArrowUp" });
  expect(document.activeElement).toBe(input);
});

it("does not export real contact data while streamer masking is enabled", async () => {
  const previous = settings.streamerMode;
  settings.streamerMode = true;
  try {
    stubCommand("contacts", [alice]);
    const view = mountContacts();
    await tick();
    const exportButton = view.container.querySelector<HTMLButtonElement>(".contacts-export-btn")!;
    expect(exportButton.disabled).toBe(true);
    expect(view.container.textContent).toContain("Чат 1");
    expect(view.container.textContent).not.toContain("Alice");
  } finally {
    settings.streamerMode = previous;
  }
});
