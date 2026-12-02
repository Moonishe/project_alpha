import { describe, expect, it } from "vitest";
import { applyEphemeralEvent, visibleEphemeral, type EphemeralChatMessage } from "../welcomeMessages";

const message: EphemeralChatMessage = {
  id: 8, peerId: -1000000001234, senderId: 55, topicId: 2, anchorMessageId: 101,
  sentAt: 1_700_000_000, text: "Добро пожаловать!", hasMedia: false, hasRichContent: false,
};

describe("ephemeral chat overlay", () => {
  it("scopes delivery to the intended chat and topic and expires it", () => {
    const items = applyEphemeralEvent([], { type: "ephemeralMessage", message, edited: false }, 0);
    expect(visibleEphemeral(items, message.peerId, message.topicId, 10)).toEqual([message]);
    expect(visibleEphemeral(items, -1000000009999, message.topicId, 10)).toEqual([]);
    expect(visibleEphemeral(items, message.peerId, 3, 10)).toEqual([]);
    expect(visibleEphemeral(items, message.peerId, 2, 1_000_000)).toEqual([]);
  });

  it("replaces existing overlays and ignores stale edits after removal", () => {
    const initial = applyEphemeralEvent([], { type: "ephemeralMessage", message, edited: false }, 0);
    const changed = { ...message, text: "Обновлено" };
    const edit = { type: "ephemeralMessage", message: changed, edited: true } as const;
    const edited = applyEphemeralEvent(initial, edit, 100);
    expect(visibleEphemeral(edited, message.peerId, 2, 200)).toEqual([changed]);
    const deleted = applyEphemeralEvent(edited, { type: "ephemeralMessagesDeleted", peerId: message.peerId, ids: [8] }, 300);
    expect(applyEphemeralEvent(deleted, edit, 400)).toEqual([]);
  });
});
