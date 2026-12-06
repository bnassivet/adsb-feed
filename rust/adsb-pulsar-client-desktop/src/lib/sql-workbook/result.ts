/**
 * A workbook preview (Arrow IPC stream from `sql_job_result_arrow`) as rows
 * of raw Arrow values, and how to show and sort each.
 *
 * Values stay as apache-arrow returns them and are turned into text only for
 * display, so a 10,000-row result is not converted cell by cell up front.
 * What apache-arrow 21 returns for DuckDB's types (measured against
 * `__tests__/fixtures/duckdb-types.arrows`):
 *
 * | DuckDB | Arrow value | Shown as |
 * |---|---|---|
 * | BIGINT, UBIGINT | bigint | exact digits (beyond 2^53 too) |
 * | DECIMAL, HUGEINT | DecimalBigNum of the **unscaled** digits | scaled by the column's scale |
 * | DATE | epoch ms | `2026-01-02` |
 * | TIMESTAMP[TZ] | epoch ms (µs truncated) | `2026-01-02 03:04:05.678`, `+00` when zoned |
 * | TIME | bigint µs since midnight | `12:34:56` |
 * | INTERVAL | Int32Array [months, days, ns lo, ns hi] | `1 month 2 days 01:30:00` |
 * | BLOB | Uint8Array | `\xAA\xBB` |
 * | LIST, STRUCT, MAP | objects with toJSON | JSON |
 */
import { tableFromIPC, Type, type DataType } from "apache-arrow";

export type ColumnKind =
  | "number"
  | "bigint"
  | "decimal"
  | "boolean"
  | "string"
  | "date"
  | "timestamp"
  | "time"
  | "interval"
  | "binary"
  | "nested"
  | "other";

export interface ResultColumn {
  name: string;
  /** Arrow's name for the type, e.g. `Int64`, `Timestamp<MICROSECOND, UTC>`. */
  type: string;
  kind: ColumnKind;
  /** DECIMAL: digits after the point. */
  scale?: number;
  /** TIMESTAMP WITH TIME ZONE. */
  zoned?: boolean;
  /** TIME: microseconds (2) or nanoseconds (3) per Arrow TimeUnit. */
  timeUnit?: number;
}

export interface ResultTable {
  columns: ResultColumn[];
  /** Row-major raw values, `null` for SQL NULL. */
  rows: unknown[][];
}

export function decodeResult(bytes: ArrayBuffer): ResultTable {
  if (bytes.byteLength === 0) return { columns: [], rows: [] };
  const table = tableFromIPC(new Uint8Array(bytes));
  const columns = table.schema.fields.map((f) => describe(f.name, f.type));
  const vectors = columns.map((_, i) => table.getChildAt(i));
  const rows: unknown[][] = new Array(table.numRows);
  for (let r = 0; r < table.numRows; r++) {
    const row = new Array(columns.length);
    for (let c = 0; c < columns.length; c++) row[c] = vectors[c]?.get(r) ?? null;
    rows[r] = row;
  }
  return { columns, rows };
}

function describe(name: string, type: DataType): ResultColumn {
  const base = { name, type: String(type) };
  switch (type.typeId) {
    case Type.Int:
      return { ...base, kind: (type as unknown as { bitWidth: number }).bitWidth === 64 ? "bigint" : "number" };
    case Type.Float:
      return { ...base, kind: "number" };
    case Type.Decimal:
      return { ...base, kind: "decimal", scale: (type as unknown as { scale: number }).scale };
    case Type.Bool:
      return { ...base, kind: "boolean" };
    case Type.Utf8:
    case Type.LargeUtf8:
      return { ...base, kind: "string" };
    case Type.Date:
      return { ...base, kind: "date" };
    case Type.Timestamp:
      return { ...base, kind: "timestamp", zoned: Boolean((type as unknown as { timezone?: string | null }).timezone) };
    case Type.Time:
      return { ...base, kind: "time", timeUnit: (type as unknown as { unit: number }).unit };
    case Type.Interval:
      return { ...base, kind: "interval" };
    case Type.Binary:
    case Type.LargeBinary:
    case Type.FixedSizeBinary:
      return { ...base, kind: "binary" };
    case Type.List:
    case Type.FixedSizeList:
    case Type.Struct:
    case Type.Map:
      return { ...base, kind: "nested" };
    default:
      return { ...base, kind: "other" };
  }
}

