/**
 * Pure matching and ordering rules for DataGrid: column filters, the search box and
 * sorting. Kept free of TanStack so they can be tested and reused on their own.
 */

export type CellValue = string | number | null | undefined;

/** A numeric range filter; a missing bound is open. */
export type RangeValue = [number | undefined, number | undefined];

/** Case-insensitive substring match. A blank query matches everything. */
export function textContains(value: CellValue, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  if (value === null || value === undefined) return false;
  return String(value).toLowerCase().includes(q);
}

/**
 * Inclusive range match. No bound matches everything, missing values included; once a
 * bound is set, a missing value does not match.
 */
export function inRange(value: CellValue, range: RangeValue | undefined): boolean {
  const [min, max] = range ?? [undefined, undefined];
  if (min === undefined && max === undefined) return true;
  if (typeof value !== "number" || Number.isNaN(value)) return false;
  if (min !== undefined && value < min) return false;
  if (max !== undefined && value > max) return false;
  return true;
}

/** A select filter: the values kept (the ticked choices). Empty keeps nothing. */
export type SelectValue = readonly (string | number)[];

/**
 * Select match. Without a selection (every choice ticked) everything matches, missing
 * values included; with one, only the selected values do, so an empty one matches nothing.
 */
export function inSelection(value: CellValue, selected: SelectValue | undefined): boolean {
  if (selected === undefined) return true;
  if (value === null || value === undefined) return false;
  return selected.includes(value);
}

/** Reads one bound of a range input: a number, or undefined when blank or not a number. */
export function parseBound(text: string): number | undefined {
  if (text.trim() === "") return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/** The search box: true when any of the row's searchable values contains the query. */
export function matchesSearch(values: readonly CellValue[], query: string): boolean {
  if (query.trim() === "") return true;
  return values.some(v => v !== null && v !== undefined && textContains(v, query));
}

/** Sort order for two present values: localeCompare for text, numeric otherwise. */
export function compareValues(a: string | number, b: string | number): number {
  if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
  return Number(a) - Number(b);
}
