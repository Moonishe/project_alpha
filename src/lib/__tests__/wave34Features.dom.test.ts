import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import ForwardPicker from "../ForwardPicker.svelte";
import PrivacySecuritySection from "../PrivacySecuritySection.svelte";
import QuickSwitcherModal from "../QuickSwitcherModal.svelte";
import TranslationSettingsSection from "../TranslationSettingsSection.svelte";
import { makeDialog, makeSettings } from "../test-setup/fixtures";
import { callsOf, deferredInvoke, resetTauriMock } from "../test-setup/tauri";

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
    // Keys are masked by default (R40-1); reveal before inspecting.
    await fireEvent.click(getByText("Показать / Изменить"));
    const keyArea = container.querySelector("#tr-llm-keys") as HTMLTextAreaElement;
    expect(keyArea.value).toBe("sk-openai-dummy-key");

    await fireEvent.change(providerSelect, { target: { value: "groq" } });
    // Switching provider auto-remasks; reveal to confirm Groq starts empty.
    await fireEvent.click(getByText("Показать / Изменить"));
    expect((container.querySelector("#tr-llm-keys") as HTMLTextAreaElement).value).toBe("");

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
    localStorage.setItem("project_alpha.recentForwards.v1:slot1", JSON.stringify([20]));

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
      el.textContent?.includes("Перевод сообщений"),
    );
    expect(item).toBeTruthy();
    await fireEvent.click(item!);
    expect(onopensettings).toHaveBeenCalledWith("tools");
  });

  it("preserves unsaved LLM provider drafts when switching back and renders opus bitrate error", async () => {
    const bitrateReq = deferredInvoke("set_voice_bitrate");
    const base = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmModel: "gpt-4o-mini",
      llmBaseUrl: "https://api.openai.com/v1/chat/completions",
      llmApiKeys: "sk-openai-saved",
    });
    const { container, getByText } = render(TranslationSettingsSection, {
      props: { privacy: base },
    });

    const providerSelect = container.querySelector('select[aria-label="LLM Провайдер"]') as HTMLSelectElement;
    await fireEvent.click(getByText("Показать / Изменить"));
    const keyArea = container.querySelector("#tr-llm-keys") as HTMLTextAreaElement;
    await fireEvent.input(keyArea, { target: { value: "sk-openai-unsaved-draft" } });
    await fireEvent.change(providerSelect, { target: { value: "groq" } });
    await fireEvent.click(getByText("Показать / Изменить"));
    expect((container.querySelector("#tr-llm-keys") as HTMLTextAreaElement).value).toBe("");

    await fireEvent.change(providerSelect, { target: { value: "openai" } });
    await fireEvent.click(getByText("Показать / Изменить"));
    expect((container.querySelector("#tr-llm-keys") as HTMLTextAreaElement).value).toBe("sk-openai-unsaved-draft");

    const opusSelect = container.querySelector('select[aria-label="Битрейт голосовых"]') as HTMLSelectElement;
    await fireEvent.change(opusSelect, { target: { value: "64" } });
    bitrateReq.reject(new Error("bitrate boom"));
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("bitrate boom");
    });
    expect(opusSelect.value).toBe("32");

    // Success path must retain the saved bitrate even when onprivacyUpdated is omitted.
    const bitrateOk = deferredInvoke("set_voice_bitrate");
    await fireEvent.change(opusSelect, { target: { value: "48" } });
    bitrateOk.resolve(makeSettings({ ...base, voiceBitrateKbps: 48 }));
    await vi.waitFor(() => {
      expect(opusSelect.disabled).toBe(false);
    });
    expect(opusSelect.value).toBe("48");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows loading state in PrivacySecuritySection instead of false 'Rust PIN не задан' while status loads", async () => {
    const statusReq = deferredInvoke("security_status");

    const { container } = render(PrivacySecuritySection, {
      props: {
        privacy: makeSettings(),
        accounts: [],
        onprivacyUpdated: vi.fn(),
        onsecurityUpdated: vi.fn(),
      },
    });

    expect(container.textContent).toContain("Проверка статуса Rust PIN");
    expect(container.textContent).not.toContain("Rust PIN не задан");

    statusReq.resolve({
      hasPin: false,
      hasPanicPin: false,
      hiddenSlots: [],
      safeSlot: null,
      autoHideTimeoutSec: 120,
      hideNotifications: true,
      hideSettingsWhenMasked: true,
      revealed: false,
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Rust PIN не задан");
    });
    expect(callsOf("security_status")).toHaveLength(1);
  });
});
