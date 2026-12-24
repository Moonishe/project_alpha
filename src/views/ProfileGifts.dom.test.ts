import { flushSync, tick } from "svelte";
import { render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import ProfileGifts from "../lib/ProfileGifts.svelte";
import GiftPlate from "../lib/GiftPlate.svelte";
import profileGiftsSource from "../lib/ProfileGifts.svelte?raw";
import giftPlateSource from "../lib/GiftPlate.svelte?raw";
import InfoPanel from "./InfoPanel.svelte";
import {
  accountJobIsCurrent, activateAccount, startAccountJob,
  type PeerInfo, type ProfileGift, type ProfileGiftCollection, type ProfileGiftPage,
} from "../lib/ipc";
import { onTestCleanup } from "../lib/test-setup/cleanup";
import { callsOf, deferredInvoke, lastCallOf, stubCommand } from "../lib/test-setup/tauri";

function gift(key: string, extra: Partial<ProfileGift> = {}): ProfileGift {
  return {
    key, title: key, number: null, artwork: null, animation: null, pattern: null,
    patternAnimation: null, patternColor: null, textColor: null, modelRarity: null,
    symbolRarity: null, backdropRarity: null, issued: null, supply: null, date: 0,
    pinned: false, model: null, symbol: null, backdrop: null, center: null,
    edge: null, sender: null, senderId: null, anonymous: false, stars: null, slug: null, ...extra,
  };
}
const sky = gift("Небо");
const sun = gift("Солнце", { pinned: true });
const moon = gift("Луна");
const star = gift("Звезда");
const initial = [sky, sun, moon, star];
const albums: ProfileGiftCollection[] = [
  { id: 12, title: "День", count: 2, icon: null, animation: null },
  { id: 34, title: "Ночь", count: 1, icon: null, animation: null },
];
const page = (gifts: ProfileGift[], nextOffset: string | null = null, total = gifts.length): ProfileGiftPage =>
  ({ gifts, nextOffset, total });

async function settle() {
  for (let i = 0; i < 6; i++) {
    await tick();
    flushSync();
  }
}

async function mountGifts(count = initial.length) {
  const job = startAccountJob("111");
  const oncopy = vi.fn();
  const onopensender = vi.fn();
  const view = render(ProfileGifts, { props: {
    slot: job.slot, peerId: 7, current: () => accountJobIsCurrent(job), count, oncopy, onopensender, copied: null,
  } });
  onTestCleanup(view.unmount);
  await settle();
  return { view, oncopy, onopensender };
}

function button(selector: string) {
  const element = document.querySelector<HTMLButtonElement>(".profile-gifts " + selector);
  if (!element) throw new Error("Missing gift button " + selector);
  return element;
}

async function click(selector: string) {
  button(selector).click();
  await settle();
}

const toggle = ".heading button";
const day = ".albums button:nth-child(2)";
const night = ".albums button:nth-child(3)";
const titles = () => [...document.querySelectorAll<HTMLButtonElement>(".gift-tile")].map(el => el.title);
const request = (collectionId: number | null, byValue = false, offset = "") =>
  ({ slot: "111", peerId: 7, collectionId, byValue, offset });

beforeEach(() => {
  activateAccount("111");
  stubCommand("profile_gifts", page(initial));
  stubCommand("profile_gift_collections", albums);
});

describe("ProfileGifts gallery", () => {
  it("keeps hover and keyboard feedback inside the clipped preview without double press scaling", async () => {
    await mountGifts();
    expect(button(".gift-tile").querySelector(".pin .ox-icon")?.getAttribute("width")).toBe("16");
    expect(giftPlateSource).toContain('size={16} pack="default"');
    expect(giftPlateSource).toContain("width: clamp(16px, 24cqi, 24px)");
    expect(giftPlateSource).toContain("top: clamp(3px, 6cqi, 5px); left: clamp(3px, 6cqi, 5px);");
    expect(profileGiftsSource).toContain("outline-offset: -2px;");
    expect(profileGiftsSource).toContain("scale: none;");
    expect(profileGiftsSource).toContain(".gift-tile:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }");
    expect(profileGiftsSource).not.toContain("transform: translateY(-1px)");
    expect(profileGiftsSource).not.toContain("will-change: transform");
  });

  it("packs the preview by the actual gift count without changing which gifts are shown", async () => {
    await mountGifts();
    expect(titles()).toEqual(["Солнце", "Небо", "Луна"]);
    const gallery = () => document.querySelector<HTMLElement>(".gallery")!;
    expect(gallery().style.getPropertyValue("--preview-columns")).toBe("3");
    expect(profileGiftsSource).toMatch(/\.preview \.gallery \{[^}]*repeat\(var\(--preview-columns, 3\), minmax\(0, 120px\)\)[^}]*justify-content:\s*center;/);
    await click(toggle);
    expect(gallery().style.getPropertyValue("--preview-columns")).toBe("");
    expect(titles()).toHaveLength(4);
    await click(toggle);
    expect(gallery().style.getPropertyValue("--preview-columns")).toBe("3");
    expect(titles()).toHaveLength(3);
  });

  it("centres one or two gifts without reserving empty preview columns", async () => {
    stubCommand("profile_gifts", page([sun, sky]));
    await mountGifts(2);
    expect(document.querySelector<HTMLElement>(".gallery")!.style.getPropertyValue("--preview-columns")).toBe("2");
    expect(titles()).toEqual(["Солнце", "Небо"]);
  });

  it("keeps the static poster visible when hover ends before animation becomes ready", async () => {
    const stillUrl = "data:image/png;base64,iVBORw0KGgo=";
    const resolveAnims: Array<(value: string | null) => void> = [];
    const loadArtwork = vi.fn((_id: string, animation = false) => {
      if (!animation) return Promise.resolve(stillUrl);
      return new Promise<string | null>((resolve) => { resolveAnims.push(resolve); });
    });
    const animatedGift = gift("Анимация", { artwork: "art-1", animation: "webm", pinned: true });
    const view = render(GiftPlate, {
      props: {
        gift: animatedGift,
        peerId: 7,
        slot: "111",
        current: () => true,
        play: false,
        allowMotion: true,
        loadArtwork,
      },
    });
    onTestCleanup(view.unmount);
    await settle();
    expect(view.container.querySelector(".artwork")?.classList.contains("concealed")).toBe(false);
    expect(view.container.querySelector(".motion")?.classList.contains("ready")).toBe(false);

    await view.rerender({ play: true });
    await settle();
    // Leave before animation resolves; late resolution must not swap out the poster.
    await view.rerender({ play: false });
    for (const resolve of resolveAnims) resolve("blob:late-gift");
    await settle();
    expect(view.container.querySelector(".artwork")?.classList.contains("concealed")).toBe(false);
    expect(view.container.querySelector(".motion")?.classList.contains("ready")).toBe(false);
  });

  it("reveals focused album buttons in both directions without changing the selected collection", async () => {
    await mountGifts();
    await click(toggle);
    const first = button(".albums button");
    const last = button(night);
    for (const item of [last, first]) {
      const reveal = vi.fn();
      Object.defineProperty(item, "scrollIntoView", { value: reveal, configurable: true });
      item.focus();
      expect(reveal).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    }
    expect(first.getAttribute("aria-pressed")).toBe("true");
    expect(callsOf("profile_gifts")).toHaveLength(1);
  });

  it("puts pins first in the preview, preserves server order in albums and keeps separate sort caches", async () => {
    await mountGifts();
    expect(titles()).toEqual(["Солнце", "Небо", "Луна"]);
    expect(button(".gift-tile").getAttribute("aria-label")).toContain("закреплён");
    expect(callsOf("profile_gift_collections")).toHaveLength(0);
    await click(toggle);
    expect(titles()).toEqual(["Солнце", "Небо", "Луна", "Звезда"]);
    expect(lastCallOf("profile_gift_collections")?.args[0]).toEqual({ slot: "111", peerId: 7 });
    expect(button(day).textContent).toContain("День");
    stubCommand("profile_gifts", page([sky, sun]));
    await click(day);
    expect(titles()).toEqual(["Небо", "Солнце"]);
    expect(button(day).getAttribute("aria-pressed")).toBe("true");
    stubCommand("profile_gifts", page([sun, sky]));
    await click(".sort");
    expect(button(".sort").getAttribute("aria-pressed")).toBe("true");
    expect(titles()).toEqual(["Солнце", "Небо"]);
    await click(".sort");
    expect(titles()).toEqual(["Небо", "Солнце"]);
    await click(toggle);
    expect(titles()).toEqual(["Солнце", "Небо", "Луна"]);
    await click(toggle);
    expect(button(".albums button").getAttribute("aria-pressed")).toBe("true");
    expect(callsOf("profile_gifts").map(call => call.args[0])).toEqual([
      request(null), request(12), request(12, true),
    ]);
    expect(callsOf("profile_gift_collections")).toHaveLength(1);
  });

  it("keeps a Telegram album icon and fills an empty tab from its own first gift", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    onTestCleanup(() => vi.unstubAllGlobals());
    stubCommand("profile_gift_collections", [{ ...albums[0], icon: "c12:11" }, albums[1]]);
    stubCommand("profile_artwork", (args: unknown[]) => (args[0] as { documentId: string }).documentId + ".webp");
    const icon = (selector: string) => button(selector).querySelector<HTMLImageElement>(".album-icon img")?.src;
    await mountGifts();
    await click(toggle);
    expect(icon(day)).toContain("11.webp");
    expect(callsOf("profile_artwork").some(({ args }) => (args[0] as { documentId: string }).documentId === "c12:11")).toBe(true);
    expect(icon(night)).toBeUndefined();
    expect(callsOf("profile_gifts")).toHaveLength(1);
    stubCommand("profile_gifts", page([gift("Птица", { artwork: "12" })]));
    await click(day);
    expect(icon(day)).toContain("11.webp");
    stubCommand("profile_gifts", page([gift("Луна", { artwork: "13" })]));
    await click(night);
    await click(".albums button");
    expect(icon(night)).toContain("13.webp");
    expect(icon(day)).toContain("11.webp");
    expect(callsOf("profile_gifts")).toHaveLength(3);
  });

  it("disables gallery and gift detail animations under prefers-reduced-motion: reduce", () => {
    const match = profileGiftsSource.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n  \}/);
    expect(match).not.toBeNull();
    const block = match![1];
    expect(block).toContain(".gallery-shell");
    expect(block).toContain('.profile-gifts[data-detail="true"] .inspect');
    expect(block).toContain("animation: none");
    expect(block).toContain("transition: none");
    // Match the exact active selector's specificity, not just .gift-tile:active.
    expect(block).toMatch(/\.gift-tile:not\(:disabled\):active\s*\{[^}]*transform:\s*none/);
  });

  it("does not clip an expanded gallery with more than 1200px of content", async () => {
    const manyGifts = Array.from({ length: 200 }, (_, index) => gift(`Подарок ${index + 1}`));
    stubCommand("profile_gifts", page(manyGifts, null, manyGifts.length));
    await mountGifts(manyGifts.length);
    await click(toggle);
    const shell = document.querySelector<HTMLElement>(".gallery-shell.expanded")!;
    expect(shell).not.toBeNull();
    expect(profileGiftsSource).toMatch(/\.gallery-shell\.expanded\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*visible;/s);
    const mounted = shell.querySelectorAll(".gift-tile").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(manyGifts.length);
  });

  it("virtualizes a 480-gift gallery with bounded DOM nodes and preserves scroll, keyboard nav, pin, and focus", async () => {
    const gifts480 = Array.from({ length: 480 }, (_, index) =>
      gift(`Подарок ${index + 1}`, { pinned: index === 0 }),
    );
    stubCommand("profile_gifts", page(gifts480, null, gifts480.length));

    const scroller = document.createElement("div");
    scroller.className = "profile-scroll";
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 320 });
    document.body.append(scroller);
    onTestCleanup(() => scroller.remove());

    const job = startAccountJob("111");
    const view = render(ProfileGifts, {
      target: scroller,
      props: {
        slot: job.slot,
        peerId: 7,
        current: () => accountJobIsCurrent(job),
        count: gifts480.length,
        oncopy: vi.fn(),
        onopensender: vi.fn(),
        copied: null,
      },
    });
    onTestCleanup(view.unmount);
    await settle();

    await click(toggle);
    const galleryEl = scroller.querySelector<HTMLElement>(".gallery.expanded")!;
    Object.defineProperty(galleryEl, "clientWidth", { configurable: true, value: 320 });
    expect(galleryEl.classList.contains("virtualized")).toBe(true);
    // Model a gallery below the profile header, with a physically consistent
    // rect as the scroller moves. No assumption of happy-dom layout.
    const headerOffset = 100;
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 320, width: 320, height: 600, x: 0, y: 0, toJSON: () => ({}) });
    galleryEl.getBoundingClientRect = () => {
      const top = headerOffset - scroller.scrollTop;
      return { top, bottom: top + 17590, left: 0, right: 320, width: 320, height: 17590, x: 0, y: top, toJSON: () => ({}) };
    };
    const scroll = async (position: number) => {
      scroller.scrollTop = position;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await settle();
    };
    await scroll(17100);
    const nearTail = galleryEl.querySelector<HTMLButtonElement>('[data-gift-key="Подарок 470"]')!;
    expect(nearTail.dataset.giftIndex).toBe("469");
    nearTail.focus({ preventScroll: true });
    const findIndex = Array.prototype.findIndex;
    let fullGiftScans = 0;
    const spy = vi.spyOn(Array.prototype, "findIndex").mockImplementation(function (this: unknown[], predicate, thisArg) {
      if (this.length === gifts480.length && (this[0] as Partial<ProfileGift>)?.key === "Подарок 1") fullGiftScans++;
      return findIndex.call(this, predicate, thisArg);
    });
    try {
      await scroll(17101);
      expect(document.activeElement).toBe(nearTail);
      expect(fullGiftScans).toBe(0);
      // Model a stale DOM index after a late reordering: the gift is still in
      // the new window and must stay focused, even if its old index was not.
      nearTail.dataset.giftIndex = "0";
      await scroll(17102);
      expect(document.activeElement).toBe(nearTail);
      expect(fullGiftScans).toBe(0);
      // The same stale hint must not protect an actually evicted tile.
      await scroll(6000);
      expect(nearTail.isConnected).toBe(false);
      expect(document.activeElement).toBe(galleryEl);
      expect(fullGiftScans).toBe(0);
    } finally { spy.mockRestore(); }

    await scroll(99);

    // Bounded DOM node count far below 480 tiles (~3840 elements).
    const initialTiles = galleryEl.querySelectorAll(".gift-tile");
    expect(initialTiles.length).toBeGreaterThan(0);
    expect(initialTiles.length).toBeLessThan(60);
    expect(galleryEl.querySelectorAll("*").length).toBeLessThan(600);
    expect(initialTiles[0].getAttribute("aria-label")).toContain("закреплён");

    // Keyboard navigation moves across tiles inside the virtualized gallery.
    const firstTile = initialTiles[0] as HTMLButtonElement;
    firstTile.focus();
    firstTile.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe("Подарок 2");

    // The target is already visible in row 4, so ArrowRight must not
    // recenter the virtual window and turn the first 2 rows into padding.
    const middle = galleryEl.querySelector<HTMLButtonElement>('[data-gift-key="Подарок 13"]')!;
    middle.focus();
    middle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect(scroller.scrollTop).toBe(99);
    expect(galleryEl.querySelector<HTMLElement>(".gift-tile")?.dataset.giftKey).toBe("Подарок 1");
    expect(galleryEl.style.paddingTop).toBe("");
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe("Подарок 14");

    // Crossing the viewport edge scrolls only far enough for the next
    // row, and keeps the viewport (plus overscan) mounted.
    const edge = galleryEl.querySelector<HTMLButtonElement>('[data-gift-key="Подарок 18"]')!;
    edge.focus({ preventScroll: true });
    edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect(scroller.scrollTop).toBe(260);
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe("Подарок 19");
    expect(galleryEl.querySelector<HTMLElement>(".gift-tile")?.dataset.giftKey).toBe("Подарок 1");

    // Scroll deep into the gallery: preserve a stable keyboard context
    // while distant tile DOM is evicted. No jump back to the old tile.
    await scroll(6000);
    expect(middle.isConnected).toBe(false);
    expect(document.activeElement).toBe(galleryEl);
    expect(scroller.scrollTop).toBe(6000);
    galleryEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe("Подарок 163");
    expect(scroller.scrollTop).toBe(6000);

    // Repeat with Tab rather than arrows. No jump to the leading overscan.
    await scroll(5000);
    expect(document.activeElement).toBe(galleryEl);
    galleryEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    await settle();
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe("Подарок 136");
    expect(scroller.scrollTop).toBe(5000);
    // Scrolling while focus is outside the grid must not pull it into gifts.
    const control = scroller.querySelector<HTMLButtonElement>(".sort")!;
    control.focus();
    await scroll(6000);
    expect(document.activeElement).toBe(control);
    const scrolledTiles = galleryEl.querySelectorAll<HTMLButtonElement>(".gift-tile");
    expect(scrolledTiles.length).toBeGreaterThan(0);
    expect(scrolledTiles.length).toBeLessThan(60);
    expect(Number(galleryEl.style.paddingTop.replace("px", ""))).toBeGreaterThan(0);
    // Choose a tile inside the visible viewport (not in the leading overscan rows).
    const rowHeightEst = Math.round((320 - 20) / 3) + 10;
    const midTile = [...scrolledTiles].find((el) => {
      const idx = Number(el.dataset.giftKey!.replace(/\D/g, "")) - 1;
      const top = headerOffset + Math.floor(idx / 3) * rowHeightEst;
      return top >= scroller.scrollTop + 40 && top + rowHeightEst <= scroller.scrollTop + 560;
    }) ?? scrolledTiles[scrolledTiles.length - 1];
    const midKey = midTile.dataset.giftKey!;
    expect(midKey).not.toBe("Подарок 1");

    // Inspect a scrolled gift and return: scroll position and focus are restored.
    midTile.click();
    await settle();
    expect(document.querySelector(".inspect .metadata h3")?.textContent).toBe(midKey);
    await click(".back");
    expect(scroller.scrollTop).toBe(6000);
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe(midKey);
  });

  it("accounts for non-zero gallery offset inside the scroller when restoring scroll and focus", async () => {
    const headerOffset = 240;
    const gifts240 = Array.from({ length: 240 }, (_, index) => gift(`Лот ${index + 1}`));
    stubCommand("profile_gifts", page(gifts240, null, gifts240.length));

    const scroller = document.createElement("div");
    scroller.className = "profile-scroll";
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 320 });
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 600, left: 0, right: 320, width: 320, height: 600, x: 0, y: 0, toJSON: () => ({}) });
    document.body.append(scroller);
    onTestCleanup(() => scroller.remove());

    const job = startAccountJob("111");
    const view = render(ProfileGifts, {
      target: scroller,
      props: {
        slot: job.slot,
        peerId: 7,
        current: () => accountJobIsCurrent(job),
        count: gifts240.length,
        oncopy: vi.fn(),
        onopensender: vi.fn(),
        copied: null,
      },
    });
    onTestCleanup(view.unmount);
    await settle();

    // Patch gallery rects so gallery sits `headerOffset` px below scroller top.
    const patchGalleryRect = () => {
      const g = scroller.querySelector<HTMLElement>(".gallery.expanded");
      if (!g) return null;
      Object.defineProperty(g, "clientWidth", { configurable: true, value: 320 });
      g.getBoundingClientRect = () => {
        const top = headerOffset - scroller.scrollTop;
        return { top, bottom: top + 8000, left: 0, right: 320, width: 320, height: 8000, x: 0, y: top, toJSON: () => ({}) };
      };
      return g;
    };

    await click(toggle);
    const galleryEl = patchGalleryRect()!;
    expect(galleryEl).not.toBeNull();
    // Scroll down to row ~20 (inside gallery, accounting for headerOffset = 240).
    scroller.scrollTop = 2400;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await settle();

    const rowHeight = Math.round((320 - 20) / 3) + 10;
    const tiles = [...galleryEl.querySelectorAll<HTMLButtonElement>(".gift-tile")];
    const targetTile = tiles.find((el) => {
      const idx = Number(el.dataset.giftKey!.replace(/\D/g, "")) - 1;
      const top = headerOffset + Math.floor(idx / 3) * rowHeight;
      return top >= scroller.scrollTop + 20 && top + rowHeight <= scroller.scrollTop + 580;
    })!;
    expect(targetTile).toBeDefined();
    const targetKey = targetTile.dataset.giftKey!;

    targetTile.click();
    await settle();
    await click(".back");
    // ScrollTop must NOT be clobbered upward by headerOffset.
    expect(scroller.scrollTop).toBe(2400);
    expect((document.activeElement as HTMLElement)?.dataset.giftKey).toBe(targetKey);
  });

  it("keeps long collection names discoverable and full serial numbers readable", async () => {
    const title = "🪐 Золотая серия северных планет за декабрь";
    stubCommand("profile_gift_collections", [{ ...albums[0], title, count: 2147483647 }]);
    stubCommand("profile_gifts", page([gift("Сатурн", { number: 2147483647 })]));
    await mountGifts();
    await click(toggle);
    expect(button(day).title).toBe(title);
    expect(button(day).querySelector("bdi")?.textContent).toBe(title);
    expect(button(day).querySelector("span:last-child")?.textContent?.replace(/\s/g, "")).toBe("2147483647");
    expect(button(".gift-tile").getAttribute("aria-label")).toBe("Сатурн #2147483647");
    expect(button(".gift-tile").querySelector(".ribbon.extended")?.textContent).toBe("#2147483647");
  });

  it("discards a tab icon that arrived after the account changed", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    onTestCleanup(() => vi.unstubAllGlobals());
    stubCommand("profile_gift_collections", [{ ...albums[0], icon: "11" }]);
    const pending = deferredInvoke<string>("profile_artwork");
    await mountGifts();
    await click(toggle);
    expect(callsOf("profile_artwork")).toHaveLength(1);
    activateAccount("222");
    pending.resolve("old.webp");
    await settle();
    expect(document.querySelector(".album-icon img")).toBeNull();
  });

  it("keeps albums accessible with only two gifts and no next page", async () => {
    stubCommand("profile_gifts", page([moon, star]));
    await mountGifts(2);
    await click(toggle);
    stubCommand("profile_gifts", page([star]));
    await click(night);
    expect(titles()).toEqual(["Звезда"]);
    expect(lastCallOf("profile_gifts")?.args[0]).toEqual(request(34));
  });

  it("updates an open gift by key when a later page changes its metadata and pin position", async () => {
    stubCommand("profile_gifts", page([sky, sun, moon], "next", 4));
    await mountGifts();
    const pending = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(toggle);
    await click('[title="Луна"]');
    pending.resolve(page([{ ...moon, title: "Полная луна", pinned: true }, star]));
    await settle();
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Полная луна");
    expect(document.querySelector(".pager span")?.textContent).toBe("2 / 4");
    await click(".back");
    expect(document.activeElement).toBe(button('[title="Полная луна"]'));
  });
});

