import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import Contacts from "../../views/Contacts.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { stubCommand } from "../test-setup/tauri";
import { trapFocusInContainer, visibleTabbables } from "../overlay";

/**
 * F9: the forward picker and the contacts modal own the keyboard while open,
 * like Confirm: aria-modal, a Tab trap inside the box, and focus back to the
 * invoking element when they close.
 */

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function press(target: Element, key: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

function invokerButton(): HTMLButtonElement {
  const invoker = document.createElement("button");
  invoker.textContent = "Open overlay";
  document.body.append(invoker);
  invoker.focus();
  return invoker;
}

beforeEach(() => {
  // Contacts loads through api.contacts(); an empty list keeps the focusable
  // set deterministic (close button + search field, no virtual rows).
  stubCommand("contacts", () => []);
});

afterEach(() => {
  cleanup();
});

describe("native focusable elements", () => {
  it("includes summary and contenteditable controls in the Tab trap", () => {
    const root = document.createElement("section");
    root.innerHTML = '<details open><summary>Details</summary><p contenteditable="">Editable text</p><p contenteditable="false">Read-only text</p><p contenteditable="true" tabindex="-1">Programmatic only</p></details>';
    document.body.append(root);

    const items = visibleTabbables(root);
    const [summary, editor] = items;
    expect(items).toHaveLength(2);
    expect(summary?.tagName).toBe("SUMMARY");
    expect(editor?.getAttribute("contenteditable")).toBe("");

    editor.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    expect(trapFocusInContainer(event, root)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(summary);
    root.remove();
  });
});

describe.each([
  {
    name: "ForwardPicker",
    mount: (onclose: () => void) =>
      render(ForwardPicker, {
        props: { dialogs: [makeDialog()], onpick: vi.fn(), onclose },
      }),
    box: () => document.querySelector<HTMLElement>(".picker .box")!,
  },
  {
    name: "Contacts",
    mount: (onclose: () => void) =>
      render(Contacts, { props: { now: 1_700_000_000, onpick: vi.fn(), onclose } }),
    box: () => document.querySelector<HTMLElement>(".modal")!,
  },
])("$name focus management", ({ mount, box }) => {
  it("is aria-modal and focuses the search field on open", async () => {
    const onclose = vi.fn();
    mount(onclose);
    await settle();

    expect(box().getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(box().querySelector("input[type=search]"));
  });

  it("traps Tab between the first and last focusable in the box", async () => {
    const onclose = vi.fn();
    mount(onclose);
    await settle();

    const items = [...box().querySelectorAll<HTMLElement>(FOCUSABLE)];
    expect(items.length).toBeGreaterThanOrEqual(2);
    const first = items[0];
    const last = items[items.length - 1];

    last.focus();
    press(last, "Tab");
    expect(document.activeElement).toBe(first);

    first.focus();
    press(first, "Tab", true);
    expect(document.activeElement).toBe(last);
  });

  it("returns focus to the invoker when Escape closes it", async () => {
    const invoker = invokerButton();
    let view!: { unmount: () => void };
    const onclose = vi.fn(() => view.unmount());
    view = mount(onclose);
    await settle();

    press(box(), "Escape");

    expect(onclose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(invoker);
  });
});
