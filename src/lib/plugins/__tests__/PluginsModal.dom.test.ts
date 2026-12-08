import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("../ayuFilterBrowser", async () => {
  const { createTestWorker } = await import("./ayuFilterTestWorker");
  return { createAyuFilterWorker: createTestWorker };
});

import PluginsModal from "../../PluginsModal.svelte";
import { pluginEngine } from "../engine.svelte";
import { resetTauriMock } from "../../test-setup/tauri";

describe("PluginsModal UI", () => {
  beforeEach(() => {
    resetTauriMock();
    pluginEngine.reset();
  });

  afterEach(() => {
    cleanup();
    pluginEngine.reset();
  });

  it("shows the original line numbers for invalid and expensive AyuFilter rules on save", async () => {
    render(PluginsModal, { props: { onclose: vi.fn() } });
    await screen.findByText("Regex-фильтр сообщений (AyuFilter)");

    const card = screen.getByText("Regex-фильтр сообщений (AyuFilter)").closest(".pm-card")!;
    const button = Array.from(card.querySelectorAll("button")).find((item) => item.textContent === "Настройки")!;
    await fireEvent.click(button);
    const rules = await screen.findByRole("textbox", { name: /RegEx-правила/ });
    await fireEvent.change(rules, { target: { value: "# комментарий\n\n[\n^(a+)+$\nказино" } });

    expect(await screen.findByText(/Строка 3.*Некорректное выражение/)).toBeTruthy();
    expect(await screen.findByText(/Строка 4.*превышено время проверки/i)).toBeTruthy();
    expect(pluginEngine.plugins.find((plugin) => plugin.id === "regex-filter")?.settings.rules).toContain("казино");
  });

  it("lists built-in plugins, toggles one, opens settings, and installs a custom plugin", async () => {
    const onclose = vi.fn();
    render(PluginsModal, { props: { onclose } });
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByText("Калькулятор и конвертер")).toBeTruthy();
    expect(screen.getByText("Regex-фильтр сообщений (AyuFilter)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Ещё действия для Калькулятор и конвертер" }).querySelector("svg")).not.toBeNull();

    const toggle = screen.getByLabelText("Включить Калькулятор и конвертер") as HTMLInputElement;
    await fireEvent.click(toggle);
    await new Promise((r) => setTimeout(r, 20));
    expect(pluginEngine.plugins.find((p) => p.id === "inline-calc")?.enabled).toBe(true);

    // Open declarative settings for inline-calc
    const settingsBtns = screen.getAllByRole("button", { name: "Настройки" });
    await fireEvent.click(settingsBtns[0]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Оставлять исходное выражение")).toBeTruthy();

    // Return and switch to Install tab
    await fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));

    const textarea = screen.getByPlaceholderText(/my-plugin/) as HTMLTextAreaElement;
    await fireEvent.input(textarea, {
      target: {
        value: `// @id custom-hi\n// @name Приветствие\n// @permissions ui, messages.send\nreturn { onSendMessage(c) { return { action: "default" }; } };`,
      },
    });
    expect(screen.getByText("Средний риск")).toBeTruthy();

    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(pluginEngine.plugins.find((p) => p.id === "custom-hi")?.enabled).toBe(true);
    expect(screen.getByText("Приветствие")).toBeTruthy();

    const safeSwitch = screen.getByTitle("Отключает выполнение всех плагинов без удаления").querySelector("input")!;
    await fireEvent.click(safeSwitch);
    await new Promise((r) => setTimeout(r, 20));
    expect(pluginEngine.safeMode).toBe(true);
  });
});
