import { beforeEach, it, expect, vi } from "vitest";
vi.mock("@tauri-apps/api/core", async () => (await import("../../lib/test-setup/tauri")).tauriCoreMock());
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0" }));
import { fireEvent, render, screen } from "@testing-library/svelte";
import Chat from "../Chat.svelte";
import { makeDialog } from "../../lib/test-setup/fixtures";
import type { ForumTopic } from "../../lib/forum";
import { settings, saveSettings } from "../../lib/settings.svelte";
import { loadGroupMentions, saveGroupMentions, hasUnprotectedAllMention, expandGroupMentions } from "../../lib/groupMentions";
import { activateAccount } from "../../lib/ipc";
import { mountChat, settle } from "../../lib/test-setup/chat";
import { stubCommand, callsOf, deferredInvoke } from "../../lib/test-setup/tauri";

const button = (name: string) => screen.getByRole("button", { name });
async function click(name: string) {
  await fireEvent.click(button(name));
  await settle(12);
}
async function compose(body: string) {
  await fireEvent.input(document.querySelector("textarea")!, { target: { value: body } });
  await click("Отправить");
}
function bodies() {
  return callsOf("submit_outgoing").map(c => {
    const { submission } = c.args[0] as { submission: { payload?: { body: string }; body?: string } };
    return submission.payload?.body ?? submission.body;
  });
}
const stamp = () => loadGroupMentions().groups[0].lastUsedAt;
function members(count = 37) {
  stubCommand("group_members", () => Array.from({ length: count }, (_, i) => ({
    id: i + 1000, username: "unituser" + i, firstName: "Unit", lastName: "", isSelf: false, isBot: false,
  })));
}
async function mountGroup() {
  const view = mountChat({ dialog: { kind: "group" } });
  await settle(12);
  return view;
}
beforeEach(() => {
  localStorage.clear();
  settings.undoSendEnabled = false;
  settings.undoSendMode = "delayed";
  settings.undoSendSeconds = 45;
  saveSettings();
  saveGroupMentions({
    enabled: true, groupsOnly: true,
    groups: [{ id: "g0", trigger: "team", enabled: true, cooldownSec: 120, usernames: ["w3name"] }],
  });
  stubCommand("submit_outgoing", () => ({ queued: true, messages: [] }));
  members();
});

it("protected markup keeps both @all and custom triggers literal", async () => {
  expect(hasUnprotectedAllMention("обычное @all")).toBe(true);
  for (const text of [
    "`@all`", "[a @all](https://site.test)", "++@all++", "> @all",
    "||one\ntwo @all||", String.raw`[a \] b @all](https://site.test)`,
    "**пример `**` @all**", "||пароль `||` @all||", "++code `++` @all++",
    "||nested ```lang\n||\n``` @all||",
  ]) {
    expect(hasUnprotectedAllMention(text), text).toBe(false);
    const custom = text.replace("@all", "team");
    expect(expandGroupMentions(custom, "group", loadGroupMentions()).text).toBe(custom);
  }
  await mountGroup();
  await compose("||тест\n@all||");
  await compose("||тест `||` @all||");
  expect(bodies()).toEqual(["||тест\n@all||", "||тест `||` @all||"]);
  expect(hasUnprotectedAllMention("||тест `||` @all|| обычное @all")).toBe(true);
  expect(callsOf("group_members")).toHaveLength(0);
});

it("does not fetch or notify 37 members for a native inline code span closed by adjacent backticks", async () => {
  await mountGroup();
  const code = "`пример @all``";
  await compose(code);
  expect(callsOf("group_members")).toHaveLength(0);
  expect(bodies()).toEqual([code]);
  await compose("обычное @all");
  expect(callsOf("group_members")).toHaveLength(1);
  // Follow-up mention batches are paced rather than dispatched synchronously.
  await vi.waitFor(() => expect(bodies()).toHaveLength(3), { timeout: 3000 });
  const expanded = bodies().slice(1);
  expect(expanded.join(" ").match(/@unituser\d+/g)).toEqual(
    Array.from({ length: 37 }, (_, i) => "@unituser" + i),
  );
});

it("does not fetch group members or expand keywords in quoted or inline-code examples", async () => {
  await mountGroup();
  const examples = ["[a](не ссылка `) @all team `", "**> @all team", "[> @all team"];
  for (const raw of examples) await compose(raw);
  expect(callsOf("group_members")).toHaveLength(0);
  expect(bodies()).toEqual(examples);
  members(2);
  await compose("обычное @all");
  expect(callsOf("group_members")).toHaveLength(1);
  expect(bodies()).toEqual([...examples, "обычное @unituser0 @unituser1"]);
});

