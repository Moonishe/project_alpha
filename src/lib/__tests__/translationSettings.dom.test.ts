import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import TranslationSettingsSection from "../TranslationSettingsSection.svelte";
import { makeSettings } from "../test-setup/fixtures";
import { callsOf, stubCommand } from "../test-setup/tauri";

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("TranslationSettingsSection LLM key masking (R40-1)", () => {
  it("does not delete the saved OpenAI key after editing another provider draft", async () => {
    const privacy = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmApiKeys: "sk-openai-saved",
      llmModel: "gpt-4o-mini",
    });
    const view = render(TranslationSettingsSection, { props: { privacy, open: true } });
    await settle();

    const providerSelect = view.getByLabelText("LLM Провайдер") as HTMLSelectElement;
    await fireEvent.change(providerSelect, { target: { value: "gemini" } });
    await fireEvent.click(view.getByRole("button", { name: "Показать или изменить API-ключи LLM" }));
    const keys = view.container.querySelector<HTMLTextAreaElement>("#tr-llm-keys")!;
    await fireEvent.input(keys, { target: { value: "AIza-gemini-draft" } });
    await fireEvent.change(providerSelect, { target: { value: "openai" } });
    await settle();

    await fireEvent.click(view.getByRole("button", { name: "Сохранить переводчик" }));
    const args = callsOf("set_translation_settings")[0].args[0] as { llmApiKeys: string; llmProvider: string };
    expect(args.llmProvider).toBe("openai");
    expect(args.llmApiKeys).toBe("sk-openai-saved");
  });

  it("keeps a vaulted OpenAI key when another provider draft is edited and discarded", async () => {
    const privacy = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmApiKeys: "",
      hasLlmApiKeys: true,
      llmModel: "gpt-4o-mini",
    });
    const view = render(TranslationSettingsSection, { props: { privacy, open: true } });
    await settle();

    const providerSelect = view.getByLabelText("LLM Провайдер") as HTMLSelectElement;
    await fireEvent.change(providerSelect, { target: { value: "gemini" } });
    await fireEvent.click(view.getByRole("button", { name: "Показать или изменить API-ключи LLM" }));
    const keys = view.container.querySelector<HTMLTextAreaElement>("#tr-llm-keys")!;
    await fireEvent.input(keys, { target: { value: "AIza-gemini-draft" } });
    await fireEvent.change(providerSelect, { target: { value: "openai" } });
    await settle();

    await fireEvent.click(view.getByRole("button", { name: "Сохранить переводчик" }));
    const args = callsOf("set_translation_settings")[0].args[0] as { llmApiKeys: string; llmProvider: string };
    expect(args.llmProvider).toBe("openai");
    expect(args.llmApiKeys).toBe("__KEEP__");
  });

  it("masks saved LLM API keys by default, reveals multiline editor on demand, preserves drafts, and auto-remasks on provider change or close", async () => {
    const privacy = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmApiKeys: "sk-secret-alpha-111\nsk-secret-beta-222",
      llmModel: "gpt-4o-mini",
    });

    const view = render(TranslationSettingsSection, {
      props: { privacy, open: true },
    });
    await settle();

    // Masked by default: raw secrets must not appear in DOM.
    expect(view.container.querySelector("textarea#tr-llm-keys")).toBeNull();
    expect(view.container.textContent).not.toContain("sk-secret-alpha-111");
    expect(view.container.textContent).not.toContain("sk-secret-beta-222");
    expect(view.container.textContent).toContain("сохранено ключей: 2");

    // Explicit "Показать / Изменить" reveals multiline textarea with full keys.
    const revealBtn = view.getByRole("button", { name: "Показать или изменить API-ключи LLM" });
    expect(revealBtn.textContent).toContain("Показать / Изменить");
    await fireEvent.click(revealBtn);
    await settle();

    const textarea = view.container.querySelector<HTMLTextAreaElement>("textarea#tr-llm-keys")!;
    expect(textarea).not.toBeNull();
    expect(textarea.value).toBe("sk-secret-alpha-111\nsk-secret-beta-222");

    // Multiline edit preserved in provider draft.
    await fireEvent.input(textarea, { target: { value: "sk-new-line-1\nsk-new-line-2\nsk-new-line-3" } });
    await settle();

    // Switching LLM provider auto-remasks keys.
    const llmSelect = view.getByLabelText("LLM Провайдер") as HTMLSelectElement;
    await fireEvent.change(llmSelect, { target: { value: "gemini" } });
    await settle();
    expect(view.container.querySelector("textarea#tr-llm-keys")).toBeNull();
    expect(view.container.textContent).toContain("API-ключи не заданы");

    // Switching back to OpenAI stays masked with updated count, and revealing restores multiline draft.
    await fireEvent.change(llmSelect, { target: { value: "openai" } });
    await settle();
    expect(view.container.querySelector("textarea#tr-llm-keys")).toBeNull();
    expect(view.container.textContent).toContain("сохранено ключей: 3");
    await fireEvent.click(view.getByRole("button", { name: "Показать или изменить API-ключи LLM" }));
    await settle();
    expect(view.container.querySelector<HTMLTextAreaElement>("textarea#tr-llm-keys")!.value).toBe(
      "sk-new-line-1\nsk-new-line-2\nsk-new-line-3",
    );

    // Closing the section (open = false) auto-remasks immediately.
    await view.rerender({ privacy, open: false });
    await settle();
    expect(view.container.querySelector("textarea#tr-llm-keys")).toBeNull();
    expect(view.container.textContent).not.toContain("sk-new-line-1");
  });

  it("shows vaulted status when backend redacts plaintext LLM keys and sets hasLlmApiKeys", async () => {
    const privacy = makeSettings({
      translationProvider: "llm",
      llmProvider: "openai",
      llmApiKeys: "",
      hasLlmApiKeys: true,
      llmModel: "gpt-4o-mini",
    });

    const view = render(TranslationSettingsSection, {
      props: { privacy, open: true },
    });
    await settle();

    expect(view.container.textContent).toContain("ключ сохранён в хранилище");
    expect(view.container.textContent).not.toContain("API-ключи не заданы");

    // Saving unrelated settings without editing masked key sends KEEP_SECRET_SENTINEL ("__KEEP__").
    stubCommand("set_translation_settings", (args: unknown[]) => ({
      ...privacy,
      ...((args[0] as { settings?: Record<string, unknown> })?.settings ?? {}),
      llmApiKeys: "",
      hasLlmApiKeys: true,
    }));
    await fireEvent.click(view.getByRole("button", { name: "Сохранить переводчик" }));
    await settle();
    const saveCall = callsOf("set_translation_settings")[0];
    expect(saveCall).toBeTruthy();
    expect(JSON.stringify(saveCall.args)).toContain('"llmApiKeys":"__KEEP__"');
  });
});
