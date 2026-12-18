/** Shared optical sizing for the family and specialised controls. */
export function iconMetrics(size: number, strokeWidth?: number, fallback = 18) {
  const resolvedSize = Number.isFinite(size) && size > 0 ? size : fallback;
  return {
    size: resolvedSize,
    strokeWidth: strokeWidth ?? (resolvedSize <= 12 ? 2.1 : resolvedSize <= 16 ? 1.95 : 1.8),
  };
}
