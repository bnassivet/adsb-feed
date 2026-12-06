import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tableToIPC, tableFromArrays } from "apache-arrow";
import { decodeResult, formatCell, formatCellFull, sortValue, type ResultColumn } from "../result";

/**
 * `fixtures/duckdb-types.arrows` is a workbook preview exactly as the app
 * receives it (Session::result_arrow, DuckDB 2.0.1), of one row of each type
 * and one row of NULLs:
 *
 *   SELECT 42::INTEGER i, 9007199254740993::BIGINT big, 3.25::DOUBLE f,
 *     'é' s, true b, DATE '2026-01-02' d, TIMESTAMP '2026-01-02 03:04:05.678' ts,
 *     TIMESTAMPTZ '2026-01-02 03:04:05+00' tstz, 12.345::DECIMAL(10,3) dec,
 *     170141183460469231731687303715884105727::HUGEINT huge, [1, 2] l,
 *     {'x': 1, 'y': 'z'} st, INTERVAL 90 MINUTE iv, TIME '12:34:56' tm,
 *     '\xAA\xBB'::BLOB bl, '6ba7b810-...'::UUID u, MAP {'a': 1} m
 *
 * Regenerate it the same way if DuckDB's Arrow export changes.
 */
function fixture(): ArrayBuffer {
  const bytes = readFileSync(join(__dirname, "fixtures", "duckdb-types.arrows"));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

describe("decodeResult", () => {
  it("keeps the columns in order with their types", () => {
    const result = decodeResult(fixture());
    expect(result.columns.map((c) => c.name)).toEqual([
      "i", "big", "f", "s", "b", "d", "ts", "tstz", "dec", "huge", "l", "st", "iv", "tm", "bl", "u", "m",
    ]);
    expect(result.columns[1].type).toBe("Int64");
    expect(result.rows).toHaveLength(2);
  });

  it("displays every DuckDB type as DuckDB would", () => {
    const result = decodeResult(fixture());
    const shown = Object.fromEntries(
      result.columns.map((c, i) => [c.name, formatCell(result.rows[0][i], c)]),
    );
    expect(shown).toEqual({
      i: "42",
      big: "9007199254740993", // beyond 2^53: exact, not 9007199254740992
      f: "3.25",
      s: "é",
      b: "true",
      d: "2026-01-02",
      ts: "2026-01-02 03:04:05.678",
      tstz: "2026-01-02 03:04:05+00",
      dec: "12.345", // Arrow carries the unscaled 12345
      huge: "170141183460469231731687303715884105727",
      l: "[1,2]",
      st: '{"x":1,"y":"z"}',
      iv: "01:30:00",
      tm: "12:34:56",
      bl: "\\xAA\\xBB",
      u: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      m: '{"a":1}',
    });
  });

  it("shows NULL for every null", () => {
    const result = decodeResult(fixture());
    for (const [i, column] of result.columns.entries()) {
      expect(formatCell(result.rows[1][i], column)).toBe("NULL");
    }
  });

  it("keeps the columns of an empty result", () => {
    const empty = tableToIPC(tableFromArrays({ a: new Float64Array(0) }), "stream");
    const result = decodeResult(empty.buffer as ArrayBuffer);
    expect(result.columns.map((c) => c.name)).toEqual(["a"]);
    expect(result.rows).toEqual([]);
  });

  it("decodes no bytes as no result", () => {
    expect(decodeResult(new ArrayBuffer(0))).toEqual({ columns: [], rows: [] });
  });
});

describe("sortValue", () => {
  it("sorts numbers as numbers and the rest as their text", () => {
    const result = decodeResult(fixture());
    const col = (name: string) => result.columns.findIndex((c) => c.name === name);
    const value = (name: string) => sortValue(result.rows[0][col(name)], result.columns[col(name)]);
    expect(value("i")).toBe(42);
    expect(value("f")).toBe(3.25);
    expect(value("dec")).toBe(12.345);
    expect(value("ts")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5, 678));
    expect(value("s")).toBe("é");
    expect(value("big")).toBe("9007199254740993"); // not a safe number
    expect(sortValue(null, result.columns[0])).toBeNull();
  });
});

describe("decimal scaling", () => {
  it("places the point for negative and small values", () => {
    const column: ResultColumn = { name: "d", type: "Decimal[10e+3]", kind: "decimal", scale: 3 };
    expect(formatCell(scaledProbe("-5"), column)).toBe("-0.005");
    expect(formatCell(scaledProbe("123"), column)).toBe("0.123");
    expect(formatCell(scaledProbe("-12345"), column)).toBe("-12.345");
  });
});

describe("formatCellFull", () => {
  it("indents nested values, and keeps the rest as the grid shows them", () => {
    const result = decodeResult(fixture());
    const at = (name: string) => {
      const i = result.columns.findIndex((c) => c.name === name);
      return formatCellFull(result.rows[0][i], result.columns[i]);
    };
    expect(at("st")).toBe('{\n  "x": 1,\n  "y": "z"\n}');
    expect(at("dec")).toBe("12.345");
    expect(at("i")).toBe("42");
  });

  it("keeps a multi-line text as it is", () => {
    const column: ResultColumn = { name: "plan", type: "Utf8", kind: "string" };
    expect(formatCellFull("┌──┐\n│ x │\n└──┘", column)).toBe("┌──┐\n│ x │\n└──┘");
  });
});

/** A stand-in for apache-arrow's DecimalBigNum: it prints its unscaled digits. */
function scaledProbe(unscaled: string) {
  return { toString: () => unscaled, toJSON: () => unscaled };
}
