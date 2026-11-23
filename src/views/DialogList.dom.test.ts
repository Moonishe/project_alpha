import { flushSync, mount, tick, unmount } from "svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import type { Dialog, Folder, FoundMessage } from "../lib/ipc";
import { makeDialog, makeMessage, makePeer } from "../lib/test-setup/fixtures";
import { callsOf, deferredInvoke } from "../lib/test-setup/tauri";
import DialogList from "./DialogList.svelte";

function makeFolder(id: number): Folder {
  return {
    id,
    title: `Folder ${id}`,
    emoticon: null,
    contacts: true,
    nonContacts: true,
    groups: true,
    channels: true,
    bots: true,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    exclude: [],
  };
}

function mountList(
  options: { compact?: boolean; slot?: string; folders?: Folder[]; dialogs?: Dialog[] } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const component = mount(DialogList, {
    target,
    props: {
      dialogs: options.dialogs ?? [],
      activeId: null,
      now: 1_700_000_000,
      loading: false,
      error: "",
      online: true,
      onopen: vi.fn(),
      onend: vi.fn(),
      onmenu: vi.fn(),
      onmarkread: vi.fn(),
      oninfo: vi.fn(),
      onpin: vi.fn(),
      onunread: vi.fn(),
      onarchive: vi.fn(),
      onmute: vi.fn(),
      onopenmessage: vi.fn(),
      onclear: vi.fn(),
      ondelete: vi.fn(),
      compact: options.compact ?? false,
      slot: options.slot,
      folders: options.folders ?? [],
    },
  });
  flushSync();
  return { target, unmount: () => unmount(component) };
}

async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function search(target: HTMLElement, value: string): void {
  const input = target.querySelector<HTMLInputElement>("input.search");
  if (!input) throw new Error("search input is not rendered");
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function buttonNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const button = [...target.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!button) throw new Error(`button ${name} is not rendered`);
  return button as HTMLButtonElement;
}

/** Tabs carry a badge, so an exact-text lookup would miss: match the prefix. */
function tabNamed(target: HTMLElement, name: string): HTMLButtonElement {
  const tab = [...target.querySelectorAll<HTMLButtonElement>("button.tab")].find((candidate) =>
    candidate.textContent?.trim().startsWith(name),
  );
  if (!tab) throw new Error(`tab ${name} is not rendered`);
  return tab;
}

beforeEach(() => {
  localStorage.clear();
});

describe("DialogList global search states", () => {
  it("shows an error with Retry instead of the empty-result message", async () => {
    vi.useFakeTimers();
    const failed = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "missing");
    await vi.advanceTimersByTimeAsync(450);
    expect(callsOf("search_global")).toHaveLength(1);

    failed.reject({ code: "NETWORK", message: "offline", waitSeconds: null });
    await settle();
    expect(view.target.textContent).toContain("Нет связи с Telegram");
    expect(view.target.textContent).not.toContain("Ничего не найдено");

    const retried = deferredInvoke<FoundMessage[]>("search_global");
    buttonNamed(view.target, "Повторить").click();
    await vi.advanceTimersByTimeAsync(450);
    retried.resolve([]);
    await settle();

    expect(callsOf("search_global")).toHaveLength(2);
    expect(view.target.textContent).toContain("Ничего не найдено");
    expect(view.target.textContent).not.toContain("Нет связи с Telegram");
    view.unmount();
  });

  it("renders global results after the loading state", async () => {
    vi.useFakeTimers();
    const pending = deferredInvoke<FoundMessage[]>("search_global");
    const view = mountList();
    search(view.target, "needle");
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(view.target.textContent).toContain("Поиск сообщений…");

    pending.resolve([
      {
        message: makeMessage(11, { peerId: 7, text: "needle in a message" }),
        peer: makePeer({ title: "Alice" }),
      },
    ]);
    await settle();

    expect(view.target.textContent).toContain("needle in a message");
    expect(view.target.textContent).not.toContain("Поиск сообщений…");
    expect(view.target.textContent).not.toContain("Ничего не найдено");
    view.unmount();
  });

  it("opens a search input from compact mode", async () => {
    const view = mountList({ compact: true });
    expect(view.target.querySelector("input.search")).toBeNull();

    const openSearch = view.target.querySelector<HTMLButtonElement>('button[aria-label="Поиск"]');
    expect(openSearch).not.toBeNull();
    openSearch!.click();
    flushSync();
    await tick();

    expect(view.target.querySelector("input.search")).not.toBeNull();
    view.unmount();
  });
});

