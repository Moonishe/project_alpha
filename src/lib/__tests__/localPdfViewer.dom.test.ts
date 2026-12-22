import { fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tick } from "svelte";
import {
  clampPdfPage,
  clampPdfZoom,
  createLocalPdfObjectUrl,
  inspectLocalPdfBytes,
  inspectLocalPdfBytesAsync,
  revokeLocalPdfObjectUrl,
  validateLocalPdfSource,
} from "../pdfLocal";
import LocalPdfViewerModal from "../LocalPdfViewerModal.svelte";

const encoder = new TextEncoder();

const SAMPLE_MULTI_PAGE_PDF = encoder.encode(
  [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj",
    "4 0 obj << /Length 44 >> stream",
    "BT /F1 12 Tf 40 700 Td (First page hello) Tj ET",
    "endstream endobj",
    "5 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >> endobj",
    "6 0 obj << /Length 48 >> stream",
    "BT /F1 12 Tf 40 700 Td [(Second ) -10 (page \\(ok\\))] TJ ET",
    "endstream endobj",
    "7 0 obj << /Title (Roadmap \\(Draft\\)) /Author (Oxigram) >> endobj",
    "trailer << /Root 1 0 R /Info 7 0 R >>",
    "%%EOF",
  ].join("\n"),
);

let createdUrls: string[] = [];
let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let stderrWriteSpy: ReturnType<typeof vi.spyOn>;
let originalPdfViewerEnabled: PropertyDescriptor | undefined;

function isHappyDomDisabledBlobIframeStderr(chunk: unknown): boolean {
  const text = typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : "";
  return (
    text.includes("DOMException [NotSupportedError]") &&
    text.includes('Failed to load iframe page "blob:') &&
    text.includes("Iframe page loading is disabled.")
  );
}

