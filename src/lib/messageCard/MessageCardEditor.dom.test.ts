import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import MessageCardEditor from "./MessageCardEditor.svelte";

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

afterEach(() => {
  cleanup();
});

describe("MessageCardEditor reactive prop updates", () => {
  it("updates controls when parent changes fixtureId or options without remounting, while preserving local edits between unchanged renders", async () => {
    const view = render(MessageCardEditor, {
      props: {
        fixtureId: "release-note",
        options: { theme: "light", background: "plain", anonymizeName: false, showReactions: true },
      },
    });
    await settle();

    const fixtureSelect = view.getByLabelText("Demo fixture") as HTMLSelectElement;
    const themeSelect = view.getByLabelText("Theme") as HTMLSelectElement;
    const bgSelect = view.getByLabelText("Background") as HTMLSelectElement;
    const anonNameCheckbox = view.getByLabelText("Anonymize author") as HTMLInputElement;
    const reactionsCheckbox = view.getByLabelText("Show reactions") as HTMLInputElement;

    expect(fixtureSelect.value).toBe("release-note");
    expect(themeSelect.value).toBe("light");
    expect(bgSelect.value).toBe("plain");
    expect(anonNameCheckbox.checked).toBe(false);
    expect(reactionsCheckbox.checked).toBe(true);

    // Local user edit should persist across unchanged parent rerenders.
    await fireEvent.change(themeSelect, { target: { value: "dark" } });
    await settle();
    expect(themeSelect.value).toBe("dark");

    await view.rerender({
      fixtureId: "release-note",
      options: { theme: "light", background: "plain", anonymizeName: false, showReactions: true },
    });
    await settle();
    expect(themeSelect.value).toBe("dark");

    // Parent changes fixtureId and options -> editor syncs immediately without remounting.
    await view.rerender({
      fixtureId: "weekend-plan",
      options: { theme: "dark", background: "gradient", anonymizeName: true, showReactions: false },
    });
    await settle();
    expect(fixtureSelect.value).toBe("weekend-plan");
    expect(themeSelect.value).toBe("dark");
    expect(bgSelect.value).toBe("gradient");
    expect(anonNameCheckbox.checked).toBe(true);
    expect(reactionsCheckbox.checked).toBe(false);

    // Changing back to another theme updates immediately again.
    await view.rerender({
      fixtureId: "weekend-plan",
      options: { theme: "light", background: "dots", anonymizeName: false, showReactions: true },
    });
    await settle();
    expect(themeSelect.value).toBe("light");
    expect(bgSelect.value).toBe("dots");
    expect(anonNameCheckbox.checked).toBe(false);
    expect(reactionsCheckbox.checked).toBe(true);
  });
});