describe("DialogList account folder preference", () => {
  it("uses only the current slot's stored folder", () => {
    localStorage.setItem("oxigram.folder", "34");
    localStorage.setItem("123:folder", "12");
    localStorage.setItem("456:folder", "34");
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });

    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 34").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("starts with all chats when no slot identity is available", () => {
    localStorage.setItem("oxigram.folder", "12");
    const view = mountList({ folders: [makeFolder(12)] });

    expect(buttonNamed(view.target, "Все чаты").classList.contains("on")).toBe(true);
    expect(buttonNamed(view.target, "Folder 12").classList.contains("on")).toBe(false);
    view.unmount();
  });

  it("writes a chosen folder under the slot key", () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12)] });
    buttonNamed(view.target, "Folder 12").click();
    flushSync();

    expect(localStorage.getItem("123:folder")).toBe("12");
    expect(localStorage.getItem("oxigram.folder")).toBeNull();
    view.unmount();
  });

  it("keeps a clicked folder selected when slot is undefined", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    tabNamed(view.target, "Folder 12").click();
    flushSync();

    expect(tabNamed(view.target, "Folder 12").classList.contains("on")).toBe(true);
    expect(tabNamed(view.target, "Все чаты").classList.contains("on")).toBe(false);
    view.unmount();
  });
});

describe("DialogList folder filtering", () => {
  it("shows only the chats of the selected folder, badge and rows agreeing", () => {
    const dialogs = [
      makeDialog({ id: 1, title: "Contact", unread: 2 }),
      makeDialog({ id: 2, title: "Stranger", contact: false }),
      makeDialog({ id: 3, title: "Group", kind: "group" }),
    ];
    const onlyContacts = {
      ...makeFolder(12),
      nonContacts: false,
      groups: false,
      channels: false,
      bots: false,
    };
    const view = mountList({ slot: "123", folders: [onlyContacts], dialogs });
    tabNamed(view.target, "Folder 12").click();
    flushSync();

    const rows = [...view.target.querySelectorAll(".dialog .title")].map((node) => node.textContent);
    expect(rows).toEqual(["Contact"]);
    // The badge counts through the same matcher, so it cannot disagree.
    expect(view.target.querySelector(".tab-badge")?.textContent).toBe("1");
    view.unmount();
  });
});

