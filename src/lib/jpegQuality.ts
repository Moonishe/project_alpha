export type RotateDeg = 0 | 90 | 180 | 270;

export type ReencodeOutput = "jpeg" | "source";

export type ReencodeOptions = {
  /** JPEG quality percentage (1..100). */
  quality: number;
  /** Mirror the image horizontally before encoding. */
  flipHorizontal?: boolean;
  /** Rotate clockwise in 90-degree increments before encoding. */
  rotateDeg?: RotateDeg;
  /** Maximum width or height in CSS/device pixels (<= 0 disables downscaling; default 2560). */
  maxSide?: number;
  /** "jpeg" (default): encode as JPEG with white matte. "source": preserve PNG/WebP container & alpha. */
  output?: ReencodeOutput;
};

export const DEFAULT_MAX_SIDE = 2560;
export const NO_DOWNSCALE = 0;

const SOURCE_PRESERVED_MIMES = new Set(["image/png", "image/webp"]);

function sourceOutputMime(file: File): string {
  const mime = file.type.split(";")[0].trim().toLowerCase();
  return SOURCE_PRESERVED_MIMES.has(mime) ? mime : "image/jpeg";
}

function extForMime(mime: string): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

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
  /** True when canvas re-encoding failed and the unmodified original File was returned. */
  fallback?: boolean;
};

function toOutputName(name: string, mime: string): string {
  const trimmed = name.trim();
  const ext = extForMime(mime);
  if (!trimmed) return `photo.${ext}`;
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return `${trimmed}.${ext}`;
  return `${trimmed.slice(0, dot)}.${ext}`;
}

async function canvasToBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  type: string,
  q: number,
): Promise<Blob | null> {
  if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
    return canvas.convertToBlob({ type, quality: q });
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  return new Promise<Blob | null>((resolve) => {
    htmlCanvas.toBlob((blob) => resolve(blob), type, q);
  });
}

/**
 * Re-encodes an image File with optional rotation, horizontal flip, and maxSide downscale.
 * In "jpeg" mode (default), outputs JPEG with a white matte. In "source" mode, preserves
 * PNG (with alpha) and WebP containers without forcing JPEG conversion.
 */
export async function reencodeImageFile(
  file: File,
  {
    quality,
    flipHorizontal = false,
    rotateDeg = 0,
    maxSide = DEFAULT_MAX_SIDE,
    output = "jpeg",
  }: ReencodeOptions,
): Promise<ReencodeResult> {
  const originalBytes = file.size;
  if (typeof createImageBitmap !== "function") {
    return { file, originalBytes, compressedBytes: originalBytes, width: 0, height: 0 };
  }

  const rot = normalizeRotateDeg(rotateDeg);
  const clampedQuality = Math.max(10, Math.min(100, Math.round(quality)));
  const q = clampedQuality / 100;
  const targetMime = output === "source" ? sourceOutputMime(file) : "image/jpeg";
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
        return { file, originalBytes, compressedBytes: originalBytes, width, height, fallback: true };
      }

      // Preserve clean white background ONLY for JPEG (no alpha channel); PNG/WebP keep transparency.
      if (targetMime === "image/jpeg") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
      }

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

    const blob = await canvasToBlob(canvas, targetMime, q);
    if (!blob) {
      return { file, originalBytes, compressedBytes: originalBytes, width, height, fallback: true };
    }

    const outMime = blob.type || targetMime;
    const outFile = new File([blob], toOutputName(file.name, outMime), {
      type: outMime,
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
    return { file, originalBytes, compressedBytes: originalBytes, width: 0, height: 0, fallback: true };
  }
}
