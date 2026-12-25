import { fireEvent, render } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import ChatTimelineScrubber from "../ChatTimelineScrubber.svelte";
import { contextMenu, closeMenu } from "../menu.svelte";

it("projects new heights without rescanning pins and reactions, then refreshes changed rows", async () => {
  const items = Array.from({ length: 800 }, (_, id) => ({
    first: { id, date: 1700000000, reactions: id === 200 ? [{}] : [] },
  }));
  const localPinIds = new Set([600]);
  const lookup = vi.spyOn(localPinIds, "has");
  const props = { items, localPinIds, visible: true, onscrub: vi.fn() };
  const view = render(ChatTimelineScrubber, props);
  const markers = () => [...view.container.querySelectorAll<HTMLElement>(".timeline-marker")];
  expect(lookup).toHaveBeenCalledTimes(800);
  expect(markers().map(m => m.classList.contains("pin"))).toEqual([false, true]);
  const cumHeights = Float64Array.from(items, (_, i) => i * 10);
  await view.rerender({ cumHeights, totalHeight: 10000 });
  expect(lookup).toHaveBeenCalledTimes(800);
  expect(markers().find((marker) => marker.classList.contains("pin"))?.style.top).toContain("0.6");
  const changed = items.slice();
  changed[200] = { first: { ...items[200].first, reactions: [] } };
  await view.rerender({ ...props, items: changed, localPinIds: new Set([300]) });
  expect(markers()).toHaveLength(1);
  expect(markers()[0].style.top).toContain("0.3");
  view.unmount();
});

it("refreshes the accessible date after an edit at the same scroll position", async () => {
  const props = { items: [{ first: { id: 1, date: 1700000000 } }], onscrub: vi.fn() };
  const view = render(ChatTimelineScrubber, props);
  const rail = view.getByRole("slider");
  expect(rail.getAttribute("aria-valuetext")).toMatch(/2023/);
  await view.rerender({ ...props, items: [{ first: { id: 1, date: 1740000000 } }] });
  expect(rail.getAttribute("aria-valuetext")).toMatch(/2025/);
  view.unmount();
});

it("keeps deleted and edited message points available while idle and jumps to exact album parts", async () => {
  const onjump = vi.fn();
  const view = render(ChatTimelineScrubber, {
    visible: false,
    items: [
      { first: { id: 1, date: 1700000000 }, parts: [{ id: 1, date: 1700000000 }, { id: 2, date: 1700000000, edited: true }] },
      { first: { id: 3, date: 1700000100, deleted: true } },
    ],
    onscrub: vi.fn(),
    onjump,
  });
  const edited = view.getByRole("button", { name: /Изменённое сообщение 2/ });
  const deleted = view.getByRole("button", { name: /Удалённое сообщение 3/ });
  await fireEvent.click(edited, { detail: 1 });
  await fireEvent.click(deleted, { detail: 0 });
  expect(onjump.mock.calls).toEqual([[2, true], [3, true]]);
  view.unmount();
});

it("clears focus and hover when empty items remove the rail", async () => {
  const props = {
    items: [{ first: { id: 1, date: 1700000000 } }], scrollRatio: 1, visible: false, onscrub: vi.fn(),
  };
  const view = render(ChatTimelineScrubber, props);
  const rail = view.getByRole("slider");
  rail.focus();
  await fireEvent.pointerEnter(rail.parentElement!);
  expect(rail.parentElement!.classList.contains("shown")).toBe(true);
  await view.rerender({ ...props, items: [] });
  await view.rerender(props);
  const next = view.getByRole("slider");
  expect(document.activeElement).not.toBe(next);
  expect(next.parentElement!.classList.contains("shown")).toBe(false);
  view.unmount();
});

it("announces the timeline date and supports both arrow axes and page steps", async () => {
  const onscrub = vi.fn();
  const { getByRole } = render(ChatTimelineScrubber, {
    items: Array.from({ length: 41 }, (_, id) => ({ first: { id, date: 1700000000 } })),
    scrollRatio: 0.5, visible: true, onscrub,
  });
  const rail = getByRole("slider");
  expect(rail.getAttribute("aria-valuetext")).toMatch(/2023.*21 из 41/);
  for (const key of ["Home", "PageUp", "ArrowLeft", "ArrowUp", "ArrowDown", "ArrowRight", "PageDown", "End", "Tab"]) {
    await fireEvent.keyDown(rail, { key });
  }
  expect(onscrub.mock.calls.map(([idx]) => idx)).toEqual([0, 16, 19, 19, 21, 21, 24, 40]);
});

