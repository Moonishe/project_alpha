import type { AppSettings, Dialog, Message, PeerSummary } from "../ipc";

/** A private-chat dialog with every field filled the way the backend sends it. */
export function makeDialog(overrides: Partial<Dialog> = {}): Dialog {
  return {
    id: 7,
    kind: "user",
    title: "Alice",
    lastText: "",
    lastDate: 0,
    lastOutgoing: false,
    lastId: 0,
    unread: 0,
    pinned: false,
    localPinOrder: 0,
    archived: false,
    photoId: null,
    readOutbox: 0,
    unreadReactions: 0,
    muted: false,
    contact: true,
    bot: false,
    presence: null,
    ...overrides,
  };
}

/** A text message fixture; override any field per test. */
export function makeMessage(id: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 7,
    senderId: 42,
    senderName: "Alice",
    date: 1_700_000_000 + id,
    text: `message ${id}`,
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
    duration: 0,
    entities: [],
    web: null,
    replyToId: null,
    deleted: false,
    deletedAt: null,
    mediaPath: null,
    ...overrides,
  };
}

export function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ghostRead: false,
    ghostTyping: false,
    ghostOnline: false,
    saveDeleted: false,
    saveTtl: false,
    cacheRemovedChats: false,
    stripTrackingOnOpen: false,
    stripTrackingOnPaste: false,
    dateOfForwardedMsg: true,
    showResultsBeforeVoting: true,
    unlimitedPins: false,
    showSeconds: false,
    lazyAccounts: false,
    shredBeforeDelete: false,
    proxyUrl: "",
    deviceModel: "",
    systemVersion: "",
    appVersion: "",
    ...overrides,
  };
}

export function makePeer(overrides: Partial<PeerSummary> = {}): PeerSummary {
  return { kind: "user", title: "Alice", photoId: null, ...overrides };
}