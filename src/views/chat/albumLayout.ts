import type { Message } from "../../lib/ipc";

const patterns: Record<number, number[]> = { 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3], 7: [1, 3, 3], 8: [2, 3, 3], 9: [3, 3, 3], 10: [2, 3, 3, 2] };
export function albumRows(messages: readonly Message[]): { pictures: readonly Message[]; ratios: number[]; ratio: number }[] {
  const pattern = patterns[messages.length] ?? Array.from({ length: Math.ceil(messages.length / 3) }, (_, i) => Math.min(3, messages.length - i * 3));
  let offset = 0;
  return pattern.map(count => {
    const pictures = messages.slice(offset, offset += count);
    const ratios = pictures.map(picture => picture.imageW > 0 && picture.imageH > 0
      ? Math.min(1.7, Math.max(0.65, picture.imageW / picture.imageH)) : 1);
    return { pictures, ratios, ratio: ratios.reduce((sum, value) => sum + value, 0) };
  });
}