/** The cell as DuckDB would print it; `NULL` for null. */
export function formatCell(value: unknown, column: ResultColumn): string {
  if (value === null || value === undefined) return "NULL";
  switch (column.kind) {
    case "decimal":
      return scaleDecimal(String(value), column.scale ?? 0);
    case "date":
      return isoParts(Number(value)).date;
    case "timestamp": {
      const { date, time } = isoParts(Number(value));
      return `${date} ${time}${column.zoned ? "+00" : ""}`;
    }
    case "time":
      return formatTimeOfDay(value as bigint | number, column.timeUnit ?? 2);
    case "interval":
      return formatInterval(value as Int32Array);
    case "binary":
      return Array.from(value as Uint8Array, (b) => `\\x${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
    case "nested":
      return toJson(value);
    default:
      if (typeof value === "object") return toJson(value);
      return String(value);
  }
}

/**
 * The cell for reading in full: nested values indented, everything else as
 * `formatCell` prints it (text keeps its line breaks either way).
 */
export function formatCellFull(value: unknown, column: ResultColumn): string {
  if (value !== null && value !== undefined && (column.kind === "nested" || (column.kind === "other" && typeof value === "object"))) {
    return toJson(value, 2);
  }
  return formatCell(value, column);
}

/** A value to sort and filter by: numbers when exact, otherwise the shown text. */
export function sortValue(value: unknown, column: ResultColumn): string | number | null {
  if (value === null || value === undefined) return null;
  switch (column.kind) {
    case "number":
    case "date":
    case "timestamp":
      return Number(value);
    case "bigint": {
      const n = Number(value);
      return Number.isSafeInteger(n) ? n : String(value);
    }
    case "decimal": {
      const n = Number(formatCell(value, column));
      return Number.isFinite(n) ? n : formatCell(value, column);
    }
    case "boolean":
      return value ? 1 : 0;
    default:
      return formatCell(value, column);
  }
}

function scaleDecimal(unscaled: string, scale: number): string {
  if (scale <= 0) return unscaled;
  const negative = unscaled.startsWith("-");
  const digits = (negative ? unscaled.slice(1) : unscaled).padStart(scale + 1, "0");
  const point = digits.length - scale;
  return `${negative ? "-" : ""}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function isoParts(ms: number): { date: string; time: string } {
  const iso = new Date(ms).toISOString(); // 2026-01-02T03:04:05.678Z
  const date = iso.slice(0, 10);
  const millis = iso.slice(20, 23);
  const time = iso.slice(11, 19) + (millis === "000" ? "" : `.${millis}`);
  return { date, time };
}

// BigInt() rather than literals: the project targets ES2017.
const ZERO = BigInt(0);
const PER_SECOND = [BigInt(1), BigInt(1000), BigInt(1_000_000), BigInt(1_000_000_000)];
const NANOS = PER_SECOND[3];
const B32 = BigInt(32);
const B60 = BigInt(60);
const B3600 = BigInt(3600);

function formatTimeOfDay(value: bigint | number, unit: number): string {
  // Arrow TimeUnit: 0 s, 1 ms, 2 µs, 3 ns. Time32 values are numbers.
  const perSecond = PER_SECOND[unit] ?? PER_SECOND[2];
  const total = BigInt(value);
  return clock(total / perSecond, total % perSecond, perSecond);
}

function formatInterval(parts: Int32Array): string {
  const [months, days, lo, hi] = parts;
  const nanos = (BigInt(hi) << B32) + BigInt(lo >>> 0);
  const out: string[] = [];
  const years = Math.trunc(months / 12);
  const rest = months % 12;
  if (years) out.push(plural(years, "year"));
  if (rest) out.push(plural(rest, "month"));
  if (days) out.push(plural(days, "day"));
  if (nanos !== ZERO || out.length === 0) {
    const negative = nanos < ZERO;
    const abs = negative ? -nanos : nanos;
    out.push((negative ? "-" : "") + clock(abs / NANOS, abs % NANOS, NANOS));
  }
  return out.join(" ");
}

/** `HH:MM:SS[.fraction]` from whole seconds and a sub-second remainder. */
function clock(seconds: bigint, fraction: bigint, perSecond: bigint): string {
  const h = seconds / B3600;
  const m = (seconds % B3600) / B60;
  const s = seconds % B60;
  const pad = (n: bigint) => n.toString().padStart(2, "0");
  let text = `${pad(h)}:${pad(m)}:${pad(s)}`;
  if (fraction !== ZERO) {
    const width = perSecond.toString().length - 1;
    text += "." + fraction.toString().padStart(width, "0").replace(/0+$/, "");
  }
  return text;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${Math.abs(n) === 1 ? "" : "s"}`;
}

/** JSON that survives bigints (nested BIGINT values) and Arrow rows. */
function toJson(value: unknown, indent?: number): string {
  const plain =
    value !== null && typeof value === "object" && "toJSON" in value
      ? (value as { toJSON: () => unknown }).toJSON()
      : value;
  return JSON.stringify(plain, (_key, v) => (typeof v === "bigint" ? Number.isSafeInteger(Number(v)) ? Number(v) : v.toString() : v), indent);
}
