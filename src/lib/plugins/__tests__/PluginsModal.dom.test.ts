import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../test-setup/tauri");
  return mock.tauriCoreMock();
});
vi.mock("../ayuFilterBrowser", async () => {
  const { createTestWorker } = await import("./ayuFilterTestWorker");
  return { createAyuFilterWorker: createTestWorker };
});

import { api } from "../../ipc";
import example from "../../../../docs/plugins/context-actions.js?raw";
import { toastState } from "../../notify.svelte";
import ContextMenu from "../../ContextMenu.svelte";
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
    vi.restoreAllMocks();
    pluginEngine.reset();
  });

  it("installs the SDK example and updates its header menu and dependent controls", async () => {
    render(PluginsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));
    await fireEvent.click(screen.getByRole("button", { name: "Загрузить пример" }));
    expect(screen.queryByRole("button", { name: "Загрузить пример" })).toBeNull();
    expect((screen.getByRole("checkbox", { name: "Пункты меню" }) as HTMLInputElement).checked).toBe(false);
    await fireEvent.click(screen.getByRole("checkbox", { name: "Пункты меню" }));
    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    const card = (await screen.findByRole("checkbox", { name: "Включить Быстрые команды" })).closest(".pm-card")!;
    await fireEvent.click(card.querySelector(".pm-card-actions button")!);
    const tip = await screen.findByRole("textbox", { name: "Текст подсказки" });
    await fireEvent.change(tip, { target: { value: "ABC" } });
    await waitFor(() => expect(pluginEngine.plugins.find((p) => p.id === "context-actions")?.settings.tip).toBe("ABC"));
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await fireEvent.click(screen.getByRole("button", { name: "Скопировать подсказку" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith("ABC"));
    expect(pluginEngine.getMenuItems("chat_header", { chatKind: "group" })).toHaveLength(1);
    const toggle = screen.getByRole("checkbox", { name: "Подсказка в группах" });
    await fireEvent.click(toggle);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Текст подсказки" })).toBeNull());
    await waitFor(() => expect(pluginEngine.getMenuItems("chat_header", { chatKind: "group" })).toHaveLength(0));
    await fireEvent.click(toggle);
    expect((await screen.findByRole("textbox", { name: "Текст подсказки" }) as HTMLInputElement).value).toBe("ABC");
  });

  async function openExample() {
    await pluginEngine.init();
    await pluginEngine.installFromSource(example);
    render(PluginsModal, { props: { onclose: vi.fn() } });
    const open = () => {
      const card = screen.getByRole("checkbox", { name: "Включить Быстрые команды" }).closest(".pm-card")!;
      return fireEvent.click(card.querySelector(".pm-card-actions button")!);
    };
    await open();
    return open;
  }

  it("uses the last saved field when a button is clicked while its edit is still saving", async () => {
    await openExample();
    const field = await screen.findByRole("textbox", { name: "Текст подсказки" });
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const save = api.pluginsSetSetting;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(api, "pluginsSetSetting").mockImplementationOnce(async (...args) => { await gate; return save(...args); });
    await fireEvent.change(field, { target: { value: "New value" } });
    await fireEvent.click(screen.getByRole("button", { name: "Скопировать подсказку" }));
    finish();
    await waitFor(() => expect(write).toHaveBeenCalledWith("New value"));
    expect(write).toHaveBeenCalledOnce();
  });

  it("refreshes the settings schema after reset instead of showing the last saved tip", async () => {
    const open = await openExample();
    const field = await screen.findByRole("textbox", { name: "Текст подсказки" }) as HTMLInputElement;
    const initial = field.value;
    await fireEvent.change(field, { target: { value: "Custom value" } });
    await waitFor(() => expect(pluginEngine.plugins.find((p) => p.id === "context-actions")?.settings.tip).toBe("Custom value"));
    await fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    await open();
    expect((await screen.findByRole("textbox") as HTMLInputElement).value).toBe("Custom value");
    await fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe(initial));
  });

  it("restores the real checkbox after cancelling a dependency confirmation", async () => {
    await pluginEngine.init();
    await pluginEngine.installFromSource('// @id dep-child\n// @name Зависимый\n// @requires inline-calc\nreturn {};', ["ui"], false);
    render(PluginsModal, { props: { onclose: vi.fn() } });
    const child = screen.getByRole("checkbox", { name: "Включить Зависимый" }) as HTMLInputElement;
    await fireEvent.click(child);
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(child.checked).toBe(false);
    await fireEvent.click(child);
    await fireEvent.click(screen.getByRole("button", { name: "Включить всё" }));
    await waitFor(() => expect(pluginEngine.activeCount).toBe(2));
    expect(child.checked).toBe(true);
  });

  it("asks before deleting a custom plugin and preserves it on cancellation", async () => {
    await pluginEngine.init();
    await pluginEngine.installFromSource('// @id delete-confirmation\n// @name Плагин для удаления\nreturn {};', ["ui"], false);
    render(ContextMenu);
    render(PluginsModal, { props: { onclose: vi.fn() } });
    const openDeleteMenu = async () => {
      await fireEvent.click(screen.getByRole("button", { name: "Ещё действия для Плагин для удаления" }));
      await fireEvent.click(await screen.findByRole("menuitem", { name: "Удалить" }));
    };

    await openDeleteMenu();
    expect(screen.getByRole("alertdialog").textContent).toContain("Плагин для удаления");
    await fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
    expect(pluginEngine.plugins.some((plugin) => plugin.id === "delete-confirmation")).toBe(true);

    await openDeleteMenu();
    await fireEvent.click(screen.getByRole("button", { name: "Удалить плагин" }));
    await waitFor(() => expect(pluginEngine.plugins.some((plugin) => plugin.id === "delete-confirmation")).toBe(false));
  });

  it("restores the checkbox after a failed settings write", async () => {
    await openExample();
    const sw = await screen.findByRole("checkbox", { name: "Подсказка в группах" }) as HTMLInputElement;
    vi.spyOn(api, "pluginsSetSetting").mockRejectedValueOnce(new Error("save failed"));
    await fireEvent.click(sw);
    await waitFor(() => expect(toastState.text).toBe("save failed"));
    expect(sw.checked).toBe(true);
  });

  it("restores the checkbox after a failed safe mode write", async () => {
    await openExample();
    const safe = screen.getByRole("checkbox", { name: "Безопасный режим" }) as HTMLInputElement;
    vi.spyOn(api, "pluginsSetSafeMode").mockRejectedValueOnce(new Error("safe mode failed"));
    await fireEvent.click(safe);
    await waitFor(() => expect(toastState.text).toBe("safe mode failed"));
    expect(safe.checked).toBe(false);
  });

  it("returns focus and scroll to the original card after closing each detail view", async () => {
    const close = vi.fn();
    render(PluginsModal, { props: { onclose: close } });
    const body = document.querySelector<HTMLElement>(".pm-body")!;
    const card = screen.getByRole("checkbox", { name: "Включить Калькулятор и конвертер" }).closest(".pm-card")!;
    const settings = card.querySelector<HTMLButtonElement>(".pm-card-actions button")!;
    body.scrollTop = 150;
    settings.focus();
    await fireEvent.click(settings);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Назад" }));
    expect(body.scrollTop).toBe(0);
    await fireEvent.keyDown(window, { key: "Escape" });
    const restored = screen.getByRole("checkbox", { name: "Включить Калькулятор и конвертер" }).closest(".pm-card")!;
    expect(document.activeElement).toBe(restored.querySelector(".pm-card-actions button"));
    expect(body.scrollTop).toBe(150);
    await fireEvent.keyDown(window, { key: "Escape", repeat: true });
    expect(close).not.toHaveBeenCalled();
    await fireEvent.click(restored.querySelector(".pm-perm-summary")!);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Назад" }));
    await fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    const again = screen.getByRole("checkbox", { name: "Включить Калькулятор и конвертер" }).closest(".pm-card")!;
    expect(document.activeElement).toBe(again.querySelector(".pm-perm-summary"));
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports a failed startup after install and reactivation", async () => {
    render(PluginsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));
    await fireEvent.input(screen.getByPlaceholderText(/my-plugin/), {
      target: { value: '// @id startup-fail\n// @name Сбой\n// @permissions ui\nthrow new Error("bad startup");' },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    const input = await screen.findByRole("checkbox", { name: "Включить Сбой" }) as HTMLInputElement;
    expect(toastState.kind).toBe("error");
    expect(toastState.text).toMatch(/не удалось запустить/i);
    expect(input.checked).toBe(false);
    const seq = toastState.seq;
    await fireEvent.click(input);
    await waitFor(() => expect(toastState.seq).toBeGreaterThan(seq));
    expect(toastState.text).toMatch(/не удалось запустить/i);
    expect(toastState.kind).toBe("error");
    expect(input.checked).toBe(false);
  });

  it("keeps simultaneous permission changes and lets the user clear an empty search", async () => {
    render(PluginsModal, { props: { onclose: vi.fn() } });
    const input = screen.getByRole("searchbox");
    await fireEvent.input(input, { target: { value: "missing-xyz" } });
    await fireEvent.click(screen.getByRole("button", { name: "Сбросить поиск" }));
    const card = screen.getByText("Статистика сообщения").closest(".pm-card")!;
    await fireEvent.click(card.querySelector(".pm-perm-summary")!);
    const checkboxes = [...document.querySelectorAll<HTMLInputElement>(".pm-perm-row input")].filter((el) => !el.disabled);
    expect(checkboxes).toHaveLength(2);
    await Promise.all(checkboxes.map((input) => fireEvent.click(input)));
    await waitFor(() => expect(pluginEngine.plugins.find((p) => p.id === "msg-stats")?.grantedPermissions).toEqual(["ui"]));
  });

  it("keeps the latest file selection when an earlier read resolves late", async () => {
    render(PluginsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));
    const field = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    let finish!: (text: string) => void;
    const slow = { size: 42, text: () => new Promise<string>((resolve) => { finish = resolve; }) };
    await fireEvent.change(field, { target: { files: [slow] } });
    await fireEvent.change(field, { target: { files: [{ size: 300000 }] } });
    finish("stale file");
    await Promise.resolve();
    expect(screen.getByText(/Файл превышает/)).toBeTruthy();
    expect((screen.getByLabelText("Код плагина") as HTMLTextAreaElement).value).toBe("");
    await fireEvent.change(field, { target: { files: [{ size: 10, text: async () => { throw new Error("read failed"); } }] } });
    expect(await screen.findByText(/Не удалось прочитать файл/)).toBeTruthy();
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
    expect(
      (screen.getByRole("checkbox", { name: "Отправка и изменение сообщений" }) as HTMLInputElement)
        .checked,
    ).toBe(false);

    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    await new Promise((r) => setTimeout(r, 30));

    expect(pluginEngine.plugins.find((p) => p.id === "custom-hi")?.enabled).toBe(true);
    expect(pluginEngine.plugins.find((p) => p.id === "custom-hi")?.grantedPermissions).toEqual(["ui"]);
    expect(screen.getByText("Приветствие")).toBeTruthy();

    const safeSwitch = screen.getByTitle("Отключает выполнение всех плагинов без удаления").querySelector("input")!;
    await fireEvent.click(safeSwitch);
    await new Promise((r) => setTimeout(r, 20));
    expect(pluginEngine.safeMode).toBe(true);
  });

  it("shows an actionable error with Retry when loading plugin settings fails instead of empty-settings copy (R29-2)", async () => {
    await pluginEngine.init();
    await pluginEngine.installFromSource(example);

    const loadSpy = vi
      .spyOn(pluginEngine, "loadPluginSettingsSchema")
      .mockResolvedValueOnce({ ok: false, error: "Песочница не ответила вовремя" });

    render(PluginsModal, { props: { onclose: vi.fn() } });
    const card = screen.getByRole("checkbox", { name: "Включить Быстрые команды" }).closest(".pm-card")!;
    await fireEvent.click(card.querySelector(".pm-settings-btn")!);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Песочница не ответила вовремя");
    expect(screen.queryByText("У этого плагина нет настраиваемых параметров.")).toBeNull();

    loadSpy.mockRestore();
    await fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByRole("textbox", { name: "Текст подсказки" })).toBeTruthy();
  });

  it("does not require expanded-permission confirmation when updating an unchanged plugin with revoked grants, unless a new grant is selected (R29-3)", async () => {
    await pluginEngine.init();
    const src = `// @id perm-update-demo
// @name Обновление прав
// @version 1.0.0
// @permissions ui, messages.send
return { onSendMessage() { return { action: "default" }; } };`;
    await pluginEngine.installFromSource(src, ["ui", "messages.send"], true);
    await pluginEngine.setPermission("perm-update-demo", "messages.send", false);
    expect(pluginEngine.plugins.find((p) => p.id === "perm-update-demo")?.grantedPermissions).toEqual(["ui"]);

    render(PluginsModal, { props: { onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));
    const textarea = screen.getByPlaceholderText(/my-plugin/) as HTMLTextAreaElement;
    await fireEvent.input(textarea, { target: { value: src } });

    // Same manifest, messages.send stays unchecked -> no false expansion confirmation required
    expect(screen.getByText("Новых разрешений не запрошено.")).toBeTruthy();
    expect(screen.queryByText(/Подтвердить расширение прав/)).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Включить Обновление прав" })).toBeTruthy());
    expect(pluginEngine.plugins.find((p) => p.id === "perm-update-demo")?.grantedPermissions).toEqual(["ui"]);

    // Now re-grant messages.send during update -> confirmation IS required
    await fireEvent.click(screen.getByRole("button", { name: "Установить" }));
    await fireEvent.input(screen.getByPlaceholderText(/my-plugin/), { target: { value: src } });
    const sendGrantCheckbox = screen.getByRole("checkbox", { name: "Отправка и изменение сообщений" });
    await fireEvent.click(sendGrantCheckbox);

    expect(screen.getByText(/Подтвердить расширение прав \(1\)/)).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    expect(await screen.findByText(/Подтвердите изменения перед установкой/)).toBeTruthy();

    await fireEvent.click(screen.getByRole("checkbox", { name: /Подтвердить расширение прав \(1\)/ }));
    await fireEvent.click(screen.getByRole("button", { name: "Установить и включить" }));
    await waitFor(() =>
      expect(pluginEngine.plugins.find((p) => p.id === "perm-update-demo")?.grantedPermissions).toEqual([
        "ui",
        "messages.send",
      ]),
    );
  });
});
