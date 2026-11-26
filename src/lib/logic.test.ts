import { describe, expect, it } from "vitest";
import {
  dayKey,
  formatCount,
  formatTime,
  inFolder,
  mergeEditedMessage,
  setShowSeconds,
  type Dialog,
  type Folder,
  type Message,
} from "./ipc";
import { liftIn, patchIn } from "./dialogBatch";
import { answerPercent, answerPercents, pollPreviewVisible } from "./poll";
import { strippedBytes, strippedToJpegUrl } from "./stripped";
import type { PollData } from "./ipc";

function dialog(id: number, over: Partial<Dialog> = {}): Dialog {
  return {
    id,
    kind: "user",
    title: `chat ${id}`,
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
    contact: false,
    bot: false,
    presence: null,
    ...over,
  };
}

function folder(over: Partial<Folder> = {}): Folder {
  return {
    id: 1,
    title: "f",
    emoticon: null,
    contacts: false,
    nonContacts: false,
    groups: false,
    channels: false,
    bots: false,
    excludeMuted: false,
    excludeRead: false,
    excludeArchived: false,
    include: [],
    pinnedPeers: [],
    exclude: [],
    ...over,
  };
}

function message(id: number, over: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 7,
    senderId: 7,
    senderName: "Ann",
    date: 1000,
    text: "hi",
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
    ...over,
  };
}

describe("inFolder rule order", () => {
  it("exclude beats include", () => {
    expect(inFolder(dialog(1), folder({ include: [1], exclude: [1] }))).toBe(false);
  });
  it("include beats the kind rules", () => {
    expect(inFolder(dialog(1, { kind: "channel" }), folder({ include: [1] }))).toBe(true);
  });
  it("archived/muted/read filters apply before kind", () => {
    expect(inFolder(dialog(1, { archived: true }), folder({ excludeArchived: true, nonContacts: true }))).toBe(false);
    expect(inFolder(dialog(1, { muted: true }), folder({ excludeMuted: true, nonContacts: true }))).toBe(false);
    expect(inFolder(dialog(1, { unread: 0 }), folder({ excludeRead: true, nonContacts: true }))).toBe(false);
  });
  it("kind mapping: contacts/non-contacts/bots/groups/channels, saved never", () => {
    expect(inFolder(dialog(1, { contact: true }), folder({ contacts: true }))).toBe(true);
    expect(inFolder(dialog(1, { contact: true }), folder({ nonContacts: true }))).toBe(false);
    expect(inFolder(dialog(1), folder({ nonContacts: true }))).toBe(true);
    expect(inFolder(dialog(1, { bot: true }), folder({ bots: true, nonContacts: true }))).toBe(true);
    expect(inFolder(dialog(1, { kind: "group" }), folder({ groups: true }))).toBe(true);
    expect(inFolder(dialog(1, { kind: "channel" }), folder({ channels: true }))).toBe(true);
    expect(inFolder(dialog(1, { kind: "saved" }), folder({ contacts: true, nonContacts: true, groups: true, channels: true, bots: true }))).toBe(false);
  });
});

describe("dayKey", () => {
  it("same local day maps to one key, different days differ", () => {
    const noon = Math.floor(new Date(2026, 5, 15, 12, 0, 0).getTime() / 1000);
    const evening = Math.floor(new Date(2026, 5, 15, 23, 59, 0).getTime() / 1000);
    const nextDay = Math.floor(new Date(2026, 5, 16, 0, 1, 0).getTime() / 1000);
    expect(dayKey(noon)).toBe(dayKey(evening));
    expect(dayKey(noon)).not.toBe(dayKey(nextDay));
  });
});

describe("mergeEditedMessage", () => {
  it("keeps anti-delete bookkeeping, takes the fresh text", () => {
    const old = message(1, { deleted: true, deletedAt: 50, mediaPath: "/kept.jpg", ephemeral: true, stripped: "old-thumb", text: "old" });
    const fresh = message(1, { text: "new", edited: true });
    const merged = mergeEditedMessage(old, fresh);
    expect(merged.text).toBe("new");
    expect(merged.edited).toBe(true);
    expect(merged.deleted).toBe(true);
    expect(merged.deletedAt).toBe(50);
    expect(merged.mediaPath).toBe("/kept.jpg");
    expect(merged.ephemeral).toBe(true);
    expect(merged.stripped).toBe("old-thumb");
  });
  it("a live message stays live", () => {
    const merged = mergeEditedMessage(message(1), message(1, { text: "new" }));
    expect(merged.deleted).toBe(false);
    expect(merged.mediaPath).toBeNull();
  });
  it("keeps the forward header when the fresh edit lacks it", () => {
    const old = message(1, { fwdName: "Ann", fwdDate: 1_700_000_000 });
    const fresh = message(1, { text: "new", edited: true });
    const merged = mergeEditedMessage(old, fresh);
    expect(merged.fwdName).toBe("Ann");
    expect(merged.fwdDate).toBe(1_700_000_000);
    // Like `stripped`, the stored header wins over the fresh row's copy:
    // the merge is conservative (the DB upsert is the replacing path).
    const both = mergeEditedMessage(old, message(1, { fwdName: "Bob", fwdDate: 1_800_000_000 }));
    expect(both.fwdName).toBe("Ann");
    expect(both.fwdDate).toBe(1_700_000_000);
    // No stored header: the fresh one shows.
    const plain = mergeEditedMessage(message(1), message(1, { fwdName: "Bob", fwdDate: 1_800_000_000 }));
    expect(plain.fwdName).toBe("Bob");
    expect(plain.fwdDate).toBe(1_800_000_000);
  });
});

