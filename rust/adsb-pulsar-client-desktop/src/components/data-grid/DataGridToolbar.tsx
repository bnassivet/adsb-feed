"use client";
import type { Edge } from "@/lib/data-grid/scroll-follow";

interface ColumnToggle {
  id: string;
  label: string;
  visible: boolean;
  toggle: () => void;
}

interface Props {
  search: string;
  onSearch: (value: string) => void;
  filtersOpen: boolean;
  onToggleFilters: () => void;
  activeFilterCount: number;
  canClear: boolean;
  onClear: () => void;
  shown: number;
  total: number;
  filtering: boolean;
  columns: ColumnToggle[];
  /** A following grid's state: at an edge, or held with the rows that arrived since. */
  follow?: { stuck: Edge | null; lastEdge: Edge; newCount: number; onJump: () => void };
}

const ARROW: Record<Edge, string> = { top: "↑", bottom: "↓" };

/** Search box, per-column filter toggle, column chooser and row count above a DataGrid. */
export function DataGridToolbar({
  search,
  onSearch,
  filtersOpen,
  onToggleFilters,
  activeFilterCount,
  canClear,
  onClear,
  shown,
  total,
  filtering,
  columns,
  follow,
}: Props) {
  const button = "px-2 py-0.5 rounded border border-slate-700 hover:bg-slate-800 disabled:opacity-40 disabled:hover:bg-transparent";
  return (
    <div className="flex items-center gap-2 px-2 h-7 flex-shrink-0 bg-slate-900 border-b border-slate-800 text-slate-400">
      <input
        type="search"
        value={search}
        onChange={e => onSearch(e.target.value)}
        placeholder="Search…"
        aria-label="Search rows"
        className="w-44 px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-sky-600"
      />
      <button
        type="button"
        onClick={onToggleFilters}
        aria-pressed={filtersOpen}
        className={`${button} ${filtersOpen ? "bg-slate-800 text-slate-200" : ""}`}
      >
        Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
      </button>
      <button type="button" onClick={onClear} disabled={!canClear} className={button}>
        Clear
      </button>
      <details className="relative">
        <summary className={`${button} list-none cursor-pointer`}>Columns</summary>
        <div className="absolute z-20 mt-1 min-w-36 p-2 rounded border border-slate-700 bg-slate-900 shadow-lg">
          {columns.map(c => (
            <label key={c.id} className="flex items-center gap-2 py-0.5 cursor-pointer hover:text-slate-200">
              <input type="checkbox" checked={c.visible} onChange={c.toggle} />
              {c.label}
            </label>
          ))}
        </div>
      </details>
      {follow && follow.stuck !== null && (
        <span
          data-testid="datagrid-follow"
          title="Following new rows at this edge. Scroll away from it to hold the rows on screen."
          className="ml-auto text-emerald-400"
        >
          Live {ARROW[follow.stuck]}
        </span>
      )}
      {follow && follow.stuck === null && (
        <button
          type="button"
          data-testid="datagrid-follow-jump"
          onClick={follow.onJump}
          title="Rows on screen are held. Click (or Ctrl+Home / Ctrl+End in the grid) to follow new rows again."
          className={`${button} ml-auto border-amber-700 text-amber-300`}
        >
          Held · {follow.newCount} new {ARROW[follow.lastEdge]}
        </button>
      )}
      <span data-testid="grid-count" className={`${follow ? "" : "ml-auto "}tabular-nums`}>
        {filtering ? `${shown} of ${total}` : total}
      </span>
    </div>
  );
}
