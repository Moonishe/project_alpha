import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));
vi.mock("../../lib/NetworkSetupModal.svelte", () => { throw new Error("Failed to load module"); });

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { settle } from "../../lib/test-setup/chat";
import { stubCommand } from "../../lib/test-setup/tauri";
import App from "../../App.svelte";
import Login from "../Login.svelte";

describe("Network settings module failure", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["login", "startup"])("reports a failed import on %s and keeps retry available", async (stage) => {
    if (stage === "login") render(Login, { props: { state: { stage: "needPhone" }, onstate: vi.fn() } });
    else {
      stubCommand("get_state", () => { throw new Error("Offline"); });
      render(App);
    }
    await settle();
    const button = screen.getByRole("button", { name: /Прокси и WS-обход/ });
    await fireEvent.click(button);
    await settle();
    expect(screen.getByText("Не удалось открыть настройки сети")).toBeTruthy();
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
