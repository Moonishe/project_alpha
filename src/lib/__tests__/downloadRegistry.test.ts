import { describe, expect, it, vi } from "vitest";
import { createDownloadRegistry } from "../downloadRegistry.svelte";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createDownloadRegistry", () => {
  it("deduplicates two consumers on the same file and aborts only after the last cancels", async () => {
    const registry = createDownloadRegistry();
    const gate = deferred<string>();
    const onCancel = vi.fn();
    let capturedSignal!: AbortSignal;
    const runner = vi.fn(({ signal }) => {
      capturedSignal = signal;
      return gate.promise;
    });

    const first = registry.startDownload({
      slot: "42",
      fileKey: "doc-100",
      fileName: "report.pdf",
      consumerId: "chat-pane",
      totalBytes: 1000,
      runner,
      onCancel,
    });
    const second = registry.startDownload({
      slot: "42",
      fileKey: "doc-100",
      fileName: "report.pdf",
      consumerId: "viewer-modal",
      totalBytes: 1000,
      runner,
      onCancel,
    });

    expect(second.id).toBe(first.id);
    expect(second.consumers.size).toBe(2);
    expect(runner).toHaveBeenCalledTimes(1);

    // Cancelling the first consumer keeps the shared download active.
    expect(registry.cancelConsumer("42", "doc-100", "chat-pane")).toBe(true);
    expect(registry.activeItems("42")).toHaveLength(1);
    expect(registry.activeItems("42")[0].consumers.size).toBe(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(capturedSignal.aborted).toBe(false);

    // Cancelling an unknown consumer is a no-op.
    expect(registry.cancelConsumer("42", "doc-100", "stranger")).toBe(false);
    expect(registry.activeItems("42")).toHaveLength(1);

    // Cancelling the last consumer aborts and marks the transfer cancelled.
    expect(registry.cancelConsumer("42", "doc-100", "viewer-modal")).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(capturedSignal.aborted).toBe(true);
    expect(registry.activeItems("42")).toHaveLength(0);
    expect(registry.failedItems("42")).toHaveLength(1);
    expect(registry.failedItems("42")[0].status).toBe("cancelled");

    // Late resolution from the cancelled run must not resurrect or complete it.
    gate.resolve("C:/downloads/report.pdf");
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.completedItems("42")).toHaveLength(0);
    expect(registry.failedItems("42")[0].status).toBe("cancelled");
  });

  it("tracks clamped progress updates and ignores updates after completion", () => {
    const registry = createDownloadRegistry();
    const item = registry.startDownload({
      slot: "42",
      fileKey: "vid-1",
      fileName: "clip.mp4",
      consumerId: "player",
      totalBytes: 200,
    });

    registry.updateProgress("42", item.id, 50);
    expect(registry.activeItems("42")[0]).toMatchObject({ loadedBytes: 50, progress: 25 });

    registry.updateProgress("42", item.id, 999);
    expect(registry.activeItems("42")[0]).toMatchObject({ loadedBytes: 999, progress: 100 });

    registry.markCompleted("42", item.id, "C:/downloads/clip.mp4");
    expect(registry.completedItems("42")[0]).toMatchObject({
      status: "completed",
      progress: 100,
      localPath: "C:/downloads/clip.mp4",
    });

    registry.updateProgress("42", item.id, 10);
    expect(registry.completedItems("42")[0].progress).toBe(100);
  });

  it("transitions failed download through retry to completion with a fresh AbortSignal", async () => {
    const registry = createDownloadRegistry();
    let attempt = 0;
    const signals: AbortSignal[] = [];
    const runner = vi.fn(async ({ signal, reportProgress }) => {
      signals.push(signal);
      attempt += 1;
      if (attempt === 1) throw new Error("network dropped");
      reportProgress(100, 100);
      return "C:/downloads/archive.zip";
    });

    const item = registry.startDownload({
      slot: "42",
      fileKey: "zip-1",
      fileName: "archive.zip",
      consumerId: "chat",
      totalBytes: 100,
      runner,
    });

    await vi.waitFor(() => expect(registry.failedItems("42")).toHaveLength(1));
    expect(registry.failedItems("42")[0]).toMatchObject({
      id: item.id,
      status: "failed",
      error: "network dropped",
    });

    registry.retryDownload("42", item.id);
    await vi.waitFor(() => expect(registry.completedItems("42")).toHaveLength(1));
    expect(signals).toHaveLength(2);
    expect(signals[1]).not.toBe(signals[0]);
    expect(registry.completedItems("42")[0]).toMatchObject({
      id: item.id,
      status: "completed",
      progress: 100,
      localPath: "C:/downloads/archive.zip",
    });
  });

  it("removes finished records without deleting files and refuses to remove active transfers", () => {
    const registry = createDownloadRegistry();
    const active = registry.startDownload({
      slot: "42",
      fileKey: "a",
      fileName: "a.bin",
      consumerId: "c1",
    });
    expect(registry.removeRecord("42", active.id)).toBe(false);
    expect(registry.activeItems("42")).toHaveLength(1);

    registry.markCompleted("42", active.id, "C:/downloads/a.bin");
    expect(registry.removeRecord("42", active.id)).toBe(true);
    expect(registry.itemsForSlot("42")).toHaveLength(0);
  });

  it("enforces strict slot isolation and rejects invalid slot IDs", () => {
    const registry = createDownloadRegistry();
    const a = registry.startDownload({ slot: "42", fileKey: "same", fileName: "a.pdf", consumerId: "u1" });
    const b = registry.startDownload({ slot: "777", fileKey: "same", fileName: "b.pdf", consumerId: "u2" });

    expect(a.id).not.toBe(b.id);
    expect(registry.activeItems("42").map((x) => x.fileName)).toEqual(["a.pdf"]);
    expect(registry.activeItems("777").map((x) => x.fileName)).toEqual(["b.pdf"]);

    registry.clearSlot("42");
    expect(registry.itemsForSlot("42")).toHaveLength(0);
    expect(registry.activeItems("777").map((x) => x.fileName)).toEqual(["b.pdf"]);

    for (const bad of ["", "../etc", "42/7", "42\\7"]) {
      expect(() =>
        registry.startDownload({ slot: bad, fileKey: "x", fileName: "x.bin", consumerId: "c" }),
      ).toThrow();
      expect(registry.itemsForSlot(bad)).toEqual([]);
      expect(registry.removeRecord(bad, b.id)).toBe(false);
    }
  });

  it("bounds terminal history per slot while keeping active downloads", () => {
    const registry = createDownloadRegistry();
    const oldest = registry.startDownload({
      slot: "42",
      fileKey: "finished-0",
      fileName: "finished-0.bin",
      consumerId: "chat",
    });
    registry.markCompleted("42", oldest.id);
    const active = registry.startDownload({
      slot: "42",
      fileKey: "active",
      fileName: "active.bin",
      consumerId: "chat",
    });

    for (let index = 1; index <= 205; index += 1) {
      const item = registry.startDownload({
        slot: "42",
        fileKey: `finished-${index}`,
        fileName: `finished-${index}.bin`,
        consumerId: "chat",
      });
      registry.markCompleted("42", item.id);
    }

    expect(registry.completedItems("42")).toHaveLength(200);
    expect(registry.activeItems("42").map((item) => item.id)).toEqual([active.id]);
    expect(registry.itemsForSlot("42")).toHaveLength(201);
    expect(registry.itemsForSlot("42").some((item) => item.id === oldest.id)).toBe(false);
    expect(registry.removeRecord("42", oldest.id)).toBe(false);
  });

  it("caps concurrent transfers and sends backend cancellation when clearing a slot", () => {
    const registry = createDownloadRegistry();
    for (let index = 0; index < 64; index += 1) {
      registry.startDownload({
        slot: "42",
        fileKey: `active-${index}`,
        fileName: `active-${index}.bin`,
        consumerId: "chat",
      });
    }
    expect(() => registry.startDownload({
      slot: "42",
      fileKey: "over-capacity",
      fileName: "too-many.bin",
      consumerId: "chat",
    })).toThrow(/Слишком много активных загрузок/);

    const onCancel = vi.fn();
    const cancelable = registry.startDownload({
      slot: "777",
      fileKey: "cancel-on-clear",
      fileName: "cancel.bin",
      consumerId: "chat",
      onCancel,
    });
    registry.clearSlot("777");
    expect(onCancel).toHaveBeenCalledOnce();
    expect(registry.itemsForSlot("777")).toEqual([]);
    expect(registry.cancelDownload("777", cancelable.id)).toBe(false);
  });

  it("re-runs runner on explicit re-download of a completed file unless reuseCompleted is true", async () => {
    const registry = createDownloadRegistry();
    const runner = vi.fn(async () => "C:/downloads/doc.pdf");

    const first = registry.startDownload({
      slot: "42",
      fileKey: "doc-1",
      fileName: "doc.pdf",
      consumerId: "chat",
      runner,
    });
    await vi.waitFor(() => expect(registry.completedItems("42")).toHaveLength(1));
    expect(runner).toHaveBeenCalledTimes(1);

    // reuseCompleted: true attaches without re-running.
    const reused = registry.startDownload({
      slot: "42",
      fileKey: "doc-1",
      fileName: "doc.pdf",
      consumerId: "viewer",
      runner,
      reuseCompleted: true,
    });
    expect(reused.id).toBe(first.id);
    expect(runner).toHaveBeenCalledTimes(1);

    // Default explicit start with a runner restarts cleanly.
    const rerun = registry.startDownload({
      slot: "42",
      fileKey: "doc-1",
      fileName: "doc.pdf",
      consumerId: "chat",
      runner,
    });
    expect(rerun.id).toBe(first.id);
    expect(rerun.status).toBe("active");
    expect(runner).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(registry.completedItems("42")).toHaveLength(1));

    registry.clearAll();
    expect(registry.itemsForSlot("42")).toEqual([]);
  });
});