describe("ProfileGifts requests", () => {
  it("continues through empty pages, resumes an interrupted cursor and stops on a cursor cycle", async () => {
    stubCommand("profile_gifts", page([], "a", 7));
    await mountGifts(7);
    stubCommand("profile_gifts", page([sky], "b", 7));
    await click(toggle);
    expect(titles()).toEqual(["Небо"]);
    const interrupted = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(".more");
    stubCommand("profile_gifts", page([moon]));
    await click(night);
    interrupted.resolve(page([star]));
    await settle();
    expect(titles()).toEqual(["Луна"]);
    await click(".albums button");
    expect(titles()).toEqual(["Небо"]);
    stubCommand("profile_gifts", page([sun], "a", 7));
    await click(".more");
    expect(titles()).toEqual(["Солнце", "Небо"]);
    expect(document.querySelector(".more")).toBeNull();
    expect(callsOf("profile_gifts").map(call => call.args[0])).toEqual([
      request(null), request(null, false, "a"), request(null, false, "b"), request(34), request(null, false, "b"),
    ]);
  });

  it("honors value order for all gifts, independent of pins and the active album", async () => {
    await mountGifts();
    await click(toggle);
    stubCommand("profile_gifts", page([star, sky, sun, moon]));
    await click(".sort");
    expect(titles()).toEqual(["Звезда", "Небо", "Солнце", "Луна"]);
    stubCommand("profile_gifts", page([sky, sun]));
    await click(day);
    expect(titles()).toEqual(["Небо", "Солнце"]);
    await click(".albums button");
    expect(titles()).toEqual(["Звезда", "Небо", "Солнце", "Луна"]);
    expect(callsOf("profile_gifts").map(call => call.args[0])).toEqual([
      request(null), request(null, true), request(12, true),
    ]);
  });

  it("keeps pagination and return focus valid when new pins push the viewed gift out of the preview", async () => {
    stubCommand("profile_gifts", page([sky, sun, moon], "next", 4));
    await mountGifts();
    const pending = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(toggle);
    await click(toggle);
    await click('[title="Луна"]');
    pending.resolve(page([{ ...star, pinned: true }]));
    await settle();
    const [position, length] = document.querySelector(".pager span")!.textContent!.split("/").map(Number);
    expect(position).toBeLessThanOrEqual(length);
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Луна");
    await click(".back");
    expect(document.activeElement).toBe(button('[title="Луна"]'));
  });

  it("pages beyond the three preview tiles and restores focus to the newly revealed gift", async () => {
    await mountGifts();
    await click('[title="Луна"]');
    expect(document.querySelector(".pager span")?.textContent).toBe("3 / 4");
    await click('.pager [aria-label="Следующий подарок"]');
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Звезда");
    expect(button('.pager [aria-label="Следующий подарок"]').disabled).toBe(true);
    await click(".back");
    expect(document.activeElement).toBe(button('[title="Звезда"]'));
    expect(button(toggle).getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(titles()).toHaveLength(3);
  });

  it("fetches the next inspector page on demand, retries failures and ignores stale navigation", async () => {
    stubCommand("profile_gifts", page([sun, sky], "more", 4));
    await mountGifts();
    await click('[title="Небо"]');
    const next = '.pager [aria-label="Следующий подарок"]';
    const failure = deferredInvoke("profile_gifts");
    await click(next);
    await click(next);
    expect(callsOf("profile_gifts")).toHaveLength(2);
    failure.reject(new Error("offline"));
    await settle();
    const retry = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(".notice button");
    await click('.pager [aria-label="Предыдущий подарок"]');
    retry.resolve(page([moon, star]));
    await settle();
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Солнце");
    await click(next);
    await click(next);
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Луна");
    expect(callsOf("profile_gifts")).toHaveLength(3);
  });

  it("retries the same cursor, merges overlapping gifts and stops at a repeated offset", async () => {
    stubCommand("profile_gifts", page(initial, "page-2", 8));
    await mountGifts(8);
    await click(toggle);
    const failure = deferredInvoke("profile_gifts");
    const more = button(".more");
    more.click();
    more.click();
    await settle();
    expect(callsOf("profile_gifts")).toHaveLength(2);
    expect(document.querySelector(".gallery")?.getAttribute("aria-busy")).toBe("true");
    failure.reject(new Error("offline"));
    await settle();
    expect(titles()).toHaveLength(4);
    expect(document.querySelector(".notice")?.textContent).toContain("Не удалось");
    stubCommand("profile_gifts", page([{ ...moon, title: "Луна II" }, gift("Ветер")], "page-2", 8));
    await click(".notice button");
    expect(callsOf("profile_gifts").map(call => call.args[0])).toEqual([
      request(null), request(null, false, "page-2"), request(null, false, "page-2"),
    ]);
    expect(titles()).toEqual(["Солнце", "Небо", "Луна II", "Звезда", "Ветер"]);
    expect(document.querySelector(".heading span")?.textContent).toBe("5");
    expect(document.querySelector(".more, .notice")).toBeNull();
  });

  it("recovers from initial failure, retries optional album discovery and can leave an empty album", async () => {
    const initialFailure = deferredInvoke("profile_gifts");
    const albumsFailure = deferredInvoke("profile_gift_collections");
    await mountGifts();
    initialFailure.reject(new Error("offline"));
    await settle();
    await click(".notice button");
    expect(titles()).toHaveLength(3);
    await click(toggle);
    albumsFailure.reject(new Error("unavailable"));
    await settle();
    expect(titles()).toHaveLength(4);
    expect(document.querySelector(".albums")).toBeNull();
    await click(toggle);
    await click(toggle);
    expect(callsOf("profile_gift_collections")).toHaveLength(2);
    stubCommand("profile_gifts", page([]));
    await click(day);
    expect(document.querySelector(".notice")?.textContent).toContain("нет доступных подарков");
    await click(".albums button");
    expect(titles()).toHaveLength(4);
  });

  it("ignores a late success and a late failure after returning to the same album with a new request", async () => {
    await mountGifts();
    await click(toggle);
    const oldDay = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(day);
    const oldNight = deferredInvoke<ProfileGiftPage>("profile_gifts");
    await click(night);
    stubCommand("profile_gifts", page([sky]));
    await click(day);
    oldDay.resolve(page([star]));
    oldNight.reject(new Error("stale"));
    await settle();
    expect(titles()).toEqual(["Небо"]);
    expect(document.querySelector(".notice")).toBeNull();
    expect(button(day).getAttribute("aria-pressed")).toBe("true");
    expect(callsOf("profile_gifts").map(call => call.args[0])).toEqual([
      request(null), request(12), request(34), request(12),
    ]);
  });

  it("drops late pages and album titles after switching slots and back", async () => {
    stubCommand("profile_gifts", page([sun, sky], "next", 4));
    await mountGifts();
    const pending = deferredInvoke<ProfileGiftPage>("profile_gifts");
    const collections = deferredInvoke<ProfileGiftCollection[]>("profile_gift_collections");
    await click(toggle);
    expect(callsOf("profile_gifts")).toHaveLength(2);
    expect(callsOf("profile_gift_collections")).toHaveLength(1);
    activateAccount("222");
    activateAccount("111");
    pending.resolve(page([star]));
    collections.resolve(albums);
    await settle();
    expect(titles()).toEqual(["Солнце", "Небо"]);
    expect(document.querySelector(".albums")).toBeNull();
    await click(".sort");
    expect(callsOf("profile_gifts")).toHaveLength(2);
  });
});

describe("ProfileGifts details", () => {
  it("preserves synthetic Unicode in the rendered gift title and sender", async () => {
    const unusualGift = gift("synthetic-unicode", {
      title: "꧁Подарок꧂ 𓂀𓆣",
      sender: "مرحبا 👨‍👩‍👧‍👦",
      senderId: 1003,
    });
    stubCommand("profile_gifts", page([unusualGift]));
    await mountGifts(1);
    const tile = button('.gift-tile');
    expect(tile.title).toBe("꧁Подарок꧂ 𓂀𓆣");
    await click(".gift-tile");

    const details = document.querySelector(".inspect")!;
    expect(details.querySelector(".metadata h3")?.textContent).toBe("꧁Подарок꧂ 𓂀𓆣");
    expect(details.querySelector(".metadata h3")?.getAttribute("dir")).toBe("auto");
    expect(details.querySelector(".gift-sender bdi")?.textContent).toBe("مرحبا 👨‍👩‍👧‍👦");
    expect(details.querySelector(".gift-sender")?.getAttribute("aria-label")).toContain("مرحبا 👨‍👩‍👧‍👦");
  });

  it.each([1003, -7, -1000000000007])("opens only a visible sender %i from a current profile", async senderId => {
    stubCommand("profile_gifts", page([gift("Звезда", { sender: "Дарья", senderId })]));
    const { onopensender } = await mountGifts(1);
    await click(".gift-tile");
    const sender = button(".gift-sender");
    expect(sender.getAttribute("aria-label")).toContain("Дарья");
    sender.click();
    expect(onopensender).toHaveBeenCalledExactlyOnceWith(senderId);
    activateAccount("222");
    activateAccount("111");
    sender.click();
    expect(onopensender).toHaveBeenCalledTimes(1);
  });

  it.each([null, 0, 7, Number.MAX_SAFE_INTEGER + 1])("keeps a plain sender label for invalid, missing or current peer %j", async senderId => {
    stubCommand("profile_gifts", page([gift("Звезда", { sender: "Дарья", senderId })]));
    await mountGifts(1);
    await click(".gift-tile");
    expect(document.querySelector(".sender dd")?.textContent).toContain("Дарья");
    expect(document.querySelector(".gift-sender")).toBeNull();
  });

  it("supports arrow keys and retains the selected tile after inspecting and collapsing", async () => {
    await mountGifts();
    const move = async (key: string, altKey = false) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, altKey });
      document.activeElement!.dispatchEvent(event);
      await settle();
      expect(event.defaultPrevented).toBe(!altKey);
    };
    await click(toggle);
    button(".albums button").focus();
    await move("ArrowRight");
    expect(document.activeElement).toBe(button(day));
    expect(callsOf("profile_gifts")).toHaveLength(1);
    await click(toggle);
    expect(titles()).toHaveLength(3);
    button(".gift-tile").focus();
    await move("ArrowRight", true);
    expect(document.activeElement).toBe(button(".gift-tile"));
    await move("ArrowRight");
    expect(document.activeElement).toBe(button('[title="Небо"]'));
    await click('[title="Небо"]');
    await move("ArrowRight");
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Луна");
    await click(".back");
    expect(document.activeElement).toBe(button('[title="Луна"]'));
  });

  it("shares model and backdrop requests between tiles, inspection and return", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    onTestCleanup(() => vi.unstubAllGlobals());
    stubCommand("profile_artwork", "poster.webp");
    const art = { artwork: "77", pattern: "88" };
    stubCommand("profile_gifts", page([gift("Солнце", art), gift("Луна", art)]));
    await mountGifts(2);
    await click(".gift-tile");
    await click(".back");
    expect(callsOf("profile_artwork")).toHaveLength(2);
    expect(callsOf("profile_artwork").map(call => call.args[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ documentId: "77", slot: "111", peerId: 7 }),
      expect.objectContaining({ documentId: "88", slot: "111", peerId: 7 }),
    ]));
  });

  it("shows attributes, Russian rarity labels and supply while keeping a hidden sender out of the DOM", async () => {
    const collectible = gift("Маяк", {
      number: 114, sender: "Секретный даритель", senderId: 1003, anonymous: true, stars: "125", date: 1767268800,
      model: "Рассвет", modelRarity: { permille: 17 }, backdrop: "Закат", backdropRarity: "epic",
      symbol: "Волна", symbolRarity: { permille: 0 }, issued: 419, supply: 860, slug: "Beacon-114",
    });
    stubCommand("profile_gifts", page([collectible, gift("Роза", { sender: "Дарья" })]));
    const { view, oncopy } = await mountGifts(2);
    await click('[title="Маяк #114"]');
    const details = document.querySelector(".inspect")!;
    expect(details.innerHTML).not.toContain("Секретный даритель");
    expect(details.querySelector(".gift-sender")).toBeNull();
    expect(details.textContent).toContain("Отправитель скрыт");
    expect(details.textContent).toContain("Коллекционный подарок #114");
    expect(details.textContent).toContain("125 Stars");
    expect(details.textContent).toContain("419 из 860");
    expect(details.querySelector("time")?.textContent).toContain("2026");
    expect([...details.querySelectorAll("dd bdi")].map(el => el.textContent)).toEqual(["Рассвет", "Закат", "Волна"]);
    expect([...details.querySelectorAll(".rarity")].map(el => el.textContent)).toEqual(["1,7 %", "Эпический", "< 0,1 %"]);
    expect(details.querySelector('[data-tier="epic"]')).not.toBeNull();
    await click(".copy");
    expect(oncopy).toHaveBeenCalledExactlyOnceWith("https://t.me/nft/Beacon-114", "gift-Маяк");
    await view.rerender({ copied: "gift-Маяк" });
    expect(button(".copy").textContent).toContain("Ссылка скопирована");
    await click('[aria-label="Следующий подарок"]');
    expect(document.querySelector(".inspect dd")?.textContent).toContain("Дарья");
    expect(document.querySelector(".inspect .copy, .inspect .rarity, .inspect time")).toBeNull();
  });

  it.each([null, "", "a/b", "gift?i=1", "a#fragment", "a b", "a".repeat(121)])(
    "does not offer copying an absent or malformed collectible slug %j", async slug => {
      stubCommand("profile_gifts", page([gift("Маяк", { slug })]));
      const { oncopy } = await mountGifts(1);
      await click(".gift-tile");
      expect(document.querySelector(".inspect")).not.toBeNull();
      expect(document.querySelector(".inspect .copy")).toBeNull();
      expect(oncopy).not.toHaveBeenCalled();
    },
  );

  it("ignores a stale copy button after the account changes", async () => {
    stubCommand("profile_gifts", page([gift("Маяк", { slug: "Beacon-115" })]));
    const { oncopy } = await mountGifts(1);
    await click(".gift-tile");
    activateAccount("222");
    await click(".copy");
    expect(oncopy).not.toHaveBeenCalled();
  });
});