describe("dialog batch helpers", () => {
  it("patchIn reports whether it changed anything", () => {
    const list = [dialog(1), dialog(2)];
    expect(patchIn(list, 9, { unread: 3 })).toBe(false);
    expect(patchIn(list, 2, { unread: 3 })).toBe(true);
    expect(list[1].unread).toBe(3);
    expect(list[0].unread).toBe(0);
  });
  it("liftIn: known pinned keeps position, new pinned goes first, unpinned after the pinned block", () => {
    const list = [dialog(1, { pinned: true }), dialog(2, { pinned: true }), dialog(3), dialog(4)];
    liftIn(list, dialog(2, { pinned: true, lastText: "x" }));
    expect(list.map((d) => d.id)).toEqual([1, 2, 3, 4]);
    liftIn(list, dialog(5, { pinned: true }));
    expect(list.map((d) => d.id)).toEqual([5, 1, 2, 3, 4]);
    liftIn(list, dialog(4, { lastText: "y" }));
    expect(list.map((d) => d.id)).toEqual([5, 1, 2, 4, 3]);
  });
  it("a batch of lifts+patches equals sequential application (one working copy)", () => {
    const base = [dialog(1, { pinned: true }), dialog(2), dialog(3), dialog(4)];
    const batch = [...base];
    liftIn(batch, dialog(3, { lastText: "a" }));
    patchIn(batch, 2, { unread: 5 });
    liftIn(batch, dialog(4, { lastText: "b" }));
    patchIn(batch, 1, { unread: 2 });

    const sequential = [...base];
    const step1 = [...sequential];
    liftIn(step1, dialog(3, { lastText: "a" }));
    const step2 = [...step1];
    patchIn(step2, 2, { unread: 5 });
    const step3 = [...step2];
    liftIn(step3, dialog(4, { lastText: "b" }));
    const step4 = [...step3];
    patchIn(step4, 1, { unread: 2 });

    expect(batch).toEqual(step4);
    // Each lift lands right after the pinned block: 3 first, then 4 before it.
    expect(batch.map((d) => d.id)).toEqual([1, 4, 3, 2]);
  });
});

describe("formatCount", () => {
  it("exact numbers with digit grouping, never compacted to 1.2M", () => {
    expect(formatCount(1234567)).toBe("1\u00A0234\u00A0567");
    expect(formatCount(999)).toBe("999");
    expect(formatCount(0)).toBe("0");
  });
});

