import { expect, it, vi } from "vitest";
import { flushSync, type Component } from "svelte";
import { click, messageMenuAction, mountChat, query, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { callsOf } from "../../lib/test-setup/tauri";

vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
const beforeLoad = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../lib/lazy.svelte", async (original) => {
  const lazy = await original<typeof import("../../lib/lazy.svelte")>();
  return {
    ...lazy,
    lazyComponent: <C extends Component<any, any, any>>(load: () => Promise<{ default: C }>) =>
      lazy.lazyComponent(async () => { await beforeLoad(); return load(); }),
  };
});

it("keeps the card usable during detail load errors and ignores late imports across accounts", async () => {
  const chat = mountChat({ slot: "111", cached: [makeMessage(12, { senderName: "Alice" })] });
  await settle();
  const failure = new Error("missing details chunk");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    beforeLoad.mockRejectedValueOnce(failure);
    messageMenuAction(12, "Информация о сообщении");
    expect(document.activeElement).toBe(query(".revisions-box"));
    await settle();
    expect(log).toHaveBeenCalledWith("[lazy]", failure);
  } finally {
    log.mockRestore();
  }
  expect(query(".msg-info")?.textContent).toContain("Alice");
  expect(callsOf("message_technical_details")).toHaveLength(0);
  const toggle = click(".msg-info-actions button");
  await settle();
  expect(query('.msg-info [role="alert"]')).toBeTruthy();
  let resume!: () => void;
  beforeLoad.mockReturnValueOnce(new Promise<void>((resolve) => { resume = resolve; }));
  try {
    query(".msg-info-more")!.focus();
    click(".msg-info-more");
    expect(document.activeElement).toBe(toggle);
    expect(query('.msg-info [role="status"]')).toBeTruthy();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    flushSync();
    expect(query(".revisions-box")).toBeNull();
    chat.unmount();
    mountChat({ slot: "222", cached: [makeMessage(12, { senderName: "Boris", exportProtected: true })] });
  } finally {
    resume();
  }
  await settle();
  expect(query(".revisions-box")).toBeNull();
  messageMenuAction(12, "Информация о сообщении");
  expect(query(".msg-info")?.textContent).toContain("Boris");
  expect(query(".msg-info")?.textContent).not.toMatch(/Alice|Скопировать JSON/);
  click(".msg-info-actions button");
  expect(query(".tech-details-box")).toBeTruthy();
  await settle();
  expect(callsOf("message_technical_details").map((call) => call.args[0])).toEqual([
    { slot: "111", peerId: 7, messageId: 12 },
    { slot: "222", peerId: 7, messageId: 12 },
  ]);
});