it.each(["pointerup", "pointercancel", "lostpointercapture"])("completes the active drag on %s only for its owner", async type => {
  const onscrub = vi.fn();
  const view = render(ChatTimelineScrubber, {
    items: Array.from({ length: 11 }, (_, id) => ({ first: { id, date: 1700000000 } })),
    scrollRatio: 0.2, visible: true, onscrub,
  });
  const rail = view.getByRole("slider");
  rail.getBoundingClientRect = () => new DOMRect(0, 30, 20, 122);
  rail.setPointerCapture = vi.fn();
  rail.hasPointerCapture = id => id === 3 && type !== "lostpointercapture";
  rail.releasePointerCapture = vi.fn();
  const finish = (pointerId: number) => fireEvent(rail, new PointerEvent(type, {
    pointerId, bubbles: true, clientY: 166,
  }));
  await fireEvent.pointerDown(rail, { pointerId: 3, isPrimary: true, button: 0, clientY: 20 });
  expect(rail.setPointerCapture).toHaveBeenCalledWith(3);
  await finish(8);
  await fireEvent.pointerMove(rail, { pointerId: 8, clientY: 91 });
  await fireEvent.pointerMove(rail, { pointerId: 3, clientY: 91 });
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await fireEvent.pointerMove(rail, { pointerId: 3, clientY: 166 });
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(onscrub.mock.calls.map(([i]) => i)).toEqual([0, 5, 10]);
  await finish(3);
  expect(rail.releasePointerCapture).toHaveBeenCalledTimes(type === "lostpointercapture" ? 0 : 1);
  expect(rail.parentElement!.classList.contains("dragging")).toBe(false);
  await fireEvent.pointerMove(rail, { pointerId: 3, clientY: 30 });
  expect(onscrub).toHaveBeenCalledTimes(3);
  view.unmount();
});

it("releases the timeline pointer when hidden and ignores stale moves", async () => {
  const onscrub = vi.fn();
  const { getByRole } = render(ChatTimelineScrubber, {
    items: [{ first: { id: 1, date: 1700000000 } }], scrollRatio: 1, visible: true, onscrub,
  });
  const rail = getByRole("slider");
  rail.hasPointerCapture = () => true;
  rail.releasePointerCapture = vi.fn();
  const visibility = vi.spyOn(document, "visibilityState", "get");
  try {
    await fireEvent.pointerDown(rail, { pointerId: 3, isPrimary: true, button: 0 });
    expect(onscrub).toHaveBeenCalledOnce();
    visibility.mockReturnValue("hidden");
    await fireEvent(document, new Event("visibilitychange"));
    visibility.mockReturnValue("visible");
    await fireEvent.pointerMove(rail, { pointerId: 3, clientY: 30 });
    expect(onscrub).toHaveBeenCalledOnce();
    expect(rail.releasePointerCapture).toHaveBeenCalledWith(3);
  } finally {
    visibility.mockRestore();
  }
});

