import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
import PhotoPickerModal from "../PhotoPickerModal.svelte";
import { settings } from "../settings.svelte";
import { callsOf, stubCommand } from "../test-setup/tauri";

async function settle() {
  for (let i = 0; i < 6; i += 1) await tick();
}

afterEach(() => {
  cleanup();
  settings.photoPickerCustomFolders = [];
});

it.each([
  ["c:/Demo/./Album/", "C:/Demo/Album"],
  ["C:/Demo/Other/../Album", "C:/Demo/Album"],
  ["D:/Demo/../../", "D:/"],
])("selects and forgets %s when the picker returns %s", async (typed, canonical) => {
  settings.photoPickerCustomFolders = [];
  stubCommand("list_local_media_folders", (args: unknown[]) => {
    const { customFolders = [] } = args[0] as { customFolders?: string[] };
    return customFolders.length ? [
      { id: "custom:demo", name: "Demo", path: canonical, kind: "custom", count: 0 },
    ] : [];
  });
  stubCommand("list_local_media", []);
  render(PhotoPickerModal, { props: { onpick: vi.fn(), onbrowse: vi.fn(), onclose: vi.fn() } });
  await settle();
  await fireEvent.click(document.querySelector(".pp-add-folder-btn")!);
  await fireEvent.input(document.querySelector(".pp-add-folder-form input")!, { target: { value: typed } });
  await fireEvent.submit(document.querySelector("form.pp-add-folder-form")!);
  await settle();
  expect(settings.photoPickerCustomFolders).toEqual([typed]);
  expect(callsOf("list_local_media").at(-1)?.args[0]).toMatchObject({ folderPaths: [canonical] });
  const selectedFolderTab = document.querySelector<HTMLButtonElement>(
    '.pp-folders [role="tab"][data-folder-id="custom:demo"]',
  );
  expect(selectedFolderTab?.getAttribute("aria-selected")).toBe("true");
  expect(document.querySelector(".pp-folders .pp-folder-remove")).toBeNull();
  expect(document.querySelector(".pp-folder-actions .pp-folder-remove")).not.toBeNull();
  expect(document.querySelector('.pp-folders [role="tab"][data-folder-id="custom:demo"]')).not.toBeNull();
  await fireEvent.click(document.querySelector(".pp-folder-remove")!);
  await settle();
  expect(settings.photoPickerCustomFolders).toEqual([]);
  expect(document.querySelector('.pp-folders [role="tab"][data-folder-id="custom:demo"]')).toBeNull();
});
