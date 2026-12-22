import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SendFiles from "../SendFiles.svelte";
import * as jpegQuality from "../jpegQuality";
import { reencodeImageFile } from "../jpegQuality";
import { settings } from "../settings.svelte";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makePngFile(): File {
  return new File(["abc"], "photo.png", { type: "image/png" });
}

function mountSendFiles(files: File[] = [makePngFile()]) {
  const onsend = vi.fn<(files: File[], caption: string, asPhoto: boolean) => void>();
  const view = render(SendFiles, {
    props: {
      files,
      onsend,
      onadd: vi.fn(),
      onpick: vi.fn(),
      onremove: vi.fn(),
      onclose: vi.fn(),
    },
  });
  return { view, onsend };
}

beforeEach(() => {
  localStorage.clear();
  settings.sendImagesCompressed = true;
  settings.rememberImageCompression = false;
  settings.defaultJpegQuality = 88;
});

afterEach(() => {
  cleanup();
});

describe("SendFiles image compression controls", () => {
  it("leaves the preview absent when resizeWidth decoding fails", async () => {
    const file = makePngFile();
    const originalCreateImageBitmap = globalThis.createImageBitmap;
    const decode = vi.fn((_source: unknown, options?: { resizeWidth?: number }) => {
      if (options?.resizeWidth === 128) return Promise.reject(new Error("resizeWidth unsupported"));
      return Promise.resolve({ width: 4000, height: 3000, close: vi.fn() });
    });
    vi.stubGlobal("createImageBitmap", decode);
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:unexpected");
    const reencodeSpy = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (image) => ({
      file: image,
      fallback: false,
      width: 10,
      height: 10,
      originalBytes: image.size,
      compressedBytes: image.size,
    }));

    try {
      const { view } = mountSendFiles([file]);
      await settle();
      await settle();

      expect(decode).toHaveBeenCalledTimes(1);
      expect(decode).toHaveBeenCalledWith(file, { resizeWidth: 128 });
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(view.container.querySelector(".item img")).toBeNull();
      expect(view.container.textContent).toContain("photo.png");
    } finally {
      createObjectUrlSpy.mockRestore();
      reencodeSpy.mockRestore();
      vi.stubGlobal("createImageBitmap", originalCreateImageBitmap);
    }
  });

  it("does not send or offer the old files if the selection changes mid-encode", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (file) => {
      await gate;
      return { file, fallback: false, width: 10, height: 10, originalBytes: file.size, compressedBytes: file.size };
    });
    try {
      const { view, onsend } = mountSendFiles();
      await settle();
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
      await settle();
      expect(spy).toHaveBeenCalled();
      await view.rerender({ files: [new File(["two"], "replacement.txt")] });
      await settle();
      release();
      await settle();
      await settle();
      expect(onsend).not.toHaveBeenCalled();
      expect(view.container.querySelector(".warn-send-original")).toBeNull();
      expect(view.container.textContent).toContain("Список файлов изменился");
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
      expect(onsend.mock.calls[0][0].map((file) => file.name)).toEqual(["replacement.txt"]);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("keeps an in-progress submission stable while still allowing cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (file) => {
      await gate;
      return { file, fallback: false, width: 10, height: 10, originalBytes: file.size, compressedBytes: file.size };
    });
    try {
      const { view, onsend } = mountSendFiles([makePngFile(), new File(["b"], "b.txt")]);
      await settle();
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
      await settle();
      for (const selector of [".add", ".remove", ".seg-btn", ".quality-slider", ".metadata-strip-row input",
        '[aria-label="Переместить вправо"]']) {
        expect(view.container.querySelector<HTMLButtonElement>(selector)?.disabled).toBe(true);
      }
      expect(view.container.querySelector("textarea")?.readOnly).toBe(true);
      expect((view.getByRole("button", { name: "Отмена" }) as HTMLButtonElement).disabled).toBe(false);
      view.unmount();
      release();
      await settle();
      expect(onsend).not.toHaveBeenCalled();
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("does not intercept Enter from a foreign editor above the caption", async () => {
    const { onsend } = mountSendFiles([new File(["one"], "file.txt")]);
    const other = document.createElement("textarea");
    document.body.append(other);
    try {
      await fireEvent.keyDown(other, { key: "Enter" });
      await settle();
      expect(onsend).not.toHaveBeenCalled();
    } finally {
      other.remove();
    }
  });

  it("sends the entire batch as originals if only one image fails compression", async () => {
    const first = makePngFile();
    const second = new File(["b"], "other.png", { type: "image/png" });
    const jpeg = new File(["compressed"], "photo.jpg", { type: "image/jpeg" });
    const spy = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (file) => ({
      file: file === first ? jpeg : file,
      fallback: file === second,
      width: 10, height: 10, originalBytes: file.size, compressedBytes: jpeg.size,
    }));
    try {
      const { view, onsend } = mountSendFiles([first, second]);
      await settle();
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
      await settle();
      expect(onsend).not.toHaveBeenCalled();
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".warn-send-original")!);
      await settle();
      expect(onsend).toHaveBeenCalledOnce();
      const [sent, , asPhoto] = onsend.mock.calls[0];
      expect(asPhoto).toBe(false);
      expect(sent[0]).toBe(first);
      expect(sent[1]).toBe(second);
    } finally {
      spy.mockRestore();
    }
  });

  it("renders compression mode toggle, JPEG quality preset chips (60/80/90/100%), and remember checkbox", async () => {
    mountSendFiles();
    await settle();

    const radios = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map((r) => r.textContent?.trim())).toEqual([
      "Сжатие (как фото)",
      "Без сжатия (как файл)",
    ]);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    expect(radios[1].getAttribute("aria-checked")).toBe("false");

    const chips = [...document.querySelectorAll<HTMLButtonElement>(".quality-chips button.chip")];
    expect(chips.map((c) => c.textContent?.trim())).toEqual(["60%", "80%", "90%", "100%"]);

    for (const preset of ["60%", "80%", "90%", "100%"]) {
      const chip = chips.find((c) => c.textContent?.trim() === preset)!;
      await fireEvent.click(chip);
      await settle();
      expect(chip.classList.contains("active")).toBe(true);
      expect(document.querySelector(".quality-head")?.textContent).toContain(`Качество JPEG: ${preset}`);
    }

    const rememberLabel = [...document.querySelectorAll<HTMLLabelElement>("label.remember-check")][0];
    expect(rememberLabel?.textContent).toContain("Запомнить выбор");
    const rememberInput = rememberLabel?.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(rememberInput.checked).toBe(false);
  });

  it("remembers uncompressed choice on submit and clears persistence when unchecked", async () => {
    const file = makePngFile();
    const { onsend } = mountSendFiles([file]);
    await settle();

    const rememberInput = document.querySelector<HTMLInputElement>(
      'label.remember-check input[type="checkbox"]',
    )!;
    const asFileBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
      (btn) => btn.textContent?.trim() === "Без сжатия (как файл)",
    )!;
    const sendBtn = document.querySelector<HTMLButtonElement>(".actions button.primary")!;

    await fireEvent.click(rememberInput);
    await settle();
    expect(rememberInput.checked).toBe(true);
    expect(settings.rememberImageCompression).toBe(true);

    await fireEvent.click(asFileBtn);
    await settle();
    expect(asFileBtn.getAttribute("aria-checked")).toBe("true");

    await fireEvent.click(sendBtn);
    await settle();

    expect(onsend).toHaveBeenCalledTimes(1);
    expect(onsend).toHaveBeenCalledWith([file], "", false);
    expect(settings.sendImagesCompressed).toBe(false);
    expect(settings.rememberImageCompression).toBe(true);

    // Unchecking "Запомнить выбор" persists rememberImageCompression === false
    await fireEvent.click(rememberInput);
    await settle();
    expect(rememberInput.checked).toBe(false);
    expect(settings.rememberImageCompression).toBe(false);
  });

  it("rotates and flips preview live and cycles 90° -> 180° -> 270° -> 0°", async () => {
    const file = makePngFile();
    const previewCloseSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 200, height: 100, close: previewCloseSpy })),
    );
    const { onsend } = mountSendFiles([file]);
    await settle();

    // Single file should not show reorder buttons
    expect(document.querySelector('button[aria-label="Переместить влево"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Переместить вправо"]')).toBeNull();

    const rotateBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Повернуть на 90°"]')!;
    const flipBtn = document.querySelector<HTMLButtonElement>("button.flip-btn")!;
    const img = document.querySelector<HTMLImageElement>(".item img")!;

    expect(rotateBtn).toBeTruthy();
    expect(img.style.transform).toBe("");

    await fireEvent.click(rotateBtn);
    await settle();
    expect(img.style.transform).toBe("rotate(90deg)");

    await fireEvent.click(flipBtn);
    await settle();
    expect(img.style.transform).toBe("scaleX(-1) rotate(90deg)");

    await fireEvent.click(rotateBtn);
    await settle();
    expect(img.style.transform).toBe("scaleX(-1) rotate(180deg)");

    await fireEvent.click(rotateBtn);
    await settle();
    expect(img.style.transform).toBe("scaleX(-1) rotate(270deg)");

    await fireEvent.click(rotateBtn);
    await settle();
    expect(img.style.transform).toBe("scaleX(-1)");

    // Flip back and rotate once, then switch to uncompressed and submit: should re-encode rotated photo
    await fireEvent.click(flipBtn);
    await fireEvent.click(rotateBtn);
    await settle();
    expect(img.style.transform).toBe("rotate(90deg)");

    const ops: string[] = [];
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 200, height: 100, close: closeSpy })),
    );
    const fakeCtx = {
      fillStyle: "",
      fillRect: vi.fn(),
      save: vi.fn(() => ops.push("save")),
      translate: vi.fn((x: number, y: number) => ops.push(`translate(${x},${y})`)),
      scale: vi.fn((x: number, y: number) => ops.push(`scale(${x},${y})`)),
      rotate: vi.fn((rad: number) => ops.push(`rotate(${Math.round((rad * 180) / Math.PI)})`)),
      drawImage: vi.fn((_b: unknown, x: number, y: number, w: number, h: number) =>
        ops.push(`draw(${x},${y},${w},${h})`),
      ),
      restore: vi.fn(() => ops.push("restore")),
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => fakeCtx),
      convertToBlob: vi.fn(
        async ({ type }: { type?: string } = {}) =>
          new Blob(["rotated-bytes"], { type: type ?? "image/png" }),
      ),
    };
    vi.stubGlobal(
      "OffscreenCanvas",
      vi.fn(function (this: typeof fakeCanvas, w: number, h: number) {
        fakeCanvas.width = w;
        fakeCanvas.height = h;
        return fakeCanvas;
      }),
    );

    try {
      const asFileBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
        (btn) => btn.textContent?.trim() === "Без сжатия (как файл)",
      )!;
      await fireEvent.click(asFileBtn);
      await settle();

      const sendBtn = document.querySelector<HTMLButtonElement>(".actions button.primary")!;
      await fireEvent.click(sendBtn);
      await settle();

      expect(onsend).toHaveBeenCalledTimes(1);
      const [sentFiles, , sentAsPhoto] = onsend.mock.calls[0];
      expect(sentAsPhoto).toBe(false);
      expect(sentFiles[0].name).toBe("photo.png");
      expect(sentFiles[0].type).toBe("image/png");
      expect(fakeCtx.fillRect).not.toHaveBeenCalled();
      expect(fakeCanvas.width).toBe(100);
      expect(fakeCanvas.height).toBe(200);
      expect(ops).toEqual([
        "save",
        "translate(50,100)",
        "rotate(90)",
        "draw(-100,-50,200,100)",
        "restore",
      ]);
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the order when duplicate File references are removed and appended", async () => {
    const a = new File(["a"], "A.txt");
    const b = new File(["b"], "B.txt");
    const c = new File(["c"], "C.txt");
    const { view, onsend } = mountSendFiles([a, b, a]);
    await settle();
    const right = () => view.getAllByRole("button", { name: "Переместить вправо" });
    await fireEvent.click(right()[0]); // B, A1, A2
    await view.rerender({ files: [a, b, a, c] });
    await settle();
    const names = () => Array.from(view.container.querySelectorAll(".item .name"), el => el.textContent);
    expect(names()).toEqual(["B.txt", "A.txt", "A.txt", "C.txt"]);
    await view.rerender({ files: [a, b, c] });
    await settle();
    expect(names()).toEqual(["B.txt", "A.txt", "C.txt"]);
    await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
    expect(onsend.mock.calls[0][0]).toEqual([b, a, c]);
  });

  it("reorders multiple files with ←/→ and passes original index on remove", async () => {
    const f1 = new File(["1"], "one.txt", { type: "text/plain" });
    const f2 = new File(["2"], "two.txt", { type: "text/plain" });
    const f3 = new File(["3"], "three.txt", { type: "text/plain" });
    const onsend = vi.fn<(files: File[], caption: string, asPhoto: boolean) => void>();
    const onremove = vi.fn<(index: number) => void>();

    render(SendFiles, {
      props: {
        files: [f1, f2, f3],
        onsend,
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove,
        onclose: vi.fn(),
      },
    });
    await settle();

    const getNames = () =>
      [...document.querySelectorAll<HTMLElement>(".item .name")].map((el) => el.textContent);

    expect(getNames()).toEqual(["one.txt", "two.txt", "three.txt"]);

    const leftBtns = () =>
      [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Переместить влево"]')];
    const rightBtns = () =>
      [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Переместить вправо"]')];

    expect(leftBtns()[0].disabled).toBe(true);
    expect(rightBtns()[2].disabled).toBe(true);

    // Move "one.txt" right -> [two, one, three]
    await fireEvent.click(rightBtns()[0]);
    await settle();
    expect(getNames()).toEqual(["two.txt", "one.txt", "three.txt"]);

    // Move "three.txt" left -> [two, three, one]
    await fireEvent.click(leftBtns()[2]);
    await settle();
    expect(getNames()).toEqual(["two.txt", "three.txt", "one.txt"]);

    // Removing first displayed item ("two.txt") should report original index 1
    const removeBtns = [...document.querySelectorAll<HTMLButtonElement>('button[aria-label="Убрать"]')];
    await fireEvent.click(removeBtns[0]);
    expect(onremove).toHaveBeenCalledWith(1);

    // Submitting sends files in the reordered sequence
    await fireEvent.click(document.querySelector<HTMLButtonElement>(".actions button.primary")!);
    await settle();
    expect(onsend).toHaveBeenCalledWith([f2, f3, f1], "", false);
  });

  it("caps concurrent heavy jobs at <= 2 and skips a preview when resizeWidth fails", async () => {
    vi.useFakeTimers();
    const closeSpy = vi.fn();
    let inFlight = 0;
    let peakInFlight = 0;
    let firstPreviewRejected = false;
    const pending: Array<() => void> = [];

    const stubOffscreenCanvas = () => {
      const fakeCtx = {
        fillStyle: "",
        fillRect: vi.fn(),
        save: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        rotate: vi.fn(),
        drawImage: vi.fn(),
        restore: vi.fn(),
      };
      const fakeCanvas = {
        width: 0,
        height: 0,
        getContext: vi.fn(() => fakeCtx),
        convertToBlob: vi.fn(async () => new Blob(["encoded"], { type: "image/jpeg" })),
      };
      vi.stubGlobal(
        "OffscreenCanvas",
        vi.fn(function (this: typeof fakeCanvas, w: number, h: number) {
          fakeCanvas.width = w;
          fakeCanvas.height = h;
          return fakeCanvas;
        }),
      );
    };

    stubOffscreenCanvas();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn((_source: unknown, options?: { resizeWidth?: number }) => {
        if (options?.resizeWidth === 128 && !firstPreviewRejected) {
          firstPreviewRejected = true;
          return Promise.reject(new Error("options not supported"));
        }
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        return new Promise<{ width: number; height: number; close: () => void }>((resolve) => {
          pending.push(() => {
            inFlight -= 1;
            resolve({ width: 128, height: 96, close: closeSpy });
          });
        });
      }),
    );

    try {
      const batch = Array.from({ length: 6 }, (_, i) =>
        new File([`img-${i}`], `photo-${i}.png`, { type: "image/png" }),
      );
      mountSendFiles(batch);
      await Promise.resolve();
      await Promise.resolve();

      // The failed resize job exits without opening a full-resolution fallback.
      expect(pending.length).toBeLessThanOrEqual(2);
      expect(peakInFlight).toBeLessThanOrEqual(2);

      // Trigger the 120ms estimator debounce while previews are still queued.
      await vi.advanceTimersByTimeAsync(130);
      expect(pending.length).toBeLessThanOrEqual(2);
      expect(peakInFlight).toBeLessThanOrEqual(2);

      // Drain all queued preview + estimator jobs.
      const flushMicrotasks = async (steps = 20) => {
        for (let m = 0; m < steps; m += 1) await Promise.resolve();
      };
      await flushMicrotasks();
      while (pending.length > 0) {
        const batchResolvers = pending.splice(0, pending.length);
        for (const done of batchResolvers) done();
        await flushMicrotasks();
      }
      await settle();

      expect(peakInFlight).toBe(2);
      expect(firstPreviewRejected).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(11);
      expect(document.querySelector(".compression-badge")?.textContent).not.toContain("…");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("reuses estimator reencode output on submit() with 0 duplicate reencodeImageFile calls", async () => {
    vi.useFakeTimers();
    const reencodeSpy = vi.spyOn(jpegQuality, "reencodeImageFile");
    const closeSpy = vi.fn();

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 200, height: 100, close: closeSpy })),
    );
    const fakeCtx = {
      fillStyle: "",
      fillRect: vi.fn(),
      save: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      rotate: vi.fn(),
      drawImage: vi.fn(),
      restore: vi.fn(),
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => fakeCtx),
      convertToBlob: vi.fn(async () => new Blob(["cached-jpeg"], { type: "image/jpeg" })),
    };
    vi.stubGlobal(
      "OffscreenCanvas",
      vi.fn(function (this: typeof fakeCanvas, w: number, h: number) {
        fakeCanvas.width = w;
        fakeCanvas.height = h;
        return fakeCanvas;
      }),
    );

    try {
      const f1 = new File(["one"], "first.png", { type: "image/png" });
      const f2 = new File(["two"], "second.png", { type: "image/png" });
      const { onsend } = mountSendFiles([f1, f2]);

      await vi.advanceTimersByTimeAsync(150);
      await settle();

      expect(reencodeSpy).toHaveBeenCalledTimes(2);
      expect(document.querySelector(".compression-badge")?.textContent).not.toContain("…");

      reencodeSpy.mockClear();

      const sendBtn = document.querySelector<HTMLButtonElement>(".actions button.primary")!;
      await fireEvent.click(sendBtn);
      await settle();

      expect(reencodeSpy).toHaveBeenCalledTimes(0);
      expect(onsend).toHaveBeenCalledTimes(1);
      const [sentFiles, , sentAsPhoto] = onsend.mock.calls[0];
      expect(sentAsPhoto).toBe(true);
      expect(sentFiles.map((f) => f.name)).toEqual(["first.jpg", "second.jpg"]);
      expect(sentFiles.every((f) => f.type === "image/jpeg")).toBe(true);
    } finally {
      reencodeSpy.mockRestore();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("cancels stale queued estimator work cleanly on jpegQuality change and on unmount", async () => {
    vi.useFakeTimers();
    const callsByQuality = new Map<number, number>();
    const pendingJobs: Array<{ quality: number; resolve: () => void }> = [];

    const reencodeSpy = vi
      .spyOn(jpegQuality, "reencodeImageFile")
      .mockImplementation((file, opts) => {
        const q = opts.quality;
        callsByQuality.set(q, (callsByQuality.get(q) ?? 0) + 1);
        return new Promise((resolve) => {
          pendingJobs.push({
            quality: q,
            resolve: () =>
              resolve({
                file: new File(["ok"], file.name.replace(/\.png$/, ".jpg"), { type: "image/jpeg" }),
                originalBytes: file.size,
                compressedBytes: 2,
                width: 100,
                height: 100,
              }),
          });
        });
      });

    try {
      const batch = Array.from({ length: 6 }, (_, i) =>
        new File([`img-${i}`], `photo-${i}.png`, { type: "image/png" }),
      );
      const { view } = mountSendFiles(batch);

      // Start estimator at default quality (88): 2 active, 4 queued.
      await vi.advanceTimersByTimeAsync(130);
      await Promise.resolve();
      await Promise.resolve();
      expect(callsByQuality.get(88)).toBe(2);
      expect(pendingJobs.length).toBe(2);

      // Change jpegQuality to 60%: the 4 queued quality=88 jobs must cancel immediately.
      const chip60 = [...document.querySelectorAll<HTMLButtonElement>(".quality-chips button.chip")].find(
        (c) => c.textContent?.trim() === "60%",
      )!;
      await fireEvent.click(chip60);
      await settle();

      // Finish the 2 in-flight quality=88 jobs; no additional quality=88 jobs may start.
      while (pendingJobs.length > 0 && pendingJobs[0].quality === 88) {
        pendingJobs.shift()!.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      expect(callsByQuality.get(88)).toBe(2);

      // Advance timer so quality=60 estimator runs (2 active, 4 queued).
      await vi.advanceTimersByTimeAsync(130);
      await Promise.resolve();
      await Promise.resolve();
      expect(callsByQuality.get(60)).toBe(2);

      // Unmount while 4 quality=60 jobs are still queued; releasing in-flight must not start them.
      view.unmount();
      while (pendingJobs.length > 0) {
        pendingJobs.shift()!.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(callsByQuality.get(60)).toBe(2);
    } finally {
      reencodeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ignores stale reencode completion after file removal and re-add without clearing newer job", async () => {
    vi.useFakeTimers();
    const pending: Array<{ resolve: (res: jpegQuality.ReencodeResult) => void }> = [];
    const reencodeSpy = vi
      .spyOn(jpegQuality, "reencodeImageFile")
      .mockImplementation(() => {
        return new Promise<jpegQuality.ReencodeResult>((resolve) => {
          pending.push({ resolve });
        });
      });

    try {
      const file = makePngFile();
      const onsend = vi.fn<(files: File[], caption: string, asPhoto: boolean) => void>();
      const baseProps = {
        onsend,
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose: vi.fn(),
      };
      const view = render(SendFiles, { props: { ...baseProps, files: [file] } });

      // Trigger first estimator reencode for `file`.
      await vi.advanceTimersByTimeAsync(130);
      await Promise.resolve();
      await Promise.resolve();
      expect(reencodeSpy).toHaveBeenCalledTimes(1);
      expect(pending.length).toBe(1);

      // Remove `file` (triggers clearFileCache) and re-add the exact same `File` instance.
      await view.rerender({ ...baseProps, files: [] });
      await settle();
      await view.rerender({ ...baseProps, files: [file] });
      await settle();

      // Trigger the newer estimator reencode for the re-added `file`.
      await vi.advanceTimersByTimeAsync(130);
      await Promise.resolve();
      await Promise.resolve();
      expect(reencodeSpy).toHaveBeenCalledTimes(2);
      expect(pending.length).toBe(2);

      // Resolve the stale first job BEFORE the newer second job finishes.
      const staleFile = new File(["stale"], "stale.jpg", { type: "image/jpeg" });
      pending[0].resolve({
        file: staleFile,
        originalBytes: file.size,
        compressedBytes: 999,
        width: 100,
        height: 100,
      });
      await settle();

      // Clicking Send while the second job is still in-flight must reuse that in-flight
      // job (0 extra reencodeImageFile calls), proving the stale `.finally()` did not clear it
      // and the stale `.then()` did not pollute reencodeCache with `staleFile`.
      const sendBtn = document.querySelector<HTMLButtonElement>(".actions button.primary")!;
      await fireEvent.click(sendBtn);
      await Promise.resolve();
      await Promise.resolve();
      expect(reencodeSpy).toHaveBeenCalledTimes(2);
      expect(onsend).not.toHaveBeenCalled();

      // Resolve the newer second job -> submit sends `freshFile`, never `staleFile`.
      const freshFile = new File(["fresh"], "fresh.jpg", { type: "image/jpeg" });
      pending[1].resolve({
        file: freshFile,
        originalBytes: file.size,
        compressedBytes: 123,
        width: 100,
        height: 100,
      });
      await settle();

      expect(reencodeSpy).toHaveBeenCalledTimes(2);
      expect(onsend).toHaveBeenCalledTimes(1);
      const [sentFiles] = onsend.mock.calls[0];
      expect(sentFiles).toEqual([freshFile]);
    } finally {
      reencodeSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    { sizes: [8, 8, 8], missing: [] },
    { sizes: [10, 10, 10], missing: [0] },
    { sizes: [10, 25, 10], missing: [1] },
  ])("caps active JPEGs at 24 MiB and reuses measured sizes after reordering $sizes MiB", async ({ sizes, missing }) => {
    vi.useFakeTimers();
    const files = sizes.map((_, i) => new File(["png"], `${i}.png`, { type: "image/png" }));
    const spy = vi.spyOn(jpegQuality, "reencodeImageFile").mockImplementation(async (file) => {
      const index = files.indexOf(file);
      return {
        file: new File(["jpeg"], `${index}.jpg`, { type: "image/jpeg" }),
        originalBytes: file.size,
        compressedBytes: sizes[index] * 1024 * 1024,
        width: 100,
        height: 100,
      };
    });
    try {
      const { view, onsend } = mountSendFiles(files);
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(spy).toHaveBeenCalledTimes(3);
      const total = sizes.reduce((sum, n) => sum + n, 0);
      expect(view.container.querySelector(".compression-badge")?.textContent).toContain(`${total}.0 МБ`);

      await fireEvent.click(view.getAllByRole("button", { name: "Переместить вправо" })[0]);
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(spy).toHaveBeenCalledTimes(3);
      await fireEvent.click(view.container.querySelector<HTMLButtonElement>(".actions button.primary")!);
      await settle();
      expect(spy.mock.calls.slice(3).map(([file]) => files.indexOf(file))).toEqual(missing);
      expect(onsend.mock.calls[0][0].map((file) => file.name)).toEqual(["1.jpg", "0.jpg", "2.jpg"]);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("evicts oldest non-current cached variants beyond 24 MiB while preserving active variants", async () => {
    vi.useFakeTimers();
    const calls: Array<{ name: string; quality: number }> = [];
    const TEN_MIB = 10 * 1024 * 1024;
    const reencodeSpy = vi
      .spyOn(jpegQuality, "reencodeImageFile")
      .mockImplementation(async (file, opts) => {
        calls.push({ name: file.name, quality: opts.quality });
        return {
          file: new File([`${file.name}-q${opts.quality}`], file.name.replace(/\.png$/, ".jpg"), {
            type: "image/jpeg",
          }),
          originalBytes: file.size,
          compressedBytes: TEN_MIB,
          width: 100,
          height: 100,
        };
      });

    try {
      const f1 = new File(["one"], "one.png", { type: "image/png" });
      const f2 = new File(["two"], "two.png", { type: "image/png" });
      const { onsend } = mountSendFiles([f1, f2]);

      // Populate quality=88 cache for both files (20 MiB total <= 24 MiB).
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(calls).toEqual([
        { name: "one.png", quality: 88 },
        { name: "two.png", quality: 88 },
      ]);

      // Switch to quality=60 (adds 20 MiB -> exceeds 24 MiB, so quality=88 variants are evicted
      // while quality=60 active variants remain cached).
      const chip60 = [...document.querySelectorAll<HTMLButtonElement>(".quality-chips button.chip")].find(
        (c) => c.textContent?.trim() === "60%",
      )!;
      await fireEvent.click(chip60);
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(calls).toHaveLength(4);

      // Switching again leaves just the current output files and the older sizes.
      const chip80 = [...document.querySelectorAll<HTMLButtonElement>(".quality-chips button.chip")].find(
        (c) => c.textContent?.trim() === "80%",
      )!;
      await fireEvent.click(chip80);
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(calls).toHaveLength(6);

      // Active quality=80 variants must still be preserved for submit() with 0 extra reencodes.
      const beforeSubmitCalls = calls.length;
      const sendBtn = document.querySelector<HTMLButtonElement>(".actions button.primary")!;
      await fireEvent.click(sendBtn);
      await settle();
      expect(calls).toHaveLength(beforeSubmitCalls);
      expect(onsend).toHaveBeenCalledTimes(1);

      // An old size is enough for the estimate. Only a real submission needs the files.
      await fireEvent.click(chip60);
      await vi.advanceTimersByTimeAsync(130);
      await settle();
      expect(calls).toHaveLength(beforeSubmitCalls);
      await fireEvent.click(sendBtn);
      await settle();
      expect(calls.slice(beforeSubmitCalls)).toEqual([
        { name: "one.png", quality: 60 },
        { name: "two.png", quality: 60 },
      ]);
      expect(onsend).toHaveBeenCalledTimes(2);
    } finally {
      reencodeSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("reencodeImageFile rotation and flip transform order", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("swaps dimensions on 90/270 and applies scaleX(-1) before rotate(deg) in canvas CTM", async () => {
    const ops: string[] = [];
    const closeSpy = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 400, height: 200, close: closeSpy })),
    );
    const fakeCtx = {
      fillStyle: "",
      fillRect: vi.fn(),
      save: vi.fn(() => ops.push("save")),
      translate: vi.fn((x: number, y: number) => ops.push(`translate(${x},${y})`)),
      scale: vi.fn((x: number, y: number) => ops.push(`scale(${x},${y})`)),
      rotate: vi.fn((rad: number) => ops.push(`rotate(${Math.round((rad * 180) / Math.PI)})`)),
      drawImage: vi.fn((_b: unknown, x: number, y: number, w: number, h: number) =>
        ops.push(`draw(${x},${y},${w},${h})`),
      ),
      restore: vi.fn(() => ops.push("restore")),
    };
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => fakeCtx),
      convertToBlob: vi.fn(async () => new Blob(["ok"], { type: "image/jpeg" })),
    };
    vi.stubGlobal(
      "OffscreenCanvas",
      vi.fn(function (this: typeof fakeCanvas, w: number, h: number) {
        fakeCanvas.width = w;
        fakeCanvas.height = h;
        return fakeCanvas;
      }),
    );

    const file = new File(["img"], "shot.png", { type: "image/png" });
    const res = await reencodeImageFile(file, {
      quality: 85,
      flipHorizontal: true,
      rotateDeg: 90,
    });

    expect(res.width).toBe(200);
    expect(res.height).toBe(400);
    expect(ops).toEqual([
      "save",
      "translate(100,200)",
      "scale(-1,1)",
      "rotate(90)",
      "draw(-200,-100,400,200)",
      "restore",
    ]);

    ops.length = 0;
    const res180 = await reencodeImageFile(file, {
      quality: 85,
      flipHorizontal: false,
      rotateDeg: 180,
    });
    expect(res180.width).toBe(400);
    expect(res180.height).toBe(200);
    expect(ops).toEqual([
      "save",
      "translate(200,100)",
      "rotate(180)",
      "draw(-200,-100,400,200)",
      "restore",
    ]);
  });

  it("Escape peels open compression settings and returns focus to summary before closing SendFiles", async () => {
    const onclose = vi.fn();
    render(SendFiles, {
      props: {
        files: [makePngFile()],
        onsend: vi.fn(),
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose,
      },
    });
    await settle();

    const details = document.querySelector<HTMLDetailsElement>("details.compression-details")!;
    const summary = details.querySelector<HTMLElement>("summary")!;
    const slider = details.querySelector<HTMLInputElement>("input.quality-slider")!;
    details.open = true;
    slider.focus();
    expect(document.activeElement).toBe(slider);

    await fireEvent.keyDown(slider, { key: "Escape" });
    await settle();
    expect(details.open).toBe(false);
    expect(onclose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(summary);

    await fireEvent.keyDown(summary, { key: "Escape" });
    await settle();
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
