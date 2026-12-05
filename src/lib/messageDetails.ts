export type MessageDetailsMediaExport = {
  mimeType?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
  sizeBytes?: number;
  codec?: string;
  bitrate?: number;
  stickerSetId?: string;
  dcId?: number;
};

export type MessageDetailsExport = {
  schemaVersion: 1;
  peerId: string;
  messageId: number;
  senderId?: string;
  sentAt: number;
  forwardedFromSentAt?: number;
  deletionObservedAt?: number;
  serverEditedAt?: number;
  forwards?: number;
  views?: number;
  media?: MessageDetailsMediaExport;
};

export type MessageTechnicalPollDetails = {
  quiz?: boolean;
  closed?: boolean;
  totalVoters?: number | null;
  optionCount?: number | null;
};

export type MessageTechnicalDetails = {
  peerId?: string | null;
  messageId?: number | null;
  senderId?: string | null;
  sentAt?: number | null;
  fwdDate?: number | null;
  forwards?: number | null;
  deletedAt?: number | null;
  serverEditedAt?: number | null;
  views?: number | null;
  mediaKind?: string | null;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  sizeBytes?: number | null;
  codec?: string | null;
  bitrate?: number | null;
  dcId?: number | null;
  stickerSetId?: string | null;
  poll?: MessageTechnicalPollDetails | null;
  serviceAction?: string | null;
};

export type TechnicalDetailRow = {
  label: string;
  value: string;
};

export const DELETED_AT_LABEL = "Удаление зафиксировано клиентом";

