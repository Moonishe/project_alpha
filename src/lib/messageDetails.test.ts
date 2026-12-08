import { describe, expect, it } from "vitest";
import {
  DELETED_AT_LABEL,
  formatDeletedAtLabel,
  formatMessageDetailsJson,
  formatTechnicalDetailRows,
  sanitizeDetailsExport,
  type MessageDetailsExport,
  type MessageTechnicalDetails,
} from "./messageDetails";

describe("messageDetails export sanitization and serialization", () => {
  it("preserves 64-bit decimal string IDs beyond Number.MAX_SAFE_INTEGER", () => {
    const dto: MessageDetailsExport = {
      schemaVersion: 1,
      peerId: "-1009007199254740993123",
      messageId: 42,
      senderId: "9007199254740993123",
      sentAt: 1700000000,
      media: {
        mimeType: "image/webp",
        stickerSetId: "9007199254740993123",
        dcId: 2,
      },
    };

    const json = formatMessageDetailsJson(dto);
    expect(json).toContain('"senderId": "9007199254740993123"');
    expect(json).toContain('"peerId": "-1009007199254740993123"');
    expect(json).toContain('"stickerSetId": "9007199254740993123"');

    const parsed = JSON.parse(json) as MessageDetailsExport;
    expect(parsed).toEqual(dto);
  });

  it("strips local paths, message text, access hashes, session keys, and TTL media", () => {
    const dirty = {
      schemaVersion: 1 as const,
      peerId: "123456",
      messageId: 99,
      sentAt: 1700000100,
      text: "secret message body",
      caption: "secret caption",
      mediaPath: "C:\\Users\\Me\\secret\\video.mp4",
      localPath: "/tmp/secret.jpg",
      path: "/home/user/.local/share/project_alpha/media",
      accessHash: "9876543210",
      sessionKey: "deadbeef",
      ephemeral: true,
      ttlSeconds: 10,
      media: {
        mimeType: "video/mp4",
        sizeBytes: 2048,
        localPath: "/tmp/ttl.mp4",
        accessHash: "111",
        ttlSeconds: 10,
      },
    };

    const sanitized = sanitizeDetailsExport(dirty);
    const json = formatMessageDetailsJson(dirty);

    expect(sanitized).toEqual({
      schemaVersion: 1,
      peerId: "123456",
      messageId: 99,
      sentAt: 1700000100,
    });
    expect(json).not.toContain("secret message body");
    expect(json).not.toContain("mediaPath");
    expect(json).not.toContain("localPath");
    expect(json).not.toContain("accessHash");
    expect(json).not.toContain("sessionKey");
    expect(json).not.toContain("ttlSeconds");
    expect(json).not.toContain("ephemeral");
    expect(json).not.toContain("video/mp4");
  });

  it("strips disallowed fields from non-TTL media while keeping allowed metadata", () => {
    const dirty = {
      schemaVersion: 1 as const,
      peerId: "77",
      messageId: 8,
      sentAt: 1700000200,
      media: {
        mimeType: "audio/ogg",
        durationSeconds: 14,
        codec: "opus",
        bitrate: 32000,
        mediaPath: "/cache/voice.ogg",
        sessionKey: "abc",
      },
    };

    const sanitized = sanitizeDetailsExport(dirty);
    expect(sanitized.media).toEqual({
      mimeType: "audio/ogg",
      durationSeconds: 14,
      codec: "opus",
      bitrate: 32000,
    });
  });
});

describe("formatTechnicalDetailRows", () => {
  it("omits null and undefined fields instead of substituting zero", () => {
    const details: MessageTechnicalDetails = {
      peerId: "1001",
      messageId: 55,
      senderId: undefined,
      sentAt: 1700000000,
      fwdDate: null,
      forwards: undefined,
      deletedAt: null,
      serverEditedAt: undefined,
      views: null,
      dcId: undefined,
      stickerSetId: null,
    };

    const rows = formatTechnicalDetailRows(details);
    expect(rows.map((r) => r.label)).toEqual(["ID чата", "ID сообщения", "Отправлено"]);
    expect(rows.some((r) => r.label === DELETED_AT_LABEL)).toBe(false);
    expect(rows.some((r) => r.value === "0")).toBe(false);
  });

  it("formats present technical fields including deletedAt with the expected Russian label", () => {
    const details: MessageTechnicalDetails = {
      peerId: "9007199254740993123",
      messageId: 12,
      fwdDate: 1700000000,
      forwards: 3,
      deletedAt: 1700001000,
      serverEditedAt: 1700000500,
      views: 150,
      mediaKind: "video",
      mimeType: "video/mp4",
      width: 640,
      height: 640,
      durationSeconds: 18,
      sizeBytes: 512000,
      codec: "h264",
      bitrate: 240000,
      dcId: 4,
      stickerSetId: "9007199254740993123",
      poll: {
        quiz: true,
        closed: false,
        optionCount: 4,
        totalVoters: 12,
      },
    };

    const rows = formatTechnicalDetailRows(details);
    const byLabel = new Map(rows.map((r) => [r.label, r.value]));

    expect(byLabel.get("ID чата")).toBe("9007199254740993123");
    expect(byLabel.get("Пересылки")).toBe("3");
    expect(byLabel.get("Просмотры")).toBe("150");
    expect(byLabel.get("Разрешение")).toBe("640×640");
    expect(byLabel.get("Битрейт")).toBe("240 кбит/с");
    expect(byLabel.get("DC")).toBe("DC 4");
    expect(byLabel.get(DELETED_AT_LABEL)).toBeTruthy();
    expect(formatDeletedAtLabel(1700001000)).toContain(DELETED_AT_LABEL);
    expect(formatDeletedAtLabel(null)).toBeNull();
  });
});
