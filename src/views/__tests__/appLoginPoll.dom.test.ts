import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.1.0" }));

import { cleanup, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import App from "../../App.svelte";
import { WELCOME_SEEN_KEY } from "../../lib/welcome";

type QrState = Extract<UiState, { stage: "needQr" }>;

function qrState(): QrState {
  return {
    stage: "needQr",
    token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    expires: Math.floor(Date.now() / 1000) + 60,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("App optional welcome on first login", () => {
  let previous: string | null;
  beforeEach(() => {
    previous = localStorage.getItem(WELCOME_SEEN_KEY);
    localStorage.removeItem(WELCOME_SEEN_KEY);
    stubCommand("get_state", qrState);
    stubCommand("accounts_adding", () => false);
  });

  afterEach(() => {
    if (previous === null) localStorage.removeItem(WELCOME_SEEN_KEY);
    else localStorage.setItem(WELCOME_SEEN_KEY, previous);
    vi.doUnmock("../../lib/WelcomeIntro.svelte");
  });

  it("keeps QR sign-in usable if the optional module cannot load", async () => {
    const failed = vi.fn(() => { throw new Error("welcome unavailable"); });
    vi.doMock("../../lib/WelcomeIntro.svelte", failed);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { container } = render(App);
      await settle();
      expect(failed).toHaveBeenCalledOnce();
      expect(container.querySelector(".login-body[inert]")).toBeNull();
      expect(container.querySelector(".qr-img")).not.toBeNull();
    } finally {
      log.mockRestore();
    }
  });

  it.each(["Escape", "timeout"])("restores sign-in on %s during a stalled import", async (action) => {
    const welcome = await vi.importActual<typeof import("../../lib/WelcomeIntro.svelte")>(
      "../../lib/WelcomeIntro.svelte",
    );
    let resume!: () => void;
    const delay = new Promise<void>((resolve) => { resume = resolve; });
    const load = vi.fn(async () => {
      await delay;
      return welcome;
    });
    vi.doMock("../../lib/WelcomeIntro.svelte", load);
    const { container } = render(App);
    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      expect(container.querySelector(".login-body[inert]")).not.toBeNull();
      if (action === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: action }));
      await vi.advanceTimersByTimeAsync(action === "Escape" ? 0 : 400);
      expect(container.querySelector(".login-body[inert]")).toBeNull();
      expect(localStorage.getItem(WELCOME_SEEN_KEY)).toBe(action === "Escape" ? "1" : null);
    } finally {
      resume();
      await settle();
    }
    expect(container.querySelector(".welcome-root")).toBeNull();
    expect(container.querySelector(".qr-img")).not.toBeNull();
  });

  it("shows the intro only once and returns control to QR login on Escape", async () => {
    const view = render(App);
    await settle();
    expect(view.container.querySelector(".welcome-root")).not.toBeNull();
    expect(view.container.querySelector(".login-body[inert]")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await vi.advanceTimersByTimeAsync(500);
    await settle();
    expect(view.container.querySelector(".login-body[inert]")).toBeNull();
    expect(localStorage.getItem(WELCOME_SEEN_KEY)).toBe("1");
    view.unmount();
    const second = render(App);
    await settle();
    expect(second.container.querySelector(".welcome-root")).toBeNull();
    expect(second.container.querySelector(".qr-img")).not.toBeNull();
  });
});

describe("App adding-account status refetch during QR polling", () => {
  it("does not refetch accounts_adding on every poll tick", async () => {
    stubCommand("get_state", () => qrState());
    stubCommand("accounts_adding", () => false);
    render(App);
    await settle();

    expect(screen.getByRole("img", { name: "QR-код для входа в Telegram" })).toBeTruthy();
    expect(callsOf("accounts_adding")).toHaveLength(1);

    for (let round = 0; round < 3; round += 1) {
      const check = deferredInvoke<UiState>("check_qr");
      await vi.advanceTimersByTimeAsync(2000);
      check.resolve(qrState());
      await settle();
    }

    // The stage never changed: the polling answers must not reset the
    // "is an account add in progress?" check every couple of seconds.
    expect(callsOf("check_qr")).toHaveLength(3);
    expect(callsOf("accounts_adding")).toHaveLength(1);
  });

  it("counts down across repeated replies for the same QR and resets for a new token", async () => {
    const initial = { ...qrState(), expires: Math.floor(Date.now() / 1000) + 20 };
    stubCommand("get_state", () => initial);
    stubCommand("accounts_adding", () => false);
    stubCommand("check_qr", () => ({ ...initial }));
    const { container } = render(App);
    await settle();
    const timer = () => container.querySelector<HTMLElement>(".qr-timer")?.textContent?.trim();
    expect(timer()).toBe("Код обновится через 20 с");

    await vi.advanceTimersByTimeAsync(2000);
    expect(timer()).toBe("Код обновится через 18 с");

    await vi.advanceTimersByTimeAsync(2000);
    expect(timer()).toBe("Код обновится через 16 с");

    stubCommand("check_qr", () => ({
      stage: "needQr",
      token: "<svg id='fresh'></svg>",
      expires: Math.floor(Date.now() / 1000) + 30,
    }));
    await vi.advanceTimersByTimeAsync(2000);
    const qrImg = container.querySelector<HTMLImageElement>(".qr-svg img.qr-img");
    expect(qrImg?.getAttribute("src")).toContain(encodeURIComponent("<svg id='fresh'></svg>"));
    expect(container.querySelector(".qr-svg svg")).toBeNull();
    expect(timer()).toBe("Код обновится через 30 с");
  });
});