it("keeps closing brackets inside inline code in link labels literal, but expands an explicit @all", async () => {
  const link = "[клавиша `]` @all](https://example.org)";
  const inner = "[пример `](url)` @all](https://example.org)";
  await mountGroup();
  await compose(link);
  await compose(inner);
  expect(bodies()).toEqual([link, inner]);
  expect(callsOf("group_members")).toHaveLength(0);
  members(2);
  await compose(`${link} обычное @all`);
  expect(callsOf("group_members")).toHaveLength(1);
  expect(bodies()).toEqual([link, inner, `${link} обычное @unituser0 @unituser1`]);
});

it("accepted failed-banner retry begins cooldown at receipt", async () => {
  let down = true;
  stubCommand("submit_outgoing", () => {
    if (down) throw { code: "NETWORK", message: "test" };
    return { queued: true, messages: [] };
  });
  await mountGroup();
  await compose("один team");
  expect(stamp()).toBeUndefined();
  await click("Повторить");
  expect(stamp()).toBeUndefined();
  down = false;
  await click("Повторить");
  expect(stamp()).toBeTypeOf("number");
  await compose("два team");
  expect(bodies()).toEqual(["один @w3name", "один @w3name", "один @w3name", "два team"]);
});

it("closing the chat does not suppress durable acceptance", async () => {
  const deferred = deferredInvoke("submit_outgoing");
  const chat = await mountGroup();
  await compose("текст team");
  expect(bodies()).toEqual(["текст @w3name"]);
  chat.unmount();
  deferred.resolve({ queued: true, messages: [] });
  await settle(12);
  expect(stamp()).toBeTypeOf("number");
});

it("an invalidated account generation cannot stamp its late acceptance", async () => {
  const deferred = deferredInvoke("submit_outgoing");
  const chat = await mountGroup();
  await compose("текст team");
  expect(bodies()).toEqual(["текст @w3name"]);
  chat.unmount();
  activateAccount("");
  activateAccount(chat.slot);
  deferred.resolve({ queued: true, messages: [] });
  await settle(12);
  expect(stamp()).toBeUndefined();
});

it("second undo plan respects cooldown of flushed predecessor", async () => {
  settings.undoSendEnabled = true; saveSettings();
  await mountGroup();
  await compose("один team");
  expect(bodies()).toHaveLength(0);
  await compose("два team");
  expect(stamp()).toBeTypeOf("number");
  await click("Отправить сейчас");
  expect(bodies()).toEqual(["один @w3name", "два team"]);
});

it("accepted cooldown begins at receipt, not undo preparation", async () => {
  settings.undoSendEnabled = true; saveSettings();
  let time = 1880000000000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => time);
  try {
    await mountGroup();
    await compose("один team");
    time += 15000;
    await click("Отправить сейчас");
    expect(stamp()).toBe(time);
  } finally { now.mockRestore(); }
});

it("retry resumes only the unsent tail of one explicit @all", async () => {
  let attempts = 0;
  stubCommand("submit_outgoing", () => {
    if (++attempts === 1) throw { code: "NETWORK", message: "failed" };
    return { queued: true, messages: [] };
  });
  await mountGroup();
  await compose("@all");
  await click("Повторить");
  await new Promise(resolve => setTimeout(resolve, 725));
  await settle(12);
  expect(bodies()).toHaveLength(3);
  expect(bodies()[0]).toBe(bodies()[1]);
  expect(bodies()[1]).toMatch(/@unituser34$/);
  expect(bodies()[2]).toBe("@unituser35 @unituser36");
  expect(screen.queryByRole("button", { name: "Повторить" })).toBeNull();
});

it("a failed middle part resumes its tail without resending the accepted first part", async () => {
  let attempts = 0;
  members(72);
  stubCommand("submit_outgoing", () => {
    if (++attempts === 2) throw { code: "NETWORK", message: "failed middle" };
    return { queued: true, messages: [] };
  });
  await mountGroup();
  await compose("@all");
  await new Promise(resolve => setTimeout(resolve, 400));
  await settle(12);
  expect(bodies()).toHaveLength(2);
  await click("Повторить");
  await new Promise(resolve => setTimeout(resolve, 725));
  await settle(12);
  expect(bodies()).toHaveLength(4);
  expect(bodies()[0]).toMatch(/@unituser34$/);
  expect(bodies()[1]).toBe(bodies()[2]);
  expect(bodies()[2]).toMatch(/@unituser69$/);
  expect(bodies()[3]).toBe("@unituser70 @unituser71");
});

