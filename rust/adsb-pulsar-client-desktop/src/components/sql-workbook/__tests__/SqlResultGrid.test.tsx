import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeResult } from "@/lib/sql-workbook/result";
import { SqlResultGrid, resultColumns, columnWidth } from "../SqlResultGrid";
import type { ResultTable } from "@/lib/sql-workbook/result";

function fixture() {
  const bytes = readFileSync(join(__dirname, "../../../lib/sql-workbook/__tests__/fixtures/duckdb-types.arrows"));
  return decodeResult(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

describe("SqlResultGrid", () => {
  beforeEach(() => localStorage.clear());

  it("shows each column with its type, and each value as DuckDB prints it", () => {
    render(<SqlResultGrid result={fixture()} />);
    const header = screen.getByTitle("dec: Decimal[10e+3]");
    expect(header).toHaveTextContent("dec");
    expect(screen.getAllByText("12.345").length).toBeGreaterThan(0);
    expect(screen.getAllByText("9007199254740993").length).toBeGreaterThan(0);
    expect(screen.getAllByText("NULL").length).toBeGreaterThan(0);
  });

  it("says so when a query returned no rows", () => {
    render(<SqlResultGrid result={{ columns: fixture().columns, rows: [] }} />);
    expect(screen.getByText(/no rows/i)).toBeInTheDocument();
  });

  it("names columns by position and name, so a repeated name stays distinct", () => {
    const columns = resultColumns([
      { name: "n", type: "Int32", kind: "number" },
      { name: "n", type: "Int32", kind: "number" },
    ]);
    expect(columns.map((c) => c.id)).toEqual(["0:n", "1:n"]);
  });

  it("puts each row's values in their columns", () => {
    const result = {
      columns: [
        { name: "a", type: "Utf8", kind: "string" as const },
        { name: "b", type: "Int32", kind: "number" as const },
      ],
      rows: [["x", 1]],
    };
    render(<SqlResultGrid result={result} />);
    const row = screen.getByTestId("sql-result-row-0");
    expect(within(row).getByText("x")).toBeInTheDocument();
    expect(within(row).getByText("1")).toBeInTheDocument();
  });

  it("sizes a column to its header and values, within bounds", () => {
    const text = { name: "explain_value", type: "Utf8", kind: "string" as const };
    expect(columnWidth(text, 0, [["x".repeat(5000)]])).toBe(480);
    const flag = { name: "b", type: "Bool", kind: "boolean" as const };
    expect(columnWidth(flag, 0, [[true]])).toBe(64);
    const name = { name: "callsign", type: "Utf8", kind: "string" as const };
    const short = columnWidth(name, 0, [["AFR12"]]);
    expect(short).toBeGreaterThanOrEqual(64);
    expect(columnWidth(name, 0, [["AIR FRANCE 1234 HEAVY"]])).toBeGreaterThan(short);
  });

  it("keeps columns at their width, scrolling sideways rather than squeezing them", () => {
    render(<SqlResultGrid result={PLAN} />);
    const header = screen.getAllByRole("row")[0];
    expect(header.style.gridTemplateColumns).toMatch(/^minmax\((\d+)px, \1fr\) minmax\((\d+)px, \2fr\)$/);
  });

  it("shows a whole value on double-click, line breaks included, until closed", async () => {
    render(<SqlResultGrid result={PLAN} />);
    await userEvent.dblClick(within(screen.getByTestId("sql-result-row-0")).getByText(/Summary/));
    const viewer = screen.getByRole("dialog", { name: "explain_value" });
    expect(within(viewer).getByTestId("sql-cell-value").textContent).toBe(PLAN.rows[0][1]);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers a button to open a long value", async () => {
    render(<SqlResultGrid result={PLAN} />);
    await userEvent.click(screen.getByRole("button", { name: "Show the whole explain_value" }));
    expect(screen.getByRole("dialog", { name: "explain_value" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    // A short value has no such button.
    expect(screen.queryByRole("button", { name: "Show the whole explain_key" })).toBeNull();
  });
});

const PLAN: ResultTable = {
  columns: [
    { name: "explain_key", type: "Utf8", kind: "string" },
    { name: "explain_value", type: "Utf8", kind: "string" },
  ],
  rows: [["analyzed_plan", "┌─── Summary ───┐\n│ Total Time: 0.614s │\n└───────────────┘\n" + "│ HASH_GROUP_BY │\n".repeat(20)]],
};
