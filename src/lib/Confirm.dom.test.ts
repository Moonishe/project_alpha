import { flushSync, mount, tick, unmount } from "svelte";
import { describe, expect, it, vi } from "vitest";
import Confirm from "./Confirm.svelte";
import { onTestCleanup } from "./test-setup/cleanup";

function mountConfirm(onconfirm: (checked: boolean) => void | Promise<void> = vi.fn()) {
  const target = document.createElement("div");
  document.body.append(target);
  const oncancel = vi.fn();
  const component = mount(Confirm, {
    target,
    props: {
      title: "Delete chat?",
      text: "This cannot be undone.",
      confirmLabel: "Delete",
      onconfirm,
      oncancel,
    },
  });
  flushSync();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unmount(component);
    flushSync();
  };
  onTestCleanup(dispose);
  return { target, oncancel, unmount: dispose };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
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

describe("Confirm keyboard and focus management", () => {
  it("focuses Cancel initially, traps Tab, and returns focus to the invoker", async () => {
    const invoker = document.createElement("button");
    invoker.textContent = "Open confirm";
    document.body.append(invoker);
    invoker.focus();
    const view = mountConfirm();
    await settle();

    const cancel = view.target.querySelector<HTMLButtonElement>("button.ghost")!;
    const confirm = view.target.querySelector<HTMLButtonElement>("button.danger")!;
    expect(document.activeElement).toBe(cancel);

    confirm.focus();
    press(confirm, "Tab");
    expect(document.activeElement).toBe(cancel);
    press(cancel, "Tab", true);
    expect(document.activeElement).toBe(confirm);

    view.unmount();
    expect(document.activeElement).toBe(invoker);
  });

  it("handles Escape once without reaching another window layer", async () => {
    const view = mountConfirm();
    await settle();
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    onTestCleanup(() => window.removeEventListener("keydown", outer));

    const event = press(view.target.querySelector(".box")!, "Escape");

    expect(view.oncancel).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("ignores duplicate confirmation while the action is pending", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((done) => (resolve = done));
    const onconfirm = vi.fn(() => pending);
    const view = mountConfirm(onconfirm);
    await settle();
    const confirm = view.target.querySelector<HTMLButtonElement>("button.danger")!;

    confirm.click();
    flushSync();
    confirm.click();
    await settle();

    expect(onconfirm).toHaveBeenCalledTimes(1);
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute("aria-busy")).toBe("true");

    resolve();
    await settle();
    expect(confirm.disabled).toBe(false);
  });
});
