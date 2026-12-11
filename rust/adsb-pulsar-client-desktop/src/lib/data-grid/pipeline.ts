/**
 * DataGrid's row pipeline: search, column filters and sorting over plain rows.
 *
 * TanStack Table owns the column model and the sort/filter STATE, but not this. Its row
 * models build a full Row object per row (every feature API as an own property) and the
 * sorted model copies each one, which measured ~4 µs per row on every data refresh:
 * 21 ms at 5k tracks, 87 ms at 20k, twice a second. This does the same job over the
 * plain rows in about a millisecond at 5k (see AircraftTable.perf.test.tsx).
 */
import { compareValues, inRange, inSelection, matchesSearch, textContains, type CellValue, type RangeValue, type SelectValue } from "./filter-fns";

export type FilterKind = "text" | "range" | "select";

/** Whether `value` passes a column filter of `kind` set to `arg`. */
function passes(kind: FilterKind, value: CellValue, arg: unknown): boolean {
  switch (kind) {
    case "range":
      return inRange(value, arg as RangeValue);
    case "select":
      return inSelection(value, arg as SelectValue);
    default:
      return textContains(value, String(arg ?? ""));
  }
}

export interface PipelineColumn<T> {
  id: string;
  value?: (row: T) => CellValue;
  filter?: FilterKind;
  searchable?: boolean;
}

export interface PipelineState {
  /** At most the first entry is used: the grid sorts by one column. */
  sorting: readonly { id: string; desc: boolean }[];
  columnFilters: readonly { id: string; value: unknown }[];
  globalFilter: string;
}

const isMissing = (v: CellValue): v is null | undefined =>
  v === null || v === undefined || (typeof v === "number" && Number.isNaN(v));

export function applyPipeline<T>(rows: readonly T[], columns: readonly PipelineColumn<T>[], state: PipelineState): T[] {
  const byId = new Map(columns.map(c => [c.id, c]));

  // ── Filter ────────────────────────────────────────────────────────────────
  const searchCols = state.globalFilter.trim() === "" ? [] : columns.filter(c => c.searchable && c.value);
  const filters = state.columnFilters.flatMap(f => {
    const col = byId.get(f.id);
    return col?.value && col.filter ? [{ value: col.value, kind: col.filter, arg: f.value }] : [];
  });

  let out: T[] =
    searchCols.length === 0 && filters.length === 0
      ? rows.slice()
      : rows.filter(row => {
          if (searchCols.length > 0 && !matchesSearch(searchCols.map(c => c.value!(row)), state.globalFilter)) return false;
          for (const f of filters) {
            const v = f.value(row);
            if (!passes(f.kind, v, f.arg)) return false;
          }
          return true;
        });

  // ── Sort ──────────────────────────────────────────────────────────────────
  const sort = state.sorting[0];
  const sortCol = sort ? byId.get(sort.id) : undefined;
  if (sort && sortCol?.value) {
    // Read each value once, then sort the pairs: Array.prototype.sort is stable.
    const value = sortCol.value;
    const dir = sort.desc ? -1 : 1;
    const keyed = out.map(row => ({ row, v: value(row) }));
    keyed.sort((a, b) => {
      const am = isMissing(a.v);
      const bm = isMissing(b.v);
      if (am || bm) return am === bm ? 0 : am ? 1 : -1; // missing last, both directions
      return dir * compareValues(a.v as string | number, b.v as string | number);
    });
    out = keyed.map(k => k.row);
  }
  return out;
}