it("coalesces pointermove geometry reads and uses pointerup instead of a queued move", async () => {
  const rafQueue: FrameRequestCallback[] = [];
  let nextId = 1;
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafQueue.push(cb);
    return nextId++;
  });
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  try {
    const onscrub = vi.fn();
    const view = render(ChatTimelineScrubber, {
      items: Array.from({ length: 11 }, (_, id) => ({ first: { id, date: 1700000000 } })),
      scrollRatio: 0,
      visible: true,
      onscrub,
    });
    const rail = view.getByRole("slider");
    const rectSpy = vi.fn(() => new DOMRect(0, 30, 20, 122));
    rail.getBoundingClientRect = rectSpy;

    await fireEvent.pointerDown(rail, { pointerId: 1, isPrimary: true, button: 0, clientY: 20 });
    expect(onscrub).toHaveBeenCalledTimes(1);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    await fireEvent.pointerMove(rail, { pointerId: 1, clientY: 60 });
    await fireEvent.pointerMove(rail, { pointerId: 1, clientY: 91 });
    await fireEvent.pointerMove(rail, { pointerId: 1, clientY: 140 });
    // Nothing read or scrubbed until rAF fires.
    expect(rafQueue).toHaveLength(1);
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(onscrub).toHaveBeenCalledTimes(1);

    // Flush the single rAF -> reads geometry once and scrubs to latest position (140).
    rafQueue.shift()!(16);
    expect(rectSpy).toHaveBeenCalledTimes(2);
    expect(onscrub).toHaveBeenCalledTimes(2);

    // Release at the bottom before the queued move to the middle is rendered.
    await fireEvent.pointerMove(rail, { pointerId: 1, clientY: 91 });
    expect(rafQueue).toHaveLength(1);
    await fireEvent(rail, new PointerEvent("pointerup", { pointerId: 1, clientY: 166, bubbles: true }));
    expect(cafSpy).toHaveBeenCalled();
    expect(rectSpy).toHaveBeenCalledTimes(3);
    expect(onscrub).toHaveBeenLastCalledWith(10);
    expect(onscrub).toHaveBeenCalledTimes(2);

    // Queue a move during a new drag and unmount -> cancels pending rAF without scrubbing.
    await fireEvent.pointerDown(rail, { pointerId: 2, isPrimary: true, button: 0, clientY: 20 });
    await fireEvent.pointerMove(rail, { pointerId: 2, clientY: 91 });
    const countBeforeUnmount = onscrub.mock.calls.length;
    view.unmount();
    expect(cafSpy).toHaveBeenCalledTimes(2);
    expect(onscrub).toHaveBeenCalledTimes(countBeforeUnmount);
  } finally {
    rafSpy.mockRestore();
    cafSpy.mockRestore();
  }
});

it("shows semantic precedence and opens a dense group with exact targets instead of overlapping buttons", async () => {
  const onjump = vi.fn();
  const items = [{ first: { id: 9, date: 1700000000 }, parts: [
    { id: 9, date: 1700000000, reactions: [{}], edited: true },
    { id: 10, date: 1700000001, deleted: true, edited: true },
    { id: 11, date: 1700000002, reactions: [{}] },
  ] }];
  const view = render(ChatTimelineScrubber, { items, pinnedId: 9, onjump, onscrub: vi.fn() });
  const cluster = view.getByRole("button", { name: /Отметки рядом: 3/ });
  expect(cluster.classList).toContain("deleted");
  expect(cluster.getAttribute("aria-haspopup")).toBe("menu");
  await fireEvent.click(cluster, { detail: 0 });
  expect(cluster.getAttribute("aria-expanded")).toBe("true");
  expect(onjump).not.toHaveBeenCalled();
  expect(contextMenu.items.map(row => row.label)).toEqual([
    expect.stringMatching(/^Изменённое сообщение 9 .*закреплённое.*с реакцией/),
    expect.stringMatching(/^Удалённое сообщение 10 .*изменённое/),
    expect.stringMatching(/^Сообщение с реакцией 11/),
  ]);
  const exact = contextMenu.items[1].action;
  closeMenu(); exact();
  expect(onjump.mock.calls).toEqual([[10, true]]);
  await fireEvent.click(cluster, { detail: 1 });
  const stale = contextMenu.items[0].action;
  await view.rerender({ items: [{ first: { id: 9, date: 1700001200, edited: true } }] });
  stale();
  expect(contextMenu.items).toHaveLength(0);
  expect(onjump).toHaveBeenCalledTimes(1);
  view.unmount();
});

it("keeps the full accessible total when the visible cluster count is capped", () => {
  const parts = Array.from({ length: 105 }, (_, i) => ({ id: i + 1, date: 1700000000, edited: true }));
  const view = render(ChatTimelineScrubber, { items: [{ first: parts[0], parts }], onjump: vi.fn(), onscrub: vi.fn() });
  const cluster = view.getByRole("button", { name: /Отметки рядом: 105/ });
  expect(cluster.textContent?.trim()).toBe("99+");
  expect(cluster.querySelector(".marker-count")?.getAttribute("aria-hidden")).toBe("true");
});