it("canceling an unsent undo countdown releases its reservation without stamping", async () => {
  settings.undoSendEnabled = true; saveSettings();
  await mountGroup();
  await compose("один team");
  await click("Отменить");
  expect(stamp()).toBeUndefined();
  expect(bodies()).toHaveLength(0);
  await compose("два team");
  await click("Отправить сейчас");
  expect(bodies()).toEqual(["два @w3name"]);
});

it("resuming a same-account interrupted @all requires explicit action and sends only the untouched tail", async () => {
  const view = await mountGroup();
  await compose("@all");
  expect(bodies()).toHaveLength(1);
  view.unmount();
  await new Promise(resolve => setTimeout(resolve, 450));
  await settle(12);
  await mountGroup();
  expect(bodies()).toHaveLength(1);
  await click("Продолжить");
  expect(bodies()).toHaveLength(2);
  expect(bodies()[1]).toBe("@unituser35 @unituser36");
  expect(screen.queryByRole("button", { name: "Продолжить" })).toBeNull();
});

it("accepted first part after closing a chat still offers only the untouched @all tail", async () => {
  const deferred = deferredInvoke("submit_outgoing");
  const view = await mountGroup();
  await compose("@all");
  view.unmount();
  deferred.resolve({ queued: true, messages: [] });
  await settle(12);
  stubCommand("submit_outgoing", () => ({ queued: true, messages: [] }));
  await mountGroup();
  expect(bodies()).toHaveLength(1);
  await click("Продолжить");
  expect(bodies()[1]).toBe("@unituser35 @unituser36");
});

it("never exposes an interrupted @all resume to a later account generation", async () => {
  const view = await mountGroup();
  await compose("@all");
  view.unmount();
  await new Promise(resolve => setTimeout(resolve, 450));
  await settle(12);
  activateAccount("another-slot");
  const reopened = await mountGroup();
  expect(reopened.slot).toBe(view.slot);
  expect(screen.queryByRole("button", { name: "Продолжить" })).toBeNull();
  expect(bodies()).toHaveLength(1);
});

it("aborts sending if masked becomes true during flushUndoSendNow", async () => {
  settings.undoSendEnabled = true;
  settings.streamerMode = false;
  saveSettings();
  const prevMask = settings.streamerMode;
  try {
    const first = deferredInvoke("submit_outgoing");
    await mountGroup();
    await compose("один team");
    expect(bodies()).toHaveLength(0);
    await compose("два team");
    expect(bodies()).toEqual(["один @w3name"]);
    settings.streamerMode = true;
    first.resolve({ queued: true, messages: [] });
    await settle(12);
    expect(bodies()).toEqual(["один @w3name"]);
  } finally {
    settings.streamerMode = prevMask;
  }
});

it("aborts sending if forumTopic.closed becomes true during flushUndoSendNow", async () => {
  settings.undoSendEnabled = true;
  saveSettings();
  const slot = "111";
  activateAccount(slot);
  const dialog = makeDialog({ id: -1001234567890, kind: "group" });
  const topic: ForumTopic = {
    id: 10,
    title: "Topic",
    iconColor: 0,
    iconEmojiId: null,
    topMessageId: 0,
    lastDate: 0,
    readInboxMaxId: 0,
    readOutboxMaxId: 0,
    unread: 0,
    pinned: false,
    closed: false,
    hidden: false,
    preview: "",
  };
  stubCommand("forum_topic_history", () => ({ messages: [], hasMore: false }));
  const props = {
    dialog,
    slot,
    now: 1_700_000_000,
    initialDraft: "",
    appSettings: null,
    jumpTo: null,
    typing: null,
    forumTopic: topic,
    commandOverrides: {},
    onread: vi.fn(),
    onsent: vi.fn(),
    oninfo: vi.fn(),
    onforward: vi.fn(),
    onopenchat: vi.fn(),
    onopenprofile: vi.fn(),
    ondraft: vi.fn(),
    onjumped: vi.fn(),
  };
  const view = render(Chat, { props });
  await settle(12);
  const first = deferredInvoke("submit_outgoing");
  await compose("один team");
  expect(bodies()).toHaveLength(0);
  await compose("два team");
  expect(bodies()).toEqual(["один @w3name"]);
  await view.rerender({ ...props, forumTopic: { ...topic, closed: true } });
  first.resolve({ queued: true, messages: [] });
  await settle(12);
  expect(bodies()).toEqual(["один @w3name"]);
  view.unmount();
});
