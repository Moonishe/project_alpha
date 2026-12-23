import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync } from "svelte";
import { click, messageMenuAction, mountChat, openContextMenu, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Three rows so a drag has a range to cover. */
function mountRows() {
  mountChat({
    slot: "111",
    cached: [makeMessage(1), makeMessage(2), makeMessage(3)],
  });
}

function rowAt(key: number): HTMLElement {
  const row = document.querySelector<HTMLElement>(`.row[data-row-key="${key}"]`);
  if (!row) throw new Error(`row ${key} is not rendered`);
  return row;
}

/** Places every mounted row at a known vertical strip: row N occupies
 *  [N*100, N*100+100). happy-dom has no layout (its elementFromPoint is a
 *  hard-coded `return null`), so the tests drive the geometry the handlers
 *  read — including the hit test the drag tracker relies on. */
function stubGeometry(): void {
  const chatRect = document.querySelector<HTMLElement>(".chat")!.getBoundingClientRect();
  for (const row of document.querySelectorAll<HTMLElement>("[data-row-key]")) {
    const key = Number(row.dataset.rowKey);
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      ...chatRect,
      left: chatRect.left,
      top: (key - 1) * 100,
      bottom: (key - 1) * 100 + 100,
      height: 100,
    } as DOMRect);
  }
  // happy-dom cannot hit-test: its elementFromPoint is a stubbed `return
  // null`, and it has no layout either, so row rects are only as wide as the
  // geometry stubbed above. The drag tracker reads the row under the pointer
  // through elementFromPoint, so match on the stubbed vertical strip.
  vi.spyOn(document, "elementFromPoint").mockImplementation((x: number, y: number) => {
    for (const row of document.querySelectorAll<HTMLElement>("[data-row-key]")) {
      const rect = row.getBoundingClientRect();
      if (y >= rect.top && y < rect.bottom && x >= rect.left) return row;
    }
    return null;
  });
}

function pointer(
  type: string,
  target: EventTarget,
  init: { x: number; y: number; button?: number; pointerType?: string },
): void {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: init.x,
      clientY: init.y,
      button: init.button ?? 0,
      buttons: 1,
      pointerType: init.pointerType ?? "mouse",
    }),
  );
  flushSync();
}

