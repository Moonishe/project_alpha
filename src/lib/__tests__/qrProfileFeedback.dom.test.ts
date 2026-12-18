import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { api } from "../ipc";
import { settle } from "../test-setup/chat";
import QrProfileModal from "../QrProfileModal.svelte";

const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const renderProfile = (onclose = vi.fn()) => render(QrProfileModal, { props: { username: "alice", onclose } });
const copy = () => screen.getByRole("button", { name: "Копировать ссылку" });

describe("QR profile feedback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(api, "renderUsernameQr").mockResolvedValue(svg);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps the clipboard denial actionable and clears it on a successful retry", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const reveal = vi.spyOn(Element.prototype, "scrollIntoView");
    renderProfile();
    await settle();
    await fireEvent.click(copy());
    await settle();
    const error = screen.getByRole("alert");
    expect(error.textContent).toContain("Не удалось скопировать");
    expect(error.textContent).toContain("https://t.me/alice");
    expect(reveal.mock.instances).toContain(error);
    await fireEvent.click(copy());
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Скопировано")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(1550);
    expect(copy()).toBeTruthy();
  });

  it("does not report an old clipboard write as a copy of another profile", async () => {
    let finish!: () => void;
    const writeText = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const view = renderProfile();
    await settle();
    await fireEvent.click(copy());
    expect(writeText).toHaveBeenCalledExactlyOnceWith("https://t.me/alice");
    await view.rerender({ username: "bob" });
    finish();
    await settle();
    expect(screen.queryByText("Скопировано")).toBeNull();
    expect(copy()).toBeTruthy();
  });

  it("reads structured render errors and makes retry available", async () => {
    vi.mocked(api.renderUsernameQr).mockRejectedValueOnce({ code: "QR_FAILED", message: "Не удалось построить QR" });
    renderProfile();
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Не удалось построить QR");
    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await settle();
    expect(screen.getByRole("img", { name: "QR-код для @alice" })).toBeTruthy();
  });

  it("allows Home and End and ignores held and composing Escape", async () => {
    const close = vi.fn();
    renderProfile(close);
    await settle();
    const first = screen.getByRole("radio", { name: "Тёмная" });
    const last = screen.getByRole("radio", { name: "Моно" });
    first.focus();
    await fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-checked")).toBe("true");
    await fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);
    await fireEvent.keyDown(first, { key: "Escape", isComposing: true });
    await fireEvent.keyDown(first, { key: "Escape", repeat: true });
    await fireEvent.keyDown(first, { key: "Escape", keyCode: 229 });
    expect(close).not.toHaveBeenCalled();
    await fireEvent.keyDown(first, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("disables saving when the image decoder rejects the received QR", async () => {
    renderProfile();
    await settle();
    await fireEvent.error(screen.getByRole("img", { name: "QR-код для @alice" }));
    expect(screen.getByRole("alert").textContent).toContain("Не удалось отобразить QR-код");
    expect(screen.getByRole("button", { name: "Сохранить SVG" }).hasAttribute("disabled")).toBe(true);
  });
});
