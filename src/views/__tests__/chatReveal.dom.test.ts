import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { click, maybeMessageElement, mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { EST_ROW_H } from "../../lib/windowing";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// happy-dom has no layout: scrollIntoView is an inert stub and scrollTop stays
// 0, so after revealMessage's onscroll() the window snaps back to the top. The
// target row is therefore mounted only TRANSIENTLY (winTop = layout.cum[index]
// → flushSync). Capture the element scrollLoadedMessage scrolls to: it can only
// exist in the DOM if the re-window mounted it, which proves winTop was set.
function captureScrollTargets(): HTMLElement[] {
  const captured: HTMLElement[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
    captured.push(this);
  });
  return captured;
}

describe("Chat reveal without full-list mount (T3.2)", () => {
  it.each([40, 100, -40])("keeps the visible row still when an earlier row resizes by %spx before ResizeObserver runs", async (heightChange) => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"] });
    const observers = new Map<Element, ResizeObserverCallback>();
    class RowObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(el: Element) { observers.set(el, this.callback); }
      unobserve(el: Element) { observers.delete(el); }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RowObserver);
    const { target } = mountChat({ cached: Array.from({ length: 8 }, (_, i) => makeMessage(i + 1)) });
    await settle();
    const scroll = target.querySelector<HTMLElement>(".messages")!;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, get: () => 1000 + growth },
      clientHeight: { configurable: true, value: 200 },
    });
    let growth = 0;
    vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 200));
    const rows = [...target.querySelectorAll<HTMLElement>("[data-row-key]")];
    for (const [i, row] of rows.entries()) {
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() =>
        new DOMRect(0, i * EST_ROW_H + (i > 0 ? growth : 0) - scroll.scrollTop, 400, EST_ROW_H + (i === 0 ? growth : 0)),
      );
    }
    vi.advanceTimersByTime(250);
    await settle();
    const initialSize = [{ blockSize: EST_ROW_H, inlineSize: 400 }];
    observers.get(rows[0])!([
      { target: rows[0], borderBoxSize: initialSize } as unknown as ResizeObserverEntry,
    ], {} as ResizeObserver);
    vi.advanceTimersToNextFrame();
    scroll.scrollTop = 130;
    scroll.dispatchEvent(new Event("scroll"));
    vi.advanceTimersToNextFrame();
    await settle();
    const anchorTop = rows[1].getBoundingClientRect().top;
    growth = heightChange;
    const size = [{ blockSize: EST_ROW_H + growth, inlineSize: 400 }];
    observers.get(rows[0])!([
      { target: rows[0], borderBoxSize: size } as unknown as ResizeObserverEntry,
    ], {} as ResizeObserver);
    vi.advanceTimersToNextFrame();
    await settle();
    expect(scroll.scrollTop).toBe(130 + heightChange);
    expect(rows[1].getBoundingClientRect().top).toBe(anchorTop);
    vi.useRealTimers();
  });

  it("skips viewport geometry reads when the observed row height is unchanged", async () => {
    const observers = new Map<Element, ResizeObserverCallback>();
    class RowObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(el: Element) { observers.set(el, this.callback); }
      unobserve(el: Element) { observers.delete(el); }
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", RowObserver);
    const { target } = mountChat({ cached: [makeMessage(1), makeMessage(2)] });
    await settle();

    const row = target.querySelector<HTMLElement>("[data-row-key]")!;
    const scroll = target.querySelector<HTMLElement>(".messages")!;
    const readViewport = vi.spyOn(scroll, "getBoundingClientRect");
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const size = [{ blockSize: EST_ROW_H, inlineSize: 200 }];
    observers.get(row)!(
      [{
        target: row,
        borderBoxSize: size,
        contentBoxSize: size,
        devicePixelContentBoxSize: size,
        contentRect: new DOMRect(0, 0, 200, EST_ROW_H),
      }],
      {} as ResizeObserver,
    );
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) frame(16);
    expect(readViewport).not.toHaveBeenCalled();
  });

  it("re-windows to mount a quote target that is outside the current window", async () => {
    const many = Array.from({ length: 120 }, (_, i) => makeMessage(i + 1, { text: `m${i}` }));
    // An early, in-window holder quotes a deep target (id 100, index 99).
    many[1] = makeMessage(2, { text: "holder", replyToId: 100 });
    mountChat({ slot: "111", cached: many });
    await settle();

    // The deep target is not mounted by the bounded initial window.
    expect(maybeMessageElement(100)).toBeNull();
    expect(maybeMessageElement(2)).not.toBeNull();

    const captured = captureScrollTargets();
    click('.message[data-key="2"] .quote');
    await settle();

    const target = captured.find((el) => el.getAttribute("data-key") === "100");
    expect(target).toBeDefined();
    // scrollLoadedMessage flashed the mounted row: the reveal succeeded.
    expect(target?.classList.contains("flash")).toBe(true);
    expect(query(".reveal-state")).toBeNull();
  });

  it("resolves a quote to the 2nd album photo by parts, not the row key", async () => {
    const many = Array.from({ length: 120 }, (_, i) => makeMessage(i + 1, { text: `m${i}` }));
    // ids 100/101/102 form one album row keyed by the FIRST part (100).
    for (const id of [100, 101, 102]) {
      many[id - 1] = makeMessage(id, {
        text: "",
        kind: "photo",
        groupedId: "album-1",
        imageW: 800,
        imageH: 600,
      });
    }
    // The holder quotes the SECOND part (101): it.key !== 101, only parts match.
    many[1] = makeMessage(2, { text: "holder", replyToId: 101 });
    mountChat({ slot: "111", cached: many });
    await settle();

    // The album row (key 100) is deep and unmounted initially.
    expect(query('.message[data-key="100"]')).toBeNull();

    const captured = captureScrollTargets();
    click('.message[data-key="2"] .quote');
    await settle();

    // targetIndex matched parts.some(p => p.id === 101) → the album row key 100.
    const target = captured.find((el) => el.getAttribute("data-key") === "100");
    expect(target).toBeDefined();
    expect(target?.classList.contains("flash")).toBe(true);
    expect(query(".reveal-state")).toBeNull();
  });

  it("observes every mounted row once and disconnects all observers on unmount", async () => {
    class CountingResizeObserver {
      static constructed = 0;
      static observed = 0;
      static unobserved = 0;
      static disconnected = 0;
      static activeTargets = 0;
      private targets = new Set<Element>();
      constructor(_callback: ResizeObserverCallback) {
        CountingResizeObserver.constructed += 1;
      }
      observe(el: Element) {
        CountingResizeObserver.observed += 1;
        if (!this.targets.has(el)) {
          this.targets.add(el);
          CountingResizeObserver.activeTargets += 1;
        }
      }
      unobserve(el: Element) {
        CountingResizeObserver.unobserved += 1;
        if (this.targets.delete(el)) {
          CountingResizeObserver.activeTargets -= 1;
        }
      }
      disconnect() {
        CountingResizeObserver.disconnected += 1;
        CountingResizeObserver.activeTargets -= this.targets.size;
        this.targets.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", CountingResizeObserver);
    const chat = mountChat({
      slot: "111",
      cached: [makeMessage(1), makeMessage(2), makeMessage(3)],
    });
    await settle();

    const rows = document.querySelectorAll(".row[data-row-key]").length;
    expect(rows).toBe(3);
    // At least every measured row + content observer are observed.
    expect(CountingResizeObserver.observed).toBeGreaterThanOrEqual(rows + 1);

    chat.unmount();
    expect(CountingResizeObserver.unobserved).toBeGreaterThanOrEqual(rows);
    expect(CountingResizeObserver.disconnected).toBe(CountingResizeObserver.constructed);
    expect(CountingResizeObserver.activeTargets).toBe(0);
  });
});
