import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import ChatPinsDrawer from "../ChatPinsDrawer.svelte";
import ChatComposerBanner from "../ChatComposerBanner.svelte";
import ScheduleSendModal from "../ScheduleSendModal.svelte";
import SignedGiftModal from "../SignedGiftModal.svelte";
import RichEditorModal from "../RichEditorModal.svelte";
import type { Message } from "../ipc";
import type { QueueEntry } from "../outbox";

function makeMessage(id: number, text: string): Message {
  return {
    id,
    peerId: 10,
    senderId: 10,
    senderName: "Alice",
    date: 1_700_000_000,
    text,
    kind: "text",
    outgoing: false,
    edited: false,
    imageW: 0,
    imageH: 0,
    fileName: "",
    fileSize: 0,
    playable: false,
    groupedId: null,
    reactions: [],
    replyToId: null,
    entities: [],
    web: null,
    duration: 0,
    ephemeral: false,
    deleted: false,
    deletedAt: null,
    mediaPath: null,
    stripped: null,
    fwdName: undefined,
    fwdDate: undefined,
    poll: null,
    comments: false,
    repliesCount: 0,
    invertMedia: false,
    forwards: 0,
    inlineKeyboard: null,
    richContent: null,
    exportProtected: false,
    topicId: null,
  };
}

describe("Wave 8 UI decomposition & modal a11y", () => {
  afterEach(() => {
    cleanup();
  });

  it("ChatPinsDrawer renders merged local/server pins and dispatches actions", async () => {
    const m1 = makeMessage(1, "Server pinned note");
    const m2 = makeMessage(2, "Local pinned note");
    const onjump = vi.fn();
    const onunpinlocal = vi.fn();
    const onunpinserver = vi.fn();
    const onclearlocal = vi.fn();
    const onloadmore = vi.fn();

    const { getByRole, getByText } = render(ChatPinsDrawer, {
      props: {
        mergedPins: [
          { messageId: 1, local: false, server: true },
          { messageId: 2, local: true, server: false },
        ],
        localPinsCount: 1,
        localPinById: new Map([[2, { peerId: 10, messageId: 2, pinnedAt: 100, message: m2 }]]),
        serverPinById: new Map([[1, m1]]),
        byId: new Map(),
        serverPinnedComplete: false,
        snippetOf: (m) => m.text,
        onclearlocal,
        onjump,
        onunpinlocal,
        onunpinserver,
        onloadmore,
      },
    });

    await fireEvent.click(getByText("Server pinned note"));
    expect(onjump).toHaveBeenCalledWith(1);

    await fireEvent.click(getByRole("button", { name: "Открепить у всех" }));
    expect(onunpinserver).toHaveBeenCalledWith(m1);

    await fireEvent.click(getByRole("button", { name: "Открепить у себя" }));
    expect(onunpinlocal).toHaveBeenCalledWith(2);

    await fireEvent.click(getByRole("button", { name: "Очистить мои закрепы в этом чате" }));
    expect(onclearlocal).toHaveBeenCalledTimes(1);

    await fireEvent.click(getByRole("button", { name: "Загрузить ещё" }));
    expect(onloadmore).toHaveBeenCalledTimes(1);
  });

  it("announces initial pinned-message loading", () => {
    const { getByRole } = render(ChatPinsDrawer, {
      props: {
        mergedPins: [], localPinsCount: 0, localPinById: new Map(), serverPinById: new Map(), byId: new Map(),
        loading: true, snippetOf: (m) => m.text, onclearlocal: vi.fn(), onjump: vi.fn(),
        onunpinlocal: vi.fn(), onunpinserver: vi.fn(), onloadmore: vi.fn(),
      },
    });
    expect(getByRole("status").textContent).toContain("Загрузка");
  });

  it("ChatComposerBanner renders reply bar, outgoing queue, failed jobs, and uploads", async () => {
    const msg = makeMessage(7, "Original message");
    const queueEntry: QueueEntry = {
      id: 42,
      label: "Pending msg",
      sending: false,
      error: "NETWORK",
    };
    const oncancelcompose = vi.fn();
    const onqueueaction = vi.fn();
    const onretryoutgoing = vi.fn();

    const { getByRole, getAllByRole, container } = render(ChatComposerBanner, {
      props: {
        replyTo: msg,
        senderOf: (m) => m.senderName,
        snippetOf: (m) => m.text,
        oncancelcompose,
        outgoingQueue: [
          queueEntry,
          { ...queueEntry, id: 43, error: "CORRUPT_ROW: parse error" },
          { ...queueEntry, id: 44, error: "PEER_PURGE_PENDING" },
        ],
        onqueueaction,
        failedOutgoing: [{ id: 9, error: "timeout", payload: { label: "Photo.jpg" } }],
        outgoingLabel: (p) => String((p as { label: string }).label),
        onretryoutgoing,
        uploads: [{ token: "t1", name: "archive.zip", size: 200, done: 100 }],
      },
    });

    expect(container.textContent).toContain("Ответ: Alice");
    expect(container.textContent).toContain("archive.zip");
    expect(container.textContent).toContain("50%");

    await fireEvent.click(getByRole("button", { name: "Отменить" }));
    expect(oncancelcompose).toHaveBeenCalledTimes(1);

    const retryButtons = getAllByRole("button", { name: "Повторить" });
    expect(retryButtons).toHaveLength(2); // network error and failed upload
    expect(container.querySelectorAll(".queue-cancel")).toHaveLength(3);
    await fireEvent.click(retryButtons[0]);
    expect(onqueueaction).toHaveBeenCalledWith(queueEntry, false);

    await fireEvent.click(retryButtons[1]);
    expect(onretryoutgoing).toHaveBeenCalledTimes(1);
  });

  it("restores focus to invoker when ScheduleSendModal, SignedGiftModal, and RichEditorModal unmount", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.appendChild(trigger);

    try {
      trigger.focus();
      expect(document.activeElement).toBe(trigger);
      const s1 = render(ScheduleSendModal, {
        props: {
          initialValue: "",
          onschedule: vi.fn(),
          oninvalid: vi.fn(),
          onclose: vi.fn(),
        },
      });
      expect(document.activeElement).not.toBe(trigger);
      s1.unmount();
      expect(document.activeElement).toBe(trigger);

      trigger.focus();
      const s2 = render(SignedGiftModal, {
        props: {
          slot: "default",
          recipientId: 1,
          recipientName: "Bob",
          onclose: vi.fn(),
        },
      });
      expect(document.activeElement).not.toBe(trigger);
      s2.unmount();
      expect(document.activeElement).toBe(trigger);

      trigger.focus();
      const s3 = render(RichEditorModal, {
        props: {
          initial: "hello",
          onsend: vi.fn().mockResolvedValue(undefined),
          onclose: vi.fn(),
        },
      });
      expect(document.activeElement).not.toBe(trigger);
      s3.unmount();
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });
});
