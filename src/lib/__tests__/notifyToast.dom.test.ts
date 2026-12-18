import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearToast,
  computeToastDurationMs,
  pauseToast,
  resumeToast,
  showToast,
  toastState,
} from "../notify.svelte";

describe("notify toast duration scaling and reading pause (R25-3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearToast();
  });

  afterEach(() => {
    clearToast();
    vi.useRealTimers();
  });

  it("gives error toasts at least 5.5s and scales longer for detailed messages", () => {
    expect(computeToastDurationMs("Скопировано", "ok")).toBe(2400);
    const shortError = computeToastDurationMs("Ошибка сети", "error");
    const longError = computeToastDurationMs(
      "Не удалось выполнить операцию: сервер вернул FLOOD_WAIT_420, повторите попытку позже после восстановления соединения и проверки настроек прокси.",
      "error",
    );
    expect(shortError).toBeGreaterThanOrEqual(5500);
    expect(longError).toBeGreaterThan(shortError);
    expect(computeToastDurationMs("Custom", "error", 1500)).toBe(1500);
  });

  it("keeps detailed error toasts visible well past 2.4s", () => {
    showToast(
      "Подробная ошибка: не удалось сохранить конфигурацию сети из-за недоступного DoH-сервера.",
      "error",
    );
    vi.advanceTimersByTime(3000);
    expect(toastState.text).not.toBe("");
    expect(toastState.leaving).toBe(false);

    vi.advanceTimersByTime(10_000);
    expect(toastState.text).toBe("");
  });

  it("supports pauseToast / resumeToast and automatic hover pause on .toast elements", () => {
    showToast("Ошибка подключения", "error", 5000);
    vi.advanceTimersByTime(2000);
    pauseToast();
    expect(toastState.paused).toBe(true);

    vi.advanceTimersByTime(20_000);
    expect(toastState.text).toBe("Ошибка подключения");

    resumeToast();
    expect(toastState.paused).toBe(false);
    vi.advanceTimersByTime(2900);
    expect(toastState.text).toBe("Ошибка подключения");

    vi.advanceTimersByTime(350);
    expect(toastState.text).toBe("");

    // Delegated pointer hover over .toast pauses and resumes automatically
    const el = document.createElement("div");
    el.className = "toast";
    document.body.appendChild(el);
    try {
      showToast("Детальная ошибка", "error", 5000);
      vi.advanceTimersByTime(2000);
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      expect(toastState.paused).toBe(true);
      vi.advanceTimersByTime(15_000);
      expect(toastState.text).toBe("Детальная ошибка");

      el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
      expect(toastState.paused).toBe(false);
      vi.advanceTimersByTime(3500);
      expect(toastState.text).toBe("");
    } finally {
      el.remove();
    }
  });
});