it("paginates an exceptionally crowded group without dropping any album target", async () => {
  const onjump = vi.fn();
  const parts = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, date: 1700000000, edited: i % 2 === 0, deleted: i % 2 === 1 }));
  const view = render(ChatTimelineScrubber, { items: [{ first: parts[0], parts }], onjump, onscrub: vi.fn() });
  const cluster = view.getByRole("button", { name: /Отметки рядом: 60/ });
  await fireEvent.click(cluster);
  expect(contextMenu.items).toHaveLength(25);
  let next = contextMenu.items.at(-1)!.action;
  closeMenu(); next();
  expect(contextMenu.items[0].label).toMatch(/сообщение 25/);
  next = contextMenu.items.at(-1)!.action;
  closeMenu(); next();
  expect(contextMenu.items[11].label).toMatch(/сообщение 60/);
  const select = contextMenu.items[11].action;
  closeMenu(); select();
  expect(onjump).toHaveBeenCalledWith(60, true);
  view.unmount();
});

it("promotes vertical pointer drags on a centered marker into rail scrubbing without triggering jump", async () => {
  const onjump = vi.fn();
  const onscrub = vi.fn();
  const items = Array.from({ length: 100 }, (_, i) => ({
    first: { id: i + 1, date: 1700000000 + i * 60, reactions: i === 50 ? [{}] : [] },
  }));
  const view = render(ChatTimelineScrubber, { items, visible: true, onjump, onscrub });
  const rail = view.getByRole("slider", { name: "Шкала времени чата" });
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
    top: 0, bottom: 200, left: 0, right: 16, width: 16, height: 200, x: 0, y: 0, toJSON: () => ({}),
  });
  const marker = view.getByRole("button", { name: /Сообщение с реакцией 51/ });

  // Vertical drag >= 5px over the marker scrubs the rail and suppresses click jump.
  await fireEvent.pointerDown(marker, { pointerId: 1, isPrimary: true, button: 0, clientY: 100 });
  await fireEvent.pointerMove(marker, { pointerId: 1, isPrimary: true, button: 0, clientY: 140 });
  await fireEvent.pointerUp(marker, { pointerId: 1, isPrimary: true, button: 0, clientY: 140 });
  await fireEvent.click(marker);
  expect(onscrub).toHaveBeenCalled();
  expect(onjump).not.toHaveBeenCalled();

  // A normal click without drag still jumps to the marker.
  onscrub.mockClear();
  await fireEvent.pointerDown(marker, { pointerId: 2, isPrimary: true, button: 0, clientY: 100 });
  await fireEvent.pointerUp(marker, { pointerId: 2, isPrimary: true, button: 0, clientY: 100 });
  await fireEvent.click(marker);
  expect(onjump).toHaveBeenCalledWith(51, true);
  view.unmount();
});

it.each([0, 1])("grabs the painted thumb without a jump at scrollRatio=%i", async scrollRatio => {
  const onscrubratio = vi.fn();
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  try {
    const view = render(ChatTimelineScrubber, {
      items: [1, 2].map(id => ({ first: { id, date: 1700000000 } })),
      visible: true, scrollRatio, viewportRatio: 0.5, onscrub: vi.fn(), onscrubratio,
    });
    const rail = view.getByRole("slider");
    rail.getBoundingClientRect = () => new DOMRect(0, 20, 30, 400);
    const thumb = view.container.querySelector<HTMLElement>(".timeline-thumb")!;
    expect(thumb.style.getPropertyValue("--thumb-h")).toBe("54px");
    // The 54px thumb has 4px clearance. Grab 20px off centre, towards the rail middle.
    const direction = scrollRatio === 0 ? 1 : -1;
    const clientY = 20 + (scrollRatio === 0 ? 31 : 369) + direction * 20;
    const pointer = { pointerId: 7, isPrimary: true, button: 0 };
    await fireEvent.pointerDown(rail, { ...pointer, clientY });
    expect(onscrubratio).not.toHaveBeenCalled();
    const endY = clientY + direction * 338;
    await fireEvent.pointerMove(rail, { ...pointer, clientY: endY });
    await fireEvent.pointerUp(rail, { ...pointer, clientY: endY });
    expect(onscrubratio).toHaveBeenLastCalledWith(1 - scrollRatio);
    view.unmount();
  } finally {
    height.mockRestore();
  }
});

