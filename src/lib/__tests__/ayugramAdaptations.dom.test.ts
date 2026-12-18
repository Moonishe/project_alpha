import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectImageHeaderMetadata,
  stripImageMetadataBytes,
} from "../metadataStrip";
import { rewriteBetterPreviewLinks } from "../betterPreviews";
import { resolvePhoneRegion } from "../phoneRegion";
import {
  activeWaitMsExcludingQuietHours,
  computeOwedStatus,
  dismissOwedPeer,
  loadOwedState,
  snoozeOwedPeer,
  toggleIgnoreOwedPeer,
} from "../owedTracker";
import {
  extractGithubTargetHint,
  extractWikiQueryHint,
  formatGithubInsertText,
  formatWikiInsertText,
  parseComposerLookupCommand,
} from "../quickLookup";
import { startAudioFadeIn } from "../audioCrossfade";
import { touchRippleFx } from "../touchRipple";
import { makeDialog } from "../test-setup/fixtures";

function u16be(n: number): number[] {
  return [(n >> 8) & 0xff, n & 0xff];
}

function u32be(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u32le(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function asciiBytes(s: string): number[] {
  return [...s].map((c) => c.charCodeAt(0));
}

function makeMinimalTiffExifWithGpsAndCamera(): number[] {
  // Little-endian TIFF header + IFD0 with 2 entries: Make ("Sony") and GPS IFD pointer (0x8825)
  const out: number[] = [
    0x49, 0x49, // II (little-endian)
    0x2a, 0x00, // 42
    0x08, 0x00, 0x00, 0x00, // IFD0 offset = 8
    0x02, 0x00, // 2 entries
    // Entry 1: Make (0x010F), ASCII (2), count 5 ("Sony\0"), offset = 8 + 2 + 24 + 4 = 38
    0x0f, 0x01, 0x02, 0x00, 0x05, 0x00, 0x00, 0x00, 38, 0x00, 0x00, 0x00,
    // Entry 2: GPSInfoIFDPointer (0x8825), LONG (4), count 1, value 0
    0x25, 0x88, 0x04, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    // Next IFD offset = 0
    0x00, 0x00, 0x00, 0x00,
    // Offset 38: "Sony\0"
    ...asciiBytes("Sony"), 0x00,
  ];
  return out;
}

function makeTestJpeg(): Uint8Array {
  const app0 = [0xff, 0xe0, ...u16be(7), ...asciiBytes("JFIF"), 0x00];
  const exifPayload = [...asciiBytes("Exif"), 0x00, 0x00, ...makeMinimalTiffExifWithGpsAndCamera()];
  const app1 = [0xff, 0xe1, ...u16be(exifPayload.length + 2), ...exifPayload];
  const comPayload = asciiBytes("secret-comment");
  const com = [0xff, 0xfe, ...u16be(comPayload.length + 2), ...comPayload];
  // SOF0 with height=1080, width=1920
  const sof0 = [0xff, 0xc0, ...u16be(11), 8, ...u16be(1080), ...u16be(1920), 1, 1, 0x11, 0];
  // SOS + entropy bytes containing stuffed 0xFF 0x00 + EOI
  const sos = [0xff, 0xda, ...u16be(8), 1, 1, 0, 0, 63, 0, 0xaa, 0xff, 0x00, 0xbb, 0xff, 0xd9];
  return new Uint8Array([0xff, 0xd8, ...app0, ...app1, ...com, ...sof0, ...sos]);
}

function crc32Bytes(data: number[]): number {
  let crc = 0xffffffff;
  for (const b of data) {
    crc ^= b;
    for (let k = 0; k < 8; k += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, payload: number[]): number[] {
  const body = [...asciiBytes(type), ...payload];
  return [...u32be(payload.length), ...body, ...u32be(crc32Bytes(body))];
}

function makeTestPng(): Uint8Array {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdr = makePngChunk("IHDR", [...u32be(640), ...u32be(480), 8, 2, 0, 0, 0]);
  const text = makePngChunk("tEXt", asciiBytes("Author\0Secret"));
  const time = makePngChunk("tIME", [7, 234, 12, 9, 10, 0, 0]);
  const idat = makePngChunk("IDAT", [1, 2, 3, 4]);
  const iend = makePngChunk("IEND", []);
  return new Uint8Array([...sig, ...ihdr, ...text, ...time, ...idat, ...iend]);
}

function makeTestWebp(): Uint8Array {
  // VP8X (10 bytes): flags byte = 0x08 (EXIF) | 0x04 (XMP) | 0x10 (Alpha)
  const vp8xPayload = [0x1c, 0, 0, 0, 99, 0, 0, 49, 0, 0]; // 100x50
  const vp8x = [...asciiBytes("VP8X"), ...u32le(vp8xPayload.length), ...vp8xPayload];
  const vp8 = [...asciiBytes("VP8 "), ...u32le(4), 1, 2, 3, 4];
  const exifBytes = [...asciiBytes("Exif"), 0, 0, ...makeMinimalTiffExifWithGpsAndCamera()];
  const exifPad = exifBytes.length & 1 ? [0] : [];
  const exif = [...asciiBytes("EXIF"), ...u32le(exifBytes.length), ...exifBytes, ...exifPad];
  const body = [...asciiBytes("WEBP"), ...vp8x, ...vp8, ...exif];
  return new Uint8Array([...asciiBytes("RIFF"), ...u32le(body.length), ...body]);
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  delete document.documentElement.dataset.reducedMotion;
  delete document.documentElement.dataset.eco;
  document.querySelectorAll(".ox-touch-ripple").forEach((el) => el.remove());
});

describe("metadataStrip lossless binary stripper & header inspector", () => {
  it("strips EXIF/COM from JPEG while preserving JFIF, SOF0 dimensions, and stuffed SOS scan", () => {
    const raw = makeTestJpeg();
    const before = inspectImageHeaderMetadata(raw);
    expect(before.format).toBe("jpeg");
    expect(before.width).toBe(1920);
    expect(before.height).toBe(1080);
    expect(before.hasExif).toBe(true);
    expect(before.hasGpsTag).toBe(true);
    expect(before.cameraHint).toBe("Sony");
    expect(before.metadataTags).toEqual(expect.arrayContaining(["EXIF", "COM"]));

    const stripped = stripImageMetadataBytes(raw);
    expect(stripped.stripped).toBe(true);
    expect(stripped.removedBytes).toBeGreaterThan(0);
    expect(stripped.removedTags).toEqual(expect.arrayContaining(["EXIF", "COM"]));

    const after = inspectImageHeaderMetadata(stripped.bytes);
    expect(after.width).toBe(1920);
    expect(after.height).toBe(1080);
    expect(after.hasExif).toBe(false);
    expect(after.hasGpsTag).toBe(false);
    expect(after.metadataTags).toEqual([]);
  });

  it("strips PNG tEXt/tIME chunks while preserving IHDR/IDAT/IEND", () => {
    const raw = makeTestPng();
    const res = stripImageMetadataBytes(raw);
    expect(res.stripped).toBe(true);
    expect(res.removedTags).toEqual(expect.arrayContaining(["tEXt", "tIME"]));
    const after = inspectImageHeaderMetadata(res.bytes);
    expect(after.format).toBe("png");
    expect(after.width).toBe(640);
    expect(after.height).toBe(480);
    expect(after.metadataTags).toEqual([]);
  });

  it("strips WebP EXIF chunk, clears VP8X EXIF/XMP bits, and keeps Alpha bit", () => {
    const raw = makeTestWebp();
    const res = stripImageMetadataBytes(raw);
    expect(res.stripped).toBe(true);
    expect(res.removedTags).toEqual(["EXIF"]);
    // VP8X flags byte at offset 12 + 8 = 20 should have 0x10 (Alpha) kept and 0x08|0x04 cleared.
    expect(res.bytes[20]).toBe(0x10);
    const after = inspectImageHeaderMetadata(res.bytes);
    expect(after.width).toBe(100);
    expect(after.height).toBe(50);
    expect(after.hasExif).toBe(false);
  });

  it("fails closed on truncated JPEG without EOI or PNG with invalid CRC", () => {
    const badJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x99, 0x01, 0x02]);
    const res = stripImageMetadataBytes(badJpeg);
    expect(res.stripped).toBe(false);
    expect(res.bytes).toBe(badJpeg);

    const noEoiJpeg = makeTestJpeg().slice(0, -2);
    const resNoEoi = stripImageMetadataBytes(noEoiJpeg);
    expect(resNoEoi.stripped).toBe(false);
    expect(resNoEoi.reason).toBe("missing-eoi");

    // Embedded EOI followed by trailing data must also fail closed.
    const trailingJpeg = new Uint8Array([...makeTestJpeg(), 0x01, 0x02, 0xff, 0xd9]);
    const resTrailing = stripImageMetadataBytes(trailingJpeg);
    expect(resTrailing.stripped).toBe(false);
    expect(resTrailing.reason).toBe("trailing-after-eoi");

    // WebP with extra trailing byte beyond declared RIFF size must fail closed.
    const trailingWebp = new Uint8Array([...makeTestWebp(), 0x00]);
    const resWebpTrailing = stripImageMetadataBytes(trailingWebp);
    expect(resWebpTrailing.stripped).toBe(false);
    expect(resWebpTrailing.reason).toBe("invalid-riff-size");

    const badCrcPng = makeTestPng();
    badCrcPng[badCrcPng.length - 1] ^= 0xff;
    const resBadCrc = stripImageMetadataBytes(badCrcPng);
    expect(resBadCrc.stripped).toBe(false);
    expect(resBadCrc.reason).toBe("bad-chunk-crc");
  });
});

describe("betterPreviews outgoing URL rewriter", () => {
  it("rewrites supported social links while skipping code spans, bare homepages, and userinfo URLs", () => {
    const input = [
      "Смотри https://x.com/user/status/123?s=20!",
      "Код: `https://x.com/user/status/999`",
      "```",
      "https://reddit.com/r/rust/comments/abc/title",
      "```",
      "Домашняя https://twitter.com/ и креды https://a:b@instagram.com/p/123 и https://@x.com/user/1 и https://vm.tiktok.com/abc/",
      "Пост https://www.reddit.com/r/rust/comments/abc/title.",
    ].join("\n");

    const out = rewriteBetterPreviewLinks(input);
    expect(out.rewrites).toHaveLength(2);
    expect(out.text).toContain("https://fixupx.com/user/status/123?s=20!");
    expect(out.text).toContain("`https://x.com/user/status/999`");
    expect(out.text).toContain("https://reddit.com/r/rust/comments/abc/title\n```");
    expect(out.text).toContain("https://twitter.com/");
    expect(out.text).toContain("https://a:b@instagram.com/p/123");
    expect(out.text).toContain("https://@x.com/user/1");
    expect(out.text).toContain("https://vm.tiktok.com/abc/");
    expect(out.text).toContain("https://vxreddit.com/r/rust/comments/abc/title.");
  });
});

describe("phoneRegion offline E.164 lookup", () => {
  it("resolves shared calling plans (+7 RU/KZ, +1 NANP) and enforces required privacy & international prefix guards", () => {
    const open = { masked: false, streamerMode: false };
    expect(resolvePhoneRegion("+79161234567", open)).toMatchObject({ iso: "RU", approximate: true });
    expect(resolvePhoneRegion("77011234567", { ...open, assumeE164: true })).toMatchObject({ iso: "KZ", approximate: true });
    expect(resolvePhoneRegion("77011234567", open)).toBeNull();
    expect(resolvePhoneRegion("+79161234567", { masked: true, streamerMode: false })).toBeNull();
    expect(resolvePhoneRegion("+79161234567", { masked: false, streamerMode: true })).toBeNull();
    expect(resolvePhoneRegion("+14165550199", open)).toMatchObject({ iso: "CA", approximate: true });
    expect(resolvePhoneRegion("+12125550199", open)).toMatchObject({ iso: "US", approximate: true });
    expect(resolvePhoneRegion("+88801234567", open)).toMatchObject({ iso: "TG", approximate: true });
    expect(resolvePhoneRegion("123", open)).toBeNull();
  });
});

describe("owedTracker reply-reminder rings", () => {
  it("counts partial days and crosses month boundaries without walking every hour", () => {
    const hour = 3600000;
    const start = new Date(2026, 0, 30, 22, 30).getTime();
    const end = new Date(2026, 1, 2, 8, 15).getTime();
    expect(activeWaitMsExcludingQuietHours(start, end)).toBe(30.75 * hour);
    expect(activeWaitMsExcludingQuietHours(start, end, 24 * hour)).toBe(24 * hour);
    expect(activeWaitMsExcludingQuietHours(end, start)).toBe(0);
    expect(activeWaitMsExcludingQuietHours(start, Infinity)).toBe(0);
  });

  it("tracks only read unanswered 1-on-1 messages and honors dismiss, snooze, ignore, and quiet hours", () => {
    // Anchor at 16:00 local time so 10:00 -> 16:00 is 6 active daytime hours.
    const now = new Date(2026, 5, 10, 16, 0, 0).getTime();
    const sixHoursAgoSec = Math.floor((now - 6 * 3600 * 1000) / 1000);
    const dlg = makeDialog({
      id: 42,
      kind: "user",
      bot: false,
      archived: false,
      lastOutgoing: false,
      unread: 0,
      lastId: 100,
      lastDate: sixHoursAgoSec,
      lastText: "Привет, сможешь сегодня глянуть?",
    });

    const state = loadOwedState("acc1");
    const status = computeOwedStatus(dlg, state, now, { streamerMode: false });
    expect(status).not.toBeNull();
    expect(status!.tier).toBe("warm");
    expect(status!.label).toBe("6ч");

    // Streamer mode centrally suppresses rings.
    expect(computeOwedStatus(dlg, state, now, { streamerMode: true })).toBeNull();
    // Low-urgency short acks don't trigger rings.
    expect(computeOwedStatus({ ...dlg, lastText: "ок 👍" }, state, now, { streamerMode: false })).toBeNull();
    // Unread or outgoing chats don't trigger rings.
    expect(computeOwedStatus({ ...dlg, unread: 1 }, state, now, { streamerMode: false })).toBeNull();
    expect(computeOwedStatus({ ...dlg, lastOutgoing: true }, state, now, { streamerMode: false })).toBeNull();

    // Dismiss hides for current lastId, but reappears when a new message arrives.
    const dismissed = dismissOwedPeer("acc1", 42, 100);
    expect(computeOwedStatus(dlg, dismissed, now, { streamerMode: false })).toBeNull();
    expect(computeOwedStatus({ ...dlg, lastId: 101 }, dismissed, now, { streamerMode: false })).not.toBeNull();

    // Snooze hides until expiry.
    const snoozed = snoozeOwedPeer("acc1", 42, 2 * 3600 * 1000, now);
    expect(computeOwedStatus({ ...dlg, lastId: 101 }, snoozed, now + 3600 * 1000, { streamerMode: false })).toBeNull();

    // Ignore hides permanently.
    const ignored = toggleIgnoreOwedPeer("acc1", 42);
    expect(computeOwedStatus({ ...dlg, lastId: 105 }, ignored, now + 5 * 3600 * 1000, { streamerMode: false })).toBeNull();

    // Quiet hours (23:00 -> 08:00) contribute 0 active wait ms.
    const nightStart = new Date(2026, 5, 10, 23, 0, 0).getTime();
    const morningEnd = new Date(2026, 5, 11, 8, 0, 0).getTime();
    expect(activeWaitMsExcludingQuietHours(nightStart, morningEnd)).toBe(0);
  });
});

describe("quickLookup explicit command parser & formatters", () => {
  it("parses .wiki and .gh commands cleanly and ignores plain messages", () => {
    expect(parseComposerLookupCommand(".wiki Эллада")).toEqual({
      kind: "wiki",
      query: "Эллада",
      lang: undefined,
    });
    expect(parseComposerLookupCommand(".wiki en:Athens")).toEqual({
      kind: "wiki",
      query: "Athens",
      lang: "en",
    });
    expect(parseComposerLookupCommand(".gh Moonishe/project_alpha")).toEqual({
      kind: "github",
      target: "Moonishe/project_alpha",
    });
    expect(parseComposerLookupCommand("обычное сообщение")).toBeNull();
    expect(parseComposerLookupCommand(".wiki en:")).toBeNull();

    // RMB context menu auto-extraction helpers (no dot-prefix required)
    expect(extractGithubTargetHint("Смотри https://github.com/Moonishe/project_alpha.git")).toBe(
      "Moonishe/project_alpha",
    );
    expect(extractGithubTargetHint("https://github.com/octocat-")).toBeNull();
    expect(extractGithubTargetHint("репо Moonishe/Ellada огонь")).toBe("Moonishe/Ellada");
    expect(extractGithubTargetHint("@Moonishe")).toBe("Moonishe");
    expect(extractWikiQueryHint("Эллада\nhttps://example.com  Афины")).toBe("Эллада Афины");

    const wikiTxt = formatWikiInsertText({
      title: "Эллада *test*",
      description: "самоназвание [Греции]",
      extract: "Историческое название Греции.",
      url: "https://ru.wikipedia.org/wiki/Эллада",
      lang: "ru",
    });
    expect(wikiTxt).toContain("**Эллада \\*test\\*** — самоназвание \\[Греции\\]");

    const ghTxt = formatGithubInsertText({
      kind: "repo",
      title: "Moonishe/project_alpha",
      subtitle: "Rust · MIT",
      bio: "Fluid Glass Telegram client",
      url: "https://github.com/Moonishe/project_alpha",
      language: "Rust",
      primaryMetricLabel: "Звёзды",
      primaryMetricValue: 42,
      secondaryMetricLabel: "Форки",
      secondaryMetricValue: 5,
      tertiaryMetricLabel: "Issues",
      tertiaryMetricValue: 1,
    });
    expect(ghTxt).toContain("Звёзды: 42");
  });
});

describe("audioCrossfade and touchRippleFx safety guards", () => {
  it.each(["frame", "pause", "cancel"])("keeps a volume change during fade on %s", (end) => {
    const audio = document.createElement("audio");
    const raf = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(12);
    try {
      const cancel = startAudioFadeIn(audio, 800, 0.8);
      expect(audio.volume).toBe(0);
      audio.volume = 0.2;
      if (end === "frame") raf.mock.calls[0][0](performance.now() + 400);
      if (end === "pause") audio.dispatchEvent(new Event("pause"));
      cancel();
      expect(audio.volume).toBe(0.2);
      expect(raf).toHaveBeenCalledOnce();
    } finally {
      raf.mockRestore();
    }
  });

  it("sets target volume immediately when crossfade is disabled or reduced motion is active", () => {
    const fakeAudio = {
      volume: 0.2,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLAudioElement;
    startAudioFadeIn(fakeAudio, 0, 0.85);
    expect(fakeAudio.volume).toBe(0.85);

    document.documentElement.dataset.reducedMotion = "true";
    fakeAudio.volume = 0.1;
    const cancel = startAudioFadeIn(fakeAudio, 800, 0.9);
    expect(fakeAudio.volume).toBe(0.9);
    // Calling cancel after completion must not overwrite a subsequent user volume change.
    fakeAudio.volume = 0.35;
    cancel();
    expect(fakeAudio.volume).toBe(0.35);
  });

  it("caps touch ripple nodes at 6 and suppresses ripples under reduced motion", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const action = touchRippleFx(host, true);

    for (let i = 0; i < 10; i += 1) {
      host.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: i * 10, clientY: 20 }));
    }
    expect(document.querySelectorAll(".ox-touch-ripple").length).toBeLessThanOrEqual(6);

    action.destroy();
    expect(document.querySelectorAll(".ox-touch-ripple").length).toBe(0);

    document.documentElement.dataset.reducedMotion = "true";
    const action2 = touchRippleFx(host, true);
    host.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 10, clientY: 20 }));
    expect(document.querySelectorAll(".ox-touch-ripple").length).toBe(0);
    action2.destroy();
    host.remove();
  });
});