const detailsTimeFormat = new Intl.DateTimeFormat("ru", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatDetailsTimestamp(unixSeconds: number): string {
  const ms = unixSeconds * 1000;
  const d = new Date(ms);
  if (!Number.isFinite(ms) || Number.isNaN(d.getTime())) return "—";
  return detailsTimeFormat.format(d);
}

/**
 * Formats the deletion-observed timestamp label, or returns `null` when absent.
 */
export function formatDeletedAtLabel(deletedAt: number | null | undefined): string | null {
  if (deletedAt == null || !Number.isFinite(deletedAt) || deletedAt <= 0) return null;
  return `${DELETED_AT_LABEL}: ${formatDetailsTimestamp(deletedAt)}`;
}

function asDecimalId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return /^-?\d+$/.test(trimmed) ? trimmed : undefined;
  }
  if (typeof value === "bigint") {
    return value.toString(10);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasTtlMarker(raw: Record<string, unknown>): boolean {
  if (raw.ephemeral === true || raw.isTtl === true || raw.ttlMedia === true) return true;
  if (typeof raw.ttl === "number" && raw.ttl > 0) return true;
  if (typeof raw.ttlSeconds === "number" && raw.ttlSeconds > 0) return true;
  if (typeof raw.ttlPeriod === "number" && raw.ttlPeriod > 0) return true;
  if (typeof raw.ttl_period === "number" && raw.ttl_period > 0) return true;
  return false;
}

function sanitizeMediaExport(
  raw: unknown,
): MessageDetailsMediaExport | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  if (hasTtlMarker(record)) return undefined;

  const out: MessageDetailsMediaExport = {};
  const mimeType = asNonEmptyString(record.mimeType);
  if (mimeType !== undefined) out.mimeType = mimeType;

  const width = asFiniteNumber(record.width);
  if (width !== undefined) out.width = width;

  const height = asFiniteNumber(record.height);
  if (height !== undefined) out.height = height;

  const durationSeconds = asFiniteNumber(record.durationSeconds);
  if (durationSeconds !== undefined) out.durationSeconds = durationSeconds;

  const sizeBytes = asFiniteNumber(record.sizeBytes);
  if (sizeBytes !== undefined) out.sizeBytes = sizeBytes;

  const codec = asNonEmptyString(record.codec);
  if (codec !== undefined) out.codec = codec;

  const bitrate = asFiniteNumber(record.bitrate);
  if (bitrate !== undefined) out.bitrate = bitrate;

  const stickerSetId = asDecimalId(record.stickerSetId);
  if (stickerSetId !== undefined) out.stickerSetId = stickerSetId;

  const dcId = asFiniteNumber(record.dcId);
  if (dcId !== undefined) out.dcId = dcId;

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Rebuilds `MessageDetailsExport` strictly from allowlisted metadata fields,
 * preserving 64-bit IDs as decimal strings and stripping local paths, message
 * text, TTL media, access hashes, and session keys.
 */
export function sanitizeDetailsExport(
  dto: MessageDetailsExport & Record<string, unknown>,
): MessageDetailsExport {
  const raw = dto as Record<string, unknown>;
  const out: MessageDetailsExport = {
    schemaVersion: 1,
    peerId: asDecimalId(raw.peerId) ?? "0",
    messageId: asFiniteNumber(raw.messageId) ?? 0,
    sentAt: asFiniteNumber(raw.sentAt) ?? 0,
  };

  const senderId = asDecimalId(raw.senderId);
  if (senderId !== undefined) out.senderId = senderId;

  const forwardedFromSentAt = asFiniteNumber(raw.forwardedFromSentAt);
  if (forwardedFromSentAt !== undefined) out.forwardedFromSentAt = forwardedFromSentAt;

  const deletionObservedAt = asFiniteNumber(raw.deletionObservedAt);
  if (deletionObservedAt !== undefined) out.deletionObservedAt = deletionObservedAt;

  const serverEditedAt = asFiniteNumber(raw.serverEditedAt);
  if (serverEditedAt !== undefined) out.serverEditedAt = serverEditedAt;

  const forwards = asFiniteNumber(raw.forwards);
  if (forwards !== undefined) out.forwards = forwards;

  const views = asFiniteNumber(raw.views);
  if (views !== undefined) out.views = views;

  if (!hasTtlMarker(raw)) {
    const media = sanitizeMediaExport(raw.media);
    if (media !== undefined) out.media = media;
  }

  return out;
}

/**
 * Serializes sanitized message details as formatted JSON.
 */
export function formatMessageDetailsJson(dto: MessageDetailsExport): string {
  return JSON.stringify(sanitizeDetailsExport(dto as MessageDetailsExport & Record<string, unknown>), null, 2);
}

/**
 * Formats only present technical detail fields into display rows, omitting
 * `null`/`undefined` values instead of substituting `0`.
 */
export function formatTechnicalDetailRows(
  details: MessageTechnicalDetails,
): TechnicalDetailRow[] {
  const rows: TechnicalDetailRow[] = [];

  if (details.peerId != null && details.peerId !== "") {
    rows.push({ label: "ID чата", value: details.peerId });
  }
  if (details.messageId != null && Number.isFinite(details.messageId)) {
    rows.push({ label: "ID сообщения", value: String(details.messageId) });
  }
  if (details.senderId != null && details.senderId !== "") {
    rows.push({ label: "ID отправителя", value: details.senderId });
  }
  if (details.sentAt != null && Number.isFinite(details.sentAt) && details.sentAt > 0) {
    rows.push({ label: "Отправлено", value: formatDetailsTimestamp(details.sentAt) });
  }
  if (details.fwdDate != null && Number.isFinite(details.fwdDate) && details.fwdDate > 0) {
    rows.push({ label: "Дата оригинала", value: formatDetailsTimestamp(details.fwdDate) });
  }
  if (
    details.serverEditedAt != null &&
    Number.isFinite(details.serverEditedAt) &&
    details.serverEditedAt > 0
  ) {
    rows.push({
      label: "Изменено на сервере",
      value: formatDetailsTimestamp(details.serverEditedAt),
    });
  }
  if (details.deletedAt != null && Number.isFinite(details.deletedAt) && details.deletedAt > 0) {
    rows.push({ label: DELETED_AT_LABEL, value: formatDetailsTimestamp(details.deletedAt) });
  }
  if (details.forwards != null && Number.isFinite(details.forwards)) {
    rows.push({ label: "Пересылки", value: String(details.forwards) });
  }
  if (details.views != null && Number.isFinite(details.views)) {
    rows.push({ label: "Просмотры", value: String(details.views) });
  }
  if (details.mediaKind != null && details.mediaKind !== "") {
    rows.push({ label: "Тип медиа", value: details.mediaKind });
  }
  if (details.mimeType != null && details.mimeType !== "") {
    rows.push({ label: "MIME-тип", value: details.mimeType });
  }
  if (
    details.width != null &&
    details.height != null &&
    Number.isFinite(details.width) &&
    Number.isFinite(details.height)
  ) {
    rows.push({ label: "Разрешение", value: `${details.width}×${details.height}` });
  }
  if (details.durationSeconds != null && Number.isFinite(details.durationSeconds)) {
    rows.push({ label: "Длительность", value: `${details.durationSeconds} с` });
  }
  if (details.sizeBytes != null && Number.isFinite(details.sizeBytes)) {
    rows.push({ label: "Размер", value: `${details.sizeBytes} Б` });
  }
  if (details.codec != null && details.codec !== "") {
    rows.push({ label: "Кодек", value: details.codec });
  }
  if (details.bitrate != null && Number.isFinite(details.bitrate)) {
    const value =
      details.bitrate >= 1000
        ? `${Math.round(details.bitrate / 1000)} кбит/с`
        : `${details.bitrate} бит/с`;
    rows.push({ label: "Битрейт", value });
  }
  if (details.dcId != null && Number.isFinite(details.dcId)) {
    rows.push({ label: "DC", value: `DC ${details.dcId}` });
  }
  if (details.stickerSetId != null && details.stickerSetId !== "") {
    rows.push({ label: "ID набора стикеров", value: details.stickerSetId });
  }
  if (details.poll != null) {
    const parts: string[] = [details.poll.quiz ? "викторина" : "опрос"];
    if (details.poll.closed) parts.push("закрыт");
    if (details.poll.optionCount != null && Number.isFinite(details.poll.optionCount)) {
      parts.push(`вариантов: ${details.poll.optionCount}`);
    }
    if (details.poll.totalVoters != null && Number.isFinite(details.poll.totalVoters)) {
      parts.push(`голосов: ${details.poll.totalVoters}`);
    }
    rows.push({ label: "Опрос", value: parts.join(", ") });
  }
  if (details.serviceAction != null && details.serviceAction !== "") {
    rows.push({ label: "Служебное действие", value: details.serviceAction });
  }

  return rows;
}
