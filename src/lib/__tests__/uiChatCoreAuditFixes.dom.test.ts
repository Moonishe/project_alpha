import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const mock = await import("../test-setup/tauri");
  return mock.tauriCoreMock();
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import ChatComposerBanner from "../ChatComposerBanner.svelte";
import CommentsPanel from "../CommentsPanel.svelte";
import ContextMenu from "../ContextMenu.svelte";
import MessageInfoModal, { type MessageInfoViewState } from "../MessageInfoModal.svelte";
import PluginDlpModal from "../PluginDlpModal.svelte";
import RichText from "../RichText.svelte";
import { closeMenu, contextMenu, openMenu } from "../menu.svelte";
import { settings } from "../settings.svelte";
import { makeMessage } from "../test-setup/fixtures";

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await tick();
    flushSync();
  }
}

describe("ui-chat-core lib audit fixes", () => {
  const prevHighlight = settings.codeSyntaxHighlight;

  beforeEach(() => {
    closeMenu();
    settings.codeSyntaxHighlight = prevHighlight;
  });

  afterEach(() => {
    closeMenu();
    settings.codeSyntaxHighlight = prevHighlight;
    cleanup();
  });

  it("R03-2: collapses multi-file uploads into a compact summary with bounded scrollable list", async () => {
    const uploads = Array.from({ length: 20 }, (_, i) => ({
      token: `tok-${i}`,
      name: `file-${i}.bin`,
      size: 100,
      done: i < 10 ? 100 : 0,
    }));
    const { container } = render(ChatComposerBanner, {
      props: {
        senderOf: () => "Alice",
        snippetOf: () => "",
        oncancelcompose: vi.fn(),
        onqueueaction: vi.fn(),
        outgoingLabel: () => "item",
        onretryoutgoing: vi.fn(),
        uploads,
      },
    });
    await settle();

    const details = container.querySelector<HTMLDetailsElement>(".upload-queue details");
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    const summary = details!.querySelector<HTMLElement>(".upload-summary")!;
    expect(summary.textContent).toContain("Отправка файлов: 20");
    expect(summary.textContent).toContain("50%");
    const bar = summary.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("50");
    expect(container.querySelectorAll(".upload-entries .upload")).toHaveLength(20);
  });

  it("R03-3: provides a Cancel action for failedOutgoing before outbox without displacing Retry", async () => {
    const onretry = vi.fn();
    const ondismiss = vi.fn();
    const failure = { id: 7, error: "STORAGE_BUSY", payload: { kind: "text", text: "draft" } };

    const { container, rerender } = render(ChatComposerBanner, {
      props: {
        senderOf: () => "Alice",
        snippetOf: () => "",
        oncancelcompose: vi.fn(),
        onqueueaction: vi.fn(),
        failedOutgoing: [failure],
        retrying: {},
        outgoingLabel: () => "draft",
        onretryoutgoing: onretry,
        ondismissoutgoing: ondismiss,
      },
    });
    await settle();

    // Retry must remain the first button.ghost for existing callers/tests.
    const firstGhost = container.querySelector<HTMLButtonElement>(".failed-job button.ghost")!;
    expect(firstGhost.textContent).toContain("Повторить");
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '.failed-job button[aria-label="Отменить попытку отправки"]',
    )!;
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn.disabled).toBe(false);

    await fireEvent.click(cancelBtn);
    expect(ondismiss).toHaveBeenCalledWith(failure);

    await rerender({
      senderOf: () => "Alice",
      snippetOf: () => "",
      oncancelcompose: vi.fn(),
      onqueueaction: vi.fn(),
      failedOutgoing: [failure],
      retrying: { 7: true },
      outgoingLabel: () => "draft",
      onretryoutgoing: onretry,
      ondismissoutgoing: ondismiss,
    });
    await settle();
    expect(
      container.querySelector<HTMLButtonElement>('.failed-job button[aria-label="Отменить попытку отправки"]')?.disabled,
    ).toBe(true);
  });

  it("R14-1: yields Escape and focus to an active PluginDlpModal above an open ContextMenu", async () => {
    render(ContextMenu);
    openMenu(new MouseEvent("contextmenu", { clientX: 50, clientY: 50 }), [
      {
        label: "Ещё",
        action: vi.fn(),
        submenu: [{ label: "Подпункт", action: vi.fn() }],
      },
    ]);
    await settle();

    const parent = document.querySelector<HTMLButtonElement>('.menu button[role="menuitem"]')!;
    parent.focus();
    await fireEvent.keyDown(parent, { key: "ArrowRight" });
    await settle();
    expect(parent.getAttribute("aria-expanded")).toBe("true");

    const onresolve = vi.fn();
    render(PluginDlpModal, {
      props: {
        prompt: {
          id: 1,
          pluginId: "demo",
          pluginName: "Demo",
          action: "copyToClipboard",
          findings: [{ kind: "api_key", label: "API Key", preview: "sk-***" }],
        },
        onresolve,
      },
    });
    await settle();

    const denyBtn = document.querySelector<HTMLButtonElement>(".dlp-actions .primary")!;
    expect(document.activeElement).toBe(denyBtn);

    await fireEvent.keyDown(denyBtn, { key: "Escape" });
    await settle();

    // DLP dialog must consume the first Escape; background menu stays intact and does not steal focus.
    expect(onresolve).toHaveBeenCalledWith("deny");
    expect(contextMenu.items).toHaveLength(1);
    expect(parent.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(parent);
  });

  it("R22-3: navigates to loaded, paged, and unavailable parent comments from reply quotes", async () => {
    const post = makeMessage(1, { peerId: 9001, text: "Channel post", comments: true, repliesCount: 3 });
    const olderParent = makeMessage(10, { peerId: 9001, senderId: 2, senderName: "OldAuthor", text: "Earlier comment" });
    const mid = makeMessage(20, { peerId: 9001, senderId: 3, senderName: "MidAuthor", text: "Mid comment" });
    const replyToMid = makeMessage(30, {
      peerId: 9001,
      senderId: 4,
      senderName: "Replier1",
      text: "Reply to mid",
      replyToId: 20,
    });
    const replyToOld = makeMessage(31, {
      peerId: 9001,
      senderId: 5,
      senderName: "Replier2",
      text: "Reply to old",
      replyToId: 10,
    });
    const replyToMissing = makeMessage(32, {
      peerId: 9001,
      senderId: 6,
      senderName: "Replier3",
      text: "Reply to deleted",
      replyToId: 5,
    });

    const loadMore = vi.fn(async () => ({
      rows: [olderParent],
      total: 4,
      nextOffsetId: null,
      hasMore: false,
    }));

    const { container } = render(CommentsPanel, {
      props: {
        post,
        loadThread: async () => ({
          discussionPeerId: 9001,
          topMsgId: 100,
          rows: [replyToMissing, replyToOld, replyToMid, mid],
          total: 5,
          nextOffsetId: 20,
          hasMore: true,
        }),
        loadMore,
        sendComment: vi.fn(),
        onclose: vi.fn(),
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    await settle();

    // 1. Loaded parent quote is a button that scrolls and highlights the parent row.
    const midRow = container.querySelector<HTMLElement>('[data-comment-id="20"]')!;
    const scrollSpy = vi.fn();
    midRow.scrollIntoView = scrollSpy;
    const midQuote = container.querySelector<HTMLButtonElement>('[data-comment-id="30"] button.comment-reply-quote')!;
    expect(midQuote).not.toBeNull();
    await fireEvent.click(midQuote);
    await settle();
    expect(scrollSpy).toHaveBeenCalled();
    expect(midRow.classList.contains("highlighted")).toBe(true);

    // 2. Unloaded older parent triggers loadMore, then highlights the newly loaded parent.
    const oldQuote = container.querySelector<HTMLButtonElement>('[data-comment-id="31"] button.comment-reply-quote')!;
    await fireEvent.click(oldQuote);
    await settle();
    expect(loadMore).toHaveBeenCalledWith(9001, 100, 20);
    const loadedOldRow = container.querySelector<HTMLElement>('[data-comment-id="10"]')!;
    expect(loadedOldRow).not.toBeNull();
    expect(loadedOldRow.classList.contains("highlighted")).toBe(true);

    // 3. Unavailable/deleted parent shows a clear status notice.
    const missingQuote = container.querySelector<HTMLButtonElement>('[data-comment-id="32"] button.comment-reply-quote')!;
    await fireEvent.click(missingQuote);
    await settle();
    expect(container.querySelector('.jump-notice[role="status"]')?.textContent).toContain("недоступен");
  });

  it("R32-1/R32-2/R32-3: sets dir=auto + LTR code, transfers focus to revealed spoiler link, and keeps code copy button without syntax highlighting", async () => {
    settings.codeSyntaxHighlight = false;
    const text = "שלום https://example.com const a = 1;";
    const urlStart = text.indexOf("https://example.com");
    const codeStart = text.indexOf("const a = 1;");

    const { container } = render(RichText, {
      props: {
        text,
        entities: [
          { kind: "url", offset: urlStart, length: "https://example.com".length },
          { kind: "spoiler", offset: urlStart, length: "https://example.com".length },
          { kind: "pre", offset: codeStart, length: "const a = 1;".length },
        ],
        onlink: vi.fn(),
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    await settle();

    // R32-1: dir="auto" on root, dir="ltr" on pre.
    const rich = container.querySelector<HTMLElement>(".rich")!;
    expect(rich.getAttribute("dir")).toBe("auto");
    const pre = container.querySelector<HTMLElement>(".pre")!;
    expect(pre.getAttribute("dir")).toBe("ltr");

    // R32-3: copy button exists even with codeSyntaxHighlight=false, without syntax token spans.
    expect(pre.querySelector(".pre-copy-btn")).not.toBeNull();
    expect(pre.querySelector(".tok-kw")).toBeNull();

    // R32-2: revealing a concealed link via keyboard focuses the revealed anchor.
    const spoiler = container.querySelector<HTMLElement>('.spoiler[role="button"]')!;
    spoiler.focus();
    await fireEvent.keyDown(spoiler, { key: "Enter" });
    await settle();

    const revealedLink = container.querySelector<HTMLAnchorElement>("a[href]");
    expect(revealedLink).not.toBeNull();
    expect(document.activeElement).toBe(revealedLink);
  });

  it("R36-1: exposes full-name title on read-receipt and reaction names in MessageInfoModal", async () => {
    const longReader = "Александр Константинович Очень-Длинная-Фамилия-Участника";
    const longReactor = "Екатерина Владимировна Сверхдлинное-Имя-Реакции";
    const info: MessageInfoViewState = {
      message: makeMessage(1, { outgoing: true, senderName: "Me", text: "Hi" }),
      readAt: null,
      lastSeen: null,
      participants: [{ userId: 42, name: longReader, photoId: null, date: 1_700_000_000 }],
      reactions: [{ peerId: 43, name: longReactor, photoId: null, emoji: "🔥", date: 1_700_000_010 }],
      reactionsTotal: 1,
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

    const { container } = render(MessageInfoModal, {
      props: {
        info,
        peerId: -1001,
        dialogKind: "group",
        readOutboxMax: 1,
        deletedAtLabel: "Удалено",
        resolvePeerTitle: () => "Fallback",
        onclose: vi.fn(),
        oncopy: vi.fn(),
        onloadmorereactions: vi.fn(),
        ontoggletech: vi.fn(),
        oncopyjson: vi.fn(),
      },
    });
    await settle();

    const names = [...container.querySelectorAll<HTMLElement>(".msg-info-item-name")];
    expect(names).toHaveLength(2);
    expect(names[0].getAttribute("title")).toBe(longReader);
    expect(names[0].textContent).toBe(longReader);
    expect(names[1].getAttribute("title")).toBe(longReactor);
    expect(names[1].textContent).toBe(longReactor);
  });
});
