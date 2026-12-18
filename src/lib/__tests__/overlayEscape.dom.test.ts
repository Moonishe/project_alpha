import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import VoiceRecorder from "../VoiceRecorder.svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import SendFiles from "../SendFiles.svelte";
import Contacts from "../../views/Contacts.svelte";
import { makeDialog } from "../test-setup/fixtures";
import { stubCommand } from "../test-setup/tauri";

/**
 * F1: the recorder's Escape handler lives on the window bubble phase, and
 * stopPropagation there does not stop OTHER window listeners. An overlay
 * opened on top (forward picker, contacts) must swallow Escape in the capture
 * phase — like Confirm does — so closing the overlay never cancels the
 * recording underneath.
 */

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function press(target: Element, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  flushSync();
  return event;
}

function mountRecorder() {
  const onsend = vi.fn<(blob: Blob) => void>();
  const oncancel = vi.fn<() => void>();
  const view = render(VoiceRecorder, { props: { onsend, oncancel } });
  return { view, oncancel };
}

beforeEach(() => {
  // The pulse loop is irrelevant here; a no-op keeps it cheap.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: vi.fn() }] }),
    },
  });
  stubCommand("contacts", () => [{ id: 5, title: "Bob", photoId: null, presence: null, phone: null, username: null }]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  {
    name: "ForwardPicker",
    mount: (onclose: () => void) =>
      render(ForwardPicker, {
        props: { dialogs: [makeDialog()], onpick: vi.fn(), onclose },
      }),
    surface: () => document.querySelector<HTMLElement>(".picker .box")!,
  },
  {
    name: "Contacts",
    mount: (onclose: () => void) =>
      render(Contacts, { props: { now: 1_700_000_000, onpick: vi.fn(), onclose } }),
    surface: () => document.querySelector<HTMLElement>(".modal input.search")!,
  },
])("$name over a live VoiceRecorder", ({ mount, surface }) => {
  it("Escape closes the overlay without cancelling the recording", async () => {
    const recorder = mountRecorder();
    await settle();
    expect(document.querySelector(".recorder .dot")).not.toBeNull();

    let overlay!: { unmount: () => void };
    const onclose = vi.fn(() => overlay.unmount());
    overlay = mount(onclose);
    await settle();

    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    try {
      const event = press(surface(), "Escape");

      expect(onclose).toHaveBeenCalledTimes(1);
      expect(recorder.oncancel).not.toHaveBeenCalled();
      expect(outer).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
      // The overlay is gone; the recorder underneath keeps recording.
      expect(surface()).toBeNull();
      expect(document.querySelector(".recorder .dot")).not.toBeNull();
      recorder.view.unmount();
    } finally {
      window.removeEventListener("keydown", outer);
    }
  });
});

it("ignores Escape while composing, repeating or covered by another overlay", async () => {
  const recorder = mountRecorder();
  await settle();
  const surface = document.querySelector(".recorder")!;
  for (const props of [{ isComposing: true }, { repeat: true }]) {
    surface.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape", ...props }));
  }
  const covering = document.createElement("div");
  covering.className = "viewer";
  document.body.append(covering);
  try {
    press(surface, "Escape");
    expect(recorder.oncancel).not.toHaveBeenCalled();
  } finally {
    covering.remove();
  }
});

it("keeps a covered send dialog open and the newer dialog focused", async () => {
  const invoker = document.createElement("button");
  document.body.append(invoker);
  invoker.focus();
  const onclose = vi.fn();
  const overlay = render(SendFiles, { props: {
    files: [new File(["x"], "a.txt")], onsend: vi.fn(), onadd: vi.fn(), onpick: vi.fn(), onremove: vi.fn(), onclose,
  } });
  await settle();
  const covering = document.createElement("button");
  covering.className = "viewer";
  covering.style.zIndex = "500";
  document.body.append(covering);
  try {
    covering.focus();
    press(covering, "Escape");
    expect(onclose).not.toHaveBeenCalled();
    overlay.unmount();
    expect(document.activeElement).toBe(covering);
  } finally {
    covering.remove();
    invoker.remove();
  }
});

describe("VoiceRecorder alone", () => {
  it("Escape still cancels when no overlay is open", async () => {
    const recorder = mountRecorder();
    await settle();

    const event = press(document.querySelector(".recorder")!, "Escape");

    expect(recorder.oncancel).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("SendFiles over a live VoiceRecorder", () => {
  it("Escape closes the sendbox without cancelling the recording", async () => {
    // final-accept MED-2: SendFiles listened on the window bubble phase, so
    // stopPropagation did not stop the recorder's own window-bubble handler.
    const recorder = mountRecorder();
    await settle();
    expect(document.querySelector(".recorder .dot")).not.toBeNull();

    let overlay!: { unmount: () => void };
    const onclose = vi.fn(() => overlay.unmount());
    overlay = render(SendFiles, {
      props: {
        files: [new File(["x"], "a.txt", { type: "text/plain" })],
        onsend: vi.fn(),
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose,
      },
    });
    await settle();
    expect(document.querySelector(".sendbox")).not.toBeNull();

    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    try {
      const event = press(document.querySelector(".sendbox")!, "Escape");

      expect(onclose).toHaveBeenCalledTimes(1);
      expect(recorder.oncancel).not.toHaveBeenCalled();
      expect(outer).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector(".sendbox")).toBeNull();
      expect(document.querySelector(".recorder .dot")).not.toBeNull();
      recorder.view.unmount();
    } finally {
      window.removeEventListener("keydown", outer);
    }
  });
});
