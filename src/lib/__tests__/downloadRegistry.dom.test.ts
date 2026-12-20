import { afterEach, describe, expect, it, vi } from "vitest";
import { createDownloadRegistry, type DownloadRunContext } from "../downloadRegistry.svelte";

describe("downloadRegistry awaitDownload deduplication (Wave 3 #4)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("deduplicates concurrent downloads for the same (slot, fileKey) so runner runs strictly once", async () => {
    const registry = createDownloadRegistry();
    let resolveRunner!: (path: string) => void;
    const runner = vi.fn(
      (_ctx: DownloadRunContext) =>
        new Promise<string>((resolve) => {
          resolveRunner = resolve;
        }),
    );

    let firstRunnerCalled = false;
    const first = registry.startDownload({
      slot: "42",
      fileKey: "100:55",
      fileName: "archive.zip",
      consumerId: "chat:100:55",
      runner: async (ctx) => {
        firstRunnerCalled = true;
        return runner(ctx);
      },
    });
    expect(firstRunnerCalled).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);

    // Second concurrent consumer attaches to the same (slot, fileKey).
    const secondRunner = vi.fn(async () => "C:\\should-not-run.zip");
    const second = registry.startDownload({
      slot: "42",
      fileKey: "100:55",
      fileName: "archive.zip",
      consumerId: "viewer:100:55",
      runner: secondRunner,
    });
    expect(second.id).toBe(first.id);
    expect(secondRunner).not.toHaveBeenCalled();

    const p1 = registry.awaitDownload("42", first.id);
    const p2 = registry.awaitDownload("42", second.id);

    resolveRunner("C:\\Downloads\\archive.zip");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("C:\\Downloads\\archive.zip");
    expect(r2).toBe("C:\\Downloads\\archive.zip");
    expect(runner).toHaveBeenCalledTimes(1);
    expect(secondRunner).not.toHaveBeenCalled();
  });

  it("rejects awaitDownload cleanly when the shared download fails", async () => {
    const registry = createDownloadRegistry();
    let rejectRunner!: (err: Error) => void;
    const entry = registry.startDownload({
      slot: "42",
      fileKey: "100:56",
      fileName: "broken.pdf",
      consumerId: "chat:100:56",
      runner: () =>
        new Promise<string>((_resolve, reject) => {
          rejectRunner = reject;
        }),
    });

    const p1 = registry.awaitDownload("42", entry.id);
    const p2 = registry.awaitDownload("42", entry.id);

    rejectRunner(new Error("disk full"));
    await expect(p1).rejects.toThrow("disk full");
    await expect(p2).rejects.toThrow("disk full");
  });
});
