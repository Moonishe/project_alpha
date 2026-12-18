import { describe, expect, it } from "vitest";
import { countIndexedSettingsSections, indexSettingsSections, settingsSectionForMutation, settingsSectionsToIndexForTab, settingsTabsToRender } from "../settingsSearch";

describe("settingsTabsToRender", () => {
  it("mounts only the active tab during normal browsing", () => {
    expect(settingsTabsToRender("privacy", false, "memory", ["tools"], ["memory"]))
      .toEqual(["privacy"]);
  });

  it("keeps the active tab, current probe, matching tabs and edited drafts during search", () => {
    expect(settingsTabsToRender("privacy", true, "memory", ["tools", "privacy"], ["tools", "account"]))
      .toEqual(["privacy", "tools", "memory", "account"]);
  });

  it("limits an in-progress search to one unmatched probe at a time", () => {
    expect(settingsTabsToRender("privacy", true, "appearance", [], []))
      .toEqual(["privacy", "appearance"]);
  });
});

describe("settings search text index", () => {
  it("resolves character-data mutations to their owning settings card", () => {
    const container = document.createElement("div");
    container.innerHTML = `<div class="stage-panel"><section class="stage-section"><div data-search-key="tools-translation"><span>Before</span></div></section></div>`;
    const section = container.querySelector<HTMLElement>(".stage-section")!;
    const text = section.querySelector("span")!.firstChild!;

    const beforeMutation = indexSettingsSections(container, [section]);
    expect(countIndexedSettingsSections(beforeMutation, "before")).toBe(1);

    text.textContent = "After";
    const changedSection = settingsSectionForMutation(text);
    expect(changedSection).toBe(section);
    expect(settingsSectionForMutation(section.querySelector("span")!)).toBe(section);
    expect(settingsSectionForMutation(container)).toBeNull();

    const afterMutation = indexSettingsSections(container, [changedSection!]);
    expect(countIndexedSettingsSections(afterMutation, "after")).toBe(1);
    expect(countIndexedSettingsSections(afterMutation, "before")).toBe(0);
  });

  it("includes a retained draft card when completing that tab's index", () => {
    const container = document.createElement("div");
    container.innerHTML = `<div class="stage-panel">
      <section class="stage-section"><div data-search-key="tools-translation">Перевод</div></section>
      <section class="stage-section"><div data-search-key="tools-plugins">Плагины</div></section>
      <section class="stage-section"><div data-search-key="memory-network">Прокси</div></section>
    </div>`;
    const sections = [...container.querySelectorAll<HTMLElement>(".stage-section")];

    const toolsIndex = indexSettingsSections(container, settingsSectionsToIndexForTab("tools", [sections[1]], sections));
    const memoryIndex = indexSettingsSections(container, settingsSectionsToIndexForTab("memory", [], sections));
    const privacyIndex = indexSettingsSections(container, settingsSectionsToIndexForTab("privacy", [], sections));
    expect(countIndexedSettingsSections(toolsIndex, "перевод")).toBe(1);
    expect(countIndexedSettingsSections(toolsIndex, "плагины")).toBe(1);
    expect(countIndexedSettingsSections(memoryIndex, "прокси")).toBe(1);
    expect(privacyIndex).toEqual([]);
  });

  it("indexes rendered labels and searchable attributes without reading field values", () => {
    const container = document.createElement("div");
    container.innerHTML = `<div class="stage-panel">
      <section class="stage-section">
        <span>Уведомления</span>
        <button aria-label="Настроить звук" title="Звуки"></button>
        <input placeholder="Имя прокси" value="secret draft" />
      </section>
      <section class="stage-section"><span>Хранилище</span></section>
    </div>`;

    const index = indexSettingsSections(container);
    expect(index).toHaveLength(2);
    expect(countIndexedSettingsSections(index, "звук")).toBe(1);
    expect(countIndexedSettingsSections(index, "уведомления")).toBe(1);
    expect(countIndexedSettingsSections(index, "хранилище")).toBe(1);
    expect(countIndexedSettingsSections(index, "secret draft")).toBe(0);
    expect(countIndexedSettingsSections(index, "")).toBe(2);
  });

  it("indexes only the supplied mounted sections", () => {
    const container = document.createElement("div");
    container.innerHTML = `<div class="stage-panel">
      <section class="stage-section"><span>Профиль</span></section>
      <section class="stage-section"><span>Сеть</span></section>
    </div>`;
    const sections = [...container.querySelectorAll<HTMLElement>(".stage-section")];

    expect(indexSettingsSections(container, [sections[1]])).toEqual(["сеть"]);
    expect(indexSettingsSections(container, [document.createElement("section")])).toEqual([]);
  });
});
