import { describe, expect, it } from "vitest";
import { assessWebLink } from "../linkGuard";
import { extractTrailingInlineMath } from "../inlineMath";
import { spamSignature } from "../antiSpam";
import { hsvToHex } from "../colorUtils";
import { parseFloodWaitSec } from "../autoArchiver";
import { rewriteBetterPreviewLinks } from "../betterPreviews";
import { expandGroupMentions } from "../groupMentions";
import { mergeEditedMessage, type Message } from "../ipc";
import { visibleTabbables } from "../overlay";

function makeMsg(overrides: Partial<Message> = {}): Message {
  return {
    id: 1,
    date: 1_700_000_000,
    outgoing: false,
    senderId: 42,
    sender: "Alice",
    text: "hello",
    kind: "text",
    mediaName: null,
    mediaSize: null,
    mediaDuration: null,
    mediaWidth: null,
    mediaHeight: null,
    mediaPath: null,
    mediaMime: null,
    mediaThumb: null,
    mediaWaveform: null,
    groupedId: null,
    replyToId: null,
    fwdName: null,
    fwdPeerId: null,
    fwdDate: null,
    edited: false,
    editDate: null,
    deleted: false,
    deletedAt: null,
    ephemeral: false,
    ttlSeconds: null,
    entities: [],
    richContent: null,
    web: null,
    reactions: [],
    poll: null,
    inlineKeyboard: null,
    exportProtected: false,
    ...overrides,
  } as Message;
}

describe("5-iteration audit hardening regressions", () => {
  it("linkGuard matches subdomain descendants in Set-based domain lists", () => {
    const res = assessWebLink(
      { href: "https://deep.sub.bad.example/path" },
      {
        mode: "warn",
        listedDomains: new Set(["sub.bad.example"]),
      },
    );
    expect(res.kind).toBe("confirm");
    if (res.kind === "confirm") {
      expect(res.reasons).toContain("listed-domain");
    }
  });

  it("inlineMath handles multiplication/en-dash operators and rejects overlong expression suffixes", () => {
    expect(extractTrailingInlineMath("12 ✕ 3 – 6=")?.value).toBe("30");
    const overlong = "1 / 0 + " + "1 + ".repeat(20) + "1=";
    expect(extractTrailingInlineMath(overlong)).toBeNull();
    expect(extractTrailingInlineMath("The total cost right now is 2 + 2=")?.value).toBe("4");
  });

  it("antiSpam excludes messages carrying an inline keyboard from spam collapsing", () => {
    const withKeyboard = makeMsg({
      text: "Repeated promo text",
      inlineKeyboard: [[{ text: "Open", kind: "url", url: "https://example.com" } as Message["inlineKeyboard"] extends (infer R)[] | null ? (R extends (infer B)[] ? B : never) : never]],
    });
    expect(spamSignature(withKeyboard)).toBeNull();
  });

  it("colorUtils sanitizes non-finite HSV inputs to valid 6-digit hex", () => {
    expect(hsvToHex({ h: Number.NaN, s: Number.POSITIVE_INFINITY, v: -5 })).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("autoArchiver parses FLOOD_PREMIUM_WAIT and SLOWMODE_WAIT errors", () => {
    expect(parseFloodWaitSec("FLOOD_PREMIUM_WAIT_42")).toBe(42);
    expect(parseFloodWaitSec(new Error("RPC error: SLOWMODE_WAIT_15"))).toBe(15);
  });

  it("betterPreviews trims trailing unbalanced parens in linear time", () => {
    const huge = "https://x.com/user/status/123" + ")".repeat(20_000);
    const t0 = performance.now();
    const res = rewriteBetterPreviewLinks(huge);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(res.rewrites[0]?.rewrittenUrl).toBe("https://fixupx.com/user/status/123");
  });

  it("groupMentions scans many unmatched brackets in linear time", () => {
    const huge = "[".repeat(30_000) + "devs";
    const t0 = performance.now();
    const res = expandGroupMentions(huge, "group", {
      enabled: true,
      groupsOnly: true,
      groups: [
        {
          id: "g1",
          trigger: "devs",
          usernames: ["alice", "bob"],
          enabled: true,
          cooldownSec: 0,
        },
      ],
    });
    expect(performance.now() - t0).toBeLessThan(500);
    expect(res.text).toContain("@alice");
  });

  it("mergeEditedMessage preserves web and richContent when a live edit beats a stale snapshot", () => {
    const oldMsg = makeMsg({
      edited: true,
      text: "updated",
      web: null,
      richContent: { partial: false, rtl: false, blocks: [] },
    });
    const staleFresh = makeMsg({
      edited: false,
      text: "old",
      web: { url: "https://old.example", site: "Old", title: "Old", description: "" },
      richContent: null,
    });
    const merged = mergeEditedMessage(oldMsg, staleFresh);
    expect(merged.text).toBe("updated");
    expect(merged.web).toBeNull();
    expect(merged.richContent).toEqual(oldMsg.richContent);
  });

  it("mergeEditedMessage clears stale media caches when an attachment is replaced", () => {
    const oldMsg = makeMsg({
      edited: true,
      kind: "photo",
      imageW: 640,
      imageH: 480,
      fileName: "photo.jpg",
      fileSize: 4096,
      mediaPath: "/cache/old-photo.jpg",
      stripped: "old-blurry-preview",
    });
    const fresh = makeMsg({
      edited: true,
      kind: "document",
      imageW: 0,
      imageH: 0,
      fileName: "replacement.pdf",
      fileSize: 8192,
      mediaPath: null,
      stripped: null,
    });

    const merged = mergeEditedMessage(oldMsg, fresh);
    expect(merged.kind).toBe("document");
    expect(merged.mediaPath).toBeNull();
    expect(merged.stripped).toBeNull();
  });

  it("mergeEditedMessage retains cached media during a caption-only edit", () => {
    const oldMsg = makeMsg({
      edited: true,
      kind: "photo",
      imageW: 640,
      imageH: 480,
      fileName: "photo.jpg",
      fileSize: 4096,
      mediaPath: "/cache/photo.jpg",
      stripped: "blur-preview",
    });
    const fresh = makeMsg({
      edited: true,
      kind: "photo",
      imageW: 640,
      imageH: 480,
      fileName: "photo.jpg",
      fileSize: 4096,
      mediaPath: null,
      stripped: "blur-preview",
      text: "updated caption",
    });

    const merged = mergeEditedMessage(oldMsg, fresh);
    expect(merged.mediaPath).toBe("/cache/photo.jpg");
    expect(merged.stripped).toBe("blur-preview");
    expect(merged.text).toBe("updated caption");
  });

  it("overlay visibleTabbables excludes disabled and inert descendants", () => {
    const root = document.createElement("div");
    const activeBtn = document.createElement("button");
    activeBtn.textContent = "OK";
    const disabledBtn = document.createElement("button");
    disabledBtn.disabled = true;
    const inertWrap = document.createElement("div");
    inertWrap.setAttribute("inert", "");
    const inertBtn = document.createElement("button");
    inertWrap.appendChild(inertBtn);
    root.append(activeBtn, disabledBtn, inertWrap);
    document.body.appendChild(root);
    try {
      const tabbables = visibleTabbables(root);
      expect(tabbables).toContain(activeBtn);
      expect(tabbables).not.toContain(disabledBtn);
      expect(tabbables).not.toContain(inertBtn);
    } finally {
      root.remove();
    }
  });
});