describe("DialogList tab strip overflow", () => {
  interface Strip {
    scrollLeft: number;
    clientWidth: number;
    scrollWidth: number;
  }
  /** happy-dom has no layout: the strip's scroll geometry is driven by hand.
   *  Returns a setter so a test can move the strip and re-fire the effects. */
  function stubStripGeometry(view: { target: HTMLElement }): {
    set: (partial: Partial<Strip>) => void;
  } {
    const strip = view.target.querySelector<HTMLElement>(".folders");
    if (!strip) throw new Error("folders strip is not rendered");
    const geometry: Strip = { scrollLeft: 0, clientWidth: 200, scrollWidth: 200 };
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => geometry.scrollLeft,
      set: (value: number) => (geometry.scrollLeft = value),
    });
    Object.defineProperty(strip, "clientWidth", {
      configurable: true,
      get: () => geometry.clientWidth,
    });
    Object.defineProperty(strip, "scrollWidth", {
      configurable: true,
      get: () => geometry.scrollWidth,
    });
    // The attach reads geometry once on mount; re-reading after a stub change
    // needs the scroll event the listener is wired to.
    return {
      set: (partial: Partial<Strip>) => {
        Object.assign(geometry, partial);
        strip.dispatchEvent(new Event("scroll"));
        flushSync();
      },
    };
  }

  function navButtons(target: HTMLElement): { left: HTMLElement | null; right: HTMLElement | null } {
    return {
      left: target.querySelector<HTMLElement>('button[aria-label="Прокрутить влево"]'),
      right: target.querySelector<HTMLElement>('button[aria-label="Прокрутить вправо"]'),
    };
  }

  it("a small list shows neither arrow", () => {
    const view = mountList({ folders: [makeFolder(12)] });
    const geometry = stubStripGeometry(view);
    geometry.set({ scrollLeft: 0, clientWidth: 200, scrollWidth: 200 });

    const { left, right } = navButtons(view.target);
    expect(left).toBeNull();
    expect(right).toBeNull();
    view.unmount();
  });

  it("arrows appear per scrollable side and a click scrolls via scrollBy", () => {
    const view = mountList({ folders: [makeFolder(12), makeFolder(34)] });
    const geometry = stubStripGeometry(view);
    geometry.set({ scrollLeft: 0, clientWidth: 200, scrollWidth: 500 });

    // Hidden tabs only to the right: the right arrow renders, left does not.
    const { left: before, right: rightArrow } = navButtons(view.target);
    expect(before).toBeNull();
    expect(rightArrow).not.toBeNull();

    // The arrow pages the strip by scrollBy; happy-dom cannot scroll, so the
    // handler's call IS the contract. The stubbed scrollLeft then flips the
    // left arrow on and the right one off.
    const by = vi.fn();
    const strip = view.target.querySelector<HTMLElement>(".folders")!;
    strip.scrollBy = by as unknown as typeof strip.scrollBy;
    rightArrow!.click();
    flushSync();
    expect(by).toHaveBeenCalledTimes(1);
    expect(by.mock.calls[0][0]).toMatchObject({ left: 200 * 0.8 });

    geometry.set({ scrollLeft: 300, clientWidth: 200, scrollWidth: 500 });
    const { left: after, right: rightAfter } = navButtons(view.target);
    expect(after).not.toBeNull();
    expect(rightAfter).toBeNull();
    view.unmount();
  });

  it("choosing a folder scrolls ITS tab into view after the DOM updates", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    stubStripGeometry(view);

    // Stub only the target tab: a synchronous reveal from chooseFolder would
    // querySelector the OLD active tab and never hit this spy.
    const intoView = vi.fn();
    const targetTab = tabNamed(view.target, "Folder 34");
    targetTab.scrollIntoView = intoView as unknown as typeof targetTab.scrollIntoView;
    targetTab.click();
    await settle();

    expect(intoView).toHaveBeenCalledWith({ inline: "nearest", block: "nearest" });
    view.unmount();
  });

  it("selecting Все чаты after another folder scrolls its tab into view", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    stubStripGeometry(view);

    tabNamed(view.target, "Folder 34").click();
    await settle();

    const allTab = tabNamed(view.target, "Все чаты");
    const intoView = vi.fn();
    allTab.scrollIntoView = intoView as unknown as typeof allTab.scrollIntoView;
    allTab.click();
    await settle();

    expect(allTab.classList.contains("on")).toBe(true);
    expect(intoView).toHaveBeenCalledWith({ inline: "nearest", block: "nearest" });
    view.unmount();
  });

  it("a persisted folder id restores with its tab scrolled into view", async () => {
    localStorage.setItem("123:folder", "34");
    const intoView = vi.fn();
    // Element.prototype.scrollIntoView is stubbed globally by the setup file;
    // patching per-tab BEFORE mount catches the restore effect's call.
    Element.prototype.scrollIntoView = intoView as unknown as typeof Element.prototype.scrollIntoView;
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    stubStripGeometry(view);

    await settle();
    expect(intoView).toHaveBeenCalledWith({ inline: "nearest", block: "nearest" });
    expect(tabNamed(view.target, "Folder 34").classList.contains("on")).toBe(true);
    view.unmount();
  });

  it("re-reads the arrows when folders change without any scroll event", async () => {
    // A folder created while the list is open swaps the folders prop; nothing
    // scrolls, and the new tab is invisible to the attach-phase observer —
    // the arrows must still catch up.
    const { render } = await import("@testing-library/svelte");
    const rendered = render(DialogList, {
      props: {
        dialogs: [],
        activeId: null,
        now: 1_700_000_000,
        loading: false,
        error: "",
        online: true,
        onopen: vi.fn(),
        onend: vi.fn(),
        onmenu: vi.fn(),
        onmarkread: vi.fn(),
        oninfo: vi.fn(),
        onpin: vi.fn(),
        onunread: vi.fn(),
        onarchive: vi.fn(),
        onmute: vi.fn(),
        onopenmessage: vi.fn(),
        onclear: vi.fn(),
        ondelete: vi.fn(),
        compact: false,
        slot: "123",
        folders: [makeFolder(12)],
      },
    });
    const view = { target: rendered.container as HTMLElement, unmount: rendered.unmount };
    const strip = view.target.querySelector<HTMLElement>(".folders");
    if (!strip) throw new Error("folders strip is not rendered");
    const geometry: Strip = { scrollLeft: 0, clientWidth: 200, scrollWidth: 200 };
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => geometry.scrollLeft,
      set: (value: number) => (geometry.scrollLeft = value),
    });
    Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => geometry.clientWidth });
    Object.defineProperty(strip, "scrollWidth", { configurable: true, get: () => geometry.scrollWidth });

    expect(navButtons(view.target).right).toBeNull();

    // A second folder arrives (prop swap) and its tab widens the strip past
    // its width. No scroll event is dispatched: the folder-change effect must
    // re-read the geometry once the new tab is in the DOM.
    geometry.scrollWidth = 500;
    await rendered.rerender({ folders: [makeFolder(12), makeFolder(34)] });
    await settle();

    expect(navButtons(view.target).right).not.toBeNull();
    view.unmount();
  });
});