function escape() {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(event);
  return event.defaultPrevented;
}

async function mountInfoPanel(docked: boolean, username: string | null = null) {
  const peer: PeerInfo = {
    id: 7, kind: "user", title: "Марина", photoId: null, username, phone: null, about: "",
    members: null, online: null, birthday: null, commonChats: null, inviteLink: null, muted: false,
    media: [], telegramWarnings: null,
    showcase: { music: null, giftCount: 4, channel: null, accent: null, darkAccent: null },
  };
  stubCommand("peer_info", peer);
  stubCommand("contact_last_seen", null);
  stubCommand("scam_registry_lookup", null);
  const onclose = vi.fn();
  const view = render(InfoPanel, { props: { peerId: 7, slot: "111", docked, onclose } });
  onTestCleanup(view.unmount);
  await settle();
  return { view, onclose };
}

describe("Collectible profile QR", () => {
  const collectible = gift("Комета", {
    slug: "Comet-41", number: 41, anonymous: true, sender: "Секретный даритель", center: "#b99ffa", edge: "#624dbb",
  });
  const source = '<svg viewBox="0 0 264 264"><path fill="#0f172a" d="M32 32h8v8H32V32"/></svg>';
  const preview = () => decodeURIComponent(document.querySelector<HTMLImageElement>(".qrp-frame img")!.src.split(",")[1]);

  it.each([null, "ab", "bad/path", "@bad user"])("hides the QR action without a usable profile link (%j)", async username => {
    stubCommand("profile_gifts", page([collectible]));
    await mountInfoPanel(false, username);
    await click(".gift-tile");
    expect(button(".copy")).toBeTruthy();
    expect(document.querySelector(".gift-qr")).toBeNull();
  });

  it("does not offer ordinary or non-public gifts and ignores actions from a stale panel", async () => {
    stubCommand("profile_gifts", page([sky, { ...moon, number: 3 }, collectible]));
    await mountInfoPanel(false, "marina_7");
    await click(".gift-tile");
    expect(document.querySelector(".gift-qr")).toBeNull();
    await click('[aria-label="Следующий подарок"]');
    expect(document.querySelector(".gift-qr")).toBeNull();
    await click('[aria-label="Следующий подарок"]');
    activateAccount("222");
    await click(".gift-qr");
    expect(document.querySelector(".qr-profile-modal")).toBeNull();
    expect(callsOf("render_username_qr")).toHaveLength(0);
  });

  it("decorates only the profile QR, keeps the ordinary themes intact and restores focus on Escape", async () => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    stubCommand("profile_gifts", page([collectible]));
    stubCommand("render_username_qr", source);
    const { view, onclose } = await mountInfoPanel(false, "marina_7");
    await click(".gift-tile");
    const action = button(".gift-qr");
    action.focus();
    await click(".gift-qr");
    expect(document.querySelector("#qrp-target")?.textContent).toContain("Код ведёт на профиль @marina_7");
    expect(lastCallOf("render_username_qr")?.args[0]).toEqual({ username: "marina_7", darkHex: "#0f172a", lightHex: "#ffffff" });
    const result = preview();
    expect(result).toContain("#b99ffa");
    expect(result).toContain("#624dbb");
    expect(result).toContain('viewBox="0 0 264 264"');
    expect(result).toContain('d="M32 32h8v8H32V32"');
    expect(result).not.toMatch(/Секретный даритель|Comet-41|data:image|href="https?:/);
    expect(document.querySelectorAll(".qrp-themes [role=radio]")).toHaveLength(5);
    const selected = view.getByRole("radio", { name: "Комета #41" });
    expect(selected.getAttribute("aria-checked")).toBe("true");
    selected.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await settle();
    expect(preview()).toBe(source);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await settle();
    expect(preview()).toBe(result);
    view.getByRole("button", { name: "Копировать ссылку" }).click();
    await settle();
    expect(copy).toHaveBeenCalledExactlyOnceWith("https://t.me/marina_7");
    expect(escape()).toBe(true);
    await settle();
    expect(document.querySelector(".qr-profile-modal")).toBeNull();
    expect(document.activeElement).toBe(action);
    expect(onclose).not.toHaveBeenCalled();
    expect(escape()).toBe(true);
    await settle();
    expect(document.activeElement).toBe(button(".gift-tile"));
    view.getByRole("button", { name: "Показать QR-код профиля" }).click();
    await settle();
    expect(document.querySelectorAll(".qrp-themes [role=radio]")).toHaveLength(4);
    expect(preview()).toBe(source);
  });
});

describe("InfoPanel gift navigation", () => {
  it.each([false, true])("returns focus to the viewed gift and consumes only its own Escape (docked=%s)", async docked => {
    const { onclose } = await mountInfoPanel(docked);
    await click('[title="Небо"]');
    expect(document.activeElement).toBe(button(".back"));
    await click('[aria-label="Следующий подарок"]');
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Луна");
    expect(button('[aria-label="Следующий подарок"]').disabled).toBe(false);
    await click('[aria-label="Следующий подарок"]');
    expect(button('[aria-label="Следующий подарок"]').disabled).toBe(true);
    expect(document.querySelector(".metadata h3")?.textContent).toBe("Звезда");
    if (docked) {
      const chat = document.createElement("input");
      document.body.append(chat);
      chat.focus();
      expect(escape()).toBe(false);
      await settle();
      expect(document.querySelector(".inspect")).not.toBeNull();
      button(".back").focus();
    }
    expect(escape()).toBe(true);
    await settle();
    expect(onclose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button('[title="Звезда"]'));
    expect(escape()).toBe(!docked);
    expect(onclose).toHaveBeenCalledTimes(docked ? 0 : 1);
  });
});
