import { fireEvent, render } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import QuickChatsDock from "../QuickChatsDock.svelte";
import { collapseSpamItems } from "../antiSpam";
import { isDiscreteMouseWheel, normalizeWheelDeltaPx } from "../smoothScroll";
import { sanitizeTextWithEntities } from "../textSanitize";
import { autoLinkEntities } from "../richText";
import { computeOwedStatus, loadOwedState } from "../owedTracker";
import {
  enqueueShellActions,
  pendingShellActionsQueue,
  releaseShellActionDrain,
  requeueShellActionFront,
  subscribeShellActionQueue,
  tryAcquireShellActionDrain,
} from "../ipc";
import { makeDialog, makeMessage } from "../test-setup/fixtures";

beforeEach(() => {
  pendingShellActionsQueue.splice(0);
});

describe("Wave 8 MawGram adaptations", () => {
  it("distinguishes discrete mouse wheels from precision trackpads in smoothScroll", () => {
    const mouseWheel = new WheelEvent("wheel", { deltaY: 120, deltaMode: 0 });
    const lineWheel = new WheelEvent("wheel", { deltaY: 3, deltaMode: 1 });
    const trackpadSmall = new WheelEvent("wheel", { deltaY: 8, deltaMode: 0 });
    const trackpad2D = new WheelEvent("wheel", { deltaY: 120, deltaX: 12, deltaMode: 0 });
    const zoomGesture = Object.assign(new WheelEvent("wheel", { deltaY: 120, deltaMode: 0 }), { ctrlKey: true });

    expect(isDiscreteMouseWheel(mouseWheel)).toBe(true);
    expect(isDiscreteMouseWheel(lineWheel)).toBe(true);
    expect(isDiscreteMouseWheel(trackpadSmall)).toBe(false);
    expect(isDiscreteMouseWheel(trackpad2D)).toBe(false);
    expect(isDiscreteMouseWheel(zoomGesture)).toBe(false);
    expect(normalizeWheelDeltaPx(lineWheel, 600)).toBe(96);
  });

  it("excludes mentions, URLs, and long captions from smart flood collapse", () => {
    const base = 1_700_000_000;
    const mkItem = (id: number, text: string, kind: "text" | "gif" = "text") => {
      const m = makeMessage(id, { senderId: 7, outgoing: false, date: base + id, kind, text });
      return { key: id, first: m, parts: [m], text, out: false, joined: false, tail: true };
    };
    const items = [
      mkItem(1, "лол"),
      mkItem(2, "ха"),
      mkItem(3, "ок"),
      mkItem(4, "да"),
      mkItem(5, "@alice"),
      mkItem(6, "https://t.me/test"),
      mkItem(7, "Очень важное описание гифки больше двадцати символов", "gif"),
    ];
    const collapsed = collapseSpamItems(items, false, new Set(), { smartFlood: true, isGroup: true });
    // First 4 short spam messages collapse into 1 item; mention, URL, and captioned GIF stay uncollapsed.
    expect(collapsed.length).toBe(4);
    expect(collapsed[0].spamCount).toBe(4);
    expect(collapsed[1].text).toBe("@alice");
    expect(collapsed[2].text).toBe("https://t.me/test");
    expect(collapsed[3].first.id).toBe(7);
  });

  it("labels Saved Messages and hides names and avatars inside the streamer dock", async () => {
    const dialogs = [makeDialog({ id: 10, kind: "saved", title: "" }), makeDialog({ id: 20, title: "Виктор" })];
    const { container, rerender } = render(QuickChatsDock, {
      props: { dialogs, activeId: 10, slot: "acc1", onopen: vi.fn(), onremove: vi.fn(), onreorder: vi.fn() },
    });
    expect(container.querySelector(".dock-chip")?.getAttribute("aria-label")).toBe("Избранное");
    expect(container.textContent).toContain("Виктор");
    await rerender({ streamerMode: true });
    expect(container.innerHTML).not.toMatch(/Виктор|Избранное/);
    expect(container.querySelector(".chip-avatar img, .chip-avatar .avatar")).toBeNull();
    expect(container.querySelector(".dock-chip")?.getAttribute("aria-label")).toBe("Чат 1");
  });

  it("keeps diagonal trackpad gestures native and handles page scrolling in the quick dock", async () => {
    const { container } = render(QuickChatsDock, {
      props: { dialogs: [makeDialog({ id: 10 }), makeDialog({ id: 20 })], activeId: 10,
        slot: "acc1", onopen: vi.fn(), onremove: vi.fn(), onreorder: vi.fn() },
    });
    const dock = container.querySelector<HTMLElement>(".dock-scroll")!;
    Object.defineProperties(dock, { scrollWidth: { value: 400 }, clientWidth: { value: 150 } });
    await fireEvent.wheel(dock, { deltaY: 80, deltaX: 12 });
    expect(dock.scrollLeft).toBe(0);
    await fireEvent.wheel(dock, { deltaY: 1, deltaMode: 2 });
    expect(dock.scrollLeft).toBe(150);
  });

  it("renders QuickChatsDock with badges and triggers open & middle-click split-view", async () => {
    const d1 = makeDialog({ id: 10, title: "Алиса", unread: 3 });
    const d2 = makeDialog({ id: 20, title: "Команда", unread: 0 });
    const onopen = vi.fn();
    const onopensplit = vi.fn();
    const onremove = vi.fn();
    const onreorder = vi.fn();

    const { getByTestId, getByText } = render(QuickChatsDock, {
      props: {
        dialogs: [d1, d2],
        activeId: 10,
        splitId: 20,
        slot: "acc1",
        showNames: true,
        onopen,
        onopensplit,
        onremove,
        onreorder,
      },
    });

    expect(getByTestId("quick-chats-dock")).toBeTruthy();
    expect(getByText("3")).toBeTruthy();
    await fireEvent.click(getByText("Команда"));
    expect(onopen).toHaveBeenCalledWith(d2);

    await fireEvent(getByText("Алиса").closest("button")!, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    expect(onopensplit).toHaveBeenCalledWith(d1);
  });

  it("serializes shared shell-action FIFO queue safely across remounts", () => {
    const woke = vi.fn();
    const unsub = subscribeShellActionQueue(woke);
    enqueueShellActions([
      { kind: "switch_account", slot: "2" },
      { kind: "toggle_ghost" },
    ]);
    expect(woke).toHaveBeenCalledTimes(1);
    expect(tryAcquireShellActionDrain()).toBe(true);
    expect(tryAcquireShellActionDrain()).toBe(false);

    const first = pendingShellActionsQueue.shift()!;
    requeueShellActionFront(first);
    expect(pendingShellActionsQueue.map((a) => a.kind)).toEqual(["switch_account", "toggle_ghost"]);

    releaseShellActionDrain();
    expect(woke).toHaveBeenCalledTimes(2);
    expect(tryAcquireShellActionDrain()).toBe(true);
    releaseShellActionDrain();
    unsub();
  });

  it("strips bidi control after an unpaired high surrogate and trims unmatched URL brackets in O(N)", () => {
    const sanitized = sanitizeTextWithEntities("\uD800\u202Eabc", []);
    expect(sanitized.text).not.toContain("\u202E");
    expect(sanitized.text).toContain("abc");

    const balanced = autoLinkEntities("see (https://en.wikipedia.org/wiki/Foo_(bar)).]");
    expect(balanced).toHaveLength(1);
    const extracted = "see (https://en.wikipedia.org/wiki/Foo_(bar)).]".slice(
      balanced[0]!.offset,
      balanced[0]!.offset + balanced[0]!.length,
    );
    expect(extracted).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");

    // Balanced IPv6 brackets stay intact while outer wrapping `]` is stripped.
    const ipv6Src = "dns [https://[2606:4700:4700::1111]].";
    const ipv6 = autoLinkEntities(ipv6Src);
    expect(ipv6).toHaveLength(1);
    expect(ipv6Src.slice(ipv6[0]!.offset, ipv6[0]!.offset + ipv6[0]!.length)).toBe(
      "https://[2606:4700:4700::1111]",
    );
  });

  it("handles antiSpam duplicate+flood combinations, URL protection, and expanded flood runs", () => {
    const base = 1_700_000_000;
    const wrap = (id: number, date: number, text: string) => {
      const m = makeMessage(id, { senderId: 7, date, text });
      return {
        key: m.id,
        first: m,
        tail: true,
        text: m.text,
        out: m.outgoing,
        joined: false,
        parts: [m],
      };
    };

    // 1. Distinct URLs differing only by case must NOT collapse as duplicates.
    const urlItems = [
      wrap(1, base, "https://example.com/A"),
      wrap(2, base + 5, "https://example.com/a"),
    ];
    expect(collapseSpamItems(urlItems, true, new Set(), { smartFlood: true, isGroup: true })).toHaveLength(2);

    // 2. Straddling duplicate at window edge: a(0), b(60), c(120), d(180), d(360) -> +4 + d(360).
    const straddle = [
      wrap(10, base, "a"),
      wrap(11, base + 60, "b"),
      wrap(12, base + 120, "c"),
      wrap(13, base + 180, "d"),
      wrap(14, base + 360, "d"),
    ];
    const straddleRes = collapseSpamItems(straddle, true, new Set(), { smartFlood: true, isGroup: true });
    expect(straddleRes).toHaveLength(2);
    expect(straddleRes[0]!.floodCollapsed).toBe(true);
    expect(straddleRes[0]!.spamCount).toBe(4);
    expect(straddleRes[1]!.first.id).toBe(14);

    // 3. Expanding a mixed flood run `[a, b, b, c]` must NOT re-collapse `b, b` into ×2.
    const mixed = [
      wrap(20, base, "a"),
      wrap(21, base + 10, "b"),
      wrap(22, base + 20, "b"),
      wrap(23, base + 30, "c"),
    ];
    const expandedMixed = collapseSpamItems(mixed, true, new Set([20]), { smartFlood: true, isGroup: true });
    expect(expandedMixed).toHaveLength(4);
    expect(expandedMixed.every((item) => item.spamCount === 1)).toBe(true);
  });

  it("computes owed reply rings with 1-min grace, night visibility, question exemption, and Ghost Mode locallyViewed", () => {
    const emptyState = loadOwedState("test-owed-empty");
    // Night window: 23:30 local -> 00:05 local (35 minutes elapsed across quiet hours)
    const sentAtNight = new Date(2026, 11, 10, 23, 30, 0).getTime();
    const nowAtNight = new Date(2026, 11, 11, 0, 5, 0).getTime();
    const nightDialog = makeDialog({
      id: 42,
      kind: "user",
      unread: 0,
      lastOutgoing: false,
      lastText: "Ок?",
      lastDate: Math.floor(sentAtNight / 1000),
    });

    // Question mark must NOT be filtered as a low-urgency ack, and night hours must keep the ring visible.
    const nightOwed = computeOwedStatus(nightDialog, emptyState, nowAtNight, { streamerMode: false });
    expect(nightOwed).not.toBeNull();
    expect(nightOwed!.tier).toBe("calm");
    expect(nightOwed!.ratio).toBeGreaterThanOrEqual(0.16);

    // 1-minute grace threshold: 45s -> null, 65s -> visible.
    expect(computeOwedStatus(nightDialog, emptyState, sentAtNight + 45_000, { streamerMode: false })).toBeNull();
    expect(computeOwedStatus(nightDialog, emptyState, sentAtNight + 65_000, { streamerMode: false })).not.toBeNull();

    // Ghost Mode: unread > 0 is hidden until locallyViewed is true.
    const ghostDialog = makeDialog({
      id: 43,
      kind: "user",
      unread: 2,
      lastOutgoing: false,
      lastText: "Привет, когда созвон?",
      lastDate: Math.floor(sentAtNight / 1000),
    });
    expect(
      computeOwedStatus(ghostDialog, emptyState, nowAtNight, { streamerMode: false, locallyViewed: false }),
    ).toBeNull();
    expect(
      computeOwedStatus(ghostDialog, emptyState, nowAtNight, { streamerMode: false, locallyViewed: true }),
    ).not.toBeNull();
  });
});
