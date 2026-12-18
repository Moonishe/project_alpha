import type { ProfileGift } from "./ipc";
import { sanitizeDisplayLabel } from "./textSanitize";

// Match render_username_qr in tg.rs. A collectible URL never becomes the QR payload.
export const hasProfileQr = (name: string | null | undefined) => /^@?[a-zA-Z0-9_]{3,64}$/.test(name?.trim() ?? "");

type Frame = HTMLCanvasElement | HTMLVideoElement | HTMLImageElement;
export type GiftQr = {
  label: string;
  center: string;
  edge: string;
  model: string | null;
  motif: string | null;
};

const color = (value: string | null, fallback: string) => value && /^#[a-f\d]{6}$/i.test(value) ? value : fallback;

// Capture the visible plate on demand. Never retain a DOM element, a media URL or
// sender metadata in the modal. An unreadable or empty frame can use the poster.
function snapshot(frame: Frame | null | undefined, side: number, tint?: string): string | null {
  if (!frame) return null;
  try {
    const width = frame instanceof HTMLImageElement ? frame.naturalWidth : frame instanceof HTMLVideoElement ? frame.videoWidth : frame.width;
    const height = frame instanceof HTMLImageElement ? frame.naturalHeight : frame instanceof HTMLVideoElement ? frame.videoHeight : frame.height;
    if (!width || !height) return null;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const scale = side / Math.max(width, height);
    const w = width * scale, h = height * scale;
    ctx.drawImage(frame, (side - w) / 2, (side - h) / 2, w, h);
    const pixels = ctx.getImageData(0, 0, side, side).data;
    if (!pixels.some((v, i) => i % 4 === 3 && v > 8)) return null;
    if (tint) {
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = tint;
      ctx.fillRect(0, 0, side, side);
    }
    return canvas.toDataURL("image/png");
  } catch { return null; }
}

export function captureGiftQr(gift: ProfileGift, motion?: Frame | null, poster?: Frame, pattern?: Frame): GiftQr {
  return {
    label: (sanitizeDisplayLabel(gift.title) || "Подарок") + (gift.number ? " #" + gift.number : ""),
    center: color(gift.center, "#8c9ff4"), edge: color(gift.edge, "#4454a7"),
    model: snapshot(motion, 192) ?? snapshot(poster, 192),
    motif: snapshot(pattern, 64, color(gift.patternColor, "#ffffff")),
  };
}

const isPng = (value: string | null): value is string => !!value && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(value);

// Only copy the numeric vector path produced by qrcode's Rust SVG renderer.
// The original viewBox includes its quiet zone. All decoration stays outside it.
export function decorateProfileQr(svg: string, user: string, gift: GiftQr): string {
  const box = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  const path = /<path\b[^>]*\sd="([MmHhVvZz0-9 ,.\-]+)"/.exec(svg)?.[1];
  if (!box || box[1] !== box[2] || !Number(box[1]) || !path || !/^[A-Za-z0-9_]{3,64}$/.test(user)) {
    throw new Error("Не удалось оформить QR-код");
  }
  const model = isPng(gift.model)
    ? '<image x="135" y="3" width="90" height="90" xlink:href="' + gift.model + '"/>'
    : '<g transform="translate(151 20)" fill="none" stroke="white" stroke-width="4" stroke-linejoin="round"><path d="M5 30v24h48V30M1 17h56v13H1zM29 17v37M29 17Q8 17 11 7T29 17Q50 17 47 7T29 17"/></g>';
  const motif = isPng(gift.motif)
    ? '<image id="motif" width="32" height="32" xlink:href="' + gift.motif + '"/>'
    : '<path id="motif" fill="white" d="M16 0Q18 14 32 16Q18 18 16 32Q14 18 0 16Q14 14 16 0"/>';
  const marks = [[38,44,1], [78,74,.6], [106,31,.78], [17,109,.48], [18,180,.72], [18,248,.46], [18,322,.68], [25,380,.48]]
    .flatMap(([x,y,size]) => [x,360-x].map(cx =>
      '<use xlink:href="#motif" transform="translate(' + cx + ' ' + y + ') scale(' + size + ') translate(-16 -16)"/>'))
    .join("");
  const fontSize = Math.min(20, 460 / (user.length + 1));
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 360 436" width="1080" height="1308">',
    '<title>QR-код профиля @' + user + '</title>',
    '<defs><radialGradient id="gift" cx="50%" cy="18%" r="76%"><stop stop-color="' + color(gift.center, "#8c9ff4") + '"/>',
    '<stop offset="1" stop-color="' + color(gift.edge, "#4454a7") + '"/></radialGradient>' + motif + '</defs>',
    '<rect width="360" height="436" rx="22" fill="url(#gift)"/>',
    '<g opacity=".42">' + marks + '</g>', model,
    '<rect x="37" y="94" width="286" height="286" rx="18" fill="white"/>',
    '<svg x="45" y="102" width="270" height="270" viewBox="0 0 ' + box[1] + ' ' + box[2] + '" shape-rendering="crispEdges">',
    '<path fill="#0f172a" d="' + path + '"/></svg>',
    '<rect x="24" y="389" width="312" height="37" rx="18.5" fill="#081329" opacity=".66"/>',
    '<text x="180" y="408" text-anchor="middle" dominant-baseline="central" fill="white" font-family="Arial,sans-serif" font-weight="bold" font-size="' + fontSize + '">@' + user + '</text>',
    '</svg>',
  ].join("");
}
