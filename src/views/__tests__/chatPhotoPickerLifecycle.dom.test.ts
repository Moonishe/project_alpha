import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent } from "@testing-library/svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
import { activateAccount } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { callsOf, deferredInvoke, stubCommand } from "../../lib/test-setup/tauri";
import { settings } from "../../lib/settings.svelte";

async function startRead(names = ["photo.jpg"]) {
  settings.photoPickerPlus = true;
  stubCommand("list_local_media_folders", [
    { id: "pictures", name: "Pictures", path: "C:/Demo", kind: "pictures", count: names.length },
  ]);
  stubCommand("list_local_media", names.map((name) => ({
    path: "C:/Demo/" + name, name, ext: "jpg", mime: "image/jpeg",
    size: 4, modifiedMs: 1700000000000, isVideo: false, folderName: "Pictures",
  })));
  stubCommand("read_local_media_bytes", () => new ArrayBuffer(4));
  stubCommand("local_media_thumb", null);
  const pending = deferredInvoke<ArrayBuffer>("read_local_media_bytes");
  mountChat({ slot: "111" });
  await settle();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    document.querySelector<HTMLButtonElement>("button.attach")!.click();
  } finally {
    vi.unstubAllGlobals();
  }
  await settle();
  for (const tile of document.querySelectorAll(".pp-tile")) await fireEvent.click(tile);
  await fireEvent.click(document.querySelector(".pp-foot-right .primary")!);
  await settle();
  expect(callsOf("read_local_media_bytes")).toHaveLength(names.length);
  return pending;
}

afterEach(cleanup);

describe("photo picker confirmation in Chat", () => {
  it("keeps both selected photos when adding another attachment to the preview", async () => {
    const read = await startRead(["a.jpg", "b.jpg"]);
    read.resolve(new ArrayBuffer(4));
    await settle();
    const items = () => document.querySelectorAll(".sendfiles .items .item");
    expect(items()).toHaveLength(2);
    const input = document.querySelector<HTMLInputElement>("input.file-input")!;
    const browse = vi.spyOn(input, "click");
    await fireEvent.click(document.querySelector(".sendfiles .actions .add")!);
    expect(browse).toHaveBeenCalledOnce();
    await fireEvent.change(input, { target: { files: [new File(["extra"], "more.txt")] } });
    await settle();
    expect(items()).toHaveLength(3);
    expect(items()[2].textContent).toContain("more.txt");
  });

  it("discards the late selection after a round trip to another account", async () => {
    const read = await startRead();
    activateAccount("222");
    activateAccount("111");
    read.resolve(new ArrayBuffer(4));
    await settle();
    expect(!!document.querySelector(".sendfiles")).toBe(false);
  });

  it("ignores a file that became empty after the folder was listed", async () => {
    const read = await startRead();
    read.resolve(new ArrayBuffer(0));
    await settle();
    expect(!!document.querySelector(".sendfiles")).toBe(false);
  });
});