beforeEach(() => {
  createdUrls = [];
  let seq = 0;
  originalPdfViewerEnabled = Object.getOwnPropertyDescriptor(Navigator.prototype, "pdfViewerEnabled") ??
    Object.getOwnPropertyDescriptor(navigator, "pdfViewerEnabled");
  Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: true });
  createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:local-test/${++seq}`;
    createdUrls.push(url);
    return url;
  });
  revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  stderrWriteSpy = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    if (isHappyDomDisabledBlobIframeStderr(chunk)) {
      const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      done?.(null);
      return true;
    }
    if (typeof encodingOrCb === "function") return originalStderrWrite(chunk, encodingOrCb);
    return originalStderrWrite(chunk, encodingOrCb, cb);
  }) as typeof process.stderr.write);
});

afterEach(() => {
  if (originalPdfViewerEnabled) {
    Object.defineProperty(navigator, "pdfViewerEnabled", originalPdfViewerEnabled);
  } else {
    Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, "pdfViewerEnabled");
  }
  stderrWriteSpy.mockRestore();
  createObjectUrlSpy.mockRestore();
  revokeObjectUrlSpy.mockRestore();
  fetchSpy.mockRestore();
});

describe("pdfLocal helpers", () => {
  it("inspects a valid multi-page PDF with metadata and extracted text", () => {
    const result = inspectLocalPdfBytes(SAMPLE_MULTI_PAGE_PDF);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.version).toBe("1.4");
    expect(result.pageCount).toBe(2);
    expect(result.title).toBe("Roadmap (Draft)");
    expect(result.author).toBe("Oxigram");
    expect(result.pages).toEqual(["First page hello", "Second page (ok)"]);
    expect(result.truncated).toBe(false);
  });

  it("rejects empty, non-PDF, and malformed header buffers", () => {
    expect(inspectLocalPdfBytes(new Uint8Array()).ok).toBe(false);
    expect(inspectLocalPdfBytes(encoder.encode("not a pdf document at all")).ok).toBe(false);
    expect(inspectLocalPdfBytes(encoder.encode("%PDF-invalid")).ok).toBe(false);
    expect(() => createLocalPdfObjectUrl(encoder.encode("plain text"))).toThrow();
  });

  it("allows only local blob: URLs and blocks external/traversal/data sources", () => {
    expect(validateLocalPdfSource("blob:http://localhost/1234")).toEqual({ ok: true, url: "blob:http://localhost/1234" });
    for (const bad of [
      "",
      "https://evil.example/doc.pdf",
      "http://evil.example/doc.pdf",
      "//cdn.example/doc.pdf",
      "data:application/pdf;base64,JVBERi0=",
      "file:///C:/secret.pdf",
      "blob:http://localhost/../secret.pdf",
      "blob:javascript:alert(1)",
    ]) {
      expect(validateLocalPdfSource(bad).ok).toBe(false);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("clamps zoom to 50..200 and pages to 1..pageCount", () => {
    expect(clampPdfZoom(10)).toBe(50);
    expect(clampPdfZoom(125)).toBe(125);
    expect(clampPdfZoom(500)).toBe(200);
    expect(clampPdfZoom(Number.NaN)).toBe(100);
    expect(clampPdfPage(0, 5)).toBe(1);
    expect(clampPdfPage(3, 5)).toBe(3);
    expect(clampPdfPage(99, 5)).toBe(5);
  });

  it("creates and revokes only blob: object URLs", () => {
    const url = createLocalPdfObjectUrl(SAMPLE_MULTI_PAGE_PDF);
    expect(url).toMatch(/^blob:/);
    revokeLocalPdfObjectUrl("https://evil.example/a.pdf");
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
    revokeLocalPdfObjectUrl(url);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(url);
  });
});

describe("LocalPdfViewerModal", () => {
  it("associates PDF mode tabs with their panel and skips unavailable tabs by keyboard", async () => {
    Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: false });
    const view = render(LocalPdfViewerModal, {
      props: { bytes: SAMPLE_MULTI_PAGE_PDF, fileName: "keyboard.pdf", onclose: vi.fn() },
    });
    await tick();

    const tablist = view.getByRole("tablist", { name: "Режим просмотра PDF" });
    const tabs = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const panel = document.body.querySelector<HTMLElement>('[role="tabpanel"]')!;
    expect(tabs.map((tab) => tab.id)).toEqual(["local-pdf-text-tab"]);
    expect(tabs.every((tab) => tab.getAttribute("aria-controls") === panel.id)).toBe(true);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0]);
    expect(panel.getAttribute("aria-labelledby")).toBe(tabs[0].id);

    tabs[0].focus();
    await fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    await fireEvent.keyDown(tabs[0], { key: "Home" });
    expect(document.activeElement).toBe(tabs[0]);

    view.unmount();
  });

  it("renders a valid multi-page PDF with navigation, zoom, text view, save callback, and blob cleanup", async () => {
    const onclose = vi.fn();
    const onsavecopy = vi.fn();
    const setAttrSpy = vi.spyOn(HTMLIFrameElement.prototype, "setAttribute");
    let iframeSeen: HTMLIFrameElement | null = null;
    try {
      const view = render(LocalPdfViewerModal, {
        props: { bytes: SAMPLE_MULTI_PAGE_PDF, fileName: "roadmap.pdf", onclose, onsavecopy },
      });
      await tick();

      const dialog = view.getByRole("dialog");
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.textContent).toContain("roadmap.pdf");
      expect(dialog.textContent).toContain("v1.4");
      expect(dialog.textContent).toContain("2 стр.");
      expect(dialog.textContent).toContain("Roadmap (Draft)");

      // In Chromium/WebView2 with pdfViewerEnabled=true, iframe is mounted without sandbox.
      // happy-dom disables iframe page loading and triggers onerror, exercising our text fallback too.
      const srcCalls = setAttrSpy.mock.calls.filter(([name]) => name === "src");
      const sandboxCalls = setAttrSpy.mock.calls.filter(([name]) => name === "sandbox");
      expect(sandboxCalls).toHaveLength(0);
      expect(srcCalls.some(([, val]) => val === `${createdUrls[0]}#page=1&zoom=100`)).toBe(true);

      iframeSeen = document.body.querySelector("iframe");
      await fireEvent.click(view.getByRole("button", { name: "Следующая страница" }));
      if (iframeSeen?.isConnected) {
        expect(iframeSeen.getAttribute("src")).toBe(`${createdUrls[0]}#page=2&zoom=100`);
      }

      await fireEvent.click(view.getByRole("button", { name: "Увеличить масштаб" }));
      expect(view.getByRole("button", { name: "Сбросить масштаб к 100%" }).textContent?.trim()).toBe("125%");

      const pageInput = view.getByRole("spinbutton", { name: "Номер страницы" }) as HTMLInputElement;
      await fireEvent.change(pageInput, { target: { value: "99" } });
      expect(pageInput.value).toBe("2");

      await fireEvent.click(view.getByRole("tab", { name: "Текст" }));
      expect(document.body.querySelector(".pdf-text-content")?.textContent).toBe("Second page (ok)");

      await fireEvent.click(view.getByRole("button", { name: "Предыдущая страница" }));
      expect(document.body.querySelector(".pdf-text-content")?.textContent).toBe("First page hello");

      await fireEvent.click(view.getByRole("button", { name: "Сохранить копию" }));
      expect(onsavecopy).toHaveBeenCalledWith(SAMPLE_MULTI_PAGE_PDF, "roadmap.pdf");

      expect(fetchSpy).not.toHaveBeenCalled();

      view.unmount();
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith(createdUrls[0]);
    } finally {
      setAttrSpy.mockRestore();
    }
  });

  it("rejects external https:// PDF URLs without rendering an iframe or calling fetch", async () => {
    const view = render(LocalPdfViewerModal, {
      props: { blobUrl: "https://evil.example/leak.pdf", fileName: "leak.pdf", onclose: vi.fn() },
    });
    await tick();

    expect(view.container.querySelector("iframe")).toBeNull();
    expect(view.getByRole("alert").textContent).toContain("заблокированы");
    expect(fetchSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it("shows an error for malformed PDF bytes and does not create an object URL", async () => {
    const view = render(LocalPdfViewerModal, {
      props: { bytes: encoder.encode("not a pdf"), fileName: "broken.pdf", onclose: vi.fn() },
    });
    await tick();

    expect(view.container.querySelector("iframe")).toBeNull();
    expect(view.getByRole("alert").textContent).toContain("%PDF-");
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
    view.unmount();
  });

  it("closes on Escape unless another overlay sits above it", async () => {
    const onclose = vi.fn();
    const view = render(LocalPdfViewerModal, {
      props: { bytes: SAMPLE_MULTI_PAGE_PDF, fileName: "esc.pdf", onclose },
    });
    await tick();

    const menu = document.createElement("div");
    menu.className = "menu";
    menu.setAttribute("role", "menu");
    document.body.append(menu);
    try {
      await fireEvent.keyDown(window, { key: "Escape" });
      expect(onclose).not.toHaveBeenCalled();
    } finally {
      menu.remove();
    }

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("extracts text from FlateDecode compressed streams and counts 1/10-page PDFs", async () => {
    const rawStream = encoder.encode("BT /F1 12 Tf 40 700 Td (Compressed FlateDecode text) Tj ET");
    if (typeof CompressionStream !== "undefined") {
      const cs = new CompressionStream("deflate");
      const writer = cs.writable.getWriter();
      const writeDone = writer.write(rawStream).then(() => writer.close());
      const reader = cs.readable.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      await writeDone;
      const compressed = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        compressed.set(c, off);
        off += c.byteLength;
      }
      const prefix = encoder.encode(
        "%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n4 0 obj << /Filter /FlateDecode /Length " +
          compressed.byteLength +
          " >> stream\n",
      );
      const suffix = encoder.encode("\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF");
      const pdf = new Uint8Array(prefix.byteLength + compressed.byteLength + suffix.byteLength);
      pdf.set(prefix, 0);
      pdf.set(compressed, prefix.byteLength);
      pdf.set(suffix, prefix.byteLength + compressed.byteLength);

      const parsed = await inspectLocalPdfBytesAsync(pdf);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.pageCount).toBe(1);
        expect(parsed.pages[0]).toContain("Compressed FlateDecode text");
      }
    }

    const tenPagePdf = encoder.encode(
      [
        "%PDF-1.4",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Count 10 >> endobj",
        ...Array.from({ length: 10 }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj`),
        "%%EOF",
      ].join("\n"),
    );
    const tenParsed = inspectLocalPdfBytes(tenPagePdf);
    expect(tenParsed.ok).toBe(true);
    if (tenParsed.ok) {
      expect(tenParsed.pageCount).toBe(10);
      expect(tenParsed.pages).toHaveLength(10);
      expect(tenParsed.pages[0]).toBe("");
    }
  });

  it("portals to document.body, falls back to text when pdfViewerEnabled is false, traps Tab, and restores focus", async () => {
    Object.defineProperty(navigator, "pdfViewerEnabled", { configurable: true, value: false });
    const invoker = document.createElement("button");
    invoker.textContent = "Open PDF";
    document.body.append(invoker);
    invoker.focus();

    const scanPdf = encoder.encode(
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF",
    );
    const view = render(LocalPdfViewerModal, {
      props: { bytes: scanPdf, fileName: "scan.pdf", onclose: vi.fn() },
    });
    await tick();

    const backdrop = document.body.querySelector<HTMLElement>(".local-pdf-backdrop")!;
    expect(backdrop).toBeTruthy();
    expect(backdrop.parentElement).toBe(document.body);
    expect(document.body.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("Встроенный просмотр PDF недоступен");
    expect(document.body.textContent).toContain("нет извлекаемого текстового слоя");

    const modal = view.getByRole("dialog");
    expect(modal.contains(document.activeElement)).toBe(true);

    const buttons = [...modal.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const lastBtn = buttons[buttons.length - 1];
    lastBtn.focus();
    await fireEvent.keyDown(window, { key: "Tab" });
    expect(modal.contains(document.activeElement)).toBe(true);

    view.unmount();
    expect(document.activeElement).toBe(invoker);
    invoker.remove();
  });
});
