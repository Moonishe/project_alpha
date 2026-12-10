import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { floatingWindow } from "../floatingWindow";

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  el.getBoundingClientRect = () =>
    ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function buildModal(withCloseBtn = true): {
  node: HTMLDivElement;
  header: HTMLElement;
  closeBtn: HTMLButtonElement | null;
} {
  const node = document.createElement("div");
  const header = document.createElement("header");
  const title = document.createElement("h2");
  title.textContent = "Настройки";
  header.appendChild(title);

  let closeBtn: HTMLButtonElement | null = null;
  if (withCloseBtn) {
    closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close-btn";
    closeBtn.setAttribute("aria-label", "Закрыть");
    header.appendChild(closeBtn);
  }

  const body = document.createElement("div");
  node.append(header, body);
  document.body.appendChild(node);

  mockRect(node, { left: 200, top: 100, width: 600, height: 420 });
  mockRect(header, { left: 200, top: 100, width: 600, height: 44 });
  return { node, header, closeBtn };
}

function pointerEvent(type: string, init: Record<string, unknown> = {}): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    pointerType: "mouse",
    ...init,
  });
}

describe("floatingWindow action", () => {
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  });

  afterEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
  });

  it("injects 8 resize handles without any zoom pill, and cleans up on destroy", () => {
    const { node, header } = buildModal(true);
    const action = floatingWindow(node, { key: "settings" });

    const handles = [...node.querySelectorAll<HTMLElement>(".ox-fw-handle")];
    expect(handles).toHaveLength(8);
    expect(handles.map((h) => h.dataset.dir)).toEqual(["n", "s", "e", "w", "ne", "nw", "se", "sw"]);
    for (const h of handles) {
      expect(h.getAttribute("aria-hidden")).toBe("true");
    }

    expect(node.querySelector(".ox-fw-zoom")).toBeNull();
    expect(header.classList.contains("ox-fw-drag-head")).toBe(true);
    expect(node.dataset.winScale).toBeUndefined();

    action.destroy();

    expect(node.querySelectorAll(".ox-fw-handle")).toHaveLength(0);
    expect(node.querySelector(".ox-fw-zoom")).toBeNull();
    expect(header.classList.contains("ox-fw-drag-head")).toBe(false);
  });

  it("drags by header, ignores interactive controls, and clamps inside viewport", () => {
    const { node, header, closeBtn } = buildModal(true);
    const action = floatingWindow(node, { key: "drag-test" });

    // Interactive close button must not initiate drag
    closeBtn!.dispatchEvent(pointerEvent("pointerdown", { clientX: 780, clientY: 115 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 830, clientY: 150 }));
    expect(node.classList.contains("ox-fw-dragging")).toBe(false);
    expect(node.style.left).toBe("");

    // Dragging header moves window and sets fixed rect
    header.dispatchEvent(pointerEvent("pointerdown", { clientX: 300, clientY: 120 }));
    expect(node.classList.contains("ox-fw-dragging")).toBe(true);
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 420, clientY: 180 }));
    expect(node.style.position).toBe("fixed");
    expect(node.style.left).toBe("320px");
    expect(node.style.top).toBe("160px");

    // Dragging far off-screen clamps header within viewport
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 3000, clientY: -500 }));
    expect(parseFloat(node.style.top)).toBe(0);
    expect(parseFloat(node.style.left)).toBeLessThanOrEqual(1280 - 8);

    window.dispatchEvent(pointerEvent("pointerup", { clientX: 3000, clientY: -500 }));
    expect(node.classList.contains("ox-fw-dragging")).toBe(false);

    const saved = JSON.parse(localStorage.getItem("project_alpha.win.drag-test")!);
    expect(saved.y).toBe(0);
    expect(saved.w).toBe(600);
    expect(saved.h).toBe(420);

    action.destroy();
  });

  it("resizes from se and nw handles with min/max clamping", () => {
    const { node } = buildModal(true);
    const action = floatingWindow(node, {
      key: "resize-test",
      minWidth: 320,
      minHeight: 240,
    });

    const se = node.querySelector<HTMLElement>(".ox-fw-handle-se")!;
    se.dispatchEvent(pointerEvent("pointerdown", { clientX: 800, clientY: 520 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 900, clientY: 600 }));
    expect(node.style.width).toBe("700px");
    expect(node.style.height).toBe("500px");

    // Shrinking below minWidth/minHeight clamps cleanly
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 200, clientY: 100 }));
    expect(node.style.width).toBe("320px");
    expect(node.style.height).toBe("240px");
    window.dispatchEvent(pointerEvent("pointerup", { clientX: 200, clientY: 100 }));

    // Update mocked bounding rect to match current size before nw resize
    mockRect(node, { left: 200, top: 100, width: 320, height: 240 });
    const nw = node.querySelector<HTMLElement>(".ox-fw-handle-nw")!;
    nw.dispatchEvent(pointerEvent("pointerdown", { clientX: 200, clientY: 100 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 150, clientY: 60 }));
    expect(node.style.left).toBe("150px");
    expect(node.style.top).toBe("60px");
    expect(node.style.width).toBe("370px");
    expect(node.style.height).toBe("280px");
    window.dispatchEvent(pointerEvent("pointerup", { clientX: 150, clientY: 60 }));

    action.destroy();
  });

  it("restores persisted rect clamped to current viewport and resets on header dblclick", () => {
    localStorage.setItem(
      "project_alpha.win.restore-test",
      JSON.stringify({ x: 2500, y: 1500, w: 700, h: 500 }),
    );
    const { node, header } = buildModal(true);
    const action = floatingWindow(node, { key: "restore-test" });

    expect(node.style.position).toBe("fixed");
    expect(node.querySelector(".ox-fw-zoom")).toBeNull();
    // Viewport is 1280x800, so restored rect is clamped completely inside the viewport
    const visualLeft = parseFloat(node.style.left);
    const visualTop = parseFloat(node.style.top);
    const visualWidth = parseFloat(node.style.width);
    const visualHeight = parseFloat(node.style.height);
    expect(visualLeft).toBeGreaterThanOrEqual(0);
    expect(visualTop).toBeGreaterThanOrEqual(0);
    expect(visualLeft + visualWidth).toBeLessThanOrEqual(1280);
    expect(visualTop + visualHeight).toBeLessThanOrEqual(800);

    // Double-clicking header resets position/size
    header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(node.style.left).toBe("");
    expect(localStorage.getItem("project_alpha.win.restore-test")).toBeNull();

    action.destroy();
  });

  it("keeps Settings-sized modal fully inside a smaller window and restores preferred position when expanded again", () => {
    Object.defineProperty(window, "innerWidth", { value: 950, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 700, configurable: true });
    localStorage.setItem(
      "project_alpha.win.settings-clamp",
      JSON.stringify({ x: 575, y: 300, w: 904, h: 684 }),
    );
    const { node } = buildModal(true);
    const action = floatingWindow(node, {
      key: "settings-clamp",
      minWidth: 520,
      minHeight: 420,
    });

    expect(parseFloat(node.style.left) + parseFloat(node.style.width)).toBeLessThanOrEqual(950);
    expect(parseFloat(node.style.top) + parseFloat(node.style.height)).toBeLessThanOrEqual(700);
    expect(parseFloat(node.style.left)).toBeGreaterThanOrEqual(0);
    expect(parseFloat(node.style.top)).toBeGreaterThanOrEqual(0);

    // Expanding back to 1920x1080 restores preferred saved placement without having overwritten storage.
    Object.defineProperty(window, "innerWidth", { value: 1920, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 1080, configurable: true });
    window.dispatchEvent(new Event("resize"));
    expect(parseFloat(node.style.left)).toBe(575);
    expect(parseFloat(node.style.top)).toBe(300);
    expect(parseFloat(node.style.width)).toBe(904);
    expect(parseFloat(node.style.height)).toBe(684);

    action.destroy();
  });

  it("keeps resize handles anchored to visible edges when root container scrolls and restores transform on destroy", () => {
    const { node, header } = buildModal(true);
    node.style.transform = "translate(-50%, -50%)";
    const action = floatingWindow(node, { key: "scroll-test" });

    Object.defineProperty(node, "scrollTop", { value: 90, configurable: true });
    Object.defineProperty(node, "scrollLeft", { value: 12, configurable: true });
    node.dispatchEvent(new Event("scroll"));
    for (const h of node.querySelectorAll<HTMLElement>(".ox-fw-handle")) {
      expect(h.style.transform).toBe("translate3d(12px, 90px, 0)");
    }

    header.dispatchEvent(pointerEvent("pointerdown", { clientX: 300, clientY: 120 }));
    window.dispatchEvent(pointerEvent("pointermove", { clientX: 340, clientY: 150 }));
    expect(node.style.transform).toBe("none");
    window.dispatchEvent(pointerEvent("pointerup", { clientX: 340, clientY: 150 }));

    action.destroy();
    expect(node.style.transform).toBe("translate(-50%, -50%)");
  });
});
