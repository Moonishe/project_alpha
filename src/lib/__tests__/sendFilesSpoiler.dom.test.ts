import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import SendFiles from "../SendFiles.svelte";

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

function makeImg(name: string): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], name, {
    type: "image/png",
  });
}

afterEach(() => {
  cleanup();
});

describe("SendFiles per-item album spoilers (E9)", () => {
  it("preserves individual spoilers [true, false, true] after reordering item 0 to index 2", async () => {
    const f1 = makeImg("one.png");
    const f2 = makeImg("two.png");
    const f3 = makeImg("three.png");
    const onsend = vi.fn();

    const view = render(SendFiles, {
      props: {
        files: [f1, f2, f3],
        onsend,
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    // Turn off metadata strip / compression so files dispatch directly without canvas reencode.
    const stripToggle = view.container.querySelector<HTMLInputElement>(".metadata-strip-row input");
    if (stripToggle?.checked) {
      await fireEvent.click(stripToggle);
      await settle();
    }
    const summary = view.container.querySelector<HTMLElement>(".compression-summary");
    if (summary) {
      await fireEvent.click(summary);
      await settle();
      const asFileBtn = view.getByRole("radio", { name: /Без сжатия/ });
      await fireEvent.click(asFileBtn);
      await settle();
    }

    // Set [true, false, true] across one, two, three.
    await fireEvent.click(view.getByRole("button", { name: "Спойлер для one.png" }));
    await fireEvent.click(view.getByRole("button", { name: "Спойлер для three.png" }));
    await settle();

    expect(view.getByRole("button", { name: "Спойлер для one.png" }).getAttribute("aria-pressed")).toBe("true");
    expect(view.getByRole("button", { name: "Спойлер для two.png" }).getAttribute("aria-pressed")).toBe("false");
    expect(view.getByRole("button", { name: "Спойлер для three.png" }).getAttribute("aria-pressed")).toBe("true");

    // Master checkbox is indeterminate (2/3 selected).
    const master = view.container.querySelector<HTMLInputElement>(".spoiler-master input")!;
    expect(master.indeterminate).toBe(true);
    expect(master.getAttribute("aria-checked")).toBe("mixed");

    // Reorder one.png from index 0 -> index 1 -> index 2.
    const moveRightButtons = () =>
      [...view.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Переместить вправо"]')];
    await fireEvent.click(moveRightButtons()[0]);
    await settle();
    await fireEvent.click(moveRightButtons()[1]);
    await settle();

    await fireEvent.click(view.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));

    const [sentFiles, , , anySpoiler, itemSpoilers] = onsend.mock.calls[0];
    expect(sentFiles.map((f: File) => f.name)).toEqual(["two.png", "three.png", "one.png"]);
    expect(anySpoiler).toBe(true);
    expect(itemSpoilers).toEqual([false, true, true]);
  });

  it("preserves remaining spoilers on item removal and keeps selections on failed send", async () => {
    const f1 = makeImg("alpha.png");
    const f2 = makeImg("beta.png");
    const f3 = makeImg("gamma.png");
    const onsend = vi.fn().mockRejectedValueOnce(new Error("network down"));

    const view = render(SendFiles, {
      props: {
        files: [f1, f2, f3],
        onsend,
        onadd: vi.fn(),
        onpick: vi.fn(),
        onremove: vi.fn(),
        onclose: vi.fn(),
      },
    });
    await settle();

    const stripToggle = view.container.querySelector<HTMLInputElement>(".metadata-strip-row input");
    if (stripToggle?.checked) await fireEvent.click(stripToggle);
    const summary = view.container.querySelector<HTMLElement>(".compression-summary");
    if (summary) {
      await fireEvent.click(summary);
      await fireEvent.click(view.getByRole("radio", { name: /Без сжатия/ }));
      await settle();
    }

    await fireEvent.click(view.getByRole("button", { name: "Спойлер для beta.png" }));
    await settle();

    // Remove alpha.png via rerender -> beta.png keeps spoiler, gamma.png stays false.
    await view.rerender({ files: [f2, f3] });
    await settle();
    expect(view.getByRole("button", { name: "Спойлер для beta.png" }).getAttribute("aria-pressed")).toBe("true");
    expect(view.getByRole("button", { name: "Спойлер для gamma.png" }).getAttribute("aria-pressed")).toBe("false");

    // Failed send preserves per-item spoilers.
    await fireEvent.click(view.getByRole("button", { name: "Отправить" }));
    await waitFor(() => expect(onsend).toHaveBeenCalledTimes(1));
    await settle();
    expect(view.getByRole("button", { name: "Спойлер для beta.png" }).getAttribute("aria-pressed")).toBe("true");
    expect(view.getByRole("button", { name: "Спойлер для gamma.png" }).getAttribute("aria-pressed")).toBe("false");

    // Master toggle checks all, then unchecks all.
    const master = view.container.querySelector<HTMLInputElement>(".spoiler-master input")!;
    await fireEvent.click(master);
    await settle();
    expect(view.getByRole("button", { name: "Спойлер для beta.png" }).getAttribute("aria-pressed")).toBe("true");
    expect(view.getByRole("button", { name: "Спойлер для gamma.png" }).getAttribute("aria-pressed")).toBe("true");
    await fireEvent.click(master);
    await settle();
    expect(view.getByRole("button", { name: "Спойлер для beta.png" }).getAttribute("aria-pressed")).toBe("false");
    expect(view.getByRole("button", { name: "Спойлер для gamma.png" }).getAttribute("aria-pressed")).toBe("false");
  });
});
