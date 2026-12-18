import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
vi.mock("@tauri-apps/api/core", async () => (await import("../test-setup/tauri")).tauriCoreMock());
import GiftPlate from "../GiftPlate.svelte";
import type { ProfileGift } from "../ipc";
import { callsOf, stubCommand } from "../test-setup/tauri";

const gift: ProfileGift = {
  key: "same", title: "Demo", number: null, artwork: null, animation: null, pattern: "100",
  patternAnimation: null, patternColor: null, textColor: null, modelRarity: null,
  symbolRarity: null, backdropRarity: null, issued: null, supply: null, date: 0,
  pinned: false, model: null, symbol: null, backdrop: null, center: null,
  edge: null, sender: null, senderId: null, anonymous: false, stars: null, slug: null,
};

async function settle() {
  for (let i = 0; i < 6; i += 1) await tick();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("loads a replacement pattern after a broken thumbnail for the same gift", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  stubCommand("profile_artwork", (args: unknown[]) => (args[0] as { documentId: string }).documentId + ".webp");
  const props = { gift, slot: "111", peerId: 7, current: () => true, play: false, allowMotion: false };
  const view = render(GiftPlate, { props });
  const thumbnail = () => document.querySelector<HTMLImageElement>(".motif-check");
  await settle();
  expect(thumbnail()?.src).toContain("100.webp");
  await fireEvent.error(thumbnail()!);
  await settle();
  expect(thumbnail()).toBeNull();
  await view.rerender({ ...props, gift: { ...gift, title: "Updated" } });
  await settle();
  expect(thumbnail()).toBeNull();
  expect(callsOf("profile_artwork")).toHaveLength(1);
  await view.rerender({ ...props, gift: { ...gift, pattern: "200" } });
  await settle();
  expect(thumbnail()?.src).toContain("200.webp");
  expect(callsOf("profile_artwork")).toHaveLength(2);
});
