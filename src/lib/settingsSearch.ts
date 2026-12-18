/** Keep settings filtering independent of rendered visibility. Collapsed
 * panels, closed details and inactive tabs are still searchable by label. */
export function normalizeSettingsText(text: string) {
  return text.toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ").trim();
}

/** Resolve text-node mutations back to their owning searchable settings card. */
export function settingsSectionForMutation(target: Node): HTMLElement | null {
  const element = target instanceof HTMLElement ? target : target.parentElement;
  return element?.closest<HTMLElement>(".stage-panel > .stage-section") ?? null;
}

export function settingsTabsToRender<T extends string>(
  activeTab: T,
  searching: boolean,
  probeTab: T | null,
  matchedTabs: readonly T[],
  retainedTabs: readonly T[] = [],
): T[] {
  const tabs = new Set<T>([activeTab]);
  if (searching) {
    for (const tab of matchedTabs) tabs.add(tab);
    if (probeTab) tabs.add(probeTab);
    for (const tab of retainedTabs) tabs.add(tab);
  }
  return [...tabs];
}

/** Draft forms kept mounted from another tab still belong to that tab's search index. */
export function settingsSectionsToIndexForTab<T extends string>(
  tab: T,
  newlyMounted: readonly HTMLElement[],
  mounted: readonly HTMLElement[],
): HTMLElement[] {
  const searchKey = tab === "tools" ? "tools-translation" : tab === "memory" ? "memory-network" : null;
  const retained = searchKey
    ? mounted.filter((section) => section.querySelector(`[data-search-key="${searchKey}"]`))
    : [];
  return [...new Set([...newlyMounted, ...retained])];
}

/** Cache text per settings card so typing does not remount every inactive tab. */
export function indexSettingsSections(
  container: HTMLElement,
  scope?: readonly HTMLElement[],
): string[] {
  const attributes = ["aria-label", "title", "placeholder", "data-search-notes"];
  const index: string[] = [];
  for (const section of scope ?? container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")) {
    if (!container.contains(section)) continue;
    const parts = [section.textContent ?? ""];
    for (const attribute of attributes) {
      const value = section.getAttribute(attribute);
      if (value) parts.push(value);
    }
    for (const el of section.querySelectorAll<HTMLElement>("[aria-label], [title], [placeholder], [data-search-notes]")) {
      for (const attribute of attributes) {
        const value = el.getAttribute(attribute);
        if (value) parts.push(value);
      }
    }
    index.push(normalizeSettingsText(parts.join(" ")));
  }
  return index;
}

export function countIndexedSettingsSections(index: readonly string[], query: string): number {
  if (!query) return index.length;
  return index.reduce((count, text) => count + Number(text.includes(query)), 0);
}

function matches(root: HTMLElement, query: string): boolean {
  if (normalizeSettingsText(root.textContent ?? "").includes(query)) return true;
  // Labels on controls can differ from the shorter, visible group title.
  // Never read input values, password fields or user-entered drafts here.
  const attributes = ["aria-label", "title", "placeholder", "data-search-notes"];
  const searchable = (el: HTMLElement) => attributes.some((attribute) => {
    const label = el.getAttribute(attribute);
    return label && normalizeSettingsText(label).includes(query);
  });
  if (searchable(root)) return true;
  for (const el of root.querySelectorAll<HTMLElement>("[aria-label], [title], [placeholder], [data-search-notes]")) {
    if (searchable(el)) return true;
  }
  return false;
}

export function settingsSearchHint(container: HTMLElement, query: string) {
  for (const field of container.querySelectorAll<HTMLElement>("[data-search-hint][data-search-notes]")) {
    if (normalizeSettingsText(field.dataset.searchNotes ?? "").includes(query)) {
      return field.dataset.searchHint ?? "";
    }
  }
  return "";
}

export function filterSettingsSections(
  container: HTMLElement,
  query: string,
  onlyHidden = false,
  scope?: readonly HTMLElement[],
) {
  let count = 0;
  const open: Record<string, boolean> = {};
  // Translation and other child forms have their own internal sections.
  // A result is a top-level card, even if several child controls match.
  for (const section of scope ?? container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")) {
    if (!container.contains(section)) continue;
    if (onlyHidden && section.style.display !== "none") {
      count++;
      continue;
    }
    const match = !query || matches(section, query);
    section.style.display = match ? "" : "none";
    if (match && query) count++;
    for (const block of section.querySelectorAll<HTMLElement>("[data-search-key], details")) {
      // Privacy headings are adjacent to their collapsible panels.
      const heading = block.previousElementSibling;
      const hit = query && match && (matches(block, query) ||
        (heading instanceof HTMLElement && heading.matches(".ghost-master-row, .pref-details-summary") && matches(heading, query)));
      if (hit && block.dataset.searchKey) open[block.dataset.searchKey] = true;
      if (!(block instanceof HTMLDetailsElement)) continue;
      if (hit && !block.open) {
        block.open = true;
        block.dataset.searchOpened = "1";
      } else if (!hit && block.dataset.searchOpened) {
        block.open = false;
        delete block.dataset.searchOpened;
      }
    }
  }
  return { count, open };
}

// Resolve targets on demand. Fields and descriptions in an open form may
// change while the user types, so never store a snapshot of its contents.
export function jumpToSettingsMatch(container: HTMLElement, query: string, backwards = false) {
  const candidates = new Set<HTMLElement>();
  const aliases = new Set<HTMLElement>();
  for (const section of container.querySelectorAll<HTMLElement>(".stage-panel > .stage-section")) {
    if (section.style.display === "none") continue;
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const el = node instanceof HTMLElement ? node : node.parentElement;
      if (!el) continue;
      // A button's accessible name can span multiple child text nodes.
      const hit = node.nodeType === Node.TEXT_NODE
        ? !el.matches("textarea") && normalizeSettingsText(node.textContent ?? "").includes(query)
        : ["aria-label", "title", "placeholder"].some((name) => normalizeSettingsText(el.getAttribute(name) ?? "").includes(query)) ||
          (el.matches("button, [role=button], summary, .pref-title") && normalizeSettingsText(el.textContent ?? "").includes(query));
      const alias = !hit && normalizeSettingsText(el.dataset.searchNotes ?? "").includes(query);
      if ((!hit && !alias) || el.closest("[inert], [hidden], details:not([open])")) continue;
      const target = el.closest<HTMLElement>(".pref-row, .net-switch-label, button, select, textarea, label, summary, .pref-stack, .acc-head")
        ?? el.querySelector<HTMLElement>(".acc-trigger") ?? el;
      (hit ? candidates : aliases).add(target);
    }
  }
  const hits = [...(candidates.size ? candidates : aliases)];
  const previous = container.querySelector<HTMLElement>("[data-search-hit]");
  const index = previous ? hits.indexOf(previous) : -1;
  const step = backwards ? -1 : 1;
  const position = index < 0 ? backwards ? hits.length - 1 : 0 : (index + step + hits.length) % hits.length;
  previous?.removeAttribute("data-search-hit");
  const next = hits[position];
  if (!next) return false;
  next.dataset.searchHit = "";
  const stage = container.getBoundingClientRect();
  const bounds = next.getBoundingClientRect();
  container.scrollTop += bounds.top - stage.top - Math.max(12, (stage.height - bounds.height) / 2);
  return true;
}
