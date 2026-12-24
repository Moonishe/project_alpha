import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../../lib/test-setup/tauri");
  return mock.tauriCoreMock();
});

import { flushSync, mount, unmount } from "svelte";
import { render } from "@testing-library/svelte";
import MessageInfoModal, { type MessageInfoViewState } from "../../lib/MessageInfoModal.svelte";
import WebPreviewCard from "../../lib/WebPreviewCard.svelte";
import { settings } from "../../lib/settings.svelte";
import { saveGroupMentions, loadGroupMentions } from "../../lib/groupMentions";
import { click, messageMenuAction, mountChat, openContextMenu, settle } from "../../lib/test-setup/chat";
import { makeMessage } from "../../lib/test-setup/fixtures";
import { onTestCleanup } from "../../lib/test-setup/cleanup";
import { callsOf, stubCommand, resetTauriMock } from "../../lib/test-setup/tauri";

describe("Chat & modal audit regression fixes", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    resetTauriMock();
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not export hidden local deleted quote text into outgoing text", async () => {
    const row = makeMessage(223, { deleted: true, deletedAt: 1_700_000_001, text: "Public 🎲 W3EXPORT ok",
      entities: [{ kind: "spoiler", offset: 10, length: 8 }] });
    const v = mountChat({ cached: [row] });
    await settle(); messageMenuAction(223, "Ответить"); await settle();
    const input = v.target.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "my ordinary reply"; input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    v.target.querySelector<HTMLButtonElement>(".send-btn, button[aria-label='Отправить']")!.click();
    await settle();
    const calls = callsOf("submit_outgoing");
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0]).toMatchObject({ replyTo: null, submission: { body: "> Public 🎲 •••••••• ok\n\nmy ordinary reply" } });
  });

  it("masks spoilers in reply quotes and pinned banners via shared helper (#10)", async () => {
    const secret = makeMessage(1, {
      text: "Code 1234",
      entities: [{ kind: "spoiler", offset: 5, length: 4 }],
    });
    const reply = makeMessage(2, { text: "Thanks", replyToId: 1 });
    stubCommand("pinned_messages", () => ({ items: [secret], total: 1 }));
    stubCommand("local_pins", () => []);
    mountChat({ cached: [secret, reply] });
    await settle();

    const quoteText = document.querySelector(".quote .q-text")?.textContent ?? "";
    expect(quoteText).toContain("Code ••••");
    expect(quoteText).not.toContain("1234");
  });

  it("does not trigger @all expansion when @all is inside code or links (#12)", async () => {
    const groupMembers = vi.fn(() => []);
    stubCommand("group_members", groupMembers);
    stubCommand("submit_outgoing", (args: unknown[]) => {
      const first = (args?.[0] ?? {}) as { submission?: { body?: string; payload?: { body?: string } } };
      const body = first.submission?.payload?.body ?? first.submission?.body ?? "";
      return {
        queued: false,
        messages: [makeMessage(99, { text: String(body), outgoing: true })],
      };
    });
    const view = mountChat({
      dialog: { kind: "group" },
      initialDraft: "Use `@all` or ```\n@all\n``` or https://example.com/@all",
    });
    await settle();

    const sendBtn = view.target.querySelector<HTMLButtonElement>(".send-btn, button[aria-label='Отправить']");
    expect(sendBtn).not.toBeNull();
    sendBtn!.click();
    await settle();

    expect(groupMembers).not.toHaveBeenCalled();
    expect(callsOf("submit_outgoing")).toHaveLength(1);
  });

  it("does not arm group-mention cooldown on failed send and arms only after acceptance (#13)", async () => {
    saveGroupMentions({
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "team", trigger: "команда", usernames: ["alice", "bob"], cooldownSec: 60, enabled: true },
      ],
    });
    let shouldFail = true;
    const sentTexts: string[] = [];
    stubCommand("submit_outgoing", (args: unknown[]) => {
      const first = (args?.[0] ?? {}) as { submission?: { body?: string; payload?: { body?: string } } };
      const text = String(first.submission?.payload?.body ?? first.submission?.body ?? "");
      sentTexts.push(text);
      if (shouldFail) throw { code: "NETWORK", message: "offline" };
      return {
        queued: false,
        messages: [makeMessage(100 + sentTexts.length, { text, outgoing: true })],
      };
    });

    const view = mountChat({ dialog: { kind: "group" }, initialDraft: "привет команда" });
    await settle();
    const textarea = view.target.querySelector<HTMLTextAreaElement>("textarea")!;
    const sendBtn = () => view.target.querySelector<HTMLButtonElement>(".send-btn, button[aria-label='Отправить']")!;

    sendBtn().click();
    await settle();
    expect(sentTexts[0]).toBe("привет @alice @bob");
    // Cooldown must NOT be armed after a failed send.
    expect(loadGroupMentions().groups[0].lastUsedAt).toBeUndefined();

    // Retry from composer must still expand the trigger!
    shouldFail = false;
    textarea.value = "снова команда";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    sendBtn().click();
    await settle();
    expect(sentTexts[1]).toBe("снова @alice @bob");
    expect(typeof loadGroupMentions().groups[0].lastUsedAt).toBe("number");
  });

  it("shows live presence instead of stale clamped online status in MessageInfoModal (#24)", () => {
    const now = 2_000_000;
    const msg = makeMessage(5, { outgoing: true, date: now - 100 });
    const info: MessageInfoViewState = {
      message: msg,
      readAt: null,
      lastSeen: { kind: "online", at: now - 20 },
      participants: [],
      reactions: [],
      reactionsTotal: 0,
      reactionsNextOffset: null,
      reactionsLoadingMore: false,
      reactionsError: "",
      reactionsPartial: false,
      loadingExtra: false,
      techOpen: false,
      techLoading: false,
      techError: "",
      techDetails: null,
      exportBusy: false,
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const comp = mount(MessageInfoModal, {
      target: host,
      props: {
        info,
        peerId: 7,
        dialogKind: "user",
        presence: { kind: "offline", at: now - 20 },
        now,
        readOutboxMax: 0,
        deletedAtLabel: "Удалено",
        resolvePeerTitle: () => "User",
        onclose: () => {},
        oncopy: () => {},
        onloadmorereactions: () => {},
        ontoggletech: () => {},
        oncopyjson: () => {},
      },
    });
    onTestCleanup(() => {
      void unmount(comp);
      host.remove();
    });
    flushSync();

    expect(host.textContent).not.toContain("сейчас в сети");
    expect(host.textContent).toContain("хотя был(а) в сети");
  });

  it("prefers live offline timestamp over stale future online expiry in MessageInfoModal (#24)", () => {
    const now = 2_000_000;
    const msg = makeMessage(6, { outgoing: true, date: now - 100 });
    const info: MessageInfoViewState = {
      message: msg,
      readAt: null,
      lastSeen: { kind: "online", at: now + 300 },
      participants: [],
      reactions: [],
      reactionsTotal: 0,
      reactionsNextOffset: null,
      reactionsLoadingMore: false,
      reactionsError: "",
      reactionsPartial: false,
      loadingExtra: false,
      techOpen: false,
      techLoading: false,
      techError: "",
      techDetails: null,
      exportBusy: false,
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const comp = mount(MessageInfoModal, {
      target: host,
      props: {
        info,
        peerId: 7,
        dialogKind: "user",
        presence: { kind: "offline", at: now - 150 },
        now,
        readOutboxMax: 0,
        deletedAtLabel: "Удалено",
        resolvePeerTitle: () => "User",
        onclose: () => {},
        oncopy: () => {},
        onloadmorereactions: () => {},
        ontoggletech: () => {},
        oncopyjson: () => {},
      },
    });
    onTestCleanup(() => {
      void unmount(comp);
      host.remove();
    });
    flushSync();

    expect(host.textContent).not.toContain("сейчас в сети");
    expect(host.textContent).not.toContain("хотя был(а) в сети");
  });

  it("does not turn a lease into a visit on expiry while the same modal stays mounted", async () => {
    const now = 2_000_000;
    const msg = makeMessage(6, { outgoing: true, date: now - 100 });
    const info: MessageInfoViewState = {
      message: msg,
      readAt: null,
      lastSeen: { kind: "online", at: now + 300 },
      participants: [],
      reactions: [],
      reactionsTotal: 0,
      reactionsNextOffset: null,
      reactionsLoadingMore: false,
      reactionsError: "",
      reactionsPartial: false,
      loadingExtra: false,
      techOpen: false,
      techLoading: false,
      techError: "",
      techDetails: null,
      exportBusy: false,
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const props = {
        info,
        peerId: 7,
        dialogKind: "user",
        presence: { kind: "online" as const, at: now + 300 },
        now,
        readOutboxMax: 0,
        deletedAtLabel: "Удалено",
        resolvePeerTitle: () => "User",
        onclose: () => {},
        oncopy: () => {},
        onloadmorereactions: () => {},
        ontoggletech: () => {},
        oncopyjson: () => {},
    }; const {render} = await import("@testing-library/svelte"); const view = render(MessageInfoModal, {target:host,props});
    onTestCleanup(() => {
      view.unmount();
      host.remove();
    });
    flushSync();

    expect(host.textContent).toContain("сейчас в сети"); await view.rerender({...props, now: now+301}); await settle(); expect(host.textContent).not.toContain("сейчас в сети");
    expect(host.textContent).not.toContain("хотя был(а) в сети");
  });

  it("keeps light-theme .special-media.todo-special override after .special-media (#27)", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/views/Chat.svelte"),
      "utf8",
    );
    const genericIdx = src.indexOf(':global(:root[data-theme="light"]) .special-media {');
    const todoIdx = src.indexOf(':global(:root[data-theme="light"]) .special-media.todo-special {');
    expect(genericIdx).toBeGreaterThan(-1);
    expect(todoIdx).toBeGreaterThan(genericIdx);
  });

  it("collapses todo checklist in selection mode without toggling selection (#34) and hides Send copy (#35)", async () => {
    const todo = makeMessage(1, {
      kind: "todo",
      text: "",
      fileName: "Title\n   \n☐   \n☑ Done\n☐ Pending",
    });
    const plain = makeMessage(2, { text: "Normal message" });
    mountChat({ cached: [todo, plain] });
    await settle();

    document.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click();
    await settle();
    // Whitespace-only item must be ignored (Swarm P3f).
    expect(document.querySelectorAll(".todo-item")).toHaveLength(2);

    // Hide unsupported "Отправить копию" for todo checklists (#35).
    const todoMenu = openContextMenu(document.querySelector<HTMLElement>('.message[data-key="1"]')!);
    expect(todoMenu.some((i) => i.label === "Отправить копию")).toBe(false);
    const plainMenu = openContextMenu(document.querySelector<HTMLElement>('.message[data-key="2"]')!);
    expect(plainMenu.some((i) => i.label === "Отправить копию")).toBe(true);

    // In selection mode, clicking .todo-toggle collapses instead of clearing selection (#34).
    messageMenuAction(1, "Выделить");
    await settle();
    expect(document.querySelectorAll(".row.selected")).toHaveLength(1);
    const toggle = document.querySelector<HTMLButtonElement>(".todo-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    await settle();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll(".row.selected")).toHaveLength(1);
  });

  it("falls back to kind label for whitespace-only word-joiner todo title (Swarm P3f)", async () => {
    const todo = makeMessage(10, {
      kind: "todo",
      text: "",
      fileName: "\u2060   \n☐ Task",
    });
    mountChat({ cached: [todo] });
    await settle();
    expect(document.querySelector(".todo-title")?.textContent?.trim()).toBe("Список дел");
    expect(document.querySelectorAll(".todo-item")).toHaveLength(0);
    document.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!.click(); await settle();
    expect(document.querySelector(".todo-title")?.textContent?.trim()).toBe("Список дел");
    expect(document.querySelectorAll(".todo-item")).toHaveLength(1);
  });

  it("removes interactive todo descendants from the focus order when collapsed, then restores them", async () => {
    mountChat({ cached: [makeMessage(11, {
      kind: "todo", text: "", fileName: "",
      todo: { title: "Plan", titleEntities: [], items: [
        { id: 1, text: "Secret", entities: [{ kind: "spoiler", offset: 0, length: 6 }], completed: false },
        { id: 2, text: "Link", entities: [{ kind: "textUrl", offset: 0, length: 4, target: "https://example.com" }], completed: true },
      ] },
    })] });
    await settle();
    const body = document.querySelector<HTMLElement>(".todo-body")!;
    const toggle = document.querySelector<HTMLButtonElement>(".todo-toggle")!;
    const link = body.querySelector<HTMLAnchorElement>("a[href]")!;
    const spoiler = body.querySelector<HTMLElement>('[role="button"][tabindex="0"]')!;
    expect(body.hasAttribute("inert")).toBe(false);
    expect(link).toBeTruthy();
    spoiler.focus();
    expect(document.activeElement).toBe(spoiler);
    toggle.click();
    await settle();
    expect(body.hasAttribute("inert")).toBe(true);
    expect(body.getAttribute("aria-hidden")).toBe("true");
    expect(toggle.closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    await settle();
    expect(body.hasAttribute("inert")).toBe(false);
    expect(body.getAttribute("aria-hidden")).toBe("false");
    link.focus();
    expect(document.activeElement).toBe(link);
    spoiler.focus();
    spoiler.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(spoiler.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders structured todo titles/items with spoiler entities and ignores whitespace-only entries (#11)", async () => {
    const todo = makeMessage(11, {
      kind: "todo",
      text: "",
      fileName: "",
      todo: {
        title: "Plan secret",
        titleEntities: [{ kind: "spoiler", offset: 5, length: 6 }],
        items: [
          { id: 1, text: "   ", entities: [], completed: false },
          { id: 2, text: "Buy gift", entities: [{ kind: "spoiler", offset: 4, length: 4 }], completed: true },
          { id: 3, text: "Wrap it", entities: [], completed: false },
        ],
      },
    });
    const reply = makeMessage(12, { text: "Got it", replyToId: 11 });
    mountChat({ cached: [todo, reply] });
    await settle();

    expect(document.querySelector(".todo-title .spoiler")?.textContent).toBe("secret");
    expect(document.querySelectorAll(".todo-item")).toHaveLength(2);
    expect(document.querySelector(".todo-item .spoiler")?.textContent).toBe("gift");
    expect(document.querySelector(".todo-item .todo-done")?.textContent).toBe("✓");

    // Reply quote to structured todo must also mask title spoilers.
    const quoteText = document.querySelector(".quote .q-text")?.textContent ?? "";
    expect(quoteText).toContain("Plan ••••••");
    expect(quoteText).not.toContain("secret");
  });

  it("inserts a link from the formatting toolbar over a partially selected compound emoji (#36)", async () => {
    const emoji = "👩‍💻";
    const view = mountChat({ initialDraft: `hi ${emoji} bye` });
    await settle();
    const textarea = view.target.querySelector<HTMLTextAreaElement>("textarea")!;
    textarea.focus();
    // Partially select inside the ZWJ emoji sequence.
    textarea.setSelectionRange(4, 5);
    document.dispatchEvent(new Event("selectionchange"));
    await settle();

    const linkBtn = view.target.querySelector<HTMLButtonElement>(
      '.composer-selection-menu button[aria-label*="ссылк" i], .composer-selection-menu button[title*="ссылк" i]',
    );
    expect(linkBtn).not.toBeNull();
    linkBtn!.click();
    await settle();

    const urlInput = document.querySelector<HTMLInputElement>('.link-modal input[placeholder="https://example.com"]');
    expect(urlInput).not.toBeNull();
    urlInput!.value = "https://example.com";
    urlInput!.dispatchEvent(new Event("input", { bubbles: true }));
    const submit = document.querySelector<HTMLButtonElement>('.link-modal-submit');
    expect(submit).not.toBeNull();
    submit!.click();
    await settle();

    expect(textarea.value).toBe(`hi [${emoji}](https://example.com) bye`);
  });

  it("preserves UTF-16 URL offsets after an astral-emoji spoiler in link audit", async () => {
    const text = "🔥 secret https://example.com";
    const msg = makeMessage(1, {
      text,
      entities: [
        { kind: "spoiler", offset: 0, length: 9 },
        { kind: "url", offset: 10, length: 19 },
      ],
    });
    mountChat({ cached: [msg] });
    await settle();

    messageMenuAction(1, "Проверить ссылки");
    await settle();

    const dialog = document.querySelector<HTMLElement>('[aria-label="Проверка ссылок"]');
    expect(dialog).not.toBeNull();
    const urls = [...dialog!.querySelectorAll(".link-audit-row .revision-text")].map((el) =>
      el.textContent?.trim(),
    );
    expect(urls).toEqual(["https://example.com"]);
  });

  it("falls back to online info.lastSeen when dialog presence is null in MessageInfoModal", () => {
    const now = 2_000_000;
    const msg = makeMessage(7, { outgoing: true, date: now - 100 });
    const info: MessageInfoViewState = {
      message: msg,
      readAt: null,
      lastSeen: { kind: "online", at: now + 300 },
      participants: [],
      reactions: [],
      reactionsTotal: 0,
      reactionsNextOffset: null,
      reactionsLoadingMore: false,
      reactionsError: "",
      reactionsPartial: false,
      loadingExtra: false,
      techOpen: false,
      techLoading: false,
      techError: "",
      techDetails: null,
      exportBusy: false,
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const comp = mount(MessageInfoModal, {
      target: host,
      props: {
        info,
        peerId: 7,
        dialogKind: "user",
        presence: null,
        now,
        readOutboxMax: 0,
        deletedAtLabel: "Удалено",
        resolvePeerTitle: () => "User",
        onclose: () => {},
        oncopy: () => {},
        onloadmorereactions: () => {},
        ontoggletech: () => {},
        oncopyjson: () => {},
      },
    });
    onTestCleanup(() => {
      void unmount(comp);
      host.remove();
    });
    flushSync();

    expect(host.textContent).toContain("Не прочитано (сейчас в сети)");
  });

  it("disables legacy todo reveal button while masked", async () => {
    const prev = settings.streamerMode;
    try {
      const todo = makeMessage(81, { kind: "todo", text: "", fileName: "Old\n☐ Item" });
      mountChat({ cached: [todo] });
      await settle();
      const btn = document.querySelector<HTMLButtonElement>(".todo-legacy-reveal")!;
      expect(btn.disabled).toBe(false);
      settings.streamerMode = true;
      await settle();
      expect(btn.disabled).toBe(true);
      settings.streamerMode = false;
      await settle();
      expect(btn.disabled).toBe(false);
    } finally {
      settings.streamerMode = prev;
    }
  });

  it("sets disabled while masked and aria-expanded only when WebPreviewCard is concealed", async () => {
    const onlink = vi.fn();
    const preview = { url: "https://example.com/secret", site: "Example", title: "Secret", description: "Desc" };
    const concealedMessage = {
      id: 90,
      text: "Hidden https://example.com/secret",
      entities: [{ kind: "spoiler" as const, offset: 7, length: 26 }],
    };
    const concealedView = render(WebPreviewCard, {
      props: { preview, message: concealedMessage, outgoing: false, masked: false, scope: "0:1", onlink },
    });
    const concealedBtn = concealedView.container.querySelector<HTMLButtonElement>("button.web")!;
    expect(concealedBtn.disabled).toBe(false);
    expect(concealedBtn.getAttribute("aria-expanded")).toBe("false");
    concealedBtn.click();
    await settle();
    expect(concealedBtn.getAttribute("aria-expanded")).toBe("true");
    expect(onlink).not.toHaveBeenCalled();

    await concealedView.rerender({ preview, message: concealedMessage, outgoing: false, masked: true, scope: "0:1", onlink });
    expect(concealedBtn.disabled).toBe(true);
    expect(concealedBtn.getAttribute("aria-expanded")).toBe("false");
    concealedView.unmount();

    const plainMessage = { id: 91, text: "Check https://example.com/secret", entities: [] };
    const plainView = render(WebPreviewCard, {
      props: { preview, message: plainMessage, outgoing: false, masked: false, scope: "0:1", onlink },
    });
    const plainBtn = plainView.container.querySelector<HTMLButtonElement>("button.web")!;
    expect(plainBtn.disabled).toBe(false);
    expect(plainBtn.hasAttribute("aria-expanded")).toBe(false);
    await plainView.rerender({ preview, message: plainMessage, outgoing: false, masked: true, scope: "0:1", onlink });
    expect(plainBtn.disabled).toBe(true);
    expect(plainBtn.hasAttribute("aria-expanded")).toBe(false);
    plainView.unmount();
  });
});
