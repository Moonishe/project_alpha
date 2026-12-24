// Tabs can form a row, column, or wrapping grid as the available space and
// user's font size change. Read the actual buttons, not a viewport breakpoint.
export function profileTabRows(buttons: HTMLButtonElement[]) {
  const tiles = buttons.map(button => {
    const { left, top, width, height } = button.getBoundingClientRect();
    return { button, top, bottom: top + height, x: left + width / 2, width, height };
  }).filter(tile => tile.height > 0 && tile.width > 0).sort((a, b) => a.top - b.top);
  const rows: (typeof tiles)[] = [];
  for (const tile of tiles) {
    const row = rows.at(-1), first = row?.[0];
    // Tolerate fractional CSS pixels and press/hover transforms.
    if (row && first && first.bottom - tile.top > Math.min(first.height, tile.height) / 2) row.push(tile);
    else rows.push([tile]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  return rows;
}

export function spatialTab(buttons: HTMLButtonElement[], from: HTMLButtonElement, key: string) {
  const rows = profileTabRows(buttons);
  const i = rows.findIndex(row => row.some(tile => tile.button === from));
  if (i < 0) return undefined;
  const row = rows[i], j = row.findIndex(tile => tile.button === from);
  if (key === "ArrowLeft" || key === "ArrowRight") {
    if (row.length === 1) return undefined;
    return row[(j + (key === "ArrowRight" ? 1 : -1) + row.length) % row.length].button;
  }
  if (rows.length === 1) return undefined;
  const target = rows[(i + (key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
  const x = row[j].x;
  return target.reduce((best, tile) => Math.abs(tile.x - x) < Math.abs(best.x - x) ? tile : best).button;
}
