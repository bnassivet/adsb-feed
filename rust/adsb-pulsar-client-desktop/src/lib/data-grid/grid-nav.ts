/**
 * Keyboard movement of a DataGrid's active cell (DESIGN.md → Track Table (DataGrid) →
 * Keyboard navigation). Positions are display indices over the data rows (group headers
 * excluded) and the visible columns.
 */

export interface CellPos {
  row: number;
  col: number;
}

/** The parts of a keyboard event that move the cell. */
export interface NavKey {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
}

const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));

/**
 * The active cell after `k`, or null when the key does not move it (or the grid has no
 * cells). With nothing active, a movement key starts from the first cell.
 */
export function moveActive(
  active: CellPos | null,
  k: NavKey,
  rowCount: number,
  colCount: number,
  pageRows: number,
): CellPos | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  const lastRow = rowCount - 1;
  const lastCol = colCount - 1;
  const row = clamp(active?.row ?? 0, lastRow);
  const col = clamp(active?.col ?? 0, lastCol);
  const toEnds = k.ctrlKey || k.metaKey;
  const page = Math.max(1, pageRows);
  switch (k.key) {
    case "ArrowUp":
      if (!active) return { row: toEnds ? 0 : row, col };
      return { row: toEnds ? 0 : clamp(row - 1, lastRow), col };
    case "ArrowDown":
      if (!active) return { row: toEnds ? lastRow : row, col };
      return { row: toEnds ? lastRow : clamp(row + 1, lastRow), col };
    case "ArrowLeft":
      return { row, col: active ? clamp(col - 1, lastCol) : col };
    case "ArrowRight":
      return { row, col: active ? clamp(col + 1, lastCol) : col };
    case "PageUp":
      return { row: active ? clamp(row - page, lastRow) : row, col };
    case "PageDown":
      return { row: active ? clamp(row + page, lastRow) : row, col };
    case "Home":
      return toEnds ? { row: 0, col } : { row, col: 0 };
    case "End":
      return toEnds ? { row: lastRow, col } : { row, col: lastCol };
    default:
      return null;
  }
}
