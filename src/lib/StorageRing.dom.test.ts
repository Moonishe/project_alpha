import { flushSync, tick } from "svelte";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import StorageRing from "./StorageRing.svelte";
import type { CacheBreakdown } from "./ipc";

const breakdown: CacheBreakdown = {
  totalBytes: 1000, photosBytes: 400, videosBytes: 200, audioBytes: 100,
  stickersBytes: 50, documentsBytes: 50, avatarsBytes: 50, dbBytes: 100, antiDeleteBytes: 50,
};

describe("StorageRing", () => {
  it("keeps selected category checks readable in the light theme", () => {
    const source = readFileSync(resolve(process.cwd(), "src/lib/StorageRing.svelte"), "utf8");
    const block = source.match(
      /:global\(\s*:root\[data-theme=["']light["']\]\s*\)\s*\.legend-check\.checked\s*\{([^}]*)\}/s,
    )?.[1];
    expect(block).toBeTruthy();
    const normalized = block!.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").trim().toLowerCase();
    expect(normalized).toMatch(/(?:^|;\s*)color\s*:\s*#(?:fff|ffffff)\s*(?:;|$)/);
  });

  it("shows all categories and previews their byte share with pointer and keyboard focus", async () => {
    const view = render(StorageRing, { props: { bytes: 850, breakdown } });
    flushSync();
    expect(view.getAllByRole("button")).toHaveLength(8);
    const circles = [...view.container.querySelectorAll<SVGCircleElement>(".ring-segment")];
    expect(circles.reduce((sum, circle) => sum + Number(circle.getAttribute("stroke-dasharray")!.split(" ")[0]), 0)).toBeCloseTo(100);
    await fireEvent.mouseEnter(view.container.querySelector('[data-category="photosBytes"]')!);
    expect(view.getByRole("img").getAttribute("aria-label")).toContain("Фото, 40%");
    expect(view.container.querySelectorAll(".dimmed")).toHaveLength(7);
    const database = view.getByRole("button", { name: /База сообщений:.*защищено от очистки/ });
    await fireEvent.focus(database);
    expect(view.getByRole("img").getAttribute("aria-label")).toContain("База сообщений, 10%");
  });

  it("clears only the selected redownloadable category and locks retained data", async () => {
    let finish!: () => void;
    const onclear = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = render(StorageRing, { props: { bytes: 850, breakdown, onclear } });
    flushSync();
    const clear = view.container.querySelector<HTMLButtonElement>(".clear-category")!;
    expect(clear.disabled).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: /Сохранённые удалённые медиа:/ }));
    expect(clear.disabled).toBe(true);
    expect(clear.textContent).toContain("Категория защищена");
    await fireEvent.click(view.getByRole("button", { name: /База сообщений:/ }));
    expect(clear.disabled).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: /^Видео:/ }));
    expect(clear.disabled).toBe(false);
    await fireEvent.click(clear);
    expect(onclear).toHaveBeenCalledExactlyOnceWith(["videos"]);
    expect(clear.disabled).toBe(true);
    await fireEvent.click(clear);
    expect(onclear).toHaveBeenCalledTimes(1);
    finish();
    await Promise.resolve();
    await tick();
    flushSync();
    expect(clear.disabled).toBe(false);
  });

  it("keeps failure, loading, empty and invalid input understandable", async () => {
    const view = render(StorageRing, { props: { bytes: null } });
    flushSync();
    expect(view.getByRole("img").getAttribute("aria-label")).toContain("Считаем");
    await view.rerender({ bytes: 2048, failed: true });
    expect(view.getByRole("status").textContent).toContain("Не удалось получить разбивку");
    expect(view.getByRole("img").getAttribute("aria-label")).toContain("2 КБ");
    await view.rerender({ bytes: 0, failed: false, breakdown: { ...breakdown, photosBytes: Number.NaN, videosBytes: -200 } });
    expect(view.container.textContent).not.toMatch(/NaN|Infinity|-200/);
    expect(view.container.querySelector('[data-category="photosBytes"]')).toBeNull();
    expect(view.container.querySelector('[data-category="videosBytes"]')).toBeNull();
  });

  it("reports a failed clear and allows a retry", async () => {
    const onclear = vi.fn().mockRejectedValueOnce(new Error("database locked")).mockResolvedValue(undefined);
    const view = render(StorageRing, { props: { bytes: 850, breakdown, onclear } });
    await fireEvent.click(view.getByRole("button", { name: /^Фото:/ }));
    await fireEvent.click(view.container.querySelector(".clear-category")!);
    await tick();
    expect(view.getByRole("alert").textContent).toContain("Не удалось очистить категорию");
    await fireEvent.click(view.container.querySelector(".clear-category")!);
    expect(onclear).toHaveBeenCalledTimes(2);
  });

  it("supports clicking ring slices directly, multi-select, and select-all clearable categories", async () => {
    const onclear = vi.fn().mockResolvedValue(undefined);
    const view = render(StorageRing, { props: { bytes: 850, breakdown, onclear } });
    flushSync();

    // Clicking ring segments toggles selection directly.
    await fireEvent.click(view.container.querySelector('[data-category="photosBytes"]')!);
    await fireEvent.click(view.container.querySelector('[data-category="audioBytes"]')!);
    const clear = view.container.querySelector<HTMLButtonElement>(".clear-category")!;
    expect(clear.disabled).toBe(false);
    await fireEvent.click(clear);
    expect(onclear).toHaveBeenCalledWith(["photos", "audio"]);

    // "Выбрать всё" selects every clearable category and never includes locked db/antiDelete.
    onclear.mockClear();
    await fireEvent.click(view.getByRole("button", { name: "Выбрать всё" }));
    await fireEvent.click(clear);
    expect(onclear).toHaveBeenCalledWith(["photos", "videos", "audio", "stickers", "documents", "avatars"]);
  });
});
