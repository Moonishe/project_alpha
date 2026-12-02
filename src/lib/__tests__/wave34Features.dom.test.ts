import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import TranslationSettingsSection from "../TranslationSettingsSection.svelte";
import { makeDialog, makeSettings } from "../test-setup/fixtures";
import { callsOf, resetTauriMock } from "../test-setup/tauri";

beforeEach(() => {
  localStorage.clear();
  resetTauriMock();
});

afterEach(() => {
  cleanup();
});

describe("Wave 3 & 4 UI controls", () => {
  it("saves translation and LLM settings via IPC", async () => {
    const { container, getByText } = render(TranslationSettingsSection, {
      props: {
        privacy: makeSettings(),
      },
    });
    const engineSelect = container.querySelector('select[aria-label="Движок перевода"]') as HTMLSelectElement;
    await fireEvent.change(engineSelect, { target: { value: "llm" } });
    await fireEvent.click(getByText("Сохранить переводчик"));
    expect(callsOf("set_translation_settings")).toHaveLength(1);
  });

  it("clears old LLM API key, model, and baseUrl when switching LLM provider", async () => {
    const base = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmBaseUrl: "https://api.openai.com/v1/chat/completions",
      llmApiKeys: "sk-openai-dummy-key",
    });
    const { container, getByText } = render(TranslationSettingsSection, {
      props: { privacy: base },
    });

    const providerSelect = container.querySelector('select[aria-label="LLM Провайдер"]') as HTMLSelectElement;
    const keyArea = container.querySelector("textarea.tr-area") as HTMLTextAreaElement;
    expect(keyArea.value).toBe("sk-openai-dummy-key");

    await fireEvent.change(providerSelect, { target: { value: "groq" } });
    expect(keyArea.value).toBe("");

    await fireEvent.click(getByText("Сохранить переводчик"));
    const sent = callsOf("set_translation_settings");
    expect(sent).toHaveLength(1);
    expect(sent[0].args[0]).toMatchObject({
      llmProvider: "groq",
      llmApiKeys: "",
      llmModel: "",
      llmBaseUrl: "",
    });
  });

  it("shows recent forward targets tab in ForwardPicker", async () => {
    const alice = makeDialog({ id: 10, title: "Alice" });
    const bob = makeDialog({ id: 20, title: "Bob" });
    localStorage.setItem("kyus.recentForwards.v1:slot1", JSON.stringify([20]));

    const onpick = vi.fn();
    const { getByText } = render(ForwardPicker, {
      props: {
        dialogs: [alice, bob],
        activeSlot: "slot1",
        onpick,
        onclose: vi.fn(),
      },
    });

    await fireEvent.click(getByText("Недавние (1)"));
    expect(document.body.textContent).toContain("Bob");
  });

  it("searches settings entries in QuickSwitcherModal and jumps to tab", async () => {
    const onopensettings = vi.fn();
    const { container } = render(QuickSwitcherModal, {
      props: {
        dialogs: [],
        folders: [],
        accounts: [],
        activeSlot: "slot1",
        theme: "dark",
        onclose: vi.fn(),
        onopenchat: vi.fn(),
        onselectfolder: vi.fn(),
        onswitchaccount: vi.fn(),
        onopensaved: vi.fn(),
        onopensettings,
        onopencontacts: vi.fn(),
        onopencleaner: vi.fn(),
        ontoggletheme: vi.fn(),
      },
    });

    const input = container.querySelector('input[type="search"]') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: "llm" } });
    const item = [...container.querySelectorAll<HTMLButtonElement>(".qs-item")].find((el) =>
      el.textContent?.includes("Переводчик"),
    );
    expect(item).toBeTruthy();
    await fireEvent.click(item!);
    expect(onopensettings).toHaveBeenCalledWith("tools");
  });
});
