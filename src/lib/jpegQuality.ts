export type RotateDeg = 0 | 90 | 180 | 270;

export type ReencodeOptions = {
  /** JPEG quality percentage (1..100). */
  quality: number;
  /** Mirror the image horizontally before encoding. */
  flipHorizontal?: boolean;
  /** Rotate clockwise in 90-degree increments before encoding. */
  rotateDeg?: RotateDeg;
  /** Maximum width or height in CSS/device pixels (default 2560). */
  maxSide?: number;
};

export const DEFAULT_MAX_SIDE = 2560;

export function normalizeRotateDeg(deg?: number): RotateDeg {
  if (!deg) return 0;
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  return (mod === 90 || mod === 180 || mod === 270 ? mod : 0) as RotateDeg;
}

export type ReencodeResult = {
  file: File;
  originalBytes: number;
  compressedBytes: number;
  width: number;
  height: number;
};

function toJpegName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "photo.jpg";
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return `${trimmed}.jpg`;
  return `${trimmed.slice(0, dot)}.jpg`;
}

async function canvasToJpegBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  q: number,
): Promise<Blob | null> {
  if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type: "image/jpeg", quality: q });
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob | null>((resolve) => {
    htmlCanvas.toBlob((blob) => resolve(blob), "image/jpeg", q);
  });
}

/**
 * Re-encodes an image File as JPEG with optional rotation, horizontal flip, and maxSide downscale.
 * Fills #ffffff behind transparent PNG/WebP images and closes the ImageBitmap immediately.
 */
export async function reencodeImageFile(
  file: File,
  { quality, flipHorizontal = false, rotateDeg = 0, maxSide = DEFAULT_MAX_SIDE }: ReencodeOptions,
): Promise<ReencodeResult> {
  const originalBytes = file.size;
  if (typeof createImageBitmap !== "function") {
    return { file, originalBytes, compressedBytes: originalBytes, width: 0, height: 0 };
  }

  const rot = normalizeRotateDeg(rotateDeg);
  const clampedQuality = Math.max(10, Math.min(100, Math.round(quality)));
  const q = clampedQuality / 100;
  let bitmap: ImageBitmap | null = null;

  try {
    let width = 0;
    let height = 0;
    let canvas: OffscreenCanvas | HTMLCanvasElement;

    try {
      bitmap = await createImageBitmap(file);
      const maxDim = Math.max(bitmap.width, bitmap.height, 1);
      const scale = maxSide > 0 && maxDim > maxSide ? maxSide / maxDim : 1;
      const scaledW = Math.max(1, Math.round(bitmap.width * scale));
      const scaledH = Math.max(1, Math.round(bitmap.height * scale));
      const swap = rot === 90 || rot === 270;
      width = swap ? scaledH : scaledW;
      height = swap ? scaledW : scaledH;

      canvas =
        typeof OffscreenCanvas !== "undefined"
          ? new OffscreenCanvas(width, height)
          : Object.assign(document.createElement("canvas"), { width, height });

      const ctx = canvas.getContext("2d") as
        | OffscreenCanvasRenderingContext2D
        | CanvasRenderingContext2D
        | null;

      if (!ctx) {
        return { file, originalBytes, compressedBytes: originalBytes, width, height };
      }

      // Preserve clean white background for alpha PNG/WebP sources before JPEG encode.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);

      ctx.save();
      ctx.translate(width / 2, height / 2);
      // Match CSS `transform: scaleX(-1) rotate(deg)`: rotate locally, then mirror in output space.
      if (flipHorizontal) ctx.scale(-1, 1);
      if (rot !== 0) ctx.rotate((rot * Math.PI) / 180);
      ctx.drawImage(bitmap, -scaledW / 2, -scaledH / 2, scaledW, scaledH);
      ctx.restore();
    } finally {
      if (bitmap) {
        try {
          bitmap.close();
        } catch {
          // Ignore close errors.
        }
        bitmap = null;
      }
    }

    const blob = await canvasToJpegBlob(canvas, q);
    if (!blob) {
      return { file, originalBytes, compressedBytes: originalBytes, width, height };
    }

    const outFile = new File([blob], toJpegName(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified || Date.now(),
    });

    return {
      file: outFile,
      originalBytes,
      compressedBytes: outFile.size,
      width,
      height,
    };
  } catch {
    return { file, originalBytes, compressedBytes: originalBytes, width: 0, height: 0 };
  }
}
