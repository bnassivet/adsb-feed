"use client";
/**
 * A query's preview in the shared DataGrid: one column per result column,
 * values printed as DuckDB would (`formatCell`), sorted and filtered on
 * `sortValue` (numbers when exact). Virtualized, so the 10,000-row preview
 * renders only what is on screen.
 *
 * Columns are sized from their content and keep that width, so a wide result
 * scrolls sideways. A cell's whole value (an EXPLAIN plan, a long list) opens
 * in a viewer on double-click, or from the button long values carry.
 */
import { useEffect, useMemo, useState } from "react";
import { DataGrid, type GridColumn, type GridGroup } from "@/components/data-grid/DataGrid";
import { formatCell, formatCellFull, sortValue, type ResultColumn, type ResultTable } from "@/lib/sql-workbook/result";

interface Row {
  key: string;
  values: readonly unknown[];
}

/** The value open in the viewer. */
interface Inspected {
  column: ResultColumn;
  value: unknown;
}

const NUMERIC = new Set<ResultColumn["kind"]>(["number", "bigint", "decimal"]);
const MIN_WIDTH = 64;
const MAX_WIDTH = 480;
/** Monospace text-xs, plus the cell's padding and room for the sort arrow. */
const CHAR_PX = 7;
const PADDING_PX = 24;
/** Rows looked at to size a column; the preview can hold 10,000. */
const SAMPLED_ROWS = 200;
/** Values longer than this, or on several lines, get an open button. */
const LONG_VALUE = 40;

/** A column's width from its header and its first values' text, within bounds. */
export function columnWidth(column: ResultColumn, index: number, rows: readonly (readonly unknown[])[]): number {
  let chars = column.name.length;
  const sampled = Math.min(rows.length, SAMPLED_ROWS);
  for (let r = 0; r < sampled && chars * CHAR_PX < MAX_WIDTH; r++) {
    chars = Math.max(chars, formatCell(rows[r][index], column).length);
  }
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(chars * CHAR_PX + PADDING_PX)));
}

function isLong(text: string): boolean {
  return text.length > LONG_VALUE || text.includes("\n");
}

/**
 * Ids are position and name: a column's width or visibility carries over to
 * the next query only where it has the same name in the same place.
 */
export function resultColumns(
  columns: readonly ResultColumn[],
  rows: readonly (readonly unknown[])[] = [],
  onInspect?: (inspected: Inspected) => void,
): GridColumn<Row>[] {
  return columns.map((column, i) => ({
    id: `${i}:${column.name}`,
    header: column.name,
    title: `${column.name}: ${column.type}`,
    value: (row) => sortValue(row.values[i], column),
    cell: (row) => {
      const value = row.values[i];
      if (value === null || value === undefined) return <span className="text-slate-600 italic">NULL</span>;
      const text = formatCell(value, column);
      const open = () => onInspect?.({ column, value });
      return (
        <div className="flex items-center gap-1 min-w-0" onDoubleClick={open}>
          <span className="truncate flex-1" title={isLong(text) ? "Double-click to read it all" : undefined}>
            {text}
          </span>
          {onInspect && isLong(text) && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                open();
              }}
              aria-label={`Show the whole ${column.name}`}
              className="flex-shrink-0 px-1 text-slate-500 hover:text-cyan-300"
            >
              ⤢
            </button>
          )}
        </div>
      );
    },
    size: columnWidth(column, i, rows),
    filter: "text",
    searchable: true,
    cellClassName: `truncate ${NUMERIC.has(column.kind) ? "text-right tabular-nums" : ""}`,
  }));
}

export function SqlResultGrid({ result }: { result: ResultTable }) {
  const [inspected, setInspected] = useState<Inspected | null>(null);
  const columns = useMemo(() => resultColumns(result.columns, result.rows, setInspected), [result.columns, result.rows]);
  const groups = useMemo<GridGroup<Row>[]>(
    () => [{ id: "rows", label: "Rows", rows: result.rows.map((values, i) => ({ key: String(i), values })) }],
    [result.rows],
  );
  if (result.columns.length === 0) {
    return <div className="p-3 text-xs text-slate-500">The statement returned no columns.</div>;
  }
  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <DataGrid<Row>
        columns={columns}
        groups={groups}
        getRowKey={(row) => row.key}
        showGroupHeaders={false}
        rowTestId={({ key }) => `sql-result-row-${key}`}
        storageKey="adsb-sql-result"
        emptyMessage="No rows."
        columnWidths="scroll"
      />
      {inspected && <CellViewer inspected={inspected} onClose={() => setInspected(null)} />}
    </div>
  );
}

function CellViewer({ inspected, onClose }: { inspected: Inspected; onClose: () => void }) {
  const text = useMemo(() => formatCellFull(inspected.value, inspected.column), [inspected]);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      // No clipboard (non-secure context): the text is selectable in the viewer.
    }
  };

  return (
    <div
      role="dialog"
      aria-label={inspected.column.name}
      className="absolute inset-1 z-20 flex flex-col rounded border border-slate-600 bg-slate-900 shadow-xl"
    >
      <div className="flex items-center gap-2 px-2 py-1 border-b border-slate-700 text-xs">
        <span className="text-cyan-200 font-semibold">{inspected.column.name}</span>
        <span className="text-slate-500">{inspected.column.type}</span>
        <span className="text-slate-600">{text.length.toLocaleString("en-US")} chars</span>
        <button onClick={() => void copy()} className="ml-auto px-2 text-slate-300 hover:text-cyan-200">
          {copied ? "Copied" : "Copy"}
        </button>
        <button onClick={onClose} aria-label="Close" title="Close (Esc)" className="px-1 text-slate-400 hover:text-white">
          ×
        </button>
      </div>
      <pre
        data-testid="sql-cell-value"
        className="flex-1 min-h-0 overflow-auto p-2 font-mono text-xs leading-tight text-slate-200 whitespace-pre select-text"
      >
        {text}
      </pre>
    </div>
  );
}