it("keeps off-centre track clicks and drags aligned with the date preview", async () => {
  const onscrubratio = vi.fn();
  const view = render(ChatTimelineScrubber, {
    items: Array.from({ length: 101 }, (_, id) => ({ first: { id, date: 1700000000 } })),
    scrollRatio: 1, visible: true, onscrub: vi.fn(), onscrubratio,
  });
  const rail = view.getByRole("slider");
  rail.getBoundingClientRect = () => new DOMRect(0, 20, 30, 128);
  // Track starts at 20 + 14 and has 100px of travel.
  const pointer = { pointerId: 9, isPrimary: true, button: 0, clientY: 59 };
  await fireEvent.pointerEnter(rail.parentElement!);
  await fireEvent.pointerEnter(rail);
  await fireEvent.pointerMove(rail, pointer);
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(view.container.querySelector(".timeline-date-pos")?.textContent).toBe("26/101");
  expect(onscrubratio).not.toHaveBeenCalled();
  await fireEvent.pointerDown(rail, pointer);
  expect(onscrubratio).toHaveBeenCalledWith(0.25);
  await fireEvent.pointerMove(rail, { ...pointer, clientY: 74 });
  await fireEvent.pointerUp(rail, { ...pointer, clientY: 74 });
  expect(onscrubratio).toHaveBeenLastCalledWith(0.4);
  view.unmount();
});

it.each([[94, 0.6], [0, 0]])("uses pointerup at clientY=%i without a final pointermove", async (clientY, expected) => {
  const onscrubratio = vi.fn();
  const view = render(ChatTimelineScrubber, {
    items: Array.from({ length: 101 }, (_, id) => ({ first: { id, date: 1700000000 } })),
    scrollRatio: 1, visible: true, onscrub: vi.fn(), onscrubratio,
  });
  const rail = view.getByRole("slider");
  rail.getBoundingClientRect = () => new DOMRect(0, 20, 30, 128);
  await fireEvent.pointerDown(rail, { pointerId: 10, isPrimary: true, button: 0, clientY: 34 });
  await fireEvent.pointerMove(rail, { pointerId: 10, clientY: 59 });
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(onscrubratio).toHaveBeenLastCalledWith(0.25);
  await fireEvent(rail, new PointerEvent("pointerup", {
    pointerId: 10, clientY, bubbles: true,
  }));
  expect(onscrubratio).toHaveBeenLastCalledWith(expected);
  view.unmount();
});

it("streams continuous ratios via onscrubratio and previews hovered dates without scrubbing", async () => {
  const onscrub = vi.fn();
  const onscrubratio = vi.fn();
  const items = [
    { first: { id: 1, date: 1700000000 } }, // Nov 2023
    { first: { id: 2, date: 1740000000 } }, // Feb 2025
  ];
  const view = render(ChatTimelineScrubber, {
    items,
    scrollRatio: 1,
    viewportRatio: 0.25,
    visible: true,
    onscrub,
    onscrubratio,
  });
  const rail = view.getByRole("slider", { name: "Шкала времени чата" });
  rail.getBoundingClientRect = () => new DOMRect(0, 0, 30, 128);

  // Hover near the top of the rail previews the older date without calling onscrubratio.
  await fireEvent.pointerEnter(rail.parentElement!);
  await fireEvent.pointerEnter(rail);
  await fireEvent.pointerMove(rail, { clientY: 14 });
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const pill = view.container.querySelector(".timeline-date-pill");
  expect(pill?.textContent).toMatch(/2023/);
  expect(onscrubratio).not.toHaveBeenCalled();

  // Clicking/dragging streams continuous ratio through onscrubratio (not discrete onscrub).
  await fireEvent.pointerDown(rail, { pointerId: 7, isPrimary: true, button: 0, clientY: 64 });
  expect(onscrubratio).toHaveBeenCalledWith(0.5);
  expect(onscrub).not.toHaveBeenCalled();
  await fireEvent.pointerUp(rail, { pointerId: 7, clientY: 64 });
  view.unmount();
});
