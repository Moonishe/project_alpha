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

  it("injects 8 resize handles and zoom pill before close button, and cleans up on destroy", () => {
    const { node, header, closeBtn } = buildModal(true);
    const action = floatingWindow(node, { key: "settings" });

    const handles = [...node.querySelectorAll<HTMLElement>(".ox-fw-handle")];
    expect(handles).toHaveLength(8);
    expect(handles.map((h) => h.dataset.dir)).toEqual(["n", "s", "e", "w", "ne", "nw", "se", "sw"]);
    for (const h of handles) {
      expect(h.getAttribute("aria-hidden")).toBe("true");
    }

    const zoomPill = header.querySelector(".ox-fw-zoom");
    expect(zoomPill).not.toBeNull();
    expect(zoomPill?.nextElementSibling).toBe(closeBtn);
    expect(header.classList.contains("ox-fw-drag-head")).toBe(true);
    expect(node.style.getPropertyValue("--win-scale")).toBe("1");
    expect(node.dataset.winScale).toBe("1");

    action.destroy();

    expect(node.querySelectorAll(".ox-fw-handle")).toHaveLength(0);
    expect(node.querySelector(".ox-fw-zoom")).toBeNull();
    expect(header.classList.contains("ox-fw-drag-head")).toBe(false);
    expect(node.style.getPropertyValue("--win-scale")).toBe("");
    expect(node.dataset.winScale).toBeUndefined();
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

    const saved = JSON.parse(localStorage.getItem("oxigram.win.drag-test")!);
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

  it("adjusts scale 70%-150% via buttons and Ctrl+Wheel, resets on badge click, and persists", () => {
    const { node, header } = buildModal(true);
    const action = floatingWindow(node, { key: "scale-test" });

    const minus = header.querySelector<HTMLButtonElement>("[data-zoom-dir='-1']")!;
    const plus = header.querySelector<HTMLButtonElement>("[data-zoom-dir='1']")!;
    const val = header.querySelector<HTMLButtonElement>(".ox-fw-zoom-val")!;

    plus.click();
    expect(val.textContent).toBe("110%");
    expect(node.style.getPropertyValue("--win-scale")).toBe("1.1");
    expect(node.dataset.winScale).toBe("1.1");

    // Ctrl + Wheel up increases scale
    const ctrlWheel = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
    Object.defineProperty(ctrlWheel, "ctrlKey", { value: true });
    node.dispatchEvent(ctrlWheel);
    expect(val.textContent).toBe("120%");

    // Plain wheel without Ctrl does not change scale
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: false, cancelable: true }));
    expect(val.textContent).toBe("120%");

    // Clamp at 150%
    for (let i = 0; i < 6; i++) plus.click();
    expect(val.textContent).toBe("150%");
    expect(plus.disabled).toBe(true);

    // Clamp at 70%
    for (let i = 0; i < 12; i++) minus.click();
    expect(val.textContent).toBe("70%");
    expect(minus.disabled).toBe(true);

    // Click badge resets to 100%
    val.click();
    expect(val.textContent).toBe("100%");
    expect(node.dataset.winScale).toBe("1");

    // Persist 130% and restore in a fresh mount
    plus.click();
    plus.click();
    plus.click();
    expect(val.textContent).toBe("130%");
    action.destroy();

    const { node: node2, header: header2 } = buildModal(true);
    const action2 = floatingWindow(node2, { key: "scale-test" });
    expect(header2.querySelector(".ox-fw-zoom-val")?.textContent).toBe("130%");
    expect(node2.dataset.winScale).toBe("1.3");
    action2.destroy();
  });

  it("restores persisted rect clamped to current viewport and resets on header dblclick", () => {
    localStorage.setItem(
      "oxigram.win.restore-test",
      JSON.stringify({ x: 2500, y: 1500, w: 700, h: 500, scale: 1.2 }),
    );
    const { node, header } = buildModal(true);
    const action = floatingWindow(node, { key: "restore-test" });

    expect(node.style.position).toBe("fixed");
    expect(node.dataset.winScale).toBe("1.2");
    // Viewport is 1280x800, so restored rect is clamped back into view
    const visualLeft = parseFloat(node.style.left) * 1.2;
    const visualTop = parseFloat(node.style.top) * 1.2;
    expect(visualLeft).toBeLessThanOrEqual(1280 - 8);
    expect(visualTop).toBeLessThanOrEqual(800 - 8);

    // Double-clicking header resets position/size and scale
    header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(node.dataset.winScale).toBe("1");
    expect(node.style.left).toBe("");
    expect(localStorage.getItem("oxigram.win.restore-test")).toBeNull();

    action.destroy();
  });

  it("omits zoom pill when allowScale is false", () => {
    const { node } = buildModal(true);
    const action = floatingWindow(node, { key: "no-scale", allowScale: false });
    expect(node.querySelector(".ox-fw-zoom")).toBeNull();
    action.destroy();
  });
});
