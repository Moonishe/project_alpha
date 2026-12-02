import { afterEach, describe, expect, it, vi } from "vitest";
import { AyuFilter } from "../ayuFilter";
import { createAyuFilterWorker } from "../ayuFilterBrowser";

vi.mock("../ayuFilterBrowser", async () => {
  const { createTestWorker } = await import("./ayuFilterTestWorker");
  return { createAyuFilterWorker: vi.fn(createTestWorker) };
});

const diagnostics = vi.fn();
const filter = new AyuFilter(diagnostics);

afterEach(() => {
  filter.configure("", true);
  vi.clearAllMocks();
});

describe("AyuFilter worker", () => {
  it("reuses the compiled generation and supports JavaScript lookbehind and backreferences", async () => {
    const rules = String.raw`(?<=#)([a-z]+)-\1$`;
    filter.configure(rules, true);
    await expect(filter.validate()).resolves.toBe(true);
    await expect(filter.match("#Sale-SALE")).resolves.toBe(rules);
    filter.configure(rules, true);
    await expect(filter.match("#Deal-DEAL")).resolves.toBe(rules);
    expect(createAyuFilterWorker).toHaveBeenCalledTimes(1);

    filter.configure(rules, false);
    await expect(filter.match("#Deal-DEAL")).resolves.toBeNull();
    expect(createAyuFilterWorker).toHaveBeenCalledTimes(2);
  });

  it("terminates a pathological match and continues with subsequent rules and messages", async () => {
    filter.configure("^([БВ]+)+$\nvalid$", true);
    await expect(filter.validate()).resolves.toBe(true);
    expect(diagnostics).toHaveBeenLastCalledWith([]);

    const messages = [filter.match(`${"Б".repeat(4096)}valid`), filter.match("valid")];
    await expect(Promise.all(messages)).resolves.toEqual(["valid$", "valid$"]);
    expect(diagnostics).toHaveBeenLastCalledWith([{ line: 1, kind: "match-timeout" }]);
    expect(createAyuFilterWorker).toHaveBeenCalledTimes(2);
  });

  it("cancels queued matches on changes to rules", async () => {
    filter.configure("^([БВ]+)+$\nold$", true);
    const pending = filter.match(`${"Б".repeat(4096)}old`);
    filter.configure("new$", true);
    await expect(pending).resolves.toBeNull();
    await expect(filter.match("new")).resolves.toBe("new$");
    expect(diagnostics).toHaveBeenLastCalledWith([]);
  });
});