describe("showSeconds", () => {
  it("formatTime gains :ss when enabled and loses it when disabled", () => {
    setShowSeconds(true);
    expect(formatTime(1750000000)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    setShowSeconds(false);
    expect(formatTime(1750000000)).toMatch(/^\d{2}:\d{2}$/);
    setShowSeconds(true); // restore the shipping default
  });
});

describe("pollPreviewVisible (results before voting)", () => {
  function poll(over: Partial<PollData> = {}): PollData {
    return {
      pollId: 42,
      question: "Tea or coffee?",
      answers: [
        { text: "Tea", option: "AA==", voters: 3, chosen: false, correct: false },
        { text: "Coffee", option: "AQ==", voters: 9, chosen: false, correct: false },
      ],
      totalVoters: 12,
      closed: false,
      publicVoters: true,
      multipleChoice: false,
      quiz: false,
      hideResultsUntilClose: false,
      creator: false,
      hasResults: true,
      solution: "",
      ...over,
    };
  }

  it("hidden-results poll shows NOTHING to a non-creator before close", () => {
    expect(pollPreviewVisible(poll({ hideResultsUntilClose: true }), true)).toBe(false);
  });
  it("the creator sees the hidden-results preview", () => {
    expect(pollPreviewVisible(poll({ hideResultsUntilClose: true, creator: true }), true)).toBe(true);
  });
  it("closed poll: the preview path is off (normal results path takes over)", () => {
    expect(pollPreviewVisible(poll({ closed: true }), true)).toBe(false);
  });
  it("no voters yet: nothing to preview", () => {
    expect(pollPreviewVisible(poll({ totalVoters: 0 }), true)).toBe(false);
  });
  it("toggle off: no preview", () => {
    expect(pollPreviewVisible(poll(), false)).toBe(false);
  });
  it("public results + toggle on: preview", () => {
    expect(pollPreviewVisible(poll(), true)).toBe(true);
  });
  it("no results payload or empty answers: no preview", () => {
    expect(pollPreviewVisible(poll({ hasResults: false }), true)).toBe(false);
    expect(pollPreviewVisible(poll({ answers: [] }), true)).toBe(false);
  });
});

describe("answerPercent", () => {
  const poll = {
    pollId: 1,
    question: "q",
    answers: [],
    totalVoters: 12,
    closed: false,
    publicVoters: true,
    multipleChoice: false,
    quiz: false,
    hideResultsUntilClose: false,
    creator: false,
    hasResults: true,
    solution: "",
  } satisfies PollData;
  it("3 of 12 is 25%", () => {
    expect(answerPercent(poll, { text: "a", option: "AA==", voters: 3, chosen: false, correct: false })).toBe(25);
  });
  it("zero voters means 0, not NaN", () => {
    expect(answerPercent({ ...poll, totalVoters: 0 }, { text: "a", option: "AA==", voters: 0, chosen: false, correct: false })).toBe(0);
  });
  it("normalizes single-choice poll percentages to 100% with largest remainder", () => {
    const equal3: PollData = {
      ...poll,
      totalVoters: 3,
      answers: [
        { text: "a", option: "QQ==", voters: 1, chosen: false, correct: false },
        { text: "b", option: "Qg==", voters: 1, chosen: false, correct: false },
        { text: "c", option: "Qw==", voters: 1, chosen: false, correct: false },
      ],
    };
    const pcts3 = answerPercents(equal3);
    expect(pcts3).toEqual([34, 33, 33]);
    expect(pcts3.reduce((s, n) => s + n, 0)).toBe(100);
    expect(answerPercent(equal3, equal3.answers[0])).toBe(34);
    expect(answerPercent(equal3, equal3.answers[1])).toBe(33);

    const split6: PollData = {
      ...poll,
      totalVoters: 6,
      answers: [
        { text: "a", option: "QQ==", voters: 1, chosen: false, correct: false },
        { text: "b", option: "Qg==", voters: 1, chosen: false, correct: false },
        { text: "c", option: "Qw==", voters: 4, chosen: false, correct: false },
      ],
    };
    expect(answerPercents(split6)).toEqual([17, 17, 66]);
  });
  it("keeps multiple-choice poll percentages independent (can exceed 100%)", () => {
    const multi: PollData = {
      ...poll,
      totalVoters: 10,
      multipleChoice: true,
      answers: [
        { text: "a", option: "QQ==", voters: 8, chosen: false, correct: false },
        { text: "b", option: "Qg==", voters: 7, chosen: false, correct: false },
      ],
    };
    expect(answerPercents(multi)).toEqual([80, 70]);
  });
});

describe("mergeEditedMessage poll preservation", () => {
  const poll: PollData = {
    pollId: 42,
    question: "q",
    answers: [{ text: "a", option: "AA==", voters: 1, chosen: false, correct: false }],
    totalVoters: 1,
    closed: false,
    publicVoters: true,
    multipleChoice: false,
    quiz: false,
    hideResultsUntilClose: false,
    creator: false,
    hasResults: true,
    solution: "",
  };
  it("a plain edit must not drop the stored poll", () => {
    const merged = mergeEditedMessage(message(1, { kind: "poll", poll }), message(1, { text: "new" }));
    expect(merged.poll).toEqual(poll);
  });
  it("a poll-update refresh carries the fresh payload and wins", () => {
    const fresh = { ...poll, totalVoters: 5 };
    const merged = mergeEditedMessage(message(1, { kind: "poll", poll }), message(1, { kind: "poll", poll: fresh }));
    expect(merged.poll).toEqual(fresh);
  });
});

describe("stripped thumbnail splice", () => {
  it("rejects non-v1 and short payloads", () => {
    expect(strippedBytes("")).toBeNull();
    expect(strippedBytes(btoa(String.fromCharCode(2, 10, 10)))).toBeNull();
    expect(strippedToJpegUrl(new Uint8Array([1, 10]))).toBeNull();
  });
  it("assembles a JPEG with patched dimensions and EOI", async () => {
    const packed = new Uint8Array([1, 24, 32, 0x00, 0x01, 0x02, 0x03]);
    const url = strippedToJpegUrl(packed);
    expect(url).toBeTruthy();
    const buf = new Uint8Array(await (await fetch(url!)).arrayBuffer());
    URL.revokeObjectURL(url!);
    expect(buf[0]).toBe(0xff);
    expect(buf[1]).toBe(0xd8);
    expect(buf[buf.length - 2]).toBe(0xff);
    expect(buf[buf.length - 1]).toBe(0xd9);
    expect(buf[158]).toBe(0xff);
    expect(buf[159]).toBe(0xc0);
    expect((buf[163] << 8) | buf[164]).toBe(24);
    expect((buf[165] << 8) | buf[166]).toBe(32);
    expect(buf[167]).toBe(3);
    expect(buf.length).toBe(623 + 4 + 2);
  });
});