describe("Chat row selection", () => {
  it("only forwards exportable messages from a mixed selection and hides protected row forwarding", async () => {
    const { handlers } = mountChat({
      cached: [
        makeMessage(1, { text: "Forwardable" }),
        makeMessage(2, { text: "Protected", exportProtected: true }),
        makeMessage(3, { text: "Retained", deleted: true }),
      ],
    });
    await settle();

    const protectedMenu = openContextMenu(document.querySelector<HTMLElement>('.message[data-key="2"]')!);
    expect(protectedMenu.some((item) => item.label.startsWith("Переслать"))).toBe(false);

    messageMenuAction(1, "Выделить");
    messageMenuAction(2, "Выделить");
    messageMenuAction(3, "Выделить");
    await settle();
    click(".select-bar button[aria-label=\"Переслать\"]");
    await settle();

    expect(handlers.onforward).toHaveBeenCalledTimes(1);
    expect(handlers.onforward).toHaveBeenCalledWith([1]);
  });

  it("copies only live, exportable messages from a mixed selection", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountChat({
      cached: [
        makeMessage(1, { text: "Forwardable" }),
        makeMessage(2, { text: "Protected", exportProtected: true }),
        makeMessage(3, { text: "Retained", deleted: true }),
        makeMessage(4, { text: "Ephemeral", ephemeral: true }),
      ],
    });
    await settle();

    messageMenuAction(1, "Выделить");
    messageMenuAction(2, "Выделить");
    messageMenuAction(3, "Выделить");
    messageMenuAction(4, "Выделить");
    await settle();
    click(".select-bar button[aria-label=\"Копировать\"]");
    await settle();

    expect(writeText).toHaveBeenCalledWith("Forwardable");
    expect(document.querySelectorAll(".row.selected")).toHaveLength(0);
  });

  it("keeps the selection when clipboard writing fails so the user can retry", async () => {
    let rejectWrite!: (reason: Error) => void;
    const writeText = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "Retry this copy" })] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click('.select-bar button[aria-label="Копировать"]');
    await settle();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");

    rejectWrite(new Error("clipboard unavailable"));
    await settle();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");
    expect(document.querySelectorAll(".row.selected")).toHaveLength(1);
  });

  it("does not clear a newer selection when an earlier clipboard write completes", async () => {
    let resolveWrite!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { resolveWrite = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    mountChat({ slot: "111", cached: [makeMessage(1, { text: "First" }), makeMessage(2, { text: "Second" })] });
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click('.select-bar button[aria-label="Копировать"]');
    await settle();
    click('.row[data-row-key="2"] .row-check');
    await settle();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 2");

    resolveWrite();
    await settle();
    expect(document.querySelectorAll(".row.selected")).toHaveLength(2);
  });

  it("selects a row with its checkbox in select mode and deselects again", async () => {
    mountRows();
    await settle();

    // Entering select mode via the menu selects row 2 itself.
    messageMenuAction(2, "Выделить");
    await settle();
    // Every mounted row grew a checkbox once select mode is on.
    expect(document.querySelectorAll(".row-check")).toHaveLength(3);

    click('.row[data-row-key="3"] .row-check');
    await settle();
    // Rows 2 (the menu entry) and 3 (the checkbox) are selected now.
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 2");

    const between = document.querySelector<HTMLButtonElement>(".select-bar .sb-action");
    expect(between?.getAttribute("aria-label")).toBe("Выделить сообщения между выбранными");
    expect(between?.title).toBe(between?.getAttribute("aria-label"));

    // The selected row's checkbox is "on" and pressing it again clears.
    const check = document.querySelector<HTMLElement>('.row[data-row-key="3"] .row-check');
    expect(check?.classList.contains("on")).toBe(true);
    check!.click();
    await settle();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");
  });

  it("selects the range under a drag beyond 4px", async () => {
    mountRows();
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();

    // Press inside row 1's gutter, then drag down over row 3.
    pointer("pointerdown", rowAt(1), { x: 10, y: 10 });
    pointer("pointermove", window, { x: 10, y: 40 });
    pointer("pointermove", window, { x: 10, y: 260 });
    pointer("pointerup", window, { x: 10, y: 260 });
    await settle();

    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 3");
  });

  it("a drag of at most 4px selects nothing", async () => {
    mountRows();
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();

    pointer("pointerdown", rowAt(1), { x: 10, y: 10 });
    pointer("pointermove", window, { x: 10, y: 14 });
    pointer("pointerup", window, { x: 10, y: 14 });
    await settle();

    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");
  });

  it("a drag range skips service rows and they get no checkbox", async () => {
    // Service row sits between 1 and 3: the range covers it but must not
    // select it — the server refuses to forward/delete service messages.
    mountChat({
      slot: "111",
      cached: [
        makeMessage(1),
        makeMessage(2, { kind: "service", text: "Alice joined the group" }),
        makeMessage(3),
      ],
    });
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();
    // Select mode is on: plain rows grow checkboxes, the service row does not.
    expect(document.querySelectorAll(".row-check")).toHaveLength(2);
    expect(document.querySelector('.row[data-row-key="2"] .row-check')).toBeNull();

    pointer("pointerdown", rowAt(1), { x: 10, y: 10 });
    pointer("pointermove", window, { x: 10, y: 40 });
    pointer("pointermove", window, { x: 10, y: 260 });
    pointer("pointerup", window, { x: 10, y: 260 });
    await settle();

    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 2");
    // The highlight never lands on the service row either.
    expect(rowAt(2).classList.contains("selected")).toBe(false);
  });

  it("a drag that starts on the row checkbox does not end up toggling it off", async () => {
    mountRows();
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();
    click('.row[data-row-key="3"] .row-check');
    await settle();
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 2");

    // Down on the checkbox, drag away and back, release over the same box:
    // the click must toggle nothing (the drag never started).
    pointer("pointerdown", rowAt(3).querySelector(".row-check")!, { x: 10, y: 210 });
    pointer("pointermove", window, { x: 60, y: 260 });
    pointer("pointermove", window, { x: 10, y: 210 });
    pointer("pointerup", window, { x: 10, y: 210 });
    await settle();

    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 2");
  });

  it("Escape clears the selection", async () => {
    mountRows();
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();
    click('.row[data-row-key="2"] .row-check');
    await settle();
    expect(document.querySelector(".select-bar")).not.toBeNull();

    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    flushSync();

    expect(document.querySelector(".select-bar")).toBeNull();
    expect(document.querySelector(".row-check")).toBeNull();
  });

  it("renders a decorative icon inside the selected message button", async () => {
    mountRows();
    await settle();

    messageMenuAction(1, "Выделить");
    await settle();

    const button = document.querySelector('.row-check[aria-pressed="true"]');
    expect(button?.getAttribute("aria-label")).toBe("Снять выделение");
    expect(button?.querySelector('.ox-icon[aria-hidden="true"]')).not.toBeNull();
  });

  it("does not initiate drag-selection when dragging from an interactive element inside a row", async () => {
    mountChat({
      slot: "111",
      cached: [makeMessage(1, { text: "see https://example.com" }), makeMessage(2), makeMessage(3)],
    });
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();

    const anchor = rowAt(1).querySelector("a")!;
    pointer("pointerdown", anchor, { x: 80, y: 20 });
    pointer("pointermove", window, { x: 80, y: 260 });
    pointer("pointerup", window, { x: 80, y: 260 });
    await settle();

    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 1");
  });

  it("suppresses the trailing synthetic click after releasing a drag-selection", async () => {
    mountRows();
    await settle();
    stubGeometry();

    messageMenuAction(1, "Выделить");
    await settle();

    pointer("pointerdown", rowAt(1), { x: 10, y: 10 });
    pointer("pointermove", window, { x: 10, y: 40 });
    pointer("pointermove", window, { x: 10, y: 260 });
    pointer("pointerup", window, { x: 10, y: 260 });
    flushSync();

    const bubble = rowAt(3).querySelector(".message")!;
    const syntheticClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    bubble.dispatchEvent(syntheticClick);
    flushSync();

    expect(syntheticClick.defaultPrevented).toBe(true);
    expect(document.querySelector(".sb-count")?.textContent).toBe("Выбрано: 3");
  });
});
