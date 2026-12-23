import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collapseSpamItems, spamSignature, type CollapsibleTimelineItem } from "../antiSpam";
import { MIN_SCHEDULE_LEAD_SEC, toLocalDateTimeInput, validateScheduleInput } from "../chatSchedule";
import {
  getCurrencyRates,
  resetCurrencyRatesCacheForTest,
  resolveRateGroupFreshness,
  type CurrencyRatesSnapshot,
} from "../currencyLens";
import { expandGroupMentions, type GroupMentionsConfig } from "../groupMentions";
import { extractTrailingInlineMath } from "../inlineMath";
import type { Message } from "../ipc";
import {
  acceptKeyOffer,
  clearP2pKeysForSlot,
  createKeyOffer,
  hasPendingKeyReply,
  markKeyOfferReplySent,
  parseP2pEnvelope,
} from "../p2pCrypto";
import { isPhoneBlurred, needsPhoneReveal } from "../phoneMask";
import RichText from "../RichText.svelte";
import ScheduleSendModal from "../ScheduleSendModal.svelte";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async () => {
  const actual = await vi.importActual<typeof import("@tauri-apps/api/core")>("@tauri-apps/api/core");
  return {
    ...actual,
    invoke: invokeMock,
  };
});

function makeMsg(id: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    peerId: 1,
    senderId: 42,
    senderName: "Alice",
    date: 1_700_000_000,
    text: "",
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

function makeItem(msg: Message): CollapsibleTimelineItem {
  return {
    key: msg.id,
    first: msg,
    parts: [msg],
    text: msg.text,
    out: msg.outgoing,
    joined: false,
    tail: true,
  };
}

describe("Wave 7A audit regression fixes", () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockReset();
    resetCurrencyRatesCacheForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("#024: expandGroupMentions skips URLs, inline code, fenced code, and markdown links", () => {
    const cfg: GroupMentionsConfig = {
      enabled: true,
      groupsOnly: true,
      groups: [
        { id: "g1", trigger: "team", usernames: ["reader"], cooldownSec: 0, enabled: true },
      ],
    };

    expect(expandGroupMentions("https://example.com/my-team", "group", cfg).text).toBe(
      "https://example.com/my-team",
    );
    expect(expandGroupMentions("Check `team` and ```\nteam\n```", "group", cfg).text).toBe(
      "Check `team` and ```\nteam\n```",
    );
    expect(expandGroupMentions("[team](https://example.com/team) ping team!", "group", cfg).text).toBe(
      "[team](https://example.com/team) ping @reader!",
    );
  });

  it("#034: distinct documents sharing filename and size are never collapsed by antiSpam", () => {
    const f1 = makeMsg(1, { kind: "file", fileName: "report.pdf", fileSize: 12345 });
    const f2 = makeMsg(2, { kind: "file", fileName: "report.pdf", fileSize: 12345 });
    expect(spamSignature(f1)).toBeNull();
    const out = collapseSpamItems([makeItem(f1), makeItem(f2)], true, new Set());
    expect(out).toHaveLength(2);
    expect(out.every((item) => item.spamCount === 1)).toBe(true);
  });

  it("#035: smartFlood compares every candidate against the first message in the series", () => {
    const t0 = 1_700_000_000;
    const items = [
      makeItem(makeMsg(1, { date: t0, text: "a" })),
      makeItem(makeMsg(2, { date: t0 + 290, text: "b" })),
      makeItem(makeMsg(3, { date: t0 + 580, text: "c" })),
      makeItem(makeMsg(4, { date: t0 + 870, text: "d" })),
    ];
    const out = collapseSpamItems(items, false, new Set(), { smartFlood: true, isGroup: true });
    expect(out).toHaveLength(4);
    expect(out.every((item) => item.spamCount === 1)).toBe(true);
  });

  it("#047: hidePhoneMode='off' never blurs and never requires a reveal click", () => {
    expect(isPhoneBlurred("off", false)).toBe(false);
    expect(needsPhoneReveal("off", false)).toBe(false);
    expect(isPhoneBlurred("spoiler", false)).toBe(true);
    expect(needsPhoneReveal("spoiler", false)).toBe(true);
    expect(isPhoneBlurred("hidden", false)).toBe(false);
    expect(needsPhoneReveal("hidden", false)).toBe(true);
  });

  it("#050: RichText dispatches validated kyus://settings/<tab> deeplinks to onlink", async () => {
    const onlink = vi.fn();
    const { getByRole } = render(RichText, {
      props: {
        text: "Open kyus://settings/privacy now",
        entities: [],
        onlink,
        onmention: vi.fn(),
        onmentionid: vi.fn(),
      },
    });
    const link = getByRole("link", { name: "kyus://settings/privacy" });
    await fireEvent.click(link);
    expect(onlink).toHaveBeenCalledWith({ href: "kyus://settings/privacy", label: "kyus://settings/privacy" });
  });

  it("#051: extractTrailingInlineMath rejects full division-by-zero expression instead of salvaging tail", () => {
    expect(extractTrailingInlineMath("10 / 0 + 1=")).toBeNull();
    expect(extractTrailingInlineMath("Total 10 / 0 + 1=")).toBeNull();
    expect(extractTrailingInlineMath("sqrt(-1) + 2=")).toBeNull();
    expect(extractTrailingInlineMath("Total 1200*0.15=")).toEqual({
      start: 6,
      end: 16,
      expr: "1200*0.15",
      value: "180",
    });
  });

  it("#054 & #078: currency group freshness tracks crypto separately and ignores stale out-of-order fetch", async () => {
    const snap: CurrencyRatesSnapshot = {
      base: "USD",
      updatedAt: 2_000,
      rates: { USD: 1, RUB: 95, TON: 0.2 },
      source: "live",
      fiatUpdatedAt: 2_000,
      fiatSource: "live",
      cryptoUpdatedAt: 1_000,
      cryptoSource: "cache",
    };
    expect(resolveRateGroupFreshness(snap, ["USD", "RUB"])).toEqual({
      source: "live",
      updatedAt: 2_000,
      mixedStale: false,
    });
    expect(resolveRateGroupFreshness(snap, ["TON", "RUB"])).toEqual({
      source: "cache",
      updatedAt: 1_000,
      mixedStale: true,
    });

    let resolveOlder!: (v: CurrencyRatesSnapshot) => void;
    let resolveNewer!: (v: CurrencyRatesSnapshot) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<CurrencyRatesSnapshot>((r) => { resolveOlder = r; }))
      .mockImplementationOnce(() => new Promise<CurrencyRatesSnapshot>((r) => { resolveNewer = r; }));

    const pOlder = getCurrencyRates(true);
    const pNewer = getCurrencyRates(true);
    const nowSec = Math.floor(Date.now() / 1000);
    resolveNewer({ base: "USD", updatedAt: nowSec, rates: { USD: 1, RUB: 99 }, source: "live" });
    await pNewer;
    resolveOlder({ base: "USD", updatedAt: nowSec - 500, rates: { USD: 1, RUB: 80 }, source: "cache" });
    await pOlder;

    const current = await getCurrencyRates(false);
    expect(current.rates.RUB).toBe(99);
  });

  it("joins a pending manual rate refresh on reopen even with a fresh cache", async () => {
    const snapshot = { base: "USD", updatedAt: Math.floor(Date.now() / 1000), source: "live" };
    invokeMock.mockResolvedValueOnce({ ...snapshot, rates: { USD: 1, RUB: 90 } });
    await getCurrencyRates();
    let finish!: (value: CurrencyRatesSnapshot) => void;
    invokeMock.mockImplementationOnce(() => new Promise<CurrencyRatesSnapshot>((r) => { finish = r; }));
    const manual = getCurrencyRates(true);
    const reopened = getCurrencyRates();
    finish({ ...snapshot, rates: { USD: 1, RUB: 100 } });
    await manual;
    expect((await reopened).rates.RUB).toBe(100);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("retries after a backend fallback instead of caching base rates for six hours", async () => {
    const snapshot = { base: "USD", updatedAt: Math.floor(Date.now() / 1000) };
    invokeMock
      .mockResolvedValueOnce({ ...snapshot, source: "fallback", rates: { USD: 1, RUB: 92 } })
      .mockResolvedValueOnce({ ...snapshot, source: "live", rates: { USD: 1, RUB: 99 } });
    expect((await getCurrencyRates()).source).toBe("fallback");
    expect((await getCurrencyRates()).rates.RUB).toBe(99);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a successful concurrent quote when the later refresh only has fallback rates", async () => {
    const snapshot = { base: "USD", updatedAt: Math.floor(Date.now() / 1000) };
    let finish!: (value: CurrencyRatesSnapshot) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<CurrencyRatesSnapshot>((r) => { finish = r; }))
      .mockResolvedValueOnce({ ...snapshot, source: "fallback", rates: { USD: 1, RUB: 92 } });
    const first = getCurrencyRates();
    await getCurrencyRates(true);
    finish({ ...snapshot, source: "live", rates: { USD: 1, RUB: 99 } });
    await first;
    expect((await getCurrencyRates()).rates.RUB).toBe(99);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("labels reused rates as cached and preserves the timestamp of carried quotes", async () => {
    const now = Math.floor(Date.now() / 1000);
    invokeMock.mockResolvedValueOnce({
      base: "USD", updatedAt: now, rates: { USD: 1, RUB: 90, TON: 0.2 },
      source: "live", fiatSource: "live", cryptoSource: "cache", cryptoUpdatedAt: now - 60,
    });
    const first = await getCurrencyRates();
    const reused = await getCurrencyRates();
    expect(first.fiatSource).toBe("live");
    expect(reused.source).toBe("cache");
    expect(reused.fiatSource).toBe("cache");
    expect(reused.cryptoUpdatedAt).toBe(now - 60);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("#057: failed P2P reply offer remains retryable until confirmed sent", async () => {
    clearP2pKeysForSlot("alice");
    clearP2pKeysForSlot("bob");
    const aliceOffer = await createKeyOffer("alice", 200);
    const aliceEnv = parseP2pEnvelope(aliceOffer);
    expect(aliceEnv?.kind).toBe("key");
    if (!aliceEnv || aliceEnv.kind !== "key") return;

    const first = await acceptKeyOffer("bob", 100, aliceEnv.pubKey);
    expect(first.replyOffer).toBeTruthy();
    expect(hasPendingKeyReply("bob", 100, aliceEnv.pubKey)).toBe(true);

    // Simulate send failure: accepting again must return the exact same replyOffer to retry.
    const retry = await acceptKeyOffer("bob", 100, aliceEnv.pubKey);
    expect(retry.replyOffer).toBe(first.replyOffer);

    // Once marked sent, retry is no longer pending.
    markKeyOfferReplySent("bob", 100, aliceEnv.pubKey);
    expect(hasPendingKeyReply("bob", 100, aliceEnv.pubKey)).toBe(false);
    const afterSent = await acceptKeyOffer("bob", 100, aliceEnv.pubKey);
    expect(afterSent.replyOffer).toBeNull();
  });

  it("#058: schedule validation enforces 15s lead time and keeps modal open on invalid submit", async () => {
    const nowMs = new Date(2026, 5, 10, 12, 0, 0, 0).getTime();
    expect(MIN_SCHEDULE_LEAD_SEC).toBe(15);
    expect(validateScheduleInput("2026-06-10T12:00:14", nowMs)).toBeNull();
    expect(validateScheduleInput("2026-06-10T12:00:15", nowMs)).toBe(
      Math.floor(new Date("2026-06-10T12:00:15").getTime() / 1000),
    );

    const onschedule = vi.fn();
    const oninvalid = vi.fn();
    const onclose = vi.fn();
    const { getByText, getByRole } = render(ScheduleSendModal, {
      props: {
        initialValue: toLocalDateTimeInput(Date.now() - 60_000),
        onschedule,
        oninvalid,
        onclose,
      },
    });
    await fireEvent.click(getByText("Запланировать"));
    await waitFor(() => {
      expect(getByRole("alert").textContent).toContain("15 секунд");
    });
    expect(onschedule).not.toHaveBeenCalled();
    expect(onclose).not.toHaveBeenCalled();
    expect(oninvalid).toHaveBeenCalledTimes(1);
  });
});
