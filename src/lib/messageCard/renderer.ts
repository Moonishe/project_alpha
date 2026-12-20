import type { MessageCardContent } from './model';

export const MESSAGE_CARD_WIDTH = 960;
export const MESSAGE_CARD_HEIGHT = 640;

export class MessageCardRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MessageCardRenderError';
  }
}

function requireCanvas(documentRef: Document): HTMLCanvasElement {
  const canvas = documentRef.createElement('canvas');
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new MessageCardRenderError('PNG preview is unavailable because canvas is not supported.');
  }
  canvas.width = MESSAGE_CARD_WIDTH;
  canvas.height = MESSAGE_CARD_HEIGHT;
  return canvas;
}

function wrap(text: string, maxChars: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function drawText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxChars: number, lineHeight: number): number {
  for (const line of wrap(text, maxChars)) {
    ctx.fillText(line, x, y);
    y += lineHeight;
  }
  return y;
}

/** Draws only the local synthetic fixture model. It never reads application or Telegram state. */
export function drawMessageCard(canvas: HTMLCanvasElement, content: MessageCardContent): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new MessageCardRenderError('PNG preview is unavailable because the 2D canvas context failed.');

  const dark = content.options.theme === 'dark';
  const ink = dark ? '#f7f8fb' : '#182033';
  const muted = dark ? '#b9c0d0' : '#5d6780';
  const panel = dark ? '#20283b' : '#ffffff';
  const accent = dark ? '#9eb8ff' : '#4d69cf';
  const background = content.options.background === 'plain' ? (dark ? '#121827' : '#e9edf7') : (dark ? '#1a2334' : '#dce7ff');

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (content.options.background === 'gradient') {
    const gradient = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    gradient.addColorStop(0, dark ? '#283d69' : '#b9d5ff');
    gradient.addColorStop(1, dark ? '#31254e' : '#efe1ff');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else if (content.options.background === 'dots') {
    ctx.fillStyle = dark ? 'rgba(255,255,255,.09)' : 'rgba(24,32,51,.12)';
    for (let x = 24; x < canvas.width; x += 28) {
      for (let y = 24; y < canvas.height; y += 28) ctx.fillRect(x, y, 2, 2);
    }
  }

  ctx.fillStyle = panel;
  ctx.fillRect(72, 52, 816, 536);
  ctx.fillStyle = accent;
  ctx.fillRect(72, 52, 816, 7);

  ctx.fillStyle = muted;
  ctx.font = '600 18px system-ui, sans-serif';
  ctx.fillText(content.demoLabel.toUpperCase(), 112, 102);
  ctx.fillStyle = ink;
  ctx.font = '700 30px system-ui, sans-serif';
  ctx.fillText(content.fixtureLabel, 112, 145);

  ctx.fillStyle = accent;
  ctx.fillRect(112, 180, 54, 54);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 22px system-ui, sans-serif';
  ctx.fillText(content.avatar, 125, 215);
  ctx.fillStyle = ink;
  ctx.font = '700 22px system-ui, sans-serif';
  ctx.fillText(content.author, 184, 204);
  if (content.date) {
    ctx.fillStyle = muted;
    ctx.font = '400 16px system-ui, sans-serif';
    ctx.fillText(content.date, 184, 228);
  }

  ctx.fillStyle = ink;
  ctx.font = '400 22px system-ui, sans-serif';
  let y = drawText(ctx, content.body, 112, 294, 58, 31);

  ctx.fillStyle = dark ? '#2c3750' : '#f0f3fa';
  ctx.fillRect(112, y + 18, 704, 112);
  ctx.fillStyle = accent;
  ctx.fillRect(112, y + 18, 5, 112);
  ctx.fillStyle = muted;
  ctx.font = '600 16px system-ui, sans-serif';
  ctx.fillText(content.quote.author, 136, y + 49);
  ctx.fillStyle = ink;
  ctx.font = '400 17px system-ui, sans-serif';
  drawText(ctx, content.quote.body, 136, y + 78, 72, 24);

  if (content.reactions.length) {
    ctx.fillStyle = muted;
    ctx.font = '600 17px system-ui, sans-serif';
    ctx.fillText(content.reactions.map((reaction) => `${reaction.label} ${reaction.count}`).join('   '), 112, 548);
  }
}

export async function renderMessageCardPng(content: MessageCardContent, documentRef: Document = document): Promise<Blob> {
  let canvas: HTMLCanvasElement;
  try {
    canvas = requireCanvas(documentRef);
    drawMessageCard(canvas, content);
  } catch (error) {
    if (error instanceof MessageCardRenderError) throw error;
    throw new MessageCardRenderError('PNG preview could not be rendered.');
  }
  if (typeof canvas.toBlob !== 'function') {
    throw new MessageCardRenderError('PNG saving is unavailable because canvas.toBlob is not supported.');
  }
  return new Promise<Blob>((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new MessageCardRenderError('PNG saving failed: the browser returned an empty image.'));
      }, 'image/png');
    } catch {
      reject(new MessageCardRenderError('PNG saving failed while encoding the image.'));
    }
  });
}

export function downloadMessageCardPng(blob: Blob, documentRef: Document = document, filename = 'synthetic-message-card.png'): void {
  const url = URL.createObjectURL(blob);
  try {
    const link = documentRef.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function copyMessageCardPng(blob: Blob, clipboard: Clipboard | undefined = navigator.clipboard): Promise<void> {
  if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItem === 'undefined') {
    throw new MessageCardRenderError('Copy is unavailable because image clipboard support is missing.');
  }
  try {
    await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  } catch {
    throw new MessageCardRenderError('Copy failed: the image clipboard request was denied.');
  }
}
