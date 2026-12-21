import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import type { UiState } from "../../lib/ipc";
import { settle } from "../../lib/test-setup/chat";
import { callsOf, resetTauriMock, stubCommand } from "../../lib/test-setup/tauri";
import Login from "../Login.svelte";

type QrState = Extract<UiState, { stage: "needQr" }>;

function qrState(expires = Math.floor(Date.now() / 1000) + 60): QrState {
  return {
    stage: "needQr",
    token: "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
    expires,
  };
}

beforeEach(() => {
  resetTauriMock();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Login screen redesign", () => {
  it("switches between QR and phone modes and ignores clicks on the active mode", async () => {
    stubCommand("back_to_phone", () => ({ stage: "needPhone" }));
    stubCommand("login_qr", () => qrState());
    const onstate = vi.fn<(next: UiState) => void>();

    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    const qrTab = screen.getByRole("button", { name: "Войти по QR-коду" });
    const phoneTab = screen.getByRole("button", { name: "Войти по номеру" });
    expect(qrTab.getAttribute("aria-pressed")).toBe("true");
    expect(phoneTab.getAttribute("aria-pressed")).toBe("false");

    // Clicking the already-active QR tab does not invoke IPC.
    await fireEvent.click(qrTab);
    await settle();
    expect(callsOf("login_qr")).toHaveLength(0);
    expect(callsOf("back_to_phone")).toHaveLength(0);

    // Clicking the inactive phone tab invokes back_to_phone and transitions.
    await fireEvent.click(phoneTab);
    await settle();
    expect(callsOf("back_to_phone")).toHaveLength(1);
    expect(onstate).toHaveBeenCalledWith({ stage: "needPhone" });

    // Rerender in needPhone stage: active state flips, active tab click is a no-op.
    await view.rerender({ state: { stage: "needPhone" }, onstate });
    await settle();

    const qrTabAfter = screen.getByRole("button", { name: "Войти по QR-коду" });
    const phoneTabAfter = screen.getByRole("button", { name: "Войти по номеру" });
    expect(qrTabAfter.getAttribute("aria-pressed")).toBe("false");
    expect(phoneTabAfter.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(phoneTabAfter);
    await settle();
    expect(callsOf("back_to_phone")).toHaveLength(1);

    await fireEvent.click(qrTabAfter);
    await settle();
    expect(callsOf("login_qr")).toHaveLength(1);
  });

  it("renders 3 QR guide steps and countdown when expires > 0, hides countdown when expires === 0, and omits .qr-progress", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, { props: { state: qrState(), onstate } });
    await settle();

    const steps = view.container.querySelectorAll("ol.qr-steps li");
    expect(steps).toHaveLength(3);
    expect(view.container.querySelector(".qr-progress")).toBeNull();
    expect(view.container.querySelector(".qr-timer")).not.toBeNull();
    expect(view.container.textContent).toContain("Код обновится через");

    await view.rerender({ state: qrState(0), onstate });
    await settle();

    expect(view.container.querySelectorAll("ol.qr-steps li")).toHaveLength(3);
    expect(view.container.querySelector(".qr-progress")).toBeNull();
    expect(view.container.querySelector(".qr-timer")).toBeNull();
    expect(view.container.textContent).not.toContain("Код обновится");
  });

  it("ticks the QR countdown every 1000ms without firing check_qr before 2000ms", async () => {
    const initial = qrState(Math.floor(Date.now() / 1000) + 30);
    stubCommand("check_qr", () => initial);
    const onstate = vi.fn<(next: UiState) => void>();

    const view = render(Login, { props: { state: initial, onstate } });
    await settle();

    expect(view.container.textContent).toContain("Код обновится через 30 с");
    expect(callsOf("check_qr")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(view.container.textContent).toContain("Код обновится через 29 с");
    expect(callsOf("check_qr")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(view.container.textContent).toContain("Код обновится через 28 с");
    expect(callsOf("check_qr")).toHaveLength(1);
  });

  it("shows a quiet non-alert hint when qrRefresh reuses an unexpired token", async () => {
    const initial = qrState();
    stubCommand("qr_refresh", () => initial);
    stubCommand("check_qr", () => initial);
    const onstate = vi.fn<(next: UiState) => void>();

    const view = render(Login, { props: { state: initial, onstate } });
    await settle();

    await fireEvent.click(screen.getByRole("button", { name: "Обновить код" }));
    await settle();

    expect(callsOf("qr_refresh")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(view.container.querySelector(".qr-hint")?.textContent).toBe("Текущий код ещё действует");

    await vi.advanceTimersByTimeAsync(2500);
    expect(view.container.querySelector(".qr-hint")).toBeNull();
  });

  it("toggles cloud password visibility and resets showPassword across stage transitions", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, {
      props: { state: { stage: "needPassword", hint: null }, onstate },
    });
    await settle();

    const pwInput = view.container.querySelector(".pw-wrap input") as HTMLInputElement;
    expect(pwInput).not.toBeNull();
    expect(pwInput.type).toBe("password");

    const showBtn = screen.getByRole("button", { name: "Показать пароль" });
    expect(showBtn.getAttribute("aria-pressed")).toBe("false");

    await fireEvent.click(showBtn);
    await settle();
    expect(pwInput.type).toBe("text");

    const hideBtn = screen.getByRole("button", { name: "Скрыть пароль" });
    expect(hideBtn.getAttribute("aria-pressed")).toBe("true");

    await fireEvent.click(hideBtn);
    await settle();
    expect(pwInput.type).toBe("password");

    // Re-reveal, then transition away and back: showPassword must reset to false.
    await fireEvent.click(screen.getByRole("button", { name: "Показать пароль" }));
    await settle();
    expect(pwInput.type).toBe("text");

    await view.rerender({ state: { stage: "needCode", phone: "+7 900 000 00 00" }, onstate });
    await settle();
    await view.rerender({ state: { stage: "needPassword", hint: null }, onstate });
    await settle();

    const pwAgain = view.container.querySelector(".pw-wrap input") as HTMLInputElement;
    expect(pwAgain.type).toBe("password");
    expect(screen.getByRole("button", { name: "Показать пароль" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });

  it("animates PasswordEyeIcon blink/slash state across reveal toggles with userSpaceOnUse knockout mask", async () => {
    const onstate = vi.fn<(next: UiState) => void>();
    const view = render(Login, {
      props: { state: { stage: "needPassword", hint: "85200" }, onstate },
    });
    await settle();

    const eye = view.container.querySelector<SVGSVGElement>(".pw-toggle svg.pw-eye");
    expect(eye).not.toBeNull();
    expect(eye?.dataset.eyeState).toBe("hidden");
    expect(eye?.classList.contains("is-revealed")).toBe(false);
    expect(eye?.classList.contains("blink-a")).toBe(false);
    expect(eye?.classList.contains("blink-b")).toBe(false);

    const mask = eye?.querySelector("mask");
    expect(mask?.getAttribute("maskUnits")).toBe("userSpaceOnUse");

    // Reveal password: eye blinks (blink-a) and draws diagonal slash (is-revealed).
    await fireEvent.click(screen.getByRole("button", { name: "Показать пароль" }));
    await settle();
    expect(eye?.dataset.eyeState).toBe("revealed");
    expect(eye?.classList.contains("is-revealed")).toBe(true);
    expect(eye?.classList.contains("blink-a")).toBe(true);
    expect(eye?.classList.contains("blink-b")).toBe(false);

    // Hide password again: alternates to blink-b so rapid clicks always replay smoothly.
    await fireEvent.click(screen.getByRole("button", { name: "Скрыть пароль" }));
    await settle();
    expect(eye?.dataset.eyeState).toBe("hidden");
    expect(eye?.classList.contains("is-revealed")).toBe(false);
    expect(eye?.classList.contains("blink-a")).toBe(false);
    expect(eye?.classList.contains("blink-b")).toBe(true);
  });

  it("keeps Main.svelte static glass panel, spring switcher, and reduced-motion rules across login files", () => {
    const cardSrc = readFileSync(resolve(process.cwd(), "src/views/Card.svelte"), "utf8");
    const loginSrc = readFileSync(resolve(process.cwd(), "src/views/Login.svelte"), "utf8");
    const appSrc = readFileSync(resolve(process.cwd(), "src/App.svelte"), "utf8");

    expect(cardSrc).toContain("glass-panel-static");
    expect(cardSrc).not.toContain("use:liquidGlass");
    expect(cardSrc).toMatch(/\.stage\s*\{[^}]*flex:\s*1/s);
    expect(cardSrc).toMatch(/\.stage\s*\{[^}]*height:\s*100%/s);
    expect(cardSrc).toMatch(/\.stage\s*\{[^}]*var\(--chat-bg\)/s);
    expect(cardSrc).toContain("prefers-reduced-motion: reduce");

    expect(appSrc).toMatch(/\.login-shell\s*\{[^}]*(?<![\w-])height:\s*100%/s);
    expect(loginSrc).toContain("createPillSpring");
    expect(loginSrc).toContain("{#key login.token}");
    expect(loginSrc).toContain("qr-layout");
    expect(loginSrc).toContain("prefers-reduced-motion: reduce");
    expect(loginSrc).toContain("::-ms-reveal");
    expect(loginSrc).toContain("max-height: 580px");
    expect(cardSrc).toContain("max-height: 580px");
  });
});