describe("DialogList folder tab strip drag", () => {
  /** Drives mouse pointer events on the strip; flushes Svelte between steps. */
  function pan(strip: HTMLElement, steps: { x: number; y: number }[]): void {
    strip.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: steps[0].x, clientY: steps[0].y,
      }),
    );
    for (const step of steps.slice(1)) {
      strip.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
          clientX: step.x, clientY: step.y,
        }),
      );
    }
    strip.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", button: 0,
        clientX: steps[steps.length - 1].x, clientY: steps[steps.length - 1].y,
      }),
    );
    flushSync();
  }

  it("a pan that leaves and returns to the tab does not activate it, the next click does", async () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const tab = tabNamed(view.target, "Folder 34");

    // Down on the tab, 40px away, back onto the tab, release: the replayed
    // click must be swallowed (a pan happened) — the folder does not change.
    pan(view.target.querySelector<HTMLElement>(".folders")!, [
      { x: 120, y: 10 },
      { x: 80, y: 10 },
      { x: 120, y: 10 },
    ]);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(false);
    expect(localStorage.getItem("123:folder")).toBeNull();

    // After the release the swallow is one-shot: a real click still works.
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(true);
    expect(localStorage.getItem("123:folder")).toBe("34");
    view.unmount();
  });

  it("updates strip.scrollLeft on >4px drag and does not suppress <=4px wiggle click", () => {
    const view = mountList({ slot: "123", folders: [makeFolder(12), makeFolder(34)] });
    const strip = view.target.querySelector<HTMLElement>(".folders")!;
    let scrollLeft = 20;
    Object.defineProperty(strip, "scrollLeft", {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => {
        scrollLeft = value;
      },
    });
    const tab = tabNamed(view.target, "Folder 34");

    // >4px drag updates scrollLeft and suppresses the subsequent click.
    pan(strip, [
      { x: 100, y: 10 },
      { x: 70, y: 10 },
    ]);
    expect(strip.scrollLeft).toBe(50);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(false);

    // <=4px wiggle does not suppress the click.
    pan(strip, [
      { x: 100, y: 10 },
      { x: 97, y: 10 },
    ]);
    expect(strip.scrollLeft).toBe(50);
    tab.click();
    flushSync();
    expect(tab.classList.contains("on")).toBe(true);
    view.unmount();
  });
});
